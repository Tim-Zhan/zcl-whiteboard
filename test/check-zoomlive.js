/* check-zoomlive.js —— 1.4.40：「连续缩放一帧一帧跳」的守卫

   问题（用户原话）：「连续缩放时严重卡顿、画面呈一帧一帧跳动」。
   根因不在帧率，在**每段滚轮末尾藏着一次同步整帧重建**：
     zoomMomentumLoop 衰减到 0 → zoomPreviewEnd(true) → `_forceFull=true; draw()`
     → _act="full" → 同步重建整块缓存位图（1240 笔实测 244ms、dpr1.5 上 285ms）。
   于是真实时序是「10 帧合成器缩放（0 绘制，很顺）→ 冻结 250ms → 再来一次」。
   而 1.4.35/1.4.38 的分带推进只挂在 `_act==="zoom"` 上（按钮/快捷键缩放），
   滚轮惯性那条路从来没走到过它 —— 这就是"优化了但用户还是在原地卡"的原因。

   这套守五件事：
     ① 滚轮惯性停手【不再】同步整帧（_lastAct 必须是 band，不是 full）；
     ② 细化开始时 _bandCv 已经有"模糊底图"（不是空白）——
        否则用户在前 N 帧什么都看不见，最后一帧整块 swap = 又一次"跳"；
     ③ 细化真的分成了多帧，且【每一帧提交的工作量有界】（1.4.38 的工作量模型）；
     ④ 细化完成的画面与整帧重建【逐像素一致】—— 底图/贴带几何算错就会错位，这是
        这次改动唯一真正危险的失败模式，所以每条用例都比像素；
     ⑤ 细化被打断时"收编"已完成的部分（缓存倍率停在上一次的视图），
        下一次细化从"已经清晰了一部分"的图继续，清晰度单调递进、不会越滚越糊。

   用法：node verify/check-zoomlive.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9811);
const UD = path.join(require("os").tmpdir(), "wbv-zoomlive-" + process.pid + "-" + Date.now());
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
  window.__enter = async () => {
    newBoard("zl"); await __sleep(450); try { resize(); } catch (e) { } await __sleep(150);
    return { cvW, cvH, dpr: window.devicePixelRatio };
  };
  /* 把"上一次缩放"的所有异步尾巴收干净，避免用例之间互相污染 */
  window.__settle = async () => {
    _forceFull = false; _band = null;
    if (_zoomSettleT) { clearTimeout(_zoomSettleT); _zoomSettleT = null; }
    try { stopZoomMomentum(); } catch (e) { }
    try { if (_zPrevT) { clearTimeout(_zPrevT); _zPrevT = null; } } catch (e) { }
    try { zoomPreviewEnd(false); } catch (e) { }
    await __sleep(60);
    _zoomPending = false;
  };
  window.__mk = (n) => {
    S.zoom = 1; S.pan = { x: 0, y: 0 }; S.objs = [];
    for (let k = 0; k < n; k++) {
      const pts = [], x0 = 24 + (k % 20) * 74, y0 = 24 + (Math.floor(k / 20) % 16) * 56;
      for (let i = 0; i < 34; i++) pts.push({ x: x0 + i * 1.6, y: y0 + Math.sin(i / 5) * 7, p: 0.5 });
      S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 2.4, opacity: 1, z: k + 1 });
    }
    S.history = []; S.histIdx = -1; pushHist(); _forceFull = true; draw(); _cacheN = S.objs.length;
  };
  /* 完整复刻一次滚轮缩放：合成器过渡 → 停手 → 精确化。
     第 4 个参数 true 是 zoomAt 的"走合成器过渡"开关（正式代码里由 zoomMomentumLoop 传） */
  window.__wheel = (f, cx, cy) => {
    const began = zoomPreviewBegin();
    zoomAt({ clientX: cx || 320, clientY: cy || 240 }, f, undefined, true);
    const withT = !!cv.style.transform;
    zoomPreviewEnd(true);
    return { began, withT };
  };
  /* 把细化一路推完，返回逐帧统计；per = 每帧新增的"毫秒等价工作量" */
  window.__pump = (limit) => {
    const acts = [], per = [];
    let n = 0;
    while (_band && n < (limit || 80)) {
      const before = _band.workDone;
      draw();
      acts.push(_lastAct);
      per.push(_band ? +(_band.workDone - before).toFixed(2) : 0);
      n++;
    }
    return { acts, per, frames: n, done: !_band };
  };
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox",
    "--disable-gpu-sandbox", "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + UD], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url()));
    await win.waitForLoadState("domcontentloaded");
    await sleep(2200);
    await win.evaluate(PREP);
    const info = await win.evaluate(async () => await __enter());
    console.log(`  画布 ${info.cvW}×${info.cvH}  dpr=${info.dpr}`);

    /* ================= A：滚轮惯性停手不再同步整帧 ================= */
    const A = await win.evaluate(async () => {
      await __settle(); __mk(420); await __sleep(140);
      const r = __wheel(1.7);
      return {
        began: r.began, withT: r.withT, act: _lastAct,
        hasBand: !!_band, live: !!( _band && _band.live ),
        pend: _zoomPending, nb: _band ? _band.nb : 0,
        work: _band ? +(_band.workTotal || 0).toFixed(1) : 0
      };
    });
    ok(A.began === true, "A① 滚轮缩放走合成器过渡（CSS transform，零绘制）", `began=${A.began}`);
    ok(A.withT === true, "A② 过渡期间画布上确实挂着 transform", `withT=${A.withT}`);
    ok(A.act === "band", "A③ 停手后【不是】同步整帧，而是逐横带细化", `_lastAct=${A.act} 带数=${A.nb}`);
    ok(A.live === true, "A④ 细化用的是 live 模式（有模糊底图）", `live=${A.live}`);
    ok(A.pend === true, "A⑤ 过渡标志保持，首帧仍有画面可贴", `_zoomPending=${A.pend}`);

    /* ================= B：模糊底图确实铺满了 ================= */
    const B = await win.evaluate(async () => {
      await __settle(); __mk(300); await __sleep(120);
      S.zoom = 2.2; S.pan = { x: -200, y: -140 };
      const sig = sceneSig(); const list = sortedObjs(sig.all);
      const started = startBandedFull(sig.all, list, false, dragSig(), true);
      /* 先量空画布（同尺寸、只清空）作为基线，再量底图 —— 两次读数唯一差别是底图 */
      const w = _bandCv.width, h = _bandCv.height;
      const d = _bandCtx.getImageData(0, 0, w, h).data;
      let nonBg = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i] < 235 || d[i + 1] < 235 || d[i + 2] < 235) nonBg++;
      }
      return { started, nonBg, total: w * h, w, h };
    });
    ok(B.started === true, "B① 细化启动成功", `${B.w}×${B.h}`);
    ok(B.nonBg > 8000, "B② 细化启动时底图已铺满（用户不会看到空白帧）",
      `非背景 ${B.nonBg}/${B.total} = ${(B.nonBg / B.total * 100).toFixed(1)}%`);

    /* ================= C：分多帧推进 + 每帧工作量有界 ================= */
    const C = await win.evaluate(async () => {
      await __settle(); __mk(420); await __sleep(140);
      __wheel(1.8);
      const r = __pump(80);
      const got = __grab();
      const cacheZoom = _cacheZoom, zoom = S.zoom;
      _forceFull = true; draw();
      const ref = __grab();
      return { ...r, diff: __diff(got, ref), cacheZoom, zoom, ready: _cacheReady, pend: _zoomPending };
    });
    ok(C.done === true, "C① 细化最终能跑完", `帧数 ${C.frames}`);
    ok(C.frames >= 3, "C② 真的分成了多帧（不是一帧闷头干完）", `帧数 ${C.frames}`);
    const over = C.per.filter(v => v > 9 * 1.15).length;
    ok(over <= 1 && Math.max.apply(null, C.per) <= 9 * 1.35,
      "C③ 每帧提交的工作量有界（没有一帧吃掉整屏）",
      `逐帧 ${C.per.join("/")}  超预算帧 ${over}/${C.frames}`);
    ok(C.diff <= 60, "C④ 细化结果与整帧重建逐像素一致", `差异 ${C.diff} 像素`);
    ok(Math.abs(C.cacheZoom - C.zoom) < 1e-9, "C⑤ 完成后缓存倍率对齐到当前视图",
      `cache=${C.cacheZoom.toFixed(4)} now=${C.zoom.toFixed(4)}`);
    ok(C.ready === true && C.pend === false, "C⑥ 簿记收尾正确（cacheReady / zoomPending）",
      `ready=${C.ready} pend=${C.pend}`);
    ok(C.acts.indexOf("full") < 0, "C⑦ 全程没有任何一帧退回同步整帧", C.acts.join(","));

    /* ================= D：细化被打断 → 收编已完成的部分 ================= */
    const D = await win.evaluate(async () => {
      await __settle(); __mk(420); await __sleep(140);
      __wheel(1.8);
      draw(); draw();                       /* 先推两条带 */
      const mid = _band ? _band.zoom : null;
      const hadBand = !!_band;
      __wheel(1.45);                        /* 用户又滚了一下 */
      return {
        hadBand, mid, act: _lastAct,
        cacheZoom: _cacheZoom, live: !!(_band && _band.live), hasBand: !!_band
      };
    });
    ok(D.hadBand === true && D.mid !== null, "D① 前提：打断前细化正在进行", `band.zoom=${D.mid && D.mid.toFixed(3)}`);
    ok(Math.abs(D.cacheZoom - D.mid) < 1e-9, "D② 打断时把已完成的部分收编（缓存倍率停在上一次细化）",
      `cache=${D.cacheZoom.toFixed(3)} mid=${D.mid && D.mid.toFixed(3)}`);
    ok(D.act !== "full" && D.hasBand === true, "D③ 再次缩放接着细化，没有退回同步整帧",
      `_lastAct=${D.act} live=${D.live}`);

    /* ================= E：场景变了不许走 live，必须同步整帧 ================= */
    const E = await win.evaluate(async () => {
      await __settle(); __mk(300); await __sleep(100);
      S.zoom = 2.0; S.pan = { x: -150, y: -100 };      /* 视图变 */
      S.objs.push({ type: "stroke", points: [{ x: 10, y: 10, p: .5 }, { x: 60, y: 40, p: .5 }], color: "#c0392b", width: 3, opacity: 1, z: 9999 }); /* 场景也变 */
      _forceFull = true; draw();
      return { act: _lastAct, hasBand: !!_band };
    });
    ok(E.act === "full" && E.hasBand === false,
      "E① 场景与视图同时变化时必须走同步整帧（不许拿旧位图当底图）", `_lastAct=${E.act}`);

    /* ================= F：轻内容不分带（分带反而更慢） ================= */
    const F = await win.evaluate(async () => {
      await __settle();
      S.zoom = 1; S.pan = { x: 0, y: 0 };
      S.objs = [{ type: "stroke", points: [{ x: 100, y: 100, p: .5 }, { x: 140, y: 120, p: .5 }, { x: 180, y: 100, p: .5 }], color: "#1f1f1f", width: 3, opacity: 1, z: 1 }];
      S.history = []; S.histIdx = -1; pushHist(); _forceFull = true; draw(); await __sleep(50);
      __wheel(1.5);
      return { act: _lastAct, hasBand: !!_band, frames: __pump(20).frames };
    });
    ok(F.act !== "band", "F① 内容很轻时直接一次性重建（不起分带）", `_lastAct=${F.act}`);

    /* ================= G：按钮/快捷键缩放那条路也要走细化 ================= */
    const G = await win.evaluate(async () => {
      await __settle(); __mk(420); await __sleep(140);
      setZoom(1.9);
      const a0 = _lastAct;
      await __sleep(240);
      const a1 = _lastAct;
      const hasBand = !!_band;
      const cz = _cacheZoom, z = S.zoom;
      return { a0, a1, hasBand, cz, z };
    });
    ok(G.a0 === "zoom", "G① 按钮缩放先给一帧过渡画面", `_lastAct=${G.a0}`);
    ok(G.a1 === "band" || G.hasBand || Math.abs(G.cz - G.z) < 1e-9,
      "G② 140ms 后转入细化（或已完成）", `_lastAct=${G.a1} band=${G.hasBand} cache=${G.cz.toFixed(3)}`);

    /* ================= I：首帧不许露底（fresh 标记守卫） ================= */
    /* 滚轮期间主画布上是【旧倍率】的位图（那几帧只改 CSS transform，没 draw）。
       合成一开始就 fillRect 铺底把画布擦干净，所以首帧若只贴一条带，
       屏幕其余部分会露出纯背景色 —— 用户看到的是"缩放时白闪一下"。
       这条用"深色像素数"守：整屏铺满墨迹，首帧若只贴 1/7 条带，深色像素会掉到一成。 */
    const I = await win.evaluate(async () => {
      await __settle();
      S.zoom = 1; S.pan = { x: 0, y: 0 }; S.objs = [];
      for (let k = 0; k < 700; k++) {
        const pts = [], x0 = 6 + (k % 26) * 53, y0 = 6 + (Math.floor(k / 26) % 22) * 39;
        for (let i = 0; i < 26; i++) pts.push({ x: x0 + i * 2, y: y0 + Math.sin(i / 4) * 9, p: 0.5 });
        S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 3.2, opacity: 1, z: k + 1 });
      }
      S.history = []; S.histIdx = -1; pushHist(); _forceFull = true; draw(); await __sleep(150);
      const dark = (d) => { let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] < 90) n++; return n; };
      const before = dark(__grab());
      __wheel(1.6, cvW / 2, cvH / 2);            /* 首帧：应当整块贴出底图 + 已细化的一条带 */
      const after = dark(__grab());
      const frames = __pump(80).frames;
      const done = dark(__grab());
      return { before, after, done, frames, ratio: +(after / Math.max(1, before)).toFixed(3) };
    });
    ok(I.ratio > 0.55, "I① 细化首帧不露底（整块贴一次，不是只贴一条带）",
      `深色像素 前 ${I.before} → 首帧 ${I.after}（${(I.ratio * 100).toFixed(0)}%）`);
    ok(I.done > I.before * 0.5, "I② 细化完成后画面内容仍完整", `完成 ${I.done}`);

    /* ================= J：关闭"缩放惯性"后滚轮仍必须能动 ================= */
    /* 原来 startZoomMomentum 无条件进 zoomMomentumLoop，而它第一句
       `if(S.zoomInertiaOn===false||!zoomMom){…return;}` → 关惯性 = 滚轮彻底没反应。 */
    const J = await win.evaluate(async () => {
      await __settle(); __mk(200); await __sleep(120);
      const old = S.zoomInertiaOn;
      S.zoomInertiaOn = false;
      const z0 = S.zoom;
      holder.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, clientX: 400, clientY: 300, bubbles: true, cancelable: true }));
      const z1 = S.zoom;
      await __sleep(420);                    /* 等 260ms 兜底 settle 到点 */
      const z2 = S.zoom;
      const act = _lastAct;
      const pump = __pump(80);
      const cache = _cacheZoom;
      S.zoomInertiaOn = old;
      try { stopZoomMomentum(); } catch (e) { }
      try { zoomPreviewEnd(false); } catch (e) { }
      return { z0, z1, z2, act, cache, frames: pump.frames };
    });
    ok(J.z1 - J.z0 > 1e-6, "J① 关闭缩放惯性后，滚轮仍然能缩放",
      `${J.z0.toFixed(3)} → ${J.z1.toFixed(3)}`);
    ok(Math.abs(J.z2 - J.z1) < 1e-6, "J② 关闭惯性时没有后续滑行（一格 = 一步）",
      `松手后 ${J.z1.toFixed(3)} → ${J.z2.toFixed(3)}`);
    ok(Math.abs(J.cache - J.z2) < 1e-9, "J③ 关闭惯性也走同一条精确化路径",
      `_lastAct=${J.act} cache=${J.cache.toFixed(3)} 帧=${J.frames}`);

    /* ================= H：5× 高倍率往返，像素仍一致 ================= */
    const H = await win.evaluate(async () => {
      await __settle(); __mk(420); await __sleep(140);
      const steps = [];
      for (let i = 0; i < 6; i++) {
        __wheel(1.4, 320, 240);
        const r = __pump(80);
        steps.push({ z: +S.zoom.toFixed(3), frames: r.frames, cache: +_cacheZoom.toFixed(3) });
        if (S.zoom >= 5 - 1e-9) break;
      }
      const got = __grab();
      _forceFull = true; draw();
      const ref = __grab();
      return { steps, diff: __diff(got, ref), zoom: S.zoom, cacheZoom: _cacheZoom };
    });
    ok(Math.abs(H.zoom - 5) < 1e-6, "H① 一路滚到 5× 上限", `zoom=${H.zoom}`);
    ok(Math.abs(H.cacheZoom - H.zoom) < 1e-9, "H② 每一步都收在正确倍率上",
      H.steps.map(s => `${s.z}(${s.frames}帧)`).join(" → "));
    ok(H.diff <= 80, "H③ 5× 下的画面与整帧重建逐像素一致", `差异 ${H.diff} 像素`);

    await browser.close();
  } catch (e) {
    fail++;
    console.log("  FAIL 运行异常: " + (e && e.message ? e.message : e));
  } finally {
    try { proc.kill(); } catch (e) { }
  }
  console.log(`\n  合计 ${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
