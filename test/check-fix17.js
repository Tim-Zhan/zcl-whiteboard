/* 1.4.17 四项修复的回归（2026-11-02 用户报）
   ① 导出分辨率 20000 → 整幅全透明（Chromium 画布上限），PNG 图片"消失"
   ② 最细笔刷还是太粗
   ③ 滚轮缩放变化太快
   ④ 橡皮擦导入的 SVG 线条：一擦一整条没了（应像墨迹那样部分擦除）
   用法：node verify/check-fix17.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9551;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-fix17-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    /* ================= ① 导出 20000 分辨率 ================= */
    console.log("① 导出分辨率");
    const E = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goCanvas(); await wait(300); closePop();
      const ic = document.createElement("canvas"); ic.width = 1600; ic.height = 1200;
      const ix = ic.getContext("2d"); ix.fillStyle = "#e000e0"; ix.fillRect(0, 0, 1600, 1200);
      const url = ic.toDataURL("image/png");
      S.objs = []; S.bg = "#ffffff"; S.grid = "none"; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.boardId = null; S.expCrop = null;
      const pts = [];
      for (let k = 0; k < 120; k++) pts.push({ x: 150 + k * 6, y: 800 + Math.sin(k / 9) * 20, p: 0.6 });
      S.objs.push({ type: "image", x: 100, y: 100, w: 800, h: 600, dataUrl: url, z: 1 });
      S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 6, opacity: 1, pressureMode: true, z: 2 });
      S.objs.forEach(o => { if (o.type === "image") ensureImg(o); else computeStrokeBounds(o); });
      bumpScene(); drawNow();
      for (let i = 0; i < 60; i++) { if (!S.objs.some(o => o.type === "image" && !o.imgLoaded)) break; await wait(50); }
      await wait(200);
      const b = boundsAll();
      const c = renderPNGCanvas("all", 20000);
      const g = c.getContext("2d");
      const out = { w: c.width, h: c.height, area: c.width * c.height, clamped: S._expClamped || 0 };
      try {
        const sx = c.width / b.w, sy = c.height / b.h;
        const px = (wx, wy) => { const x = Math.round((wx - b.x) * sx), y = Math.round((wy - b.y) * sy); const d = g.getImageData(x, y, 1, 1).data; return [d[0], d[1], d[2], d[3]]; };
        out.img = px(500, 400);
        out.ink = px(500, 800);
        /* 1.4.28：留白只有 2px（旧版 20px），b.x+5 已经踩进内容里了 —— 直接读画布左上角像素。
           2px 留白 × s≈1.48 之后仍有 ~3 个像素，左上角一定是背景色。 */
        const d0 = g.getImageData(0, 0, 1, 1).data;
        out.bg = [d0[0], d0[1], d0[2], d0[3]];
      } catch (e) { out.err = String(e && e.message || e); }
      /* 16000 也要能正常出图（上限之内的对照） */
      const c2 = renderPNGCanvas("all", 16000);
      const g2 = c2.getContext("2d");
      try {
        const b2 = boundsAll(), sx = c2.width / b2.w, sy = c2.height / b2.h;
        const d = g2.getImageData(Math.round((500 - b2.x) * sx), Math.round((400 - b2.y) * sy), 1, 1).data;
        out.img16 = [d[0], d[1], d[2], d[3]];
      } catch (e) { }
      return out;
    });
    console.log(`  20000 请求 → 实际 ${E.w}×${E.h}（${(E.area / 1e6).toFixed(1)}M 像素），上限收敛=${E.clamped}，图片=${E.img}，墨迹=${E.ink}，底色=${E.bg}`);
    ok(E.area <= 200e6 * 1.05, "导出面积不超过画布上限（不会出全透明图）", (E.area / 1e6).toFixed(1) + "M");
    ok(E.w <= 16384 && E.h <= 16384, "单边不超过 16384", `${E.w}×${E.h}`);
    ok(E.img && E.img[3] === 255 && E.img[0] === 224 && E.img[1] === 0, "20000 请求下【图片】仍然画出来了（洋红 224,0,224）", String(E.img));
    ok(E.ink && E.ink[0] < 60 && E.ink[3] === 255, "20000 请求下墨迹仍在", String(E.ink));
    ok(E.bg && E.bg[0] > 240 && E.bg[3] === 255, "20000 请求下背景不透明", String(E.bg));
    ok(E.clamped > 0, "被收敛时记录了实际分辨率（供提示用户）", E.clamped + "px");
    ok(E.img16 && E.img16[0] === 224, "16000（上限之内）图片正常", String(E.img16));

    /* ================= ② 最细笔刷 ================= */
    console.log("② 最细笔刷");
    const P = await win.evaluate(() => {
      const before = S.width;
      setInkSize(SIZE_MIN, true);
      const minW = S.width;
      setInkSize(0.05, true);                 /* 低于下限 → 应被钳到 SIZE_MIN */
      const clamped = S.width;
      setInkSize(SIZE_PRESETS[SIZE_PRESETS.length - 1].w, true);
      const presetMin = S.width;
      setInkSize(before, true);
      /* 画一条 1.2mm 的横线，量它实际有几个像素厚 */
      S.objs = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.sel = [];
      const pts = []; for (let k = 0; k < 80; k++) pts.push({ x: 100 + k * 3, y: 200, p: 0.5 });
      const st = { type: "stroke", points: pts, color: "#1f1f1f", width: 1.2, opacity: 1, pressureMode: false, z: 2 };
      computeStrokeBounds(st); S.objs.push(st);
      bumpScene(); drawNow();
      const cvEl = document.getElementById("wb-canvas");
      const c2 = cvEl.getContext("2d");
      const D = window.devicePixelRatio || 1;
      const data = c2.getImageData(0, 0, cvEl.width, cvEl.height).data;
      const Wd = cvEl.width;
      let rows = 0;
      for (let y = 150; y < 250; y++) {
        const i = ((Math.round(y * D)) * Wd + Math.round(200 * D)) * 4;
        if (data[i] < 150 && data[i + 3] > 0) rows++;
      }
      return { SIZE_MIN, sizeMax: SIZE_MAX, minW, clamped, presetMin, presets: SIZE_PRESETS.map(p => p.w), rows, dots: SIZE_PRESETS.map(p => p.dot) };
    });
    console.log(`  SIZE_MIN=${P.SIZE_MIN} 档位=${P.presets.join("/")} 点=${P.dots.join("/")} 1.2mm 实测厚度=${P.rows}px`);
    ok(P.SIZE_MIN <= 0.5, "最细可调到 ≤0.5mm（原来 1.0mm）", P.SIZE_MIN + "mm");
    ok(P.presetMin <= 1.5, "最细【档位】≤1.5mm（原来 3mm）", P.presetMin + "mm");
    ok(Math.abs(P.clamped - P.SIZE_MIN) < 1e-6, "低于下限自动钳到 SIZE_MIN", P.clamped);
    ok(P.dots.join("/") === "18/14/10/6", "官方面板点尺寸不变（18/14/10/6）", P.dots.join("/"));
    ok(P.rows >= 1 && P.rows <= 4, "1.2mm 笔实际只有 1~4px 粗", P.rows + "px");

    /* ================= ③ 滚轮缩放速度 ================= */
    console.log("③ 滚轮缩放");
    const Z = await win.evaluate(() => { S.zoom = 1; S.pan = { x: 0, y: 0 }; updateZoomLabel(); return { base: S.zoom, inertia: S.zoomInertiaOn !== false }; });
    await win.mouse.move(600, 400);
    await win.mouse.wheel(0, -100);
    await sleep(420);
    const z1 = await win.evaluate(() => S.zoom);
    await win.mouse.wheel(0, -100);
    await sleep(420);
    const z2 = await win.evaluate(() => S.zoom);
    /* 触控板小 delta（12）不应和鼠标一格一样猛 */
    await win.evaluate(() => { S.zoom = 1; S.pan = { x: 0, y: 0 }; });
    await win.mouse.wheel(0, -12);
    await sleep(420);
    const zt = await win.evaluate(() => S.zoom);
    console.log(`  一格滚轮：1 → ${z1.toFixed(3)} → ${z2.toFixed(3)}；小 delta(12)：1 → ${zt.toFixed(3)}`);
    ok(z1 > 1.02 && z1 < 1.13, "一格滚轮放大 ~1.07 倍（原来 ~1.26）", z1.toFixed(3));
    ok(z2 < 1.20, "两格滚轮 < 1.20（不会一下放大半个视图）", z2.toFixed(3));
    ok(zt < z1 - 0.005, "触控板小 delta 的步进明显小于鼠标一格", zt.toFixed(3) + " < " + z1.toFixed(3));

    /* ================= ④ 擦除导入的 SVG（1.4.16 口径） ================= */
    console.log("④ 擦除导入 SVG（1.4.68：按几何判线/面）");
    const R = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goCanvas(); await wait(200); closePop();
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 400" width="600" height="400">
  <path d="M20 60 L580 60" stroke="#101010" stroke-width="6"/>
  <path d="M20 140 L580 140" stroke="#c00000" stroke-width="6" fill="none"/>
  <rect x="150" y="240" width="300" height="120" fill="#12a150"/>
