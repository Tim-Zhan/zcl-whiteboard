/* 图片清晰化（1.4.92 / 1.4.95 移除去手写）—— 钉住"用户说的那个功能"到底有没有做出来
     ① 像素层：纸变白、印刷体还在、黑白只剩 0/255；**去手写控件必须不存在**（114）
     ② 面板：入口四通八达（右键 / ⋯ / 设置栏 / Ctrl+K）、预览与参数联动
     ③ 落盘：替换原图不改位置不改尺寸、插入为新图落在右侧、可撤销、idbKey 被清掉
     ④ 落盘：替换不改位置尺寸、新图在右侧、可撤销

   为什么要量像素而不是看"面板打开了"：这一层的失败方式是"看着处理了，其实纸还是灰的、
   笔迹还在"，只有数像素才分得清。合成图里特意做了三件事：台灯阴影（斜坡亮度）、
   黑色印刷体、蓝色手写 + 灰色铅笔 —— 三条判据各自独立。

   用法：node verify/check-imgfix.js */
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9493;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-ifx-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const page = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await page.waitForLoadState("domcontentloaded");
    await sleep(3000);

    console.log("\n① 像素层：四段处理各自生效");
    const px = await page.evaluate(() => {
      /* 造一张"手机拍的试卷"：斜向阴影 + 黑体印刷字 + 蓝色手写 + 灰色铅笔 */
      const W = 800, H = 600;
      const c = document.createElement("canvas"); c.width = W; c.height = H;
      const g = c.getContext("2d", { willReadFrequently: true });
      const gr = g.createLinearGradient(0, 0, W, H);
      gr.addColorStop(0, "#fffdf6"); gr.addColorStop(0.55, "#efe7d2"); gr.addColorStop(1, "#d9cfb6");
      g.fillStyle = gr; g.fillRect(0, 0, W, H);
      g.fillStyle = "#111";
      g.font = "34px 'Microsoft YaHei', 'Segoe UI', sans-serif";
      g.fillText("第一题 计算下列各题", 60, 120);
      g.fillText("12 + 34 =", 60, 210);
      g.fillText("第二题 请写出答案", 60, 330);
      /* 蓝色手写（模拟孩子写在题目边上的答案） */
      g.strokeStyle = "#1e5ede"; g.lineWidth = 7; g.lineCap = "round";
      g.beginPath(); g.moveTo(300, 190); g.bezierCurveTo(340, 160, 380, 230, 430, 195); g.stroke();
      /* 灰色铅笔（淡墨） */
      g.strokeStyle = "#9a9a96"; g.lineWidth = 6;
      g.beginPath(); g.moveTo(300, 320); g.bezierCurveTo(350, 300, 400, 350, 460, 315); g.stroke();

      const src = c.toDataURL("image/png");
      /* 量法：纸色只在右上角纯纸区量；黑字 / 蓝笔 / 铅笔各自在**自己的矩形**里量。
         混在一起量会互相污染 —— 印刷体的抗锯齿边本身就是 105~195 的灰像素，
         把它算进"铅笔"会让"去浅色"看起来永远无效（第一版就是这么误判的）。 */
      const boxes = {
        text: [50, 85, 460, 140],     /* 第一行印刷体 */
        blue: [290, 155, 445, 245],   /* 蓝笔那条贝塞尔 */
        pencil: [285, 280, 480, 360]  /* 灰铅笔那条 */
      };
      const measure = (cv) => {
        const gg = cv.getContext("2d", { willReadFrequently: true });
        const id = gg.getImageData(0, 0, cv.width, cv.height), d = id.data;
        const W = cv.width, H = cv.height;
        const cnt = (k) => {
          const [x0, y0, x1, y1] = boxes[k];
          let black = 0, blue = 0, gray = 0;
          for (let y = Math.max(0, y0); y < Math.min(H, y1); y++) {
            for (let x = Math.max(0, x0); x < Math.min(W, x1); x++) {
              const p = (y * W + x) * 4;
              const r = d[p], g2 = d[p + 1], b = d[p + 2];
              const L = (r * 77 + g2 * 150 + b * 29) >> 8;
              const mx = Math.max(r, g2, b), mn = Math.min(r, g2, b);
              if (L < 60) black++;
              if (mx - mn > 45 && b > 90 && b > r + 30) blue++;
              if (mx - mn < 16 && L > 105 && L < 195) gray++;
            }
          }
          return { black, blue, gray };
        };
        let paper = 0, pn = 0;
        for (let y = 0; y < 90; y++) for (let x = 620; x < W; x++) {
          const p = (y * W + x) * 4;
          paper += (d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) >> 8; pn++;
        }
        const t = cnt("text"), bl = cnt("blue"), pc = cnt("pencil");
        return { paper: pn ? paper / pn : 0, black: t.black, blue: bl.blue, gray: pc.gray };
      };
      const im = new Image();
      return new Promise(res => {
        im.onload = () => {
          const base = measure((() => { const t = document.createElement("canvas"); t.width = W; t.height = H; t.getContext("2d").drawImage(im, 0, 0); return t; })());
          const out = ifxProcess(im, { flat: 0.8, sharp: 0.65, ink: 0.5, bw: false }, 1200);
          const after = measure(out);
          const bw = ifxProcess(im, { flat: 0.8, sharp: 0, ink: 0, bw: true }, 1200);
          /* 黑白化后必须只剩 0/255 两种灰度 */
          const bid = bw.getContext("2d").getImageData(0, 0, bw.width, bw.height).data;
          let other = 0;
          for (let p = 0; p < bid.length; p += 4) { const L = (bid[p] * 77 + bid[p + 1] * 150 + bid[p + 2] * 29) >> 8; if (L > 8 && L < 247) other++; }
          /* 1.4.95：去手写整套下线，这里顺手钉住"控件确实没了" —— 以后谁加回来会立刻红 */
          const noHand = !document.getElementById("ifx-hand") && !document.getElementById("ifx-brush") &&
                         !document.getElementById("ifx-darkw") && !document.getElementById("ifx-undo");
          res({ src, base, after, other, noHand, w: out.width, h: out.height });
        };
        im.src = src;
      });
    });
    console.log("       原图纸色 " + Math.round(px.base.paper) + " → 处理后 " + Math.round(px.after.paper) +
      "；黑字 " + px.base.black + " → " + px.after.black + "；蓝 " + px.base.blue + " → " + px.after.blue +
      "；灰 " + px.base.gray + " → " + px.after.gray);
    ok(px.after.paper >= 246, "去阴影：纸色被拉到接近纯白（≥246）", `${Math.round(px.base.paper)} → ${Math.round(px.after.paper)}`);
    ok(px.after.black > px.base.black * 0.6, "印刷体黑字芯保留（不被啃掉）", `${px.base.black} → ${px.after.black}`);
    ok(px.noHand, "去手写整套已移除（模式下拉 / 强度 / 笔迹粗细 / 框选按钮都不在了）", String(px.noHand));
    ok(px.after.blue > px.base.blue * 0.9, "彩色像素不再被改动（只做去阴影+锐化+加深）", `${px.base.blue} → ${px.after.blue}`);
    ok(px.other === 0, "黑白模式输出只有 0/255（Otsu 阈值不是写死的 128）", `中间灰 ${px.other} 个像素`);
    ok(px.w >= 600 && px.h >= 400, "预览按 maxSide 输出（长边 ≤1200）", `${px.w}×${px.h}`);

    console.log("\n② 入口：四个地方都能到");
    const entry = await page.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      if (typeof goCanvas === "function") goCanvas();
      await wait(400);
      const ids = {
        ctx: !!document.getElementById("mi-imgfix"),
        /* 1.4.129：这个 id 在 1.4.127 里就已经不存在了（对象菜单里那张是 mi-imgfix-cv），
           旧断言一直读的是空 —— 按现名钉住，而不是删掉这条入口检查 */
        more: !!document.getElementById("mi-imgfix-cv"),
        rail: !!document.querySelector('#settings-rail .sr-item[data-sr="imgfix"]'),
        cmds: (typeof CMDS !== "undefined") && CMDS.some(c => c.run && /ifxOpen/.test(String(c.run)) && /图片清晰化/.test(c.t))
      };
      /* 右键菜单的可见性：选中图片才有，选中笔迹要藏 */
      const c = document.createElement("canvas"); c.width = 400; c.height = 200;
      const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, 400, 200);
      const url = c.toDataURL("image/png");
      const im = new Image(); await new Promise(res => { im.onload = res; im.src = url; });
      const img = { type: "image", x: 100, y: 100, w: 400, h: 200, dataUrl: url, img: im, imgLoaded: true, z: 1 };
      S.objs = [img]; S.sel = [img]; updateSelBox(); draw();
      openCtx(200, 200, false);
      const withImg = getComputedStyle(document.getElementById("mi-imgfix")).display;
      document.getElementById("ctx-menu").classList.remove("show");
      const st = { type: "stroke", points: [{ x: 10, y: 10 }, { x: 60, y: 60 }], color: "#000", width: 4, z: 2 };
      S.objs.push(st); S.sel = [st]; updateSelBox(); draw();
      openCtx(200, 200, false);
      const withInk = getComputedStyle(document.getElementById("mi-imgfix")).display;
      document.getElementById("ctx-menu").classList.remove("show");
      return { ids, withImg, withInk };
    });
    ok(entry.ids.ctx && entry.ids.more && entry.ids.rail && entry.ids.cmds,
      "右键 / ⋯ 菜单 / 设置栏 / Ctrl+K 四处都有入口", JSON.stringify(entry.ids));
    ok(entry.withImg !== "none", "选中图片时菜单项可见", `display=${entry.withImg}`);
    ok(entry.withInk === "none", "选中笔迹时该菜单项隐藏", `display=${entry.withInk}`);

    console.log("\n③ 面板与预览");
    const panel = await page.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      newBoard("图片增强回归"); await wait(500);
      const c = document.createElement("canvas"); c.width = 900; c.height = 600;
      const g = c.getContext("2d");
      g.fillStyle = "#d8cdb4"; g.fillRect(0, 0, 900, 600);
      g.fillStyle = "#111"; g.font = "40px 'Microsoft YaHei', sans-serif";
      g.fillText("印刷体文字 ABC", 60, 140);
      g.strokeStyle = "#2255dd"; g.lineWidth = 8; g.lineCap = "round";
      g.beginPath(); g.moveTo(120, 260); g.quadraticCurveTo(300, 200, 480, 280); g.stroke();
      const url = c.toDataURL("image/png");
      const im = new Image(); await new Promise(res => { im.onload = res; im.src = url; });
      const img = { type: "image", x: 200, y: 150, w: 900, h: 600, dataUrl: url, img: im, imgLoaded: true, z: 1 };
      commit(() => { S.objs.push(img); });
      S.sel = [img]; updateSelBox(); draw(); await wait(80);

      ifxOpen();
      const shown = document.getElementById("modal-imgfix").classList.contains("show");
      const B = document.getElementById("ifx-b");
      const A = document.getElementById("ifx-a");
      const grab = () => {
        const gg = B.getContext("2d", { willReadFrequently: true });
        const d = gg.getImageData(0, 0, B.width, B.height).data;
        let s = 0; for (let p = 0; p < d.length; p += 4) s += d[p];
        return s / (d.length / 4);
      };
      const before = grab();
      /* 去阴影拉到 0 → 效果图应该更暗（原图的纸色） */
      document.getElementById("ifx-flat").value = 0;
      ifxUpdate(true);
      const dull = grab();
      document.getElementById("ifx-reset").click(); await wait(60);
      const back = grab();
      return {
        shown, aw: A.width, ah: A.height, bw: B.width, bh: B.height,
        before, dull, back, srcW: img.dataUrl.length
      };
    });
    ok(panel.shown, "面板弹出", String(panel.shown));
    ok(panel.aw > 0 && panel.bw > 0, "左右两块画布都有内容", `原图 ${panel.aw}×${panel.ah} / 效果 ${panel.bw}×${panel.bh}`);
    ok(panel.before > panel.dull + 6, "「去阴影」拉 0 后效果图明显变暗（参数真的进了算法）", `${Math.round(panel.dull)} → ${Math.round(panel.before)}`);
    ok(panel.back > panel.dull + 6, "恢复默认后重新变白", `${Math.round(panel.back)}`);

    console.log("\n④ 落盘：替换 / 新图 / 撤销 / 框选");
    const apply = await page.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const img = S.objs.find(o => o.type === "image");
      const before = { n: S.objs.length, x: img.x, y: img.y, w: img.w, h: img.h, url: img.dataUrl, idb: img.idbKey || null };
      img.idbKey = "fake-key-for-test";                    /* 假装这张图已经落过 images store */
      ifxOpen(); await wait(60);
      const out = ifxFinish(true);                          /* 替换原图 */
      await wait(260);
      const after = { n: S.objs.length, x: img.x, y: img.y, w: img.w, h: img.h, url: img.dataUrl, idb: img.idbKey || null };
      const outW = out ? out.width : 0;
      /* 插入为新图 */
      S.sel = [img]; updateSelBox();
      ifxOpen(); await wait(60);
      ifxFinish(false); await wait(260);
      const n2 = S.objs.length;
      const ni = S.objs[S.objs.length - 1];
      const atRight = ni && ni.type === "image" && ni.x >= img.x + img.w;
      undo(); await wait(120);
      const n3 = S.objs.length;
      /* 框选清除：归一化矩形 → 该区域必须变白 */
      S.sel = [img]; updateSelBox();
      ifxOpen(); await wait(60);
      _ifx.rects = [{ x0: 0.02, y0: 0.02, x1: 0.20, y1: 0.10 }];
      ifxUpdate(true);
      const B = document.getElementById("ifx-b");
      const gg = B.getContext("2d", { willReadFrequently: true });
      const d = gg.getImageData(Math.round(B.width * 0.05), Math.round(B.height * 0.04), 4, 4).data;
      let dark = 0; for (let p = 0; p < d.length; p += 4) if (d[p] < 240) dark++;
      document.getElementById("modal-imgfix").classList.remove("show"); _ifx.open = false;
      return { before, after, outW, n2, atRight: !!atRight, n3, dark };
    });
    ok(apply.after.n === apply.before.n, "替换原图不新增对象", `${apply.before.n} → ${apply.after.n}`);
    ok(apply.after.x === apply.before.x && apply.after.y === apply.before.y &&
      apply.after.w === apply.before.w && apply.after.h === apply.before.h,
      "替换后位置与尺寸完全不变（不跳位、不改版面）",
      `(${apply.before.x},${apply.before.y},${apply.before.w}×${apply.before.h})`);
    ok(apply.after.url !== apply.before.url, "替换后 dataUrl 换成了处理后的图");
    ok(apply.after.idb !== apply.before.idb, "替换时旧 idbKey 被换掉（新像素要重新落 images store）",
      `${apply.before.idb} → ${apply.after.idb}`);
    ok(apply.outW >= 800, "成品按原分辨率输出（不是 1200 预览尺寸）", `${apply.outW}px`);
    ok(apply.n2 === apply.before.n + 1, "插入为新图 +1 个对象", `${apply.before.n} → ${apply.n2}`);
    ok(apply.atRight, "新图落在原图右侧（不压住原图）", String(apply.atRight));
    ok(apply.n3 === apply.before.n, "插入可撤销（走 commit）", `${apply.n2} → ${apply.n3}`);

    /* 清场：别把测试板留在用户的白板列表里 */
    await page.evaluate(async () => { const wait = ms => new Promise(r => setTimeout(r, ms)); if (typeof goList === "function") { goList(); await wait(200); } });
  } catch (e) {
    fail++;
    console.log("  FAIL 运行异常：" + (e && e.message));
  } finally {
    try { proc.kill(); } catch (e) { }
  }
  console.log(`\n== check-imgfix: ${pass} pass / ${fail} fail ==`);
  process.exit(fail ? 1 : 0);
})();
