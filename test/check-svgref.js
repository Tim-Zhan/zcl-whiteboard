/* SVG 保真度基准（2026-11-01）
   目标：证明"导入后显示 = 浏览器（Edge/Chromium 同引擎）原生渲染"。
   做法（全程在页面内取像素，避免截图 DPR/窗口裁剪带来的口径问题）：
     1) 参考图：把同一份 SVG 文本塞进 <img>（浏览器原生栅格化，即 Edge 的显示结果）→ 画到 canvas；
     2) App：导入同一份文本，视图设成"1 SVG 用户单位 = 1 CSS px、原点在 (0,0)"，从 wb-canvas 取同区域像素；
     3) 两张图逐像素比（都已是设备像素，alpha 合成到白底），输出差异比例与差异图。
   用法：node verify/check-svgref.js [fixture]
   通过线：差异像素占比 < 2%（抗锯齿边缘、亚像素取整会产生 ~0.3% 噪声） */
const { spawn } = require("child_process");
const path = require("path"), fs = require("fs");
const { chromium } = require("playwright-core");
const PNG = require("pngjs").PNG;

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9551;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const only = process.argv[2] || null;
const FIX = [
  { f: "img-polyline.svg", max: 0.02 },
  { f: "mask-image.svg", max: 0.02 },
].filter(x => !only || x.f === only);

