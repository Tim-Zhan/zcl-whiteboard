/* check-pdf.js —— 1.4.31：PDF 导入回归
   事故：① 随包 `js/pdf.worker.min.js` 被截断（251KB / 正常 1.09MB）→ `getDocument()` 永不返回，
        用户看到"选完 PDF 没反应"，严重时渲染进程直接崩；
        ② 插入那行写成了裸标识符 `img`（应为 `img:cv`）→ ReferenceError 打断 then，插入永远不执行，
        而且没有任何提示（toast 停在"正在渲染…"）；
        ③ 拖 PDF 进窗口被判"不支持的文件类型"，拖到列表页则完全无反应。
   本套验证：
     ① worker 完整性判定（完整=true / 截断=false / 空=false）
     ② 超时闸门真的会 reject（防止将来又出现"永远 pending"）
     ③ 菜单路径：选文件 → 弹页选择（共 N 页）→ 插入 → 得到 1 个已加载的 image
     ④ 插入的图真的画在画布上（像素不是纯白）
     ⑤ 拖拽路径：drop 一个 PDF → 同样能插入（不再"不支持的文件类型"）
     ⑥ 插入后 undo 能撤掉（走 commit）
   用法：node verify/check-pdf.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os"), fs = require("fs");
const { chromium } = require("playwright-core");
const { makePdf } = require("./_pdf-sample");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9691;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const pdfPath = makePdf(path.join(os.tmpdir(), "wb-pdf-check-" + process.pid + ".pdf"));
  const b64 = fs.readFileSync(pdfPath).toString("base64");
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-pdfchk-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);

    /* ---------- ①② 纯函数 ---------- */
    const unit = await win.evaluate(async () => {
      const full = window.pdfWorkerBridge.getWorkerCode();
      const cut = full.slice(0, 250000);
      const head = {
        full: pdfWorkerCodeOk(full),
        cut: pdfWorkerCodeOk(cut),
        empty: pdfWorkerCodeOk(""),
        nul: pdfWorkerCodeOk(null),
        len: full.length
      };
      let timeoutWorks = false;
      try { await pdfWithTimeout(new Promise(() => { }), 250, "太慢"); } catch (e) { timeoutWorks = /太慢/.test(String(e.message)); }
      return { ...head, timeoutWorks };
    });
    ok(unit.full === true, "① 完整 worker 通过完整性判定", "len=" + unit.len);
    ok(unit.cut === false, "① 截断的 worker 被判为不可用（就是这次事故的形态）", "250000 字节");
    ok(unit.empty === false && unit.nul === false, "① 空 / null 不通过", unit.empty + "/" + unit.nul);
    ok(unit.timeoutWorks === true, "② 超时闸门会 reject（不会永远 pending）");

    /* ---------- ③④ 菜单路径 ---------- */
    await win.evaluate(async () => {
      const r = document.getElementById("canvas-holder").getBoundingClientRect();
      window.__rect = { x: r.left, y: r.top, w: r.width, h: r.height };
      goCanvas(); await new Promise(z => setTimeout(z, 400));
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 40, y: 40 }; S.grid = "none"; S.bg = "#ffffff";
      try { setTool("select", true); } catch (e) { }
      S.history = []; S.histIdx = -1; try { pushHist(); } catch (e) { }   /* 基准快照：插入才有的可撤 */
      bumpScene(); _forceFull = true; draw();
      await new Promise(z => requestAnimationFrame(() => requestAnimationFrame(z)));
    });
    const menu = await win.evaluate(async (b64) => {
      const bin = atob(b64); const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      const f = new File([u8], "test.pdf", { type: "application/pdf" });
      const dt = new DataTransfer(); dt.items.add(f);
      const inp = document.getElementById("hidden-pdf");
      inp.files = dt.files;
      inp.dispatchEvent(new Event("change", { bubbles: true }));
      const t0 = Date.now();
      while (Date.now() - t0 < 12000 && !document.getElementById("modal-pdf").classList.contains("show")) await new Promise(z => setTimeout(z, 100));
      const shown = document.getElementById("modal-pdf").classList.contains("show");
      const total = document.getElementById("pdf-total").textContent;
      const maxPage = +document.getElementById("pdf-page").max;
      if (shown) document.getElementById("pdf-insert").click();
      const t1 = Date.now();
      while (Date.now() - t1 < 15000 && !S.objs.some(o => o.type === "image" && o.imgLoaded)) await new Promise(z => setTimeout(z, 120));
      const im = S.objs.find(o => o.type === "image");
      return {
        shown, total, maxPage,
        hasImg: !!im, kind: im && im.img && im.img.constructor && im.img.constructor.name,
        loaded: !!(im && im.imgLoaded), w: im && im.w, h: im && im.h,
        dataUrl: !!(im && /^data:image\/png/.test(im.dataUrl || "")),
        isImage: !!(im && im.img instanceof HTMLImageElement),
        toast: (document.getElementById("toast") || {}).textContent || "",
        n: S.objs.length
      };
    }, b64);
    ok(menu.shown === true, "③ 选完 PDF 弹出页选择框（不再无反应）", menu.toast);
    ok(/共\s*1\s*页/.test(menu.total), "③ 页数正确", menu.total);
    ok(menu.maxPage === 1, "③ 页码输入框上限按真实页数设置", String(menu.maxPage));
    ok(menu.hasImg && menu.n === 1, "③ 插入后画布上有 1 个图片对象", menu.n + " 个对象");
    ok(menu.isImage && menu.kind === "HTMLImageElement", "③ 插入的 img 是真 Image（不是 canvas / 不是裸标识符报错）", menu.kind);
    ok(menu.loaded === true, "③ 图片已加载（不是隐身状态）");
    ok(menu.w === 700 && menu.h > 900, "③ 插入尺寸按 700 宽等比", menu.w + "×" + menu.h);
    ok(menu.dataUrl === true, "③ dataUrl 是可持久化的 PNG dataURL");

    const px = await win.evaluate(() => {
      /* PDF 样例里有一块 200×80pt 的红色矩形，位于页面左上。
         1.4.78：不再按"世界原点"硬取样 —— 插入位置改成"当前视口居中"（与其它导入路径一致），
         取样点必须跟着对象真实几何走。这里直接扫【这个图片对象在屏幕上的整块矩形】，
         统计品红/红色像素数：断言意图不变（真的画出来了），而且更强（不依赖任何写死坐标）。 */
      const g = document.getElementById("wb-canvas").getContext("2d");
      const dpr = window.devicePixelRatio || 1;
      const o = S.objs.find(x => x && x.type === "image");
      if (!o) return { red: 0, err: "没有图片对象" };
      const bb = objBounds(o);
      const x0 = Math.max(0, Math.round((bb.x * S.zoom + S.pan.x) * dpr));
      const y0 = Math.max(0, Math.round((bb.y * S.zoom + S.pan.y) * dpr));
      const w = Math.max(1, Math.round(bb.w * S.zoom * dpr));
      const h = Math.max(1, Math.round(bb.h * S.zoom * dpr));
      const d = g.getImageData(x0, y0, Math.min(w, cv.width - x0), Math.min(h, cv.height - y0)).data;
      let red = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] > 150 && d[i + 1] < 110 && d[i + 2] < 110) red++;
      return { red, box: `${x0},${y0} ${w}×${h}` };
    });
    ok(px.red > 500, "④ 画布上真的画出了 PDF 的红色块（不是空白）", `${px.red} 个红像素 @${px.box || px.err}`);

    /* ---------- ⑥ undo ---------- */
    const undo = await win.evaluate(async () => {
      const before = S.objs.length;
      try { undo(); } catch (e) { }
      await new Promise(z => setTimeout(z, 200));
      return { before, after: S.objs.length };
    });
    ok(undo.after < undo.before, "⑥ 插入可撤销（走了 commit 历史）", undo.before + "→" + undo.after);

    /* ---------- ⑤ 拖拽路径 ---------- */
    const drop = await win.evaluate(async (b64) => {
      S.objs = []; S.sel = []; bumpScene(); _forceFull = true; draw();
      const bin = atob(b64); const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      const f = new File([u8], "drop.pdf", { type: "application/pdf" });
      const dt = new DataTransfer(); dt.items.add(f);
      window.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
      const t0 = Date.now();
      while (Date.now() - t0 < 12000 && !document.getElementById("modal-pdf").classList.contains("show")) await new Promise(z => setTimeout(z, 100));
      const shown = document.getElementById("modal-pdf").classList.contains("show");
      const toast = (document.getElementById("toast") || {}).textContent || "";
      if (!shown) return { shown, toast, inserted: false };
      document.getElementById("pdf-insert").click();
      const t1 = Date.now();
      while (Date.now() - t1 < 15000 && !S.objs.some(o => o.type === "image" && o.imgLoaded)) await new Promise(z => setTimeout(z, 120));
      return { shown, toast, inserted: S.objs.some(o => o.type === "image" && o.imgLoaded), n: S.objs.length };
    }, b64);
    ok(drop.shown === true, "⑤ 拖入 PDF 能进入页选择（不再报「不支持的文件类型」）", drop.toast);
    ok(drop.inserted === true, "⑤ 拖入的 PDF 能正常插入画布", "对象 " + drop.n);

    console.log("\n" + pass + " PASS / " + fail + " FAIL  (pdf)");
    await browser.close();
  } catch (e) {
    console.log("ERR " + (e && e.stack || e));
    fail++;
  } finally {
    try { proc.kill(); } catch (e) { }
    try { fs.unlinkSync(pdfPath); } catch (e) { }
  }
  process.exit(fail ? 1 : 0);
})();
