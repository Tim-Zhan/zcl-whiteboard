/* check-lassomove.js —— 套索/框选【移动内容】不再糊、不再卡、松手不留残影（1.4.116 新增）
   用户报：「使用套索移动内容时画板变得很糊」「（补充）套索移动内容时很卡」。
   两条根因（都在本套件里钉住）：
     ① 拖动期每帧按 `rectMinus(r,_dragPaint)` 重画"新露出来的细条"：520×400 的选区、
        每帧 16px 位移 ⇒ 每帧重画一大条，条里几十上百条笔画全部重新栅格化（实测 20~45ms/帧）。
        而且这些细条本来就是多余的 —— 被拖对象从首帧就被 excl 排除，缓存里没有它们的旧像素。
     ② 松手判定 `_rel=(_drag===""&&!(S.sel&&S.sel.length))` 在"套索移动"时【永远为假】
        （选区一直在）⇒ 对象没烤进缓存、`_dragDirty/_dragObjs` 也没清 ⇒ 原处留残影、
        之后每帧还在"整屏贴图 + 顶层重画整个选区"（这就是"糊"和持续的卡）。
   断言：
     ① 拖动期走 `drag` 分支，且**没有任何 band / 粗预览**（底图必须是精确位图）
     ② 拖动期用离屏快照（`_dragImg` 在用）—— 每帧成本与选中对象数脱钩
     ③ 拖动期帧间隔 p95 ≤ 25ms（旧版同一场景实测 p95 55ms）
     ④ 拖动中画面锐度 ≥ 同内容矢量重绘的 98%（1:1 贴图不许重采样）
     ⑤ 松手后与"同视图强制整帧重建"逐像素一致（残影/缺块 = 直接失败）
     ⑥ 回滚开关 `__DRAGSNAP=0` 下拖动仍然正确（⑤ 同样成立），保证逃生口可用
   用法：node verify/check-lassomove.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9849);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const GRAD_FN = () => {
  window.__gradStats = function (rx, ry, rw, rh) {
    const cv = document.getElementById("wb-canvas");
    const g = cv.getContext("2d");
    const img = g.getImageData(rx, ry, rw, rh).data;
    const L = new Float32Array(rw * rh);
    for (let i = 0; i < rw * rh; i++) L[i] = 0.299 * img[i * 4] + 0.587 * img[i * 4 + 1] + 0.114 * img[i * 4 + 2];
    const gs = [];
    for (let y = 2; y < rh - 2; y += 2) for (let x = 2; x < rw - 2; x += 2) {
      const i = y * rw + x;
      const m = Math.abs(L[i + 2] - L[i - 2]) + Math.abs(L[i + 2 * rw] - L[i - 2 * rw]);
      if (m > 0) gs.push(m);
    }
    gs.sort((a, b) => a - b);
    const n = gs.length;
    if (!n) return { n: 0, top1: 0 };
    let top = 0, tc = 0;
    for (let k = Math.max(0, n - Math.ceil(n * 0.01)); k < n; k++) { top += gs[k]; tc++; }
    return { n, top1: +(top / tc).toFixed(2) };
  };
};

(async () => {
  let pass = 0, fail = 0;
  const ok = (c, m, x) => { if (c) { pass++; console.log("  PASS " + m + (x !== undefined ? "   [" + x + "]" : "")); } else { fail++; console.log("  FAIL " + m + (x !== undefined ? "   [" + x + "]" : "")); } };
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-lasso-" + process.pid)], { stdio: "ignore", env });
  const errs = [];
  try {
    let ready = false;
    for (let i = 0; i < 140 && !ready; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); ready = r.ok; } catch (e) { } if (!ready) await sleep(400); }
    if (!ready) throw new Error("CDP 未就绪");
    const br = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = br.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || br.contexts()[0].pages()[0];
    win.on("pageerror", e => errs.push(String((e && e.message) || e)));
    await win.waitForLoadState("domcontentloaded"); await sleep(3000);

    const V = await win.evaluate(async (GRAD_SRC) => {
      eval("(" + GRAD_SRC + ")()");
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const id = "lm-" + Date.now();
      S.boards.push({ id, name: "lm", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(id); await wait(400); goCanvas(); await wait(200);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.objs = []; S.sel = []; S.grid = "none"; S.bg = "#ffffff"; S.zoom = 1; S.pan = { x: 0, y: 0 };
      /* 26×14 = 364 条压感笔画 + 两段文字（文字让 GL 层让位，走 2D 主画布） */
      const mk = (x, y) => {
        const pts = [];
        for (let i = 0; i < 30; i++) pts.push({ x: x + i * 2, y: y + Math.sin(i / 5) * 6, p: 0.6 });
        return { type: "stroke", points: pts, width: 4, color: "#1f1f1f", opacity: 1, pressureMode: true, taperOn: true, z: 1 };
      };
      /* 短笔画密集铺开：保证"完整框住"的语义下能选中几十上百个（真实板上就是几百个） */
      for (let r = 0; r < 16; r++) for (let c = 0; c < 24; c++) S.objs.push(mk(40 + c * 56, 50 + r * 48));
      S.objs.push({ type: "text", x: 120, y: 300, text: "套索移动 拖动测试 ABC", fontSize: 34, color: "#1f1f1f", z: 2 });
      bumpScene(); invalidateScene(); _forceFull = true; draw();
      await wait(300);
      setTool("lasso");
      /* 选中中央一块（完整框住语义，与 finishLasso 一致） */
      const x0 = 100, y0 = 120, x1 = 900, y1 = 620;
      S.sel = S.objs.filter(o => { const b = objBounds(o); return b.x >= x0 && b.y >= y0 && b.x + b.w <= x1 && b.y + b.h <= y1; });
      draw(); updateSelBox();
      window.__ft = []; window.__rec = false;
      let last = performance.now();
      (function loop() {
        const t = performance.now();
        if (window.__rec) window.__ft.push(+(t - last).toFixed(2));
        last = t; requestAnimationFrame(loop);
      })();
      window.__GR = { rx: 0, ry: 0, rw: document.getElementById("wb-canvas").width, rh: document.getElementById("wb-canvas").height };
      const r = selBoxRect();
      const cr = document.getElementById("wb-canvas").getBoundingClientRect();
      return { n: S.sel.length, c: { x: r.x + r.w / 2, y: r.y + r.h / 2 }, left: cr.left, top: cr.top, cw: cr.width, ch: cr.height };
    }, GRAD_FN.toString());
    ok(V.n >= 40, "① 选中足够多的对象（压力足够大）", "选中 " + V.n + " 个");

    /* ---------- 一次完整的"抓住 → 拖 12 步 → 停 200ms → 松手" ---------- */
    const runDrag = async (label, snapOff) => {
      await win.evaluate((o) => { if (o) window.__DRAGSNAP = 0; else delete window.__DRAGSNAP; window.__ft.length = 0; }, snapOff);
      await win.mouse.move(V.left + V.c.x, V.top + V.c.y);
      await sleep(80);
      await win.mouse.down();
      await win.evaluate(() => { window.__rec = true; });
      await sleep(60);
      for (let i = 1; i <= 12; i++) { await win.mouse.move(V.left + V.c.x + i * 16, V.top + V.c.y + i * 10); await sleep(20); }
      await sleep(200);                       /* 停住，让锐度取样落在稳定的一帧上 */
      const mid = await win.evaluate(() => ({
        act: window.__wbAct, band: !!_band, zp: !!_zoomPending, dm: String(dragMode),
        snap: !!(typeof _dragImg !== "undefined" && _dragImg),
        ft: (() => { const a = (window.__ft || []).slice().sort((x, y) => x - y); return a.length ? { n: a.length, p95: a[Math.floor(a.length * 0.95)], max: a[a.length - 1], over33: a.filter(x => x > 33).length } : null; })(),
        grad: window.__gradStats(window.__GR.rx, window.__GR.ry, window.__GR.rw, window.__GR.rh),
      }));
      await win.mouse.up();
      await win.evaluate(() => { window.__rec = false; });
      await sleep(500);
      const post = await win.evaluate(() => ({
        act: window.__wbAct, grad: window.__gradStats(window.__GR.rx, window.__GR.ry, window.__GR.rw, window.__GR.rh),
        leftover: !!_dragDirty || (_dragObjs && _dragObjs.length) || !!_dragImg,
      }));
      /* 与同视图强制整帧逐像素比对 */
      const diff = await win.evaluate(async () => {
        const cv = document.getElementById("wb-canvas");
        const g = cv.getContext("2d");
        const snap = () => g.getImageData(0, 0, cv.width, cv.height).data;
        const a = snap();
        bumpScene(); invalidateScene(); _forceFull = true; _cacheReady = false; draw();
        await new Promise(r => setTimeout(r, 420));
        const b = snap();
        let n = 0;
        for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 12) n++;
        return { n, total: a.length / 4 };
      });
      return { label, mid, post, diff };
    };

    const A = await runDrag("快照", false);
    ok(A.mid.act === "drag" && !A.mid.band && !A.mid.zp, "② 拖动期走 drag 分支、无分带/无缩放待定（底图精确）", A.mid.act + "/band=" + A.mid.band + "/zp=" + A.mid.zp);
    ok(A.mid.snap === true, "③ 拖动期在用离屏快照（每帧只 blit 一次，不再矢量重画整个选区）", "snap=" + A.mid.snap);
    ok(A.mid.ft && A.mid.ft.p95 <= 25 && A.mid.ft.over33 <= 2, "④ 拖动期帧间隔 p95 ≤ 25ms（旧版同场景 p95 55ms）",
      A.mid.ft ? `p95 ${A.mid.ft.p95}ms / max ${A.mid.ft.max}ms / >33ms ${A.mid.ft.over33}/${A.mid.ft.n}` : "无采样");
    const ratio = A.mid.grad.top1 / (A.post.grad.top1 || 1);
    ok(ratio >= 0.98, "⑤ 拖动中的画面锐度 ≥ 矢量重绘的 98%（1:1 贴图，不重采样 ⇒ 不糊）",
      `拖动 ${A.mid.grad.top1} / 松手后 ${A.post.grad.top1} = ${ratio.toFixed(3)}`);
    ok(A.diff.n === 0, "⑥ 松手后与强制整帧逐像素一致（原处无残影、无缺块）", A.diff.n + " / " + A.diff.total);
    ok(A.post.leftover === false, "⑦ 松手后拖动状态全部清干净（否则之后每帧都在重画选区）", "leftover=" + A.post.leftover);

    const B = await runDrag("回滚", true);
    ok(B.diff.n === 0, "⑧ 回滚开关 __DRAGSNAP=0 下同样正确（逃生口可用）", B.diff.n + " / " + B.diff.total);

    ok(errs.length === 0, "⑨ 无页面异常", errs.slice(0, 2).join(" | ") || "0");
    console.log("\n套索移动：PASS " + pass + " / FAIL " + fail);
    console.log(`__WB_RESULT__ pass=${pass} fail=${fail}`);
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.log("异常：" + ((e && e.stack) || e));
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + (fail + 1));
    process.exitCode = 1;
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})();
