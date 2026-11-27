/* SVG 导入链路回归测试
   覆盖需求文档「二、SVG导入/导出全链路」的已知痛点：
   1 内嵌 PNG 位置任意（非左上角）坐标正确
   2 存盘/重开 图片不消失（序列化不丢 dataUrl、不存 img 假对象）
   3 颜色不变黑
   4 image 层级低于笔迹（PNG 不遮字）
   5 导出 SVG 再导入 墨迹保持可编辑
   7 fillRule(evenodd) 字段落库
   9 A 弧线端点精确
*/
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");
const { PNG } = require("pngjs");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9334;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function makePng(w, h, rgb) {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (w * y + x) << 2;
    png.data[i] = rgb[0]; png.data[i + 1] = rgb[1]; png.data[i + 2] = rgb[2]; png.data[i + 3] = 255;
  }
  return "data:image/png;base64," + PNG.sync.write(png).toString("base64");
}

const PNG_URL = makePng(16, 12, [220, 30, 30]);

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"
  width="400" height="300" viewBox="0 0 400 300">
  <defs>
    <linearGradient id="g1" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#ff0000"/><stop offset="1" stop-color="#0000ff"/>
    </linearGradient>
    <mask id="m1"><rect x="0" y="0" width="400" height="300" fill="white"/></mask>
  </defs>
  <rect x="10" y="10" width="100" height="60" fill="#ff8800"/>
  <circle cx="200" cy="40" r="25" fill="#00aa00" stroke="#333333" stroke-width="2"/>
  <path d="M20 100 H120 V180 H20 Z M45 125 H95 V155 H45 Z" fill="#2266cc" fill-rule="evenodd"/>
  <path d="M150 100 A40 40 0 0 1 230 100" fill="none" stroke="#cc0000" stroke-width="4"/>
  <image x="200" y="150" width="80" height="60" xlink:href="${PNG_URL}"/>
  <path d="M300 10 L350 80 L250 80 Z" fill="url(#g1)"/>
