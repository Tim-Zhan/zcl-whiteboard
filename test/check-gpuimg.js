/* check-gpuimg.js —— 图片完整渲染的回归（1.4.41 起 GL 已删除，判据整体反转）
   历史：2026-11-01 用户要"真的 GPU 加速，只要图片不要被裁切"，
         于是这套脚本原本守的是"GL 帧缓冲里真的有图片、且与 2D 层对齐"。
   1.4.41 把 WebGL 绘制管线整个删掉（wbgl.js 1263→76 行，只剩 GPU 型号探针）。
   需求反转时先问"这套测试在守什么"：它真正守的不是 GL，而是
   【图片完整可见、不被裁切、不偏移、不发虚】。
   所以判据改成：即使调用方显式请求 webgl2（老脚本、老 localStorage 都还会这么干），
   渲染也只有 Canvas2D 一条路径，且两次渲染必须逐像素一致 —— 这比原来的
   "位移 ≤2px、平均差 <8"更强（同一路径应当差 0）。
   现在的判据：
   1. 请求 webgl2 后 GL 仍不接管：active() 恒 false、wbGL.cv 恒 null、_glPlanCur.on 恒 false
   2. 图片完整可见：内容像素量与包围盒与 canvas2d 模式完全一致（不裁切、不偏移）
   3. 图片区域在主画布上【不透明】（图片由 2D 层自己画，不是靠底下另有一层）
   4. gl-canvas 元素不参与合成（display:none 且后备缓冲 0×0）
*/
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");
const { PNG } = require("pngjs");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9468;
const sleep = ms => new Promise(r => setTimeout(r, ms));

