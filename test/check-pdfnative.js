/* PDF 走系统栅格器（1.4.92）—— Windows.Data.Pdf
     ① 引擎在位：pdf.ps1 + powershell + 桥，三者缺一就是"导入还是 pdf.js"
     ② 元信息：页数 / 每页点尺寸（渲染层靠它算缩放，不靠猜）
     ③ 真渲染：像素级验证 —— 白纸、黑字、蓝线、红绿两块色块，位置与颜色都对
     ④ 适配层：pdfNativeDoc 的 getPage/getViewport/render 与 pdf.js 同形，
        pdfPageToObj / pdfThumb 一行不改也能跑（这是"换引擎不动主链路"的关键）
     ⑤ 会话生命周期：一页渲染完 PDF 不用重传；close 之后 no-session；临时文件会清

   用法：node verify/check-pdfnative.js */
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9494;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

/* 两页测试 PDF（与 build/_audit 里那份同构）：第 1 页文字 + 蓝线 + 红绿两块；
   第 2 页三条黑色横杠 + 小字。手写 xref，不依赖任何库。 */
function buildPdf() {
  const p1 = `BT /F1 36 Tf 60 760 Td (Page ONE - vector text) Tj ET
0.1 0.4 0.9 RG 3 w 60 600 m 520 600 l S
BT /F1 18 Tf 60 560 Td (The quick brown fox 0123456789) Tj ET
0.9 0.2 0.2 rg 80 320 200 160 re f
0.2 0.6 0.3 rg 320 320 200 160 re f`;
  const p2 = `BT /F1 30 Tf 60 760 Td (Page TWO - raster check) Tj ET
0.05 0.05 g 60 640 480 40 re f 60 580 480 40 re f 60 520 480 40 re f`;
  const pages = [p1, p2];
  const n = pages.length;
  const pageIds = [], contIds = [];
  let next = 3;
  for (let i = 0; i < n; i++) { pageIds.push(next++); contIds.push(next++); }
  const font = next;
  const out = ["%PDF-1.4\n"], offs = [];
  const push = (num, body) => { offs[num] = Buffer.byteLength(out.join(""), "latin1"); out.push(num + " 0 obj\n" + body + "\nendobj\n"); };
  push(1, "<< /Type /Catalog /Pages 2 0 R >>");
  push(2, "<< /Type /Pages /Kids [" + pageIds.map(i => i + " 0 R").join(" ") + "] /Count " + n + " >>");
  pages.forEach((p, i) => {
    push(pageIds[i], "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 " + font + " 0 R >> >> /Contents " + contIds[i] + " 0 R >>");
    push(contIds[i], "<< /Length " + Buffer.byteLength(p, "latin1") + " >>\nstream\n" + p + "\nendstream");
  });
  push(font, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const body = out.join("");
  let xref = body + "xref\n0 " + (font + 1) + "\n0000000000 65535 f \n";
  for (let i = 1; i <= font; i++) xref += String(offs[i]).padStart(10, "0") + " 00000 n \n";
  xref += "trailer\n<< /Size " + (font + 1) + " /Root 1 0 R >>\nstartxref\n" + Buffer.byteLength(body, "latin1") + "\n%%EOF\n";
  return Buffer.from(xref, "latin1");
}

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const pdfB64 = buildPdf().toString("base64");
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-pdfn-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const page = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await page.waitForLoadState("domcontentloaded");
    await sleep(3000);

    console.log("\n① 引擎在位");
    const st = await page.evaluate(() => window.pdfRaster ? window.pdfRaster.stat() : null);
    ok(!!st && st.ok === true, "pdf.ps1 与系统组件都在（pdfRaster.stat）", JSON.stringify(st));
    ok(!!(await page.evaluate(() => window.pdfRaster && typeof window.pdfRaster.load === "function")),
      "preload 暴露 pdfRaster.load / render / close", "");

    console.log("\n② 元信息");
    const info = await page.evaluate(b => window.pdfRaster.load({ b64: b }), pdfB64);
    ok(info && info.ok === true, "load 成功", JSON.stringify(info && info.error || ""));
    ok(info && info.pageCount === 2, "页数 = 2", String(info && info.pageCount));
    ok(info && (info.pages || []).length === 2 &&
      Math.abs(info.pages[0].w - 793.3) < 2 && Math.abs(info.pages[0].h - 1122.7) < 2,
      "每页点尺寸（595×842pt → 793×1123 DIP）",
      info && info.pages[0] ? `${info.pages[0].w.toFixed(1)}×${info.pages[0].h.toFixed(1)}` : "");
    ok(info && /windows\.data\.pdf/.test(String(info.engine)), "引擎标识是 windows.data.pdf", String(info && info.engine));
    console.log("       解析耗时 " + (info && info.ms) + "ms");

    console.log("\n③ 真渲染（像素级）");
    const rep = await page.evaluate(async (o) => {
      const r = await window.pdfRaster.render({ id: o.id, pages: [1], maxW: 800, dpi: 96 });
      if (!r || !r.ok) return { err: (r && r.error) || "no-pages" };
      const pg = r.pages[0];
      const im = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = pg.dataUrl; });
      const c = document.createElement("canvas"); c.width = im.width; c.height = im.height;
      const g = c.getContext("2d", { willReadFrequently: true });
      g.drawImage(im, 0, 0);
      const at = (fx, fy) => {
        const d = g.getImageData(Math.round(c.width * fx), Math.round(c.height * fy), 1, 1).data;
        return [d[0], d[1], d[2]];
      };
      /* 声明：白纸、红块（左）、绿块（右）、蓝线 */
      const isRed = (p) => p[0] > 150 && p[1] < 90 && p[2] < 90;
      const isGreen = (p) => p[1] > 110 && p[0] < 110 && p[2] < 110;
      const isBlue = (p) => p[2] > 150 && p[0] < 110;
      /* PDF 用户空间原点在**左下角**，canvas 在左上角 —— 采样点必须换算，不能照抄 PDF 坐标：
         红块 re 80 320 200 160 → 中心 (180, 400) → canvas (180/595, 1-400/842)=(0.30,0.53)
         绿块 re 320 320 200 160 → 中心 (420, 400) → (0.71,0.53)
         蓝线 y=600（底算）→ canvas y=(842-600)/842=0.287 */
      const white = at(0.5, 0.05);
      const red = at(0.30, 0.52);
      const green = at(0.71, 0.52);
      /* 蓝线：3pt 的线在 1.33px/pt 下只有 ~4px 高，靠"定点采样"很容易差一行就取样到白纸。
         改成整列扫一遍取 B-R 最大的那一行 —— 只要线上有像素就一定能找到。 */
      let blue = [0, 0, 0], blueY = -1;
      for (let y = 0; y < c.height; y++) {
        const d = g.getImageData(Math.round(c.width * 0.5), y, 1, 1).data;
        if (d[2] - d[0] > blue[2] - blue[0]) { blue = [d[0], d[1], d[2]]; blueY = y / c.height; }
      }
      let dark = 0;
      const full = g.getImageData(0, 0, c.width, c.height).data;
      for (let p = 0; p < full.length; p += 4) if ((full[p] * 77 + full[p + 1] * 150 + full[p + 2] * 29) >> 8 < 70) dark++;
      return { w: c.width, h: c.height, white, red, green, blue, blueY, dark, ms: r.ms };
    }, { id: info.id });
    ok(!rep.err, "render 返回了页（不是 no-session / bad-pages）", String(rep.err || ""));
    ok(rep.w >= 790 && rep.w <= 810, "宽度按 maxW=800 落地（不是写死 1240）", `${rep.w}×${rep.h}`);
    ok(rep.white && rep.white[0] > 240 && rep.white[1] > 240 && rep.white[2] > 240,
      "纸是白的（没渲染出黑底/透明）", JSON.stringify(rep.white));
    ok(rep.red && rep.red[0] > 150 && rep.red[1] < 90 && rep.red[2] < 90,
      "红色块位置正确（re 80 320 200 160 → 0.30,0.52）", JSON.stringify(rep.red));
    ok(rep.green && rep.green[1] > 110 && rep.green[0] < 110,
      "绿色块位置正确（re 320 320 200 160 → 0.71,0.52）", JSON.stringify(rep.green));
    ok(rep.blue && rep.blue[2] - rep.blue[0] > 60,
      "蓝色矢量线画出来了（整列扫出 B-R 最大的一行）", JSON.stringify(rep.blue) + " @y=" + (rep.blueY||0).toFixed(3));
    ok(rep.dark > 200, "文字是黑的（有足够多的墨点）", `${rep.dark} 个深色像素`);
    console.log("       渲染耗时 " + rep.ms + "ms（含起进程）");

    console.log("\n④ 适配层：与 pdf.js 同形，主链路不改");
    const adapt = await page.evaluate(async (o) => {
      newBoard("PDF 栅格器回归");
      await new Promise(r => setTimeout(r, 500));
      const info2 = { id: o.id, pageCount: o.pageCount, pages: o.pages, engine: "windows.data.pdf" };
      pdfDoc = pdfNativeDoc(info2);
      const pg = await pdfDoc.getPage(1);
      const vp = pg.getViewport({ scale: 1.5 });
      const c = document.createElement("canvas");
      c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      const g = c.getContext("2d", { willReadFrequently: true });
      g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
      await pg.render({ canvasContext: g, viewport: vp }).promise;
      const d = g.getImageData(0, 0, c.width, c.height).data;
      let dark = 0;
      for (let p = 0; p < d.length; p += 4) if (d[p] < 120) dark++;
      /* 真链路：pdfPageToObj（插入白板用的就是它） */
      const obj = await pdfPageToObj(1);
      return { vw: c.width, vh: c.height, dark, view: pg.view.slice(), objW: obj.w, objH: obj.h, durl: String(obj.dataUrl).slice(0, 22) };
    }, { id: info.id, pageCount: info.pageCount, pages: info.pages });
    ok(adapt.view[2] > 700 && adapt.view[3] > 1000, "getPage().view 给出点尺寸（pdf.js 同形）", JSON.stringify(adapt.view.map(v => Math.round(v))));
    ok(adapt.vw > 1100 && adapt.vh > 1600, "getViewport({scale:1.5}) 尺寸正确", `${adapt.vw}×${adapt.vh}`);
    ok(adapt.dark > 2000, "适配层 render 真的把像素画到了目标 canvas", `${adapt.dark} 个深色像素`);
    ok(adapt.objW === 700 && adapt.objH > 900, "pdfPageToObj 一行不改就跑通（宽 700、高按比例）", `${adapt.objW}×${adapt.objH}`);
    ok(/^data:image\/png;base64/.test(adapt.durl), "产物是 PNG dataURL", adapt.durl);

    console.log("\n⑤ 会话生命周期");
    const life = await page.evaluate(async (o) => {
      const before = await window.pdfRaster.render({ id: o.id, pages: [2], maxW: 400, dpi: 96 });
      const bad = await window.pdfRaster.render({ id: o.id, pages: [99], maxW: 400 });
      const closed = await window.pdfRaster.close({ id: o.id });
      const after = await window.pdfRaster.render({ id: o.id, pages: [1], maxW: 400 });
      return {
        p2ok: !!(before && before.ok && before.pages.length === 1),
        p2w: before && before.pages[0] ? before.pages[0].w : 0,
        badErr: (bad && bad.error) || "",
        closed: !!(closed && closed.ok),
        afterErr: (after && after.error) || ""
      };
    }, { id: info.id });
    ok(life.p2ok && life.p2w >= 390 && life.p2w <= 410, "第二页不用重传 PDF 就能渲染", `${life.p2w}px`);
    ok(life.badErr === "bad-pages", "越界页号被挡回（bad-pages）", life.badErr);
    ok(life.closed, "close 返回 ok", String(life.closed));
    ok(life.afterErr === "no-session", "close 之后同一 id 渲染会 no-session（临时文件已删）", life.afterErr);

    await page.evaluate(async () => { const w = ms => new Promise(r => setTimeout(r, ms)); if (typeof goList === "function") { goList(); await w(200); } });
  } catch (e) {
    fail++;
    console.log("  FAIL 运行异常：" + (e && e.message));
  } finally {
    try { proc.kill(); } catch (e) { }
  }
  console.log(`\n== check-pdfnative: ${pass} pass / ${fail} fail ==`);
  process.exit(fail ? 1 : 0);
})();
