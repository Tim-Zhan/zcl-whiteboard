/* check-dpi.js —— 高分屏（DPR≠1）下的缩放锐度与"边缘拖影"回归
   用户 2026-11-09：「在缩放操作时，屏幕边缘会出现明显的模糊和拖影现象，
   而我希望缩放后的画面保持锐利、清晰且完全没有拖影」。

   根因（1.4.42 修）：分带合成那一句把【设备像素】和【CSS 像素】混着用 ——
       ctx.drawImage(_bandCv,_cacheMdev,y0,cv.width,y1-y0, 0, (y0-_cacheMdev)/dpr, cvW, (y1-y0)/dpr);
   源用 cv.width（设备像素）、目标宽度用 cvW（CSS 像素），y 还除以了 dpr。
   dpr=1 时两者相等（所以全部既有回归都看不出来，它们都在 DPR=1 跑），
   dpr=1.5 时等于把这条带【横向缩到 1/dpr、纵向缩到 1/dpr、并上移 Mdev/dpr】：
   贴完的条带下方留着上一帧的像素 → 屏幕底部整条不刷新（拖影），
   贴上去的内容小了一圈（模糊 + 错位）。分带 ~20 帧里每一帧都这样，最后 swap 才正确。

   断言（全部在 DPR=1.5 下）：
     ① 前置：页面 dpr=1.5 且 canvas 尺寸 = round(css×1.5)
     ② 分带真的启动了（≥2 帧 band）
     ③ 首帧【没有任何一整行】与旧屏完全相同（原 bug：底部约 130 行 100% 相同）
     ④ 首帧底部标记线的纵向位置与最终画面一致（≤2 设备像素；原 bug 会偏上百像素）
     ⑤ 分带结束 = 一次性整帧重建（逐像素一致，只允许接缝上的极少数像素）
     ⑥ 缩小（k<1）时 `_bandCv` 底图不透满（没有透明像素 → 不会露出上一帧）
     ⑦ 分带被打断收编后 `_cacheCv` 也不带洞（否则之后每一帧都在放大洞）
     ⑧ 合成器过渡的 translate 量化到整数设备像素（小数会让边缘每帧抖）
   用法：node verify/check-dpi.js        （固定 --force-device-scale-factor=1.5） */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9901);
const DPR = process.env.DPR || "1.5";
const UD = path.join(require("os").tmpdir(), "wbv-dpi-" + process.pid + "-" + Date.now());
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

