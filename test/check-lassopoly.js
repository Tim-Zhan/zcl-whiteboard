/* check-lassopoly.js —— 套索：手绘圈选 + 判定口径（1.4.142 新增）
   ── 用户原话 ───────────────────────────────────────────────────────────────
   「有些时候我明明一个线条看着完全包进去了，但是套索却判定没有套中。
     我更推荐你把这个矩形的套索变为一个像是笔刷一样可以让我自定义范围的套索。」
   ── 两条根因 ───────────────────────────────────────────────────────────────
   ① 判定口径错了：旧 finishLasso 拿 `objBounds(o)` 与矩形比。stroke 的包围盒来自
      computeStrokeBounds，它按**整个笔宽**向外 pad（`bx=minX-w`、`bw=+2w`，
      两头各让出一个完整笔宽，不是半个）。width=40 的荧光笔，box 比墨迹宽出去 20px/边，
      肉眼完全包住的一笔照样戳出框外 → 不选。这是"随机漏选"的直接原因。
   ② 只有矩形：用户想画什么形状就圈什么形状。
   ── 判据怎么做到确定性 ─────────────────────────────────────────────────────
   · 判定结果：直接调 finishLasso()，数 S.sel —— 不用数像素，不受抗锯齿影响。
   · 核心那条用**同一批对象算两遍**：oldN = 旧的 `full(objBounds)` 口径，
     newN = 新的口径。断言 `oldN===0 && newN===1` —— 证明这条用例改前必红，不是空转。
   · 预览形状：劫持 `fill` / `strokeRect`（带 lineDash 的才算）——
     手绘圈选必须"有淡蓝填充、零个虚线矩形"，矩形手势必须"零个填充、一个虚线矩形"。
   · 手势自适应：手绘用真实 PointerEvent 画圈（顺带验 path 采集），其余用例直接构造
     S.selStart（含 path），因为要精确控制几何。
   用法：node verify/check-lassopoly.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9867);
const sleep = ms => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
const ok = (c, m, x) => {
  if (c) { pass++; console.log("  PASS " + m + (x !== undefined ? "   [" + x + "]" : "")); }
  else { fail++; console.log("  FAIL " + m + (x !== undefined ? "   [" + x + "]" : "")); }
};

/* 装探针：只观察，不改任何绘制逻辑 */
const HOOK = `(function(){
  var P = CanvasRenderingContext2D.prototype;
  if (!P.__lzHook) {
    P.__lz = { fill: [], rect: [] };
    var of = P.fill, os = P.strokeRect;
    P.fill = function () { try { P.__lz.fill.push(String(this.fillStyle)); } catch (e) { } return of.apply(this, arguments); };
    P.strokeRect = function (x, y, w, h) {
      try { var d = this.getLineDash && this.getLineDash(); if (d && d.length) P.__lz.rect.push([Math.round(x), Math.round(y), Math.round(w), Math.round(h)]); } catch (e) { }
      return os.apply(this, arguments);
    };
    P.__lzHook = 1;
  }
})()`;

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--window-position=-3200,-3200",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-lassopoly-" + process.pid)], { stdio: "ignore", env });
  const errs = [];
  try {
    let ready = false;
    for (let i = 0; i < 140 && !ready; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); ready = r.ok; } catch (e) { } if (!ready) await sleep(400); }
    if (!ready) throw new Error("CDP 未就绪");
    const br = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = br.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || br.contexts()[0].pages()[0];
    win.on("pageerror", e => errs.push(String((e && e.message) || e)));
    await win.waitForLoadState("domcontentloaded");
    await win.waitForFunction(() => typeof window.newBoard === "function", { timeout: 40000 });
    await sleep(1500);
    await win.evaluate(() => { try { newBoard(); } catch (e) { } });
    await sleep(900);
    await win.evaluate(HOOK);

    /* ── 场景：三条细笔（y=100/160/220）+ 一条 width=40 的荧光笔（y=300） ───── */
    const prep = await win.evaluate(() => {
      const mk = (y, w, x0, x1) => {
        const pts = [];
        for (let x = x0; x <= x1; x += 3) pts.push({ x: x, y: y, p: 0.6 });
        return { type: "stroke", points: pts, color: "#1f1f1f", width: w, opacity: 1, z: Date.now() + y };
      };
      S.objs = [mk(100, 3, 100, 160), mk(160, 3, 100, 160), mk(220, 3, 100, 160), mk(300, 40, 100, 160)];
      S.zoom = 1; S.pan = { x: 0, y: 0 }; S.sel = []; S.selStart = null; dragMode = null;
      S.tool = "lasso"; S.bg = "#ffffff"; S.grid = "none";
      bumpScene(); _forceFull = true; draw();
      return { n: S.objs.length, zoom: S.zoom };
    });
    ok(prep.n === 4 && prep.zoom === 1, "⓪ 场景就绪（3 细笔 + 1 粗笔，zoom=1）", JSON.stringify(prep));

    /* ── ① 核心：粗笔中心线完全在框内，但 computeStrokeBounds 外扩后出框 ───────── */
    const core = await win.evaluate(() => {
      const R = { x0: 70, y0: 270, x1: 190, y1: 330 };
      const full = b => b.x >= R.x0 && b.y >= R.y0 && b.x + b.w <= R.x1 && b.y + b.h <= R.y1;
      const thick = S.objs[3];
      const bb = objBounds(thick);                       /* 旧判据读的就是它 */
      const oldN = S.objs.filter(o => full(objBounds(o))).length;
      S.sel = []; S.tool = "lasso"; dragMode = "lasso";
      S.selStart = {
        p0: { x: R.x0, y: R.y0 }, cur: { x: R.x1, y: R.y1 },
        path: [{ x: R.x0, y: R.y0 }, { x: R.x1, y: R.y1 }]
      };
      finishLasso();
      return { oldN: oldN, newN: S.sel.length, bb: { x: +bb.x.toFixed(1), y: +bb.y.toFixed(1), w: +bb.w.toFixed(1), h: +bb.h.toFixed(1) }, ink: { x: 80, y: 280, w: 100, h: 40 } };
    });
    ok(core.oldN === 0, "① 旧口径：粗笔（width=40）框内也不选 —— 这就是用户报的漏选", "oldSel=" + core.oldN);
    ok(core.newN === 1, "①b 新口径：同一条框，粗笔被选中（判定按墨迹不按外扩包围盒）",
      `newSel=${core.newN} box=${JSON.stringify(core.bb)} 墨迹=${JSON.stringify(core.ink)}`);

    /* ── ② 对照：细笔（width=3）新老都中 —— 证明①不是把框偷偷放大了 ──────────── */
    const thin = await win.evaluate(() => {
      const R = { x0: 90, y0: 90, x1: 170, y1: 110 };
      const full = b => b.x >= R.x0 && b.y >= R.y0 && b.x + b.w <= R.x1 && b.y + b.h <= R.y1;
      const oldN = S.objs.filter(o => full(objBounds(o))).length;
      S.sel = []; dragMode = "lasso";
      S.selStart = { p0: { x: R.x0, y: R.y0 }, cur: { x: R.x1, y: R.y1 }, path: [{ x: R.x0, y: R.y0 }, { x: R.x1, y: R.y1 }] };
      finishLasso();
      return { oldN: oldN, newN: S.sel.length };
    });
    ok(thin.oldN === 1 && thin.newN === 1, "② 对照：细笔新老口径都选中（没有放宽到相交即选）", `old=${thin.oldN} new=${thin.newN}`);

    /* ── ③ 手绘闭合环：只圈住 3 条细笔，环外的粗笔不许进来 ────────────────────── */
    const loop = await win.evaluate(() => {
      const pts = [];
      for (let k = 0; k <= 48; k++) {
        const a = k / 48 * Math.PI * 2;
        pts.push({ x: 130 + Math.cos(a) * 90, y: 160 + Math.sin(a) * 90 });
      }
      S.sel = []; dragMode = "lasso";
      S.selStart = { p0: pts[0], cur: pts[pts.length - 1], path: pts };
      const isLoop = lassoIsLoop(pts);
      finishLasso();
      return { isLoop: isLoop, n: S.sel.length, widths: S.sel.map(o => o.width) };
    });
    ok(loop.isLoop === true, "③ 闭合环被识别为自由套索", "isLoop=" + loop.isLoop);
    ok(loop.n === 3 && loop.widths.every(w => w === 3), "③b 环内 3 条细笔全中，环外粗笔不选",
      "sel=" + loop.n + " widths=" + JSON.stringify(loop.widths));

    /* ── ④ 未闭合的圈（首尾差约 57px，手画圈的常态）结论必须一致 ──────────────── */
    const open = await win.evaluate(() => {
      const pts = [];
      for (let k = 0; k <= 43; k++) {
        const a = k / 48 * Math.PI * 2;
        pts.push({ x: 130 + Math.cos(a) * 90, y: 160 + Math.sin(a) * 90 });
      }
      const gap = Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y);
      S.sel = []; dragMode = "lasso";
      S.selStart = { p0: pts[0], cur: pts[pts.length - 1], path: pts };
      const isLoop = lassoIsLoop(pts);
      finishLasso();
      return { isLoop: isLoop, n: S.sel.length, gap: +gap.toFixed(1) };
    });
    ok(open.isLoop === true && open.n === 3, "④ 没画闭合（缺口 57px）也按圈选处理，结果一致",
      `gap=${open.gap} isLoop=${open.isLoop} sel=${open.n}`);

    /* ── ⑤ 凹形（U 型）套索：跨凹口的笔不选，即使它的包围盒与区域相交 ────────── */
    const concave = await win.evaluate(() => {
      const mk = (y, x0, x1) => {
        const pts = [];
        for (let x = x0; x <= x1; x += 3) pts.push({ x: x, y: y, p: 0.6 });
        return { type: "stroke", points: pts, color: "#1f1f1f", width: 3, opacity: 1, z: Date.now() + y };
      };
      S.objs = [mk(170, 62, 118), mk(170, 100, 160)];
      bumpScene(); _forceFull = true; draw();
      const poly = [
        { x: 60, y: 40 }, { x: 240, y: 40 }, { x: 240, y: 100 }, { x: 120, y: 100 },
        { x: 120, y: 240 }, { x: 240, y: 240 }, { x: 240, y: 300 }, { x: 60, y: 300 }
      ];
      const bboxHit = S.objs.filter(o => { const b = objBounds(o); return b.x < 240 && b.x + b.w > 60 && b.y > 40 && b.y < 300; }).length;
      S.sel = []; dragMode = "lasso";
      S.selStart = { p0: poly[0], cur: poly[poly.length - 1], path: poly };
      const isLoop = lassoIsLoop(poly);
      finishLasso();
      return { isLoop: isLoop, n: S.sel.length, pts: S.sel.length ? S.sel[0].points[0].x : null, bboxHit: bboxHit };
    });
    ok(concave.isLoop === true, "⑤ U 型轨迹被识别为自由套索", "isLoop=" + concave.isLoop);
    ok(concave.bboxHit === 2 && concave.n === 1 && concave.pts < 120,
      "⑤b 凹口里那条（有半截在区域外）不选，整段在区域内的那条选中",
      `bbox相交=${concave.bboxHit} 选中=${concave.n} 起点x=${concave.pts}`);

    /* ── ⑥ 老手势：一条直线拖出去仍然是矩形框选（行为不许变） ────────────────── */
    const rect = await win.evaluate(() => {
      S.objs = [];
      const mk = (y) => {
        const pts = [];
        for (let x = 100; x <= 160; x += 3) pts.push({ x: x, y: y, p: 0.6 });
        return { type: "stroke", points: pts, color: "#1f1f1f", width: 3, opacity: 1, z: Date.now() + y };
      };
      S.objs = [mk(100), mk(160), mk(300)];
      bumpScene(); _forceFull = true; draw();
      const path = [];
      /* 对角拖到 (190,190)：框住 y=100/160 两条，y=300 那条在外面 */
      for (let k = 0; k <= 20; k++) path.push({ x: 70 + k * 6, y: 70 + k * 6 });
      S.sel = []; dragMode = "lasso";
      S.selStart = { p0: path[0], cur: path[path.length - 1], path: path };
      const isLoop = lassoIsLoop(path);
      finishLasso();
      return { isLoop: isLoop, n: S.sel.length };
    });
    ok(rect.isLoop === false && rect.n === 2, "⑥ 直线拖拽 = 矩形框选（老手势不变）", `isLoop=${rect.isLoop} sel=${rect.n}`);

    /* ── ⑦ 真实指针画圈：path 采集 + 预览形状 + 抬笔选中 ─────────────────────── */
    const real = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const mk = (y) => {
        const pts = [];
        for (let x = 100; x <= 160; x += 3) pts.push({ x: x, y: y, p: 0.6 });
        return { type: "stroke", points: pts, color: "#1f1f1f", width: 3, opacity: 1, z: Date.now() + y };
      };
      S.objs = [mk(140), mk(200), mk(420)];
      S.zoom = 1; S.pan = { x: 0, y: 0 }; S.sel = []; S.selStart = null; dragMode = null;
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.tool = "lasso";
      bumpScene(); _forceFull = true; draw();
      await wait(250);

      const cv = document.getElementById("wb-canvas");
      const r = cv.getBoundingClientRect();
      const ev = (type, wx, wy, buttons) => new PointerEvent(type, {
        clientX: r.left + wx, clientY: r.top + wy, bubbles: true,
        pointerId: 1, pointerType: "pen", isPrimary: true, button: 0, buttons: buttons
      });
      const holder = document.querySelector("#canvas-holder");
      const path = [];
      for (let k = 0; k <= 40; k++) {
        const a = k / 40 * Math.PI * 2;
        path.push({ x: 130 + Math.cos(a) * 95, y: 170 + Math.sin(a) * 95 });
      }
      holder.dispatchEvent(ev("pointerdown", path[0].x, path[0].y, 1));
      for (let k = 1; k < path.length; k++) {
        holder.dispatchEvent(ev("pointermove", path[k].x, path[k].y, 1));
        await wait(12);
      }
      /* 拖拽中的预览：清计数再重画一次，确保读到的是这一帧 */
      CanvasRenderingContext2D.prototype.__lz.fill.length = 0;
      CanvasRenderingContext2D.prototype.__lz.rect.length = 0;
      draw();
      const mid = {
        dragMode: dragMode, pts: (S.selStart && S.selStart.path) ? S.selStart.path.length : 0,
        isLoop: S.selStart ? lassoIsLoop(S.selStart.path) : false,
        dashedRects: CanvasRenderingContext2D.prototype.__lz.rect.length,
        fills: CanvasRenderingContext2D.prototype.__lz.fill.slice()
      };
      holder.dispatchEvent(ev("pointerup", path[0].x, path[0].y, 0));
      await wait(400);
      return { mid: mid, n: S.sel.length, ys: S.sel.map(o => Math.round(o.points[0].y)) };
    });
    ok(real.mid.dragMode === "lasso" && real.mid.pts > 10, "⑦ 真实指针画圈：轨迹被逐点采集",
      `dragMode=${real.mid.dragMode} path=${real.mid.pts} 点`);
    ok(real.mid.isLoop === true, "⑦b 实时识别为自由套索（预览同源同一判据）", "isLoop=" + real.mid.isLoop);
    ok(real.mid.dashedRects === 0, "⑦c 手绘圈选时不再画虚线矩形", "dashedRects=" + real.mid.dashedRects);
    ok(real.mid.fills.some(s => /rgba\(\s*0,\s*120,\s*215/.test(s)), "⑦d 预览是带淡蓝填充的闭合轨迹",
      JSON.stringify(real.mid.fills.filter(s => /120,\s*215/.test(s)).slice(0, 2)));
    ok(real.n === 2 && real.ys.every(y => y < 300), "⑦e 抬笔选中环内 2 条（y=140/200），环外 y=420 不选",
      `sel=${real.n} ys=${JSON.stringify(real.ys)}`);

    /* ── ⑧ 矩形手势的预览仍然是那条虚线矩形 ─────────────────────────────────── */
    const rectPrev = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      S.sel = []; S.selStart = null; dragMode = null; S.tool = "lasso";
      const cv = document.getElementById("wb-canvas");
      const r = cv.getBoundingClientRect();
      const ev = (type, wx, wy, buttons) => new PointerEvent(type, {
        clientX: r.left + wx, clientY: r.top + wy, bubbles: true,
        pointerId: 2, pointerType: "pen", isPrimary: true, button: 0, buttons: buttons
      });
      const holder = document.querySelector("#canvas-holder");
      holder.dispatchEvent(ev("pointerdown", 500, 500, 1));
      for (let k = 1; k <= 10; k++) { holder.dispatchEvent(ev("pointermove", 500 + k * 20, 500 + k * 20, 1)); await wait(12); }
      CanvasRenderingContext2D.prototype.__lz.fill.length = 0;
      CanvasRenderingContext2D.prototype.__lz.rect.length = 0;
      draw();
      const out = {
        dashed: CanvasRenderingContext2D.prototype.__lz.rect.slice(),
        fills: CanvasRenderingContext2D.prototype.__lz.fill.filter(s => /120,\s*215/.test(s)).length,
        isLoop: S.selStart ? lassoIsLoop(S.selStart.path) : null
      };
      holder.dispatchEvent(ev("pointerup", 700, 700, 0));
      await wait(200);
      return out;
    });
    ok(rectPrev.isLoop === false && rectPrev.dashed.length === 1,
      "⑧ 矩形手势：预览仍是 1 个虚线矩形", "dashed=" + JSON.stringify(rectPrev.dashed));
    ok(rectPrev.dashed.length && Math.abs(rectPrev.dashed[0][2] - 200) < 3 && Math.abs(rectPrev.dashed[0][3] - 200) < 3,
      "⑧b 预览矩形 = 拖拽矩形本身（200×200）", JSON.stringify(rectPrev.dashed[0]));
    ok(rectPrev.fills === 0, "⑧c 矩形手势不填淡蓝（视觉与 1.4.140 一致）", "fills=" + rectPrev.fills);

    ok(errs.length === 0, "⑨ 全程无页面异常", errs.slice(0, 2).join(" | "));
  } catch (e) {
    fail++;
    console.log("  FAIL 运行异常", String((e && e.stack) || e).split("\n").slice(0, 3).join(" | "));
  } finally {
    try { proc.kill(); } catch (e) { }
  }
  console.log(`\n套索：手绘圈选 + 判定口径：PASS ${pass} / FAIL ${fail}`);
  console.log(`__WB_RESULT__ pass=${pass} fail=${fail}`);
  process.exitCode = fail ? 1 : 0;
})();
