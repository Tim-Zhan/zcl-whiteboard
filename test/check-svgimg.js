/* SVG 内嵌图片渲染 + 套索拖动错位 回归（2026-11-01）
   用户反馈："svg内部图片渲染有问题，并且是用套索工具拖动位置好像会有错位"

   覆盖三条真因：
     A. 拖动位移被叠加两次 → 对象跑出光标 (1+zoom) 倍，蓝色选区框却在原处
        （paint2D/拖动顶层已加 mx*zoom，drawSvgPath/drawStroke/drawImage 内部又加了一次 mx）
     B. 拖动全程留残影 → 脏矩形坐标多加了缓存边距 M，整体右移 240px，
        被拖对象【原位置】永远清不掉
     C. SVG 内嵌图片渲染不对：
        C1 带 mask/clip-path 的容器只处理叶子元素 → 遮罩整个丢失（图片变成硬边矩形）
        C2 栅格化分辨率用"元素自身变换缩放"当基准 → 图片被栅格化到极低分辨率后拉伸（严重模糊）

   用法：node verify/check-svgimg.js */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");
const { PNG } = require("pngjs");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9389;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
function chk(name, ok, extra) {
  if (ok) { pass++; console.log("  PASS", name, extra === undefined ? "" : extra); }
  else { fail++; console.log("  FAIL", name, extra === undefined ? "" : extra);
  }
}
const near = (a, b, tol = 1.0) => Math.abs(a - b) <= tol;

function makePng(w, h, rgb) {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (w * y + x) << 2;
    png.data[i] = rgb[0]; png.data[i + 1] = rgb[1]; png.data[i + 2] = rgb[2]; png.data[i + 3] = 255;
  }
  return "data:image/png;base64," + PNG.sync.write(png).toString("base64");
}
const RED = makePng(16, 12, [220, 30, 30]);
const BLUE = makePng(12, 12, [30, 90, 220]);

/* 简单 SVG：一张图 + 一张带 transform 的图 + 一个带 transform 的矩形 */
const SVG_SIMPLE = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 600 400" width="600" height="400">
  <image x="60" y="60" width="120" height="90" xlink:href="${RED}"/>
  <g transform="translate(300,60)">
    <image x="0" y="0" width="120" height="90" xlink:href="${BLUE}"/>
  </g>
  <g transform="translate(60,240) scale(2)">
    <rect x="0" y="0" width="60" height="40" fill="#22aa44"/>
  </g>
