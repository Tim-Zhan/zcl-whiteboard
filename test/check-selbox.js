/* 套索/多选：框里只留最大的那个外框（1.4.140）
   ── 起因 ──────────────────────────────────────────────────────────────────
   用户截图：套索框住一整页导入的笔记（几十上百个 path），结果**每个对象各圈
   一圈蓝色虚线**，大框里面全是虚线，等于把内容盖住了。原话：
   "只保留最大的蓝色外框，删除内部所有线条上的蓝色虚线标注和虚线描边"。
   ── 判据（怎么做到"测得出、且不会误伤"）────────────────────────────────
   不能靠数像素（虚线位置随缩放/抗锯齿漂移），也不能靠截图（人眼看不清 1px）。
   这里直接**劫持 `strokeRect`**：draw() 里唯一会画虚线的就是逐对象框，
   把带 lineDash 的调用记下来，数量是可数的、确定性的。
   ① 多选 → 虚线条数 = 0（一个都不许有）
   ② 单选 → 恰好 1 条（DOM 框盖着看不见，但它是"选中的是谁"的兜底提示）
   ③ 多选时 DOM 大框仍在，且几何 = 所有对象的并集（"最大的蓝色外框"没被误删）
   ④ 套索框选的**结果**不变（框住 6 个对象 → S.sel 仍是 6 个）——只改画面，不改交互
   ⑤ 套索拖拽过程中的预览虚框仍在（dragMode=lasso 时恰好 1 条）
   ⑥ 全程无页面异常
   用法：node verify/check-selbox.js */

const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9487;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitCDP() {
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}

let pass = 0, fail = 0;
function chk(name, ok, extra) {
  if (ok) { pass++; console.log("  PASS", name, extra === undefined ? "" : extra); }
  else { fail++; console.log("  FAIL", name, extra === undefined ? "" : extra); }
}

