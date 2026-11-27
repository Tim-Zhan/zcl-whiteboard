/* check-clipboard.js —— 系统剪贴板图片粘贴（1.4.58 新增）
   用户报：「画板中右键粘贴无法正常导入剪切板中的图片」。
   1.4.57 的两条原因（本套分别钉住）：
     ① 右键"粘贴"只认 `S.clip`（白板内部复制），系统剪贴板里的图根本没读；
     ② 全文件没有 paste 事件监听，Ctrl+V 也只处理 `S.clip`。
   做法：先用主进程把一张 PNG 写进系统剪贴板（clipboard-write-image 本来就有），
        清空 S.clip 模拟真实场景，再分别走"右键粘贴"和"合成 paste 事件"两条路。
   用法：node verify/check-clipboard.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9685);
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
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-clip-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  const errs = [];
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    win.on("pageerror", e => errs.push(String(e && e.message || e)));
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);
    await win.evaluate(() => { try { newBoard(); } catch (e) { } }); await sleep(700);

    /* ---------- ① 右键菜单"粘贴"（内部剪贴板为空） ---------- */
    const r1 = await win.evaluate(async () => {
      const c = document.createElement("canvas"); c.width = 120; c.height = 80;
      c.getContext("2d").fillStyle = "#e11d48"; c.getContext("2d").fillRect(0, 0, 120, 80);
      const url = c.toDataURL("image/png");
      const w = await window.clipboardBridge.writeImage(url);
      S.clip = [];                                  /* 用户的真实场景：没复制过白板内容 */
      S.objs = []; S.sel = [];
      pasteClipAtWorld({ x: 100, y: 100 });          /* 右键菜单 data-a="paste" 走的就是它 */
      for (let i = 0; i < 40 && !S.objs.some(o => o.type === "image"); i++) await new Promise(r => setTimeout(r, 100));
      const im = S.objs.filter(o => o.type === "image")[0];
      return { ok: w && w.ok, n: S.objs.length, hasImg: !!im,
        w: im && Math.round(im.w), h: im && Math.round(im.h),
        dataOk: !!(im && /^data:image\//.test(im.dataUrl)),
        around: im ? { cx: Math.round(im.x + im.w / 2), cy: Math.round(im.y + im.h / 2) } : null,
        toast: ($("#toast") || {}).textContent || "" };
    });
    ok(r1.ok, "① 能往系统剪贴板写入测试图片（前提）", JSON.stringify(r1.ok));
    ok(r1.hasImg, "① 内部剪贴板为空时，右键「粘贴」导入系统剪贴板里的图片", "objs=" + r1.n + " toast=" + r1.toast);
    ok(r1.dataOk, "② 导入的是真图片（data:image/…）", "");
    ok(!!r1.around && Math.abs(r1.around.cx - 100) < 30 && Math.abs(r1.around.cy - 100) < 30,
      "② 落点就是右键位置（不是画布原点）", r1.around ? "center=" + r1.around.cx + "," + r1.around.cy : "-");
    ok(r1.toast.indexOf("剪贴板是空的") < 0, "① 不再报「剪贴板是空的」", r1.toast);

    /* ---------- ③ Ctrl+V 路径（合成 paste 事件） ---------- */
    const r2 = await win.evaluate(async () => {
      S.objs = []; S.sel = []; S.clip = [];
      const c = document.createElement("canvas"); c.width = 60; c.height = 40;
      c.getContext("2d").fillRect(0, 0, 60, 40);
      const blob = await new Promise(r => c.toBlob(r, "image/png"));
      const dt = new DataTransfer();
      dt.items.add(new File([blob], "p.png", { type: "image/png" }));
      document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      for (let i = 0; i < 40 && !S.objs.length; i++) await new Promise(r => setTimeout(r, 100));
      return { n: S.objs.length, type: S.objs[0] && S.objs[0].type };
    });
    ok(r2.n === 1 && r2.type === "image", "③ Ctrl+V 粘贴位图（paste 事件链路）", "n=" + r2.n + " type=" + r2.type);

    /* ---------- ④ 剪贴板里是文字：Ctrl+V 必须落一个文本框（1.4.81） ---------- */
    const r3 = await win.evaluate(async () => {
      S.objs = []; S.clip = [];
      const dt = new DataTransfer();
      dt.setData("text/plain", "hello");
      document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 400));
      const o = S.objs[0];
      return { n: S.objs.length, type: o && o.type, text: o && o.text, toast: ($("#toast") || {}).textContent || "" };
    });
    /* 1.4.81 之前这里断言的是 n===0（"纯文本不能当成图片"）；用户报"文字贴不了"之后
       纯文本必须变成 text 对象 —— 判据从"不误当图片"升级为"当成文字" */
    ok(r3.n === 1 && r3.type === "text" && /hello/.test(r3.text || ""),
      "④ Ctrl+V 粘贴纯文本 → 落一个文本框（1.4.81）", "n=" + r3.n + " type=" + r3.type + " text=" + r3.text);
    ok(!/图片/.test(r3.toast), "④ 文字粘贴不会被当成图片", r3.toast);

    /* ---------- ⑤ 富文本（Word/网页）→ 纯文本，段落换行保留 ---------- */
    const r3b = await win.evaluate(async () => {
      S.objs = []; S.clip = [];
      const dt = new DataTransfer();
      dt.setData("text/html", "<p>第一段</p><p>第二段<br>折行</p>");
      dt.setData("text/plain", "第一段\n第二段\n折行");
      document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 400));
      const o = S.objs[0];
      return { type: o && o.type, text: o && o.text, lines: o ? String(o.text).split("\n").length : 0 };
    });
    ok(r3b.type === "text" && r3b.lines >= 3, "⑤ 富文本粘贴 → 段落/换行保留（<p>/<br> → \\n）",
      "lines=" + r3b.lines + " text=" + JSON.stringify(r3b.text));

    /* ---------- ⑥ 主进程 clipboard-read 真能读出图（图片优先不回退） ---------- */
    const r5 = await win.evaluate(async () => {
      const c = document.createElement("canvas"); c.width = 40; c.height = 30;
      c.getContext("2d").fillRect(0, 0, 40, 30);
      await window.clipboardBridge.writeImage(c.toDataURL("image/png"));
      const r = await window.clipboardBridge.read();
      return { ok: r && r.ok, kind: r && r.kind, hasUrl: !!(r && r.dataUrl), w: r && r.w, h: r && r.h };
    });
    ok(!!r5.ok && r5.kind === "image" && r5.hasUrl && r5.w === 40 && r5.h === 30,
      "⑥ 主进程 clipboard-read：剪贴板是图时仍然回图片（行为不回退）",
      "kind=" + r5.kind + " " + r5.w + "×" + r5.h);

    /* ---------- ⑦ 右键「粘贴」+ 剪贴板是文字 → 文本框落在右键位置 ---------- */
    const r6 = await win.evaluate(async () => {
      S.objs = []; S.sel = []; S.clip = null;
      /* 系统剪贴板里的真文字写不进去（file:// 下 writeText 被拒），这里替换"读剪贴板"这一层，
         测的是右键菜单之后的白板侧路由：图 → 图片对象、文字 → 文本框、都没有 → 明确提示。 */
      const saved = window.systemClipboardPayload;
      window.systemClipboardPayload = async () => ({ kind: "text", text: "右键粘贴的文字" });
      try {
        pasteClipAtWorld({ x: 260, y: 180 });
        for (let i = 0; i < 20 && !S.objs.length; i++) await new Promise(r => setTimeout(r, 60));
      } finally { window.systemClipboardPayload = saved; }
      const o = S.objs[0];
      return {
        n: S.objs.length, type: o && o.type, text: o && o.text,
        x: o && Math.round(o.x), y: o && Math.round(o.y), sel: S.sel.length,
        toast: ($("#toast") || {}).textContent || ""
      };
    });
    ok(r6.n === 1 && r6.type === "text" && /右键粘贴的文字/.test(r6.text || ""),
      "⑦ 内部剪贴板为空 + 系统剪贴板是文字 → 右键「粘贴」落文本框", "n=" + r6.n + " type=" + r6.type);
    ok(!!r6.x && Math.abs(r6.x - 260) < 30 && Math.abs(r6.y - 180) < 40,
      "⑦ 落点就是右键位置", "x=" + r6.x + " y=" + r6.y);
    ok(!/没有图片/.test(r6.toast), "⑦ 不再报「剪贴板里没有图片」", r6.toast);

    /* ---------- ⑧ 剪贴板里什么都没有 → 明确提示，不崩 ---------- */
    const r6b = await win.evaluate(async () => {
      S.objs = []; S.sel = []; S.clip = null;
      const saved = window.systemClipboardPayload;
      window.systemClipboardPayload = async () => ({ kind: "none" });
      try { await pasteFromSystem(null); } finally { window.systemClipboardPayload = saved; }
      await new Promise(r => setTimeout(r, 200));
      return { n: S.objs.length, toast: ($("#toast") || {}).textContent || "" };
    });
    ok(r6b.n === 0 && /没有可粘贴/.test(r6b.toast), "⑧ 空剪贴板：给明确提示且不新建对象", r6b.toast);

    /* ---------- ⑤ 插入图片菜单仍走同一条链路（回归） ---------- */
    const r4 = await win.evaluate(async () => {
      S.objs = [];
      const c = document.createElement("canvas"); c.width = 90; c.height = 60;
      c.getContext("2d").fillStyle = "#2563eb"; c.getContext("2d").fillRect(0, 0, 90, 60);
      addImageFromDataUrl(c.toDataURL("image/png"), null, "图片已添加");
      for (let i = 0; i < 40 && !S.objs.length; i++) await new Promise(r => setTimeout(r, 100));
      return { n: S.objs.length, toast: ($("#toast") || {}).textContent || "" };
    });
    ok(r4.n === 1 && /图片已添加/.test(r4.toast), "⑤ 菜单插入图片走同一条链路（未回退）", "n=" + r4.n + " toast=" + r4.toast);

    ok(errs.length === 0, "⑥ 全流程无页面异常", errs.length ? errs.slice(0, 2).join(" | ") : "无");
  } catch (e) {
    fail++;
    console.log("  FAIL 脚本异常  [" + (e && e.message || e) + "]");
  } finally {
    console.log("");
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + fail);
    console.log(pass + " PASS / " + fail + " FAIL  (clipboard)");
    try { proc.kill(); } catch (e) { }
    await sleep(400);
  }
})();
