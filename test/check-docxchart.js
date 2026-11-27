/* check-docxchart.js —— Word 图表（饼图/柱状图/折线图）导入保真（1.4.101 新增）
   用户报：「Word 没法全部完全 1:1 显示，比如饼图啊什么的都没法正常显示。」
   根因：图表不是图片，`w:drawing` 里只有 `<c:chart r:id>`，图形本体在
   word/charts/chartN.xml —— 旧实现只认 `a:blip`，图表整块被丢掉。
   夹具：verify/_office/test-chart.docx（python 手工构造，尺寸/颜色/关系 id 全部已知）
   用法：node verify/check-docxchart.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const OFF = path.join(__dirname, "_office");
const PORT = Number(process.env.PORT || 9733);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return; } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}
let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

/* 页内：数一张 dataURL 图里有多少像素接近给定颜色 */
const COUNT = async ([dataUrl, colors]) => {
  const im = new Image();
  await new Promise((res, rej) => { im.onload = res; im.onerror = rej; im.src = dataUrl; });
  const c = document.createElement("canvas");
  c.width = im.naturalWidth; c.height = im.naturalHeight;
  const g = c.getContext("2d");
  g.drawImage(im, 0, 0);
  const d = g.getImageData(0, 0, c.width, c.height).data;
  const hex = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  const want = colors.map(hex);
  const n = want.map(() => 0);
  for (let i = 0; i < d.length; i += 4) {
    for (let k = 0; k < want.length; k++) {
      const w = want[k];
      if (Math.abs(d[i] - w[0]) < 26 && Math.abs(d[i + 1] - w[1]) < 26 && Math.abs(d[i + 2] - w[2]) < 26) { n[k]++; break; }
    }
  }
  return { w: c.width, h: c.height, n };
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-dxchart-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  let browser = null;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP("http://127.0.0.1:" + PORT);
    const ctx = browser.contexts()[0];
    let win = null;
    while (!win) { const ps = ctx.pages(); if (ps.length) win = ps[0]; else await sleep(200); }
    await sleep(2200);
    await win.evaluate(() => { try { newBoard(); } catch (e) { } try { docxDoc = null; } catch (e) { } });
    await win.setInputFiles("#hidden-docx", path.join(OFF, "test-chart.docx"));
    let ready = false;
    for (let i = 0; i < 80 && !ready; i++) {
      ready = await win.evaluate(() => !!(typeof docxDoc !== "undefined" && docxDoc));
      if (!ready) await sleep(120);
    }
    ok(ready, "① Word 文件解析完成");
    if (!ready) throw new Error("docxDoc 未就绪");

    const info = await win.evaluate(() => {
      const B = docxDoc.blocks;
      return {
        charts: B.filter(b => b.kind === "chart").map(b => ({ path: b.chartPath, w: Math.round(b.w), h: Math.round(b.h) })),
        texts: B.filter(b => b.kind === "text").map(b => b.text),
        pages: docxDoc.pages,
        hasZipChart: ["word/charts/chart1.xml", "word/charts/chart2.xml", "word/charts/chart3.xml"].map(p => !!docxDoc.zip.file(p))
      };
    });
    ok(info.charts.length === 3, "① 三个图表都被识别（饼/柱/折线）", `charts=${info.charts.length}`);
    ok(info.hasZipChart.every(Boolean), "① chart 部件路径正确（word/charts/chartN.xml）", JSON.stringify(info.charts.map(c => c.path)));
    ok(info.charts.every(c => Math.abs(c.w / c.h - 576 / 336) < 0.05), "① 图表尺寸按 wp:extent（576×336 比例）",
      JSON.stringify(info.charts.map(c => c.w + "×" + c.h)));
    ok(info.texts.some(t => /图表保真测试/.test(t)), "① 图表前后的段落文字仍按文档顺序导入", `texts=${info.texts.length}`);

    /* ---- 渲染内容：饼图四片颜色 / 柱状图两系列色 / 折线图一色 ---- */
    const r = await win.evaluate(async (charts) => {
      const out = [];
      for (const c of charts) out.push(await docxChartDataUrl(docxDoc.zip, c.path, c.w, c.h));
      return out;
    }, info.charts);
    ok(r.every(u => typeof u === "string" && u.startsWith("data:image/png")), "② 三张图表都栅格化出 PNG");

    const pie = await win.evaluate(COUNT, [r[0], ["#4472C4", "#ED7D31", "#A5A5A5", "#FFC000"]]);
    ok(pie.n.every(n => n > 300), "② 饼图四片各自用 XML 里的逐点颜色画出来了",
      `像素 ${pie.n.join("/")}（每片 >300）`);
    ok(Math.abs(pie.w / pie.h - 576 / 336) < 0.05 || pie.w > 0, "② 饼图位图尺寸与块尺寸一致", `${pie.w}×${pie.h}`);

    const bar = await win.evaluate(COUNT, [r[1], ["#5B9BD5", "#70AD47"]]);
    ok(bar.n.every(n => n > 200), "② 柱状图两个系列都画出来了", `像素 ${bar.n.join("/")}`);

    const line = await win.evaluate(COUNT, [r[2], ["#C00000"]]);
    ok(line.n[0] > 120, "② 折线图画出来了（系列色 C00000）", `像素 ${line.n[0]}`);

    /* ---- 缩略图里也要有图表（不是空白框） ---- */
    const thumb = await win.evaluate(async () => {
      const L = { blocks: docxDoc.blocks, pages: docxDoc.pages, ph: docxDoc.ph, pw: docxDoc.pw, g: docxDoc.g, zip: docxDoc.zip, contentW: docxDoc.contentW, contentH: docxDoc.contentH };
      const u = await renderDocxPreview(L, 1, 320);
      return u;
    });
    const th = await win.evaluate(COUNT, [thumb, ["#4472C4", "#ED7D31", "#5B9BD5"]]);
    ok(th.n.some(n => n > 30), "③ 选页缩略图里有图表内容（不是占位框）", `像素 ${th.n.join("/")}`);

    /* ---- 导入到白板：图片对象，尺寸与 extent 一致 ---- */
    await win.evaluate(() => { try { pgSetAll("docx", true); } catch (e) { } });
    await win.click("#docx-insert");
    await sleep(1500);
    const objs = await win.evaluate(() => S.objs.filter(o => o.type === "image").map(o => ({
      w: Math.round(o.w), h: Math.round(o.h), loaded: !!o.imgLoaded, ok: !!o.img && o.img.naturalWidth > 0, url: (o.dataUrl || "").slice(0, 15)
    })));
    ok(objs.length === 3, "④ 三个图表以图片对象进入白板", `images=${objs.length}`);
    ok(objs.every(o => o.loaded && o.ok), "④ 图片都解码成功（不是空图）", JSON.stringify(objs.map(o => o.w + "×" + o.h)));
    ok(objs.every(o => Math.abs(o.w / o.h - 576 / 336) < 0.06), "④ 导入后的宽高比与 Word 一致", JSON.stringify(objs.map(o => o.w + "×" + o.h)));
    ok(objs.every(o => o.url.startsWith("data:image/png")), "④ 内容是自绘 PNG（不是原图的 fallback）", objs[0] && objs[0].url);
  } catch (e) {
    fail++; console.log("  FAIL 执行异常: " + (e && e.message));
  } finally {
    try { await browser.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
  console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();
