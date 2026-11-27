/* check-officeimport.js —— PPTX / DOCX 导入回归（1.4.56 新增，1.4.57 改成页选择器口径）
   事故（1.4.55 及以前）：
     ① PPT 图片分支写了裸标识符 `img`（窗口里没有该变量）→ ReferenceError →
        `Promise.all(imgLoads)` reject → 整页对象（连文字）都不提交，
        toast 永远停在"正在导入第 1 页…"。实测 delta=0。
     ② Word 的 walk() 遇到 w:p 只取文本、不递归子节点，而图片在 w:p→w:r→w:drawing 里
        → 所有内嵌图片都抓不到；同一分支还有第二处裸 `img`。实测 3 个 text / 0 个 image。
     ③ Word 图片的 y 在异步回调里累加 → 所有图片堆到文档末尾/互相重叠。
     ④ 空段落被插成一个空 text 对象（text:""）。
     ⑤ 拖拽 .pptx/.docx 直接判"不支持的文件类型"（只有菜单入口能用）。
   1.4.57：导入流程从"页码输入框"改成"每页一张预览缩略图 + 多选/全选"，
   所以本套在 ④ 之后要先把弹窗里的缩略图网格量一遍，再点"导入"。
   样本：verify/_office/*.pptx|docx（python zipfile 手工构造，只含解析器真正会读的部件）
   用法：node verify/check-officeimport.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9686);
const OFF = path.join(__dirname, "_office");
const FS = require("fs");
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
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-office-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);

    const errs = [];
    win.on("pageerror", e => errs.push(String(e && e.message || e)));

    await win.evaluate(() => { try { newBoard(); } catch (e) { } });
    await sleep(700);
    await win.evaluate(() => { try { resize(); } catch (e) { } });

    /* ---------- ⑤ 拖拽 .pptx 不再被拒 ---------- */
    const dropPpt = await win.evaluate(async (b64) => {
      const bin = atob(b64); const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      const f = new File([arr], "drag.pptx", { type: "application/vnd.openxmlformats-officedocument.presentationml.presentation" });
      const dt = new DataTransfer(); dt.items.add(f);
      window.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 1600));
      const t = ($("#toast") || {}).textContent || "";
      const modal = $("#modal-pptx");
      const shown = !!(modal && modal.classList.contains("show"));
      if (modal) modal.classList.remove("show");
      return { toast: t, shown };
    }, FS.readFileSync(path.join(OFF, "test-image.pptx")).toString("base64"));
    ok(!/不支持/.test(dropPpt.toast), "⑤ 拖拽 .pptx 不再判「不支持的文件类型」", dropPpt.toast);
    ok(dropPpt.shown || /解析|导入/.test(dropPpt.toast), "⑤ 拖拽 .pptx 进入了导入链路", "modal=" + dropPpt.shown);

    /* ---------- ① ② ③ PPTX：页选择器 + 文本 + 图片 ---------- */
    await win.evaluate(() => { S.objs = []; bumpScene(); draw(); const t = $("#toast"); if (t) t.textContent = ""; });
    await win.setInputFiles("#hidden-pptx", path.join(OFF, "test-image.pptx"));
    await sleep(2400);
    const pick = await win.evaluate(() => {
      const g = $("#pptx-grid");
      const cards = g ? [...g.querySelectorAll(".pg-card")] : [];
      const im = g ? g.querySelector(".thumb img") : null;
      return {
        shown: $("#modal-pptx").classList.contains("show"),
        cards: cards.length,
        thumbs: g ? g.querySelectorAll(".thumb img").length : 0,
        thumbOk: !!(im && im.naturalWidth > 40 && im.naturalHeight > 20),
        total: ($("#pptx-total") || {}).textContent || "",
        hasAll: !!$("#pptx-all"),
      };
    });
    ok(pick.shown, "① PPTX 能弹出页选择");
    ok(pick.cards === 1 && pick.hasAll, "⑩ PPT 页选择器按页生成卡片 + 全选（1.4.57）", "cards=" + pick.cards);
    ok(pick.thumbs === 1 && pick.thumbOk, "⑩ 每页有一张真的预览缩略图（不是占位空白）", "thumb=" + pick.thumbOk);
    ok(/共\s*1\s*页/.test(pick.total), "⑩ 页数与实际一致", pick.total);

    /* 全选 → 按钮文案与卡片高亮 */
    const allSel = await win.evaluate(async () => {
      const a = $("#pptx-all"); a.checked = true; a.dispatchEvent(new Event("change"));
      await new Promise(r => setTimeout(r, 60));
      const on = $("#pptx-grid").querySelectorAll(".pg-card.on").length;
      const btn = $("#pptx-insert").textContent;
      const info = $("#pptx-selinfo").textContent;
      a.checked = false; a.dispatchEvent(new Event("change"));
      await new Promise(r => setTimeout(r, 60));
      return { on, btn, info, offOn: $("#pptx-grid").querySelectorAll(".pg-card.on").length };
    });
    ok(allSel.on === 1 && /已选 1 页/.test(allSel.info) && allSel.offOn === 0, "⑩ 全选/取消全选同时更新卡片高亮与计数", JSON.stringify(allSel));

    await win.click("#pptx-insert");
    await sleep(2600);
    const p = await win.evaluate(() => {
      const by = {}; S.objs.forEach(o => by[o.type] = (by[o.type] || 0) + 1);
      const txt = S.objs.filter(o => o.type === "text").map(o => o.text);
      const img = S.objs.filter(o => o.type === "image")[0];
      return { n: S.objs.length, by, txt, imgData: img ? String(img.dataUrl).slice(0, 22) : "", toast: ($("#toast") || {}).textContent || "" };
    });
    ok(p.by.text === 1 && p.by.image === 1, "① 含图页导入 1 文字 + 1 图片（不再整页失败）", JSON.stringify(p.by));
    ok((p.txt[0] || "").indexOf("HELLO-PPT-TEXT") >= 0, "② PPT 文字内容正确", p.txt[0]);
    ok(/^data:image\/png;base64,/.test(p.imgData), "③ PPT 图片是可解码的 dataURL", p.imgData + "…");

    /* ---------- ④ ⑥ ⑦ DOCX：页选择器 + 3 文字 + 2 图 ---------- */
    await win.evaluate(() => { S.objs = []; bumpScene(); draw(); const t = $("#toast"); if (t) t.textContent = ""; });
    await win.setInputFiles("#hidden-docx", path.join(OFF, "test-2img.docx"));
    await sleep(2400);
    const dpick = await win.evaluate(() => {
      const g = $("#docx-grid");
      const im = g ? g.querySelector(".thumb img") : null;
      return {
        shown: $("#modal-docx").classList.contains("show"),
        cards: g ? g.querySelectorAll(".pg-card").length : 0,
        thumbs: g ? g.querySelectorAll(".thumb img").length : 0,
        thumbOk: !!(im && im.naturalWidth > 40),
        total: ($("#docx-total") || {}).textContent || "",
        before: S.objs.length,
      };
    });
    ok(dpick.shown && dpick.cards >= 1 && dpick.thumbs >= 1 && dpick.thumbOk, "⑪ Word 也弹预览网格（虚拟分页）", JSON.stringify(dpick));
    ok(dpick.before === 0, "⑪ 弹窗阶段不会偷偷往画布塞对象（要先确认）", "objs=" + dpick.before);

    await win.click("#docx-insert");
    await sleep(2800);
    const d = await win.evaluate(() => {
      const by = {}; S.objs.forEach(o => by[o.type] = (by[o.type] || 0) + 1);
      const texts = S.objs.filter(o => o.type === "text").map(o => ({ t: o.text, y: Math.round(o.y) }));
      const imgs = S.objs.filter(o => o.type === "image").map(o => ({ y: Math.round(o.y), w: Math.round(o.w), h: Math.round(o.h) }));
      return { n: S.objs.length, by, texts, imgs, toast: ($("#toast") || {}).textContent || "" };
    });
    ok(d.by.image === 2 && d.by.text === 3, "④ Word 两段内嵌图片都能导入", JSON.stringify(d.by));
    ok(!d.texts.some(t => t.t === ""), "⑥ 不再插空文本对象", JSON.stringify(d.texts.map(t => t.t)));
    const iy = d.imgs.map(i => i.y).sort((a, b) => a - b);
    ok(iy.length === 2 && Math.abs(iy[0] - iy[1]) > 100, "⑦ 两张图片位置分开（不堆在文末同一坐标）", JSON.stringify(iy));
    const tSorted = d.texts.map(t => t.y).sort((a, b) => a - b);
    ok(d.imgs.length === 2 && d.imgs[0].y > tSorted[0] && d.imgs[0].y < tSorted[tSorted.length - 1], "⑦ 图片落在文本流中间（位置跟随文档顺序）", "imgY=" + iy + " textY=" + tSorted);

    /* ---------- ⑧ 拖拽 .docx（1.4.57：先弹网格，确认后才插入）---------- */
    await win.evaluate(() => { S.objs = []; bumpScene(); draw(); const t = $("#toast"); if (t) t.textContent = ""; });
    const dropDoc = await win.evaluate(async (b64) => {
      const bin = atob(b64); const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      const f = new File([arr], "drag.docx", { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
      const dt = new DataTransfer(); dt.items.add(f);
      window.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 2400));
      return { n: S.objs.length, toast: ($("#toast") || {}).textContent || "", modal: $("#modal-docx").classList.contains("show") };
    }, FS.readFileSync(path.join(OFF, "test-2img.docx")).toString("base64"));
    ok(!/不支持/.test(dropDoc.toast), "⑧ 拖拽 .docx 不再判「不支持」", dropDoc.toast);
    ok(dropDoc.modal === true, "⑧ 拖入 .docx 同样进页选择器", "modal=" + dropDoc.modal);
    await win.click("#docx-insert");
    await sleep(2800);
    const after = await win.evaluate(() => ({ n: S.objs.length, toast: ($("#toast") || {}).textContent || "" }));
    ok(after.n >= 3, "⑧ 拖拽 .docx 能真的导入内容", "objs=" + after.n + " toast=" + after.toast);

    ok(errs.length === 0, "⑨ 全流程无页面异常（此前必有 img is not defined）", errs.length ? errs.slice(0, 2).join(" | ") : "无");
  } catch (e) {
    fail++;
    console.log("  FAIL 脚本异常  [" + (e && e.message || e) + "]");
  } finally {
    console.log("");
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + fail);
    console.log(pass + " PASS / " + fail + " FAIL  (officeimport)");
    try { proc.kill(); } catch (e) { }
    await sleep(400);
  }
})();