/* 场景：600 笔（撑起分带工作量）+ 底部一条粗标记线（量纵向几何用） */
const PREP = async (n) => {
  window.__sleep = ms => new Promise(r => setTimeout(r, ms));
  window.__grab = () => ctx.getImageData(0, 0, cv.width, cv.height).data;
  window.__diff = (a, b) => {
    let n = 0, maxd = 0;
    for (let i = 0; i < a.length; i += 4) {
      const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
      if (d > 2) { n++; if (d > maxd) maxd = d; }
    }
    return { n, maxd };
  };
  /* 逐行统计【旧屏的内容边缘像素】有多少在这一帧里原封不动。
     只看"整行完全相同"没有诊断价值：空白行两屏当然一样，而 12% 的缩放会让
     内容边缘整体位移 —— 所以"旧屏的边缘像素 90% 以上还停在原处"才是残留的签名。 */
  window.__rowEdge = (d, old) => {
    const W = cv.width, out = [];
    for (let y = 0; y < cv.height; y += 2) {
      let edge = 0, same = 0;
      for (let x = 0; x + 1 < W; x += 2) {
        const i = (y * W + x) * 4, j = i + 4;
        const grad = Math.max(Math.abs(old[i] - old[j]), Math.abs(old[i + 1] - old[j + 1]), Math.abs(old[i + 2] - old[j + 2]));
        if (grad < 40) continue;      /* 不是内容边缘 */
        edge++;
        if (d[i] === old[i] && d[i + 1] === old[i + 1] && d[i + 2] === old[i + 2]) same++;
      }
      out.push({ y, edge, p: edge ? same / edge : -1 });
    }
    return out;
  };
  /* 最长的"整段没刷新"行数：边缘像素 ≥5 且 90% 以上没动 → 残留；无边缘的行不打断连续段 */
  window.__staleRun = (rows) => {
    let curFrom = -1, curTo = -1, best = { rows: 0, at: -1, dev: 0 };
    for (const r of rows) {
      if (r.edge < 5) continue;    /* 没有内容边缘的行不打断连续段（空白行跳过） */
      if (r.p >= 0.9) {
        if (curFrom < 0) curFrom = r.y;
        curTo = r.y;
        const dev = curTo - curFrom + 2;
        if (dev > best.dev) best = { rows: (curTo - curFrom) / 2 + 1, at: curFrom, dev };
      } else { curFrom = -1; curTo = -1; }
    }
    return best;
  };
  /* 红色标记线所在行（彩色计数：黑色的条纹不会被误判成标记线） */
  window.__markerRow = (d) => {
    const W = cv.width; let best = -1, bi = 0;
    for (let y = Math.floor(cv.height * 0.4); y < cv.height; y++) {
      let n = 0;
      for (let x = 0; x < W; x += 3) {
        const i = (y * W + x) * 4;
        if (d[i] > 140 && d[i + 1] < 90 && d[i + 2] < 90) n++;
      }
      if (n > best) { best = n; bi = y; }
    }
    return { row: bi, red: best };
  };
  /* 采样统计 alpha<255 的数量（整块 imageData 太大，隔点采样） */
  window.__alphaHoles = (c) => {
    const g = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let holes = 0, tot = 0;
    for (let i = 3; i < g.length; i += 4 * 7) { tot++; if (g[i] < 255) holes++; }
    return { holes, tot };
  };
  newBoard("dpi " + n);
  S.objs.length = 0;
  S.zoom = 1; S.pan = { x: 0, y: 0 };
  for (let k = 0; k < n; k++) {
    const pts = [];
    /* 铺满整屏（含底部）：残留/漏刷新的签名只在"有内容"的地方看得见 */
    const x0 = 10 + (k % 22) * 57, y0 = 12 + (Math.floor(k / 22) % 28) * 23;
    for (let i = 0; i < 30; i++) pts.push({ x: x0 + i * 2.0, y: y0 + Math.sin(i / 4) * 5, p: 0.5 });
    S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 2.5, opacity: 1, z: k + 1 });
  }
  /* 标记线：世界 y=460，画成【红色】粗线 —— 条纹是黑的，彩色计数不会互相干扰 */
  S.objs.push({ type: "stroke", points: [{ x: 0, y: 460, p: .5 }, { x: 300, y: 460, p: .5 }, { x: 700, y: 460, p: .5 }], color: "#ff0000", width: 14, opacity: 1, z: 9999 });
  S.history = []; S.histIdx = -1; pushHist();
  _forceFull = true; draw();
  await __sleep(150);
  return { objs: S.objs.length, dpr: window.devicePixelRatio, cw: cv.width, ch: cv.height, cssW: cvW, cssH: cvH };
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=" + DPR, "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
  let browser, win;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);
    const prep = await win.evaluate(PREP, 600);

    /* ---------- A：放大后的分带（闪烁/拖影/几何） ---------- */
    const A = await win.evaluate(async () => {
      const old = __grab();
      S.zoom = 1.12; S.pan = { x: -30, y: -20 };
      _zoomPending = true;
      zoomSettleNow();                     /* 同步起分带，并已推进第一帧 */
      const started = !!_band;
      const f1 = __grab();
      const rows = __rowEdge(f1, old);
      const stale = __staleRun(rows);
      const maxRow = rows.filter(r => r.edge >= 5).reduce((a, b) => b.p > a.p ? b : a, { y: -1, p: 0 });
      const m1 = __markerRow(f1);
      const y0n = _band && _band.y0n, y1n = _band && _band.y1n;
      /* 跑完分带 */
      let guard = 0, bandFrames = started ? 1 : 0;
      while (_band && guard++ < 400) { draw(); bandFrames++; await __sleep(16); }
      await __sleep(200); draw();
      const sharp = __grab();
      const mf = __markerRow(sharp);
      /* ⑤ 对照：一次性整帧重建 */
      _forceFull = true; draw();
      await __sleep(200);
      const full = __grab();
      const d = __diff(sharp, full);
      return { started, bandFrames, y0n, y1n, maxRow, stale, m1, mf, n: d.n, maxd: d.maxd, ch: cv.height };
    });

    ok(prep.dpr > 1.01, "① 前置：真的跑在高分屏上（dpr>1）", `dpr=${prep.dpr}`);
    ok(Math.abs(prep.cw - Math.round(prep.cssW * prep.dpr)) <= 1,
      "① 前置：canvas 设备像素 = CSS × dpr", `${prep.cw} = ${prep.cssW} × ${prep.dpr}`);
    ok(A.started && A.bandFrames >= 2, "② 放大走分带细化（≥2 帧）", `帧数 ${A.bandFrames} 首帧带范围 ${A.y0n}~${A.y1n}`);
    ok(A.stale.dev < A.ch * 0.05, "③ 分带首帧【没有成片的行被漏刷新】（原 bug：底部约 13% 的行 100% 残留）",
      `最长连续残留 ${A.stale.dev} 设备像素（从 y=${A.stale.at} 起）/ 画布高 ${A.ch}；最差内容行 ${(A.maxRow.p * 100).toFixed(0)}%`);
    ok(Math.abs(A.m1.row - A.mf.row) <= 2, "④ 首帧标记线与最终画面纵向位置一致（未被缩放/位移）",
      `首帧 y=${A.m1.row}（红 ${A.m1.red}）/ 最终 y=${A.mf.row}（红 ${A.mf.red}）（画布高 ${A.ch}）`);
    ok(A.n <= 60, "⑤ 分带结果 = 一次性整帧重建", `差异 ${A.n} 像素（最大通道差 ${A.maxd}）`);

    /* ---------- B：缩小（缓冲区装不下 → 底图必须不透满） ---------- */
    const B = await win.evaluate(async () => {
      S.zoom = 1; S.pan = { x: 0, y: 0 };
      /* 先在【缓冲区之外】放一条蓝线（世界 y=1000）：1× 视口只到世界 ~668，
         缓冲区也只到 ~868 —— 旧位图里根本没有它，只有"粗预览"会把它画出来。
         缩小到 0.5× 后它落在屏幕 y≈500（CSS）处，正好在"旧位图盖不满"的那一圈里。 */
      S.objs.push({ type: "stroke", points: [{ x: 0, y: 1000, p: .5 }, { x: 300, y: 1000, p: .5 }, { x: 900, y: 1000, p: .5 }], color: "#0000ff", width: 14, opacity: 1, z: 9998 });
      bumpScene();
      _forceFull = true; draw(); await __sleep(200);
      /* 0.5 倍：视口要 2× 世界范围，缓冲区（±30%）肯定装不下 → 底图会有空白环 */
      S.zoom = 0.5; S.pan = { x: 0, y: 0 };
      _zoomPending = true; zoomSettleNow();
      const started = !!_band;
      const holes1 = _bandCv ? __alphaHoles(_bandCv) : { holes: -1, tot: 0 };
      /* 首帧里那圈（缓冲区外、旧位图没有的区域）必须已经有内容 —— 蓝色标记线 */
      const f1 = __grab(); const W = cv.width;
      const rowOf = (d) => {
        let best = -1, bi = 0;
        for (let y = Math.floor(cv.height * 0.4); y < cv.height; y++) {
          let n = 0;
          for (let x = 0; x < W; x += 3) { const i = (y * W + x) * 4; if (d[i] < 90 && d[i + 1] < 90 && d[i + 2] > 140) n++; }
          if (n > best) { best = n; bi = y; }
        }
        return { row: bi, blue: best };
      };
      const ring1 = rowOf(f1);
      /* 中途继续缩放 → 触发 absorbBand 收编（带洞的位图会被存成缓存） */
      S.zoom = 0.62; S.pan = { x: -40, y: -30 };
      _zoomPending = true; draw();
      await __sleep(60);
      const holes2 = (_cacheCv && _cacheReady) ? __alphaHoles(_cacheCv) : { holes: -1, tot: 0 };
      /* 收尾并校验最终画面仍然正确 */
      let guard = 0;
      while (_band && guard++ < 400) { draw(); await __sleep(16); }
      await __sleep(200); draw();
      const a = __grab();
      const ringF = rowOf(a);
      _forceFull = true; draw(); await __sleep(200);
      const b2 = __grab();
      const d = __diff(a, b2);
      return { started, holes1, holes2, n: d.n, ring1, ringF, ch: cv.height,
        expRing: Math.round(1000 * 0.5 * (window.devicePixelRatio || 1)) };
    });
    ok(B.started, "⑥ 缩小也走分带（前置）");
    ok(B.holes1.holes === 0, "⑥ 缩小底图不透满：`_bandCv` 无透明像素（不会露出上一帧）",
      `透明采样 ${B.holes1.holes} / ${B.holes1.tot}`);
    ok(B.holes2.holes === 0, "⑦ 收编后的缓存不带洞（否则之后每帧都在放大洞）",
      `透明采样 ${B.holes2.holes} / ${B.holes2.tot}`);
    ok(B.n <= 60, "⑦ 缩小被打断后最终画面仍正确", `差异 ${B.n} 像素`);
    ok(B.ring1.blue > 40 && Math.abs(B.ring1.row - B.expRing) <= 4,
      "⑨ 缩小时【缓冲区之外】的内容首帧就在（粗预览铺底，不是背景空洞）",
      `首帧蓝行 y=${B.ring1.row}（${B.ring1.blue} 像素）/ 应在 y=${B.expRing}（世界 y=1000 @0.5×，画布高 ${B.ch}）`);

    /* ---------- C：合成器过渡的平移量化 ---------- */
    const C = await win.evaluate(() => {
      S.zoom = 1; S.pan = { x: 0, y: 0 }; _forceFull = true; draw();
      const began = zoomPreviewBegin();
      if (!began) return { began: false };
      S.zoom = 1.37; S.pan = { x: -13.37, y: 7.71 };
      zoomPreviewApply();
      const t = cv.style.transform || "";
      zoomPreviewEnd(false);
      const m = t.match(/translate\(\s*([-\d.]+)px\s*,\s*([-\d.]+)px\s*\)/);
      const dpr = window.devicePixelRatio || 1;
      /* 容差 0.01 设备像素：CSSOM 回读会把数字序列化到约 6 位有效数字
         （-13.333333… 读回来是 -13.3333），这不是量化没生效。 */
      const intDev = m ? (Math.abs(parseFloat(m[1]) * dpr - Math.round(parseFloat(m[1]) * dpr)) < 0.01
        && Math.abs(parseFloat(m[2]) * dpr - Math.round(parseFloat(m[2]) * dpr)) < 0.01) : false;
      return { began, t, intDev, dpr };
    });
    ok(C.began === true, "⑧ 合成器过渡可用（前置）");
    ok(C.intDev === true, "⑧ 过渡位移量化到整数设备像素（小数会让边缘每帧抖）", C.t);

    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail}`);
  } catch (e) {
    console.log("EXCEPTION " + e.message + "\n" + (e.stack || ""));
    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail + 1}`);
  } finally {
    try { await browser?.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
})();
