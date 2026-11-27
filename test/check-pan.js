/* check-pan.js —— 拖动画布（平移）不能抽动（1.4.5）
   用户 2026-11-01："当我拖动画布时，画面会很诡异的抽动"。
   当时的嫌疑有两处，都必须能被这个脚本抓到：
     ① GL 图片层与 2D 静态层按不同节拍移动（一层亚像素连续、一层整数对齐），
        每帧相对错开 ≤0.5px，缓存重新锚定那一下再"弹回"——视觉上的抽动；
     ② 静态层缓存滚动到缓冲区边界时重新锚定，若锚点与子矩形换算有一像素级偏差，
        每次重锚都会整体跳一下（每滚 ~0.3 屏跳一次）。
   1.4.5 已让 GL 层退出绘制，于是只剩 ② 需要验证。

   做法：主画布上放一个纯黑矩形，逐帧平移，直接读主画布像素找矩形左边缘，
   与"世界坐标 × zoom + pan"的期望位置比对：
     · 每一帧误差 ≤ 2 设备像素（缓存滚动取整 + 抗锯齿相位）
     · 帧间前进量必须一致（不允许出现"多跳一格"的抽动）
     · 整个过程中必须跨过缓冲区重锚（否则等于没测）
   用法：node verify/check-pan.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9487;
const sleep = ms => new Promise(r => setTimeout(r, ms));

let PASS = 0, FAIL = 0;
const chk = (n, ok, ex) => { if (ok) { PASS++; console.log("  PASS " + n + (ex ? "   [" + ex + "]" : "")); } else { FAIL++; console.log("  FAIL " + n + (ex ? "   [" + ex + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-pan-" + process.pid)], { stdio: "ignore", env });
  try {
    for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) break; } catch (e) { } await sleep(400); }
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3000);

    const res = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const raf = () => new Promise(r => requestAnimationFrame(() => r()));
      goCanvas(); await wait(500);
      document.querySelectorAll(".pop,.pop-near,.pop-show").forEach(e => { e.classList.remove("show"); e.style.display = "none"; });
      const dpr = window.devicePixelRatio || 1;
      cvW = 900; cvH = 700;
      cv.width = Math.round(cvW * dpr); cv.height = Math.round(cvH * dpr);
      cv.style.width = cvW + "px"; cv.style.height = cvH + "px";

      S.renderMode = "canvas2d"; wbGL.mode = "canvas2d";
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 150, y: 120 };
      S.bg = "#ffffff"; S.grid = "none"; S.page = "canvas";

      /* 纯黑矩形（世界 100,100 → 400,300）：像素读取得以用一个阈值判定边缘 */
      S.objs.push({ type: "shape", kind: "rect", x: 100, y: 100, w: 300, h: 200,
        fill: "#000000", color: "#000000", width: 0, opacity: 1, z: 1 });
      bumpScene();
      _forceFull = true; drawNow(); await wait(300);

      const c2 = cv.getContext("2d");
      /* 读一行像素，返回黑矩形左边缘的设备像素 x（找不到 → -1） */
      const leftEdge = () => {
        const wy = 200 * S.zoom + S.pan.y;                 /* 矩形竖直中心（世界 y=200） */
        const y = Math.max(0, Math.min(cv.height - 1, Math.round(wy * dpr)));
        const row = c2.getImageData(0, y, cv.width, 1).data;
        for (let x = 0; x < cv.width; x++) {
          const i = x * 4;
          if (row[i] < 90 && row[i + 1] < 90 && row[i + 2] < 90) return x;
        }
        return -1;
      };

      const out = { dpr, frames: [], reanchor: 0, margin: 0, err: [] };
      out.margin = typeof _cacheM != "undefined" ? _cacheM : -1;

      /* 连续拖动 40 帧，每帧 9.7 CSS px（非整数 → 一定会经历亚像素与重锚） */
      const step = 9.7;
      let prevMeasured = null, prevAct = null, prevCachePan = _cachePan.x;
      for (let k = 0; k < 40; k++) {
        S.pan.x += step;
        reqDraw(); await raf();
        const expect = (100 * S.zoom + S.pan.x) * dpr;
        const measured = leftEdge();
        const err = measured < 0 ? -1 : measured - Math.round(expect);
        out.frames.push(measured);
        out.err.push(+err.toFixed(2));
        if (prevMeasured != null && measured >= 0) {
          const adv = measured - prevMeasured;
          const advExpect = step * dpr;
          if (Math.abs(adv - advExpect) > 2.5) out.jumps = (out.jumps || 0) + 1;
        }
        /* 重锚 = 静态层以新视图重新渲染（_cachePan 被改写） */
        if (Math.abs(_cachePan.x - prevCachePan) > 0.01) { out.reanchor++; prevCachePan = _cachePan.x; }
        prevMeasured = measured;
        prevAct = k;
      }
      out.maxAbsErr = Math.max.apply(null, out.err.map(v => Math.abs(v)));
      out.minMeasured = Math.min.apply(null, out.frames);
      out.maxMeasured = Math.max.apply(null, out.frames);
      out.finalCachePan = _cachePan.x;
      out.panEnd = S.pan.x;
      out.glActive = (() => { try { return wbGL.active(); } catch (e) { return "err"; } })();
      out.hasImages = S.objs.some(o => o.type === "image");
      return out;
    });

    console.log("\n  DPR=" + res.dpr + "  缓存边距=" + res.margin + "CSS px  GL 激活=" + res.glActive + "  重锚次数=" + res.reanchor);
    console.log("  40 帧测量到的左边缘（设备像素）：" + res.frames.join(","));
    console.log("  与期望位置的偏差：" + res.err.join(","));

    chk("平移全程都能取到矩形（没有花屏/丢内容）", res.minMeasured >= 0);
    chk("每帧位置偏差 ≤ 2 设备像素", res.maxAbsErr <= 2, "max=" + res.maxAbsErr);
    chk("帧间前进量一致（没有抽动跳格）", !res.jumps, "异常帧数=" + (res.jumps || 0));
    chk("测试真的跨过了缓冲区重锚", res.reanchor >= 1, "重锚 " + res.reanchor + " 次，总位移 " + (res.panEnd - 150).toFixed(1) + " CSS px");
    chk("重锚前后不跳（全程偏差都 ≤ 2px）", res.maxAbsErr <= 2);
    chk("测量期间 GL 层未参与（1.4.5 单路径）", res.glActive === false);

    console.log("\n结果：" + PASS + " 通过 / " + FAIL + " 失败");
    process.exitCode = FAIL ? 1 : 0;
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})();