/* 搭场景 + 装探针。只改 S.objs / S.sel 这些公开状态，不碰绘制函数本身。 */
const SETUP = `(function(){
  /* 6 条笔迹，排成 3×2，每条的包围盒互不重叠（便于核对并集几何） */
  S.objs = [];
  for (var k = 0; k < 6; k++) {
    var tx = 90 + (k % 3) * 150, ty = 90 + Math.floor(k / 3) * 130, pts = [];
    for (var i = 0; i < 24; i++) pts.push({ x: tx + i * 3.2, y: ty + Math.sin(i / 3) * 9 });
    S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 2.5, opacity: 1, z: k + 1 });
  }
  S.zoom = 1; S.pan = { x: 0, y: 0 };
  S.sel = []; S.selStart = null; dragMode = null; S.tool = "pen";
  /* 劫持 strokeRect：只记"带虚线"的调用 —— 实线框（标尺、迷你地图）不参与 */
  var P = CanvasRenderingContext2D.prototype;
  if (!P.__dashHooked) {
    var orig = P.strokeRect;
    P.strokeRect = function (x, y, w, h) {
      try {
        var d = this.getLineDash && this.getLineDash();
        if (d && d.length) (window.__dash = window.__dash || []).push([Math.round(x), Math.round(y), Math.round(w), Math.round(h)]);
      } catch (e) { }
      return orig.call(this, x, y, w, h);
    };
    P.__dashHooked = 1;
  }
  window.__dash = [];
  draw();
  return { objs: S.objs.length };
})()`;

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const ud = path.join(os.tmpdir(), "wbv-selbox-" + process.pid);
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--window-position=-3200,-3200", /* 后台跑，不抢焦点 */
    "--user-data-dir=" + ud], { stdio: "ignore", env });

  let errs = [];
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP("http://127.0.0.1:" + PORT);
    const c0 = browser.contexts()[0];
    const win = c0.pages().find(p => /Whiteboard/i.test(p.url())) || c0.pages()[0];
    win.on("pageerror", e => errs.push(String(e && e.message || e)));
    await win.waitForFunction(() => typeof window.newBoard === "function", { timeout: 40000 });
    await sleep(1200);
    await win.evaluate(() => { try { newBoard(); } catch (e) { } });
    await sleep(900);

    const st = await win.evaluate(SETUP);
    chk("⓪ 场景就绪（6 条笔迹，画布已就位）", st.objs === 6, JSON.stringify(st));

    /* ── ① 多选：一条虚线都不许有 ─────────────────────────────────────── */
    const multi = await win.evaluate(() => {
      S.sel = S.objs.slice(0, 4); dragMode = null; S.selStart = null;
      window.__dash = [];
      draw();
      const bx = selBoxRect();
      /* 独立算一遍并集（不复用 selBoxRect，避免"自己验自己"） */
      let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
      S.sel.forEach(o => {
        const b = objBounds(o);
        x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
        x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
      });
      return {
        n: (window.__dash || []).length, list: window.__dash, box: bx, sel: S.sel.length,
        union: { w: (x1 - x0) * S.zoom, h: (y1 - y0) * S.zoom },
        dom: !!document.querySelector("#sel-box") && getComputedStyle(document.querySelector("#sel-box")).display
      };
    });
    chk("① 多选 4 个对象 → 画布上没有逐对象虚线框", multi.n === 0, "dash=" + JSON.stringify(multi.list));
    chk("③ 大框仍在（DOM 框可见）", multi.dom === "block", "display=" + multi.dom);
    chk("③b 大框几何 = 所有被选对象的并集（没被误删/缩小）",
      !!multi.box && Math.abs(multi.box.w - multi.union.w) < 1.5 && Math.abs(multi.box.h - multi.union.h) < 1.5,
      "box=" + JSON.stringify(multi.box) + " union=" + JSON.stringify(multi.union));

    /* ── ② 单选：恰好 1 条（DOM 框盖住的兜底提示） ──────────────────────── */
    const one = await win.evaluate(() => {
      S.sel = [S.objs[2]]; dragMode = null; S.selStart = null;
      window.__dash = [];
      draw();
      return { n: (window.__dash || []).length, list: window.__dash };
    });
    chk("② 单选 1 个对象 → 恰好 1 条虚线框（兜底提示保留）", one.n === 1, "dash=" + JSON.stringify(one.list));

    /* ── ④ 套索框选结果不变（只改画面，不改交互） ──────────────────────── */
    const las = await win.evaluate(() => {
      S.sel = []; dragMode = "lasso"; S.tool = "lasso";
      S.selStart = { p0: { x: 40, y: 40 }, cur: { x: 620, y: 460 }, path: [{ x: 40, y: 40 }, { x: 620, y: 460 }] };
      const before = S.sel.length;
      finishLasso();
      return { before, after: S.sel.length };
    });
    chk("④ 套索框住 6 条笔迹 → 仍然全部选中（交互没变）", las.after === 6, "sel " + las.before + " → " + las.after);

    /* ── ⑤ 拖拽中的预览虚框必须在（"最大的蓝色外框"来自这里） ──────────── */
    const drag = await win.evaluate(() => {
      S.sel = []; dragMode = "lasso"; S.tool = "lasso";
      S.selStart = { p0: { x: 60, y: 60 }, cur: { x: 480, y: 320 }, path: [{ x: 60, y: 60 }, { x: 480, y: 320 }] };
      window.__dash = [];
      draw();
      const d = window.__dash || [];
      return { n: d.length, r: d[0] };
    });
    chk("⑤ 套索拖拽中：只有 1 个预览框（不多画内框）", drag.n === 1, "dash=" + drag.n);
    chk("⑤b 预览框就是拖拽矩形本身（不是对象包围盒）",
      !!drag.r && Math.abs(drag.r[2] - 420) < 3 && Math.abs(drag.r[3] - 260) < 3, "rect=" + JSON.stringify(drag.r));

    /* ── ⑥ 抬笔后（套索已结束）依然零内框 ──────────────────────────────── */
    const after = await win.evaluate(() => {
      dragMode = null; S.selStart = null;
      S.sel = S.objs.slice(0);          /* 6 个全选，最容易暴露"每对象一圈" */
      window.__dash = [];
      draw();
      return { n: (window.__dash || []).length, sel: S.sel.length };
    });
    chk("⑥ 全选 6 个对象 → 画布 0 条虚线框（只剩 DOM 大框）", after.n === 0, "dash=" + after.n + " sel=" + after.sel);

    chk("⑦ 全程无页面异常", errs.length === 0, errs.slice(0, 3).join(" | "));
  } catch (e) {
    fail++;
    console.log("  FAIL 运行异常", String(e && e.message || e));
  } finally {
    try { proc.kill(); } catch (e) { }
  }
  console.log("\n套索/多选外框：PASS " + pass + " / FAIL " + fail);
  console.log("__WB_RESULT__ pass=" + pass + " fail=" + fail);
  process.exit(fail ? 1 : 0);
})();