</svg>`;

/* 真实世界 SVG：<g mask> 里放内嵌 PNG（遮罩必须生效） */
const SVG_MASK = fs.readFileSync(path.join(__dirname, "fixtures", "mask-image.svg"), "utf8");

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const ud = path.join(require("os").tmpdir(), "wbv-svgimg-" + process.pid);
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox",
    "--disable-gpu-sandbox", "--user-data-dir=" + ud], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3000);

    /* ============ 1) 简单 SVG：拖动 1× 位移 + 无残影 ============ */
    const r1 = await win.evaluate(async (svgText) => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const R = {};
      goCanvas(); await wait(600);
      /* 固定到 2D 后端：这些用例读的是 cv 的 getImageData（2D 画布）。
         1.4.3 起图片在层级可表达时由 GL 层绘制（below），2D 画布上那块是透明的，
         直接读会拿不到图片像素 → 误报"图片没画"。GPU 路径由 check-gpuimg /
         check-2dgl 单独验证，这里只测 SVG 几何与画质。 */
      S.renderMode = "canvas2d"; wbGL.mode = "canvas2d";
      const D = window.devicePixelRatio || 1;
      cvW = 1200; cvH = 800;
      cv.width = Math.round(cvW * D); cv.height = Math.round(cvH * D);
      cv.style.width = cvW + "px"; cv.style.height = cvH + "px";
      ctx.setTransform(D, 0, 0, D, 0, 0);
      S.objs.length = 0; S.sel.length = 0; S.page = "canvas";
      S.bg = "#ffffff"; S.grid = "none";
      await importSVG(svgText, "t.svg");
      await wait(1200);
      S.zoom = 1; S.pan = { x: 0, y: 0 };
      draw(); await wait(400);

      const preds = {
        red: (r, g, b) => r > 150 && g < 90 && b < 90,
        green: (r, g, b) => g > 110 && r < 90 && b < 110
      };
      const scan = (pred) => {
        const data = ctx.getImageData(0, 0, cv.width, cv.height).data;
        const W = cv.width;
        let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9, n = 0;
        for (let y = 0; y < cv.height; y++) for (let x = 0; x < cv.width; x++) {
          const i = (y * W + x) << 2;
          if (pred(data[i], data[i + 1], data[i + 2])) { n++; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
        }
        if (!n) return null;
        return { x: minX / D, y: minY / D, w: (maxX - minX + 1) / D, h: (maxY - minY + 1) / D, n };
      };

      S.tool = "lasso";
      S.sel = S.objs.slice(); draw(); await wait(200);
      const holder = document.querySelector("#canvas-holder");
      const rect = holder.getBoundingClientRect();
      const sr = selBoxWorld();
      const p0 = { x: sr.x + sr.w / 2, y: sr.y + sr.h / 2 };
      const sp0 = scrPt(p0);
      R.before = { red: scan(preds.red), green: scan(preds.green) };
      holder.dispatchEvent(new PointerEvent("pointerdown", { clientX: rect.left + sp0.x, clientY: rect.top + sp0.y, bubbles: true, pointerId: 1, button: 0, buttons: 1, isPrimary: true }));
      await wait(60);
      R.dragMode = dragMode;
      for (let i = 1; i <= 6; i++) {
        holder.dispatchEvent(new PointerEvent("pointermove", { clientX: rect.left + sp0.x + 100 * i / 6, clientY: rect.top + sp0.y + 60 * i / 6, bubbles: true, pointerId: 1, buttons: 1, isPrimary: true }));
        await wait(50);
      }
      draw(); await wait(250);
      R.during = { red: scan(preds.red), green: scan(preds.green), selBox: selBoxRect() };
      holder.dispatchEvent(new PointerEvent("pointerup", { clientX: rect.left + sp0.x + 100, clientY: rect.top + sp0.y + 60, bubbles: true, pointerId: 1, button: 0, buttons: 0, isPrimary: true }));
      await wait(400);
      draw(); await wait(300);
      R.after = { red: scan(preds.red), green: scan(preds.green) };
      R.cursor = { dx: 100, dy: 60 };
      return R;
    }, SVG_SIMPLE);

    chk("套索拖动进入 move 模式", r1.dragMode === "move", r1.dragMode);
    /* A. 位移必须是 1×：渲染位置 - 原位置 == 光标位移（不是 2×） */
    const dRx = r1.during.red.x - r1.before.red.x, dRy = r1.during.red.y - r1.before.red.y;
    chk("图片拖动位移 = 光标位移（1×，不是 2×）", near(dRx, 100, 1.5) && near(dRy, 60, 1.5), `Δ=(${dRx.toFixed(1)},${dRy.toFixed(1)}) 期望 (100,60)`);
    const dGx = r1.during.green.x - r1.before.green.x, dGy = r1.during.green.y - r1.before.green.y;
    chk("矢量图形拖动位移 = 光标位移（1×）", near(dGx, 100, 1.5) && near(dGy, 60, 1.5), `Δ=(${dGx.toFixed(1)},${dGy.toFixed(1)})`);
    /* B. 无残影：拖动中物体的宽度必须保持原值（原位置不能还留着像素） */
    chk("拖动中无残影（宽度未翻倍=原位置已清干净）", near(r1.during.red.w, r1.before.red.w, 2), `w ${r1.before.red.w.toFixed(1)} → ${r1.during.red.w.toFixed(1)}`);
    /* 选区框与渲染位置对齐 */
    chk("拖动中选区框与对象渲染位置对齐", near(r1.during.selBox.x, r1.during.red.x, 2) && near(r1.during.selBox.y, r1.during.red.y, 2),
      `selBox(${r1.during.selBox.x.toFixed(1)},${r1.during.selBox.y.toFixed(1)}) vs 渲染(${r1.during.red.x.toFixed(1)},${r1.during.red.y.toFixed(1)})`);
    /* 松手后位置与拖动中一致（不跳变） */
    chk("松手后位置与拖动中一致（无跳变）", near(r1.after.red.x, r1.during.red.x, 1) && near(r1.after.green.x, r1.during.green.x, 1),
      `after(${r1.after.red.x.toFixed(1)}) during(${r1.during.red.x.toFixed(1)})`);

    /* ============ 2) 真实 SVG（mask + 内嵌 PNG）：遮罩生效 + 分辨率 ============ */
    const r2 = await win.evaluate(async (svgText) => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const R = {};
      /* 浏览器原生渲染（基准）：按设备像素渲染（1 用户单位 = D 设备像素），
         与应用画布（ctx 变换 dpr）同一像素栅格，才能逐像素比较 */
      const D = window.devicePixelRatio || 1;
      const NW = Math.round(1500 * D), NH = Math.round(1000 * D);
      const nat = document.createElement("canvas"); nat.width = NW; nat.height = NH;
      const nctx = nat.getContext("2d");
      const im = new Image();
      await new Promise((res, rej) => { im.onload = res; im.onerror = () => rej(new Error("native load fail")); im.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svgText); });
      nctx.drawImage(im, 0, 0, NW, NH);
      R.native = nat.toDataURL("image/png");
      R.dims = { NW, NH, D };

      /* 应用导入（不做居中平移，保持 SVG 用户坐标 == 世界坐标） */
      S.objs.length = 0; S.sel.length = 0;
      S.zoom = 1; S.pan = { x: 0, y: 0 };
      cvW = 1500; cvH = 1000;
      cv.width = NW; cv.height = NH;
      cv.style.width = cvW + "px"; cv.style.height = cvH + "px";
      const res = await wbSvg.toObjects(svgText, { zBase: Date.now(), maxSide: 2048, pxPerUnit: Math.max(1, S.zoom * D) });
      R.typeCount = res.objs.reduce((a, o) => { a[o.type] = (a[o.type] || 0) + 1; return a; }, {});
      res.objs.forEach(o => { if (o.type === "image") { o.protected = true; try { ensureImg(o); } catch (e) { } } });
      S.objs.push.apply(S.objs, res.objs);
      await wait(1500);
      draw(); await wait(700);
      R.app = cv.toDataURL("image/png");
      R.img = S.objs.filter(o => o.type === "image").map(o => ({
        x: o.x, y: o.y, w: o.w, h: o.h,
        nat: o.img ? [o.img.naturalWidth, o.img.naturalHeight] : null
      }))[0] || null;
      return R;
    }, SVG_MASK);

    chk("带遮罩的 SVG 只产生 1 个栅格对象（受限容器整体栅格化）", r2.typeCount.image === 1 && r2.typeCount.svgpath > 100,
      JSON.stringify(r2.typeCount));
    /* C2. 栅格分辨率：PNG 像素尺寸必须 ≥ 世界尺寸（pxPerUnit=2 → 2×） */
    if (r2.img) {
      const pw = r2.img.nat ? r2.img.nat[0] : 0, ph = r2.img.nat ? r2.img.nat[1] : 0;
      chk("栅格化分辨率达标（PNG 像素 ≈ 世界尺寸，未被降采样）", pw >= r2.img.w * 0.95 && ph >= r2.img.h * 0.95,
        `PNG ${pw}x${ph} vs 世界 ${r2.img.w.toFixed(0)}x${r2.img.h.toFixed(0)}`);
    } else chk("栅格化分辨率达标（PNG 像素 ≥ 世界尺寸）", false, "没有图片对象");

    /* 与浏览器原生逐像素比对 */
    if (r2.native && r2.app) {
      const a = PNG.sync.read(Buffer.from(r2.native.split(",")[1], "base64"));
      const b = PNG.sync.read(Buffer.from(r2.app.split(",")[1], "base64"));
      const W = Math.min(a.width, b.width), H = Math.min(a.height, b.height);
      let diff = 0, big = 0;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = (y * a.width + x) << 2, j = (y * b.width + x) << 2;
        const m = Math.max(Math.abs(a.data[i] - b.data[j]), Math.abs(a.data[i + 1] - b.data[j + 1]), Math.abs(a.data[i + 2] - b.data[j + 2]));
        if (m > 8) diff++;
        if (m > 64) big++;
      }
      const tot = W * H;
      chk("整幅渲染与浏览器原生一致（差异 < 8%）", diff / tot < 0.08, `${(diff / tot * 100).toFixed(2)}%`);

      /* 几何对齐：比较 (0,0) 位移下的差异 —— 差异足够小即说明没有整体偏移 */
      const RW = 340, RH = 350;
      const diffAt = (ox, oy) => {
        let d = 0, n = 0;
        for (let y = 0; y < RH; y += 2) for (let x = 0; x < RW; x += 2) {
          let ra = 0, ga = 0, ba = 0, rb = 0, gb = 0, bb = 0;
          for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) {
            const px = x + i + ox, py = y + j + oy;
            if (px < 0 || py < 0 || px >= a.width || py >= a.height) continue;
            const ia = (py * a.width + px) << 2, ib = (py * b.width + px) << 2;
            ra += a.data[ia]; ga += a.data[ia + 1]; ba += a.data[ia + 2];
            rb += b.data[ib]; gb += b.data[ib + 1]; bb += b.data[ib + 2];
          }
          d += Math.max(Math.abs(ra - rb), Math.abs(ga - gb), Math.abs(ba - bb)) / 4;
          n++;
        }
        return d / n / 255;
      };
      const zero = diffAt(0, 0);
      chk("整幅渲染无整体偏移（零位移下差异 < 1.5%）", zero < 0.015, `${(zero * 100).toFixed(2)}%`);
    } else chk("整幅渲染与浏览器原生一致", false, "缺少对比图");

    /* ============ 3) 合成遮罩 SVG：遮罩边界必须逐像素对齐 ============ */
    const SVG_MASKED = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 200 200" width="200" height="200">
      <defs><mask id="m"><rect x="0" y="0" width="100" height="200" fill="#fff"/></mask></defs>
      <g mask="url(#m)"><image x="0" y="0" width="200" height="200" xlink:href="${RED}"/></g>
    </svg>`;
    const r3 = await win.evaluate(async (svgText) => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const R = {};
      const D = window.devicePixelRatio || 1;
      const nat = document.createElement("canvas"); nat.width = Math.round(200 * D); nat.height = Math.round(200 * D);
      const nctx = nat.getContext("2d");
      const im = new Image();
      await new Promise((res, rej) => { im.onload = res; im.onerror = () => rej(new Error("native load fail")); im.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svgText); });
      nctx.drawImage(im, 0, 0, nat.width, nat.height);
      const nd = nctx.getImageData(0, 0, nat.width, nat.height).data;
      const edge = (data, w, h) => {
        /* 扫描 1/4 高度处那一行（红色块在 16:12 的图被等比塞进 200×200 视口后
           只占 y=25~175，取 1/4 高度必在红块内），找红色【右边界】 */
        const y = Math.round(h * 0.25);
        for (let x = w - 1; x >= 0; x--) {
          const i = (y * w + x) << 2;
          if (data[i] > 140 && data[i + 1] < 110) return x / D;
        }
        return -1;
      };
      R.nativeEdge = edge(nd, nat.width, nat.height);

      S.objs.length = 0; S.sel.length = 0; S.zoom = 1; S.pan = { x: 0, y: 0 };
      cvW = 400; cvH = 400;
      cv.width = Math.round(400 * D); cv.height = Math.round(400 * D);
      cv.style.width = "400px"; cv.style.height = "400px";
      const res = await wbSvg.toObjects(svgText, { zBase: Date.now(), maxSide: 2048, pxPerUnit: 2 });
      R.typeCount = res.objs.reduce((a, o) => { a[o.type] = (a[o.type] || 0) + 1; return a; }, {});
      res.objs.forEach(o => { if (o.type === "image") { o.protected = true; try { ensureImg(o); } catch (e) { } } });
      S.objs.push.apply(S.objs, res.objs);
      await wait(900);
      draw(); await wait(500);
      const ad = ctx.getImageData(0, 0, cv.width, cv.height).data;
      R.appEdge = edge(ad, cv.width, cv.height);
      R.appCanvas = cv.toDataURL("image/png");
      R.imgBox = S.objs.filter(o => o.type === "image").map(o => ({ x: o.x, y: o.y, w: o.w, h: o.h, loaded: !!o.imgLoaded, nat: o.img ? [o.img.naturalWidth, o.img.naturalHeight] : null }))[0] || null;
      return R;
    }, SVG_MASKED);
    if (r3.appCanvas) fs.writeFileSync(path.join(__dirname, "_t-masked-app.png"), Buffer.from(r3.appCanvas.split(",")[1], "base64"));

    chk("遮罩 SVG 产生 1 个栅格对象", r3.typeCount.image === 1 && !r3.typeCount.svgpath, JSON.stringify(r3.typeCount));
    /* 原生：遮罩只露左半边 → 红色右边界在 x=99；应用必须一致 */
    chk("遮罩生效（红色右边界与原生一致）", r3.nativeEdge >= 0 && r3.appEdge >= 0 && Math.abs(r3.appEdge - r3.nativeEdge) <= 2,
      `原生边界 x=${r3.nativeEdge}，应用边界 x=${r3.appEdge}`);
    chk("遮罩外的区域不是红色（遮罩没被忽略）", r3.appEdge < 190, `appEdge=${r3.appEdge}`);

    console.log(`\n${pass} passed, ${fail} failed`);
  } catch (e) { console.error("FAIL", e); fail++; }
  finally { try { proc.kill(); } catch (e) { } }
  process.exit(fail ? 1 : 0);
})();
