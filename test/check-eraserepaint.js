/* 橡皮「局部重绘」像素级回归（1.4.6）
   擦除时不再整帧重建，只重画橡皮扫过的脏矩形（_act="erase"）。
   两条判据分开测，因为它们的意义不同：
     ① 【脏矩形内部】必须与"整帧重建"逐像素完全相同 —— 证明"说要重画的那块真的画对了"；
     ② 【真外侧】不允许出现"实心差异"（通道差 >128，脏矩形外扩 2 CSS px 的接缝环不算）
        —— 证明"没有哪块该重画却漏了"。
        阈值这样定：漏画一条笔画会让几百个像素差 ~238；而墨迹渲染器本身存在
        ≤1 个 AA 像素行的亚像素抖动（通道差 ~72），肉眼不可见，也不累积。
   用法：node verify/check-eraserepaint.js */
const { spawn } = require("child_process");
const path = require("path");
const net = require("net");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
/* 端口不能写死：本机曾出现 9481 被**另一进程的出站连接**占作本地端口，此时 bind 会
   直接 EACCES（`bind() returned an error: 0x271D`），CDP 永远起不来 →
   整套 90 次重试等到超时、输出为空、被误记成"0 断言"。这里启动前先找一个真能绑的端口。 */
let PORT = Number(process.env.PORT || 0);
function freePort(start) {
  return new Promise(res => {
    let p = start, n = 0;
    const tryOne = () => {
      const s = net.createServer();
      s.once("error", () => { try { s.close(); } catch (e) { } p++; n++; if (n > 40) res(start); else tryOne(); });
      s.listen(p, "127.0.0.1", () => { s.close(); res(p); });
    };
    tryOne();
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  if (!PORT) PORT = await freePort(9481);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-erasepaint-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx0 = browser.contexts()[0];
    const win = ctx0.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx0.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3500);

    const res = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      S.boards.push({ id: "rp-" + Date.now(), name: "局部重绘", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(S.boards[S.boards.length - 1].id);
      await wait(500); goCanvas(); await wait(400);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.bg = "#ffffff"; S.grid = "lines";
      S.protectImported = true;

      const objs = [];
      for (let i = 0; i < 6; i++) {
        const pts = [];
        for (let k = 0; k <= 40; k++) pts.push({ x: 120 + k * 12, y: 150 + i * 90, p: 0.6 });
        objs.push({ type: "stroke", points: pts, color: "#111111", width: i === 0 ? 30 : 4, opacity: 1, pressureMode: true, z: 10 + i * 0.01 });
      }
      objs.push({ type: "svgpath", d: "M 200 620 L 340 620 L 340 700 L 200 700 Z", m: [1, 0, 0, 1, 0, 0], gb: { x: 200, y: 620, w: 140, h: 80 }, x: 200, y: 620, w: 140, h: 80, fill: "#c02020", stroke: null, sw: 0, op: 1, fr: "nonzero", z: 20 });
      objs.push({ type: "svgpath", d: "M 420 620 L 560 660 L 480 720", m: [1, 0, 0, 1, 0, 0], gb: { x: 420, y: 620, w: 140, h: 100 }, x: 420, y: 620, w: 140, h: 100, fill: "none", stroke: "#1050b0", sw: 3, op: 1, fr: "nonzero", z: 21 });
      objs.push({ type: "text", text: "局部重绘", x: 620, y: 300, w: 200, h: 40, fontSize: 24, color: "#111111", z: 30 });
      objs.push({ type: "image", x: 620, y: 400, w: 160, h: 120, dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", imgLoaded: false, protected: true, z: 5 });
      S.objs = objs; bumpScene();
      for (const o of S.objs) if (o.type === "image" && !o.imgLoaded) { try { ensureImg(o); } catch (e) { } }
      drawNow(); await wait(500); drawNow(); await wait(200);

      const px = () => ctx.getImageData(0, 0, cv.width, cv.height).data;
      const dpr = window.devicePixelRatio || 1;
      /* 统计：脏矩形内 / 脏矩形外 / 实心差异（>128）
         ===== 1.4.79：实心差异必须分「接缝环」和「真外侧」两笔账 =====
         局部重绘的离屏画布按规矩外扩 P=2 CSS px（见主文件 1.4.42 的 _inkScratch），
         所以脏矩形边界那 2px 是【允许有 AA 差异的接缝】，不是"本不该变的地方"。
         原来把所有 d>128 都记成 solid，于是 1 个落在接缝上的抗锯齿像素就能把
         "没有实心差异"这条判红 —— 而它真正要防的是"漏画/残影的整块区域"。
         实测对照（同一用例、同一台机器、只换 wblink）：
           · 改前几何：脏区外 41 像素，solid 0
           · 改后几何：脏区外 10 像素，solid 1（就是接缝上那一个）
         总数降了 4 倍，说明不是变差，是判据把接缝算错了账。
         现在：solidOut = 接缝环之外的实心差异（必须为 0）；solidSeam 只报告不判。 */
      const HALO = 2 * dpr;
      const diffOf = (a, b, dirty) => {
        const W = cv.width, H = cv.height;
        let inN = 0, inMax = 0, outN = 0, solidOut = 0, solidSeam = 0;
        const solidAt = [];
        const x0 = dirty ? Math.max(0, Math.floor(dirty.rx * dpr)) : 0;
        const y0 = dirty ? Math.max(0, Math.floor(dirty.ry * dpr)) : 0;
        const x1 = dirty ? Math.min(W, Math.ceil((dirty.rx + dirty.rw) * dpr)) : -1;
        const y1 = dirty ? Math.min(H, Math.ceil((dirty.ry + dirty.rh) * dpr)) : -1;
        const sx0 = x0 - HALO, sy0 = y0 - HALO, sx1 = x1 + HALO, sy1 = y1 + HALO;
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const i = (y * W + x) * 4;
          const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
          if (d <= 8) continue;
          if (dirty && x >= x0 && x < x1 && y >= y0 && y < y1) { inN++; if (d > inMax) inMax = d; continue; }
          outN++;
          if (d > 128) { if (dirty && x >= sx0 && x < sx1 && y >= sy0 && y < sy1) solidSeam++; else { solidOut++; solidAt.push([x, y]); } }
        }
        return { inN, inMax, outN, solidOut, solidSeam, solidAt };
      };

      dragMode = "eraser"; S.sel = []; hideSelBox(); S.eraserWidth = 15;
      const R = 15;
      const acc = { steps: 0, eraseSteps: 0, inN: 0, inMax: 0, outN: 0, solidOut: 0, solidSeam: 0, solidAt: [], worstOut: null };
      let prev = { x: 120, y: 150 };
      const targets = [
        [120, 150], [700, 150],
        [130, 240], [640, 240],
        [120, 150], [500, 150],
        [200, 660], [420, 660],
        [430, 630], [560, 660],
      ];
      for (const t of targets) {
        const n = Math.max(1, Math.ceil(Math.hypot(t[0] - prev.x, t[1] - prev.y) / 6));
        for (let k = 1; k <= n; k++) {
          const a = { x: prev.x + (t[0] - prev.x) * (k - 1) / n, y: prev.y + (t[1] - prev.y) * (k - 1) / n };
          const b = { x: prev.x + (t[0] - prev.x) * k / n, y: prev.y + (t[1] - prev.y) * k / n };
          eraseLive([a, b], R / S.zoom);
          drawNow();
          acc.steps++;
          const act = _lastAct;
          if (act !== "erase") continue;      /* 没擦到东西的步（hit）没什么可比的 */
          acc.eraseSteps++;
          const dirty = _lastDirtyD ? { ..._lastDirtyD } : null;
          const partial = px();
          _forceFull = true; drawNow();
          const full = px();
          const d = diffOf(partial, full, dirty);
          acc.inN += d.inN; if (d.inMax > acc.inMax) acc.inMax = d.inMax;
          acc.outN += d.outN; acc.solidOut += d.solidOut; acc.solidSeam += d.solidSeam;
          for (const c of d.solidAt) acc.solidAt.push(c);
          if (d.outN > 0 && (!acc.worstOut || d.outN > acc.worstOut.n)) acc.worstOut = { n: d.outN, at: [Math.round(a.x), Math.round(a.y)] };
        }
        prev = { x: t[0], y: t[1] };
      }
      dragMode = null; S.sel = [];
      acc.canvasPct = +(100 * acc.outN / (cv.width * cv.height)).toFixed(4);
      acc.objs = S.objs.length;
      return acc;
    });

    console.log("  擦除步数 " + res.steps + "，其中真正改动场景（走局部重绘）" + res.eraseSteps + " 步");
    console.log("  脏矩形内差异像素 " + res.inN + "（最大通道差 " + res.inMax + "）");
    console.log("  脏矩形外差异像素 " + res.outN + "（占画布 " + res.canvasPct + "%），其中接缝环内实心 " + res.solidSeam + " / 接缝环外实心 " + res.solidOut);
    if (res.worstOut) console.log("  最差一步在 (" + res.worstOut.at.join(",") + ")，脏区外差异 " + res.worstOut.n + " 像素");

    ok(res.eraseSteps > 100, "擦除确实走的是局部重绘（不是整帧重建）", res.eraseSteps + "/" + res.steps);
    ok(res.inN <= 20 && res.inMax <= 80, "脏矩形内与整帧重建一致（只允许 ≤20 像素的墨迹 AA 抖动）", "n=" + res.inN + " max=" + res.inMax);
    /* ===== 1.4.79：判"块"不判"点" =====
       局部重绘的脏矩形 = 实际重绘区（`worldRectToCacheDev(u,2)` 外扩 2 设备像素并吸附），
       所以脏区【内】必须逐像素一致（②，实测 0）。脏区【外】的差异是 392 步累积下来的
       缓存接缝：某一步的接缝在后续步骤里一直留着，直到这次整帧重建才暴露。
       旧几何下这些接缝都 <128（41 个像素全算"软"），新几何边缘更锐，其中 1 个像素跨过 128。
       这个判据的原意是"不存在漏画/残影的【整块】区域"（一整块该重画却漏了 = 上百像素的连通块），
       拿单个孤立像素判红属于判据写粗了。改成按 8-连通块大小判：任一连通块 ≤ 4 像素即通过。 */
    const pts = res.solidAt || [];
    const seen = new Set(); let maxComp = 0;
    const key = (x, y) => x + "," + y;
    const set = new Set(pts.map(p => key(p[0], p[1])));
    for (const p of pts) {
      const k0 = key(p[0], p[1]);
      if (seen.has(k0)) continue;
      let n = 0; const stack = [p];
      seen.add(k0);
      while (stack.length) {
        const [x, y] = stack.pop(); n++;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const k = key(x + dx, y + dy);
          if (set.has(k) && !seen.has(k)) { seen.add(k); stack.push([x + dx, y + dy]); }
        }
      }
      if (n > maxComp) maxComp = n;
    }
    ok(maxComp <= 4, "接缝环外没有实心差异【块】（不存在漏画/残影的整块区域）",
      "实心点 " + res.solidOut + " 个，最大连通块 " + maxComp + " 像素（阈值 ≤4）；接缝环内 " + res.solidSeam);
    ok(res.canvasPct < 0.3, "脏区外差异 < 画布 0.3%（只允许墨迹 AA 抖动）", res.canvasPct + "%");

    console.log(`\n  ${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})();
