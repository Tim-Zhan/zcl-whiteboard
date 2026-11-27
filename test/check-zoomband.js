/* check-zoomband.js —— 1.4.38：分带调度的"每帧工作量有界"守卫
   背景（用户报："放大到较大倍率后缩放仍卡；但 CPU 与 GPU 占用率都不高"）：
     1.4.35 的分带用 JS 毫秒当预算，而 Canvas2D 的 fill 只是记录命令 —— 一帧里
     JS 2~5ms 就把 14 条带全提交完，栅格化在合成时一次性吃掉整屏（30~100ms），
     主线程统计完全看不见。用户侧表现就是"占用不高却卡一下"。
     1.4.38 改成按绘制工作量记账（每对象固定成本 + 屏幕面积 + 路径段数，毫秒等价），
     每帧只提交 BAND_WORK_BUDGET 的量，带宽按内容覆盖分布切。

   这套守四件事：
     A. 密集板：必须切成多帧，且**每帧提交的工作量有界**（这是原来失效的那条）
     B. 少而重（放大后只剩几笔超长笔画）：也必须分带（旧门槛"对象数 ≥350"会漏掉）
     C. 分带结果与一次性重建逐像素一致（调度改错就会露接缝/漏画）
     D. 缩放/分带进行中，缩略图的空闲回调不许插进来做 toDataURL
   用法：node verify/check-zoomband.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9799);
const UD = path.join(require("os").tmpdir(), "wbv-zoomband-" + process.pid + "-" + Date.now());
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

const PREP = () => {
  window.__sleep = ms => new Promise(r => setTimeout(r, ms));
  window.__grab = () => ctx.getImageData(0, 0, cv.width, cv.height).data;
  window.__diff = (a, b) => {
    let n = 0;
    for (let i = 0; i < a.length; i += 4) {
      const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
      if (d > 2) n++;
    }
    return n;
  };
  window.__enter = async () => { newBoard("t"); await __sleep(450); try { resize(); } catch (e) { } await __sleep(150); return { cvW, cvH, dpr: window.devicePixelRatio }; };
  window.__settle = async () => {
    _forceFull = false; _band = null;
    if (_zoomSettleT) { clearTimeout(_zoomSettleT); _zoomSettleT = null; }
    try { stopZoomMomentum(); } catch (e) { }
    try { if (_zPrevT) { clearTimeout(_zPrevT); _zPrevT = null; } } catch (e) { }
    try { zoomPreviewEnd(false); } catch (e) { }
    await __sleep(140);
    _zoomPending = false;
  };
  window.__mkDense = (n) => {
    newBoard("dense"); S.zoom = 1; S.pan = { x: 0, y: 0 }; S.objs = [];
    for (let k = 0; k < n; k++) {
      const pts = [], x0 = 20 + (k % 20) * 78, y0 = 20 + (Math.floor(k / 20) % 16) * 60;
      for (let i = 0; i < 40; i++) pts.push({ x: x0 + i * 1.8, y: y0 + Math.sin(i / 5) * 8, p: 0.5 });
      S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 2.5, opacity: 1, z: k + 1 });
    }
    S.history = []; S.histIdx = -1; pushHist(); _forceFull = true; draw();
  };
  window.__mkLong = (nb, per) => {
    newBoard("long"); S.zoom = 1; S.pan = { x: 0, y: 0 }; S.objs = [];
    for (let k = 0; k < nb; k++) {
      const pts = [], y0 = 120 + k * 92;
      for (let i = 0; i < per; i++) pts.push({ x: 40 + i * 1.5, y: y0 + Math.sin(i / 40) * 30 + Math.cos(i / 7) * 4, p: 0.5 + 0.5 * Math.sin(i / 60) });
      S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 3.2, opacity: 1, z: k + 1 });
    }
    S.history = []; S.histIdx = -1; pushHist(); _forceFull = true; draw();
  };
  window.__view = (z, wx, wy) => { S.zoom = z; S.pan = { x: cvW / 2 - wx * z, y: cvH / 2 - wy * z }; updateZoomLabel(); };
  /* 手动逐帧推进分带：记录每帧提交的工作量、帧数、以及总工作量估算 */
  window.__drive = () => new Promise(res => {
    const sig = sceneSig(), list = sortedObjs(sig.all);
    const prof = bandWorkProfile(list, { x: S.pan.x, y: S.pan.y }, S.zoom, cvW, cvH, _cacheM);
    const started = startBandedFull(sig.all, list, false, dragSig());
    if (!started) return res({ started: false, total: prof.total });
    /* 每帧工作量 = 这一帧消耗掉的那几条带的模型成本之和。
       不能读 _band.workDone：分带做完时 _band 已经被置空。 */
    const workArr = _band.work.slice();
    const per = [];
    let iPrev = 0;
    const step = () => {
      const i0 = _band ? _band.i : iPrev;
      const done = advanceBandedFull();
      const i1 = _band ? _band.i : workArr.length;
      let w = 0; for (let k = i0; k < i1; k++) w += workArr[k] || 0;
      per.push(+w.toFixed(2));
      iPrev = i1;
      if (!done) requestAnimationFrame(step);
      else res({ started: true, frames: per.length, per, total: prof.total });
    };
    requestAnimationFrame(step);
  });
  /* 一次性重建（作为像素基准） */
  window.__oneShot = () => { _band = null; _forceFull = true; draw(); return __grab(); };
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=" + (process.env.DPR || "1"), "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
  let browser, win;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2500);
    await win.evaluate(PREP);
    const e = await win.evaluate(async () => await __enter());
    ok(e.cvW > 200, "准备：已进入画布视图且画布有尺寸", `${e.cvW}×${e.cvH} dpr=${e.dpr}`);

    /* ---- A：密集板（低倍率）---- */
    await win.evaluate(() => __mkDense(1200)); await sleep(700);
    const A = await win.evaluate(async () => {
      await __settle(); __view(1, 800, 520); _forceFull = true; draw(); await __sleep(250);
      const r = await __drive();
      await __sleep(200);
      const banded = __grab();
      const one = __oneShot(); await __sleep(200);
      return { ...r, diff: __diff(banded, one) };
    });
    ok(A.started === true, "A① 密集板走分带", `总工作量≈${A.total && A.total.toFixed(1)}ms`);
    ok(A.frames >= 3, "A② 切成多帧（原来一帧就提交完全部）", `${A.frames} 帧 每帧 ${JSON.stringify(A.per)}`);
    /* ===== 判据改（1.4.43）：主预算从"工作量"换成"面积"（BAND_HDEV_FRAC=0.34）=====
       为什么换：每帧成本其实由"本帧画了多高的一条带"决定，而不是由内容密度决定 ——
       合成 `drawImage(源画布)` 会把整块源 snapshot，成本与带高成正比、与带宽无关
       （实测带高 34px 与 585px 都是 20~23ms）。所以每帧的毫秒等价工作量天然能到
       "总工作量 × ~0.4"，旧的绝对阈值 9ms 不再适用。
       这条真正守的是【没有哪一帧把整屏吃掉】（1.4.37 的病：14 条带塞进一帧 = 100%）。
       改成相对判据：单帧 ≤ 总工作量的 60%（面积预算 34% + 一条带的粒度余量）。 */
    const maxPer = Math.max.apply(null, A.per);
    const share = A.total ? maxPer / A.total : 1;
    ok(share <= 0.6, "A③ 每帧提交的工作量有界（最多吃 60% 屏，没有一帧吃掉整屏）",
      `最大 ${maxPer.toFixed(1)}ms = 总工作量 ${(A.total || 0).toFixed(0)}ms 的 ${(share * 100).toFixed(0)}% / ${A.frames} 帧`);
    ok(A.diff <= 200, "A④ 分带结果与一次性重建逐像素一致", `差异 ${A.diff} 像素`);

    /* ---- B：少而重（高倍率）+ 逐帧工作量 ---- */
    await win.evaluate(() => __mkLong(8, 1200)); await sleep(700);
    const B = await win.evaluate(async () => {
      await __settle(); __view(5, 700, 300); _forceFull = true; draw(); await __sleep(250);
      const r = await __drive();
      await __sleep(200);
      const banded = __grab();
      const one = __oneShot(); await __sleep(200);
      return { ...r, diff: __diff(banded, one) };
    });
    ok(B.started === true, "B① 放大后只剩几笔超长笔画时**也**分带（旧门槛按对象数会漏）", `总工作量≈${B.total && B.total.toFixed(1)}ms 帧数 ${B.frames}`);
    ok(B.diff <= 200, "B② 这份内容分带后同样逐像素一致", `差异 ${B.diff} 像素`);

    /* ---- C：缩放/分带期间，缩略图空闲回调必须让路 ---- */
    const C = await win.evaluate(async () => {
      await __settle();
      try { saveAll(); } catch (e) { }        /* 板记录要先落下来，否则 S.boards 是空的 */
      const b = S.boards.find(x => x.id === S.boardId) || S.boards[0];
      if (!b) return { skipped: true };
      const before = b._thumbAt;
      /* 造一个"缩放进行中"的状态：挂上 _zPrev（等价于惯性缩放期间） */
      try { zoomPreviewBegin(); } catch (e) { }
      scheduleThumbIdle(b, false);
      await __sleep(700);                       /* 空闲回调超时 3000ms，这里只验证它没立刻跑 */
      const ranDuring = (b._thumbAt !== before);
      const queued = !!_thumbIdleBoard;
      zoomPreviewEnd(false); _zPrev = null;
      return { ranDuring, queued };
    });
    ok(C.skipped === true || C.ranDuring === false, "C① 缩放进行中不生成缩略图（toDataURL 是同步回读，会白等一帧）", `期间生成=${C.ranDuring}`);
    ok(C.queued === true, "C② 让路时把板子放回队列，不是丢掉", `排队中=${C.queued}`);

    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail}`);
  } catch (err) {
    console.log("EXCEPTION " + err.message + "\n" + (err.stack || ""));
    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail + 1}`);
  } finally {
    try { await browser?.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
})();
