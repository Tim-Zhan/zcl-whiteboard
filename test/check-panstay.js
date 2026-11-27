/* check-panstay.js —— 拖画布期间【不许换渲染层】（1.4.107 新增）
   用户报：「缩放后拖拽画布整个画面会闪一下（一瞬间显示不一样的画面），
            并且不同渲染层显示都不一样，切换时很明显生硬。」
   根因（`_probe-panflash.js`，420 笔 / 1.677×）：
     缩放落定后稳态由 GL 过渡层出图（`_glxHold` 常驻），`glxBusy()` 里
     "只要 dragMode 不是 draw 就让位" → 一按下拖动就【硬切】回主画布。
     两个光栅化器对同一条笔迹的 AA 差 1.999%（1.4.101 实测）—— 整屏所有线条
     同时变一格深浅；而且 `glxHoldDrop()` 让这一层再也不回来，拖完永久停在另一套渲染。
   修法（两处，缺一不可）：
     ① `wbglx.ensureGeo()`：平移期间不进几何重建（平移不改世界坐标）。这一条是把
        "在场平移 p95 60.3ms / builds 4→83"（1.4.53 让位的真正原因）消掉——之后
        平移动画每帧只剩一次 render（2~3ms）。
     ② `glxBusy()`：pan 只在"几何覆盖不到视口"（`geoBehind()`）时让位，
        并把这次让位锁到本轮拖动结束（`_panGLXOut`），不再每帧反复判。
   判据（都按"拖前状态 → 拖动期间逐帧"比对，切换次数含与拖前那一次）：
     A 放大落定后拖：0 次切换 + p95 ≤ 25ms
     B 缩放刚停立刻拖（滑行路径 `_zPrev` 在）：0 次切换
     C 缩小落定后拖：全程 2D（这一层本来就让位给主画布解决锯齿），0 次切换
     D 拖很远（超出建几何时的框）：允许让位，但只许"去"不许来回，≤1 次
     E 对照 `__PANSTAY=0`（1.4.106 行为）：必须出现切换 —— 证明判据测得到东西
     F 3000 笔重板：p95 ≤ 25ms（"不让位"的代价必须付得起）
   用法：node verify/check-panstay.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9777);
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

/* 页面内：造板 + 启动一个与绘制解耦的逐帧采集器（rAF，只读状态） */
const PREP = (n) => {
  window.__sleep = ms => new Promise(r => setTimeout(r, ms));
  newBoard("zpanstay");
  return window.__sleep(700).then(() => {
    resize();
    S.zoom = 1; S.pan = { x: 60, y: 40 }; S.objs = []; S.sel = []; S.history = []; S.histIdx = -1;
    S.bg = "#ffffff"; S.grid = "grid"; S.tool = "pen";
    for (let k = 0; k < n; k++) {
      const pts = [], x0 = 30 + (k % 24) * 70, y0 = 30 + (Math.floor(k / 24) % 22) * 58;
      for (let i = 0; i < 22; i++) pts.push({ x: x0 + i * 2.0, y: y0 + Math.sin(i / 4) * 8, p: 0.5 });
      S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 2.6, opacity: 1, z: k + 1 });
    }
    bumpScene(); invalidateScene(); _forceFull = true; draw();
    _cacheN = S.objs.length; _cacheRev = _objsRev;
    window.__f = []; window.__rec = false;
    let last = performance.now();
    (function loop() {
      const t = performance.now();
      if (window.__rec) {
        let shown = null, fading = null;
        try { shown = wbglx.isShown(); fading = wbglx.isFading(); } catch (e) { }
        window.__f.push({
          dt: +(t - last).toFixed(2), shown, fading,
          vis: (document.getElementById("wb-canvas").style.visibility || "visible"),
          act: window.__lastAct, pan: (typeof dragMode !== "undefined" && dragMode === "pan"),
          zp: !!_zPrev, cz: +(_cacheZoom || 0).toFixed(4), z: +S.zoom.toFixed(4),
          hold: (typeof _glxHold !== "undefined" && _glxHold) ? 1 : 0,
          beh: (() => { try { return wbglx.geoBehind() ? 1 : 0; } catch (e) { return -1; } })(),
          px: Math.round(S.pan.x),
        });
      }
      last = t;
      requestAnimationFrame(loop);
    })();
    return { cvW: cv.clientWidth, cvH: cv.clientHeight, n: S.objs.length };
  });
};

