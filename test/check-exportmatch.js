/* check-exportmatch.js —— 1.4.101：**导出与画板显示是否一致**（用户主诉）
   判据：同一视图、同一坐标系下，三张图逐像素比
     ① 屏幕截图（`S.grid="none"` 关掉网格，只比内容本身）
     ② 导出 PNG（`renderPNGCanvas("view",0)`）
     ③ 导出 SVG（`buildSVG()` 光栅化）
   为什么先把网格关掉：画板上有网格、两种导出都不含网格 —— 那是产品选择（打印/分享不该带网格），
   混进差异里会把真正的内容问题埋掉。网格本身单列一条断言，交给人判断。
   场景覆盖：压感笔迹 / 擦除遮罩 / 荧光笔（半透明）/ 文字 / 图片 / 形状。
   用法：node verify/check-exportmatch.js
*/
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");
const { PNG } = require("pngjs");
const fs = require("fs");
const OUT = process.env.OUT_DIR || path.join(require("os").tmpdir(), "expmatch");
try { fs.mkdirSync(OUT, { recursive: true }); } catch (e) { }

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9537);
const UD = path.join(require("os").tmpdir(), "wbv-expmatch-" + process.pid + "-" + Date.now());
const sleep = ms => new Promise(r => setTimeout(r, ms));

let PASS = 0, FAIL = 0;
const chk = (cond, msg, extra) => {
  if (cond) { PASS++; console.log("  PASS " + msg + (extra ? "   [" + extra + "]" : "")); }
  else { FAIL++; console.log("  FAIL " + msg + (extra ? "   [" + extra + "]" : "")); }
};

const PREP = () => {
  window.__sleep = ms => new Promise(r => setTimeout(r, ms));
  newBoard("em1");
  return __sleep(600).then(() => {
    resize(); closePop && closePop();
    S.grid = "none"; S.bg = "#ffffff"; S.zoom = 1; S.pan = { x: 0, y: 0 };
    S.objs = []; S.sel = []; S.history = []; S.histIdx = -1;
    const W = cvW, H = cvH;
    /* 四角各一笔 → 包围盒恰好等于视口，三种导出的坐标系就完全对齐了 */
    const corner = (x, y) => {
      const pts = [];
      for (let i = 0; i < 8; i++) pts.push({ x: x + i * 3, y: y + Math.sin(i) * 4, p: 0.3 + i * 0.08 });
      S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 2.4, opacity: 1, z: S.objs.length + 1 });
    };
    corner(0, 0); corner(W - 24, 0); corner(0, H - 8); corner(W - 24, H - 8);
    /* 中间：压感笔迹 + 荧光笔 + 文字 + 图片 + 形状 */
    const stroke = (x, y, n, color, width, opacity) => {
      const pts = [];
      for (let i = 0; i < n; i++) pts.push({ x: x + i * 9, y: y + Math.sin(i / 3) * 26, p: 0.25 + (i % 7) / 9 });
      S.objs.push({ type: "stroke", points: pts, color, width, opacity, z: S.objs.length + 1 });
      return S.objs[S.objs.length - 1];
    };
    stroke(60, 120, 60, "#1f1f1f", 3.2, 1);
    stroke(60, 220, 40, "#ffd400", 14, 0.35);
    const masked = stroke(60, 320, 50, "#c0392b", 4, 1);
    masked.eraseMask = [{ x: 190, y: 300, r: 26 }, { x: 215, y: 330, r: 22 }];
    S.objs.push({ type: "text", x: 460, y: 120, w: 420, h: 70, text: "导出与显示一致 Export 0123", size: 32, color: "#111", z: S.objs.length + 1 });
    S.objs.push({ type: "shape", kind: "rect", x: 460, y: 260, w: 220, h: 120, color: "#0078d7", fill: "#cfe8ff", width: 3, z: S.objs.length + 1 });
    /* 图片：用一小块 dataURL 棋盘格 */
    const c = document.createElement("canvas"); c.width = 160; c.height = 120;
    const g = c.getContext("2d");
    for (let y = 0; y < 120; y += 20) for (let x = 0; x < 160; x += 20) {
      g.fillStyle = ((x + y) / 20) % 2 ? "#1f7a3f" : "#ffffff"; g.fillRect(x, y, 20, 20);
    }
    return new Promise(res => {
      const im = new Image();
      im.onload = () => {
        S.objs.push({ type: "image", img: im, x: 760, y: 260, w: 200, h: 150, z: S.objs.length + 1, imgLoaded: true });
        bumpScene(); _forceFull = true; drawNow();
        res({ W, H, n: S.objs.length });
      };
      im.src = c.toDataURL();
    });
  });
};

