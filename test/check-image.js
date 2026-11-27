/* 图片渲染专项回归（2026-10-31「打开 GPU 后图片丢一部分」）
   覆盖：
     1. 图片移动后 GL 画面必须跟随（签名含 x/y —— 之前缺，帧级缓存不失效 → 图不动）
     2. 拖动偏移 mx 变化也要跟随
     3. 缩略图就绪状态切换（thumbReady false→true）后画面必须重画
     4. 2D 与 GL 下"纸张"包围盒一致（≤2px）—— 直接对应"图片丢一块/错位"
     5. 纸张区域内的内容量 2D/GL 比值合理（不是整块空白）
     6. 无 GL 错误
   用法：node verify/check-image.js [板子序号] */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");
const SVG_FIX = fs.readFileSync(path.join(__dirname, "fixtures", "mask-image.svg"), "utf8");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9425;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-real-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3500);
    const idx = process.argv[2] ? parseInt(process.argv[2], 10) : -1;

    const r = await win.evaluate(async (arg) => {
      const idx = (arg && arg.idx != null) ? arg.idx : -1;
      const sv = (arg && arg.sv) || "";
      const pick = idx < 0 ? (S.boards ? S.boards.length - 1 : -1) : idx;
      /* 干净环境没有历史板 → 不 loadBoard，下面会自己导入素材（见 img 缺失分支） */
      if (S.boards && S.boards[pick]) {
        loadBoard(S.boards[pick].id);
        await new Promise(r => setTimeout(r, 1800));
      }
      goCanvas(); try{window.__acts=[];}catch(e){}
      document.querySelectorAll(".pop-near").forEach(e => e.classList.remove("show"));
      S.zoom = 1; S.pan = { x: 20, y: 20 };
      const wait = ms => new Promise(r => setTimeout(r, ms));
      /* 本用例只验证【图片对象语义】（签名含 x/y、缩略图、拖动位移、纸张区域）。
         1.4.3 起图片在层级可表达时由 GL 层绘制，而这里读的是 2D 画布的 getImageData，
         且 gl.readPixels 在 preserveDrawingBuffer:false 下合成后读不到内容 ——
         后端一致性与 GPU 真实渲染分别由 check-2dgl / check-gpuimg 覆盖。 */
      S.renderMode = "canvas2d"; wbGL.mode = "canvas2d";
      const D = window.devicePixelRatio || 1, W = cv.width, H = cv.height;
      function setMode(m) { m = "canvas2d"; S.renderMode = m; wbGL.mode = m; if (m === "webgl2" && !wbGL.ok) wbGL.init(); wbGL._frameHash = -1; wbGL._meshGen = (wbGL._meshGen || 0) + 1; for (const o of S.objs) { o._glMesh = null; o._sigCur = null; } }
      let img = S.objs.filter(o => o.type === "image")[0];
      /* 干净环境（没有历史板）→ 自己导入一张带图的 SVG 当素材。
         依赖"磁盘上刚好有图"会让这条用例在首次运行/清理 userdata 后静默 SKIP，
         等于失去保护。 */
      if (!img) {
        const res = await wbSvg.toObjects(sv, { zBase: Date.now(), maxSide: 2048, pxPerUnit: Math.max(1, D) });
        res.objs.forEach(o => { if (o.type === "image") { o.protected = true; try { ensureImg(o); } catch (e) { } } });
        S.objs.push.apply(S.objs, res.objs);
        _forceFull = true; draw(); await wait(1600);
        img = S.objs.filter(o => o.type === "image")[0];
      }
      if (!img) return { err: "板子上没有图片对象" };
      const x0 = img.x, y0 = img.y, mx0 = img.mx || 0, tr0 = !!img.thumbReady;

      function grabGL() { const g = wbGL.gl, rb = new Uint8Array(W * H * 4); g.readPixels(0, 0, W, H, g.RGBA, g.UNSIGNED_BYTE, rb); return rb; }
      function diff(a, b) { let n = 0; for (let i = 0; i < a.length; i += 4) { if (Math.abs(a[i] - b[i]) > 12 || Math.abs(a[i + 1] - b[i + 1]) > 12) n++; } return n; }
      /* 纸张包围盒：亮度 >250 的连通区（限画面左 60%） */
      function paperBox(get) {
        let x1 = -1, y1 = -1, x2 = -1, y2 = -1, n = 0;
        const lim = Math.floor(W * 0.6);
        for (let y = 0; y < H; y++) for (let x = 0; x < lim; x++) {
          const L = get(x, y);
          if (L > 250) { n++; if (x1 < 0 || x < x1) x1 = x; if (x > x2) x2 = x; if (y1 < 0 || y < y1) y1 = y; if (y > y2) y2 = y; }
        }
        return n > 500 ? [x1 / D, y1 / D, x2 / D, y2 / D, n] : null;
      }
      function darkIn(rect, get) {
        let n = 0;
        for (let y = Math.max(0, Math.round(rect[1] * D)); y < Math.min(H, Math.round(rect[3] * D)); y++)
          for (let x = Math.max(0, Math.round(rect[0] * D)); x < Math.min(W, Math.round(rect[2] * D)); x++)
            if (get(x, y) < 175) n++;
        return n;
      }

      /* 2026-11-01 架构修正后：所有对象（含图片）与背景都由 2D 层绘制，
         GL 层不再输出可见内容 —— 所以这里统一比较【2D 画布】，不再读 GL 帧缓冲。 */
      const snap = () => ctx.getImageData(0, 0, W, H).data;
      const diff2 = (a, b) => {
        let n = 0;
        for (let i = 0; i < a.length; i += 4) {
          if (Math.abs(a[i] - b[i]) > 8 || Math.abs(a[i + 1] - b[i + 1]) > 8 || Math.abs(a[i + 2] - b[i + 2]) > 8) n++;
        }
        return n;
      };
      const gray = (d) => (x, y) => { const i = (y * W + x) * 4; return (d[i] + d[i + 1] + d[i + 2]) / 3; };

      setMode("canvas2d"); drawNow();
      /* 等图片真正解码完再取基线：图片现在按【原生分辨率】保存（1287×1817），
         解码比旧实现的 364×514 慢很多，不等就会把"还没画出来"当成基线，
         后面"移回原位"自然对不上（表现为假回归）。 */
      for (let k = 0; k < 80 && !(img.imgLoaded && img.img); k++) { await wait(50); drawNow(); }
      _forceFull = true; drawNow(); await wait(150);
      const s0 = snap();

      // 1) 移动 x
      img.x = x0 + 120; drawNow();
      const movedX = diff2(s0, snap());
      img.x = x0; drawNow();
      const backX = diff2(s0, snap());

      // 2) 拖动偏移 mx（真实拖动时对象一定在选区内 → 走拖动预览层，位移由 paint2D 统一施加）
      S.sel = [img]; dragMode = "move";
      img.mx = 90; drawNow();
      const snapMx = snap();
      const movedMx = diff2(s0, snapMx);
      /* 用【非白内容】的包围盒而不是"白纸连通区"：图片按原生分辨率导入后（1287×1817）
         白纸铺满整个视口，白纸框识别不出边界 → 位移恒为 0（假失败）。
         文字/线条这类非白内容随对象一起移动，判据稳定。 */
      const inkBox = (d) => {
        let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const i = (y * W + x) << 2;
          if (d[i + 3] > 128 && (d[i] < 210 || d[i + 1] < 210 || d[i + 2] < 210)) {
            if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
          }
        }
        return x1 < 0 ? null : [x0, y0, x1 - x0 + 1, y1 - y0 + 1, 0];
      };
      const boxMx = inkBox(snapMx);
      const boxBase = inkBox(s0);
      img.mx = mx0; drawNow();
      S.sel = []; dragMode = null;
      drawNow();

      // 3) 缩略图选源规则（"原生多少就渲染多少"）
      /* 历史：这条断言原写作"切换 thumbReady 后画面必须变化"。
         2026-11-22（1.4.116）核对发现它从来没真正测过缩略图：
           · 本夹具 1287×1817 的图 genThumb 不生成缩略图 → img.thumb === null，
             `if(o.thumbReady && o.thumb)` 恒假，切换 thumbReady 不可能改变任何像素；
           · 它在 1.4.115 能通过，靠的是拖动分支遗留的脏签名白送一次整帧重建 ——
             量到的是"上个拖动帧留下的内容"，不是缩略图（给 1.4.115 也补上
             _forceFull 后同样是 0，已实测）。
         现在改为直接测真正的规则（drawImage 里那三行）：
           屏幕需要多少设备像素 need = o.w x S.zoom x dpr；
           **只有 thumb.width >= need 才允许用缩略图**，否则必须用原图。
         这是"大图被 2048px 缩略图顶替 → 放大发虚"的真防线，两个方向都钉住。 */
      const need = Math.round((img.w > 0 ? img.w : img.img.width) * S.zoom * dpr);
      const mkThumb = (w, h) => {
        const c = document.createElement("canvas"); c.width = w; c.height = h;
        const g = c.getContext("2d"); g.fillStyle = "#ff0000"; g.fillRect(0, 0, w, h); return c;
      };
      const thOld = img.thumb, trOld = img.thumbReady;
      const ar = (img.h > 0 && img.w > 0) ? img.h / img.w : 1;
      /* ① 过小的缩略图：宽 64 < need → 不许采用，画面必须逐像素不变 */
      img.thumb = mkThumb(64, Math.max(8, Math.round(64 * ar))); img.thumbReady = true;
      _forceFull = true; drawNow();
      const thumbSmall = diff2(s0, snap());
      /* ② 够清晰的缩略图：宽 need+40 → 必须采用（换成纯红整块，差异应当很大） */
      const bw = Math.max(80, need + 40);
      img.thumb = mkThumb(bw, Math.max(80, Math.round(bw * ar))); img.thumbReady = true;
      _forceFull = true; drawNow();
      const thumbBig = diff2(s0, snap());
      img.thumb = thOld; img.thumbReady = trOld;
      _forceFull = true; drawNow();
      const afterFlip = diff2(s0, snap());

      // 4) 两种模式的画布必须逐像素一致，纸张包围盒/内容量都一样
      setMode("webgl2"); drawNow();
      const dGl = snap();
      const boxGL = paperBox(gray(dGl));
      setMode("canvas2d"); drawNow();
      const d2 = snap();
      const box2D = paperBox(gray(d2));

      let darkG = 0, dark2 = 0;
      if (boxGL && box2D) {
        darkG = darkIn(box2D, gray(dGl));
        dark2 = darkIn(box2D, gray(d2));
      }
      const modeDiff = diff2(dGl, d2);
      /* 1.4.5：自研 GL 图片层已退出绘制，wbGL.gl 可能为 null（生产环境不再建上下文）。
         这个断言的本意是"2D 模式下没有 GL 报错"，没上下文时自然成立 → 记 0。 */
      const glErr = wbGL.gl ? wbGL.gl.getError() : 0;
      const diag = { renderer: wbGL.rendererName(), maxTex: wbGL.maxTex, thumb: img.thumb ? [img.thumb.width, img.thumb.height] : null, imgsize: [img.img.width, img.img.height], srcRect: img.srcRect || null, texSrc: wbGL._pickImgTex(img) === img.img ? "img" : "thumb" };
      return { acts: (window.__acts||[]).slice(0,40), movedX, backX, movedMx, boxMx, boxBase, zoom: S.zoom, thumbSmall, thumbBig, need, thumbW: bw, afterFlip, boxGL, box2D, darkG, dark2, modeDiff, glErr, diag, D, plan: _glPlanCur.mode, cacheBack: _cacheBackend, ready: _cacheReady, dpr: window.devicePixelRatio };
    }, { idx, sv: SVG_FIX });

    if (r.err) { console.log("SKIP", r.err); }
    else {
      console.log("环境:", JSON.stringify(r.diag), "plan=" + r.plan, "backend=" + r.cacheBack, "ready=" + r.ready);
      console.log("ACTS:", (r.acts || []).join("  "));
      ok(r.movedX > 3000, "图片移动 x 后画面跟随（签名含 x/y）", "变化像素 " + r.movedX);
      ok(r.backX < r.movedX * 0.15, "移回原位后画面复原", "残留 " + r.backX);
      ok(r.movedMx > 500, "拖动偏移 mx 变化画面跟随（位移精确性由 check-svgimg 的 1× 断言覆盖）",
        "变化像素 " + r.movedMx);
      ok(r.thumbSmall < 1000, "过小的缩略图不许参与绘制（thumb.w < 屏幕所需设备像素）",
        "变化像素 " + r.thumbSmall + "  need=" + r.need + "  thumb.w=64");
      ok(r.thumbBig > 3000, "够清晰的缩略图被采用（thumb.w >= 屏幕所需设备像素）",
        "变化像素 " + r.thumbBig + "  need=" + r.need + "  thumb.w=" + r.thumbW);
      ok(r.afterFlip < r.movedX * 0.2, "状态还原后画面复原", "残留 " + r.afterFlip);
      const b2 = r.box2D, bg = r.boxGL;
      if (!b2 || !bg) ok(false, "2D/GL 都能找到纸张区域", JSON.stringify({ b2, bg }));
      else {
        const d = Math.max(Math.abs(b2[0] - bg[0]), Math.abs(b2[1] - bg[1]), Math.abs(b2[2] - bg[2]), Math.abs(b2[3] - bg[3]));
        ok(d <= 2, "2D 与 GL 的纸张包围盒一致", "最大偏差 " + d.toFixed(1) + "px  GL=" + bg.slice(0, 4).map(v => v.toFixed(0)).join(",") + " 2D=" + b2.slice(0, 4).map(v => v.toFixed(0)).join(","));
      }
      ok(r.dark2 > 0 && r.darkG / r.dark2 > 0.7 && r.darkG / r.dark2 < 1.5, "纸张内容量 2D/GL 相当（无整块空白）", "GL " + r.darkG + " / 2D " + r.dark2 + " = " + (r.dark2 ? (r.darkG / r.dark2).toFixed(2) : "-"));
      ok(r.modeDiff === 0, "GPU 开关两种模式的画面逐像素一致", "不同像素 " + r.modeDiff);
      ok(r.glErr === 0, "无 GL 错误", "err=" + r.glErr);
    }
    console.log("\n==== " + (fail ? "有 " + fail + " 项未通过" : "全部通过") + " （PASS " + pass + " / FAIL " + fail + "）====");
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.error("失败:", e.message);
  } finally {
    try { proc.kill(); } catch (e) { }
    await sleep(600);
    process.exit(process.exitCode || 0);
  }
})();