/* 页面内：缩放 → 可选落定 → 拖 → 松手，返回逐帧样本 */
const SCENE = (a) => {
  const sleep = window.__sleep;
  return (async () => {
    /* 每场重置：回到 1× 并重新整帧重建（清掉上一场的 `_glxHold` 与几何） */
    S.zoom = 1; S.pan = { x: 60, y: 40 };
    bumpScene(); invalidateScene(); _forceFull = true; draw();
    await sleep(520);
    const cx = cvW / 2, cy = cvH / 2;
    for (let i = 0; i < a.notch; i++) { zoomAt(cx, cy, a.step); await sleep(28); }
    await sleep(a.settle);
    const before = {
      z: +S.zoom.toFixed(3), shown: !!wbglx.isShown(),
      vis: document.getElementById("wb-canvas").style.visibility || "visible",
      hold: !!_glxHold, band: !!_band, zp: !!_zoomPending,
    };
    /* `jump`：起拖前先把视图瞬时挪到远处（不重画）—— 用来构造"几何覆盖不到视口"这种
       只有拖得极远才会出现的时序。真实拖动到不了那里（GLX_MARGIN=2.8 ⇒ 余量约 0.9 屏/侧）。 */
    if (a.jump) S.pan.x += a.jump;
    window.__f.length = 0; window.__rec = true;
    dragMode = "pan"; panStart = { mx: 0, my: 0, px: S.pan.x, py: S.pan.y };
    for (let i = 0; i < a.frames; i++) {
      S.pan.x += a.dx; S.pan.y += a.dy * (((i % 7) - 3) / 3);
      draw();
      await new Promise(r => requestAnimationFrame(r));
      await new Promise(r => requestAnimationFrame(r));
    }
    const during = window.__f.slice();
    dragMode = null; endPanCompose(); draw();
    await sleep(420);
    const after = {
      z: +S.zoom.toFixed(3), shown: !!wbglx.isShown(),
      vis: document.getElementById("wb-canvas").style.visibility || "visible",
      hold: !!_glxHold, cz: +(_cacheZoom || 0).toFixed(3),
      behind: (() => { try { return !!wbglx.geoBehind(); } catch (e) { return null; } })(),
    };
    window.__rec = false;
    return { before, after, frames: during };
  })();
};

