/* 采样率回归（2026-11-01）：证明"1px 插值 + 硬件高频采样点(getCoalescedEvents)"真的生效
   测法都用【真实鼠标事件】，且刻意让相邻事件之间只发生一次大步移动（一个 pointermove 事件），
   于是"事件点"离目标很远，只有靠事件之间的插值补点才可能擦到/画到。

   A) 橡皮竖扫：一条水平线 y=300，橡皮从 (200,200) 一次移到 (200,400)。
      若不插值，两个事件点都离直线 100px，什么都擦不到 → 线必须被切出缺口才说明插值生效。
   B) 橡皮横扫：一条水平线 y=300，橡皮从 (200,300) 一次移到 (800,300)。
      若不插值，只擦到两个端点 → 整段必须被一次扫完。
   C) 笔：一次 200px 大跳书写 → 渲染出的墨迹必须连续（无空洞）。

   断言里用 S.eraserWidth（实际生效半径，含官方速度感应放大）换算期望缺口宽。 */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9493;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-sampling-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3000);

    /* 准备一块干净画布 + 一条水平墨迹，返回画布左上角在屏幕上的位置 */
    const setup = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      S.boards.push({ id: "samp-" + Date.now(), name: "采样回归", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(S.boards[S.boards.length - 1].id);
      await wait(500); goCanvas(); await wait(400);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.bg = "#ffffff"; S.grid = "none";
      const line = [];
      for (let x = 100; x <= 900; x += 1) line.push({ x, y: 300, p: 0.6 });
      S.objs = [{ type: "stroke", points: line, color: "#000000", width: 4, opacity: 1, pressureMode: true, z: 1 }];
      bumpScene(); drawNow();
      const r = cv.getBoundingClientRect();
      return { left: r.left, top: r.top };
    });

    /* ---------- A) 橡皮竖扫：一次 200px 大跳 ---------- */
    await win.evaluate(() => { setTool("eraser"); S.eraserR = 8; S.eraserSp = 0; });
    await sleep(150);
    await win.mouse.move(setup.left + 200, setup.top + 200);
    await win.mouse.down();
    await sleep(120);                       /* 让速度感应别把半径放大太多 */
    await win.mouse.move(setup.left + 200, setup.top + 400);   /* 单次大跳 */
    await sleep(120);
    const A = await win.evaluate(() => {
      const xs = [];
      S.objs.filter(o => o.type === "stroke").forEach(s => s.points.forEach(p => xs.push(p.x)));
      if (!xs.length) return { gap: -1, center: -1, r: S.eraserWidth || 0, n: 0 };
      const lo = Math.max(...xs.filter(x => x < 200)), hi = Math.min(...xs.filter(x => x > 200));
      return { gap: hi - lo, center: (lo + hi) / 2, r: S.eraserWidth || 0, n: xs.length };
    });
    await win.mouse.up();
    await sleep(200);
    /* 1.4.12：缺口"多宽"必须按【像素】量 —— 切分现在只负责断成两段（切点还会伸进胶囊里），
       中心线点距已经不等于视觉缺口（会量成 0）。 */
    const Ap = await win.evaluate(() => {
      const D = window.devicePixelRatio || 1;
      const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
      const py = Math.round((300 * S.zoom + S.pan.y) * D);
      let lo = null, hi = null;
      for (let wx = 150; wx <= 250; wx += 0.25) {
        const px = Math.round((wx * S.zoom + S.pan.x) * D);
        const i = (py * cv.width + px) * 4;
        const ink = d[i + 3] > 40 && (d[i] + d[i + 1] + d[i + 2]) / 3 < 190;
        if (!ink) { if (lo === null) lo = wx; hi = wx; }
      }
      return { gap: (lo !== null) ? (hi - lo) : -1, r: S.eraserWidth || 0 };
    });
    console.log("  A 竖扫：视觉缺口 " + Ap.gap.toFixed(1) + "px，实际半径 " + Ap.r.toFixed(1));
    ok(Ap.gap >= 12 && Ap.gap <= 2 * Ap.r + 6, "缺口宽 = 2×实际半径", "gap=" + Ap.gap.toFixed(1) + " 2r=" + (2 * Ap.r).toFixed(1));
    ok(Ap.gap > 0, "单次大跳能擦到线（插值生效，事件点离线 100px 也能擦到）", "gap=" + Ap.gap.toFixed(1));
    ok(Math.abs(A.center - 200) <= Math.max(4, A.r), "缺口中心落在竖扫轴 x=200", "center=" + A.center.toFixed(1) + " r=" + A.r.toFixed(1));
    ok(Ap.gap >= 12 && Ap.gap <= 2 * Ap.r + 6, "缺口宽 = 2×实际半径", "gap=" + Ap.gap.toFixed(1) + " 2r=" + (2 * Ap.r).toFixed(1));

    /* ---------- B) 橡皮横扫：一次 600px 大跳 ---------- */
    await win.evaluate(() => {
      const line = [];
      for (let x = 100; x <= 900; x += 1) line.push({ x, y: 300, p: 0.6 });
      S.objs = [{ type: "stroke", points: line, color: "#000000", width: 4, opacity: 1, pressureMode: true, z: 1 }];
      bumpScene(); drawNow();
      setTool("eraser"); S.eraserR = 8; S.eraserSp = 0;
    });
    await sleep(150);
    await win.mouse.move(setup.left + 200, setup.top + 300);
    await win.mouse.down();
    await sleep(120);
    await win.mouse.move(setup.left + 800, setup.top + 300);   /* 单次大跳 */
    await sleep(120);
    /* 1.4.14 起：拖动中【只挖洞、不切分】（切分推迟到松手，为了不掉帧），
       所以"整段被一次扫完"要分两层验：
         · 拖动中 —— 像素上必须连续无墨（视觉即时）；
         · 松手后 —— 数据上中段点必须真的没了（矢量切分补上）。 */
    const Bvis = await win.evaluate(() => {
      const data = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data;
      const W = cv.width, D = window.devicePixelRatio || 1;
      const inkAt = (wx, wy) => {
        const px = Math.round(wx * D), py = Math.round(wy * D);
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
          const i = ((py + dy) * W + (px + dx)) * 4;
          if (data[i] < 140 && data[i + 1] < 140 && data[i + 2] < 140) return true;
        }
        return false;
      };
      const probes = [230, 300, 400, 500, 600, 700, 770];
      return { blank: probes.map(x => !inkAt(x, 300)), objs: S.objs.length, probes };
    });
    await win.mouse.up();
    await sleep(200);
    const B = await win.evaluate(() => {
      const xs = [];
      S.objs.filter(o => o.type === "stroke").forEach(s => s.points.forEach(p => xs.push(p.x)));
      if (!xs.length) return { lo: -1, hi: -1, mid: -1, r: S.eraserWidth || 0 };
      const below = xs.filter(x => x < 200), above = xs.filter(x => x > 800);
      return {
        lo: below.length ? Math.max(...below) : -1,
        hi: above.length ? Math.min(...above) : -1,
        mid: xs.filter(x => x > 200 && x < 800).length,
        n: S.objs.filter(o => o.type === "stroke").length,
        r: S.eraserWidth || 0
      };
    });
    ok(Bvis.blank.every(v => v === true),
      "拖动中：整段被一次扫完，像素上连续无墨（插值生效）",
      Bvis.probes.map((x, i) => x + ":" + (Bvis.blank[i] ? "空" : "有墨")).join(" "));
    ok(Bvis.objs === 1, "拖动中不切分（只挖洞，对象数不变）", "对象 " + Bvis.objs);
    ok(B.mid === 0, "松手后中段点被真正切掉（矢量切分补上）", "mid=" + B.mid + " 碎片数 " + B.n);
    /* 1.4.20：擦除引擎回滚到 1.4.16 —— 切分用的是【松手时那一刻】的橡皮半径（带速度感应放大），
       没有 1.4.19 的"取本次拖动最小半径"收敛，所以端点会比 1.4.19 多啃几十 px。
       ===== 1.4.79：判据必须随【实际半径】走，不能写死 150/900 =====
       1.4.79 把速度感应橡皮的倍数上限 6→8、增益 1.35→1.55（用户要求"最大圈再大一点"），
       本用例一次 600px 大跳擦除，松手时 rEff = 8×8 = 64（旧版 48）。
       实测残留端点 lo=146.3 / hi=853.7，正好是「200−r+10」与「800+r−10」——
       几何完全自洽，是判据拿旧半径写死了绝对值。改成按 r 推导：
         残留端点必须落在【擦除起止位置 ± 一个半径】这条带里（离边界不超过 12px），
       这样"整条被吃掉"（below/above 为空 → lo/hi = -1）依然判红。 */
    const _r = B.r || 0;
    ok(B.lo >= 200 - _r - 12 && B.lo <= 230 && B.hi >= 780 && B.hi <= 800 + _r + 12,
      "残留端点落在起止位置附近（按实际半径推导）", "lo=" + B.lo.toFixed(1) + " hi=" + B.hi.toFixed(1) + " r=" + _r.toFixed(1) + " 允许带 [" + (200 - _r - 12).toFixed(0) + ",230] / [780," + (800 + _r + 12).toFixed(0) + "] 碎片=" + B.n);

    /* ---------- C) 笔：一次 400px 大跳书写，渲染必须连续 ---------- */
    await win.evaluate(() => {
      S.objs = []; bumpScene(); drawNow();
      setTool("pen", true); S.color = "#000000"; S.width = 6; S.pressureOn = false;
      S.effectPen = "off";
    });
    await sleep(200);
    await win.mouse.move(setup.left + 120, setup.top + 520);
    await win.mouse.down();
    await sleep(60);
    await win.mouse.move(setup.left + 520, setup.top + 520);   /* 单次 400px 大跳 */
    await sleep(60);
    await win.mouse.up();
    await sleep(400);
    const C = await win.evaluate(() => {
      const st = S.objs.filter(o => o.type === "stroke")[0];
      if (!st) return { n: 0, pts: 0, maxGap: -1, span: 0 };
      /* 渲染后扫描 y=520 这一行的墨迹连续性 */
      const dpr = cv.width / cv.getBoundingClientRect().width;
      const y = Math.round(520 * dpr);
      const d = cv.getContext("2d").getImageData(0, y, cv.width, 1).data;
      let run = 0, maxGap = 0, ink = 0;
      const x0 = Math.round(120 * dpr), x1 = Math.round(520 * dpr);
      for (let x = x0; x <= x1; x++) {
        const a = d[x * 4 + 3];
        if (a > 40) { ink++; if (run > 0) { if (run > maxGap) maxGap = run; run = 0; } }
        else run++;
      }
      const xs = st.points.map(p => p.x);
      return { n: S.objs.length, pts: st.points.length, maxGap, span: Math.max(...xs) - Math.min(...xs), ink };
    });
    console.log("  C 笔大跳：点数 " + C.pts + "，跨度 " + C.span.toFixed(0) + "px，渲染最大空洞 " + C.maxGap + "px");
    ok(C.n === 1 && C.span > 380, "一次大跳生成一条完整笔画", "span=" + C.span.toFixed(0));
    ok(C.maxGap >= 0 && C.maxGap <= 4, "渲染无空洞（笔画连续）", "maxGap=" + C.maxGap);

    console.log(`\n  ${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.error("失败:", e.message, e.stack);
    process.exitCode = 1;
  } finally { try { proc.kill(); } catch (e) { } }
})();
