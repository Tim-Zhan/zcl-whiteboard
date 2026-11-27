/* check-widthsteady.js —— 「所有情况下线条粗细都一致」（1.4.108）
   用户 1.4.107 报：「它虽然不会突然跳了，但线条的粗细老是突然变，在缩放、拖拽、
   或者使用橡皮擦的时候。」
   根因：resolveFlags 的 wmin 曾是 zoom 的函数（md/(dpr·zoomRef())），而几何缓存按 15%
   对数网格量化 ⇒ ① 缩放跨格时整屏细笔换一份轮廓，宽度跳一档；② 任何"当前 zoom ≠
   画缓存时的 zoom"的时刻（拖拽局部重绘 / 擦除脏区 / 分带细化 / GL 层重建），
   同一画面并存两种粗细。
   修法：wmin 与 zoom 解耦 = 固定世界值 md/(2·dpr)（= 200% 屏幕口径 = 导出口径）。

   本脚本钉五组：
     A 数据层：wmin 跨 0.2~3.0 六个倍率完全相同
     B 几何层：同一笔画的几何缓存键跨倍率只有 1 种（真的复用同一份轮廓）
     C 画面层：连续缩放 1.00→2.60，每档归一化厚度恒定（等比，无台阶）
     D 场景层：稳态 / 拖拽中 / 橡皮擦中 / 擦除后 —— 同一倍率下厚度完全一致
     E 灵敏度：回滚口径 __RINK_ZOOMWMIN=1 必须出现 ≥2 种几何键（否则本脚本测不出东西）
   回滚：window.__RINK_ZOOMWMIN=1（恢复 1.4.107 的随倍率口径） */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9851);
const DPR = process.env.WB_DPR || "1.5";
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
  newBoard("wsteady");
  return window.__sleep(600).then(() => {
    resize();
    S.objs = []; S.sel = []; S.history = []; S.histIdx = -1;
    S.bg = "#ffffff"; S.grid = "none"; S.tool = "pen";
    const WS = [1.2, 2.4, 5];
    for (let i = 0; i < WS.length; i++) {
      const pts = [];
      for (let k = 0; k <= 30; k++) pts.push({ x: 120 + k * 16, y: 150 + i * 100, p: 0.5 });
      S.objs.push({ type: "stroke", points: pts, color: "#000000", width: WS[i], opacity: 1,
        z: i + 1, pressureMode: false, inkPressure: false, taperOn: false });
    }
    bumpScene(); invalidateScene(); _forceFull = true; draw();
    _cacheN = S.objs.length; _cacheRev = _objsRev;
    window.__WS = WS; window.__LY = [150, 250, 350];
    /* 页内测量：三条线在世界 x=320 处的设备厚度（21 列平均，消 AA 相位） */
    window.__m = function (tag) {
      const dpr = window.devicePixelRatio || 1;
      const g = cv.getContext("2d");
      const rows = [];
      for (let i = 0; i < window.__WS.length; i++) {
        const wy = window.__LY[i];
        const sx = Math.round(320 * S.zoom + S.pan.x);
        const sy = Math.round(wy * S.zoom + S.pan.y);
        const xd = Math.round(sx * dpr), yd = Math.round(sy * dpr);
        const half = Math.max(8, Math.round(20 * dpr));
        let acc = 0, got = 0;
        for (let c = -10; c <= 10; c++) {
          let sum = 0;
          try {
            const img = g.getImageData(Math.max(0, xd + c), Math.max(0, yd - half), 1, half * 2).data;
            for (let k = 0; k < half * 2; k++) {
              const L = 0.299 * img[k * 4] + 0.587 * img[k * 4 + 1] + 0.114 * img[k * 4 + 2];
              sum += Math.max(0, 1 - L / 255);
            }
            acc += sum; got++;
          } catch (e) { }
        }
        const dev = got ? acc / got : 0;
        rows.push({ w: window.__WS[i], dev: +dev.toFixed(2),
          norm: +(dev / (S.zoom * dpr)).toFixed(3) });
      }
      let wq = "";
      try { wq = (S.objs[0]._inkKey || "").split("|").filter(s => /^w-?\d+t/.test(s)).join(","); } catch (e) { }
      return { tag: tag, z: +S.zoom.toFixed(3), dpr: dpr, key: wq, rows: rows };
    };
    return { cvW: cvW, cvH: cvH, dpr: window.devicePixelRatio || 1 };
  });
};

