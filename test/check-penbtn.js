/* 1.4.20：数位板笔上的按钮 = 第二个"临时橡皮"快捷键（与 E 键完全等价）
   用户口径：「把按 E 切换橡皮改为按笔上按钮或按 E，两个快捷键都生效，E 键可在设置改；
   橡皮逻辑全部沿用 1.4.16，除了快捷键以外什么都不变。」
   所以这套断言验的是【等价性】，不是"笔按钮自己有套擦除逻辑"：
     ① 按住笔侧键(button 2) / 笔尾(button 5) → 切成橡皮并记住原工具；松开 → 还原
     ② 按下笔键【不会】自己起擦（dragMode 不是 eraser、eraserPath 为空、对象没变）
        —— 就是"按了一下 E"，擦不擦、什么时候擦全由用户拿已经是橡皮的笔尖决定
     ③ 笔尖落下后划一刀 → 墨迹真的被切开（走的是普通橡皮路径）
     ④ 笔侧键不弹画布右键菜单；鼠标右键菜单照旧
     ⑤ 设置里关掉后笔按钮不再触发（E 键不受影响）
     ⑥ 状态与"按 E"逐项一致：工具、_tempTool、橡皮半径都相同
   用法：node verify/check-penbtn.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9573;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-penbtn-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    /* 页内工具：合成 pen 指针事件（pointerType/button/buttons 与真机一致） */
    await win.evaluate(() => {
      window.__pen = (type, opt) => {
        const holder = document.getElementById("canvas-holder");
        const r = holder.getBoundingClientRect();
        const ev = new PointerEvent(type, Object.assign({
          bubbles: true, cancelable: true, pointerId: 71, pointerType: "pen",
          clientX: r.left + 400, clientY: r.top + 300, pressure: 0.6, isPrimary: true
        }, opt || {}));
        holder.dispatchEvent(ev);   /* 冒泡到 document，document 上的收尾监听也能收到 */
        return ev;
      };
    });

    /* ================= ① 按下切橡皮、松开还原 ================= */
    console.log("① 笔按钮 = 临时橡皮（按下即切、松开即还原）");
    const A = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goCanvas(); await wait(250); closePop();
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.bg = "#ffffff"; S.grid = "none";
      setTool("pen", true);
      const on = S.penBtnEraser !== false;
      __pen("pointerdown", { button: 2, buttons: 2 });
      await wait(20);
      const side = { tool: S.tool, temp: S._tempTool, src: S._tempSrc };
      __pen("pointerup", { button: 2, buttons: 0 });
      await wait(60);
      const afterSide = { tool: S.tool, temp: S._tempTool, src: S._tempSrc };
      __pen("pointerdown", { button: 5, buttons: 32 });
      await wait(20);
      const tail = { tool: S.tool };
      __pen("pointerup", { button: 5, buttons: 0 });
      await wait(60);
      return { on, side, afterSide, tail, afterTail: { tool: S.tool } };
    });
    ok(A.on, "默认开启「笔上按钮 = 临时橡皮」");
    ok(A.side.tool === "eraser" && A.side.temp === "pen", "按住笔侧键(button 2) → 切成橡皮并记住原工具", `${A.side.temp} → ${A.side.tool}`);
    ok(A.side.src === "pen", "记账来源 = 笔按钮（与 E 键区分，互不抢还原）", String(A.side.src));
    ok(A.afterSide.tool === "pen" && !A.afterSide.temp && !A.afterSide.src, "松开笔侧键 → 还原成笔、状态清干净",
      `${A.afterSide.tool}/temp=${A.afterSide.temp}`);
    ok(A.tail.tool === "eraser" && A.afterTail.tool === "pen", "笔尾橡皮端(button 5) 同样有效", `${A.tail.tool} → ${A.afterTail.tool}`);

    /* ================= ② 按笔键不自起擦，但【移动就在擦】 ================= */
    console.log("② 只按笔键不动 → 不起擦；按着笔键移动 → 立刻起擦（1.4.24 与工具栏橡皮同一套判定）");
    const B = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      S.objs = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.sel = [];
      const pts = [];
      for (let k = 0; k < 90; k++) pts.push({ x: 100 + k * 6, y: 300, p: 0.7 });
      S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 6, opacity: 1, pressureMode: false, z: 1 });
      bumpScene(); drawNow();
      setTool("pen", true);
      S.eraserR = 8;
      const n0 = S.objs.length;
      __pen("pointerdown", { button: 2, buttons: 2 });
      await wait(30);
      /* 只按下、一点都没动：不许自己擦 */
      const still = { drag: dragMode, path: !!eraserPath, n: S.objs.length, tool: S.tool };
      /* 按着侧键移动（pressure=0，模拟"没有压力也照样擦"） */
      for (let i = 1; i <= 6; i++) __pen("pointermove", { buttons: 2, pressure: 0, clientX: 0, clientY: 0 });
      await wait(60);
      const mid = { drag: dragMode, path: !!eraserPath, n: S.objs.length, tool: S.tool, contact: null };
      __pen("pointerup", { button: 2, buttons: 0 });
      await wait(60);
      return { n0, still, mid, tool: S.tool, drag: dragMode };
    });
    ok(B.still.tool === "eraser", "笔键按下后工具确实是橡皮", B.still.tool);
    ok(B.still.drag !== "eraser" && !B.still.path, "只按下、没移动 → 不会自己起擦",
      `${B.still.drag}/${B.still.path}`);
    ok(B.mid.drag === "eraser" && B.mid.path, "按着笔键一移动就起擦（不再要求「用力按板子」）",
      `${B.mid.drag}/${B.mid.path}`);
    ok(B.mid.n === B.n0, "也没有改动任何对象", `${B.n0} → ${B.mid.n}`);

    /* ================= ③ 先按按钮再落笔 / 笔尖先落再按按钮 ================= */
    console.log("③ 两种顺序都要能擦");
    const C = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const line = () => { const pts = []; for (let k = 0; k < 90; k++) pts.push({ x: 100 + k * 6, y: 300, p: 0.7 }); return pts; };
      const setup = () => {
        S.objs = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.sel = [];
        S.objs.push({ type: "stroke", points: line(), color: "#1f1f1f", width: 6, opacity: 1, pressureMode: false, z: 1 });
        bumpScene(); drawNow(); setTool("pen", true); S.eraserR = 8;
      };
      const rect = () => document.getElementById("canvas-holder").getBoundingClientRect();
      const cut = (pressFirst) => {
        const b = rect();
        if (pressFirst) __pen("pointerdown", { button: 2, buttons: 2, clientX: b.left + 370, clientY: b.top + 270 });
        /* 笔尖落下：button=0，buttons 里仍带侧键位(2) */
        __pen("pointerdown", { button: 0, buttons: 3, clientX: b.left + 370, clientY: b.top + 270 });
        for (let i = 1; i <= 6; i++) __pen("pointermove", { buttons: 3, clientX: b.left + 370, clientY: b.top + 270 + i * 10 });
        const during = { drag: dragMode, tool: S.tool };
        __pen("pointerup", { button: 0, buttons: 2, clientX: b.left + 370, clientY: b.top + 330 });
        const n = S.objs.length;
        __pen("pointerup", { button: 2, buttons: 0 });
        return { during, n };
      };
      /* A) 先按按钮（笔尖悬空）→ 再落笔 */
      setup(); const nA0 = S.objs.length; const A = cut(true);
      /* B) 笔还没进感应范围就按了按钮（画布收不到那次 pointerdown），
             第一个事件直接是"落笔 + 侧键已按下"：button=0 / buttons=3 */
      setup(); const nB0 = S.objs.length; const B = cut(false);
      await wait(120);
      return { A, nA0, B, nB0, toolAfter: S.tool, drag: dragMode };
    });
    ok(C.A.during.tool === "eraser" && C.A.during.drag === "eraser",
      "先按按钮再落笔 → 笔尖一碰就是橡皮拖动", `${C.A.during.tool}/${C.A.during.drag}`);
    ok(C.A.n > C.nA0, "先按按钮再落笔：划一刀墨迹真的被切开", `${C.nA0} → ${C.A.n}`);
    ok(C.B.during.tool === "eraser" && C.B.during.drag === "eraser",
      "按钮先按（画布没收到 pointerdown）再落笔：同样切橡皮并起擦", `${C.B.during.tool}/${C.B.during.drag}`);
    ok(C.B.n > C.nB0, "这种情况墨迹也被切开", `${C.nB0} → ${C.B.n}`);
    ok(C.toolAfter === "pen" && C.drag === null, "松开笔键后工具与拖动状态都复位", `${C.toolAfter}/${C.drag}`);

    /* ================= ④ 右键菜单抑制 ================= */
    console.log("④ 不会误弹右键菜单");
    const D = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const m = document.getElementById("ctx-menu");
      m.classList.remove("show");
      setTool("pen", true);
      const r = document.getElementById("canvas-holder").getBoundingClientRect();
      __pen("pointerdown", { button: 2, buttons: 2, clientX: r.left + 400, clientY: r.top + 300 });
      __pen("contextmenu", { button: 2, clientX: r.left + 400, clientY: r.top + 300 });
      const penMenu = m.classList.contains("show");
      __pen("pointerup", { button: 2, buttons: 0 });
      m.classList.remove("show");
      /* 鼠标右键必须照旧。等 0.7s 越过"笔按钮松开后 0.6s 的菜单抑制窗" */
      await wait(700);
      holder.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 400, clientY: r.top + 300, button: 2 }));
      const mouseMenu = m.classList.contains("show");
      m.classList.remove("show");
      await wait(30);
      return { penMenu, mouseMenu };
    });
    ok(!D.penMenu, "笔侧键不会弹出画布右键菜单", D.penMenu ? "弹了" : "没弹");
    ok(D.mouseMenu, "鼠标右键菜单照旧（未被笔按钮逻辑影响）", D.mouseMenu ? "正常" : "失效");

    /* ================= ⑤ 开关可关，E 键不受影响 ================= */
    console.log("⑤ 开关可关（E 键照旧）");
    const E = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      setTool("pen", true);
      const btn = document.getElementById("sr-penbtn");
      btn.click();                       /* 走真实的设置开关，而不是直接改 S */
      const off = S.penBtnEraser === false;
      __pen("pointerdown", { button: 2, buttons: 2 });
      const toolOff = S.tool;
      __pen("pointerup", { button: 2, buttons: 0 });
      /* E 键（键盘路径）必须仍然可用 */
      document.dispatchEvent(new KeyboardEvent("keydown", { code: S.hotkeys.tempEraser, key: "e", bubbles: true }));
      const keyOn = S.tool;
      document.dispatchEvent(new KeyboardEvent("keyup", { code: S.hotkeys.tempEraser, key: "e", bubbles: true }));
      await wait(20);
      const keyOff = S.tool;
      btn.click();
      await wait(30);
      const back = S.penBtnEraser !== false;
      return { off, toolOff, keyOn, keyOff, back };
    });
    ok(E.off, "设置里可以关掉「笔上按钮 = 临时橡皮」", "penBtnEraser=" + E.off);
    ok(E.toolOff === "pen", "关掉后笔侧键不再切橡皮", E.toolOff);
    ok(E.keyOn === "eraser" && E.keyOff === "pen", "关掉笔按钮不影响 E 键临时橡皮", `${E.keyOn} → ${E.keyOff}`);
    ok(E.back, "再点一次可恢复开启", "penBtnEraser=" + E.back);

    /* ================= ⑥ 与 E 键状态逐项一致 ================= */
    console.log("⑥ 笔按钮与 E 键等价");
    const F = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      setTool("pen", true);
      S.eraserR = 12;
      /* 键盘路径 */
      document.dispatchEvent(new KeyboardEvent("keydown", { code: S.hotkeys.tempEraser, key: "e", bubbles: true }));
      const byKey = { tool: S.tool, temp: S._tempTool, r: S.eraserWidth, sp: S.eraserSp };
      document.dispatchEvent(new KeyboardEvent("keyup", { code: S.hotkeys.tempEraser, key: "e", bubbles: true }));
      await wait(30);
      /* 笔按钮路径 */
      setTool("pen", true);
      S.eraserR = 12;
      __pen("pointerdown", { button: 2, buttons: 2 });
      const byPen = { tool: S.tool, temp: S._tempTool, r: S.eraserWidth, sp: S.eraserSp };
      __pen("pointerup", { button: 2, buttons: 0 });
      await wait(30);
      return { byKey, byPen, keyAfter: S.tool, penAfter: S.tool };
    });
    ok(F.byPen.tool === F.byKey.tool, "两种入口的工具状态一致", `${F.byKey.tool} / ${F.byPen.tool}`);
    ok(F.byPen.temp === F.byKey.temp, "记住的原工具一致", `${F.byKey.temp} / ${F.byPen.temp}`);
    ok(F.byPen.r === F.byKey.r, "橡皮半径一致（笔按钮不额外改半径）", `${F.byKey.r} / ${F.byPen.r}`);
    ok(F.byPen.sp === F.byKey.sp, "速度感应状态一致（不额外重置）", `${F.byKey.sp} / ${F.byPen.sp}`);

    /* ================= ⑦ 两个触发器同时按住，互不抢还原 ================= */
    console.log("⑦ E 键与笔按钮同时按住（_tempSrc 记账，不互相踩）");
    const G = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      setTool("pen", true);
      /* E 先按 → 笔按钮再按 → 松笔按钮：橡皮必须还在（E 还按着） */
      document.dispatchEvent(new KeyboardEvent("keydown", { code: S.hotkeys.tempEraser, key: "e", bubbles: true }));
      __pen("pointerdown", { button: 2, buttons: 2 });
      const bothOn = { tool: S.tool, temp: S._tempTool, src: S._tempSrc };
      __pen("pointerup", { button: 2, buttons: 0 });
      const afterPenUp = { tool: S.tool, temp: S._tempTool, src: S._tempSrc };
      document.dispatchEvent(new KeyboardEvent("keyup", { code: S.hotkeys.tempEraser, key: "e", bubbles: true }));
      await wait(20);
      const afterKeyUp = { tool: S.tool, temp: S._tempTool, src: S._tempSrc };
      return { bothOn, afterPenUp, afterKeyUp };
    });
    ok(G.bothOn.tool === "eraser" && G.bothOn.src === "key", "E 先按住 → 笔按钮不再重复切（来源仍是 E）",
      `${G.bothOn.tool}/${G.bothOn.src}`);
    ok(G.afterPenUp.tool === "eraser", "松开笔按钮不会把 E 键的临时橡皮提前还掉", G.afterPenUp.tool);
    ok(G.afterKeyUp.tool === "pen" && !G.afterKeyUp.temp, "最后松开 E 才还原成笔", `${G.afterKeyUp.tool}/${G.afterKeyUp.temp}`);

    /* ================= ⑧ 轻触即擦（不需要压力阈值） ================= */
    console.log("⑧ 轻触即起擦（只有 pointermove、没有 pointerdown）");
    const H = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const line = () => { const a = []; for (let k = 0; k < 90; k++) a.push({ x: 100 + k * 6, y: 300, p: 0.7 }); return a; };
      const setup = () => {
        S.objs = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.sel = [];
        S.objs.push({ type: "stroke", points: line(), color: "#1f1f1f", width: 6, opacity: 1, pressureMode: false, z: 1 });
        bumpScene(); drawNow(); setTool("eraser", true); S.eraserR = 8;
      };
      const rc = () => document.getElementById("canvas-holder").getBoundingClientRect();
      /* A：笔尖轻触（pressure 极小），全程没有 pointerdown —— 1.4.21 之前这一段完全擦不动 */
      setup();
      const n0 = S.objs.length;
      const r = rc();
      for (let i = 0; i < 8; i++) {
        __pen("pointermove", { pointerType: "pen", buttons: 1, pressure: 0.02, clientX: r.left + 370, clientY: r.top + 270 + i * 8 });
        await wait(16);
      }
      const light = { drag: dragMode, ch: S.eraserChanged, acc: (_eraseAcc || []).length, rmin: _eraseRMin };
      __pen("pointerup", { button: 0, buttons: 0, pressure: 0, pointerType: "pen" });
      await wait(90);
      light.n = S.objs.length;   /* 对象数必须在松手后取：拖动中只挖洞、松手才切分 */
      /* B：鼠标悬停（buttons=0、pressure=0）不能误擦 */
      setup();
      const m0 = S.objs.length;
      for (let i = 0; i < 8; i++) {
        __pen("pointermove", { pointerType: "mouse", buttons: 0, pressure: 0, clientX: r.left + 370, clientY: r.top + 270 + i * 8 });
        await wait(16);
      }
      const hover = { drag: dragMode, n: S.objs.length };
      return { n0, light, m0, hover };
    });
    ok(H.light.drag === "eraser", "轻触（无 pointerdown）也能起橡皮拖动", String(H.light.drag));
    ok(H.light.n > H.n0, "轻触划动真的擦掉了墨迹（压力 0.02 即可）", `${H.n0} → ${H.light.n} ch=${H.light.ch} acc=${H.light.acc} rmin=${H.light.rmin}`);
    ok(H.hover.drag !== "eraser" && H.hover.n === H.m0, "鼠标悬停不会被误当成接触",
      `${H.hover.drag}/${H.m0} → ${H.hover.n}`);

    console.log(`\n  合计 ${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})();
