/* check-fullband.js —— 整帧重建（full）的正确性与"不许再分带"守卫
   1.4.37 曾把 `_act="full"` 也改成分带推进（撤销/切板 59ms → 20ms），
   但发现**偶发漏画**：900 笔的板反复"强制整帧 + 同步推进分带"，约 1/6 次会有 8% 的笔画
   没画上去（差异像素铺满整个内容区、每次 sum 都不同；同一场景走 rAF 逐帧推进则 100% 正确）。
   根因没定位到，而这种"撤销后有些笔画不见了"的偶发渲染缺失比 39ms 卡顿严重得多 → 已回退。

   这套测试现在守两件事：
     A. 整帧重建（撤销/换背景/切板）之后画面必须**完全正确**（与再重建一次逐像素一致，
        1200 笔单次 ≤150ms）；
     B. 这条路径**不许**再走分带（`_lastAct` 必须是 full）。将来谁再改回去，这里会立刻红。
   分带本身的能力仍由 check-bandzoom.js 守（缩放停手那条路径还在用）。

   用法：node verify/check-fullband.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9797);
const UD = path.join(require("os").tmpdir(), "wbv-fullband-" + process.pid + "-" + Date.now());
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
    let n = 0, maxd = 0;
    for (let i = 0; i < a.length; i += 4) {
      const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
      if (d > 2) { n++; if (d > maxd) maxd = d; }
    }
    return { n, maxd };
  };
  window.__drain = () => { let g = 0; while (_band && g++ < 400) advanceBandedFull(); return g; };
  window.__dark = (d) => { let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] < 200 && d[i + 1] < 200 && d[i + 2] < 200) n++; return n; };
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
  /* opt: {dx,dy,color} —— 必须给不同板不同偏移/颜色，否则两块板生成的笔画坐标完全一样，
     "切板后画面变了" 这条断言的前提就不成立（1.4.37 第一版就是这么白过的）。 */
  window.__mk = (name, m, opt) => {
    const dx = (opt && opt.dx) || 0, dy = (opt && opt.dy) || 0, col = (opt && opt.color) || "#1f1f1f";
    newBoard(name);
    S.zoom = 1; S.pan = { x: 0, y: 0 };
    S.objs = [];
    for (let k = 0; k < m; k++) {
      const pts = [];
      const x0 = 30 + dx + (k % 18) * 78, y0 = 40 + dy + (Math.floor(k / 18) % 16) * 48;
      for (let i = 0; i < 40; i++) pts.push({ x: x0 + i * 2.0, y: y0 + Math.sin(i / 5) * 6, p: 0.5 });
      S.objs.push({ type: "stroke", points: pts, color: col, width: 2.5, opacity: 1, z: k + 1 });
    }
    S.history = []; S.histIdx = -1; pushHist();
    _forceFull = true; draw();
  };
  window.__mk("整帧 " + n, n);
  await __sleep(250);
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

    const prep = await win.evaluate(PREP, 1500);
    ok(prep.objs === 1500, "准备：1500 笔的板已就绪", `objs=${prep.objs}`);

    /* ① 撤销：对象数正确、走 full、单次受控、画面完全正确 */
    const undo = await win.evaluate(async () => {
      S.objs.push({ type: "stroke", points: [{ x: 500, y: 700, p: .5 }, { x: 560, y: 720, p: .5 }, { x: 620, y: 740, p: .5 }], color: "#c00000", width: 4, opacity: 1, z: 99999 });
      pushHist();
      bumpScene(); _forceFull = true; draw();
      await __sleep(700);
      __log.length = 0;
      undo();
      await __sleep(400);
      const acts = __log.map(x => x.act);
      const maxMs = Math.max.apply(null, __log.map(x => x.ms).concat([0]));
      const a = __grab();
      _forceFull = true; draw(); await __sleep(300);
      const b = __grab();
      return { objs: S.objs.length, acts, maxMs, bands: acts.filter(x => x === "band").length, d: __diff(a, b) };
    });
    ok(undo.objs === 1500, "① 撤销后对象数回到 1500", `objs=${undo.objs}`);
    ok(undo.bands === 0, "② 整帧重建**不**走分带（1.4.37 试过又回退：偶发漏画 8%）", `act 序列 ${undo.acts.join(" ")}`);
    ok(undo.maxMs <= 150, "③ 撤销后单次同步重建耗时受控（1200~1500 笔预算 150ms）", `max ${undo.maxMs}ms`);
    ok(undo.d.n <= 40, "④ 撤销后的画面与再重建一次逐像素一致", `差异 ${undo.d.n} 像素`);

    /* ② 换背景 */
    const bg = await win.evaluate(async () => {
      __log.length = 0;
      S.bg = "#fdf3d8"; _forceFull = true; draw();
      await __sleep(300);
      const d = ctx.getImageData(6, 6, 1, 1).data;
      const want = [253, 243, 216];
      const hit = Math.abs(d[0] - want[0]) <= 3 && Math.abs(d[1] - want[1]) <= 3 && Math.abs(d[2] - want[2]) <= 3;
      const px = __grab(); const dark = __dark(px);
      S.bg = "#ffffff";
      return { hit, got: [d[0], d[1], d[2]], dark, acts: __log.map(x => x.act).join(" "), bands: __log.filter(x => x.act === "band").length };
    });
    ok(bg.hit, "⑤ 换背景色后画面角落就是新底色", `rgb=${bg.got.join(",")} acts=${bg.acts}`);
    ok(bg.dark > 1000, "⑥ 换背景后内容没丢（深色像素仍在）", `深色像素=${bg.dark}`);
    ok(bg.bands === 0, "⑦ 换背景不走分带", bg.acts);

    /* ③ 切板：A(800 黑) → B(500 蓝、坐标整体偏移) → 切回 A */
    const sw = await win.evaluate(async () => {
      __mk("板 A", 800); await __sleep(300); saveAll();
      const idA = S.boardId;
      const pxA = __grab(); const darkA = __dark(pxA);
      __mk("板 B", 500, { dx: 24, dy: 160, color: "#0a3d62" }); await __sleep(300); saveAll();
      const pxB = __grab();
      const toB = __diff(pxA, pxB).n;             /* 真的换画面了？ */
      __log.length = 0;
      loadBoard(idA);
      await __sleep(600);
      const pxBack = __grab(); const darkBack = __dark(pxBack);
      return {
        objs: S.objs.length, darkA, darkBack, toB, back: __diff(pxA, pxBack).n,
        acts: __log.map(x => x.act).join(" "), bands: __log.filter(x => x.act === "band").length, band: !!_band
      };
    });
    ok(sw.objs === 800, "⑧ 切板后对象数正确", `objs=${sw.objs}`);
    ok(sw.darkBack > sw.darkA * 0.9, "⑨ 切板后画面确实是那块板的内容（不是空白）", `深色 A=${sw.darkA} 切回后=${sw.darkBack}`);
    ok(sw.toB > 1000, "⑩ 两块板画面确实不同（断言前提成立）", `A→B 差异 ${sw.toB} 像素`);
    ok(sw.back <= 40, "⑪ 切回板 A 后与切走时逐像素一致（没有板 B 残留）", `差异 ${sw.back} 像素`);
    ok(sw.bands === 0 && !sw.band, "⑫ 切板不走分带", `acts=${sw.acts} 残留分带=${sw.band}`);

    /* ④ 小板 */
    const small = await win.evaluate(async () => {
      __mk("小板 100", 100); await __sleep(250);
      __log.length = 0;
      _forceFull = true; draw(); await __sleep(200);
      const px = __grab();
      return { bands: __log.filter(x => x.act === "band").length, dark: __dark(px), acts: __log.map(x => x.act).join(" ") };
    });
    ok(small.bands === 0 && small.dark > 50, "⑬ 小板（100 笔）同步重建且内容正确", `深色像素=${small.dark} acts=${small.acts}`);

    /* ⑤ 分带（缩放路径）进行中写字：不丢笔、收尾干净 */
    const wr = await win.evaluate(async () => {
      __mk("分带写字 1200", 1200); await __sleep(400);
      S.zoom = S.zoom * 1.5; draw(true);
      _forceFull = true; draw();                 /* full 是同步的 → 之后手动起一轮缩放型分带 */
      if (!_band) { const g = sceneSig(); startBandedFull(g.all, sortedObjs(g.all), false, dragSig()); }
      const inBand = !!_band;
      const n0 = S.objs.length;
      S.tool = "pen"; S.width = 2.5; S.color = "#c00000";
      const holder = document.getElementById("canvas-holder");
      const fire = (type, x, y) => holder.dispatchEvent(new PointerEvent(type, {
        pointerId: 831, pointerType: "pen", clientX: x, clientY: y, bubbles: true, cancelable: true,
        isPrimary: true, button: type === "pointermove" ? -1 : 0, buttons: 1, pressure: 0.5
      }));
      fire("pointerdown", 240, 240);
      for (let k = 1; k <= 8; k++) { fire("pointermove", 240 + k * 12, 240 + k * 6); await __sleep(12); }
      fire("pointerup", 336, 288);
      await __sleep(700);
      __drain(); await __sleep(150);
      const n1 = S.objs.length;
      const last = S.objs[n1 - 1];
      const b = objBounds(last || { type: "stroke", points: [] });
      let hitPix = false;
      try {
        const sx = Math.max(0, Math.round(b.x * S.zoom + S.pan.x)), sy = Math.max(0, Math.round(b.y * S.zoom + S.pan.y));
        const w = Math.max(1, Math.min(cv.width - sx, Math.round(b.w * S.zoom))), h = Math.max(1, Math.min(cv.height - sy, Math.round(b.h * S.zoom)));
        const d = ctx.getImageData(sx, sy, w, h).data;
        for (let i = 0; i < d.length; i += 4) if (d[i] > 120 && d[i + 1] < 90 && d[i + 2] < 90) { hitPix = true; break; }
      } catch (e) { }
      return { inBand, n0, n1, color: last && last.color, hitPix, bandLeft: !!_band };
    });
    ok(wr.inBand, "⑭ 构造成功：写字时确实处在分带中（缩放路径）", `inBand=${wr.inBand}`);
    ok(wr.n1 === wr.n0 + 1 && wr.bandLeft === false, "⑮ 分带中写字不丢笔、且最终收尾干净", `${wr.n0}→${wr.n1} 残留=${wr.bandLeft}`);

    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail}`);
  } catch (e) {
    console.log("EXCEPTION " + e.message + "\n" + (e.stack || ""));
    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail + 1}`);
  } finally {
    try { await browser?.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
})();
