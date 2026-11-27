/* check-noblurwrite.js —— 书写期间【绝不】把 1/3 粗预览摆给用户（1.4.117）
   用户原话：「写着写着整个屏幕会不定时突然糊一下再变清晰」，并怀疑「是不是开着计时器」。
   取证（build/verify/_probe-real-writeblur.js / _probe-coarseblur.js / _probe-fullcost.js，
   真实库只读副本、最大板 5448 对象、dpr1）：
     · 书写本身一直是 append/hit，30s 里 0 次整帧 —— 糊不是"书写"造成的；
     · 只要某一帧判出【非强制】的 `_act="full"`（追加窗口失败 / 某处 bump/invalidate /
       图片重新解码 …），7790 那条"内容变了、视图没变"的分流就开粗预览：
       底图 = `coarseBaseInto` 按 1/3 分辨率整幅重画（首帧实测 34.8ms）再拉伸贴满，
       于是【整屏立刻糊掉】，再靠逐带细化用 200~400ms 长回清晰；
     · 同一块板"同步整帧"实测 103~161ms。
   所以书写中这条分流是"拿整屏糊 200~400ms 换掉一次 150ms 的重建"。
   1.4.55（橡皮）、1.4.116（内容拖动）已为同一条理由各排过一次，本次补书写，
   判据用 `_lastInkAt` 时间窗（抬笔后 INK_GUARD_MS 内仍算"在写"），因为"糊一下"
   经常正好落在两笔之间。

   断言：
     A 书写中内容变化 → `_act="full"`，且**一帧 band 都不许有**
     B 抬笔后仍在守卫窗内（<INK_GUARD_MS）→ 同上
     C 正向对照：抬笔并静置 >INK_GUARD_MS 后同样操作 → **必须**允许 band
       （证明闸门只改了书写期，没有把粗预览整个关掉）
     D 书写中那次同步 full 与"强制整帧"逐像素一致（不是半成品）
     E 板上放着计时器时，书写中同样不走粗预览（用户怀疑的那条）
     F 书写中 full 的耗时受控（只记录+上限，防止"为了不糊改成整屏冻死"）
   用法：node verify/check-noblurwrite.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9833);
const UD = path.join(require("os").tmpdir(), "wbv-noblur-" + process.pid + "-" + Date.now());
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 90; i++) {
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

const PREP = async (n) => {
  window.__sleep = ms => new Promise(r => setTimeout(r, ms));
  window.__grab = () => ctx.getImageData(0, 0, cv.width, cv.height).data;
  window.__diff = (a, b) => {
    let k = 0, maxd = 0;
    for (let i = 0; i < a.length; i += 4) {
      const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
      if (d > 2) { k++; if (d > maxd) maxd = d; }
    }
    return { n: k, maxd };
  };
  /* 记录每次 draw 的 _act 与耗时（与 check-bandzoom 同一套） */
  window.__log = [];
  if (!window.__wrapped) {
    window.__wrapped = 1;
    const od = window.draw;
    window.draw = function (...a) {
      const t0 = performance.now();
      const r = od.apply(this, a);
      __log.push({ act: window.__wbAct, ms: +(performance.now() - t0).toFixed(1) });
      return r;
    };
  }
  /* 一笔"人为的内容变化"：改一条 stroke 的首点（首点进 sceneSig）→ 非强制 full */
  window.__touchContent = () => {
    const o = S.objs.find(q => q.type === "stroke" && q.points && q.points.length > 4);
    if (!o) return false;
    o.points[0].x = +o.points[0].x + 0.5;
    bumpScene(); invalidateScene();
    return true;
  };
  window.__fire = (type, x, y) => {
    const holder = document.getElementById("canvas-holder");
    holder.dispatchEvent(new PointerEvent(type, {
      pointerId: 823, pointerType: "pen", clientX: x, clientY: y, bubbles: true, cancelable: true,
      isPrimary: true, button: type === "pointermove" ? -1 : 0, buttons: 1, pressure: 0.5
    }));
  };
  newBoard("书写防糊 " + n);
  S.zoom = 1; S.pan = { x: 0, y: 0 };
  for (let k = 0; k < n; k++) {
    const pts = [];
    const x0 = 30 + (k % 18) * 78, y0 = 40 + (Math.floor(k / 18) % 16) * 48;
    for (let i = 0; i < 40; i++) pts.push({ x: x0 + i * 2.0, y: y0 + Math.sin(i / 5) * 6, p: 0.5 });
    S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 2.5, opacity: 1, z: k + 1 });
  }
  S.history = []; S.histIdx = -1; pushHist();
  _forceFull = true; draw();
  await __sleep(150);
  return { objs: S.objs.length, guard: INK_GUARD_MS, bandMinWork: BAND_SCENE_MIN_WORK };
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=" + (process.env.DPR || "1"), "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    const prep = await win.evaluate(PREP, 1200);
    console.log("夹具: " + prep.objs + " 笔，守卫窗 " + prep.guard + "ms，分带最小工作量 " + prep.bandMinWork);

    /* A + D + F：书写中 */
    const A = await win.evaluate(async () => {
      S.tool = "pen"; S.width = 2.5;
      __fire("pointerdown", 260, 300);
      for (let k = 1; k <= 5; k++) { __fire("pointermove", 260 + k * 10, 300 + k * 5); await __sleep(12); }
      const drawingNow = !!S.drawing;
      const touched = __touchContent();
      __log.length = 0;
      draw();
      const act = window.__wbAct, bands = __log.filter(x => x.act === "band").length, ms = __log.map(x => x.ms);
      /* D：这次同步 full 的结果 vs 强制整帧 */
      const a1 = __grab();
      _forceFull = true; draw();
      const a2 = __grab();
      const d = __diff(a1, a2);
      __fire("pointerup", 310, 325);
      await __sleep(80);
      return { drawingNow, touched, act, bands, ms, same: d.n, maxd: d.maxd, log: __log.map(x => x.act + "/" + x.ms).join(" ") };
    });
    ok(A.drawingNow, "① 夹具就位：pointerdown 后 S.drawing 非空", A.drawingNow ? "ok" : "S.drawing 为空");
    ok(A.act === "full", "A 书写中内容变化 → 同步整帧（不是 band）", "act=" + A.act);
    ok(A.bands === 0, "A 书写中一帧 band 都不许有（1/3 粗预览 = 整屏糊）", A.bands + " 帧：" + A.log);
    ok(A.same === 0, "D 书写中那次整帧与强制整帧逐像素一致", "差异 " + A.same + " 像素 / maxd " + A.maxd);
    const worstA = Math.max.apply(null, A.ms.concat([0]));
    ok(worstA < 600, "F 书写中同步整帧耗时受控（<600ms）", worstA + "ms");

    /* B：抬笔后仍在守卫窗内（不等，直接操作） */
    const B = await win.evaluate(async () => {
      const touched = __touchContent();
      __log.length = 0;
      draw();
      const act = window.__wbAct, bands = __log.filter(x => x.act === "band").length;
      const dt = performance.now() - _lastInkAt;
      return { touched, act, bands, dt: +dt.toFixed(0), log: __log.map(x => x.act + "/" + x.ms).join(" ") };
    });
    ok(B.dt <= prep.guard, "② 前提：此刻仍在守卫窗内", "距上次书写 " + B.dt + "ms");
    ok(B.act === "full" && B.bands === 0, "B 抬笔后守卫窗内（两笔之间）同样不走粗预览", "act=" + B.act + " band=" + B.bands);

    /* C：正向对照 —— 静置超过守卫窗后，同样的操作必须允许 band */
    await sleep(prep.guard + 500);
    const C = await win.evaluate(async () => {
      const dt = performance.now() - _lastInkAt;
      /* 先确保缓存与场景对齐（上一轮 A 的改动已进缓存） */
      const touched = __touchContent();
      __log.length = 0;
      draw();
      /* 第一次 draw() 的结论才是"分流的结果"；后面推进分带的 draw() 会把 _lastAct 覆盖成 hit */
      const firstAct = __log.length ? __log[0].act : "-";
      let g = 0; while (_band && g++ < 400) advanceBandedFull();
      if (g > 0 && !_band) draw();
      const bands = __log.filter(x => x.act === "band").length;
      for (let w = 0; w < 20 && _band; w++) await __sleep(50);
      _forceFull = true; draw();
      return { touched, act: firstAct, bands, dt: +dt.toFixed(0), log: __log.map(x => x.act + "/" + x.ms).join(" ") };
    });
    ok(C.dt > prep.guard, "③ 前提：此刻已出守卫窗", "距上次书写 " + C.dt + "ms");
    ok(C.act === "band" && C.bands >= 1, "C 正向对照：静置后同样操作【必须】走 band（闸门没关死功能）",
      "首帧 act=" + C.act + " band=" + C.bands + "：" + C.log);

    /* E：板上放着计时器时，书写中同样不走粗预览 */
    const E = await win.evaluate(async () => {
      S.objs.push({ type: "timer", x: 300, y: 200, w: 180, h: 104, sec: 0, acc: 0, running: true, mode: "up", dur: 300, startT: Date.now(), z: 999999 });
      bumpScene(); invalidateScene(); _forceFull = true; draw();
      await __sleep(120);
      S.tool = "pen"; S.width = 2.5;
      __fire("pointerdown", 420, 420);
      for (let k = 1; k <= 5; k++) { __fire("pointermove", 420 + k * 10, 420 + k * 4); await __sleep(12); }
      const drawingNow = !!S.drawing;
      __touchContent();
      __log.length = 0;
      draw();
      const act = window.__wbAct, bands = __log.filter(x => x.act === "band").length;
      __fire("pointerup", 470, 440);
      await __sleep(80);
      const glx = (() => { try { return { shown: wbglx.isShown(), canUse: wbglx.canUse(), why: (wbglx.diag() || {}).why }; } catch (e) { return null; } })();
      return { drawingNow, act, bands, glx, log: __log.map(x => x.act + "/" + x.ms).join(" ") };
    });
    ok(E.drawingNow && E.act === "full" && E.bands === 0,
      "E 板上有计时器时书写中同样不走粗预览", "act=" + E.act + " band=" + E.bands + " glx=" + JSON.stringify(E.glx));

    console.log("");
    console.log(fail ? ("未通过：" + fail + " 项") : ("全部通过：" + pass + " 项"));
    process.exitCode = fail ? 1 : 0;
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})();
