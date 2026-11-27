/* 批5 渲染验证 v2：直接以 --remote-debugging-port 启动 Electron，用 CDP 连接。
   对比 GPU(WebGL2) / 2D 两种模式的边缘过渡像素（抗锯齿的直接证据）。 */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");
const { PNG } = require("pngjs");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9333;

const sleep = ms => new Promise(r => setTimeout(r, ms));

function analyze(buf) {
  const png = PNG.sync.read(buf);
  let bg = 0, ink = 0, mid = 0;
  const total = png.width * png.height;
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      const i = (png.width * y + x) << 2;
      const v = Math.round(0.299 * png.data[i] + 0.587 * png.data[i + 1] + 0.114 * png.data[i + 2]);
      if (v >= 245) bg++; else if (v <= 60) ink++; else mid++;
    }
  }
  return { w: png.width, h: png.height, bg, ink, mid, midPct: +(mid / total * 100).toFixed(3) };
}

async function waitCDP() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (r.ok) return await r.json();
    } catch (e) {}
    await sleep(400);
  }
  throw new Error("CDP 端口未就绪");
}

async function render(win, mode) {
  const r = await win.evaluate((m) => {
    /* CDP 下窗口不参与布局，getBoundingClientRect 恒为 0 → 直接给定画布尺寸 */
    const D = window.devicePixelRatio || 1;
    dpr = D;
    cvW = 1200; cvH = 800;
    cv.width = Math.round(cvW * D); cv.height = Math.round(cvH * D);
    cv.style.width = cvW + "px"; cv.style.height = cvH + "px";
    ctx.setTransform(D, 0, 0, D, 0, 0);
    if (m === "gpu") { wbGL.mode = "webgl2"; if (!wbGL.ok) wbGL.init(); wbGL.resize(); }
    else { wbGL.mode = "canvas2d"; }
    S.zoom = 1; S.pan = { x: 0, y: 0 };
    S.objs.length = 0; S.sel.length = 0;
    const lpts = [];
    for (let i = 0; i < 40; i++) lpts.push({ x: 140 + i * 9, y: 460 });
    S.objs.push({ type: "stroke", points: lpts, width: 8, color: "#1f1f1f", opacity: 1, z: 2 });
    let err = null;
    try { draw(); } catch (e) { err = e.message; }
    const st = {
      objs: S.objs.length, active: wbGL.active(),
      segs: wbGL._lastSegs ? wbGL._lastSegs.map(s => s.kind + ":" + s.count) : null,
      verts: wbGL._frameVerts ? wbGL._frameVerts.length : -1,
      glErr: (wbGL.gl ? wbGL.gl.getError() : -1),
      cv: wbGL.cv ? [wbGL.cv.width, wbGL.cv.height] : null,
      drawErr: err
    };
    if (wbGL.gl) {
      const gl = wbGL.gl, w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
      const px = new Uint8Array(4 * w * h);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      let dark = 0, mid = 0, light = 0;
      for (let i = 0; i < px.length; i += 4) {
        const v = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
        if (v < 60) dark++; else if (v > 240) light++; else mid++;
      }
      st.glPixels = { w, h, dark, mid, light, midPct: +(mid / (w * h) * 100).toFixed(3) };
      /* 垂直剖面：x=300 穿过 y=460 的直线笔画（GL 原点在左下，需翻转 y） */
      const prof = [];
      const DP = window.devicePixelRatio || 1;
      for (let y = Math.round(450 * DP); y <= Math.round(470 * DP); y++) {
        const gy = h - 1 - y;
        const i = (gy * w + Math.round(300 * DP)) * 4;
        prof.push(Math.round(0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]));
      }
      st.glPixels.profile = prof;
      st.profile = prof;
    }
    return st;
  }, mode);
  await sleep(300);
  return { state: r, png: await win.screenshot() };
}

/* 2D 层像素分析（同一批图形、同一坐标系，才可比） */
async function render2D(win) {
  const r = await win.evaluate(() => {
    const D = window.devicePixelRatio || 1;
    dpr = D;
    cvW = 1200; cvH = 800;
    cv.width = Math.round(cvW * D); cv.height = Math.round(cvH * D);
    cv.style.width = cvW + "px"; cv.style.height = cvH + "px";
    ctx.setTransform(D, 0, 0, D, 0, 0);
    wbGL.mode = "canvas2d";
    S.zoom = 1; S.pan = { x: 0, y: 0 };
    S.objs.length = 0; S.sel.length = 0;
    const lpts = [];
    for (let i = 0; i < 40; i++) lpts.push({ x: 140 + i * 9, y: 460 });
    S.objs.push({ type: "stroke", points: lpts, width: 8, color: "#1f1f1f", opacity: 1, z: 2 });
    draw();
    const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
    let dark = 0, mid = 0, light = 0;
    for (let i = 0; i < d.length; i += 4) {
      const v = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      if (v < 60) dark++; else if (v > 240) light++; else mid++;
    }
    return { w: cvW, h: cvH, dark, mid, light, midPct: +(mid / (cv.width * cv.height) * 100).toFixed(3),
             profile: (() => { const p = []; const DP = window.devicePixelRatio || 1;
               for (let y = Math.round(450 * DP); y <= Math.round(470 * DP); y++) {
                 const i = (y * cv.width + Math.round(300 * DP)) * 4;
                 p.push(Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]));
               } return p; })() };
  });
  await sleep(300);
  return r;
}

