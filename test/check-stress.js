/* 压力验证：模拟用户真实场景——导入一个含数百条路径的复杂 SVG，然后在上面擦除。
   检查「导入是否成功」+「导入后每帧耗时」+「擦除是否卡」。 */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9351;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitCDP() {
  for (let i = 0; i < 90; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) {}
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}

/* 造一个"字体轮廓"风格的复杂 SVG：420 条带贝塞尔与弧线的 path + 一张内嵌 png */
function makeSvg(n) {
  let body = "";
  for (let i = 0; i < n; i++) {
    const x = (i % 30) * 40, y = Math.floor(i / 30) * 40;
    body += `<path d="M${x} ${y} q8 -12 16 0 t16 0 c6 10 -6 18 -12 12 z" fill="#2b2b2b"/>`;
    body += `<path d="M${x + 2} ${y + 26} a8 8 0 1 1 0.1 0" fill="none" stroke="#8a2be2" stroke-width="2"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 1200 700" width="1200" height="700">
    <defs><linearGradient id="g1"><stop offset="0" stop-color="#ff0055"/><stop offset="1" stop-color="#0044ff"/></linearGradient></defs>
    <rect x="0" y="0" width="1200" height="700" fill="#ffffff"/>
    <g transform="translate(20,20) scale(1.1)">${body}</g>
    <rect x="40" y="600" width="300" height="60" fill="url(#g1)"/>
  </svg>`;
}

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox",
    "--disable-gpu-sandbox", "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-stress-" + process.pid)], { stdio: "ignore", env });
  let ok = true;
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    let win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    if (!win) { await sleep(1500); win = ctx.pages()[0]; }
    await win.waitForLoadState("domcontentloaded");
    await sleep(2000);
    const errs = [];
    win.on("pageerror", e => errs.push(e.message));

    const svg = makeSvg(420);
    console.log("SVG 大小：" + (svg.length / 1024).toFixed(0) + " KB，path 元素 " + (420 * 2) + " 个");

    const imp = await win.evaluate(async (src) => {
      goCanvas();
      S.renderMode = "webgl2"; wbGL.mode = "webgl2"; if (!wbGL.ok) wbGL.init();
      const D = window.devicePixelRatio || 1;
      dpr = D; cvW = 1200; cvH = 800;
      cv.width = Math.round(cvW * D); cv.height = Math.round(cvH * D);
      ctx.setTransform(D, 0, 0, D, 0, 0);
      wbGL.resize();
      S.objs.length = 0; S.sel.length = 0; S.boards = [];
      const t0 = performance.now();
      await importSVG(src, "stress.svg");
      const ms = performance.now() - t0;
      await new Promise(r => setTimeout(r, 300));
      const types = {};
      S.objs.forEach(o => types[o.type] = (types[o.type] || 0) + 1);
      return { ms: +ms.toFixed(0), n: S.objs.length, types: JSON.stringify(types) };
    }, svg);
    console.log("导入耗时 " + imp.ms + "ms，对象 " + imp.n + "  " + imp.types);

    const frame = await win.evaluate(() => {
      const bench = (fn, n) => { fn(); const t0 = performance.now(); for (let i = 0; i < n; i++) { S.pan.x += 0.5; fn(); } return (performance.now() - t0) / n; };
      const drawMs = bench(() => draw(), 40);
      /* 擦除：横向扫过整幅，40 次移动 */
      const t0 = performance.now();
      for (let k = 0; k < 40; k++) {
        const x = 40 + k * 28;
        eraseLive([{ x, y: 300 }, { x: x + 3, y: 302 }], 14);
        draw(true);
      }
      const eraseMs = (performance.now() - t0) / 40;
      return { drawMs: +drawMs.toFixed(2), eraseMs: +eraseMs.toFixed(2), left: S.objs.length };
    });
    console.log("导入后 draw：" + frame.drawMs + " ms/帧（含 GL 拼批）");
    console.log("擦除：" + frame.eraseMs + " ms/次移动，擦完剩 " + frame.left + " 个对象");
    if (frame.drawMs > 16) { ok = false; console.log("  → 单帧超过 16ms，仍会掉帧"); }
    else console.log("  → 单帧 <16ms，60fps 有余量");

    /* 再测一次：把缩放拉到 6 倍，确认加密细分后不会爆帧 */
    const zoomPerf = await win.evaluate(() => {
      const bench = (fn, n) => { fn(); const t0 = performance.now(); for (let i = 0; i < n; i++) { S.pan.x += 0.5; fn(); } return (performance.now() - t0) / n; };
      S.zoom = 6; draw();
      return { z6: +bench(() => draw(), 20).toFixed(2), verts: wbGL._frameVerts ? wbGL._frameVerts.length : 0 };
    });
    console.log("zoom=6 draw：" + zoomPerf.z6 + " ms/帧，顶点 " + zoomPerf.verts);
    if (zoomPerf.z6 > 30) { ok = false; console.log("  → 放大后过重"); }

    if (errs.length) { ok = false; console.log("页面错误：", errs.slice(0, 3)); }
    else console.log("无页面错误");
  } catch (e) {
    console.error("失败:", e.message);
    ok = false;
  } finally {
    try { proc.kill(); } catch (e) {}
    setTimeout(() => process.exit(ok ? 0 : 1), 300);
  }
})();
