/* check-wordlayout.js —— Word 导入保真（1.4.58 新增）
   用户报：「word 渲染显示异常，比例异常，我要和我用 word 看到的一样」
          「word 导入选页分页不准，每一页要按 word 原有格式渲染和导入」。
   1.4.57 及以前的三条错法（本套逐一钉住）：
     ① 页面硬编码 620×880（A4@96dpi 其实是 794×1123），整体比例错 28%；
     ② `w:sz`（半磅）÷2 直接当 px → 11 磅的字画成 11px（应为 14.67），小 33%；
     ③ 文本对象不换行 + 分页只按"总高÷880"切 → 一段长文画成一条长线、段落被从中间切断。
   样本：_office/test-wordlike.docx（A4 + 1 英寸页边距 + Heading1 样式 + 居中标题 +
        长中文段落 + wp:extent 图片 + 表格），由 _office/gen_samples.py 生成。
   用法：node verify/check-wordlayout.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9686);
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
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-wl-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  const errs = [];
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    win.on("pageerror", e => errs.push(String(e && e.message || e)));
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);
    await win.evaluate(() => { try { newBoard(); } catch (e) { } }); await sleep(600);
    await win.setInputFiles("#hidden-docx", path.join(OFF, "test-wordlike.docx"));
    await sleep(3200);

    const hasGeom = await win.evaluate(() => !!(docxDoc && docxDoc.g && docxDoc.contentW));
    ok(hasGeom, "① docxDoc 带页面几何（1.4.57 及以前只有 620×880 硬编码，没有 g/contentW）", String(hasGeom));
    if (!hasGeom) throw new Error("旧实现没有页面几何，后续断言不成立");

    const L = await win.evaluate(() => {
      const D = docxDoc;
      const over = D.blocks.filter(b => b.py + b.h > D.contentH + 1 && b.py < D.contentH);
      return {
        pages: D.pages, pw: D.pw, ph: D.ph, ml: D.g.ml, mt: D.g.mt,
        contentW: D.contentW, contentH: D.contentH,
        n: D.blocks.length,
        over: over.map(b => ({ t: String(b.text || b.mediaPath).slice(0, 10), py: Math.round(b.py), h: Math.round(b.h) })),
        cards: document.querySelectorAll("#docx-grid .pg-card").length,
        blocks: D.blocks.map(b => ({ k: b.kind, p: b.page, py: Math.round(b.py), x: Math.round(b.x),
          w: Math.round(b.w), h: Math.round(b.h), s: b.size || 0, b: !!b.bold, al: b.align,
          lines: b.text ? String(b.text).split("\n").length : 0,
          t: String(b.text || b.mediaPath || "") }))
      };
    });
    console.log("  页面 " + Math.round(L.pw) + "×" + Math.round(L.ph) + "  边距 " + Math.round(L.ml) + "  内容区 " +
      Math.round(L.contentW) + "×" + Math.round(L.contentH) + "  块 " + L.n + "  页 " + L.pages);

    ok(Math.abs(L.pw - 794) <= 2 && Math.abs(L.ph - 1123) <= 2, "① 页面尺寸取 pgSz（A4@96dpi = 794×1123）",
      Math.round(L.pw) + "×" + Math.round(L.ph));
    ok(Math.abs(L.ml - 96) <= 1 && Math.abs(L.mt - 96) <= 1, "① 页边距取 pgMar（1 英寸 = 96px）",
      "ml=" + Math.round(L.ml) + " mt=" + Math.round(L.mt));
    ok(Math.abs(L.contentW - 602) <= 2, "① 内容区宽度 = 页宽 − 左右边距", Math.round(L.contentW));

    const body = L.blocks.filter(b => b.k === "text" && Math.abs(b.s - 14.7) < 0.6);
    ok(body.length >= 20, "② 正文按 sz×2/3 换算（11 磅 → 14.7px，旧代码是 11px）", "14.7px 块 " + body.length + " 个");
    ok(!L.blocks.some(b => b.k === "text" && Math.abs(b.s - 11) < 0.4), "② 不再出现「半磅÷2 当 px」的 11px 字号");

    const head = L.blocks.filter(b => b.k === "text" && Math.abs(b.s - 21.3) < 0.8);
    ok(head.length >= 3 && head.every(b => b.b), "③ Heading1 走 styles.xml 的 basedOn 链（16 磅 + 加粗）",
      "标题块 " + head.length + " 个，size=" + (head[0] && head[0].s));

    const title = L.blocks.filter(b => b.k === "text" && /ZCL 白板 Word/.test(b.t))[0];
    ok(!!title && title.al === "center" && title.x > L.ml + 20, "④ 居中段落真的居中（逐行独立 x 偏移）",
      title ? "x=" + title.x + "（左边距 " + Math.round(L.ml) + "）" : "未找到标题");

    /* 真换行：每行宽度都必须 ≤ 内容区宽度 */
    const widths = await win.evaluate((lines) => {
      const c = document.createElement("canvas").getContext("2d");
      return lines.map(l => { c.font = "400 14.7px Segoe UI"; return Math.round(c.measureText(l).width); });
    }, L.blocks.filter(b => b.k === "text" && b.lines > 1).flatMap(b => String(b.t).split("\n")));
    ok(widths.length > 20, "⑤ 正文被真的切成多行（旧代码整段只有一行）", "行数 " + widths.length);
    ok(Math.max.apply(null, widths) <= L.contentW + 2, "⑤ 每一行都不超过内容区宽度（不会冲出页面）",
      "最宽 " + Math.max.apply(null, widths) + " ≤ " + Math.round(L.contentW));

    ok(L.over.length === 0, "⑥ 没有块跨页（段落整段落在同一页）", L.over.length ? JSON.stringify(L.over.slice(0, 2)) : "0 个");

    /* 1.4.63：段落**允许**跨页（Word 也这么干，公文/法条一段就是一页多）。
       所以"第 2 页必须从第 06 段开始"这条判据本身错了 —— 换成两条更强的：
         ⓐ 全文非空白字符数守恒（分页处丢字/重字都会露出来）
         ⓑ 25 个编号段各自只出现在一个块里（被切成半截就会变成 2 个块） */
    const CONS = await win.evaluate(() => {
      const B = docxDoc.blocks;
      const ns = (t) => String(t == null ? "" : t).replace(/\s/g, "").length;
      let total = 0;
      for (const b of B) {
        if (b.kind === "text") total += ns(b.text);
        else if (b.kind === "table") for (const r of (b.cells || [])) for (const c of r) total += ns(c);
      }
      const bad = [];
      for (let i = 1; i <= 25; i++) {
        const key = "第 " + String(i).padStart(2, "0") + " 段";
        const hits = B.filter(b => b.kind === "text" && String(b.text).includes(key));
        if (hits.length !== 1) bad.push({ key: key, blocks: hits.length });
      }
      const p2b = B.filter(b => b.page === 1);
      return { total: total, bad: bad, p2n: p2b.length,
        p2py: p2b.length ? Math.round(p2b[0].py) : null,
        p2t: p2b.length ? String(p2b[0].text || "").slice(0, 16) : "" };
    });
    ok(CONS.total === 2596, "⑥ 分页不丢字不重字（全文非空白字符 2596 守恒）", CONS.total);
    ok(CONS.bad.length === 0, "⑥ 25 个编号段各自完整落在一个块里（没被切成半截）",
      CONS.bad.length ? JSON.stringify(CONS.bad.slice(0, 3)) : "25/25");
    ok(CONS.p2n > 0 && CONS.p2py !== null && CONS.p2py <= 1, "⑥ 第 2 页从页顶整行开始（不是半行/浮在中间）",
      JSON.stringify({ py: CONS.p2py, 首块: CONS.p2t }));

    const p2 = L.blocks.filter(b => b.p === 1);
    ok(p2.every(b => b.py >= 0 && b.py < L.contentH), "⑥ 每页块的页内坐标都在内容区内",
      p2.length ? "min py=" + Math.min.apply(null, p2.map(b => b.py)) : "-");

    const img = L.blocks.filter(b => b.k === "image")[0];
    ok(!!img && Math.abs(img.w - 252) <= 3 && Math.abs(img.h - 168) <= 3, "⑦ 图片按 wp:extent（EMU÷9525）显示",
      img ? Math.round(img.w) + "×" + Math.round(img.h) + "（期望 252×168）" : "无图片块");

    ok(L.cards === L.pages && L.cards >= 2, "⑧ 每页一张卡片", "卡片 " + L.cards + " / 页 " + L.pages);

    /* 只导第 2 页：导入对象的 y 必须都落在第二页的页带里 */
    await win.evaluate(() => { $("#docx-grid .pg-card[data-no='2']").click(); });
    await win.click("#docx-insert");
    await sleep(2600);
    const imp = await win.evaluate(() => {
      const ys = S.objs.map(o => o.y);
      const y0 = Math.min.apply(null, ys), y1 = Math.max.apply(null, ys);
      return { n: S.objs.length, y0: Math.round(y0), y1: Math.round(y1),
        span: Math.round(y1 - y0), ph: Math.round(docxDoc.ph), mt: Math.round(docxDoc.g.mt),
        /* 页带 = [页顶, 页顶 + 页高)：这批对象必须整批落在一页里 */
        samePage: (y1 - y0) < docxDoc.ph,
        contentTopOk: (y0 - docxDoc.g.mt) <= 2,
        txt: S.objs.filter(o => o.type === "text").map(o => o.text.slice(0, 6)).slice(0, 3),
        toast: ($("#toast") || {}).textContent || "" };
    });
    ok(imp.n >= 10, "⑨ 只勾第 2 页也能导入", "objs=" + imp.n);
    ok(imp.samePage, "⑨ 第 2 页的对象都落在一页的高度之内（没有混进第 1 页）",
      "纵向跨度 " + imp.span + " < 页高 " + imp.ph);
    ok(imp.contentTopOk, "⑨ 从页边距处开始排版（不是贴页顶）", "y0=" + imp.y0 + " mt=" + imp.mt);
    ok(!imp.txt.some(t => /ZCL 白板/.test(t)), "⑨ 第 1 页的标题不混进第 2 页", imp.txt.join("|"));

    ok(errs.length === 0, "⑩ 全流程无页面异常", errs.length ? errs.slice(0, 2).join(" | ") : "无");
  } catch (e) {
    fail++;
    console.log("  FAIL 脚本异常  [" + (e && e.message || e) + "]");
  } finally {
    console.log("");
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + fail);
    console.log(pass + " PASS / " + fail + " FAIL  (wordlayout)");
    try { proc.kill(); } catch (e) { }
    await sleep(400);
  }
})();
