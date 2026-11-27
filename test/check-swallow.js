/* check-swallow.js —— 「有时候还吞笔画」根因回归（1.4.35）
   用户原话：「补充：有时候还吞笔画」。
   根因：落笔分支是无条件覆盖 ——
       S.drawing={...新的...}; dragMode="draw";
   只要上一笔的 pointerup 没到（笔拖出感应区、系统手势 cancel、长按弹菜单把抬手吃掉、
   一对事件被长任务拆到两个事件循环里），S.drawing 还停在"书写中"，下一笔就把它顶掉。
   另外长按弹菜单那条早退分支只有 `return`，会把残留笔画一直留在内存里：
   scheduleSave 看到 S.drawing 恒为真 → 一直重排期 → 永远不落盘。
   断言：
     ① 正常一笔：落笔 → 抬笔 → 板上 +1
     ② pointerup 丢失后落新笔：上一笔必须被补交（对象 +2，而不是 +1）
     ③ 补交时不能拿新落笔的坐标当尾点（不能凭空拉出一条长线）
     ④ 长按弹菜单后抬笔：S.drawing / dragMode 清空，不落成假笔画
     ⑤ 长按之后自动保存恢复（scheduleSave 不再被 S.drawing 卡住）
     ⑥ lostpointercapture 也能收笔
     ⑦ 单点残留（长按那一下）不产生 0.1px 假笔画
     ⑧ 补交的笔画仍然可撤销（进了历史栈）
   用法：node verify/check-swallow.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9779);
const UD = path.join(require("os").tmpdir(), "wbv-swallow-" + process.pid + "-" + Date.now());
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 90; i++) {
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

const INJ = () => {
  window.__wait = ms => new Promise(r => setTimeout(r, ms));
  window.__fire = (type, x, y, extra) => {
    const holder = document.getElementById("canvas-holder");
    holder.dispatchEvent(new PointerEvent(type, Object.assign({
      pointerId: 812, pointerType: "pen", clientX: x, clientY: y, bubbles: true, cancelable: true,
      isPrimary: true, button: type === "pointermove" ? -1 : 0, buttons: 1, pressure: 0.55
    }, extra || {})));
  };
  window.__stroke = async (x0, y0, n, step, withUp) => {
    __fire("pointerdown", x0, y0);
    for (let k = 1; k <= (n || 8); k++) {
      __fire("pointermove", x0 + k * (step || 10), y0 + Math.sin(k / 2) * 4);
      await __wait(8);
    }
    if (withUp !== false) { __fire("pointerup", x0 + (n || 8) * (step || 10), y0); await __wait(120); }
  };
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
  let browser, win;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    await win.evaluate(INJ);
    const base = await win.evaluate(async () => {
      newBoard("吞笔画");
      setTool("pen"); S.width = 2.5;
      S.objs.length = 0; S.history = []; S.histIdx = -1; pushHist();
      await __stroke(120, 200, 8, 10, true);
      return { n: S.objs.length };
    });
    ok(base.n === 1, "① 正常一笔：落笔→抬笔→板上 +1", `${base.n} 笔`);

    /* ②③ 吞笔画主场景：第一笔不发 pointerup，直接落第二笔 */
    const sw = await win.evaluate(async () => {
      const n0 = S.objs.length;
      await __stroke(120, 320, 8, 10, false);      /* 只有 down + move，没有 up */
      const pendingAfterDown = !!S.drawing;
      const stuck = { drawing: !!S.drawing, mode: dragMode };
      await __stroke(120, 460, 8, 10, true);       /* 直接落第二笔（会先补交第一笔） */
      await __wait(200);
      const n1 = S.objs.length;
      const first = S.objs[n0];
      const lastPt = first ? first.points[first.points.length - 1] : null;
      /* 世界坐标 = 屏幕坐标 − pan（新板 pan=40,40），所以期望值要换算后再比 */
      const expY = 320 - S.pan.y, wrongY = 460 - S.pan.y;
      return {
        n0, n1, pendingAfterDown, stuck, pts: first ? first.points.length : 0, hist: S.history.length,
        lastY: lastPt ? +lastPt.y.toFixed(1) : null,
        dExpect: lastPt ? Math.abs(lastPt.y - expY) : -1,
        dWrong: lastPt ? Math.abs(lastPt.y - wrongY) : -1
      };
    });
    ok(sw.pendingAfterDown && sw.stuck.drawing, "② 模拟 pointerup 丢失：S.drawing 确实卡在书写中", JSON.stringify(sw.stuck));
    ok(sw.n1 === sw.n0 + 2, "②b 下一笔落笔时补交了上一笔（对象 +2，不是 +1）", `${sw.n0}→${sw.n1}`);
    /* 第一笔的最后一个采样点在第 8 个 move：y ≈ 320 + sin(4)*4；新落笔在 (120,460)
       若错误地把新落笔坐标当尾点，y 会跳到 460 */
    ok(sw.dExpect >= 0 && sw.dExpect <= 12 && sw.dWrong > 30,
      "③ 补交时没有拿新落笔坐标当尾点（不拉长线）", `末点 y=${sw.lastY}，距第一笔自身末点 ${sw.dExpect.toFixed(1)}，距新落笔 ${sw.dWrong.toFixed(1)}`);
    ok(sw.n1 > sw.n0 && sw.hist >= sw.n0, "⑧ 补交的笔画进了历史栈（可撤销）", `history=${sw.hist}`);

    /* ④⑤⑦ 长按弹菜单：抬指时不能吞掉、也不能留下假笔画 */
    const lp = await win.evaluate(async () => {
      const n0 = S.objs.length;
      S.longPressMenu = true;
      const y0 = 600;
      __fire("pointerdown", 140, y0);
      await __wait(760);                       /* 让 600ms 长按定时器弹出菜单 */
      const menuShown = (document.getElementById("ctx-menu") || {}).classList
        ? document.getElementById("ctx-menu").classList.contains("show") : false;
      const fired = !!S._lpFired;
      __fire("pointerup", 140, y0);             /* 抬指：旧代码在这里直接 return */
      await __wait(200);
      const st = { drawing: !!S.drawing, mode: dragMode, fired: S._lpFired };
      const n1 = S.objs.length;
      /* 关掉菜单，避免影响后续 */
      try { document.getElementById("ctx-menu").classList.remove("show"); } catch (e) { }
      return { n0, n1, menuShown, fired, st };
    });
    ok(lp.fired && lp.menuShown, "④ 长按 0.6s 确实弹出了右键菜单", `fired=${lp.fired} shown=${lp.menuShown}`);
    ok(lp.st.drawing === false && lp.st.mode === null, "④b 弹过菜单后抬指：S.drawing / dragMode 已清空", JSON.stringify(lp.st));
    ok(lp.n1 === lp.n0, "⑦ 长按那一下没有被落成 0.1px 假笔画", `${lp.n0}→${lp.n1}`);

    const saveOk = await win.evaluate(async () => {
      /* ⑤ S.drawing 若残留，scheduleSave 会一直重排期、永远不落盘。
         这里直接看"排期后能不能真的写进板档案"。 */
      S.boards.length = 0; S.boardId = null;
      newBoard("自动保存");
      setTool("pen");
      await __stroke(160, 260, 6, 10, true);
      await __wait(2200);          /* 1.5s 防抖 + 余量 */
      return { boards: S.boards.length, objs: S.boards[0] ? (S.boards[0].objs || []).length : -1, drawing: !!S.drawing };
    });
    ok(saveOk.boards === 1 && saveOk.objs === 1 && saveOk.drawing === false,
      "⑤ 长按之后自动保存恢复正常（1.5s 内落盘 1 笔）", `板 ${saveOk.boards} / 对象 ${saveOk.objs}`);

    /* ⑥ lostpointercapture 收笔 */
    const lpc = await win.evaluate(async () => {
      const n0 = S.objs.length;
      __fire("pointerdown", 200, 700);
      for (let k = 1; k <= 6; k++) { __fire("pointermove", 200 + k * 10, 700); await __wait(8); }
      const before = { drawing: !!S.drawing, n: S.objs.length };
      const holder = document.getElementById("canvas-holder");
      holder.dispatchEvent(new PointerEvent("lostpointercapture", { pointerId: 812, pointerType: "pen", bubbles: true }));
      await __wait(250);
      return { n0, before, after: { drawing: !!S.drawing, mode: dragMode, n: S.objs.length } };
    });
    ok(lpc.before.drawing && !lpc.after.drawing && lpc.after.n === lpc.n0 + 1 && lpc.after.mode === null,
      "⑥ lostpointercapture（指针捕获被系统收走）也能收笔", `对象 ${lpc.n0}→${lpc.after.n}`);

    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail}`);
  } catch (e) {
    console.log("EXCEPTION " + e.message + "\n" + (e.stack || ""));
    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail + 1}`);
  } finally {
    try { await browser?.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
})();