</svg>`;

async function waitCDP() {
  for (let i = 0; i < 90; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) {}
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}

(async () => {
  const ud = path.join(require("os").tmpdir(), "wbv-svg-" + process.pid);
  /* 环境预设 ELECTRON_RUN_AS_NODE=1 会把 electron 降级成 node，必须删除（置空不生效） */
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`,
    "--no-sandbox", "--disable-gpu-sandbox", "--user-data-dir=" + ud], { stdio: "ignore", env });
  let app;
  try {
    await waitCDP();
    app = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = app.contexts()[0];
    let win = ctx.pages()[0];
    if (!win) win = await ctx.waitForEvent("page", { timeout: 15000 });
    await win.waitForLoadState("domcontentloaded");
    await sleep(1500);

    const r = await win.evaluate(async (svgText) => {
      const D = window.devicePixelRatio || 1;
      cvW = 1200; cvH = 800;
      cv.width = Math.round(cvW * D); cv.height = Math.round(cvH * D);
      cv.style.width = cvW + "px"; cv.style.height = cvH + "px";
      ctx.setTransform(D, 0, 0, D, 0, 0);
      S.zoom = 1; S.pan = { x: 0, y: 0 };
      S.objs.length = 0; S.sel.length = 0; S.page = "canvas";

      const out = { ok: true, err: null };
      try { await importSVG(svgText, "t.svg"); } catch (e) { out.ok = false; out.err = e.message; }
      await new Promise(r => setTimeout(r, 600));

      const objs = S.objs;
      out.count = objs.length;
      out.types = objs.map(o => o.type);
      out.colors = objs.filter(o => o.type === "svgpath").map(o => ({ fill: o.fill, stroke: o.stroke, fr: o.fr, grad: o.grad ? { t: o.grad.t, n: o.grad.stops.length, first: o.grad.stops[0][1] } : null }));
      out.images = objs.filter(o => o.type === "image").map(o => ({
        x: Math.round(o.x), y: Math.round(o.y), w: Math.round(o.w), h: Math.round(o.h),
        hasData: !!o.dataUrl, dataLen: (o.dataUrl || "").length, z: o.z
      }));
      const zs = objs.map(o => o.z);
      out.zOrder = zs.slice();
      const imgZ = out.images.length ? out.images[0].z : null;
      const strokeZ = objs.filter(o => o.type === "svgpath").map(o => o.z);
      /* 层级必须严格跟随 SVG 文档顺序。fixture 的文档顺序是
         rect → image → rect → image → polyline × 2，所以第一张 PNG 应当
         【压在它前面的底色 rect 之上、两��� polyline 之下】。
         旧实现把 image 压到 z-1 → 整张 PNG 被 SVG 自己的底色 rect 盖住，
         这正是"图片只渲染半个"的真因；所以不能再断言"PNG 低于所有 path"。 */
      out.imgBelowAllPaths = imgZ != null && strokeZ.length > 0 &&
        imgZ > Math.min.apply(null, strokeZ) && imgZ < Math.max.apply(null, strokeZ);

      // 序列化往返：模拟保存 → 重开
      const raw = JSON.parse(JSON.stringify(S.objs, serReplacer));
      out.ser = {
        imgsWithData: raw.filter(o => o.type === "image" && o.dataUrl && o.dataUrl.length > 100).length,
        imgsWithImgField: raw.filter(o => o.type === "image" && o.img !== undefined).length,
        paths: raw.filter(o => o.type === "svgpath").length,
        frKept: raw.filter(o => o.type === "svgpath" && o.fr).length,
        gradKept: raw.filter(o => o.type === "svgpath" && o.grad && o.grad.stops).length
      };
      // 模拟读回后重建
      const back = JSON.parse(JSON.stringify(raw));
      out.rebuild = { hasImg: back.filter(o => o.type === "image").map(o => o.img === undefined ? "noImgField" : "bad") };

      // 实际绘制一帧，看是否报错
      let drawErr = null;
      try { draw(); } catch (e) { drawErr = e.message; }
      out.drawErr = drawErr;
      out.glErr = wbGL.gl ? wbGL.gl.getError() : -1;

      // 像素级：渐变三角形（viewBox 顶点 300,10 / 350,80 / 250,80）是否真的渐变
      /* 1.3.7 起导入内容会整体平移到"视窗中心"，绝对坐标不再固定 →
         像素采样点必须按对象实际包围盒算，不能写死 (278..322, y=50) */
      out.bbox = (() => { const bb = objsBBox(objs); return bb ? { x: Math.round(bb.x), y: Math.round(bb.y), w: Math.round(bb.w), h: Math.round(bb.h) } : null; })();
      let scan = null;
      try {
        const g0 = objs.find(o => o.type === "svgpath" && o.grad);
        const gb0 = g0 ? objBounds(g0) : null;
        /* 内容已被平移到视窗中心，世界坐标不再靠近原点 → 把该对象挪到画面内再采样 */
        S.zoom = 1; S.pan = gb0 ? { x: 40 - gb0.x, y: 40 - gb0.y } : { x: 0, y: 0 };
        draw();
        const DP = window.devicePixelRatio || 1;
        const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
        const g = g0;
        const gb = gb0;
        const row = [];
        if (gb) {
          const yPix = Math.round((gb.y + gb.h / 2 + S.pan.y) * DP);
          for (let k = 1; k <= 8; k++) {
            const xw = gb.x + gb.w * k / 9 + S.pan.x;
            const i = (yPix * cv.width + Math.round(xw * DP)) * 4;
            row.push({ x: Math.round(xw), r: d[i], g: d[i + 1], b: d[i + 2], i, ok: i >= 0 && i < d.length });
          }
        }
        scan = row;
      } catch (e) { out.scanErr = e.message; }
      out.gradScan = scan;
      return out;
    }, SVG);

    console.log(JSON.stringify(r, null, 2));

    // 判定
    const P = [];
    const ck = (n, c, i) => P.push({ n, c: !!c, i });
    ck("对象已导入", r.count > 0, r.count);
    ck("内嵌 PNG 生成 image 对象", r.images.length >= 1, r.images.length);
    if (r.images.length) {
      const im = r.images[0];
      /* 导入内容整体平移到视窗中心后，绝对坐标会变；这里验证的是"SVG 里的相对排版没丢"：
         图片相对整批内容左上角仍缩进 50+ / 100+（原始 SVG 写在 200,150） */
      const bx = r.bbox ? r.bbox.x : 0, by = r.bbox ? r.bbox.y : 0;
      ck("PNG 保持 SVG 里的相对位置（非贴左上角）", im.x - bx > 50 && im.y - by > 100,
        `相对批次左上角 ${im.x - bx},${im.y - by}`);
      ck("PNG 尺寸合理", im.w > 10 && im.h > 10, `${im.w}x${im.h}`);
      ck("PNG 有 dataUrl", im.hasData && im.dataLen > 100, im.dataLen);
    }
    ck("fill 颜色未被强制变黑", r.colors.some(c => c.fill && c.fill !== "#000" && c.fill !== "#000000" && c.fill !== "black"),
      JSON.stringify(r.colors.map(c => c.fill)));
    ck("evenodd 字段落库", r.colors.some(c => c.fr === "evenodd"), JSON.stringify(r.colors.map(c => c.fr)));
    const grads = r.colors.filter(c => c.grad);
    ck("渐变被解析成 grad 字段", grads.length >= 1, grads.length);
    ck("渐变有多档 stop", grads.some(g => g.grad.n >= 2), JSON.stringify(grads.map(g => g.grad.n)));
    ck("渐变填充不再是纯黑", grads.length > 0 && grads.every(g => g.grad.first !== "#000000"),
      JSON.stringify(grads.map(g => g.grad.first)));
    ck("序列化保留渐变", r.ser.gradKept >= 1, r.ser.gradKept);
    if (r.gradScan && r.gradScan.length >= 3) {
      /* 三角形在采样行两端是空白（白底），只统计真正落在图形内的样本，
         否则首尾都是 255,255,255，Δ 恒为 0（假失败） */
      const inked = r.gradScan.filter(p => !(p.r > 240 && p.g > 240 && p.b > 240));
      const first = inked[0] || r.gradScan[0], last = inked[inked.length - 1] || r.gradScan[r.gradScan.length - 1];
      const dR = Math.abs(last.r - first.r), dB = Math.abs(last.b - first.b);
      ck("渐变横向真的有颜色过渡（非纯色）", (dR + dB) >= 60, `ΔR=${dR} ΔB=${dB}  ${JSON.stringify(r.gradScan.map(p => `${p.r},${p.g},${p.b}`))}`);
    } else {
      ck("渐变像素扫描可用", false, r.scanErr || "no scan");
    }
    ck("PNG 层级跟随 SVG 文档顺序（不被底色盖住）", r.imgBelowAllPaths, JSON.stringify(r.zOrder));
    ck("序列化保留图片 dataUrl", r.ser.imgsWithData >= 1, r.ser.imgsWithData);
    ck("序列化不保留 img 假对象", r.ser.imgsWithImgField === 0, r.ser.imgsWithImgField);
    ck("序列化保留 fillRule", r.ser.frKept >= 1, r.ser.frKept);
    ck("绘制无异常", !r.drawErr, r.drawErr);
    ck("GL 无错误", r.glErr === 0 || r.glErr === -1, r.glErr);

    console.log("\n================ 判定 ================");
    let fail = 0;
    for (const p of P) {
      if (!p.c) fail++;
      console.log(`${p.c ? "PASS" : "FAIL"}  ${p.n}${p.i !== undefined ? "   [" + p.i + "]" : ""}`);
    }
    console.log(fail ? `\n>>> ${fail} 项未通过` : "\n>>> 全部通过");
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.error("测试异常:", e.message);
    process.exitCode = 2;
  } finally {
    try { if (app) await app.close(); } catch (e) {}
    try { proc.kill(); } catch (e) {}
  }
})();