async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-svgref-" + process.pid), "--window-size=1500,1000"], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3200);

    for (const fx of FIX) {
      const text = fs.readFileSync(path.join(__dirname, "fixtures", fx.f), "utf8");
      const r = await win.evaluate(async ({ text }) => {
        /* 必须先进入画布页并完成 resize：否则 #wb-canvas 还是默认 300×150，
           下面算出来的缩放比例与取像素区域全都不对（会得到 288×107 这种废图）。 */
        if (S.page !== "canvas") { goCanvas(); await new Promise(r => setTimeout(r, 500)); }
        /* ---------- 1) 浏览器原生参考栅格 ---------- */
        const probe = document.createElement("div");
        probe.innerHTML = text;
        const svg0 = probe.querySelector("svg");
        const vb = svg0.viewBox.baseVal;
        const vw = (vb && vb.width) || parseFloat(svg0.getAttribute("width")) || 800;
        const vh = (vb && vb.height) || parseFloat(svg0.getAttribute("height")) || 600;
        const ox = vb ? vb.x : 0, oy = vb ? vb.y : 0;
        const dpr = window.devicePixelRatio || 1;
        /* 画布放不下整个 SVG 时按比例缩小视图（只缩视图，对象仍是 1:1 用户单位），
           参考图用同一比例栅格化，两边才可比 */
        const cvs = document.getElementById("wb-canvas");
        const k = Math.min(1, (cvs.width / dpr) * 0.96 / vw, (cvs.height / dpr) * 0.96 / vh);
        const CW = Math.max(8, Math.round(vw * k * dpr)), CH = Math.max(8, Math.round(vh * k * dpr));

        const refCv = document.createElement("canvas"); refCv.width = CW; refCv.height = CH;
        const rctx = refCv.getContext("2d");
        rctx.fillStyle = "#ffffff"; rctx.fillRect(0, 0, CW, CH);
        const url = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(text);
        const bimg = new Image();
        await new Promise((res, rej) => { bimg.onload = res; bimg.onerror = () => rej(new Error("SVG 参考图加载失败")); bimg.src = url; });
        rctx.drawImage(bimg, 0, 0, CW, CH);

        /* ---------- 2) App 导入 + 1:1 视图 ---------- */
        S.objs = []; S.sel = []; S.bg = "#ffffff"; S.grid = "none";
        S.renderMode = "canvas2d"; if (wbGL) wbGL.mode = "canvas2d";
        bumpScene(); drawNow();
        // 直接调解析层：它输出【SVG 用户坐标】，不走 importSVG 的居中/缩放，才能 1:1 比像素
        const res = await wbSvg.toObjects(text, { zBase: Date.now(), maxSide: 1600 });
        res.objs.forEach(o => { if (o.type === "image") { o.protected = true; ensureImg(o); } S.objs.push(o); });
        S.zoom = k; S.pan = { x: -ox * k, y: -oy * k };
        bumpScene(); drawNow();
        // 等所有栅格元素真正解码完（大 PNG 解码不是瞬时的）
        for (let i = 0; i < 60; i++) {
          const pending = S.objs.some(o => o.type === "image" && !o.imgLoaded);
          if (!pending) break;
          await new Promise(r => setTimeout(r, 100));
        }
        bumpScene(); drawNow();
        await new Promise(res => setTimeout(res, 250));

        const cv = document.getElementById("wb-canvas");
        const c2 = cv.getContext("2d");
        const img = c2.getImageData(0, 0, CW, CH);

        /* 背景不是纯白时（纸张色），先合成白底再比 */
        const toB64 = (data, w, h) => {
          const nc = document.createElement("canvas"); nc.width = w; nc.height = h;
          const nx = nc.getContext("2d");
          nx.fillStyle = "#ffffff"; nx.fillRect(0, 0, w, h);
          nx.putImageData(data, 0, 0);
          return nc.toDataURL("image/png").split(",")[1];
        };
        return {
          W: CW, H: CH, dpr, k,
          ref: toB64(rctx.getImageData(0, 0, CW, CH), CW, CH),
          app: toB64(img, CW, CH),
          n: S.objs.length,
          types: S.objs.reduce((a, o) => { a[o.type] = (a[o.type] || 0) + 1; return a; }, {}),
          bbox: (() => { try { return objsBBox(S.objs); } catch (e) { return null; } })(),
        };
      }, { text });

      const A = PNG.sync.read(Buffer.from(r.ref, "base64"));
      const B = PNG.sync.read(Buffer.from(r.app, "base64"));
      let diff = 0, total = 0, refInk = 0, appInk = 0;
      const W = Math.min(A.width, B.width), H = Math.min(A.height, B.height);
      const out = new PNG({ width: W, height: H });
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const ia = (y * A.width + x) * 4, ib = (y * B.width + x) * 4, io = (y * W + x) * 4;
          const ar = A.data[ia], ag = A.data[ia + 1], abl = A.data[ia + 2];
          const br = B.data[ib], bg = B.data[ib + 1], bbl = B.data[ib + 2];
          const d = Math.max(Math.abs(ar - br), Math.abs(ag - bg), Math.abs(abl - bbl));
          total++;
          if (ar < 240 || ag < 240 || abl < 240) refInk++;
          if (br < 240 || bg < 240 || bbl < 240) appInk++;
          if (d > 32) { diff++; out.data[io] = 255; out.data[io + 1] = 0; out.data[io + 2] = 0; out.data[io + 3] = 255; }
          else { const g = Math.round((ar + ag + abl) / 3); out.data[io] = g; out.data[io + 1] = g; out.data[io + 2] = g; out.data[io + 3] = 255; }
        }
      }
      const base = path.join(__dirname, "svgref-" + fx.f.replace(/\.svg$/, ""));
      fs.writeFileSync(base + "-ref.png", Buffer.from(r.ref, "base64"));
      fs.writeFileSync(base + "-app.png", Buffer.from(r.app, "base64"));
      fs.writeFileSync(base + "-diff.png", PNG.sync.write(out));
      const ratio = diff / Math.max(1, total);
      console.log(`\n[${fx.f}] ${W}x${H} dpr=${r.dpr.toFixed(2)} 对象=${r.n} ${JSON.stringify(r.types)}`);
      console.log(`       参考墨迹像素=${refInk}  App墨迹像素=${appInk}  差异=${(ratio * 100).toFixed(2)}% (${diff}/${total})`);
      ok(r.n > 0, "导入了对象", "对象数 " + r.n);
      ok(ratio < fx.max, "与浏览器渲染一致（差异像素 <" + (fx.max * 100).toFixed(1) + "%）", (ratio * 100).toFixed(2) + "%");
    }
    console.log(`\n${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.error("失败:", e.message);
    process.exitCode = 1;
  } finally { try { proc.kill(); } catch (e) { } }
})();
