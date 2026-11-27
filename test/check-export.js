/* PNG 导出保真度（2026-11-01）
   目的：验证 exportPNG 真的走"和画布同一套渲染"，而不是旧的手写简化画法。
   断言：
     1) 导出的位图尺寸符合"长边=分辨率"参数
     2) 图片对象被画进 PNG（旧实现深拷贝后丢 img → 缺图 / 跳过）
     3) 半深擦（eraseMask）在 PNG 里同样有缺口（旧实现会让擦掉的部分"复活"）
     4) 背景色/形状填充正确
     5) 导出期间不改动当前视图（S.zoom/S.pan 必须还原）
   用法：node verify/check-export.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9507;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const chk = (n, ok, extra) => { if (ok) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-export-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    const r = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goCanvas(); await wait(350);
      closePop();
      /* 纯红 40×40 图片 */
      const ic = document.createElement("canvas"); ic.width = 40; ic.height = 40;
      const ix = ic.getContext("2d"); ix.fillStyle = "#ff0000"; ix.fillRect(0, 0, 40, 40);
      const redUrl = ic.toDataURL("image/png");
      S.bg = "#ffffff"; S.grid = "none";
      S.zoom = 1; S.pan = { x: 0, y: 0 };
      /* 一条横穿 600px 的粗墨迹，在 x=300 附近打一个半深擦圆盘（半径 30） */
      const pts = [];
      for (let i = 0; i <= 60; i++) pts.push({ x: 100 + i * 10, y: 300, p: 0.9 });
      const st = { type: "stroke", points: pts, width: 16, color: "#000000", opacity: 1, z: 2, pressureMode: true };
      st.eraseMask = [{ x: 400, y: 300, r: 30 }];
      computeStrokeBounds(st);
      const img = { type: "image", x: 100, y: 400, w: 120, h: 120, dataUrl: redUrl, z: 3, imgLoaded: false };
      const shape = { type: "shape", kind: "rect", x: 300, y: 400, w: 160, h: 120, color: "#1f1f1f", width: 2, fill: "#0000ff", z: 1 };
      S.objs = [shape, st, img];
      ensureImg(img);
      bumpScene(); drawNow();
      for (let i = 0; i < 40 && !img.imgLoaded; i++) await wait(50);
      await wait(200);

      const before = { zoom: S.zoom, pan: { ...S.pan }, cvW, cvH };

      const c1 = renderPNGCanvas(null, 0);
      const g1 = c1.getContext("2d");
      const px = (c, x, y) => Array.from(c.getContext("2d").getImageData(x, y, 1, 1).data);
      /* 世界坐标 → 导出位图坐标：导出使用 boundsAll 作为范围（含 20px padding），s=1 */
      const bb = boundsAll();
      const toPx = (wx, wy) => [Math.round(wx - bb.x), Math.round(wy - bb.y)];
      const [gx, gy] = toPx(400, 300);      /* 半深擦圆心 → 应露出白底 */
      const [ix2, iy2] = toPx(160, 460);    /* 图片中心 → 应为红 */
      const [sx2, sy2] = toPx(380, 460);    /* 形状填充 → 应为蓝 */
      const [lx, ly] = toPx(150, 300);      /* 墨迹（远离缺口）→ 应为黑 */

      /* 与"屏幕画布"逐点对比：这才是"所见即所得"的直接证据 */
      const dpr = window.devicePixelRatio || 1;
      const canvasPx = (wx, wy) => {
        const sp = scrPt({ x: wx, y: wy });
        const d = ctx.getImageData(Math.round(sp.x * dpr), Math.round(sp.y * dpr), 1, 1).data;
        return [d[0], d[1], d[2]];
      };
      const probes = [[400, 300], [160, 460], [380, 460], [150, 300], [500, 300]];
      const cmp = probes.map(([wx, wy], i) => {
        const live = canvasPx(wx, wy);
        const [px2, py2] = toPx(wx, wy);
        const exp = px(c1, px2, py2).slice(0, 3);
        return { wx, wy, live, exp, d: Math.max(Math.abs(live[0] - exp[0]), Math.abs(live[1] - exp[1]), Math.abs(live[2] - exp[2])) };
      });
      const c2 = renderPNGCanvas("view", 800);
      const after = { zoom: S.zoom, pan: { ...S.pan }, cvW, cvH };
      return {
        imgLoaded: !!img.imgLoaded,
        size1: [c1.width, c1.height],
        gap: px(c1, gx, gy).slice(0, 3),
        imgPx: px(c1, ix2, iy2).slice(0, 3),
        shapePx: px(c1, sx2, sy2).slice(0, 3),
        inkPx: px(c1, lx, ly).slice(0, 3),
        size2: [c2.width, c2.height],
        viewPx: px(c2, 20, 20).slice(0, 3),
        before, after,
        bb: [bb.x, bb.y, bb.w, bb.h], cmp,
      };
    });

    console.log("  结果", JSON.stringify(r, null, 0));
    chk("图片对象加载完成", r.imgLoaded === true);
    chk("导出尺寸 = 内容包围盒（自动范围）", r.size1[0] >= r.bb[2] - 2 && r.size1[1] >= r.bb[3] - 2, r.size1.join("×") + " vs " + r.bb[2].toFixed(0) + "×" + r.bb[3].toFixed(0));
    const isWhite = a => a[0] > 245 && a[1] > 245 && a[2] > 245;
    const isRed = a => a[0] > 200 && a[1] < 60 && a[2] < 60;
    const isBlue = a => a[2] > 180 && a[0] < 60 && a[1] < 60;
    const isDark = a => a[0] < 80 && a[1] < 80 && a[2] < 80;
    const worst = Math.max(...r.cmp.map(c => c.d));
    chk("导出与屏幕画布逐点一致（最大通道差 ≤10）", worst <= 10,
      r.cmp.map(c => `(${c.wx},${c.wy}) ${c.live.join("/")} vs ${c.exp.join("/")} Δ${c.d}`).join("  "));
    chk("半深擦缺口在 PNG 里同样有缺口（与屏幕一致，不是实心）",
      r.cmp[0].d <= 10 && !(r.cmp[0].exp[0] < 40 && r.cmp[0].exp[1] < 40 && r.cmp[0].exp[2] < 40), r.cmp[0].exp.join(","));
    chk("图片被画进 PNG（中心为红）", isRed(r.imgPx), r.imgPx.join(","));
    chk("形状填充正确（中心为蓝）", isBlue(r.shapePx), r.shapePx.join(","));
    chk("未擦除处的墨迹仍为深色", isDark(r.inkPx), r.inkPx.join(","));
    chk("分辨率参数生效（长边=800）", Math.max(r.size2[0], r.size2[1]) === 800, r.size2.join("×"));
    chk("导出不改动当前视图（zoom/pan/cvW/cvH 全还原）",
      r.after.zoom === r.before.zoom && Math.abs(r.after.pan.x - r.before.pan.x) < 1e-9 &&
      Math.abs(r.after.pan.y - r.before.pan.y) < 1e-9 && r.after.cvW === r.before.cvW && r.after.cvH === r.before.cvH,
      JSON.stringify(r.before) + " → " + JSON.stringify(r.after));

    /* ---------- 画廊导出（withBoardObjs）：图片要先解码、板名/对象要还原 ---------- */
    const gal = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const ic2 = document.createElement("canvas"); ic2.width = 30; ic2.height = 30;
      const g2 = ic2.getContext("2d"); g2.fillStyle = "#00aa00"; g2.fillRect(0, 0, 30, 30);
      const url = ic2.toDataURL("image/png");
      window.__mkScene && window.__mkScene();
      const before = { n: S.objs.length, name: S.boardName };
      const bd = { id: "gal-board", name: "画廊里的板", objs: [
        { type: "image", x: 0, y: 0, w: 60, h: 60, dataUrl: url, z: 1 },
        { type: "shape", kind: "rect", x: 80, y: 0, w: 40, h: 40, color: "#000", width: 1, fill: "#00aa00", z: 2 },
      ], bg: "#ffffff", grid: "none" };
      let during = null;
      withBoardObjs(bd, () => {
        const c = renderPNGCanvas(null, 0);
        const d = c.getContext("2d").getImageData(30, 30, 1, 1).data;
        during = { n: S.objs.length, name: S.boardName, px: [d[0], d[1], d[2]], size: [c.width, c.height] };
      });
      await wait(80);
      return { before, during, after: { n: S.objs.length, name: S.boardName } };
    });
    chk("画廊导出：临时装载该板并画出图片", gal.during && gal.during.n === 2 && gal.during.px[1] > 120 && gal.during.px[0] < 60, JSON.stringify(gal.during));
    chk("画廊导出：导出后板名/对象完整还原", gal.after.n === gal.before.n && gal.after.name === gal.before.name, JSON.stringify(gal.before) + " → " + JSON.stringify(gal.after));

    console.log(`\n  合计 ${pass} PASS / ${fail} FAIL`);
    if (fail) process.exitCode = 1;
  } finally { try { proc.kill(); } catch (e) { } }
})();
