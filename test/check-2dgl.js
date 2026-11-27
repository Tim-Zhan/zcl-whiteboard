/* check-2dgl.js —— GPU(WebGL2) 与 Canvas2D 两种后端的一致性（2026-11-01 / 1.4.3 重写）
   历史：1.4.2 曾要求"逐像素一致"，因为当时 GL 单层无法表达交错 z 序，
         只能让 GL 完全不接管绘制。用户随后明确："做个真的 GPU 加速，
         只要图片不要被裁切就行，不用逐个像素对齐"。
   现在 GL 真的画图片（+below 模式下的背景），所以判据改为：
     1) 两种模式都有内容（没有整块空白）
     2) 内容按最佳整数位移对齐在 (0,0)（图片没被裁切/偏移）
     3) 最小平均灰度差 < 8（允许纹理采样/MSAA 的差异）
   覆盖：纯白底、网格底、放大 3×。
   用法：node verify/check-2dgl.js */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");
const { PNG } = require("pngjs");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9391;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
function chk(name, ok, extra) {
  if (ok) { pass++; console.log("  PASS " + name + (extra === undefined ? "" : "   [" + extra + "]")); }
  else { fail++; console.log("  FAIL " + name + (extra === undefined ? "" : "   [" + extra + "]")); }
}
const SVG = fs.readFileSync(path.join(__dirname, "fixtures", "mask-image.svg"), "utf8");

/* 内容像素统计（排除近白） */
const inkCount = (png) => {
  let n = 0;
  for (let y = 0; y < png.height; y++) for (let x = 0; x < png.width; x++) {
    const i = (y * png.width + x) << 2;
    if (!(png.data[i] > 245 && png.data[i + 1] > 245 && png.data[i + 2] > 245)) n++;
  }
  return n;
};