const stats = (r) => {
  const fr = r.frames.filter(f => f.pan);
  /* 切换次数：把"拖前"那一帧当作第一帧 —— 否则"按下第一帧就切走"这种正好漏掉 */
  let sw = 0, prev = r.before.shown + "|" + r.before.vis, seq = [prev];
  for (const f of fr) {
    const k = f.shown + "|" + f.vis;
    if (k !== prev) { sw++; seq.push(k); prev = k; }
  }
  const dts = fr.map(f => f.dt).sort((a, b) => a - b);
  const p = q => dts.length ? dts[Math.min(dts.length - 1, Math.floor(dts.length * q))] : -1;
  const acts = {};
  for (const f of fr) acts[f.act] = (acts[f.act] || 0) + 1;
  return { before: r.before, after: r.after, fr, sw, seq, p50: p(0.5), p95: p(0.95), max: dts[dts.length - 1] || -1, acts,
    shownSet: [...new Set(fr.map(f => f.shown))].join("/") };
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--disable-backgrounding-occluded-windows",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-panstay-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  let browser = null;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP("http://127.0.0.1:" + PORT);
    const ctx = browser.contexts()[0];
    let win = null;
    while (!win) { const ps = ctx.pages(); if (ps.length) win = ps[0]; else await sleep(200); }
    await sleep(2400);

    const prep = await win.evaluate(PREP, 420);
    console.log(`板 ${prep.n} 笔 / ${prep.cvW}x${prep.cvH}`);

    /* ---------- A 放大落定后拖 ---------- */
    const A = stats(await win.evaluate(SCENE, { notch: 6, step: 1.09, settle: 1400, frames: 36, dx: 3, dy: 2 }));
    ok(A.fr.length >= 20, "A① 拖拽期确有逐帧样本", "帧 " + A.fr.length + "  act=" + JSON.stringify(A.acts));
    ok(A.before.shown === true, "A② 缩放落定后这一层确实在场（前提成立）",
      "shown=" + A.before.shown + " hold=" + A.before.hold + " z=" + A.before.z);
    ok(A.sw === 0, "A③ 拖动全程不换渲染层（0 次切换）",
      "切换 " + A.sw + " 次 " + JSON.stringify(A.seq) + " shown=" + A.shownSet);
    ok(A.p95 <= 25, "A④ 拖动期帧间隔 p95 ≤ 25ms", `p50 ${A.p50} / p95 ${A.p95} / max ${A.max}`);
    ok(A.after.shown === true && A.after.vis === A.before.vis, "A⑤ 松手后仍是同一层（不切回来）",
      "shown=" + A.after.shown + " vis=" + A.after.vis + " hold=" + A.after.hold);

    /* ---------- B 缩放刚停立刻拖（滑行路径） ---------- */
    const B = stats(await win.evaluate(SCENE, { notch: 6, step: 1.09, settle: 60, frames: 36, dx: 3, dy: 2 }));
    ok(B.before.zp === true || B.before.band === true, "B① 起拖时确实还在缩放过渡里（前提成立）",
      "zp=" + B.before.zp + " band=" + B.before.band + " z=" + B.before.z);
    ok(B.sw === 0, "B② 过渡中拖画布同样 0 次换层",
      "切换 " + B.sw + " 次 " + JSON.stringify(B.seq) + " shown=" + B.shownSet);
    ok(B.p95 <= 25, "B③ 帧间隔 p95 ≤ 25ms", `p50 ${B.p50} / p95 ${B.p95} / max ${B.max}`);

    /* ---------- C 缩小落定后拖 ---------- */
    const C = stats(await win.evaluate(SCENE, { notch: 6, step: 0.918, settle: 1600, frames: 36, dx: 3, dy: 2 }));
    ok(C.before.z < 0.9, "C① 确实缩到了 100% 以下（前提成立）", "z=" + C.before.z);
    ok(C.sw === 0, "C② 缩小态拖动同样 0 次换层",
      "切换 " + C.sw + " 次 " + JSON.stringify(C.seq) + " shown=" + C.shownSet);
    ok(C.shownSet === "false", "C③ 缩小态全程由主画布出图（三角带锯齿不适合缩小）", "shown=" + C.shownSet);

    /* ---------- D 拖很远：允许让位，但不许来回 ---------- */
    const D = stats(await win.evaluate(SCENE, { notch: 6, step: 1.09, settle: 1400, frames: 62, dx: 46, dy: 0 }));
    ok(D.sw === 0, "D① 一口气拖过 2400px 仍不换层（几何余量覆盖常规拖动）",
      "切换 " + D.sw + " 次  behind 帧 " + D.fr.filter(f => f.beh === 1).length + "/" + D.fr.length + "  末帧 pan.x=" + (D.fr[D.fr.length - 1] || {}).px);
    /* 把视图瞬移到几何框外再拖：唯一必须让位的时序，只许切一次，不许来回 */
    const D2 = stats(await win.evaluate(SCENE, { notch: 6, step: 1.09, settle: 1400, jump: 9000, frames: 30, dx: 3, dy: 0 }));
    ok(D2.fr.filter(f => f.beh === 1).length > 0, "D② 构造出几何覆盖不到视口的时序（前提成立）",
      "behind 帧 " + D2.fr.filter(f => f.beh === 1).length + "/" + D2.fr.length);
    ok(D2.sw === 1, "D③ 这种时序只让位一次，之后不再来回切",
      "切换 " + D2.sw + " 次 " + JSON.stringify(D2.seq) + " shown=" + D2.shownSet);
    ok(D2.p95 <= 30, "D④ 即使让位也不掉帧", `p50 ${D2.p50} / p95 ${D2.p95} / max ${D2.max}`);

    /* ---------- E 对照：1.4.106 行为必须能测出切换 ---------- */
    await win.evaluate(() => { window.__PANSTAY = 0; });
    const E = stats(await win.evaluate(SCENE, { notch: 6, step: 1.09, settle: 1400, frames: 36, dx: 3, dy: 2 }));
    await win.evaluate(() => { window.__PANSTAY = 1; });
    ok(E.sw >= 1, "E① 对照（1.4.106 无条件让位）必须出现换层 —— 证明判据灵敏",
      "切换 " + E.sw + " 次 " + JSON.stringify(E.seq));

    /* ---------- F 重板代价 ---------- */
    const prep2 = await win.evaluate(PREP, 3000);
    console.log(`板 ${prep2.n} 笔 / ${prep2.cvW}x${prep2.cvH}`);
    const F = stats(await win.evaluate(SCENE, { notch: 6, step: 1.09, settle: 1800, frames: 36, dx: 3, dy: 2 }));
    ok(F.sw === 0, "F① 3000 笔重板拖动也不换层", "切换 " + F.sw + " 次 shown=" + F.shownSet);
    ok(F.p95 <= 25, "F② 3000 笔重板拖动帧间隔 p95 ≤ 25ms", `p50 ${F.p50} / p95 ${F.p95} / max ${F.max}`);

    const errs = await win.evaluate(() => (window.__errs || []).slice(0, 3));
    ok(errs.length === 0, "G 无页面异常", errs.length ? errs.join(" | ") : "无");
  } catch (e) {
    fail++;
    console.log("  FAIL 脚本异常  [" + (e && e.message || e) + "]");
  } finally {
    console.log("");
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + fail);
    console.log(pass + " PASS / " + fail + " FAIL  (panstay)");
    try { await browser?.close(); } catch (e) { }
    try { proc?.kill(); } catch (e) { }
    process.exit(fail ? 1 : 0);
  }
})();
