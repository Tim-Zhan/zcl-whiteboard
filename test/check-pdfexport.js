/* PDF 导出回归（1.4.76）
   ⚠ 别和 `check-pdf.js` 搞混：那套测的是 **PDF 导入**；这套测 **导出**。
   实现：`buildSVG()` 的矢量产物 → 单页 HTML（@page 尺寸 = 画布尺寸）→ 主进程
   `webContents.printToPDF`（隐藏窗口）→ 写盘。零新依赖、离线、矢量。
   本套钉五件事：
     ① preload 暴露了 pdfBridge.export
     ② 导出面板有 PDF 选项，页面里有 exportPDF
     ③ 真跑一次（给 path 绕过对话框）→ 文件以 %PDF- 开头、大小合理
     ④ 只有笔迹的板子导出的 PDF 里【没有位图 XObject】（/Subtype /Image）
        —— 这是"矢量"的判据；有它说明被光栅化了，放大照样糊
     ⑤ 页面尺寸与画布尺寸一致（不是默认 A4）
   用法：node verify/check-pdfexport.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os"), fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9599);
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  let pass = 0, fail = 0;
  const ok = (c, m, x) => { if (c) { pass++; console.log("  PASS " + m + (x ? "   [" + x + "]" : "")); } else { fail++; console.log("  FAIL " + m + (x ? "   [" + x + "]" : "")); } };
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const out = path.join(os.tmpdir(), "wb-check-pdfexport-" + process.pid + ".pdf");
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-pdfexp-" + process.pid)], { stdio: "ignore", env });
  try {
    let ready = false;
    for (let i = 0; i < 140 && !ready; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); ready = r.ok; } catch (e) { } if (!ready) await sleep(400); }
    const br = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = br.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || br.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(3200);
    const errs = []; win.on("pageerror", e => errs.push(String(e && e.message || e)));

    const api = await win.evaluate(() => ({
      bridge: !!(window.pdfBridge && typeof window.pdfBridge.export === "function"),
      opts: (() => { const s = document.querySelector("#exp-fmt"); return s ? Array.from(s.options).map(o => o.value) : []; })(),
      fn: typeof exportPDF
    }));
    ok(api.bridge, "① preload 暴露 pdfBridge.export");
    ok(api.opts.indexOf("pdf") >= 0, "② 导出面板有 PDF 选项", JSON.stringify(api.opts));
    ok(api.fn === "function", "② 页面里有 exportPDF 且可用", api.fn);

    /* 造一块只有笔迹的板子，用与 exportPDF 完全相同的 HTML 组装（尺寸从 buildSVG 头里取） */
    const gen = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      S.boards.push({ id: "pdf-" + Date.now(), name: "pdfprobe", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(S.boards[S.boards.length - 1].id);
      await wait(400); goCanvas(); await wait(300);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.objs = []; S.sel = []; S.bg = "#ffffff"; S.grid = "none"; S.zoom = 1; S.pan = { x: 0, y: 0 };
      for (let i = 0; i < 12; i++) {
        const pts = [];
        for (let k = 0; k < 30; k++) pts.push({ x: 120 + k * 12, y: 120 + i * 34 + Math.sin(k / 3) * 10, p: 0.7 });
        S.objs.push({ id: "p" + i, type: "stroke", color: "#111", base: 4, points: pts, z: Date.now() + i });
      }
      bumpScene(); _forceFull = true; draw(); await wait(300);
      const svg = buildSVG();
      const m = /<svg[^>]*?\bwidth="([\d.]+)"[^>]*?\bheight="([\d.]+)"/.exec(svg);
      const w = m ? Math.round(Number(m[1])) : 1600, h = m ? Math.round(Number(m[2])) : 900;
      const html = "<!doctype html><html><head><meta charset=\"utf-8\"><style>"
        + "@page{size:" + w + "px " + h + "px;margin:0}"
        + "html,body{margin:0;padding:0;background:#fff}"
        + "svg{display:block;width:" + w + "px;height:" + h + "px}"
        + "</style></head><body>" + svg + "</body></html>";
      return { w, h, htmlLen: html.length, hasPath: /<path /.test(svg), html };
    });

    const r = await win.evaluate(async (a) => await window.pdfBridge.export(a.html, "probe.pdf", a.path),
      { html: gen.html, path: out });

    ok(!!r && r.ok === true, "③ 导出成功（指定路径，不弹对话框）", JSON.stringify(r && { ok: r.ok, bytes: r.bytes, err: r.error }));
    ok(fs.existsSync(out), "③ PDF 文件已落盘", out);
    if (fs.existsSync(out)) {
      const buf = fs.readFileSync(out);
      const head = buf.slice(0, 5).toString("latin1");
      const s = buf.toString("latin1");
      ok(head === "%PDF-", "③ 文件头是 %PDF-", "head=" + head);
      ok(buf.length > 1000, "③ 体积合理（不是空壳）", buf.length + "B");
      const imgs = (s.match(/\/Subtype\s*\/Image/g) || []).length;
      ok(imgs === 0, "④ PDF 里没有位图 XObject（真矢量，放大不糊）", "ImageObjects=" + imgs);
      ok(/\/Type\s*\/Page[^s]/.test(s), "④ 含页面对象");
      const mb = /\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/.exec(s);
      const expW = gen.w * 0.75, expH = gen.h * 0.75;
      ok(!!mb && Math.abs(Number(mb[1]) - expW) / expW < 0.05 && Math.abs(Number(mb[2]) - expH) / expH < 0.05,
        "⑤ 页面尺寸 = 画布尺寸（不是默认 A4）",
        mb ? `${mb[1]}x${mb[2]}pt 期望 ${expW.toFixed(0)}x${expH.toFixed(0)}pt` : "未找到 MediaBox");
    }
    ok(errs.length === 0, "⑥ 无页面错误", errs.slice(0, 2).join(" | "));

    console.log(`\n  结果：${pass} PASS / ${fail} FAIL`);
    console.log(`__WB_RESULT__ pass=${pass} fail=${fail}`);
  } catch (e) {
    console.log("  异常：" + ((e && e.stack) || e));
    console.log(`__WB_RESULT__ pass=${pass} fail=${fail + 1}`);
  } finally {
    try { proc.kill(); } catch (e) { }
    try { fs.unlinkSync(out); } catch (e) { }
    await sleep(300);
    process.exit(fail ? 1 : 0);
  }
})();
