/* check-importpicker.js —— 导入页选择器（1.4.57 新增）
   官方导入 PDF/PPT/Word 给的是"每页一张预览图"的网格，可单选、多选或全导入。
   1.4.56 及以前只有一个页码输入框，Word 连页选择都没有。
   本套钉住三件事：
     ① 每页一张真缩略图（PPT 3 页 → 3 张；Word 虚拟分页 → 2 页）；
     ② 多选只导选中的页、多页纵向排开不重叠；
     ③ 一张不勾时，页码输入框仍是"单页快捷方式"（旧用法不变）。
   样本：_office/gen_samples.py 生成（test-3slides.pptx / test-2pages.docx）
   用法：node verify/check-importpicker.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os"), FS = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9689);
const OFF = path.join(__dirname, "_office");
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

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-pick-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);
    const errs = []; win.on("pageerror", e => errs.push(String(e && e.message || e)));

    const reset = async () => {
      await win.evaluate(() => { S.objs = []; S.sel = []; bumpScene(); draw(); const t = $("#toast"); if (t) t.textContent = ""; });
      await sleep(160);
    };
    const grid = kind => win.evaluate(k => {
      const g = $("#" + k + "-grid");
      const cards = g ? [...g.querySelectorAll(".pg-card")] : [];
      const ims = g ? [...g.querySelectorAll(".thumb img")] : [];
      return {
        shown: $("#modal-" + k).classList.contains("show"),
        cards: cards.length,
        thumbs: ims.length,
        thumbOk: ims.filter(i => i.naturalWidth > 40 && i.naturalHeight > 20).length,
        total: ($("#" + k + "-total") || {}).textContent || "",
        info: ($("#" + k + "-selinfo") || {}).textContent || "",
        btn: ($("#" + k + "-insert") || {}).textContent || "",
      };
    }, kind);

    /* ================= PPT：3 页 ================= */
    await reset();
    await win.setInputFiles("#hidden-pptx", path.join(OFF, "test-3slides.pptx"));
    await sleep(2600);
    const g1 = await grid("pptx");
    ok(g1.shown && g1.cards === 3, "① PPT 按页生成 3 张卡片", JSON.stringify({ cards: g1.cards, total: g1.total }));
    ok(/共\s*3\s*页/.test(g1.total), "① 页数文本与幻灯片数一致", g1.total);
    ok(g1.thumbs === 3 && g1.thumbOk === 3, "① 每页都真的画出了缩略图（不是占位）", g1.thumbs + "/" + g1.thumbOk);

    /* 勾第 1、2 页（第 2 页只有一张小图 —— 正好验"缩放基准是画幅不是内容包围盒"） */
    await win.click('#pptx-grid .pg-card[data-no="1"]');
    await win.click('#pptx-grid .pg-card[data-no="2"]');
    const g2 = await grid("pptx");
    ok(g2.info === "已选 2 页" && /导入 2 页/.test(g2.btn), "② 多选后计数与按钮文案同步", g2.info + " / " + g2.btn);

    await win.click("#pptx-insert");
    await sleep(2800);
    const p2 = await win.evaluate(() => {
      const by = {}; S.objs.forEach(o => by[o.type] = (by[o.type] || 0) + 1);
      const txt = S.objs.filter(o => o.type === "text").map(o => ({ t: o.text, y: Math.round(o.y), fs: o.fontSize }));
      return { n: S.objs.length, by, txt, toast: ($("#toast") || {}).textContent || "" };
    });
    const names = p2.txt.map(t => t.t).join(",");
    ok(/SLIDE-ONE/.test(names) && /SLIDE-TWO/.test(names), "③ 选中的两页都导入了", names);
    ok(!/SLIDE-THREE/.test(names), "③ 没选的页不会混进来", names);
    ok(p2.by.image === 1 && p2.by.text === 2, "③ 只导选中页的对象（第 2 页的图跟着来，第 3 页不在）", JSON.stringify(p2.by));
    const ys = p2.txt.map(t => t.y).sort((a, b) => a - b);
    ok(ys.length === 2 && ys[1] - ys[0] > 100, "④ 两页纵向排开，不重叠在同一位置", JSON.stringify(ys));
    /* 同一份 PPT 的两页必须是同一倍率（画幅 1280×720 → 800 宽，sc=0.625 → 字号 11、页高 450+40） */
    const fss = p2.txt.map(t => t.fs);
    ok(fss[0] === fss[1] && fss[0] <= 14, "④ 两页缩放基准一致（按幻灯片画幅，不按该页内容包围盒）", "fontSize=" + JSON.stringify(fss));
    ok(Math.abs((ys[1] - ys[0]) - 490) <= 24, "④ 页高按画幅算（450 + 40 间距），不是按内容高度", "Δy=" + (ys[1] - ys[0]));

    /* ================= PPT：不勾卡片 → 页码输入框仍是单页快捷方式 ================= */
    await reset();
    await win.setInputFiles("#hidden-pptx", path.join(OFF, "test-3slides.pptx"));
    await sleep(2600);
    await win.evaluate(() => { const ip = $("#pptx-page"); ip.value = "2"; });
    const g3 = await grid("pptx");
    ok(g3.info === "已选 0 页", "⑤ 一张不勾时保持 0 页选择", g3.info);
    await win.click("#pptx-insert");
    await sleep(2800);
    const p3 = await win.evaluate(() => {
      const by = {}; S.objs.forEach(o => by[o.type] = (by[o.type] || 0) + 1);
      const txt = S.objs.filter(o => o.type === "text").map(o => o.text).join(",");
      return { n: S.objs.length, by, txt, toast: ($("#toast") || {}).textContent || "" };
    });
    ok(/SLIDE-TWO/.test(p3.txt) && !/SLIDE-ONE|SLIDE-THREE/.test(p3.txt), "⑤ 跳页输入框仍能只导指定那一页（旧用法不回退）", p3.txt);
    ok(p3.by.image === 1, "⑤ 那一页的图片也一起导入", JSON.stringify(p3.by));

    /* ================= Word：虚拟分页 2 页 ================= */
    await reset();
    await win.setInputFiles("#hidden-docx", path.join(OFF, "test-2pages.docx"));
    await sleep(2800);
    const d1 = await grid("docx");
    ok(d1.shown && d1.cards === 2, "⑥ Word 按内容高度切成 2 个虚拟页", JSON.stringify({ cards: d1.cards, total: d1.total }));
    ok(d1.thumbs === 2 && d1.thumbOk === 2, "⑥ 两个虚拟页都有缩略图", d1.thumbs + "/" + d1.thumbOk);

    await win.click('#docx-grid .pg-card[data-no="2"]');
    await win.click("#docx-insert");
    await sleep(2800);
    const d2 = await win.evaluate(() => {
      const by = {}; S.objs.forEach(o => by[o.type] = (by[o.type] || 0) + 1);
      const txt = S.objs.filter(o => o.type === "text").map(o => o.text);
      /* 1.4.58：分页按 Word 的页面几何算，页边界不再是"总高÷880"这种能把段落切一半的切法，
         所以"第 2 页有几段"只能以【排版结果本身】为准 —— 用 docxDoc 里 page===1 的块做基准。 */
      const want = docxDoc.blocks.filter(b => b.page === 1);
      return { n: S.objs.length, by, txt,
        wantText: want.filter(b => b.kind === "text").length,
        wantImg: want.filter(b => b.kind === "image").length,
        p1Texts: docxDoc.blocks.filter(b => b.page === 0 && b.kind === "text").map(b => b.text),
        first: want.filter(b => b.kind === "text")[0] && want.filter(b => b.kind === "text")[0].text,
        toast: ($("#toast") || {}).textContent || "" };
    });
    const p1set = new Set(d2.p1Texts);
    ok(!d2.txt.some(t => p1set.has(t)), "⑦ 只勾第 2 页 → 第 1 页的段落不导入",
      "第 1 页共 " + d2.p1Texts.length + " 段，重复 " + d2.txt.filter(t => p1set.has(t)).length + " 段");
    /* by 只统计"出现过的类型"，没图时是 undefined —— 不能直接和期望的 0 比 */
    ok(d2.txt.length === d2.wantText && (d2.by.image || 0) === d2.wantImg && !!d2.first,
      "⑦ 第 2 页内容 = 该页排版结果（段数与图片数都对齐）",
      "导入 " + JSON.stringify(d2.by) + " / 期望 text=" + d2.wantText + " image=" + d2.wantImg);
    ok(d2.txt.indexOf(d2.first) >= 0, "⑦ 第 2 页的第一段是页首那一段（不是从半截开始）", String(d2.first));

    /* ================= Word：全选 ================= */
    await reset();
    await win.setInputFiles("#hidden-docx", path.join(OFF, "test-2pages.docx"));
    await sleep(2800);
    await win.evaluate(() => { const a = $("#docx-all"); a.checked = true; a.dispatchEvent(new Event("change")); });
    await sleep(120);
    const g4 = await grid("docx");
    ok(g4.info === "已选 2 页" && /导入 2 页/.test(g4.btn), "⑧ 全选把两页都算上", g4.info + " / " + g4.btn);
    await win.click("#docx-insert");
    await sleep(3200);
    const d3 = await win.evaluate(() => {
      const by = {}; S.objs.forEach(o => by[o.type] = (by[o.type] || 0) + 1);
      return { n: S.objs.length, by, toast: ($("#toast") || {}).textContent || "" };
    });
    ok(d3.by.text === 60 && d3.by.image === 1, "⑧ 全选导入 = 整篇（60 段 + 1 图）", JSON.stringify(d3.by));

    ok(errs.length === 0, "⑨ 全流程无页面异常", errs.length ? errs.slice(0, 2).join(" | ") : "无");
  } catch (e) {
    fail++;
    console.log("  FAIL 脚本异常  [" + (e && e.message || e) + "]");
  } finally {
    console.log("");
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + fail);
    console.log(pass + " PASS / " + fail + " FAIL  (importpicker)");
    try { proc.kill(); } catch (e) { }
    await sleep(400);
  }
})();
