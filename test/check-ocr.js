/* 离线 OCR（1.4.91）—— 钉住四层，缺一层就是"右键点了没反应/认出来是乱码"
     ① 纯函数：中文词之间不许补空格（Windows 按「词」给坐标，照抄会变成"主 页 共 草"）
     ② 主进程桥：ocrBridge + Windows.Media.Ocr 真的能认出图上的字
     ③ 入口：只在选中图片时露出菜单项；面板四件套存在；Esc 能关
     ④ 端到端：选中图片 → 识别 → 插入白板 → 多出一个文本对象，可撤销

   为什么要跑真引擎：这一层最容易"看起来接好了其实没接" —— 桥返回 ok 但 lines 是空的、
   编码把中文打成乱码、字体太小时 WinRT 直接返回 0 行，都只有真跑一遍才看得见。

   用法：node verify/check-ocr.js */
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9497;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-ocr-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const page = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await page.waitForLoadState("domcontentloaded");
    await sleep(3000);

    console.log("\n① 拼接规则（纯函数，不依赖引擎）");
    const join = await page.evaluate(() => ({
      cjk: ocrJoinWords([{ t: "主" }, { t: "页" }, { t: "共" }, { t: "草" }]),
      en: ocrJoinWords([{ t: "Hello" }, { t: "World" }]),
      punc: ocrJoinWords([{ t: "Hello" }, { t: "," }, { t: "World" }, { t: "!" }]),
      mixed: ocrJoinWords([{ t: "识别" }, { t: "OCR" }, { t: "完成" }]),
      multi: ocrTextOf([{ t: "第一行" }, { words: [] }, { words: [{ t: "第" }, { t: "二" }, { t: "行" }] }])
    }));
    ok(join.cjk === "主页共草", "中文词之间不补空格（否则出现「主 页 共 草」）", `"${join.cjk}"`);
    ok(join.en === "Hello World", "英文词之间补一个空格", `"${join.en}"`);
    ok(join.punc === "Hello, World!", "标点贴着相邻字符（不出现「Hello , World」）", `"${join.punc}"`);
    ok(join.multi === "第一行\n第二行", "多行按 \\n 连接、空行不产生空段", JSON.stringify(join.multi));

    console.log("\n② 主进程桥与引擎");
    const bridge = await page.evaluate(() => {
      const b = window.ocrBridge;
      return b ? { rec: typeof b.recognize, langs: typeof b.langs } : null;
    });
    ok(!!bridge && bridge.rec === "function" && bridge.langs === "function",
      "preload 暴露 ocrBridge.recognize / ocrBridge.langs", JSON.stringify(bridge));

    const lg = await page.evaluate(() => window.ocrBridge.langs());
    const tags = ((lg && lg.langs) || []).map(l => l.tag);
    ok(!!lg && lg.ok === true && tags.length > 0, "系统里有可用 OCR 语言包", tags.join(","));
    ok(tags.some(t => /^zh/i.test(t)), "含中文简体识别器（zh-Hans-CN）", tags.join(","));

    /* 造一张白底黑字的图（900×300，64px）：这是 WinRT OCR 最舒服的输入形态 */
    const probe = await page.evaluate(async () => {
      const c = document.createElement("canvas"); c.width = 900; c.height = 300;
      const g = c.getContext("2d");
      g.fillStyle = "#fff"; g.fillRect(0, 0, 900, 300);
      g.fillStyle = "#000"; g.font = "64px 'Microsoft YaHei', 'Segoe UI', sans-serif";
      g.fillText("识别测试 2026", 40, 110);
      g.fillText("OCR TEST 123", 40, 220);
      const url = c.toDataURL("image/png");
      const t0 = performance.now();
      const r = await window.ocrBridge.recognize({ dataUrl: url });
      return { r, ms: Math.round(performance.now() - t0), url };
    });
    const pr = probe.r || {};
    ok(pr.ok === true, "引擎对合成图返回 ok", `err=${pr.error || ""}`);
    ok(pr.engine === "windows.media.ocr", "用的是系统 OCR（windows.media.ocr）", String(pr.engine));
    ok(/zh/i.test(String(pr.lang || "")), "引擎语言是中文", String(pr.lang));
    ok(Array.isArray(pr.lines) && pr.lines.length >= 1, "返回了行（不是空数组）", `${(pr.lines || []).length} 行`);
    const probeText = await page.evaluate(l => ocrTextOf(l), pr.lines || []);
    ok(/123/.test(probeText), "认出了数字 123（编码/像素链路是通的）", JSON.stringify(probeText));
    ok(/2026/.test(probeText), "认出了数字 2026", JSON.stringify(probeText));
    ok(probe.ms < 15000, "一次识别在 15s 内（超时阈值 30s 之内）", `${probe.ms}ms / 引擎 ${pr.ms}ms`);
    console.log("       实际耗时：" + probe.ms + "ms（引擎 " + pr.ms + "ms，" + pr.w + "×" + pr.h + "）");

    console.log("\n③ 入口与面板");
    const dom = await page.evaluate(() => ({
      menu: !!document.getElementById("mi-imgfix"),
      more: !!document.getElementById("mi-imgfix-more"),
      modal: !!document.getElementById("modal-imgfix"),
      text: !!document.getElementById("ocr-text"),
      ins: !!document.getElementById("ocr-insert"),
      copy: !!document.getElementById("ocr-copy")
    }));
    ok(dom.menu && dom.more && dom.modal && dom.text && dom.ins && dom.copy,
      "菜单项（右键 + ⋯）/ 弹窗 / 文本框 / 插入 / 复制 都在", JSON.stringify(dom));

    /* 菜单可见性：选中图片才露；选中笔迹要藏（对笔迹跑印刷体 OCR 只会让人失望） */
    const vis = await page.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      if (typeof goCanvas === "function") goCanvas();
      await wait(400);
      const c = document.createElement("canvas"); c.width = 400; c.height = 200;
      const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, 400, 200);
      const url = c.toDataURL("image/png");
      const im = new Image();
      await new Promise(res => { im.onload = res; im.src = url; });
      const img = { type: "image", x: 100, y: 100, w: 400, h: 200, dataUrl: url, img: im, imgLoaded: true, z: 1 };
      S.objs = [img];
      S.sel = [img]; updateSelBox(); draw();
      openCtx(200, 200, false);
      const withImg = getComputedStyle(document.getElementById("mi-imgfix")).display;
      document.getElementById("ctx-menu").classList.remove("show");
      const st = { type: "stroke", points: [{ x: 10, y: 10 }, { x: 60, y: 60 }], color: "#000", width: 4, z: 2 };
      S.objs.push(st); S.sel = [st]; updateSelBox(); draw();
      openCtx(200, 200, false);
      const withInk = getComputedStyle(document.getElementById("mi-imgfix")).display;
      document.getElementById("ctx-menu").classList.remove("show");
      return { withImg, withInk };
    });
    ok(vis.withImg !== "none", "选中图片时「识别图片文字」可见", `display=${vis.withImg}`);
    ok(vis.withInk === "none", "选中笔迹时该菜单项隐藏", `display=${vis.withInk}`);

    console.log("\n④ 端到端：识别 → 插入");
    const e2e = await page.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      /* 干净的历史：撤销断言必须只跨"插入"这一步，否则前面 ③ 里手工塞的对象
         会把历史基线搅乱（撤销回到上一条历史 ≠ 回到 before，读起来像 bug）。 */
      newBoard("OCR 回归"); await wait(500);
      /* 一张有真文字的图 */
      const c = document.createElement("canvas"); c.width = 900; c.height = 260;
      const g = c.getContext("2d");
      g.fillStyle = "#fff"; g.fillRect(0, 0, 900, 260);
      g.fillStyle = "#111"; g.font = "60px 'Microsoft YaHei', 'Segoe UI', sans-serif";
      g.fillText("离线 OCR 456", 40, 100);
      g.fillText("second line 789", 40, 210);
      const url = c.toDataURL("image/png");
      const im = new Image();
      await new Promise(res => { im.onload = res; im.src = url; });
      const img = { type: "image", x: 120, y: 120, w: 900, h: 260, dataUrl: url, img: im, imgLoaded: true, z: 1 };
      commit(() => { S.objs.push(img); });
      S.sel = [img]; updateSelBox(); draw(); await wait(80);
      const before = S.objs.length;

      const t0 = performance.now();
      await ocrSelection();
      const readMs = Math.round(performance.now() - t0);
      const shown = document.getElementById("modal-imgfix").classList.contains("show");
      const txt = document.getElementById("ocr-text").value;
      const meta = document.getElementById("ocr-meta").textContent;

      document.getElementById("ocr-insert").click();
      await wait(120);
      const after = S.objs.length;
      const t = S.objs.find(o => o.type === "text");
      const out = {
        shown, txt, meta, readMs, before, after,
        textObj: !!t, content: t ? t.text : "", fs: t ? t.fontSize : 0,
        atRight: !!(t && t.x >= 120 + 900), selIsText: !!(t && S.sel && S.sel[0] === t),
        stillOpen: document.getElementById("modal-imgfix").classList.contains("show")
      };
      /* 撤销：插入必须走 commit，否则 Ctrl+Z 撤不掉（老 bug 的招牌症状） */
      undo(); await wait(80);
      out.afterUndo = S.objs.length;
      return out;
    });
    ok(e2e.shown, "识别后面板自动弹出", `shown=${e2e.shown}`);
    ok(/456/.test(e2e.txt), "面板里是识别到的文字（含 456）", JSON.stringify(e2e.txt));
    ok(/789/.test(e2e.txt), "第二行也认出来了（多行没有丢）", JSON.stringify(e2e.txt));
    ok(e2e.after === e2e.before + 1, "「插入到白板」新增一个对象", `${e2e.before} → ${e2e.after}`);
    ok(e2e.textObj && /456/.test(e2e.content), "新对象是文本且内容一致", (e2e.content || "").slice(0, 30));
    ok(e2e.fs >= 10 && e2e.fs <= 96, "字号按识别到的字高折回（10~96 之间）", `${e2e.fs}px`);
    ok(e2e.atRight, "落在图片右侧（不压住原图）", `x=${e2e.atRight}`);
    ok(e2e.stillOpen === false, "插入后面板自动关闭", `open=${e2e.stillOpen}`);
    ok(e2e.afterUndo === e2e.before, "插入可撤销（走 commit 而不是裸 push）", `${e2e.after} → ${e2e.afterUndo}`);
    ok(e2e.readMs < 15000, "端到端（含渲染选区 + 起进程）在 15s 内", `${e2e.readMs}ms`);
    console.log("       面板信息：" + e2e.meta);
  } catch (e) {
    fail++;
    console.log("  FAIL 运行异常：" + (e && e.message));
  } finally {
    try { proc.kill(); } catch (e) { }
  }
  console.log(`\n== check-ocr: ${pass} pass / ${fail} fail ==`);
  process.exit(fail ? 1 : 0);
})();
