/* 视觉验证：固定坐标放一条曲线 + 一个 SVG path，分别 zoom=1/6/12 截图。
   目的：肉眼确认放大后线条是否还由"一段段直线"拼成。 */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9349;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitCDP() {
  for (let i = 0; i < 90; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) {}
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox",
    "--disable-gpu-sandbox", "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-vis-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    let win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    if (!win) { await sleep(1500); win = ctx.pages()[0]; }
    await win.waitForLoadState("domcontentloaded");
    await sleep(2000);

    await win.evaluate(() => {
      goCanvas();
      try { closePop(); } catch (e) {}
      S.renderMode = "webgl2"; wbGL.mode = "webgl2"; if (!wbGL.ok) wbGL.init();
      const D = window.devicePixelRatio || 1;
      dpr = D; cvW = 720; cvH = 520;
      cv.width = Math.round(cvW * D); cv.height = Math.round(cvH * D);
      cv.style.width = cvW + "px"; cv.style.height = cvH + "px";
      ctx.setTransform(D, 0, 0, D, 0, 0);
      wbGL.resize();
      S.objs.length = 0; S.sel.length = 0;
      const a = [];
      for (let i = 0; i <= 8; i++) a.push({ x: 8 + i * 55, y: 40 + Math.sin(i / 1.4) * 34, p: 0.55 });
      S.objs.push({ type: "stroke", points: a, width: 6, color: "#1f1f1f", opacity: 1, z: 1 });
      S.objs.push({ type: "svgpath", d: "M8 92 C 40 62, 80 122, 120 92 S 176 62, 208 92",
        fill: null, stroke: "#c0392b", sw: 4, op: 1, m: [1, 0, 0, 1, 0, 0], z: 2, x: 0, y: 0, w: 208, h: 100, fr: "nonzero" });
    });

    for (const [tag, z] of [["z1", 1], ["z6", 6], ["z12", 12]]) {
      const info = await win.evaluate((z) => {
        S.zoom = z;
        /* 让世界点 (60,60)（曲线中段）恒落在屏幕 (300,260) */
        S.pan = { x: 300 - 120 * z, y: 260 - 60 * z };
        draw();
        const segs = (wbGL._lastSegs || []).map(s => s.kind + ":" + (s.count || (s.it && s.it.subp ? s.it.subp.length : "")));
        return { active: wbGL.active(), segs: segs.join("|"), verts: wbGL._frameVerts ? wbGL._frameVerts.length : 0 };
      }, z);
      await sleep(350);
      const png = await win.screenshot({ clip: { x: 0, y: 40, width: 720, height: 520 } });
      fs.writeFileSync(path.join(__dirname, `before-${tag}.png`), png);
      console.log(tag, JSON.stringify(info));
    }
  } catch (e) {
    console.error("失败:", e.message);
  } finally {
    try { proc.kill(); } catch (e) {}
    setTimeout(() => process.exit(0), 300);
  }
})();
