/* check-lowzoomwidth.js —— 小倍率下线条必须按比例变细（1.4.107 新增）
   用户报：「小倍率下看高倍率下画的线条显示异常粗。」

   根因（`_probe-lowzoomthick.js`，五条线 width=1/1.5/2.6/5/8，dpr=1，
   读屏幕主画布覆盖率积分；norm = 设备厚 / zoom，本应恒等于 width）：
     1.4.106 的 `zoomRef() = max(1,z)` ⇒ zoom<1 时 wmin 恒为 2/dpr（**世界单位**）
     ⇒ 细笔的世界宽度被永久抬到 2。width=1 的笔在 z=0.5 时设备厚 1.0（应 0.5，2 倍粗），
     z=0.2 时 0.5（应 0.2，2.5 倍粗）。粗笔（base ≥ wmin）不受影响 —— 所以一块板上
     "细线和粗线一样粗"，用户读成"异常粗"。
     1.4.107：设备下限 = md·min(1,z)³ ⇒ wmin = md·z²/dpr（z<1）。z≥1 完全不变
     （1.4.104 定下、用户认可的那一档：设备厚恒 2px）。

   判据：
     ① z=1.0 时 w=1 的绝对厚度仍是 2 设备px（不许为了小倍率把基准档改掉）
     ② z=0.5 时 w=1 的归一化厚度回到 1.0 附近（1.4.106 是 2.0）
     ③ z=0.2 时 w=1 的归一化 ≤1.5（1.4.106 是 2.5）
     ④ 粗笔 width=5 在 1.0/0.5/0.2 三档归一化都等于 5（下限从来不该碰它）
     ⑤ 对照 `__RINK_LOWREF=1`（1.4.106 口径）在 z=0.5 必须明显更粗 —— 证明判据灵敏
     ⑥ 缩小过程不退化：`_zoomPending`/`_band` 能正常走完，不卡在过渡态
   用法：node verify/check-lowzoomwidth.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9789);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return; } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}
let pass = 0, fail = 0;
const ok = (c, n, extra) => {
  if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
  else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
};

const PREP = () => {
  window.__sleep = ms => new Promise(r => setTimeout(r, ms));
  newBoard("zloww");
  return window.__sleep(600).then(() => {
    resize();
    S.objs = []; S.sel = []; S.history = []; S.histIdx = -1;
    S.bg = "#ffffff"; S.grid = "none"; S.glx = false; S.tool = "pen";
    const WS = [1, 5];
    for (let i = 0; i < WS.length; i++) {
      const pts = [];
      for (let k = 0; k <= 40; k++) pts.push({ x: 120 + k * 12, y: 140 + i * 120 + Math.sin(k / 6) * 2, p: 0.5 });
      S.objs.push({ type: "stroke", points: pts, color: "#000000", width: WS[i], opacity: 1, z: i + 1,
        pressureMode: false, inkPressure: false, taperOn: false });
    }
    bumpScene(); invalidateScene(); _forceFull = true; draw();
    _cacheN = S.objs.length; _cacheRev = _objsRev;
    window.__WS = WS;
    return { dpr: window.devicePixelRatio || 1 };
  });
};

/* 量两张线在给定倍率下的设备厚度（覆盖率沿 y 积分） */
const MEASURE = (arg) => {
  const [z, lowref] = arg;
  const sleep = window.__sleep;
  return (async () => {
    /* 对照口径 = 1.4.106：zoomRef 只在 __RINK_ZOOMWMIN 分支里被调用，
       所以要同时打开它 + __RINK_LOWREF（zoom<1 一律按 100% 折算）。 */
    window.__RINK_ZOOMWMIN = lowref ? 1 : 0;
    window.__RINK_LOWREF = lowref ? 1 : 0;
    S.zoom = z;
    S.pan = { x: cvW / 2 - 320 * z, y: cvH / 2 - 200 * z };
    bumpScene(); invalidateScene(); _forceFull = true; _cacheReady = false; draw();
    await sleep(140);
    draw();
    for (let i = 0; i < 30 && (_band || _zoomPending); i++) await sleep(100);
    await sleep(150);
    const dpr = window.devicePixelRatio || 1;
    const g = cv.getContext("2d");
    const WS = window.__WS, out = [];
    for (let i = 0; i < WS.length; i++) {
      const wy = 140 + i * 120 + Math.sin(20 / 6) * 2;
      const sx = Math.round((120 + 20 * 12) * z + S.pan.x);
      const sy = Math.round(wy * z + S.pan.y);
      const xd = Math.round(sx * dpr), yd = Math.round(sy * dpr);
      const half = Math.max(6, Math.round(16 * dpr));
      let sum = 0;
      try {
        const img = g.getImageData(Math.max(0, xd), Math.max(0, yd - half), 1, half * 2).data;
        for (let k = 0; k < half * 2; k++) {
          const L = 0.299 * img[k * 4] + 0.587 * img[k * 4 + 1] + 0.114 * img[k * 4 + 2];
          sum += Math.max(0, 1 - L / 255);
        }
      } catch (e) { }
      out.push({ w: WS[i], dev: +sum.toFixed(2), norm: +(sum / z).toFixed(2) });
    }
    return { z: +z.toFixed(3), dpr, band: !!_band, zp: !!_zoomPending, lines: out };
  })();
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--disable-backgrounding-occluded-windows",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-loww-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  let browser = null;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP("http://127.0.0.1:" + PORT);
    const ctx = browser.contexts()[0];
    let win = null;
    while (!win) { const ps = ctx.pages(); if (ps.length) win = ps[0]; else await sleep(200); }
    await sleep(2400);
    const prep = await win.evaluate(PREP);
    console.log(`板 2 条线 width=1 / 5   dpr=${prep.dpr}`);

    const r1 = await win.evaluate(MEASURE, [1.0, false]);
    const r5 = await win.evaluate(MEASURE, [0.5, false]);
    const r2 = await win.evaluate(MEASURE, [0.2, false]);
    const old5 = await win.evaluate(MEASURE, [0.5, true]);
    const lineOf = (r, w) => r.lines.find(l => l.w === w) || { dev: 0, norm: 0 };
    console.log("  z=1.0 " + JSON.stringify(r1.lines));
    console.log("  z=0.5 " + JSON.stringify(r5.lines));
    console.log("  z=0.2 " + JSON.stringify(r2.lines));
    console.log("  z=0.5 旧口径 " + JSON.stringify(old5.lines));

    /* ① 1.4.108：下限 = md/(2·dpr) 的固定世界值 ⇒ dpr1 时 w=1 恰好落在下限上，不被抬。
       设备厚度 = width × z × dpr（等比），不再是 1.4.104 的"钉死 2 设备px"。 */
    const a1 = lineOf(r1, 1);
    ok(Math.abs(a1.dev - 1.0 * 1.0 * r1.dpr) <= 0.35, "① z=1.0 时 width=1 的设备厚度 = 1·z·dpr（等比，不再钉死 2px）",
      `dev=${a1.dev} 期望 ${(1.0 * 1.0 * r1.dpr).toFixed(2)}±0.35`);
    /* ② z=0.5 归一化回落到 1 附近 */
    const b1 = lineOf(r5, 1);
    ok(b1.norm >= 0.6 && b1.norm <= 1.4, "② z=0.5 时 width=1 的归一化厚度回到 1.0 附近（按比例）",
      `norm=${b1.norm}（1.4.106 是 2.0）dev=${b1.dev}`);
    /* ③ z=0.2 不再 2.5 倍粗 */
    const c1 = lineOf(r2, 1);
    ok(c1.norm <= 1.5 && c1.norm >= 0.6, "③ z=0.2 时 width=1 的归一化仍在 1 附近（1.4.106 实测 2.49）",
      `norm=${c1.norm} dev=${c1.dev}`);
    /* ④ 粗笔从不被下限影响 */
    const c5 = lineOf(r2, 5), b5 = lineOf(r5, 5), a5 = lineOf(r1, 5);
    ok(Math.abs(a5.norm - 5) <= 0.6 && Math.abs(b5.norm - 5) <= 0.6 && Math.abs(c5.norm - 5) <= 0.6,
      "④ width=5 在 1.0/0.5/0.2 三档归一化都等于 5（粗笔不受下限影响）",
      `1.0:${a5.norm}  0.5:${b5.norm}  0.2:${c5.norm}`);
    /* ⑤ 对照必须更粗（判据灵敏） */
    const o1 = lineOf(old5, 1);
    ok(o1.norm > b1.norm * 1.35, "⑤ 对照（__RINK_ZOOMWMIN=1 + __RINK_LOWREF=1，1.4.106 口径）在 z=0.5 明显更粗 —— 判据灵敏",
      `旧 ${o1.norm} vs 新 ${b1.norm}`);
    /* ⑥ 缩小后不能卡在过渡态 */
    ok(!r2.band && !r2.zp, "⑥ 缩小落定后没有残留分带/待定缩放", `band=${r2.band} zp=${r2.zp}`);

    const errs = await win.evaluate(() => (window.__errs || []).slice(0, 3));
    ok(errs.length === 0, "⑦ 无页面异常", errs.length ? errs.join(" | ") : "无");
  } catch (e) {
    fail++;
    console.log("  FAIL 脚本异常  [" + (e && e.message || e) + "]");
  } finally {
    console.log("");
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + fail);
    console.log(pass + " PASS / " + fail + " FAIL  (lowzoomwidth)");
    try { await browser?.close(); } catch (e) { }
    try { proc?.kill(); } catch (e) { }
    process.exit(fail ? 1 : 0);
  }
})();