/* 设定倍率并落定后测量 */
const AT = (z) => {
  const sleep = window.__sleep;
  return (async () => {
    S.zoom = z;
    S.pan = { x: cvW / 2 - 320 * z, y: cvH / 2 - 250 * z };
    bumpScene(); invalidateScene(); _forceFull = true; _cacheReady = false; draw();
    await sleep(170); draw();
    for (let i = 0; i < 25 && (_band || _zoomPending); i++) await sleep(100);
    await sleep(220); draw(); await sleep(90);
    return window.__m("z=" + z.toFixed(2));
  })();
};

/* A：数据层 —— 六个倍率下 resolveFlags().wmin / tip 必须完全相同 */
const FLAGS = () => {
  const out = [];
  const keep = S.zoom;
  const zs = [0.2, 0.5, 1.0, 1.5, 2.2, 3.0];
  for (const z of zs) {
    S.zoom = z;
    const f = wbInk.resolveFlags(S.objs[0]);
    out.push({ z: z, wmin: +f.wmin.toFixed(4), tip: f.tip, rbase: +f.rbase.toFixed(4) });
  }
  S.zoom = keep;
  return out;
};

/* B/E：跨倍率收集几何键（每档都清一次对象缓存，逼它重新走 cached()） */
const KEYS = () => {
  const out = [];
  const zs = [1.0, 1.2, 1.5, 1.8, 2.2, 2.6];
  for (const z of zs) {
    S.zoom = z;
    for (const o of S.objs) { delete o._inkKey; delete o._inkOl; }
    const f = wbInk.resolveFlags(S.objs[0]);
    const ol = wbInk.cached(S.objs[0]);
    out.push({ z: z, key: (S.objs[0]._inkKey || "").split("|").filter(s => /^w-?\d+t/.test(s)).join(","),
      /* 只要求"真的产出了轮廓对象"：字段名随实现变（m / rows / segs），不猜 */
      got: ol ? 1 : 0, shape: ol ? (Object.keys(ol).join(",")) : "", wmin: +f.wmin.toFixed(4) });
  }
  return out;
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=" + DPR, "--disable-backgrounding-occluded-windows",
    "--wb-welcome=off", "--user-data-dir=" + path.join(os.tmpdir(), "wsteady-chk-" + Date.now())],
    { stdio: "ignore", env });
  let browser = null;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP("http://127.0.0.1:" + PORT);
    const ctx = browser.contexts()[0]; let win = null;
    while (!win) { const ps = ctx.pages(); if (ps.length) win = ps[0]; else await sleep(200); }
    await sleep(2400);
    const prep = await win.evaluate(PREP);
    console.log(`板 3 条线 width=1.2/2.4/5   dpr=${prep.dpr}`);

    /* ---------- A 数据层 ---------- */
    console.log("\nA 数据层：wmin 必须与倍率无关");
    const fl = await win.evaluate(FLAGS);
    const wset = [...new Set(fl.map(f => f.wmin))];
    const tset = [...new Set(fl.map(f => f.tip))];
    console.log("   " + fl.map(f => f.z + "×→wmin " + f.wmin + "/tip " + f.tip).join("  "));
    ok(wset.length === 1, "A① 六个倍率（0.2~3.0）的 wmin 完全相同", "取值 " + wset.join(" / "));
    /* 上面三条线都粗于下限（wmin 归 0），所以再拿一支极细笔验证"下限真的介入时"也恒定 */
    const fl2 = await win.evaluate(() => {
      const o = { type: "stroke", points: [{ x: 0, y: 0, p: 0.5 }, { x: 40, y: 0, p: 0.5 }],
        width: 0.4, opacity: 1, pressureMode: false, color: "#000" };
      const keep = S.zoom, out = [];
      for (const z of [0.2, 0.5, 1.0, 1.5, 2.2, 3.0]) { S.zoom = z; const f = wbInk.resolveFlags(o);
        out.push({ z: z, wmin: +f.wmin.toFixed(4), tip: f.tip }); }
      S.zoom = keep; return out;
    });
    const w2 = [...new Set(fl2.map(f => f.wmin))];
    console.log("   极细笔(0.4) " + fl2.map(f => f.z + "×→" + f.wmin + "/tip" + f.tip).join("  "));
    ok(w2.length === 1 && w2[0] > 0, "A③ 极细笔的下限（真的介入）也跨倍率恒定", "取值 " + w2.join(" / "));
    ok(tset.length === 1, "A② tip 也不随倍率变（否则笔锋深度会跟着跳）", "取值 " + tset.join(" / "));

    /* ---------- B 几何层 ---------- */
    console.log("\nB 几何层：同一笔画跨倍率复用同一份轮廓");
    const ks = await win.evaluate(KEYS);
    const kset = [...new Set(ks.map(k => k.key))];
    console.log("   " + ks.map(k => k.z + "×→" + (k.key || "-")).join("  "));
    ok(kset.length === 1, "B① 几何缓存键在 1.0~2.6 只有 1 种（缩放不换几何）", "取值 " + kset.join(" / "));
    ok(ks.every(k => k.got === 1), "B② 每档都真的生成了轮廓（不是空缓存冒充）",
      "字段 " + [...new Set(ks.map(k => k.shape))].join(" | "));

    /* ---------- C 画面层：连续缩放 ---------- */
    console.log("\nC 画面层：连续缩放 1.00→2.60，归一化厚度应恒定");
    const seq = [];
    for (let i = 0; i <= 16; i++) seq.push(await win.evaluate(AT, +(1.0 + i * 0.1).toFixed(2)));
    const norms = seq.map(r => r.rows[0].norm);
    const devs = seq.map(r => r.rows[0].dev);
    console.log("   dev  " + devs.join(" "));
    console.log("   norm " + norms.join(" "));
    const nspread = Math.max(...norms) / Math.max(1e-6, Math.min(...norms));
    ok(nspread <= 1.25, "C① width=1.2 的归一化厚度全档一致（≤25%）",
      `极差 ${nspread.toFixed(3)}×  最小 ${Math.min(...norms)} 最大 ${Math.max(...norms)}`);
    /* 1.4.107 的病灶点在最开始那两档：z=1.0 时细笔被 wmin 钉成恒 2 设备px，
       z 涨到 1.1 厚度一点不涨（实测 2.00→2.00），跨过阈值后才突然开始跟随。
       所以判据取"起点两档必须一起长"——它不依赖 0.25px 的量化格。 */
    ok(devs[1] > devs[0] + 0.1, "C② z=1.00→1.10 厚度必须增长（1.4.107 在这里是 2.00→2.00，被下限钉住）",
      `${devs[0]} → ${devs[1]}`);
    /* 整段跨度：2.6 倍的倍率，厚度也必须涨到 2.6 倍左右（±25% 覆盖量化格） */
    const far = devs[devs.length - 1] / Math.max(1e-6, devs[0]);
    const zr = seq[seq.length - 1].z / seq[0].z;
    ok(Math.abs(far / zr - 1) <= 0.25, "C③ z=1.00→2.60 的厚度增长与倍率增长一致（±25%）",
      `厚度 ×${far.toFixed(2)} vs 倍率 ×${zr.toFixed(2)}`);
    /* 每跨 0.3 倍率都必须长 ≥0.15px（跳过单档的量化噪声，只抓"被钉住"的平台段） */
    const holds = [];
    for (let i = 3; i < seq.length; i++) {
      if (devs[i] - devs[i - 3] < 0.15) holds.push(`${seq[i - 3].z.toFixed(2)}→${seq[i].z.toFixed(2)}`);
    }
    ok(holds.length === 0, "C④ 任何 0.3 倍率的跨度里厚度都在增长（没有平台段）",
      holds.length ? holds.join(" | ") : "0 处");

    /* ---------- D 场景层：拖拽 / 橡皮擦 ---------- */
    console.log("\nD 场景层：稳态 / 拖拽 / 擦除 必须完全一致（z=1.8）");
    const st = await win.evaluate(AT, 1.8);
    const mid = await win.evaluate(async () => {
      const sleep = window.__sleep;
      dragMode = "pan"; panStart = { mx: 0, my: 0, px: S.pan.x, py: S.pan.y };
      S.pan.x -= 90;
      _forceFull = true; draw();
      await sleep(130); draw(); await sleep(90);
      return window.__m("drag");
    });
    const settled = await win.evaluate(async () => {
      const sleep = window.__sleep;
      dragMode = ""; try { endPanCompose(); } catch (e) { }
      for (let i = 0; i < 50; i++) { draw(); if (!_panComposing && !_panEndPending) break; await sleep(60); }
      await sleep(300); draw(); await sleep(90);
      return window.__m("settled");
    });
    /* 真实鼠标擦除（远处世界 700,250），只量未被擦到的 320 处 */
    const geo = await win.evaluate(() => {
      setTool("eraser", true); S.eraserSize = 70;
      return { ax: 700 * S.zoom + S.pan.x, ay: 250 * S.zoom + S.pan.y };
    });
    await win.mouse.move(geo.ax, geo.ay);
    await win.mouse.down();
    for (let i = 1; i <= 6; i++) { await win.mouse.move(geo.ax + i * 5, geo.ay + i, { steps: 2 }); await sleep(30); }
    const during = await win.evaluate(() => window.__m("during"));
    await win.mouse.up();
    await sleep(380);
    const after = await win.evaluate(async () => {
      const sleep = window.__sleep;
      setTool("pen", true);
      _forceFull = true; draw(); await sleep(220); draw(); await sleep(80);
      const r = window.__m("after");
      r.erased = S.objs.some(o => o.type === "image" || (o.points && o.points.length === 0)) ||
        S.objs.length !== 3;
      return r;
    });
    const dd = (a, b) => a.rows.map((r, i) => +(b.rows[i].dev - r.dev).toFixed(2));
    console.log("   稳态   " + st.rows.map(r => r.dev).join(" / "));
    console.log("   拖拽中 " + mid.rows.map(r => r.dev).join(" / "));
    console.log("   落定   " + settled.rows.map(r => r.dev).join(" / "));
    console.log("   擦除中 " + during.rows.map(r => r.dev).join(" / "));
    console.log("   擦后   " + after.rows.map(r => r.dev).join(" / "));
    const d1 = dd(st, mid), d2 = dd(st, settled), d3 = dd(st, during), d4 = dd(st, after);
    const worst = Math.max.apply(null, [].concat(d1, d2, d3, d4).map(Math.abs));
    ok(Math.max.apply(null, d1.map(Math.abs)) <= 0.3, "D① 拖拽中与稳态同粗（GL 层/主画布同一份几何）", "差 " + d1.join(" / "));
    ok(Math.max.apply(null, d2.map(Math.abs)) <= 0.3, "D② 松手落定后与稳态同粗", "差 " + d2.join(" / "));
    ok(Math.max.apply(null, d3.map(Math.abs)) <= 0.3, "D③ 橡皮擦进行中与稳态同粗", "差 " + d3.join(" / "));
    ok(Math.max.apply(null, d4.map(Math.abs)) <= 0.3, "D④ 擦除结束后（远处未擦段）与擦前同粗", "差 " + d4.join(" / "));
    ok(worst <= 0.3, "D⑤ 五个断面最大偏差 ≤0.3 设备px", "最大 " + worst.toFixed(2));

    /* ---------- E 灵敏度 ---------- */
    console.log("\nE 灵敏度：回滚口径必须测出几何换档");
    const okKeys = await win.evaluate(async () => {
      window.__RINK_ZOOMWMIN = 1;
      const out = [];
      for (const z of [1.0, 1.2, 1.5, 1.8, 2.2, 2.6]) {
        S.zoom = z;
        for (const o of S.objs) { delete o._inkKey; delete o._inkOl; }
        wbInk.cached(S.objs[0]);
        out.push({ z: z, key: (S.objs[0]._inkKey || "").split("|").filter(s => /^w-?\d+t/.test(s)).join(",") });
      }
      window.__RINK_ZOOMWMIN = 0;
      for (const o of S.objs) { delete o._inkKey; delete o._inkOl; }
      return out;
    });
    const okset = [...new Set(okKeys.map(k => k.key))];
    console.log("   " + okKeys.map(k => k.z + "×→" + (k.key || "-")).join("  "));
    ok(okset.length >= 2, "E① 回滚口径（__RINK_ZOOMWMIN=1）出现 ≥2 种几何键 —— 本判据有分辨力",
      "取值 " + okset.join(" / "));

    const errs = await win.evaluate(() => (window.__errs || []).slice(0, 3));
    ok(errs.length === 0, "F 无页面异常", errs.length ? errs.join(" | ") : "无");

    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail}`);
    console.log(`${pass} PASS / ${fail} FAIL  (widthsteady)`);
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    fail++;
    console.log("  FAIL 脚本异常  [" + (e && e.message || e) + "]");
    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail}`);
    process.exitCode = 1;
  } finally {
    try { if (browser) await browser.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
})();