(async () => {
  /* 环境里预设了 ELECTRON_RUN_AS_NODE=1（会把 electron.exe 降级成 node 跑），必须剔除 */
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`,
    "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(__dirname, "userdata")], { stdio: "ignore", env });
  let ok = false;
  try {
    const ver = await waitCDP();
    console.log("CDP 就绪:", ver.Browser);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    let win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    if (!win) { await sleep(1500); win = ctx.pages()[0]; }
    console.log("页面:", win.url().split("/").pop());
    await win.waitForLoadState("domcontentloaded");
    await sleep(1800);

    const info = await win.evaluate(() => ({
      ok: wbGL.ok, mode: wbGL.mode,
      antialias: wbGL.gl ? wbGL.gl.getContextAttributes().antialias : null,
      samples: wbGL.gl ? wbGL.gl.getParameter(wbGL.gl.SAMPLES) : null,
      renderer: wbGL.rendererName(),
      dpr: window.devicePixelRatio,
      err: wbGL.gl ? wbGL.gl.getError() : null
    }));
    console.log("GL 环境:", JSON.stringify(info));

    const g = await render(win, "gpu");
    fs.writeFileSync(path.join(__dirname, "shot-gpu.png"), g.png);
    console.log("GPU 批次:", JSON.stringify(g.state.segs), "顶点:", g.state.verts);
    const a1 = g.state.glPixels;

    const a2 = await render2D(win);

    /* 1.4.41 已删除 GL 绘制层（wbgl.js 只剩 probe），这里拿不到 GL 帧缓冲。
       本脚本是【诊断脚本】而不是守卫：GL 不存在时直接说明并跳过比对，
       退出码必须是 0（否则全量回归的"失败套件"里会一直挂着一个已失效的前提）。 */
    if (!a1) {
      console.log("\nGL 绘制层已删除（1.4.41），本脚本的 GPU/2D 对照不再适用 —— 跳过。");
      console.log("2D(canvas)  像素:", JSON.stringify(a2));
      console.log("\n__WB_RESULT__ pass=0 fail=0 (skipped: no-gl)");
      process.exit(0);
    }

    console.log("\nGPU(WebGL2) 像素:", JSON.stringify(a1));
    console.log("2D(canvas)  像素:", JSON.stringify(a2));
    const ratio = a1.midPct / Math.max(a2.midPct, 1e-9);
    console.log("\n过渡像素占比   GPU=" + a1.midPct + "%   2D=" + a2.midPct + "%   比值=" + ratio.toFixed(2));
    console.log("暗像素(笔迹)   GPU=" + a1.dark + "   2D=" + a2.dark);
    console.log(ratio > 0.6 ? "→ 边缘抗锯齿有效（与 2D 同量级）" : (ratio > 0.25 ? "→ 有羽化但弱于 2D" : "→ 仍偏硬，需要加强"));
    console.log("\n垂直剖面 x=300（0=黑 255=白）:");
    console.log("  GPU:", a1.profile.join(","));
    console.log("  2D :", a2.profile.join(","));

    /* ---- 性能：100 条笔画，连续 60 帧平移，测纯 CPU 侧 draw 耗时 ---- */
    const perf = await win.evaluate(() => {
      const D = window.devicePixelRatio || 1;
      cvW = 1200; cvH = 800;
      cv.width = Math.round(cvW * D); cv.height = Math.round(cvH * D);
      ctx.setTransform(D, 0, 0, D, 0, 0);
      S.objs.length = 0; S.sel.length = 0;
      for (let k = 0; k < 100; k++) {
        const p = [];
        for (let i = 0; i < 40; i++) p.push({ x: 40 + (k % 10) * 110 + i * 2, y: 60 + Math.floor(k / 10) * 70 + Math.sin(i / 3) * 12 });
        S.objs.push({ type: "stroke", points: p, width: 5 + (k % 4), color: "#1f1f1f", opacity: 1, z: k });
      }
      const bench = (fn) => { fn(); const t0 = performance.now(); for (let i = 0; i < 60; i++) { S.pan.x += 1; fn(); } return (performance.now() - t0) / 60; };
      wbGL.mode = "webgl2"; if (!wbGL.ok) wbGL.init(); wbGL.resize();
      const gpuMs = bench(() => draw());
      wbGL.mode = "canvas2d";
      const c2dMs = bench(() => draw());
      wbGL.mode = "webgl2";
      return { gpuMs: +gpuMs.toFixed(3), c2dMs: +c2dMs.toFixed(3), objs: S.objs.length, diag: wbGL.diag() };
    });
    console.log("\n[性能] 100 条笔画 × 60 帧平移（纯 CPU 侧 draw 耗时）");
    console.log("  GPU(WebGL2) : " + perf.gpuMs + " ms/帧");
    console.log("  2D(canvas)  : " + perf.c2dMs + " ms/帧");
    console.log("  诊断: " + perf.diag);
    ok = true;
  } catch (e) {
    console.error("验证失败:", e.message);
  } finally {
    try { proc.kill(); } catch (e) {}
    setTimeout(() => process.exit(ok ? 0 : 1), 300);
  }
})();
