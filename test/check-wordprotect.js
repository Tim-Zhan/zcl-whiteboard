/* check-wordprotect.js —— 1.4.101：笔双击不误触编辑 + Word 内容跟着「图片保护」一起受保护
   用户两条要求：
     ① 拿笔在导入的 Word 文字上写字，写两下就弹出文本编辑器 —— 误触太多，不要这样；
     ② 打开「图片保护」后，Word 的内容也不许被橡皮擦掉。
   判据（都是"能被别人一行改回去"的地方，必须钉死）：
     · `dblclick` 是 MouseEvent，**没有** pointerType —— 笔/鼠标的区分只能读
       pointerdown 记下的 `_lastPtrType`；改成读 `e.pointerType` 本 bug 立刻复发；
     · 笔类工具（笔/荧光笔/橡皮/激光）下双击文本 → 一律不编辑（此时意图是继续画）；
     · 鼠标 + 选择工具双击文本 → 仍然进编辑（1.4.26 的能力不许被这次改动带走）；
     · Word 导入出来的 text/table 必须带 `protected:true`（版式是底稿，一擦就散架）；
     · 对象橡皮：保护开 → 擦不掉；保护关 → 擦得掉（同一条通路，两个方向都要验）。
   用法：node verify/check-wordprotect.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const OFF = path.join(__dirname, "_office");
const PORT = Number(process.env.PORT || 9924);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-wordprot-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  let browser, cdp;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);
    cdp = await win.context().newCDPSession(win);

    await win.evaluate(() => goCanvas());
    await sleep(400);

    /* ---------- 准备：一块板 + 一条"Word 段落"文本（宽包围盒，写字必落在里面） ---------- */
    const prep = await win.evaluate(async () => {
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.grid = "none"; S.bg = "#ffffff";
      S.history = []; S.histIdx = -1; pushHist();
      window.__dbl = 0;
      document.getElementById("canvas-holder").addEventListener("dblclick", () => { window.__dbl++; }, true);
      const t = { type: "text", x: 200, y: 260, w: 460, h: 70, text: "Word 导入的段落文字，用笔在上面写字",
        color: "#1f1f1f", fontSize: 24, fontFamily: "Segoe UI", z: 10, protected: true };
      S.objs.push(t);
      setTool("pen", true);
      bumpScene(); _forceFull = true; draw();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const r = document.getElementById("canvas-holder").getBoundingClientRect();
      const b = objBounds(t);
      return { x: r.left + b.x + b.w / 2, y: r.top + b.y + b.h / 2, box: b, n: S.objs.length };
    });
    ok(prep.n === 1, "准备：画布上有一条宽包围盒的文本对象", JSON.stringify({ x: Math.round(prep.x), y: Math.round(prep.y) }));

    /* ---------- ① 笔连击两下（真实 pen 事件）→ 不弹编辑器 ---------- */
    const penTap = async (x, y, cc) => {
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: cc, pointerType: "pen", force: 0.6, tiltX: 0, tiltY: 0 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: cc, pointerType: "pen", force: 0 });
    };
    await penTap(prep.x, prep.y, 1);
    await sleep(40);
    await penTap(prep.x, prep.y, 2);
    await sleep(320);
    const a1 = await win.evaluate(() => ({
      dbl: window.__dbl, edit: S.textEdit, disp: document.getElementById("text-edit").style.display,
      n: S.objs.length, tool: S.tool, ptr: _lastPtrType,
    }));
    ok(a1.dbl >= 1, "① 笔连点两下确实合成了一次 dblclick（这条不成立的话下面的断言就是空过）", a1.dbl + " 次");
    ok(a1.ptr === "pen", "① 按下来源被记成 pen（dblclick 本身没有 pointerType，只能靠它）", a1.ptr);
    ok(a1.edit === null && a1.disp !== "block", "① 笔双击 Word 文字【不】进入编辑（用户报的误触）", "edit=" + a1.edit + " disp=" + a1.disp);
    ok(a1.n > 1, "① 那两下照常落墨（笔的连击就是写字，不是命令）", a1.n + " 个对象");

    /* ---------- ② 笔类工具下，鼠标双击也不编辑 ---------- */
    const before2 = await win.evaluate(() => window.__dbl);
    await win.mouse.dblclick(prep.x, prep.y);
    await sleep(300);
    const a2 = await win.evaluate(() => ({ dbl: window.__dbl, edit: S.textEdit, tool: S.tool, disp: document.getElementById("text-edit").style.display }));
    ok(a2.dbl > before2, "② 鼠标双击照样产生 dblclick（对照）", before2 + " → " + a2.dbl);
    ok(a2.edit === null && a2.disp !== "block", "② 当前工具是笔 → 双击文本也不进编辑", "tool=" + a2.tool);

    /* ---------- ③ 鼠标 + 选择工具：仍然能编辑（1.4.26 的能力不许丢） ---------- */
    await win.evaluate(() => { setTool("select", true); S.sel = []; draw(); });
    await sleep(180);
    await win.mouse.dblclick(prep.x, prep.y);
    await sleep(320);
    const a3 = await win.evaluate(() => ({
      edit: S.textEdit, disp: document.getElementById("text-edit").style.display,
      bound: !!(S.textEdit && S.textEdit.obj), val: document.getElementById("text-edit").value,
    }));
    ok(a3.disp === "block" && a3.bound === true, "③ 鼠标 + 选择工具双击文本 → 进编辑（并绑定该对象）", "bound=" + a3.bound);
    ok(String(a3.val).indexOf("Word 导入") >= 0, "③ 带出原文", JSON.stringify(a3.val));
    await win.evaluate(() => { try { closeTextEdit(); } catch (e) { } });

    /* ---------- ④ 对象橡皮：图片保护开 → Word 文字擦不掉 ---------- */
    const prep2 = await win.evaluate(async () => {
      S.objs = []; S.sel = [];
      const t = { type: "text", x: 120, y: 140, w: 320, h: 70, text: "受保护的 Word 段落", color: "#111", fontSize: 24, fontFamily: "Segoe UI", z: 1, protected: true };
      const m = { type: "text", x: 120, y: 320, w: 320, h: 70, text: "手动文本框", color: "#111", fontSize: 24, fontFamily: "Segoe UI", z: 2 };
      S.objs.push(t, m);
      S.history = []; S.histIdx = -1; pushHist();
      S.protectImported = true; S.eraserMode = "obj"; S.eraserR = 10;
      setTool("eraser", true);
      bumpScene(); _forceFull = true; draw();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const rv = document.getElementById("wb-canvas").getBoundingClientRect();
      const at = (o) => { const b = objBounds(o); const p = scrPt({ x: b.x + b.w / 2, y: b.y + b.h / 2 }); return { x: rv.left + p.x, y: rv.top + p.y }; };
      return { p: at(t), p2: at(m), n: S.objs.length };
    });
    const sweep = async (cx, cy) => {
      await win.mouse.move(cx - 160, cy);
      await win.mouse.down();
      for (let i = -140; i <= 140; i += 28) { await win.mouse.move(cx + i, cy); await sleep(18); }
      await win.mouse.up();
      await sleep(420);
    };
    await sweep(prep2.p.x, prep2.p.y);
    const a4 = await win.evaluate(() => ({
      n: S.objs.length, txt: S.objs.map(o => o.text),
      prot: S.objs.filter(o => o.protected === true).length,
    }));
    ok(a4.n === 2 && a4.txt.indexOf("受保护的 Word 段落") >= 0,
      "④ 图片保护开：对象橡皮擦不掉受保护的 Word 文字", "剩 " + a4.n + " 个 / " + JSON.stringify(a4.txt));
    /* 同一条通路、同一次会话：在【没有标记】的手动文本框上再划一遍 → 必须擦掉。
       否则"擦不掉"可能只是橡皮根本没生效（空过）。 */
    await sweep(prep2.p2.x, prep2.p2.y);
    const a4b = await win.evaluate(() => ({ n: S.objs.length, txt: S.objs.map(o => o.text) }));
    ok(a4b.n === 1 && a4b.txt[0] === "受保护的 Word 段落",
      "④ 同一通路里没打标记的手动文本框被擦掉了（证明橡皮确实在动）", JSON.stringify(a4b.txt));

    /* ---------- ⑤ 关掉图片保护 → 同一段 Word 文字就可以擦了 ---------- */
    await win.evaluate(() => { S.protectImported = false; savePenPrefs(); draw(); });
    await sleep(160);
    await sweep(prep2.p.x, prep2.p.y);
    const a5 = await win.evaluate(() => ({ n: S.objs.length, txt: S.objs.map(o => o.text) }));
    ok(a5.n === 0, "⑤ 图片保护关：同一段 Word 文字可被橡皮擦除（开关真的在起作用）", "剩 " + a5.n + " 个 " + JSON.stringify(a5.txt));

    /* ---------- ⑥ 真实 Word 导入路径：文字/表格都带 protected ---------- */
    await win.evaluate(() => { try { newBoard(); } catch (e) { } try { docxDoc = null; } catch (e) { } });
    await win.setInputFiles("#hidden-docx", path.join(OFF, "test-wordlike.docx"));
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await win.evaluate(() => !!(typeof docxDoc !== "undefined" && docxDoc && docxDoc.blocks && docxDoc.blocks.length));
      if (ready) break;
      await sleep(200);
    }
    if (!ready) throw new Error("docxDoc 未就绪");
    await win.click("#docx-insert");
    await sleep(1600);
    const a6 = await win.evaluate(() => {
      const kinds = {};
      S.objs.forEach(o => { kinds[o.type] = (kinds[o.type] || 0) + 1; });
      const texts = S.objs.filter(o => o.type === "text");
      const tables = S.objs.filter(o => o.type === "table");
      const imgs = S.objs.filter(o => o.type === "image");
      return {
        n: S.objs.length, kinds,
        textN: texts.length, textProt: texts.filter(o => o.protected === true).length,
        tabN: tables.length, tabProt: tables.filter(o => o.protected === true).length,
        imgN: imgs.length, imgProt: imgs.filter(o => o.protected === true).length,
      };
    });
    ok(a6.textN > 0 && a6.textProt === a6.textN, "⑥ Word 导入的文字一律 protected", a6.textProt + "/" + a6.textN + "  " + JSON.stringify(a6.kinds));
    ok(a6.tabN === 0 || a6.tabProt === a6.tabN, "⑥ Word 导入的表格同样 protected", a6.tabProt + "/" + a6.tabN);
    ok(a6.imgN === 0 || a6.imgProt === a6.imgN, "⑥ Word 里的图片本来就是 protected（不变）", a6.imgProt + "/" + a6.imgN);

    /* ---------- ⑦ 保护开着时，导入的 Word 文字也擦不掉（端到端） ---------- */
    const a7 = await win.evaluate(async () => {
      S.protectImported = true; S.eraserMode = "obj"; S.eraserR = 12; setTool("eraser", true);
      const t = S.objs.find(o => o.type === "text");
      if (!t) return null;
      const rv = document.getElementById("wb-canvas").getBoundingClientRect();
      const b = objBounds(t);
      const p = scrPt({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
      bumpScene(); draw();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return { x: rv.left + p.x, y: rv.top + p.y, n: S.objs.length, txtN: S.objs.filter(o => o.type === "text").length };
    });
    if (a7) {
      await sweep(a7.x, a7.y);
      const a8 = await win.evaluate(() => ({ n: S.objs.length, txtN: S.objs.filter(o => o.type === "text").length }));
      ok(a8.txtN === a7.txtN && a8.txtN > 0 && a8.n === a7.n,
        "⑦ 端到端：保护开着时在导入的 Word 文字上拖橡皮，文字一个不少", a7.txtN + " → " + a8.txtN + " 条文字 / 共 " + a8.n + " 个对象");
    }

    console.log("\n  合计 " + pass + " PASS / " + fail + " FAIL");
    process.exitCode = fail ? 1 : 0;
  } catch (e) { console.error("ERR", e && e.message); process.exitCode = 1; }
  finally { if (browser) await browser.close().catch(() => { }); proc.kill(); }
})();
