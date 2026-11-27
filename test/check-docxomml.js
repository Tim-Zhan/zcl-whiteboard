/* check-docxomml.js —— Word 公式 / 特殊符号导入（1.4.136 新增）
   事故：整套 Word 导入只认 `w:t`。Word 的公式在**另一个命名空间**（m:），
   `<m:oMath>` 整块被 docxText 的 CONT 白名单漏掉 —— 不是画歪，是一个字都没进来。
   同时漏掉的还有 `w:sym`（Symbol/Wingdings 私有区字符）与 run 级 `w:vertAlign`
   （上标/下标），于是 "x²" 变 "x2"、"≤" 变成空。用户报的是"向量之类的无法渲染"。
   样本：verify/_office/test-omml.docx（gen_omml_docx.py 手工构造）
   用法：node verify/check-docxomml.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9691);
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
const ok = (c, n, extra) => {
  if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
  else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-ommltest-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);

    const errs = [];
    win.on("pageerror", e => errs.push(String((e && e.message) || e)));

    await win.evaluate(() => { try { newBoard(); } catch (e) { } });
    await sleep(700);
    await win.evaluate(() => { try { resize(); } catch (e) { } });

    await win.evaluate(() => { S.objs = []; try { bumpScene(); draw(); } catch (e) { } });
    await win.setInputFiles("#hidden-docx", path.join(OFF, "test-omml.docx"));
    await sleep(2600);

    const shown = await win.evaluate(() => {
      const m = document.querySelector("#modal-docx");
      return { on: !!m && m.classList.contains("show"), cards: (document.querySelectorAll("#docx-grid .pg-card") || []).length };
    });
    ok(shown.on && shown.cards >= 1, "① 公式文档能进页选择器（解析没崩）", JSON.stringify(shown));
    if (!shown.on) { console.log("\n  " + pass + " PASS / " + fail + " FAIL"); return; }

    await win.click("#docx-insert");
    await sleep(3000);

    const got = await win.evaluate(() => {
      const texts = S.objs.filter(o => o.type === "text").map(o => String(o.text || ""));
      const tables = S.objs.filter(o => o.type === "table");
      const cellText = tables.map(t => (t.cells || []).map(r => (r || []).join(" ")).join(" | ")).join(" || ");
      return { all: texts.join("\n"), texts, cellText, n: S.objs.length };
    });
    const all = got.all || "";
    const has = (s) => all.indexOf(s) >= 0;

    console.log("  —— 导入文本 ——");
    String(all).split("\n").filter(Boolean).slice(0, 14).forEach(l => console.log("    " + JSON.stringify(l)));

    ok(has("AB\u20d7"), "② 向量箭头：m:acc → AB⃗（原来整块丢失）", has("AB\u20d7") ? "ok" : all.slice(0, 80));
    ok(has("1/2"), "③ 分式 m:f → 1/2", has("1/2"));
    ok(has("\u221a(x+1)"), "④ 根号 m:rad → √(x+1)", has("\u221a(x+1)"));
    ok(has("a\u2081\u00b2"), "⑤ 上下标 m:sSubSup → a₁²", has("a\u2081\u00b2"));
    ok(has("x\u00b2"), "⑥ run 级上标 w:vertAlign → x²", has("x\u00b2"));
    ok(has("a\u2099"), "⑦ run 级下标 → aₙ", has("a\u2099"));
    ok(has("a\u2264b") && has("x\u2260y"), "⑧ Symbol 符号 w:sym → ≤ / ≠", "≤=" + has("a\u2264b") + " ≠=" + has("x\u2260y"));
    ok(has("\u00f7") && has("\u2192"), "⑨ w:sym 的 ÷ / → 也在", "\u00f7=" + has("\u00f7") + " \u2192=" + has("\u2192"));
    ok(has("\u2211\u1d62\u208c\u2081\u207f"), "⑩ 求和 m:nary → ∑ᵢ₌₁ⁿ", has("\u2211\u1d62\u208c\u2081\u207f"));
    ok(got.cellText.indexOf("v\u20d7") >= 0 && got.cellText.indexOf("(a+b)/c") >= 0,
      "⑪ 表格单元格里的公式同样线性化", got.cellText.slice(0, 60));
    ok(all.indexOf("\uFFFD") < 0, "⑫ 没有替换字符 U+FFFD（不是乱码）");
    ok(errs.length === 0, "⑬ 导入过程无 JS 异常", errs.join(" | "));

    console.log("\n  " + pass + " PASS / " + fail + " FAIL");
    process.exitCode = fail ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})().catch(e => { console.error("ERR", (e && e.stack) || e); process.exit(1); });
