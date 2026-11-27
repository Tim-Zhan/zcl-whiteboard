/* check-textedit.js —— 1.4.26：文本对象可以二次编辑
   背景：以前文本落笔后就只能删掉重打 —— 双击没反应、文本工具点上去也只是在旁边新建一个。
   现在：① 双击任意工具下的文本对象 → 进编辑；② 文本工具点已有文字 → 进编辑；
        ③ 回车/失焦提交，清空则删掉这个空文本框；④ 改过字要进撤销栈，并且能落盘。
   用法：node verify/check-textedit.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9650;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-textedit-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    /* ---------- 准备：一块板 + 一条文本对象 ---------- */
    await win.evaluate(async () => {
      goCanvas(); await new Promise(r => setTimeout(r, 400));
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.grid = "none"; S.bg = "#ffffff";
      const t = { type: "text", x: 200, y: 260, text: "原始文字", color: "#1f1f1f", fontSize: 24, fontFamily: "Segoe UI", z: 10 };
      S.objs.push(t);
      S.history = []; S.histIdx = -1; pushHist();   /* 给一个基准快照，后面的撤销才有东西可回 */
      setTool("select", true);
      bumpScene(); _forceFull = true; draw();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    const r0 = await win.evaluate(() => ({ n: S.objs.length, tw: objBounds(S.objs[0]).w > 0, wOld: objBounds(S.objs[0]).w }));
    ok(r0.n === 1 && r0.tw, "准备：画布上有一条文本对象", JSON.stringify(r0));

    /* ① 双击文本 → 打开编辑器并带出原文 */
    const hr = await win.evaluate(() => document.getElementById("canvas-holder").getBoundingClientRect().toJSON());
    const pt = { x: hr.x + 220, y: hr.y + 250 };   /* 落在文字包围盒内（y 在 236..270 附近） */
    await win.mouse.dblclick(pt.x, pt.y);
    await sleep(320);
    const e1 = await win.evaluate(() => {
      const ta = document.getElementById("text-edit");
      return { open: ta.style.display === "block", val: ta.value, editingObj: !!(S.textEdit && S.textEdit.obj), font: ta.style.fontFamily, fb: document.getElementById("text-fontbar").style.display };
    });
    ok(e1.open && e1.val === "原始文字", "双击文本对象 → 打开编辑器并带出原文", JSON.stringify({ open: e1.open, val: e1.val }));
    ok(e1.editingObj, "编辑器绑定的是该对象（不是新建）");
    ok(e1.fb === "flex", "编辑时显示字体选择条");
    ok(e1.font.indexOf("Segoe UI") >= 0, "编辑器沿用对象的字体", e1.font);

    /* ② 改字 + 回车提交 */
    await win.evaluate(() => {
      const ta = document.getElementById("text-edit");
      ta.value = "改过的文字";
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await sleep(260);
    const e2 = await win.evaluate(() => ({ n: S.objs.length, txt: S.objs[0] && S.objs[0].text, wNew: S.objs[0] ? objBounds(S.objs[0]).w : 0, ta: document.getElementById("text-edit").style.display }));
    ok(e2.n === 1 && e2.txt === "改过的文字", "回车提交后对象文字已更新（不是又新建一个）", JSON.stringify({ n: e2.n, txt: e2.txt }));
    ok(e2.ta === "none", "提交后编辑器关闭");
    ok(e2.wNew > r0.wOld, "行宽跟着新文字重算（否则对齐/选中框还按旧宽度算）", "旧宽=" + r0.wOld.toFixed(1) + " 新宽=" + e2.wNew.toFixed(1));

    /* 1.4.37：布局缓存改成按 (text,fontSize,fontWeight,fontFamily) 自动失效，
       不再依赖各调用点 delete o.tw（旧实现在"改字体族"处忘了删 → 包围盒一直按旧宽度算）。
       这里直接验证缓存对象会随字体族/字号变化而重建。 */
    const lc = await win.evaluate(() => {
      const o = S.objs[0];
      const a = textLayout(o);
      o.fontFamily = "Consolas";
      const b = textLayout(o);
      o.fontSize = (o.fontSize || 18) + 6;
      const c = textLayout(o);
      return { bNew: a !== b, ff: b.ff, cNew: b !== c, fs: c.fs };
    });
    ok(lc.bNew && lc.ff === "Consolas", "改字体族会让文本布局缓存失效（旧 o.tw 只写不失效）", JSON.stringify(lc));
    ok(lc.cNew, "改字号也会让文本布局缓存失效", JSON.stringify({ cNew: lc.cNew, fs: lc.fs }));

    /* ③ 撤销回到原文 */
    await win.evaluate(() => undo());
    const e3 = await win.evaluate(() => ({ txt: S.objs[0].text, box: document.getElementById("sel-box").style.display }));
    ok(e3.txt === "原始文字", "改字可撤销", e3.txt);
    ok(e3.box === "none", "撤销后蓝色选中框一并收掉（旧版会留在原地）");

    /* ④ 文本工具点已有文字 → 编辑而不是新建 */
    await win.evaluate(() => { setTool("text", true); });
    await sleep(200);
    await win.mouse.click(pt.x, pt.y);
    await sleep(300);
    const e4 = await win.evaluate(() => ({ open: document.getElementById("text-edit").style.display === "block", obj: !!(S.textEdit && S.textEdit.obj), n: S.objs.length, val: document.getElementById("text-edit").value }));
    ok(e4.open && e4.obj && e4.n === 1, "文本工具点已有文字 → 进编辑（不再新建一个叠在上面）", JSON.stringify(e4));

    /* ⑤ Esc 取消 → 不改内容 */
    await win.evaluate(() => {
      const ta = document.getElementById("text-edit");
      ta.value = "不该保存的内容";
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await sleep(200);
    const e5 = await win.evaluate(() => ({ txt: S.objs[0].text, edit: S.textEdit }));
    ok(e5.txt === "原始文字" && !e5.edit, "Esc 取消编辑，内容不变", e5.txt);

    /* ⑥ 清空内容 → 删掉空文本框 */
    await win.evaluate(() => { setTool("select", true); openTextEditObj(S.objs[0]); });
    await sleep(220);
    await win.evaluate(() => {
      const ta = document.getElementById("text-edit");
      ta.value = "   ";
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await sleep(260);
    const e6 = await win.evaluate(() => ({ n: S.objs.length, sel: S.sel.length }));
    ok(e6.n === 0, "清空全部文字 → 删除这个空文本框（不留看不见的空对象）", JSON.stringify(e6));

    /* ⑦ 编辑长文本时高度按行数给（多行不被裁掉） */
    const e7 = await win.evaluate(() => {
      S.objs = []; S.sel = [];
      const t = { type: "text", x: 200, y: 300, text: "第一行\n第二行\n第三行", color: "#000", fontSize: 24, fontFamily: "Segoe UI", z: 1 };
      S.objs.push(t); bumpScene(); draw();
      openTextEditObj(t);
      const ta = document.getElementById("text-edit");
      return { h: parseFloat(ta.style.height), fs: parseFloat(ta.style.fontSize), lines: 3 };
    });
    ok(e7.h > e7.fs * e7.lines, "多行文本的编辑框高度覆盖所有行", "h=" + e7.h.toFixed(0) + " fs=" + e7.fs.toFixed(0));
    await win.evaluate(() => { closeTextEdit(); });

    /* ⑧ 双击空白（文本工具）仍然是新建 */
    const e8 = await win.evaluate(async () => {
      S.objs = []; S.sel = []; bumpScene(); draw();
      setTool("text", true);
      return true;
    });
    await win.mouse.dblclick(hr.x + 600, hr.y + 400);
    await sleep(250);
    const e9 = await win.evaluate(() => ({ open: document.getElementById("text-edit").style.display === "block", obj: !!(S.textEdit && S.textEdit.obj), blank: S.textEdit && S.textEdit.obj ? false : true }));
    ok(e9.open && e9.blank, "文本工具双击空白 → 新建（不是编辑）", JSON.stringify(e9));

    console.log(`\n${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})();