</svg>`;
      const r0 = await wbSvg.toObjects(svg, { zBase: 1, maxSide: 2048, pxPerUnit: 1 });
      S.objs = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.sel = []; S.bg = "#ffffff"; S.grid = "none";
      (r0.objs || []).forEach(o => S.objs.push(o));
      bumpScene(); drawNow();
      const n0 = S.objs.length, paths0 = S.objs.filter(o => o.type === "svgpath").length;
      const shot = () => {
        const cvEl = document.getElementById("wb-canvas");
        const c2 = cvEl.getContext("2d");
        const D = window.devicePixelRatio || 1;
        const d = c2.getImageData(0, 0, cvEl.width, cvEl.height).data;
        const W = cvEl.width;
        return (x, y) => { const i = (Math.round(y * D) * W + Math.round(x * D)) * 4; return [d[i], d[i + 1], d[i + 2], d[i + 3]]; };
      };
      const st = () => ({ n: S.objs.length, paths: S.objs.filter(o => o.type === "svgpath").length });

      /* 1) 没写 fill 属性的 path：computed fill = rgb(0,0,0) → 1.4.16 视为"填充图形"，整对象删除 */
      eraseLive([{ x: 290, y: 60 }, { x: 310, y: 60 }], 8, false, null, false);
      drawNow();
      const afterBlack = st();
      let at = shot();
      const blackPx = { l: at(60, 60), m: at(300, 60), r: at(560, 60) };

      /* 2) fill="none" 的线条：按橡皮扫过的区间切分，两侧保留 */
      eraseLive([{ x: 290, y: 140 }, { x: 310, y: 140 }], 8, false, null, false);
      drawNow();
      const afterRed = st();
      at = shot();
      const redPx = { l: at(60, 140), m: at(300, 140), r: at(560, 140) };

      /* 3) 实心色块：1.4.16 口径 = 整对象删除 */
      eraseLive([{ x: 300, y: 300 }, { x: 310, y: 300 }], 8, false, null, false);
      drawNow();
      at = shot();
      const afterRect = st();
      return {
        n0, paths0, afterBlack, blackPx, afterRed, redPx, afterRect,
        greens: S.objs.filter(o => o.fill === "rgb(18, 161, 80)").length,
        rectHole: at(300, 300), rectStillLive: at(200, 300),
      };
    });
    console.log(`  导入 ${R.n0} 个对象（path ${R.paths0}）；擦黑线后 ${R.afterBlack.n}/${R.afterBlack.paths}；` +
      `擦红线后 ${R.afterRed.n}/${R.afterRed.paths}；擦色块后 ${R.afterRect.n}（绿块剩 ${R.greens}）`);
    /* 1.4.72：SVG 擦除判据按用户要求回滚到 1.4.67（看 fill 字符串，不看几何）。
       没写 fill 的 `<path>` / `<line>` / `<polyline>` 计算样式是 rgb(0,0,0)，
       于是被判成"填充图形" → 整条删除。这是回滚后**已知且被接受**的取舍，
       本节把它钉成契约（想再改回几何判面，必须先改这条断言）。 */
    ok(R.afterBlack.paths === R.paths0 - 1,
      "无 fill 属性的线整条删除（1.4.67 回滚口径）", `${R.paths0} → ${R.afterBlack.paths}`);
    ok(R.blackPx.m[0] > 200 && R.blackPx.l[0] > 200 && R.blackPx.r[0] > 200,
      "黑线：整条消失（回滚后行为，中/左/右均无墨）",
      `中 ${R.blackPx.m[0]} / 左 ${R.blackPx.l[0]} / 右 ${R.blackPx.r[0]}`);
    ok(R.afterRed.paths > R.afterBlack.paths, "fill=none 的线条按橡皮区间切成两段", `${R.afterBlack.paths} → ${R.afterRed.paths}`);
    ok(R.redPx.l[0] > 120 && R.redPx.l[1] < 90 && R.redPx.r[0] > 120, "线条两侧（没擦到）仍保留", `${R.redPx.l}/${R.redPx.r}`);
    ok(R.redPx.m[0] > 200, "线条被擦到的中段确实消失了", String(R.redPx.m));
    /* 1.4.72 回滚：实心色块（有面的图形）恢复整对象删除 —— 与 1.4.16/1.4.67 同口径。 */
    ok(R.greens === 0, "实心色块整对象删除（1.4.67 口径）", "绿块剩 " + R.greens);
    ok(R.rectHole[0] > 200, "色块删除后原处是背景色", String(R.rectHole));
    ok(R.rectStillLive[0] > 200 && R.rectStillLive[1] > 200,
      "色块整体消失，不留残片（整对象删除）", String(R.rectStillLive));

    /* 4) 真机鼠标：橡皮横穿 fill=none 的红线 */
    const D2 = await win.evaluate(() => {
      const r = document.getElementById("wb-canvas").getBoundingClientRect();
      return { x: r.left, y: r.top, n: S.objs.length };
    });
    await win.evaluate(() => { setTool("eraser"); S.eraserR = 6; S.eraserWidth = 6; });
    await win.mouse.move(D2.x + 400, D2.y + 110);
    await win.mouse.down();
    for (let y = 112; y <= 170; y += 7) { await win.mouse.move(D2.x + 400, D2.y + y); await sleep(18); }
    await win.mouse.up();
    await sleep(350);
    const D3 = await win.evaluate(() => {
      const cvEl = document.getElementById("wb-canvas");
      const c2 = cvEl.getContext("2d");
      const D = window.devicePixelRatio || 1;
      const data = c2.getImageData(0, 0, cvEl.width, cvEl.height).data;
      const W = cvEl.width;
      const at = (wx, wy) => { const i = (Math.round(wy * D) * W + Math.round(wx * D)) * 4; return [data[i], data[i + 1], data[i + 2]]; };
      return { n: S.objs.length, cut: at(400, 140), left: at(120, 140), right: at(520, 140) };
    });
    console.log(`  真机擦后：对象 ${D2.n} → ${D3.n}，擦点 ${D3.cut}，左 ${D3.left}，右 ${D3.right}`);
    ok(D3.cut[0] > 200, "真机拖动擦过的地方确实断开（变白）", String(D3.cut));
    ok(D3.left[0] > 120 && D3.right[0] > 120, "真机拖动后两侧线条仍在（不是整条消失）", `${D3.left[0]}/${D3.right[0]}`);
    ok(D3.n >= D2.n, "真机拖动后对象数不减少（线条被切成多段而非删除）", `${D2.n} → ${D3.n}`);

    console.log(`\n  合计 ${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})();