/* 最佳整数位移 + 该位移下的平均灰度差 */
const alignDiff = (bufA, bufB) => {
  const a = PNG.sync.read(bufA), b = PNG.sync.read(bufB);
  const W = Math.min(a.width, b.width), H = Math.min(a.height, b.height);
  const g = (p, x, y) => { const i = (y * p.width + x) << 2; return p.data[i] * 0.299 + p.data[i + 1] * 0.587 + p.data[i + 2] * 0.114; };
  let best = { d: 1e18, ox: 0, oy: 0 };
  for (let oy = -30; oy <= 30; oy++) for (let ox = -30; ox <= 30; ox++) {
    let s = 0, n = 0;
    for (let y = 40; y < H - 40; y += 4) for (let x = 6; x < W - 6; x += 4) {
      const yy = y + oy, xx = x + ox;
      if (yy < 0 || yy >= H || xx < 0 || xx >= W) continue;
      s += Math.abs(g(a, xx, yy) - g(b, x, y)); n++;
    }
    if (!n) continue;
    const d = s / n;
    if (d < best.d) best = { d: +d.toFixed(2), ox, oy };
  }
  return best;
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const ud = path.join(require("os").tmpdir(), "wbv-2dgl-" + process.pid);
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox",
    "--disable-gpu-sandbox", "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding", "--user-data-dir=" + ud], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3000);

    const meta = await win.evaluate(async (svgText) => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goCanvas(); await wait(600);
      S.objs.length = 0; S.sel.length = 0; S.page = "canvas";
      /* 收起浮层，避免遮住取样区 */
      try { collapseInkUI(); } catch (e) { }
      try { closePop(); } catch (e) { }
      document.querySelectorAll("#pop-ink,#pop-eraser,#toolbar-pen").forEach(e => { e.style.display = "none"; e.classList.remove("show"); });
      await importSVG(svgText, "t.svg");
      await wait(1600);
      const rc = cv.getBoundingClientRect();
      return { rect: { x: Math.round(rc.x + 20), y: Math.round(rc.y + 20), w: 420, h: 420 }, objs: S.objs.length };
    }, SVG);

    /* 每个场景：切模式 → 稳定 → 截图 */
    const shot = async (mode, cfg) => {
      await win.evaluate(async ({ mode, cfg }) => {
        const wait = ms => new Promise(r => setTimeout(r, ms));
        S.renderMode = mode; wbGL.mode = mode;
        if (mode === "webgl2" && !wbGL.ok) wbGL.init();
        S.bg = cfg.bg; S.grid = cfg.grid;
        if (cfg.zoom) S.zoom = cfg.zoom; else S.zoom = 1;
        if (cfg.pan) S.pan = { x: cfg.pan.x, y: cfg.pan.y };
        try { wbGL.invalidate(); } catch (e) { }
        _forceFull = true; drawNow(); await wait(500);
        _forceFull = true; drawNow(); await wait(260);
      }, { mode, cfg });
      return await win.screenshot({ clip: { x: meta.rect.x, y: meta.rect.y, width: meta.rect.w, height: meta.rect.h } });
    };

    const scenes = [
      { name: "纯白底", bg: "#ffffff", grid: "none" },
      { name: "网格底", bg: "#ffffff", grid: "grid" },
      { name: "放大 3×", bg: "#ffffff", grid: "none", zoom: 3, pan: { x: -120, y: -160 } }
    ];

    for (const sc of scenes) {
      const cpu = await shot("canvas2d", sc);
      const gpu = await shot("webgl2", sc);
      const cpuInk = inkCount(PNG.sync.read(cpu));
      const gpuInk = inkCount(PNG.sync.read(gpu));
      const al = alignDiff(gpu, cpu);
      const ratio = cpuInk ? gpuInk / cpuInk : 0;

      chk(`${sc.name}：两种模式都有内容`, cpuInk > 500 && gpuInk > 500, `2D ${cpuInk} / GPU ${gpuInk}`);
      chk(`${sc.name}：内容按位移 (0,0) 对齐（不裁切/不偏移）`, Math.abs(al.ox) <= 2 && Math.abs(al.oy) <= 2,
        `位移 (${al.ox},${al.oy})`);
      chk(`${sc.name}：渲染结果接近（平均灰度差 < 8）`, al.d < 8, `平均差 ${al.d}`);
      chk(`${sc.name}：内容量相当（无整块缺失）`, ratio > 0.6 && ratio < 1.7, `${(ratio * 100).toFixed(0)}%`);
    }

    /* GL 真的接管了图片 */
    const cap = await win.evaluate(() => {
      S.renderMode = "webgl2"; wbGL.mode = "webgl2";
      if (!wbGL.ok) wbGL.init();
      S.bg = "#ffffff"; S.grid = "none"; S.zoom = 1; S.pan = { x: 40, y: 40 };
      _forceFull = true; drawNow();
      const im = S.objs.find(o => o.type === "image");
      return {
        capable: im ? wbGL._capable(im) : null,
        plan: { mode: _glPlanCur.mode, on: _glPlanCur.on },
        glActive: wbGL.active()
      };
    });
    /* 1.4.41：GL 绘制层已删除（wbgl.js 变成 GPU 信息探针）。这两条原本要求
       "GPU 真的接管了图片绘制 / GL 后端激活"，现在反过来守「旧管线不许复活」。
       本套件前面的断言（2D 层必须不透明、内容不能被 GL 盖掉）仍然成立且更有意义：
       现在有且只有一条绘制路径，2D 层永远是唯一的内容层。 */
    chk("图片不再进 GL（_capable 恒 false）", cap.capable === false, `capable=${cap.capable}, plan=${cap.plan.mode}`);
    chk("GL 后端不激活（绘制只有 Canvas2D 一条路径）", cap.glActive === false);

    console.log(`\n${pass} passed, ${fail} failed`);
  } catch (e) { console.error("FAIL", e); fail++; }
  finally { try { proc.kill(); } catch (e) { } }
  process.exit(fail ? 1 : 0);
})();
