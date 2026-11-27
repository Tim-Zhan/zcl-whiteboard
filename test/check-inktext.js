/* 整段手写转文字（1.4.92）—— 官方 InkAnalysis 的 Line / Paragraph 分组
     ① 纯函数：行判据（垂直重叠 >42%）、段判据（行距 >0.85 行高）、中英混排空格
     ② 链路：把引擎返回的 words 灌进 inkToText → 每段一个文本对象、位置/字号/换行正确
     ③ 撤销与菜单：走 commit（Ctrl+Z 可撤）、菜单项只在选中墨迹时露出、Ctrl+K 能搜到

   为什么用桩喂 words 而不是真画字：这一层要验的是**分组与落字**（我们的代码），
   不是微软的识别率 —— 用真手写当输入会让测试变成"识别器今天心情如何"。
   引擎真活着这件事由 check-ink / check-inkshape 钉。

   用法：node verify/check-inktext.js */
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9495;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-inktx-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const page = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await page.waitForLoadState("domcontentloaded");
    await sleep(3000);

    console.log("\n① 纯函数：行 / 段分组");
    const g = await page.evaluate(() => {
      const W = (t, x, y, w, h) => ({ text: t, x, y, w, h });
      /* 两行字，行内三个词；第二行与第一行垂直重叠 60%（同一段） */
      const twoLines = [
        W("第一", 100, 100, 60, 50), W("行", 170, 102, 30, 46), W("ABC", 210, 104, 80, 44),
        W("第二", 100, 168, 60, 50), W("行", 170, 170, 30, 46), W("DEF", 210, 172, 80, 44)
      ];
      /* 第三段在很下面（行距远大于行高） */
      const withPara = twoLines.concat([W("很", 100, 420, 60, 50), W("远", 170, 421, 30, 49)]);
      const p2 = window.__inkGroupWords(withPara);
      const p1 = window.__inkGroupWords(twoLines);
      /* 完全不相邻的两块（窄行右移）不该并成一行 */
      const split = window.__inkGroupWords([W("左", 0, 100, 40, 40), W("右", 300, 300, 40, 40)]);
      return {
        lines1: p1.length, text1: p1[0] ? p1[0].text : "", fs1: p1[0] ? p1[0].fontSize : 0,
        x1: p1[0] ? p1[0].x : 0, w1: p1[0] ? p1[0].w : 0,
        paras: p2.length, texts: p2.map(p => p.text),
        split: split.length
      };
    });
    ok(g.lines1 === 1, "两行中文 + 英文词被并成 1 段", `paras=${g.lines1}`);
    ok(g.text1 === "第一行ABC\n第二行DEF", "段内换行用 \\n，中文之间不补空格、英文前补空格", JSON.stringify(g.text1));
    ok(g.fs1 >= 44 && g.fs1 <= 51, "字号取行高（44~51）", `${g.fs1}px`);
    ok(Math.abs(g.x1 - 100) < 0.5 && Math.abs(g.w1 - 190) < 1, "段框按行内最左/最右算（100→290 = 190）", `x=${g.x1} w=${Math.round(g.w1)}`);
    ok(g.paras === 2, "行距远大于行高 → 断成 2 段", `paras=${g.paras}`);
    ok(g.split === 2, "离得很远的两块不会被并成一行/一段", `paras=${g.split}`);

    console.log("\n② 链路：words → 文本对象（引擎用桩）");
    const run = await page.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      newBoard("整段转文字回归"); await wait(500);
      /* 画 4 条"墨迹"当输入（内容不重要，桩不会看） */
      commit(() => {
        for (let i = 0; i < 4; i++) S.objs.push({
          type: "stroke", color: "#111111", width: 3, z: i + 1,
          points: [{ x: 100 + i * 40, y: 100 }, { x: 120 + i * 40, y: 140 }]
        });
      });
      draw();
      S.sel = S.objs.slice();
      const before = S.objs.length;
      const real = inkEngineCall;
      window.__stubCalls = 0;
      inkEngineCall = async () => {
        window.__stubCalls++;
        return {
          status: "Updated",
          words: [
            { text: "这是", x: 100, y: 200, w: 50, h: 46 }, { text: "一行", x: 155, y: 201, w: 50, h: 45 },
            { text: "字", x: 210, y: 202, w: 30, h: 44 },
            { text: "第二行", x: 100, y: 262, w: 110, h: 46 }
          ],
          shapes: []
        };
      };
      let okRun = false;
      try { okRun = await inkToText(); } finally { inkEngineCall = real; }
      await wait(120);
      const t = S.objs.filter(o => o.type === "text");
      const out = {
        okRun, calls: window.__stubCalls, before, after: S.objs.length,
        texts: t.length, body: t[0] ? t[0].text : "", fs: t[0] ? t[0].fontSize : 0,
        x: t[0] ? t[0].x : 0, y: t[0] ? t[0].y : 0, selIsText: !!(S.sel[0] && S.sel[0].type === "text"),
        strokesKept: S.objs.filter(o => o.type === "stroke").length
      };
      undo(); await wait(100);
      out.afterUndo = S.objs.length;
      return out;
    });
    ok(run.okRun === true, "inkToText 返回成功", String(run.okRun));
    ok(run.calls === 1, "一次调用拿回全部词（不是每段调一次）", `${run.calls} 次`);
    ok(run.texts === 1, "两行同一段 → 只生成 1 个文本对象", `${run.texts} 个`);
    ok(run.body === "这是一行字\n第二行", "内容按行换行", JSON.stringify(run.body));
    ok(run.fs >= 44 && run.fs <= 48, "字号按行高折回", `${run.fs}px`);
    ok(Math.abs(run.x - 100) < 2 && run.y > 200 && run.y < 260, "落在原墨迹位置（不跳到远处）", `x=${run.x} y=${run.y}`);
    ok(run.selIsText, "插入后自动选中新文本（可以直接拖走/改字号）", String(run.selIsText));
    ok(run.strokesKept === 4, "原笔迹保留（不是转完就没了）", `${run.strokesKept} 条`);
    ok(run.afterUndo === run.before, "可撤销（走 commit）", `${run.after} → ${run.afterUndo}`);

    console.log("\n③ 入口");
    const menu = await page.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const el = document.getElementById("mi-inktext");
      const exist = !!el;
      const cmds = (typeof CMDS !== "undefined") && CMDS.some(c => /inkToText/.test(String(c.run)) && /手写转文字/.test(c.t));
      /* 选中墨迹 → 露出 */
      const strokes = S.objs.filter(o => o.type === "stroke");
      S.sel = strokes.slice(0, 1); updateSelBox(); draw();
      openCtx(300, 300, false);
      const withInk = el ? getComputedStyle(el).display : "missing";
      document.getElementById("ctx-menu").classList.remove("show");
      /* 只选图片 → 藏 */
      const c = document.createElement("canvas"); c.width = 100; c.height = 80;
      const url = c.toDataURL("image/png");
      const im = new Image(); await new Promise(r => { im.onload = r; im.src = url; });
      const img = { type: "image", x: 400, y: 400, w: 100, h: 80, dataUrl: url, img: im, imgLoaded: true, z: 9 };
      S.objs.push(img); S.sel = [img]; updateSelBox(); draw();
      openCtx(420, 420, false);
      const withImg = el ? getComputedStyle(el).display : "missing";
      document.getElementById("ctx-menu").classList.remove("show");
      return { exist, cmds, withInk, withImg };
    });
    ok(menu.exist, "右键菜单里有「整段手写转文字」", String(menu.exist));
    ok(menu.cmds, "Ctrl+K 能搜到（命令面板有条目）", String(menu.cmds));
    ok(menu.withInk !== "none", "选中墨迹时露出", `display=${menu.withInk}`);
    ok(menu.withImg === "none", "只选图片时隐藏", `display=${menu.withImg}`);

    await page.evaluate(async () => { const w = ms => new Promise(r => setTimeout(r, ms)); if (typeof goList === "function") { goList(); await w(200); } });
  } catch (e) {
    fail++;
    console.log("  FAIL 运行异常：" + (e && e.message));
  } finally {
    try { proc.kill(); } catch (e) { }
  }
  console.log(`\n== check-inktext: ${pass} pass / ${fail} fail ==`);
  process.exit(fail ? 1 : 0);
})();
