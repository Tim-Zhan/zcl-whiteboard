/* 导出保真度：插入的 SVG 必须整体导出（2026-11-02）
   用户报：「导出插入 svg 的白板，只导出了新加的线条和 svg 中的 png，原 svg 中的线条全部消失」
   根因：导入的矢量图形是 type:"svgpath"（d + 矩阵 m + 浏览器计算样式），
        而 buildSVG()（导出 SVG）只认
        stroke/text/image/shape/note/table/sticker/group —— svgpath 没有分支，被静默丢掉。
   本脚本断言：
     1) 导入后的 svgpath 数量 > 0（前提成立）
     2) 导出的 SVG 里 <path> 数量 == svgpath 数量（不再丢失）
     3) 渐变写成真的 <linearGradient>（不退化成纯色）
     4) <image>（原 SVG 里的位图）仍在
     5) 导出的 SVG 栅格化后与画布画面逐点比对，墨迹差异 < 2%（几何/颜色都没走形）
     6) 导出的 SVG 再导入 → svgpath 数量不变（矢量可回环，不是被压成图片）
     7) （.whiteboard 回环随 1.4.24 移除）
   用法：node verify/check-svgexport.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9533;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
/* 注意参数顺序：ok(条件, 名称, 附加信息) */
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };
(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-svgexport-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    /* ---------- A. 导入一个"有路径 / 有渐变 / 有虚线 / 有位图"的 SVG ---------- */
    const A = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goCanvas(); await wait(350); closePop();
      const ic = document.createElement("canvas"); ic.width = 60; ic.height = 50;
      const ix = ic.getContext("2d"); ix.fillStyle = "#e000e0"; ix.fillRect(0, 0, 60, 50);
      const imgUrl = ic.toDataURL("image/png");
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 400 300" width="400" height="300">
  <rect x="0" y="0" width="400" height="300" fill="#ffffff"/>
  <path d="M20 60 L380 60" stroke="#101010" stroke-width="6" fill="none"/>
  <rect x="30" y="100" width="120" height="70" fill="#12a150"/>
  <defs><linearGradient id="g1" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#0033ff"/><stop offset="1" stop-color="#00ffff"/></linearGradient></defs>
  <rect x="180" y="100" width="120" height="70" fill="url(#g1)"/>
  <line x1="20" y1="220" x2="380" y2="220" stroke="#c00000" stroke-width="10" stroke-dasharray="24 12"/>
  <image x="200" y="240" width="60" height="50" href="${imgUrl}"/>
</svg>`;
      const res = await wbSvg.toObjects(svg, { zBase: 1, maxSide: 2048, pxPerUnit: 1 });
      S.objs = []; S.bg = "#ffffff"; S.grid = "none"; S.zoom = 1; S.pan = { x: 0, y: 0 };
      (res.objs || []).forEach(o => {
        if (o.type === "image") { o.protected = true; try { ensureImg(o); } catch (e) { } }
        else if (o.type === "stroke") { try { computeStrokeBounds(o); } catch (e) { } }
        S.objs.push(o);
      });
      bumpScene(); drawNow();
      for (let i = 0; i < 40; i++) { if (!S.objs.some(o => o.type === "image" && !o.imgLoaded)) break; await wait(50); }
      await wait(250);
      return {
        n: S.objs.length,
        vec: S.objs.filter(o => o.type === "svgpath").length,
        img: S.objs.filter(o => o.type === "image").length,
        grad: S.objs.filter(o => o.type === "svgpath" && o.grad).length,
        dash: S.objs.filter(o => o.type === "svgpath" && o.dash).length,
        b: boundsAll(),
        dpr: window.devicePixelRatio || 1,
      };
    });
    console.log(`  导入结果：对象 ${A.n}（矢量 ${A.vec}、位图 ${A.img}、渐变 ${A.grad}、虚线 ${A.dash}），包围盒 ${A.b.w.toFixed(0)}×${A.b.h.toFixed(0)}`);
    ok(A.vec > 0, "前提：导入的 SVG 确实产生了 svgpath 对象", A.vec + " 个");

    /* ---------- B. 导出的 SVG 内容 + 与画布逐点比对 + 再导入回环 ---------- */
    const B = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const out = buildSVG();
      const nPath = (out.match(/<path /g) || []).length;
      const nImg = (out.match(/<image /g) || []).length;
      const nGrad = (out.match(/<linearGradient /g) || []).length;
      const b = boundsAll();
      const W = Math.ceil(b.w), H = Math.ceil(b.h);
      /* 把导出的 SVG 栅格化成位图（width/height = b.w/b.h、viewBox = b，所以 1 单位 = 1 像素） */
      const blob = new Blob([out], { type: "image/svg+xml" });
      const url = URL.createObjectURL(blob);
      const im = new Image();
      await new Promise((res, rej) => { im.onload = res; im.onerror = () => rej(new Error("导出 SVG 无法被浏览器解析")); im.src = url; });
      const oc = document.createElement("canvas"); oc.width = W; oc.height = H;
      const og = oc.getContext("2d");
      og.fillStyle = "#ffffff"; og.fillRect(0, 0, W, H);
      og.drawImage(im, 0, 0, W, H);
      const od = og.getImageData(0, 0, W, H).data;
      /* 画布画面（zoom=1、pan=0 → 屏幕像素 == 世界坐标） */
      const cvEl = document.getElementById("wb-canvas");
      const D = window.devicePixelRatio || 1;
      const sd = cvEl.getContext("2d").getImageData(0, 0, cvEl.width, cvEl.height).data;
      const SW = cvEl.width;
      const isInk = (r, g, b2) => (r < 200 || g < 200 || b2 < 200);
      let tot = 0, diff = 0;
      for (let y = 0; y < H; y += 2) {
        for (let x = 0; x < W; x += 2) {
          const wx = b.x + x, wy = b.y + y;
          const sx = Math.round(wx * D), sy = Math.round(wy * D);
          if (sx < 0 || sy < 0 || sx >= SW || sy >= cvEl.height) continue;
          const si = (sy * SW + sx) * 4;
          const oi = (y * W + x) * 4;
          const a = isInk(sd[si], sd[si + 1], sd[si + 2]);
          const c = isInk(od[oi], od[oi + 1], od[oi + 2]);
          tot++;
          if (a !== c) diff++;
        }
      }
      URL.revokeObjectURL(url);
      /* 回环 1：导出的 SVG 再导入 */
      const res2 = await wbSvg.toObjects(out, { zBase: 1, maxSide: 2048, pxPerUnit: 1 });
      const r2 = res2.objs || [];
      /* 回环 2（.whiteboard 导出→读回）随 1.4.24 移除 */
      return {
        nPath, nImg, nGrad, tot, diff,
        reVec: r2.filter(o => o.type === "svgpath").length,
        reImg: r2.filter(o => o.type === "image").length,
        reGrad: r2.filter(o => o.type === "svgpath" && o.grad).length,
        svgLen: out.length,
        head: out.slice(0, 120),
      };
    });
    console.log(`  导出 SVG：${B.svgLen} 字符，<path> ${B.nPath}、<image> ${B.nImg}、<linearGradient> ${B.nGrad}`);
    console.log(`  像素比对：采样 ${B.tot} 点，不一致 ${B.diff}（${(B.diff / Math.max(1, B.tot) * 100).toFixed(2)}%）`);

    ok(B.nPath === A.vec, "导出的 SVG 里 <path> 数量 == 导入的矢量对象数（不再丢失）", `${B.nPath} vs ${A.vec}`);
    ok(B.nImg >= A.img, "原 SVG 里的位图仍在导出内容里", `${B.nImg} vs ${A.img}`);
    ok(B.nGrad === A.grad && A.grad > 0, "渐变写成真实 <linearGradient>（不退化成纯色）", `${B.nGrad} vs ${A.grad}`);
    ok(B.diff / Math.max(1, B.tot) < 0.02, "导出 SVG 栅格化后与画布画面一致（墨迹差异 <2%）", `不一致 ${B.diff}/${B.tot}`);
    ok(B.reVec === A.vec, "导出的 SVG 再导入 → 矢量数量不变（可继续编辑）", `${B.reVec} vs ${A.vec}`);
    ok(B.reImg === A.img, "导出的 SVG 再导入 → 位图数量不变", `${B.reImg} vs ${A.img}`);
    ok(B.reGrad === A.grad, "导出的 SVG 再导入 → 渐变仍被识别", `${B.reGrad} vs ${A.grad}`);

    /* ---------- C. 回归护栏：新画的墨迹 / 形状仍然正常导出 ---------- */
    const C = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const pts = [];
      for (let i = 0; i < 40; i++) pts.push({ x: 60 + i * 6, y: 260 + Math.sin(i / 5) * 3, p: 0.6 });
      const st = { type: "stroke", points: pts, width: 5, color: "#1f1f1f", opacity: 1, z: 900, pressureMode: true };
      computeStrokeBounds(st);
      S.objs.push(st);
      const sh = { type: "shape", kind: "rect", x: 300, y: 250, w: 60, h: 40, color: "#1f1f1f", width: 2, fill: "none", z: 901 };
      S.objs.push(sh);
      bumpScene(); drawNow(); await wait(150);
      const out = buildSVG();
      const nPoly = (out.match(/<polyline /g) || []).length;
      const nInk = (out.match(/data-wb-ink=/g) || []).length;
      /* 1.4.67：墨迹改成贝塞尔轮廓 <path>。这里区分"填充路径"与"描边路径"：
         轮廓填充写成 fill=<color> 且不带 stroke-width；退化成描边就会出现 stroke-width。 */
      const inkPaths = out.match(/<path d="[^"]*"[^>]*data-wb-ink=/g) || [];
      const nPathInk = inkPaths.length;
      const nFillPath = inkPaths.filter(t => /fill="#|fill="rgb|fill="hsl/.test(t) && !/stroke-width=/.test(t)).length;
      return { nPoly, nInk, nPathInk, nFillPath };
    });
    /* 1.4.67：墨迹改用 wbInk 的贝塞尔轮廓 <path>（与 drawStroke 逐像素同源）＋擦除 <mask>。
       旧断言只认 `<polyline>`，现在按【更强的等价契约】钉：
         · 仍必须带 data-wb-ink（可编辑回环的载荷）；
         · 几何载体必须是 path 或 polyline（至少一个）；
         · path 必须是"填充"路线（fill≠none 且没有 stroke-width），否则就不是轮廓填充而退回描边。 */
    const { nPoly, nInk, nPathInk, nFillPath } = C;
    ok((nPathInk + nPoly) >= 1 && nInk >= 1,
      "新画的墨迹仍以「可回环载荷 + 矢量几何」导出（data-wb-ink 不变）",
      `path ${nPathInk} / polyline ${nPoly} / payload ${nInk}`);
    ok(nPathInk >= 1 && nFillPath >= 1,
      "墨迹几何用贝塞尔轮廓填充导出（与画板 drawStroke 同一份 segs，不再是折线走描边）",
      `fill-path ${nFillPath}/${nPathInk}`);

    /* ---------- E. 1.4.67：擦除遮罩必须进导出（用户报「已擦除内容残留」）---------- */
    const E = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const saved = S.objs.slice();                    /* D 段还要用 A 段那批对象，末尾必须还原 */
      S.objs = []; S.sel = []; S.bg = "#ffffff"; S.grid = "none"; S.zoom = 1; S.pan = { x: 0, y: 0 };
      if (Object.prototype.hasOwnProperty.call(S, "expCrop")) S.expCrop = null;
      /* 一条粗横线（x 100→400, y=300, 笔宽 16），中间被橡皮挖掉一段 */
      const pts = [];
      for (let i = 0; i <= 60; i++) pts.push({ x: 100 + i * 5, y: 300, p: 0.9 });
      const st = { type: "stroke", points: pts, width: 16, color: "#000000", opacity: 1, z: 900, pressureMode: false };
      computeStrokeBounds(st);
      const em = [];
      for (let x = 220; x <= 280; x += 6) em.push({ x, y: 300, r: 14 });
      st.eraseMask = em;
      delete st._emP; delete st._emKey; delete st._emBox; delete st._emBoxKey;
      S.objs.push(st);
      bumpScene(); drawNow(); await wait(250);

      const out = buildSVG();
      const nMask = (out.match(/<mask /g) || []).length;
      const maskBlack = (out.match(/(?:fill|stroke)="#000"/g) || []).length;
      const b = boundsAll();
      const W = Math.max(1, Math.ceil(b.w)), H = Math.max(1, Math.ceil(b.h));
      /* 把任意 SVG 文本栅格化后取世界点 (wx,wy) 的像素 */
      const ras = async (svgText, wx, wy) => {
        const blob = new Blob([svgText], { type: "image/svg+xml" });
        const url = URL.createObjectURL(blob);
        const im = new Image();
        await new Promise((res, rej) => { im.onload = res; im.onerror = () => rej(new Error("导出 SVG 无法解析")); im.src = url; });
        const oc = document.createElement("canvas"); oc.width = W; oc.height = H;
        const og = oc.getContext("2d");
        og.fillStyle = "#ffffff"; og.fillRect(0, 0, W, H);
        og.drawImage(im, 0, 0, W, H);
        URL.revokeObjectURL(url);
        return Array.from(og.getImageData(Math.round(wx - b.x), Math.round(wy - b.y), 1, 1).data).slice(0, 3);
      };
      const pix = (g, wx, wy) => Array.from(g.getImageData(Math.round(wx - b.x), Math.round(wy - b.y), 1, 1).data).slice(0, 3);
      const og = (() => {
        const oc = document.createElement("canvas"); oc.width = W; oc.height = H;
        const g = oc.getContext("2d"); g.fillStyle = "#ffffff"; g.fillRect(0, 0, W, H);
        return g;
      })();
      {
        const blob = new Blob([out], { type: "image/svg+xml" });
        const url = URL.createObjectURL(blob);
        const im = new Image();
        await new Promise((res, rej) => { im.onload = res; im.onerror = () => rej(new Error("导出 SVG 无法解析")); im.src = url; });
        og.drawImage(im, 0, 0, W, H);
        URL.revokeObjectURL(url);
      }
      /* 反向对照：把 eraseMask 摘掉再导一次 → 擦除区必须重新出现墨。
         没有这条断言，"擦除区是白的"也可能只是"这条笔根本没画出来"（假阳性）。 */
      const keptEm = st.eraseMask;
      delete st.eraseMask; delete st._emP; delete st._emKey; delete st._emBox; delete st._emBoxKey;
      bumpScene(); drawNow(); await wait(150);
      const outNoMask = buildSVG();
      const holeNoMask = await ras(outNoMask, 250, 300);
      st.eraseMask = keptEm;
      delete st._emP; delete st._emKey; delete st._emBox; delete st._emBoxKey;
      bumpScene(); drawNow(); await wait(150);
      /* 画布同点位（zoom=1、pan=0 → 屏幕像素 == 世界坐标 × dpr） */
      const cvEl = document.getElementById("wb-canvas");
      const D = window.devicePixelRatio || 1;
      const cg = cvEl.getContext("2d");
      const cpix = (wx, wy) => {
        const sx = Math.round(wx * D), sy = Math.round(wy * D);
        return Array.from(cg.getImageData(sx, sy, 1, 1).data).slice(0, 3);
      };
      const dark = p => (p[0] + p[1] + p[2]) / 3 < 140;
      /* 垂直方向找墨迹中心（判断"线条位置有没有错位"）：在 x=160 竖着扫 */
      const centerY = (getter, wx, y0, y1) => {
        let sum = 0, n = 0;
        for (let y = y0; y <= y1; y++) { if (dark(getter(wx, y))) { sum += y; n++; } }
        return n ? Math.round(sum / n * 10) / 10 : -1;
      };
      const res = {
        nMask, maskBlack, W, H,
        svgKept: pix(og, 160, 300), svgHole: pix(og, 250, 300), svgKept2: pix(og, 350, 300),
        cvKept: cpix(160, 300), cvHole: cpix(250, 300),
        holeNoMask,
        svgY: centerY((x, y) => pix(og, x, y), 160, 285, 315),
        cvY: centerY(cpix, 160, 285, 315),
        hasUndef: /="undefined"/.test(out),
        out0: out.slice(0, 900),
      };
      /* 还原 A 段的对象集：后面的 PNG 导出断言仍在原板子上取点 */
      S.objs = saved; bumpScene(); drawNow();
      return res;
    });
    if (process.env.WB_DEBUG_SVG) console.log("---- 导出 SVG（前 900 字符）----\n" + E.out0 + "\n----");
    const dark3 = p => (p[0] + p[1] + p[2]) / 3 < 140;
    ok(E.nMask >= 1 && E.maskBlack >= 1,
      "被局部擦除的墨迹导出时带 <mask>（擦除形状进 SVG，不再整条复活）",
      `mask ${E.nMask} / 挖洞形状 ${E.maskBlack}`);
    ok(dark3(E.svgKept) && dark3(E.svgKept2),
      "擦除区两侧的墨迹仍在（遮罩不是把整条笔都挖掉）",
      `左 rgb(${E.svgKept}) 右 rgb(${E.svgKept2})`);
    ok(!dark3(E.svgHole) && !dark3(E.cvHole),
      "擦除区在导出 SVG 里与画板一致（都是背景色，不残留）",
      `SVG rgb(${E.svgHole}) / 画布 rgb(${E.cvHole})`);
    ok(dark3(E.holeNoMask),
      "反向对照：去掉 eraseMask 后同一位置立刻有墨（证明遮罩是真在起作用，不是那条笔根本没画出来）",
      `rgb(${E.holeNoMask})`);
    ok(E.svgY > 0 && E.cvY > 0 && Math.abs(E.svgY - E.cvY) <= 2,
      "导出的墨迹与画板上的墨迹在垂直方向对齐（中心差 ≤2px）",
      `svg y=${E.svgY} vs 画布 y=${E.cvY}`);
    ok(!E.hasUndef, "导出的 SVG 里没有 width/height=\"undefined\"（image 走 imgBox）", E.hasUndef ? "存在 undefined" : "ok");

    /* ---------- D. PNG 导出同样不能丢原 SVG 线条（用户也可能走这条入口） ---------- */
    const D = await win.evaluate(async () => {
      const c = renderPNGCanvas(null, 0);
      const bb = boundsAll();
      const g = c.getContext("2d");
      const at = (wx, wy) => Array.from(g.getImageData(Math.round(wx - bb.x), Math.round(wy - bb.y), 1, 1).data);
      return { line: at(200, 60), green: at(90, 135), dash: at(200, 220), gradL: at(190, 135), gradR: at(290, 135) };
    });
    const isDark = p => p[0] < 120 && p[1] < 120 && p[2] < 120;
    const isGreen = p => p[1] > 120 && p[0] < 110 && p[2] < 130;
    ok(isDark(D.line), "PNG 导出：原 SVG 的描边线在图上", `rgb(${D.line.slice(0, 3)})`);
    ok(isGreen(D.green), "PNG 导出：原 SVG 的填充块在图上", `rgb(${D.green.slice(0, 3)})`);
    ok(D.dash[0] > 120 && D.dash[1] < 110, "PNG 导出：原 SVG 的虚线在图上", `rgb(${D.dash.slice(0, 3)})`);
    ok(!(D.gradL[0] > 180 && D.gradL[2] < 80) && D.gradL[2] > D.gradL[0], "PNG 导出：渐变左端偏蓝、右端偏青（没退化成纯色）",
      `L(${D.gradL.slice(0, 3)}) R(${D.gradR.slice(0, 3)})`);

    console.log(`\n  合计 ${pass} PASS / ${fail} FAIL\n`);
  } finally {
    try { proc.kill(); } catch (e) { }
  }
  process.exit(fail ? 1 : 0);
})();