let PASS = 0, FAIL = 0;
const chk = (n, ok, ex) => { if (ok) { PASS++; console.log("  PASS " + n + (ex ? "  [" + ex + "]" : "")); } else { FAIL++; console.log("  FAIL " + n + (ex ? "  [" + ex + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-gpuimg-" + process.pid)], { stdio: "ignore", env });
  try {
    for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) break; } catch (e) { } await sleep(400); }
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3000);

    const svg = fs.readFileSync(path.join(__dirname, "fixtures", "mask-image.svg"), "utf8");

    const r = await win.evaluate(async (svgText) => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goCanvas(); await wait(600);
      /* 收起所有浮层面板：笔刷面板会盖住画布，截图取样会误判成"图片内容" */
      try { collapseInkUI(); } catch (e) { }
      try { closePop(); } catch (e) { }
      document.querySelectorAll("#pop-ink,#pop-eraser,#pop-sel,#toolbar-pen").forEach(e => { e.style.display = "none"; e.classList.remove("show"); });
      const D = window.devicePixelRatio || 1;
      cvW = 1000; cvH = 900;
      cv.width = Math.round(cvW * D); cv.height = Math.round(cvH * D);
      cv.style.width = cvW + "px"; cv.style.height = cvH + "px";

      /* 显式请求"走 GPU"：1.4.41 之后这条请求必须被无视。
         连 init() 一起调 —— 老脚本就是这么干的，它不许把绘制层抢回来。 */
      S.renderMode = "webgl2"; wbGL.mode = "webgl2";
      try { wbGL.init(); } catch (e) { }
      try { wbGL.invalidate(); } catch (e) { }

      S.objs.length = 0; S.sel.length = 0; S.page = "canvas";
      S.bg = "#fff"; S.grid = "none"; S.zoom = 1; S.pan = { x: 0, y: 0 };

      const res = await wbSvg.toObjects(svgText, { zBase: Date.now(), maxSide: 2048, pxPerUnit: Math.max(1, D) });
      res.objs.forEach(o => { if (o.type === "image") { o.protected = true; try { ensureImg(o); } catch (e) { } } });
      S.objs.push.apply(S.objs, res.objs);
      await wait(2200);

      const out = {};
      const img = S.objs.find(o => o.type === "image");
      out.hasImg = !!img;
      if (!img) return out;
      out.imgBox = { x: +img.x.toFixed(1), y: +img.y.toFixed(1), w: +img.w.toFixed(1), h: +img.h.toFixed(1) };
      out.imgZ = img.z;
      out.srcRect = img.srcRect || null;
      out.imgNat = img.img ? [img.img.naturalWidth, img.img.naturalHeight] : null;
      out.thumb = img.thumb ? [img.thumb.width, img.thumb.height] : null;
      out.thumbReady = !!img.thumbReady;
      const otherZ = S.objs.filter(o => o.type !== "image").map(o => o.z == null ? 0 : o.z);
      out.minOtherZ = Math.min.apply(null, otherZ);

      /* 让图片居中显示，便于取样 */
      S.pan = { x: 200 - img.x, y: 120 - img.y };
      _forceFull = true; draw(); await wait(600);

      out.plan = { mode: _glPlanCur.mode, on: _glPlanCur.on };
      out.glImgOn = !!wbGL._imgOn;
      out.glBgOn = !!wbGL._bgOn;
      out.glCvNull = (wbGL.cv === null || wbGL.cv === undefined);
      const _gcv = document.getElementById("gl-canvas");
      out.glElDisplay = _gcv ? getComputedStyle(_gcv).display : "no-el";
      out.glElAttr = _gcv ? [_gcv.width, _gcv.height] : null;
      out.glDisplay = wbGL.cv ? getComputedStyle(wbGL.cv).display : "no-cv";
      out.glZ = wbGL.cv ? getComputedStyle(wbGL.cv).zIndex : "-";
      out.glActive = wbGL.active();
      /* wbGL.cv 现在是 null（没有绘图上下文 = 没有后备缓冲），rr 必须能接 null */
      const rr=(e)=>{ if(!e)return null; const q=e.getBoundingClientRect();
        return {x:+q.x.toFixed(1),y:+q.y.toFixed(1),w:+q.width.toFixed(1),h:+q.height.toFixed(1)};};
      out.rects={wb:rr(cv),gl:rr(wbGL.cv),wbStyle:[cv.style.width,cv.style.height],
        glStyle:wbGL.cv?[wbGL.cv.style.width,wbGL.cv.style.height]:null,
        wbAttr:[cv.width,cv.height],glAttr:wbGL.cv?[wbGL.cv.width,wbGL.cv.height]:null};

      /* 屏幕坐标（截图取样用）。取合成结果（整窗截图）来判"图片是否完整可见"。 */
      const rc = cv.getBoundingClientRect();
      out.imgScreen = {
        x: rc.x + (img.x * S.zoom + S.pan.x),
        y: rc.y + (img.y * S.zoom + S.pan.y),
        w: img.w * S.zoom,
        h: img.h * S.zoom
      };

      /* 2D 层在图片区域是否透明（below 模式必须透明，否则盖住 GL） */
      const d2 = ctx.getImageData(0, 0, cv.width, cv.height).data;
      const px = Math.round((img.x * S.zoom + S.pan.x) * D) + Math.round(img.w * S.zoom * D / 2);
      const py = Math.round((img.y * S.zoom + S.pan.y) * D) + Math.round(img.h * S.zoom * D / 2);
      const ci = (Math.min(cv.height - 1, py) * cv.width + Math.min(cv.width - 1, px)) << 2;
      out.canvas2dAlphaAtImgCenter = d2[ci + 3];
      out.canvas2dRGBAtImgCenter = [d2[ci], d2[ci + 1], d2[ci + 2]];

      const probe2D = [];
      const corners = [[0.08, 0.08], [0.92, 0.08], [0.08, 0.92], [0.92, 0.92], [0.5, 0.5]];
      for (const c of corners) {
        const qx = Math.round((img.x * S.zoom + S.pan.x + img.w * S.zoom * c[0]) * D);
        const qy = Math.round((img.y * S.zoom + S.pan.y + img.h * S.zoom * c[1]) * D);
        if (qx < 0 || qy < 0 || qx >= cv.width || qy >= cv.height) { probe2D.push(-1); continue; }
        probe2D.push(d2[((qy * cv.width + qx) << 2) + 3]);
      }
      out.alphaCorners = probe2D;

      return out;
    }, svg);

    /* ---- 截图：请求 webgl2（实际仍走 Canvas2D） ---- */
    const clip = {
      x: Math.max(0, Math.round(r.imgScreen.x)),
      y: Math.max(0, Math.round(r.imgScreen.y)),
      width: Math.max(20, Math.round(Math.min(r.imgScreen.w, 900))),
      height: Math.max(20, Math.round(Math.min(r.imgScreen.h, 900)))
    };
    const glShot = await win.screenshot({ clip });

    /* ---- 切到 canvas2d 截图做对照 ---- */
    const after = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      S.renderMode = "canvas2d"; wbGL.mode = "canvas2d";
      _forceFull = true; draw(); await wait(600);
      const _g = document.getElementById("gl-canvas");
      return { plan: { mode: _glPlanCur.mode, on: _glPlanCur.on },
        glDisplay: wbGL.cv ? getComputedStyle(wbGL.cv).display : "-",
        glElDisplay: _g ? getComputedStyle(_g).display : "no-el" };
    });
    const cpuShot = await win.screenshot({ clip });

    /* ---- 分析两张截图 ---- */
    const analyze = (buf) => {
      const png = PNG.sync.read(buf);
      let nonWhite = 0, x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
      for (let y = 0; y < png.height; y++) for (let x = 0; x < png.width; x++) {
        const i = (y * png.width + x) << 2;
        const rr = png.data[i], gg = png.data[i + 1], bb = png.data[i + 2];
        if (!(rr > 245 && gg > 245 && bb > 245)) {
          nonWhite++;
          if (x < x0) x0 = x; if (x > x1) x1 = x;
          if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
      }
      return { w: png.width, h: png.height, nonWhite, box: nonWhite ? { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 } : null };
    };
    require("fs").writeFileSync("_glimg.png", glShot);
    const glA = analyze(glShot);
    require("fs").writeFileSync("_cpuimg.png", cpuShot);
    const cpuA = analyze(cpuShot);

    /* ---- 位移搜索 + 平均差：比"非白包围盒"稳得多 ----
       包围盒依赖"纯白 <245"这种阈值，而 GL 纹理采样出来的白常常是 254/253，
       会被判成内容（或反过来），导致假偏移。这里直接找最佳整数位移，
       再看最小平均灰度差 —— 位移 (0,0) 且平均差小 = 同一张图、同位置、没裁切。 */
    const alignDiff = (bufA, bufB) => {
      const a = PNG.sync.read(bufA), b = PNG.sync.read(bufB);
      const W = Math.min(a.width, b.width), H = Math.min(a.height, b.height);
      const g = (p, x, y) => { const i = (y * p.width + x) << 2; return p.data[i] * 0.299 + p.data[i + 1] * 0.587 + p.data[i + 2] * 0.114; };
      let best = { d: 1e18, ox: 0, oy: 0 };
      for (let oy = -40; oy <= 40; oy++) for (let ox = -20; ox <= 20; ox++) {
        let s = 0, n = 0;
        for (let y = 60; y < H - 60; y += 3) for (let x = 8; x < W - 8; x += 3) {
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
    const al = alignDiff(glShot, cpuShot);
    console.log("[对齐]", JSON.stringify(al));

    console.log("\n[状态]", JSON.stringify({
      plan: r.plan, glActive: r.glActive, glCvNull: r.glCvNull,
      glElDisplay: r.glElDisplay, glElAttr: r.glElAttr, glDisplay: r.glDisplay, glZ: r.glZ,
      glImgOn: r.glImgOn, glBgOn: r.glBgOn,
      imgBox: r.imgBox, imgZ: r.imgZ, minOtherZ: r.minOtherZ, imgScreen: r.imgScreen, rects: r.rects
    }, null, 1));
    console.log("[2D 主画布]", JSON.stringify({ alphaAtImgCenter: r.canvas2dAlphaAtImgCenter,
      rgb: r.canvas2dRGBAtImgCenter, alphaCorners: r.alphaCorners }));
    console.log("[截图 请求webgl2 ]", JSON.stringify(glA));
    console.log("[截图 canvas2d   ]", JSON.stringify(cpuA));
    console.log("[切回 canvas2d]", JSON.stringify(after));

    /* ---------- 断言 ---------- */
    chk("导入的 SVG 含图片对象", r.hasImg === true);

    /* 1. 请求 webgl2 = 无效请求，GL 不接管（1.4.41 删除绘图管线） */
    chk("请求 webgl2 后 GL 仍不激活（active() 恒 false）", r.glActive === false, `glActive=${r.glActive}`);
    chk("请求 webgl2 后没有 GL 绘图上下文（wbGL.cv 恒 null）", r.glCvNull === true, `cv=${r.glCvNull ? "null" : "存在"}`);
    chk("GL 合成计划不启用（_glPlanCur.on 恒 false）", r.plan && r.plan.on === false, JSON.stringify(r.plan));
    chk("gl-canvas 元素不参与合成（display:none 且后备缓冲 0×0）",
      (r.glElDisplay === "none" || r.glElDisplay === "no-el") && (!r.glElAttr || (r.glElAttr[0] === 0 && r.glElAttr[1] === 0)),
      `display=${r.glElDisplay} attr=${JSON.stringify(r.glElAttr)}`);

    /* 2. 图片完整可见，且两次渲染是同一条路径 */
    chk("图片可见（合成截图有内容像素）", glA.nonWhite > 800, `非白 ${glA.nonWhite}`);
    chk("canvas2d 模式同一区域同样有内容（对照基线）", cpuA.nonWhite > 800, `非白 ${cpuA.nonWhite}`);

    const cnt = cpuA.nonWhite ? glA.nonWhite / cpuA.nonWhite : 0;
    chk("请求 webgl2 与请求 canvas2d 内容量一致（无整块缺失/被裁）", cnt > 0.98 && cnt < 1.02,
      `webgl2 ${glA.nonWhite} / 2d ${cpuA.nonWhite} = ${(cnt * 100).toFixed(1)}%`);

    /* 图片不被裁切 / 不偏移：位移搜索是唯一可靠的判据 */
    chk("图片位置一致（最佳位移 0,0，未裁切/未偏移）",
      Math.abs(al.ox) <= 2 && Math.abs(al.oy) <= 2, `位移 (${al.ox},${al.oy})`);
    chk("两次渲染像素级一致（同一条绘制路径，平均灰度差 < 1）", al.d < 1, `平均差 ${al.d}`);

    if (glA.box && cpuA.box) {
      const dw = Math.abs(glA.box.w - cpuA.box.w) / Math.max(1, cpuA.box.w);
      const dh = Math.abs(glA.box.h - cpuA.box.h) / Math.max(1, cpuA.box.h);
      chk("内容包围盒尺寸一致（≤1%，图片没被裁边）", dw < 0.01 && dh < 0.01,
        `webgl2 ${glA.box.w}×${glA.box.h} vs 2d ${cpuA.box.w}×${cpuA.box.h}`);
    } else chk("内容包围盒尺寸一致", false, "无内容");

    /* 关键反转：以前要求 2D 层在图片区域【透明】（好露出底下的 GL 图片），
       现在图片就是 2D 层自己画的 —— 必须不透明，而且四角+中心都要有像素。
       这条同时钉住"图片不会被判给一个不存在的层而漏画"。 */
    const alphas = (r.alphaCorners || []).filter(v => v >= 0);
    chk("图片由 2D 层自己绘制（图片区域 alpha 全为 255，不是靠底下另有一层）",
      alphas.length >= 5 && alphas.every(a => a === 255),
      `四角+中心 alpha = ${JSON.stringify(alphas)}`);

    chk("切到 canvas2d 后 GL 计划仍关闭", after && after.plan.on === false &&
      (after.glElDisplay === "none" || after.glElDisplay === "no-el"), JSON.stringify(after));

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