const diffOf = (a, b) => {
  const n = Math.min(a.data.length, b.data.length);
  let cnt = 0, mx = 0;
  const blocks = new Array(12).fill(0), btot = new Array(12).fill(0);
  const w = a.width, h = a.height;
  for (let i = 0; i < n; i += 4) {
    const px = (i / 4) % w, py = Math.floor((i / 4) / w);
    const bl = Math.min(2, Math.floor(py / (h / 3))) * 4 + Math.min(3, Math.floor(px / (w / 4)));
    btot[bl]++;
    const d = Math.max(Math.abs(a.data[i] - b.data[i]), Math.abs(a.data[i + 1] - b.data[i + 1]), Math.abs(a.data[i + 2] - b.data[i + 2]));
    if (d > 8) { cnt++; blocks[bl]++; }
    if (d > mx) mx = d;
  }
  const hot = blocks.map((v, i) => [i, btot[i] ? +(100 * v / btot[i]).toFixed(2) : 0]).sort((x, y) => y[1] - x[1])[0];
  return { pct: +(100 * cnt / (n / 4)).toFixed(3), max: mx, hot };
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, "--remote-debugging-port=" + PORT, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
  const t0 = Date.now();
  let browser = null;
  while (Date.now() - t0 < 40000) {
    try { browser = await chromium.connectOverCDP("http://127.0.0.1:" + PORT); break; } catch (e) { await sleep(400); }
  }
  if (!browser) { console.log("CDP 连不上"); proc.kill(); process.exit(1); }
  const ctx = browser.contexts()[0];
  let win = null;
  while (!win) { const ps = ctx.pages(); if (ps.length) win = ps[0]; else await sleep(200); }
  await sleep(2500);
  try {
    const info = await win.evaluate(PREP);
    console.log(`场景：${info.n} 个对象 / 视口 ${info.W}x${info.H} / 网格已关`);
    await sleep(800);

    const rect = await win.evaluate(() => {
      const r = cv.getBoundingClientRect();
      return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    });
    /* ⚠ 必须先把叠在画布上的 UI 全部藏掉再截图：
       画布是全屏的，左侧工具栏 / 右上按钮 / 右下缩放条 / 底部状态条 都是 overlay。
       不藏的话它们会全被算成"导出与屏幕不一致"—— 实测第一版 1.596% 的差异**全部**来自这些 UI，
       差异二值图里画布内容一个像素都没有。 */
    await win.evaluate(() => {
      const keep = new Set(); let e = cv;
      while (e) { keep.add(e); e = e.parentElement; }
      window.__hid = [];
      document.querySelectorAll("body *").forEach(el => {
        if (keep.has(el)) return;
        if (el.style.visibility) return;
        window.__hid.push(el); el.style.visibility = "hidden";
      });
    });
    await sleep(120);
    const shotBuf = await win.screenshot({ type: "png", clip: rect });
    const shot = PNG.sync.read(shotBuf);
    await win.evaluate(() => { (window.__hid || []).forEach(el => el.style.visibility = ""); });
    fs.writeFileSync(path.join(OUT, "screen.png"), shotBuf);

    /* ② 导出 PNG（当前视图） */
    const pngData = await win.evaluate(() => {
      const c = renderPNGCanvas("view", 0);
      return { url: c.toDataURL("image/png"), w: c.width, h: c.height };
    });
    const pngBuf = Buffer.from(pngData.url.split(",")[1], "base64");
    const png = PNG.sync.read(pngBuf);
    fs.writeFileSync(path.join(OUT, "export.png"), pngBuf);
    console.log(`导出 PNG：${pngData.w}x${pngData.h}  屏幕：${shot.width}x${shot.height}`);
    const d1 = (png.width === shot.width && png.height === shot.height) ? diffOf(shot, png) : null;
    chk(!!d1, "① 导出 PNG 的尺寸与屏幕视口一致", d1 ? `${png.width}x${png.height}` : `${png.width}x${png.height} vs ${shot.width}x${shot.height}`);
    if (d1) chk(d1.pct < 1.0, "② 导出 PNG 与屏幕逐像素一致（差异 < 1%）", `差异 ${d1.pct}% / max ${d1.max} / 最热块 ${d1.hot[0]}(${d1.hot[1]}%)`);

    /* ③ 导出 SVG → 光栅化到同尺寸 */
    const svgInfo = await win.evaluate(async () => {
      const s = buildSVG();
      const blob = new Blob([s], { type: "image/svg+xml" });
      const url = URL.createObjectURL(blob);
      const im = new Image();
      const ok = await new Promise(res => { im.onload = () => res(true); im.onerror = () => res(false); im.src = url; });
      if (!ok) return { ok: false, len: s.length };
      /* ⚠ 不能把 SVG 硬拉到视口尺寸：它的 viewBox 是 boundsAll()（比视口可能大/小几个像素），
         硬拉等于整体缩放，图片/文字都会跟着缩 —— 那是测量误差，不是产品问题。
         正确做法：按 viewBox 与当前视图的映射，只取"视口那一片"。 */
      const m = s.match(/viewBox="([-\d.]+) ([-\d.]+) ([\d.]+) ([\d.]+)"/);
      const vb = m ? { x: +m[1], y: +m[2], w: +m[3], h: +m[4] } : { x: 0, y: 0, w: im.width, h: im.height };
      const sc = im.width / vb.w;                       /* 光栅化的像素/世界单位 */
      const vw = { x: S.pan.x / S.zoom, y: S.pan.y / S.zoom, w: cvW / S.zoom, h: cvH / S.zoom };
      const c = document.createElement("canvas");
      c.width = Math.round(vw.w); c.height = Math.round(vw.h);
      c.getContext("2d").drawImage(im, (vw.x - vb.x) * sc, (vw.y - vb.y) * sc, vw.w * sc, vw.h * sc, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      return { ok: true, url: c.toDataURL("image/png"), len: s.length, vb, items: (s.match(/<path|<image|<text|<rect/g) || []).length };
    });
    chk(svgInfo.ok, "③ 导出的 SVG 能被浏览器正常解析", `长度 ${svgInfo.len} / 元素 ${svgInfo.items || "-"}`);
    if (svgInfo.ok) {
      const svgBuf = Buffer.from(svgInfo.url.split(",")[1], "base64");
      const svgPng = PNG.sync.read(svgBuf);
      fs.writeFileSync(path.join(OUT, "svg.png"), svgBuf);
      const d2 = diffOf(shot, svgPng);
      chk(d2.pct < 2.0, "④ 导出 SVG（光栅化后）与屏幕一致（差异 < 2%）", `差异 ${d2.pct}% / max ${d2.max} / 最热块 ${d2.hot[0]}(${d2.hot[1]}%)`);
      /* ⑤ 再与 PNG 比：两者都是"导出物"，应当同源 */
      const d3 = diffOf(png, svgPng);
      chk(d3.pct < 2.0, "⑤ 导出 SVG 与导出 PNG 互相一致（两种导出不该各说各话）", `差异 ${d3.pct}% / max ${d3.max}`);
    }

    /* ⑥ 屏幕上有网格、导出没有 —— 显式记录这条产品差异（不是 bug，是要让用户知道） */
    const gridInfo = await win.evaluate(() => {
      S.grid = "grid"; _forceFull = true; drawNow();
      return { bg: S.bg, grid: S.grid };
    });
    await sleep(400);
    const shotGrid = PNG.sync.read(await win.screenshot({ type: "png", clip: rect }));
    const dg = diffOf(shot, shotGrid);
    console.log(`  [信息] 开网格后屏幕变化 ${dg.pct}%（导出 PNG/SVG 均不含网格，这是既定的产品口径）`);

    console.log("\n__WB_RESULT__ pass=" + PASS + " fail=" + FAIL);
    console.log("结果：" + PASS + " 通过 / " + FAIL + " 失败");
    process.exitCode = FAIL ? 1 : 0;
  } catch (e) {
    console.log("ERR " + (e && e.stack || e));
    process.exitCode = 1;
  } finally { try { await browser.close(); } catch (e) { } try { proc.kill(); } catch (e) { } }
})();
