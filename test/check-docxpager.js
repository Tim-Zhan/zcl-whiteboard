/* check-docxpager.js —— Word 导入的「分页 / 比例」回归（1.4.63 新增）
   用户原话：「word 导入时选页码，每页的内容显示不对，分页不准确，且导入后内容比例失调」。

   1.4.63 查到的五个真根因（全部在本套里钉住，判据只许改强）：
     ① 段前/段后距：docDefaults 的 pPrDefault 没读，段距回落到硬编码「8 磅段后」
        → 每段凭空 +10.67px。实测一份 87 段、Word 只有 2 页的默写模板被算成 4 页。
     ② 行距：`w:spacing w:line` 读进了样式表却从没用于排版 —— 1.5 倍行距的文档少算 1/3 高度。
     ③ 字号：真实文档的字号几乎全写在 **run 的 rPr** 上（实测 21 段里 19 段如此），
        旧代码只读段落标记 → 标题（sz=32）被画成正文大小，观感就是"比例失调"。
     ④ 段落不能跨页：一段长正文被当成一个块，块高 7000px 塞在第 1 页里
        → 预览只有 1 页、缩略图糊成一团、导入后一行压一行。
     ⑤ 段后距能顶出空白页；`w:ind w:right` 完全没读（实测某公文 60 段带 right=1094twips，
        可用宽度少 12% → 行数变多 → 分页继续偏）。

   夹具：verify/_office/test-pager.docx（python zipfile 手工构造，尺寸/字号/段距全部已知）
   用法：node verify/check-docxpager.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os"), FS = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9687);
const OFF = path.join(__dirname, "_office");
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, n, extra) => {
  if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
  else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
};
async function waitCDP() {
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return; } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-pager-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);

    const errs = [];
    win.on("pageerror", e => errs.push(String(e && e.message || e)));
    await win.evaluate(() => { try { newBoard(); } catch (e) { } try { docxDoc = null; } catch (e) { } });
    await win.setInputFiles("#hidden-docx", path.join(OFF, "test-pager.docx"));
    let ready = false;
    for (let i = 0; i < 80; i++) {
      ready = await win.evaluate(() => !!(typeof docxDoc !== "undefined" && docxDoc));
      if (ready) break;
      await sleep(300);
    }
    ok(ready, "① 夹具能解析出页选择器数据");
    if (!ready) throw new Error("夹具没解析出来");

    const L = await win.evaluate(() => {
      const D = docxDoc, B = D.blocks;
      const per = {};
      for (const b of B) { (per[b.page] = per[b.page] || []).push(b); }
      const maxH = B.reduce((a, b) => Math.max(a, b.h), 0);
      const overflow = B.filter(b => b.py + b.h > D.contentH + 2).length;
      const texts = B.filter(b => b.kind === "text");
      const head = texts.find(b => /测试标题/.test(b.text));
      const body = texts.find(b => /第1段/.test(b.text));
      const huge = texts.filter(b => /测试超长段落/.test(b.text) || /第\d+句内容用于测试/.test(b.text));
      const tb = B.find(b => b.kind === "table");
      const beforeBlk = texts.find(b => /段前距测试/.test(b.text));
      const rightBlk = texts.find(b => /右缩进测试/.test(b.text));
      return {
        pages: D.pages, contentH: D.contentH, contentW: D.contentW,
        pw: D.pw, ph: D.ph, g: D.g,
        nBlocks: B.length, maxH: Math.round(maxH), overflow,
        pagesWithBlocks: Object.keys(per).map(Number).sort((a, b) => a - b),
        headSize: head ? head.size : null, headBold: head ? !!head.bold : null,
        bodySize: body ? body.size : null,
        hugeCount: huge.length,
        hugePages: [...new Set(huge.map(b => b.page))].sort((a, b) => a - b),
        tblCellH: tb ? tb.cellH : null,
        tblFont: tb ? tb.fontSize : null,
        beforePy: beforeBlk ? Math.round(beforeBlk.py) : null,
        rightLines: rightBlk ? (rightBlk.lines || 1) : null
      };
    });

    /* ② 页面几何必须是 A4（794×1123）而不是写死的 620×880 */
    ok(Math.abs(L.pw - 794) <= 3 && Math.abs(L.ph - 1123) <= 3, "② 页面几何读的是 pgSz（A4 = 794×1123）",
      `${Math.round(L.pw)}×${Math.round(L.ph)}`);
    ok(Math.abs(L.contentW - 605) <= 6, "② 内容区宽度 = 页宽 − 左右页边距", `${Math.round(L.contentW)}px`);

    /* ③ 字号：run 级 w:sz 必须被采信（标题 32 → 21.3px，正文 20 → 13.3px） */
    ok(L.headSize != null && Math.abs(L.headSize - 21.3) <= 0.6,
      "③ 标题字号取 run 的 w:sz=32（21.3px），不再回落成正文大小", L.headSize);
    ok(L.headSize != null && L.bodySize != null && L.headSize > L.bodySize * 1.4,
      "③ 标题与正文有真实字号差（比例不再失调）", `标题 ${L.headSize} / 正文 ${L.bodySize}`);
    ok(L.bodySize != null && Math.abs(L.bodySize - 13.3) <= 0.4, "③ 正文字号 sz=20 → 13.3px", L.bodySize);
    ok(L.headBold === true, "③ 标题的 run 级加粗被采信");

    /* ④ 超长段落必须跨页拆开，且不许出现"块比一页还高" */
    ok(L.hugeCount >= 2, "④ 超长段落被拆成多块（不再整段塞一页）", `${L.hugeCount} 块`);
    ok(L.maxH <= L.contentH + 2, "④ 没有任何块比一整页内容区还高", `最高块 ${L.maxH} / 内容区 ${Math.round(L.contentH)}`);
    ok(L.overflow === 0, "④ 没有块越过页底（py+h 必须 ≤ 内容区高）", `越界 ${L.overflow} 块`);
    ok(L.hugePages.length >= 2, "④ 超长段落确实跨了页", L.hugePages.map(p => "p" + (p + 1)).join(","));

    /* ⑤ 页数 = 有内容的页数；不许有空白页 */
    ok(L.pages >= 2, "⑤ 夹具有多页内容", `${L.pages} 页`);
    ok(L.pagesWithBlocks.length === L.pages,
      "⑤ 页 1..N 每页都有内容（段后距不再顶出空白页）",
      `算出 ${L.pages} 页 / 有内容 ${L.pagesWithBlocks.length} 页`);

    /* ⑥ 行距：夹具 Normal 是 240 单倍 → 13.3×1.25=16.6；正文块高必须≈行数×16.6 */
    const lhOK = await win.evaluate(() => {
      const B = docxDoc.blocks.filter(b => b.kind === "text" && /第1段/.test(b.text))[0];
      return B ? Math.round(bB0()) : null;
      function bB0() { return B.lineH; }
    });
    ok(lhOK != null && Math.abs(lhOK - 16.6) <= 0.7, "⑥ 单倍行距的行高 = 字号×1.25", lhOK + "px");

    /* ⑦ 段前距先留个存在性检查，精确值放到 test-pager2 量（见 ⑫） */
    ok(L.beforePy != null, "⑦ 找得到段前距那段");

    /* ⑧ 表格行高按单元格折行数算（3 行 → ≥3×16.6+8） */
    ok(L.tblCellH != null && L.tblCellH >= Math.round(3 * 16.6 + 8 - 2),
      "⑧ 表格行高按单元格最多折行数（3 行）算", L.tblCellH + "px");
    ok(L.tblFont != null && Math.abs(L.tblFont - 13.3) <= 0.4, "⑧ 表格字号取单元格的 w:sz", L.tblFont);

    /* ⑨ 右缩进：right=2000twips(133px) 必须让同一段多折行 */
    ok(L.rightLines != null, "⑨ 找得到右缩进那段");
    ok(L.rightLines != null && L.rightLines >= 2, "⑨ w:ind w:right 生效（窄了 → 折行变多）", L.rightLines + " 行");

    /* ⑩ 导入后对象几何不缩放（比例失调的另一半：落地尺寸必须等于版式尺寸） */
    await win.evaluate(() => { S.objs = []; bumpScene(); draw(); });
    /* 表格不一定在第 1 页；全选再导，才能验到表格对象 */
    await win.evaluate(() => { try { pgSetAll("docx", true); } catch (e) { } });
    await sleep(400);
    await win.click("#docx-insert");
    await sleep(1800);
    const imp = await win.evaluate(() => {
      const T = S.objs.filter(o => o.type === "text");
      const h = T.find(o => /测试标题/.test(o.text || ""));
      const b = T.find(o => /第1段/.test(o.text || ""));
      const tb = S.objs.filter(o => o.type === "table")[0];
      return { n: S.objs.length, texts: T.length,
        headFont: h ? h.fontSize : null, bodyFont: b ? b.fontSize : null,
        headH: h ? Math.round(h.h) : null, tblFont: tb ? tb.fontSize : null };
    });
    ok(imp.texts >= 10, "⑩ 导入落到了白板上", `${imp.n} 个对象 / ${imp.texts} 段文字`);
    ok(imp.headFont != null && Math.abs(imp.headFont - 21.3) <= 0.6,
      "⑩ 落地对象的字号与版式一致（没被缩放）", imp.headFont);
    ok(imp.bodyFont != null && Math.abs(imp.bodyFont - 13.3) <= 0.4, "⑩ 正文字号落地一致", imp.bodyFont);
    L.importTblFont = imp.tblFont;
    ok(L.importTblFont != null && Math.abs(L.importTblFont - 13.3) <= 0.4,
      "⑧ 表格落地对象的 fontSize 与版式一致（不再写死 13）", L.importTblFont);

    /* ⑫ 段前距 / 行距（单独夹具，位置可精确预测：A4、无边距以外的干扰） */
    await win.evaluate(() => { S.objs = []; bumpScene(); draw(); try { docxDoc = null; } catch (e) { } });
    await win.setInputFiles("#hidden-docx", path.join(OFF, "test-pager2.docx"));
    let r2 = false;
    for (let i = 0; i < 60; i++) {
      r2 = await win.evaluate(() => !!(typeof docxDoc !== "undefined" && docxDoc));
      if (r2) break;
      await sleep(300);
    }
    ok(r2, "⑫ 段距夹具能解析");
    const S2 = await win.evaluate(() => {
      const T = docxDoc.blocks.filter(b => b.kind === "text");
      const f = (re) => T.find(b => re.test(b.text));
      const p1 = f(/第一段/), p2 = f(/第二段/), p3 = f(/第三段/);
      return {
        p1: p1 ? Math.round(p1.py * 10) / 10 : null,
        p2: p2 ? Math.round(p2.py * 10) / 10 : null,
        p3: p3 ? Math.round(p3.py * 10) / 10 : null,
        l1: p1 ? Math.round(p1.lineH * 10) / 10 : null,
        l3: p3 ? Math.round(p3.lineH * 10) / 10 : null
      };
    });
    /* 首段 py=0、行高 16.6；第二段 before=240twips(16px) → py≈32.6；第三段 py≈49.2 */
    ok(S2.l1 != null && Math.abs(S2.l1 - 16.6) <= 0.8, "⑫ 单倍行距行高 = 13.3×1.25", S2.l1 + "px");
    ok(S2.p2 != null && Math.abs(S2.p2 - 32.6) <= 2.5,
      "⑫ 段前距 before=240twips 精确生效（首段 16.6 + 16 = 32.6）", "py=" + S2.p2);
    ok(S2.p3 != null && Math.abs(S2.p3 - 49.2) <= 3,
      "⑫ 第三段紧跟第二段（py ≈ 32.6+16.6）", "py=" + S2.p3);
    ok(S2.l3 != null && Math.abs(S2.l3 - 33.2) <= 1.2,
      "⑫ w:line=480（双倍行距）行高 = 16.6×2", S2.l3 + "px");

    ok(errs.length === 0, "⑪ 过程中没有页面错误", errs.slice(0, 2).join(" | "));
  } catch (e) {
    fail++;
    console.log("  FAIL 执行异常   [" + (e && e.message || e) + "]");
  } finally {
    try { proc.kill(); } catch (e) { }
  }
  console.log(`\n${pass} PASS / ${fail} FAIL  (docxpager)`);
  console.log(`__WB_RESULT__ pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();
