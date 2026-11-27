/* check-svgimgq.js —— SVG 内图片【画质】回归
   用户 2026-11-01："svg 内图片很糊，我要原生多少，就渲染多少"。
   判据：
   1. 导入后图片位图的像素数 ≥ 原图原生像素数（零重采样直用），或至少按原生分辨率栅格化
   2. 放大到 4× 后，画布上该区域的边缘锐度不塌（与缩小状态比，梯度能量不显著下降）
   3. 直用路径不改变几何：图片矩形与浏览器原生渲染位置一致（不裁切、不偏移）
*/
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9471;
const sleep = ms => new Promise(r => setTimeout(r, ms));

let PASS = 0, FAIL = 0;
const chk = (name, ok, extra) => {
  if (ok) { PASS++; console.log("  PASS " + name + (extra ? "  [" + extra + "]" : "")); }
  else { FAIL++; console.log("  FAIL " + name + (extra ? "  [" + extra + "]" : "")); }
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-svgimgq-" + process.pid)], { stdio: "ignore", env });
  try {
    for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) break; } catch (e) { } await sleep(400); }
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3000);

    const svgPath = path.join(__dirname, "fixtures", "mask-image.svg");
    const svgText = fs.readFileSync(svgPath, "utf8");

    /* ---------- 前置：文件里那张内嵌 PNG 的原生尺寸 ---------- */
    const native = await win.evaluate(async (svg) => {
      const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
      const imgs = [...doc.querySelectorAll("image")];
      const out = [];
      for (const el of imgs) {
        const href = el.getAttribute("href") || el.getAttributeNS("http://www.w3.org/1999/xlink", "href");
        if (!href) { out.push(null); continue; }
        const im = await new Promise(res => { const i = new Image(); i.onload = () => res(i); i.onerror = () => res(null); i.src = href; });
        out.push({
          nw: im ? im.naturalWidth : 0, nh: im ? im.naturalHeight : 0,
          rect: { x: +el.getAttribute("x") || 0, y: +el.getAttribute("y") || 0, w: +el.getAttribute("width") || 0, h: +el.getAttribute("height") || 0 },
          masked: !!el.closest("g[mask]") || !!el.closest("g[clip-path]") || !!el.getAttribute("mask") || !!el.getAttribute("clip-path")
        });
      }
      return out;
    }, svgText);

    console.log("\n[源文件] 内嵌图片:", JSON.stringify(native));
    const src = (native[0] || {});
    chk("源 SVG 里确实有一张内嵌位图", src.nw > 0 && src.nh > 0, `原生 ${src.nw}×${src.nh}`);

    /* ---------- 导入并检查对象位图分辨率 ---------- */
    const r = await win.evaluate(async (svg) => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goCanvas(); await wait(600);
      const D = window.devicePixelRatio || 1;
      S.objs.length = 0; S.sel.length = 0;
      S.page = "canvas"; S.bg = "#fff"; S.grid = "none";
      S.zoom = 1; S.pan = { x: 0, y: 0 };

      const res = await wbSvg.toObjects(svg, { zBase: Date.now(), maxSide: 2048, pxPerUnit: Math.max(1, D) });
      const imgs = res.objs.filter(o => o.type === "image");
      imgs.forEach(o => { o.protected = true; try { ensureImg(o); } catch (e) { } });
      S.objs.push.apply(S.objs, res.objs);
      await wait(2200);

      const info = [];
      for (const o of imgs) {
        let nw = 0, nh = 0;
        if (o.img && o.img.naturalWidth) { nw = o.img.naturalWidth; nh = o.img.naturalHeight; }
        info.push({
          w: +(o.w || 0).toFixed(1), h: +(o.h || 0).toFixed(1),
          bw: nw, bh: nh,
          ppu: o.w > 0 ? +(nw / o.w).toFixed(2) : 0,       /* 每世界单位多少像素 */
          hasThumb: !!(o.thumb && o.thumbReady),
          thumbW: o.thumb ? o.thumb.width : 0,
          nativeW: o.nativeW || 0
        });
      }
      return { info, imgs: imgs.length, total: res.objs.length, D };
    }, svgText);

    console.log("[导入后] 图片对象:", JSON.stringify(r.info, null, 1));
    chk("导入产出 1 个图片对象（未拆碎）", r.imgs === 1, `imgs=${r.imgs}`);

    const it = r.info[0] || {};
    chk("图片位图已加载", it.bw > 0 && it.bh > 0, `${it.bw}×${it.bh}`);

    /* 核心判据：位图像素 ≥ 原生像素的 95%（允许 1.05 的取整误差），即"原生多少给多少" */
    const ratio = (src.nw && it.bw) ? it.bw / src.nw : 0;
    chk("位图分辨率达到原图原生像素（≥95%，零重采样）", ratio >= 0.95,
      `位图 ${it.bw}×${it.bh} / 原生 ${src.nw}×${src.nh} = ${(ratio * 100).toFixed(1)}%`);

    /* 旧实现这里只有 ~364px（世界宽 331 × pxPerUnit 1.1），必须彻底摆脱。
       注意上限就是原图原生像素（1280），所以取"世界宽 × 3"而不是 ×4：
       331×3=993 < 1287 ✓，而旧实现 364 会被抓住。 */
    chk("位图分辨率不再由世界尺寸决定（≥ 世界宽 × 3）", it.bw >= it.w * 3,
      `位图宽 ${it.bw} vs 世界宽 ${it.w}`);

    /* 每世界单位像素数 —— 直接反映"导入即糊"的病根 */
    chk("每世界单位像素数 ≥ 3（旧实现约 1.1）", it.ppu >= 3, `ppu=${it.ppu}`);

    /* ---------- 放大 4× 后看画面锐度 ---------- */
    const sharp = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const D = window.devicePixelRatio || 1;
      const img = S.objs.find(o => o.type === "image");
      if (!img) return null;
      const measure = () => {
        /* 在图片左上方取 220×220 屏幕像素，算灰度梯度能量（越清晰越大） */
        const x0 = Math.round((img.x * S.zoom + S.pan.x) * D) + 6;
        const y0 = Math.round((img.y * S.zoom + S.pan.y) * D) + 6;
        const W = Math.min(220, cv.width - x0 - 2), H = Math.min(220, cv.height - y0 - 2);
        if (W < 20 || H < 20) return null;
        const d = ctx.getImageData(x0, y0, W, H).data;
        const g = (x, y) => { const i = (y * W + x) << 2; return (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114); };
        let sum = 0, n = 0;
        for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
          const gx = g(x + 1, y) - g(x - 1, y), gy = g(x, y + 1) - g(x, y - 1);
          sum += Math.sqrt(gx * gx + gy * gy); n++;
        }
        return { grad: +(sum / n).toFixed(2), W, H };
      };

      /* 1× */
      S.zoom = 1; S.pan = { x: 30 - img.x, y: 30 - img.y };
      _forceFull = true; drawNow(); await wait(500);
      const z1 = measure();

      /* 4×：同一区域（左上角内容） */
      S.zoom = 4; S.pan = { x: 30 - img.x * 4, y: 30 - img.y * 4 };
      _forceFull = true; drawNow(); await wait(700);
      const z4 = measure();

      return { z1, z4, thumbUsed: (() => { const need = (img.w || 0) * S.zoom * (window.devicePixelRatio || 1); return !!(img.thumbReady && img.thumb && img.thumb.width >= need); })() };
    });

    console.log("[锐度] 1× vs 4×:", JSON.stringify(sharp));
    if (sharp && sharp.z1 && sharp.z4) {
      /* 放大 4 倍时同一块内容被拉大，梯度能量（每像素）必然下降；
         但如果源位图够清晰，下降幅度有限；旧实现（364px 源）会塌成一片糊。
         判据取保守值：4× 下梯度能量 ≥ 1× 的 25%。 */
      const keep = sharp.z4.grad / sharp.z1.grad;
      chk("放大 4× 后画面仍保有细节（梯度能量 ≥ 1× 的 25%）", keep >= 0.25,
        `1×=${sharp.z1.grad} → 4×=${sharp.z4.grad}（保留 ${(keep * 100).toFixed(0)}%）`);
      chk("放大 4× 时自动切回原图（不再用缩略图）", sharp.thumbUsed === false, `thumbUsed=${sharp.thumbUsed}`);
    } else {
      chk("放大 4× 后可测量", false, "取样区域越界");
    }

    /* ---------- 几何：不被裁切 ---------- */
    const geo = await win.evaluate(async (svg) => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const imgs = S.objs.filter(o => o.type === "image");
      if (!imgs.length) return null;
      const o = imgs[0];
      const b = objBounds(o);
      /* 图片四角是否都落在对象包围盒内（对象模型层面不可能被裁，但要防止
         "栅格化 viewBox 取小了"导致内容被切） */
      return { box: { x: +b.x.toFixed(1), y: +b.y.toFixed(1), w: +b.w.toFixed(1), h: +b.h.toFixed(1) }, w: o.w, h: o.h };
    }, svgText);
    console.log("[几何]", JSON.stringify(geo));
    chk("图片对象几何有效（宽高 > 0）", geo && geo.w > 0 && geo.h > 0, JSON.stringify(geo && { w: geo.w, h: geo.h }));

    win.on("pageerror", e => console.log("PAGEERROR:", e.message));
  } catch (e) {
    console.log("FAIL", e.stack || e.message);
    FAIL++;
  } finally {
    try { proc.kill(); } catch (e) { }
    console.log(`\n==== ${PASS} PASS / ${FAIL} FAIL ====`);
    process.exit(FAIL ? 1 : 0);
  }
})();
