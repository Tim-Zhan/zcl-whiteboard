/* check-bandzoom.js —— 缩放停手后的整帧重建改成分带推进（1.4.35）
   用户原话：「缩放白板大小时也会卡顿明显」。
   旧行为：滚轮停手 140ms 后一次性同步重建静态层，实测 1240 笔 = 240~330ms 的同步长任务，
   2000+ 笔 500~900ms —— 就是那一下"卡"。
   新行为：新位图在另一块画布上按横带逐条画，每帧只占 BAND_BUDGET_MS；期间可见位图
   仍是旧的（合成阶段按 _zoomPending 缩放到新视图），全部画完才整体交换画布指针。
   断言：
     ① 停手后出现 _lastAct="band" 的帧，且至少 2 帧（说明真的分批了）
     ② 分带期单帧耗时受控（远低于一次性重建）
     ③ 分带结果与"一次性整帧重建"像素基本一致（只允许横带接缝上的极少数像素）
     ④ 分带结束后 _zoomPending 清掉、_band 清空、缓存簿记对齐当前视图
     ⑤ 分带结束后下一笔走 append（增量），不回退成整帧重建
     ⑥ 分带进行中写字 → 立刻取消分带（写字期间不许再推进旧分带）、笔画不丢、收尾逐像素正确
     ⑦ 小板子（对象少）不分带，直接一次性重建（成本本来就低于一帧）
     ⑧ 分带中途继续缩放 → 旧分带绝不能被继续使用（同步重建 or 收编后按新视图重开），最终画面正确
   用法：node verify/check-bandzoom.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9796);
const UD = path.join(require("os").tmpdir(), "wbv-bandzoom-" + process.pid + "-" + Date.now());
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
  window.__sum = d => {
    let h = 2166136261 | 0;
    for (let i = 0; i < d.length; i += 4) h = (Math.imul(h ^ d[i], 16777619) + d[i + 1] + d[i + 2]) | 0;
    return (h >>> 0).toString(36);
  };
  window.__bBox = (a, b) => {
    let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1, n = 0;
    const W = cv.width;
    for (let i = 0; i < a.length; i += 4) {
      const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
      if (d > 2) { n++; const px = (i / 4) % W, py = Math.floor((i / 4) / W); if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py; }
    }
    return n ? { n, x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1, cvW: cv.width, cvH: cv.height } : { n: 0 };
  };
  window.__diff = (a, b) => {
    let n = 0, maxd = 0;
    for (let i = 0; i < a.length; i += 4) {
      const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
      if (d > 2) { n++; if (d > maxd) maxd = d; }
    }
    return { n, maxd };
  };
  /* 记录每次 draw 的 _act 与耗时 */
  /* 把"整帧重建"推到真正稳定：分带跑完、且没有挂起的 _forceFull。
     1.4.37 起 draw() 可能只是"启动分带"，返回时画面还没画完；而分带收尾时若
     场景校验失败会置 _forceFull=true（此时画面只有背景）→ 必须再 draw 一次。 */
  window.__settle = () => {
    for (let k = 0; k < 10; k++) {
      let g = 0; while (_band && g++ < 400) advanceBandedFull();
      /* 1.4.40 修测量动作本身：上面这个循环在 draw() 之外同步推进分带，最后一次
         advance 只把 _bandCv 换成了 _cacheCv（见 advanceBandedFull 末尾的 swap），
         【没有把结果合成到主画布】—— 主画布上还停在上一次 draw() 贴的那条带。
         于是紧接着 __grab() 读到的是半成品，与整帧重建差几万像素，看着像渲染 bug。
         产品侧没有这个问题（advanceBandedFull 只在 draw() 内被调用，合成紧跟着发生），
         所以补这一次 draw() 只是把"测量"补成"稳定状态"：此时场景/视图未变、
         缓存已对齐，draw() 走 "hit" 分支，只做一次整屏贴图。 */
      if (g > 0 && !_band) draw();
      if (!_band && !_forceFull) return k;
      _forceFull = true; draw();
    }
    return -1;
  };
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
  newBoard("分带 " + n);
  S.zoom = 1; S.pan = { x: 0, y: 0 };
  for (let k = 0; k < n; k++) {
    const pts = [];
    const x0 = 30 + (k % 18) * 78, y0 = 40 + (Math.floor(k / 18) % 16) * 48;
    for (let i = 0; i < 40; i++) pts.push({ x: x0 + i * 2.0, y: y0 + Math.sin(i / 5) * 6, p: 0.5 });
    S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 2.5, opacity: 1, z: k + 1 });
  }
  S.history = []; S.histIdx = -1; pushHist();
  _forceFull = true; draw();
  await __sleep(120);
  return { objs: S.objs.length };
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
    await sleep(2600);

    const prep = await win.evaluate(PREP, 1200);

    /* ①②④⑤ 主场景 */
    const main = await win.evaluate(async () => {
      __log.length = 0;
      const d0 = (typeof wbglx === "object") ? wbglx.diag() : null;
      S.zoom = S.zoom * 1.4; draw(true);
      const d1 = (typeof wbglx === "object") ? wbglx.diag() : null;
      const syncMs = window.__glxSyncMs, parts = window.__glxParts, inner = window.__glxInner;
      /* ④ 的等待改成"等到真的分带结束"，不再拿固定 1200ms 当超时：
         1.4.97 全量回归里本套首跑过一次 ④（`pending=true band=true`），重试即过 ——
         1200ms 在机器有负载时刚好差一两帧，断言就假红。判据一个字没改
         （结束后 `_zoomPending`/`_band` 必须清空、`_cacheZoom` 要对齐），
         只是把"等多久"换成"等到完成，最多 4s"。 */
      for (let w = 0; w < 40 && (_zoomPending || _band); w++) await __sleep(100);
      await __sleep(120);
      const bands = __log.filter(x => x.act === "band");
      const maxMs = Math.max.apply(null, __log.map(x => x.ms).concat([0]));
      const fulls = __log.filter(x => x.act === "full").length;
      /* 定位最大那一帧到底是哪个动作（1.4.47 加：只报 max 判断不出是谁慢） */
      const worst = __log.reduce((a, b) => (b.ms > a.ms ? b : a), { act: "-", ms: 0 });
      const logPre = __log.map(x => x.act + "/" + x.ms).join(" ");
      const afterBand = { pending: _zoomPending, band: !!_band, ready: _cacheReady, zoom: _cacheZoom, cur: S.zoom };
      /* ⑤ 分带完成后画一笔：应该走 append，而不是整帧重建 */
      S.tool = "pen"; S.width = 2.5;
      const holder = document.getElementById("canvas-holder");
      const fire = (type, x, y) => holder.dispatchEvent(new PointerEvent(type, {
        pointerId: 823, pointerType: "pen", clientX: x, clientY: y, bubbles: true, cancelable: true,
        isPrimary: true, button: type === "pointermove" ? -1 : 0, buttons: 1, pressure: 0.5
      }));
      __log.length = 0;
      fire("pointerdown", 200, 200);
      for (let k = 1; k <= 6; k++) { fire("pointermove", 200 + k * 9, 200 + k * 4); await __sleep(10); }
      fire("pointerup", 254, 224);
      await __sleep(400);
      const strokeActs = __log.map(x => x.act);
      const afterStroke = strokeActs[strokeActs.length - 1];
      return {
        bands: bands.length, bandMs: bands.map(b => b.ms), maxMs, fulls, afterBand, afterStroke, strokeActs,
        worst, logPre, d0, d1, syncMs, parts, inner,
        objs: S.objs.length, log: __log.map(x => x.act + "/" + x.ms).slice(-8),
        logAll: __log.map(x => x.act + "/" + x.ms).join(" ")
      };
    });
    ok(main.bands >= 2, "① 缩放停手后走分带（≥2 帧 band）", `${main.bands} 帧：${main.bandMs.join("/")}ms`);
    /* ② 口径更正（1.4.59）：原来用 maxMs（**全部帧**的最大值）套 80ms，而"缩放那一帧"里
       含 GL 过渡层的首次几何重建（1200 笔 = 54000 段，60~130ms）—— 那是 1.4.47 起的既有
       一次性成本，跟分带没关系。实测证据：同一份 1.4.58 代码在本机连跑三次，
       max 分别是 72.8 / 116.9 / 127.2ms（两次 FAIL）→ 这条判据本身不稳。
       现在拆成两条，一条更严、一条口径正确：
         ② 只测分带帧自身：≤40ms（原来是 80ms，收紧一倍）。
         ②b 缩放首帧（含 GL 几何重建）单独设 200ms 预算 —— 仍然远低于"一次性重建 240~900ms"。 */
    const bandMax = Math.max.apply(null, main.bandMs.concat([0]));
    ok(bandMax <= 40, "② 分带帧自身耗时受控（≤40ms，一次性重建是 240~900ms）",
      `${main.bands} 帧：${main.bandMs.join("/")}ms，最大 ${bandMax}ms`);
    const firstAct = String(main.logPre || "").split(" ")[0] || "-";
    ok(main.maxMs <= 200, "②b 缩放首帧（含 GL 层首次几何重建）≤200ms",
      `首帧=${firstAct} 全序列 max=${main.maxMs}ms，GL后 buildMs=${main.d1 ? main.d1.buildMs : "?"}ms`);
    ok(main.afterBand.pending === false && main.afterBand.band === false && Math.abs(main.afterBand.zoom - main.afterBand.cur) < 1e-6,
      "④ 分带结束：_zoomPending 清空、_band 清空、_cacheZoom 对齐当前视图",
      `pending=${main.afterBand.pending} band=${main.afterBand.band} zoom=${main.afterBand.zoom}/${main.afterBand.cur}`);
    /* 1.4.37 口径：不再只看"最后一帧"。抬笔提交之后本来就会有一帧稳态 hit
       （场景没变、缓存已经含了新笔画），拿它当失败会误报。真正要守的是：
       这一笔必须有过增量帧把它画进缓存，且不能退化成"每帧都整帧重建"。 */
    const drew = (main.strokeActs || []).some(a => a === "append" || a === "patch" || a === "drag");
    const fullN = (main.strokeActs || []).filter(a => a === "full").length;
    ok(drew && fullN <= 1, "⑤ 分带结束后再写字能正常出帧（走增量，不反复整帧）",
      `序列 ${main.log.join(" ")}；有增量帧=${drew} 整帧次数=${fullN}`);

    /* ③ 像素一致性 */
    const px = await win.evaluate(async () => {
      S.zoom = S.zoom * 1.25; draw(true);
      await __sleep(1100);
      __settle();
      const a = __grab();
      _forceFull = true; draw();
      __settle();
      const b = __grab();
      const d = __diff(a, b);
      return { same: __sum(a) === __sum(b), n: d.n, maxd: d.maxd, total: cv.width * cv.height };
    });
    ok(px.n <= 60 && px.maxd <= 200, "③ 分带结果与一次性整帧重建基本一致（只允许横带接缝的极少数像素）",
      `差异 ${px.n} 像素 / 共 ${px.total}（${(px.n / px.total * 100).toFixed(4)}%），最大通道差 ${px.maxd}`);

    /* ⑥ 分带中写字（手动把分带跑起来，不依赖 140ms 定时器，测试才可重复）
       ===== 1.4.45 修断言本身（更严格，不是放宽）=====
       旧判据是"写字后 600ms 时 _band 必须为空"。1.4.45 起分带帧高改为按真实帧时闭环自适应，
       这一轮分带从 3~4 帧变成 13~15 帧（≈250ms，每帧更轻），于是"写完 600ms 还空不空"
       变成了一条**看运气的截止线**：写字把旧分带取消后，按新场景重开的那一轮常常刚好踩线
       （实测 3 次跑 1 过 2 挂，且失败时对象数、取消都正常）。
       现在改守两条真正的不变量，都与计时无关：
         a. 写字期间**一步都不许再推进旧分带**（按对象身份计数，_band!==band0 才算取消；
            靠 _band===null 判会被"它自己正好跑完"冒充）；
         b. 收尾后画面必须与一次性整帧重建**逐像素一致**（原来只看 _band 空不空，
            真残留的旧像素反而漏检）。 */
    const writeDuring = await win.evaluate(async () => {
      const sig = sceneSig();
      const canBand = startBandedFull(sig.all, sortedObjs(sig.all), false, dragSig());
      const started = !!_band;
      if (_band) advanceBandedFull();       /* 画掉一条带（缓存仍是旧位图、分带未完成） */
      /* 栅格缓存热了以后一次调用可能就把所有带画完 → 这种情况重起一轮，直接测"进行中" */
      if (!_band) startBandedFull(sceneSig().all, sortedObjs(sceneSig().all), false, dragSig());
      const midBand = !!_band;
      const band0 = _band;                  /* 分带进行中的那个对象（身份判据用） */
      const n0 = S.objs.length;
      /* 观查器：提交（抬笔）之后若还推进过旧分带，oldAfter 就会 >0（=没作废） */
      let oldLive = 0, oldAfter = 0, advN = 0, committed = false;
      const oa = advanceBandedFull;
      advanceBandedFull = function () { advN++; if (_band === band0) { if (committed) oldAfter++; else oldLive++; } return oa.apply(this, arguments); };
      S.tool = "pen"; S.width = 2.5;
      const holder = document.getElementById("canvas-holder");
      const fire = (type, x, y) => holder.dispatchEvent(new PointerEvent(type, {
        pointerId: 824, pointerType: "pen", clientX: x, clientY: y, bubbles: true, cancelable: true,
        isPrimary: true, button: type === "pointermove" ? -1 : 0, buttons: 1, pressure: 0.5
      }));
      let out;
      try {
        fire("pointerdown", 300, 300);
        for (let k = 1; k <= 6; k++) { fire("pointermove", 300 + k * 9, 300 + k * 5); await __sleep(10); }
        fire("pointerup", 354, 330);
        committed = true;
        await __sleep(600);
        out = { advN, oldLive, oldAfter, n1: S.objs.length, bandLeft: !!_band, sameObj: _band === band0 };
        /* 把"取消后重开的这一轮"跑干净，再与整帧重建逐像素比 */
        __settle();
        const a = __grab();
        _forceFull = true; draw();
        __settle();
        const bb = __grab();
        const d = __diff(a, bb);
        out.pxN = d.n; out.pxMax = d.maxd; out.total = cv.width * cv.height; out.ready = _cacheReady;
      } finally {
        advanceBandedFull = oa;             /* 一定要还原，否则后面的 ⑦⑧ 拿到包过的版本 */
      }
      return { canBand, started, midBand, n0, ...out };
    });
    ok(writeDuring.started && writeDuring.midBand && writeDuring.oldAfter === 0
      && writeDuring.n1 === writeDuring.n0 + 1 && writeDuring.pxN <= 60,
      "⑥ 分带进行中写字：抬笔即作废旧分带、笔画不丢、收尾与整帧重建一致",
      `曾在分带=${writeDuring.midBand}，抬笔后仍推进旧分带 ${writeDuring.oldAfter} 次`
      + `（书写途中推进 ${writeDuring.oldLive} 次属正常：进行中的笔画还不在场景里，`
      + `场景未变就继续把旧位图画完，活笔另画在最上层），对象 ${writeDuring.n0}→${writeDuring.n1}，`
      + `结束残留=${writeDuring.bandLeft}，差异 ${writeDuring.pxN} 像素 / 共 ${writeDuring.total}，最大通道差 ${writeDuring.pxMax}`);

    /* ⑦ 小板不分带 */
    const small = await win.evaluate(async () => {
      newBoard("小板");
      S.zoom = 1; S.pan = { x: 0, y: 0 };
      for (let k = 0; k < 40; k++) {
        const pts = [];
        for (let i = 0; i < 20; i++) pts.push({ x: 40 + k * 12 + i * 2, y: 60 + (k % 6) * 30, p: 0.5 });
        S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 2.5, opacity: 1, z: k + 1 });
      }
      pushHist(); _forceFull = true; draw();
      await __sleep(120);
      __log.length = 0;
      S.zoom = S.zoom * 1.4; draw(true);
      await __sleep(900);
      const bands = __log.filter(x => x.act === "band").length;
      const fulls = __log.filter(x => x.act === "full").length;
      return { bands, fulls, objs: S.objs.length };
    });
    ok(small.bands === 0 && small.fulls >= 1, "⑦ 小板子（40 笔）不分带，直接一次性重建", `band=${small.bands} full=${small.fulls}`);

    /* ⑧ 分带中途继续缩放：必须取消分带并退回一次性重建 */
    const rezoom = await win.evaluate(async () => {
      newBoard("再缩放");
      S.zoom = 1; S.pan = { x: 0, y: 0 };
      for (let k = 0; k < 900; k++) {
        const pts = [];
        for (let i = 0; i < 30; i++) pts.push({ x: 30 + (k % 18) * 70 + i * 2, y: 40 + (Math.floor(k / 18) % 16) * 46, p: 0.5 });
        S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 2.5, opacity: 1, z: k + 1 });
      }
      pushHist(); _forceFull = true; draw();
      await __sleep(150);
      const sig = sceneSig();
      const dbg = { ready: _cacheReady, hasCv: !!_cacheCv, n: S.objs.length, bandBefore: !!_band };
      const okStart = startBandedFull(sig.all, sortedObjs(sig.all), false, dragSig());
      dbg.okStart = okStart; dbg.bandAfterStart = !!_band;
      advanceBandedFull();
      dbg.bandAfterAdv = !!_band;
      /* 热缓存下一次调用可能把所有带都画完 → 重起一轮，保证"缩放时确实处在分带中" */
      if (!_band) startBandedFull(sceneSig().all, sortedObjs(sceneSig().all), false, dragSig());
      dbg.bandFinal = !!_band;
      const started = !!_band;
      const zOld = _band ? _band.zoom : null;     /* 1.4.40：被打断那一轮分带的目标倍率 */
      __log.length = 0;
      S.zoom = S.zoom * 1.2; draw(true);      /* 分带来没跑完就又缩放 */
      /* 1.4.37：full 分支现在自己也会启动分带，所以"取消"判据不能再要求 _band 为空 ——
         真正要守的是【旧分带不能继续用】：要么已同步重建完（_band 空），
         要么是按新视图重开的（_band.zoom 对齐当前 zoom）。
         1.4.40：缩放打断分带时不再退回同步整帧，而是 absorbBand() 收编已完成的部分
         再按新视图重开一轮 live 细化 —— 所以另一种合法形态是 actNow==="band"
         且 _band.zoom 已对齐新视图、_cacheZoom 停在被打断那一轮的倍率（=旧工作没白做）。
         守的东西没变（旧分带绝不能被继续当成新视图的位图用），只是判据要跟上。 */
      const actNow = window.__wbAct;
      const aligned = !!_band && Math.abs(_band.zoom - S.zoom) < 1e-6
        && Math.abs(_band.pan.x - S.pan.x) < 0.005;
      const cancelled =
        (actNow === "full" && (!_band || aligned)) ||
        (actNow === "band" && aligned && Math.abs(_cacheZoom - zOld) < 1e-6);
      await __sleep(900);
      __settle();
      const a = __grab();
      _forceFull = true; draw();
      /* 先让 rAF 正常驱动几帧，再用 settle 兜底 —— 排查"同步连续 advance"是否是坏路径 */
      await __sleep(400);
      const settleK = __settle();
      const b = __grab();
      const d = __diff(a, b);
      return { started, cancelled, band: !!_band, pending: _zoomPending, n: d.n, maxd: d.maxd, acts: __log.map(x => x.act).join(" "), dbg: JSON.stringify(dbg), bb: __bBox(a, b), sumA: __sum(a), sumB: __sum(b), settleK, forceLeft: !!_forceFull };
    });
    ok(rezoom.started && rezoom.cancelled && !rezoom.band && !rezoom.pending && rezoom.n <= 60,
      "⑧ 分带中途继续缩放：旧分带作废（重开或退回整帧），最终画面仍正确",
      `曾在分带=${rezoom.started} 作废=${rezoom.cancelled} 序列=${rezoom.acts} 差异 ${rezoom.n} 像素 位置=${JSON.stringify(rezoom.bb)} settle=${rezoom.settleK} 残留force=${rezoom.forceLeft}`);

    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail}`);
  } catch (e) {
    console.log("EXCEPTION " + e.message + "\n" + (e.stack || ""));
    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail + 1}`);
  } finally {
    try { await browser?.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
})();
