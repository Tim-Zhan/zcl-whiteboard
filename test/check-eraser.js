/* 橡皮擦回归（2026-11-01「无极擦」）
   1) 擦除边界必须落在【橡皮圆的切点】上：一条采样点稀疏（间隔 40px）的直线，
      被半径 8 的橡皮擦过之后，缺口长度必须 ≈ 2r，而不是"一整节采样点"（40px）。
   2) 擦完的剩余段仍然是一条连续可再擦的墨迹（能继续擦，不会整条消失）。
   3) 采样点密集时，擦除结果与旧行为一致（不多擦也不少擦）。
   用法：node verify/check-eraser.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9467;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-eraser-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3500);

    const res = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      S.boards.push({ id: "erase-" + Date.now(), name: "橡皮回归", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(S.boards[S.boards.length - 1].id);
      await wait(500); goCanvas(); await wait(400);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.bg = "#ffffff"; S.grid = "none";

      /* 1.4.12 起"缺口 = 2r"的度量改成【读像素】：
         切分现在只负责断成两段，缺口形状由橡皮胶囊遮罩决定（draweStrokeErased），
         所以中心线点的间隔已经不等于视觉缺口 —— 只量点距会把"看起来对"当成"没擦"。
         这里沿中心线取样，找"无墨→有墨"的分界，量真正的视觉缺口。 */
      const dpr = window.devicePixelRatio || 1;
      function grab() {
        return { d: ctx.getImageData(0, 0, cv.width, cv.height).data, w: cv.width, h: cv.height };
      }
      function inkOf(g, wx, wy) {
        const px = Math.round((wx * S.zoom + S.pan.x) * dpr), py = Math.round((wy * S.zoom + S.pan.y) * dpr);
        if (px < 0 || py < 0 || px >= g.w || py >= g.h) return false;
        const i = (py * g.w + px) * 4;
        return g.d[i + 3] > 40 && (g.d[i] + g.d[i + 1] + g.d[i + 2]) / 3 < 190;
      }
      /* 沿一条直线取样：返回 [第一个无墨点, 最后一个无墨点]（去掉两端外的空白） */
      function gapAlong(g, f, n) {
        let first = null, last = null;
        for (let i = 0; i <= n; i++) {
          const t = i / n, p = f(t);
          if (!inkOf(g, p.x, p.y)) { if (first === null) first = t; last = t; }
        }
        return [first, last];
      }

      /* --- 1) 稀疏采样点：视觉缺口必须正好是 2r --- */
      const sparse = [];
      for (let x = 100; x <= 500; x += 40) sparse.push({ x, y: 300, p: 0.6 });
      S.objs = [{ type: "stroke", points: sparse, color: "#000000", width: 4, opacity: 1, pressureMode: true, z: 1 }];
      bumpScene(); drawNow();
      eraseLive([{ x: 300, y: 300 }], 8);          /* 半径 8 → 期望视觉缺口 16 */
      drawNow(); await wait(150);
      let g1 = grab();
      const st1 = S.objs.filter(o => o.type === "stroke");
      const gA = gapAlong(g1, t => ({ x: 240 + t * 120, y: 300 }), 240);   /* 240..360 覆盖缺口 */
      const gap = (gA[1] - gA[0]) * 120;
      const strokes = st1;
      const xs = [];
      strokes.forEach(s => s.points.forEach(p => xs.push(p.x)));

      /* --- 2) 剩余段仍可继续擦（不会整条消失） --- */
      const before = S.objs.filter(o => o.type === "stroke").length;
      eraseLive([{ x: 150, y: 300 }], 6);
      const after = S.objs.filter(o => o.type === "stroke").length;
      const xs2 = [];
      S.objs.filter(o => o.type === "stroke").forEach(s => s.points.forEach(p => xs2.push(p.x)));

      /* --- 3) 密集采样点：视觉缺口仍然是 2r（不多擦） --- */
      const dense = [];
      for (let x = 100; x <= 500; x += 1) dense.push({ x, y: 300, p: 0.6 });
      S.objs = [{ type: "stroke", points: dense, color: "#000000", width: 4, opacity: 1, pressureMode: true, z: 1 }];
      bumpScene(); drawNow();
      eraseLive([{ x: 300, y: 300 }], 8);
      drawNow(); await wait(150);
      const g3 = grab();
      const gB = gapAlong(g3, t => ({ x: 240 + t * 120, y: 300 }), 240);
      const gapDense = (gB[1] - gB[0]) * 120;

      /* --- 4) 斜线也一样：缺口边缘落在橡皮圆上 --- */
      const diag = [];
      for (let i = 0; i <= 20; i++) diag.push({ x: 100 + i * 20, y: 100 + i * 20, p: 0.6 });   /* 直线过圆心 (300,300) */
      S.objs = [{ type: "stroke", points: diag, color: "#000000", width: 4, opacity: 1, pressureMode: true, z: 1 }];
      bumpScene(); drawNow();
      eraseLive([{ x: 300, y: 300 }], 8);
      drawNow(); await wait(150);
      const g4 = grab();
      /* 沿 45° 方向穿过圆心，找最近的一个"有墨"点（它到圆心的距离应 ≈ r） */
      let mind = -1;
      for (let t = 0; t <= 1.0001; t += 0.005) {
        const dx = t * 40, ok1 = inkOf(g4, 300 + dx, 300 + dx), ok2 = inkOf(g4, 300 - dx, 300 - dx);
        if (ok1 || ok2) { mind = Math.hypot(dx, dx); break; }
      }

      return {
        gap, gapDense, mind,
        segs1: strokes.length, before, after,
        remainLo: Math.min(...xs2), remainHi: Math.max(...xs2),
      };
    });

    console.log("  稀疏采样：缺口 " + res.gap.toFixed(2) + "px（期望≈16，即 2r）");
    console.log("  密集采样：缺口 " + res.gapDense.toFixed(2) + "px（期望≈16）");
    console.log("  斜线：剩余点到圆心最近距离 " + res.mind.toFixed(2) + "px（期望≈8，即 r）");
    ok(Math.abs(res.gap - 16) < 1.2, "稀疏采样点也只擦掉圆弧那一段（无极擦）", res.gap.toFixed(2) + "px");
    ok(Math.abs(res.gapDense - 16) < 1.2, "密集采样点缺口 = 2r", res.gapDense.toFixed(2) + "px");
    ok(res.mind > 6.5 && res.mind < 9.5, "斜线切点落在橡皮圆上", res.mind.toFixed(2) + "px");
    ok(res.remainHi - res.remainLo > 100, "剩余墨迹仍是完整的一段（可继续擦）", (res.remainHi - res.remainLo).toFixed(0) + "px");

    console.log(`\n  ${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})();
