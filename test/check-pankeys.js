/* check-pankeys.js —— 按住 Enter 拖画布 = 按住鼠标中键拖画布（1.4.23）
   用户原话：「把按住 enter 键的逻辑和按住鼠标中键一样，都可以移动画布，逻辑代码用同一套，
   不要搞出奇怪 bug」。
   所以这套断言验的是【同一条路径 + 互不干扰】，不是"Enter 自己有一份平移实现"：
     ① 三条入口（Enter / 空格 / 中键）拖同样的距离 → S.pan 位移逐像素相同
     ② Enter 平移期间 dragMode 必须是 "pan"（跟中键完全一致），且不会画出墨迹
     ③ 松开 Enter 后左键立刻恢复写字（不残留平移态）
     ④ Enter 与空格同时按住：先松开的那一个不能把平移状态清掉
     ⑤ Enter 的四类"别人的回车"不许抢：输入框、弹窗、按钮焦点（点画布后自动让位）
     ⑥ 笔指针按住 Enter 也平移（和空格一致）
     ⑦ 窗口失焦 → 平移键状态清空（否则回来写不了字）
     ⑧ 中键平移行为不回归（对照基线）
   用法：node verify/check-pankeys.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9591;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-pankeys-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    /* 页内工具：合成指针 / 键盘事件（pointerType、button、buttons 与真机一致） */
    await win.evaluate(() => {
      window.__ptr = (type, opt) => {
        const holder = document.getElementById("canvas-holder");
        const r = holder.getBoundingClientRect();
        const ev = new PointerEvent(type, Object.assign({
          bubbles: true, cancelable: true, pointerId: 91, pointerType: "mouse",
          clientX: r.left + 420, clientY: r.top + 320, buttons: 0, button: -1, isPrimary: true,
        }, opt || {}));
        holder.dispatchEvent(ev);
        return ev;
      };
      window.__key = (type, key, code) => {
        document.dispatchEvent(new KeyboardEvent(type, { key, code: code || key, bubbles: true, cancelable: true }));
      };
      /* 一次完整拖动：按下 → 位移 (dx,dy) → 抬起；返回期间观察到的状态 */
      window.__drag = async (dx, dy, mode) => {
        const wait = ms => new Promise(r => setTimeout(r, ms));
        const r = document.getElementById("canvas-holder").getBoundingClientRect();
        const x0 = r.left + 420, y0 = r.top + 320;
        const before = { x: S.pan.x, y: S.pan.y, n: S.objs.length };
        const btn = mode === "middle" ? 1 : 0;
        const bits = mode === "middle" ? 4 : 1;
        __ptr("pointerdown", { clientX: x0, clientY: y0, button: btn, buttons: bits });
        const d0 = dragMode;
        __ptr("pointermove", { clientX: x0 + dx / 2, clientY: y0 + dy / 2, button: -1, buttons: bits });
        __ptr("pointermove", { clientX: x0 + dx, clientY: y0 + dy, button: -1, buttons: bits });
        const d1 = dragMode;
        await wait(16);
        __ptr("pointerup", { clientX: x0 + dx, clientY: y0 + dy, button: btn, buttons: 0 });
        await wait(16);
        return {
          dx: +(S.pan.x - before.x).toFixed(2), dy: +(S.pan.y - before.y).toFixed(2),
          mode0: d0, mode1: d1, modeEnd: dragMode, added: S.objs.length - before.n,
          stroke: !!S.drawing,
        };
      };
      window.__reset = async () => {
        const wait = ms => new Promise(r => setTimeout(r, ms));
        goCanvas(); await wait(220); closePop();
        S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 };
        S.bg = "#ffffff"; S.grid = "none";
        panKeysReset();
        dragMode = null; S.drawing = null;
        setTool("pen", true);
        bumpScene(); drawNow(); await wait(60);
      };
    });

    /* ================= ① 三条入口位移必须完全一致 ================= */
    console.log("① Enter / 空格 / 中键 三个入口拖同样的距离 → 位移一致");
    const A = await win.evaluate(async () => {
      const out = {};
      await __reset();
      __key("keydown", "Enter", "Enter");
      out.enterArmed = S._spaceDown === true;
      out.enterKey = await __drag(120, 70, "left");
      __key("keyup", "Enter", "Enter");
      out.enterDisarmed = S._spaceDown === false;

      await __reset();
      __key("keydown", " ", "Space");
      out.spaceArmed = S._spaceDown === true;
      out.spaceKey = await __drag(120, 70, "left");
      __key("keyup", " ", "Space");

      await __reset();
      out.middle = await __drag(120, 70, "middle");
      out.tail = { objs: S.objs.length, drawing: !!S.drawing, temp: S._tempTool || null };
      return out;
    });
    ok(A.enterArmed, "按住 Enter → 进入临时平移态（与空格同一个标志）", "S._spaceDown=" + A.enterArmed);
    ok(A.enterKey.dx === 120 && A.enterKey.dy === 70, "Enter 平移位移精确等于指针位移", `(${A.enterKey.dx},${A.enterKey.dy})`);
    ok(A.enterKey.mode0 === "pan" && A.enterKey.mode1 === "pan", "Enter 拖动期间 dragMode = pan（中键同一条路径）", `${A.enterKey.mode0}/${A.enterKey.mode1}`);
    ok(A.enterKey.added === 0, "Enter 平移不会顺手画出墨迹", "新增对象 " + A.enterKey.added);
    ok(A.middle.mode0 === "pan" && A.middle.dx === 120 && A.middle.dy === 70, "中键平移基线未回归", `(${A.middle.dx},${A.middle.dy})`);
    ok(A.spaceKey.dx === A.enterKey.dx && A.spaceKey.dy === A.enterKey.dy, "空格与 Enter 位移完全相同（同一套逻辑）",
      `空格(${A.spaceKey.dx},${A.spaceKey.dy}) / Enter(${A.enterKey.dx},${A.enterKey.dy})`);
    ok(A.enterDisarmed, "松开 Enter → 平移态清空");
    ok(A.tail.objs === 0 && !A.tail.drawing && !A.tail.temp, "三条路径都没留下墨迹/临时工具残留", JSON.stringify(A.tail));

    /* ================= ② 松开 Enter 立刻能写字 ================= */
    console.log("② 松开 Enter 后左键马上恢复写字（不残留平移态）");
    const B = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      await __reset();
      __key("keydown", "Enter", "Enter");
      await __drag(60, 30, "left");
      __key("keyup", "Enter", "Enter");
      const d = await __drag(80, 0, "left");   /* 左键写字 */
      await wait(80);
      return { pan: d, objs: S.objs.length, type: S.objs[0] && S.objs[0].type, drawing: !!S.drawing };
    });
    ok(B.objs === 1 && B.type === "stroke", "松开 Enter 后左键拖动画出 1 条笔画（不是继续平移）", `${B.objs} 个 / ${B.type}`);
    ok(B.pan.dx === 0 && B.pan.dy === 0, "此时画布不动（确实不在平移）", `(${B.pan.dx},${B.pan.dy})`);

    /* ================= ③ 两键同按互不清状态 ================= */
    console.log("③ Enter 与空格同时按住：先松开那个不能把平移吞掉");
    const C = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      await __reset();
      __key("keydown", "Enter", "Enter");
      __key("keydown", " ", "Space");
      __key("keyup", " ", "Space");                 /* 只松空格 */
      const stillArmed = S._spaceDown === true;
      const d1 = await __drag(40, 20, "left");
      __key("keyup", "Enter", "Enter");
      const offNow = S._spaceDown === false;
      const d2 = await __drag(40, 20, "left");      /* 现在应该是在写字 */
      await wait(60);
      return { stillArmed, d1, offNow, d2, objs: S.objs.length };
    });
    ok(C.stillArmed, "松空格后 Enter 仍生效（来源表各记各的）", "S._spaceDown=" + C.stillArmed);
    ok(C.d1.dx === 40 && C.d1.dy === 20, "此时拖动仍然是平移", `(${C.d1.dx},${C.d1.dy})`);
    ok(C.offNow && C.d2.dx === 0, "两键都松开后立刻回到写字", "pan=" + C.d2.dx + " / 笔画 " + C.objs + " 条");

    /* ================= ④ 不抢"别人的回车" ================= */
    console.log("④ 输入框 / 弹窗 / 按钮 上的 Enter 不许被平移抢走");
    const D = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      await __reset();
      const out = {};
      /* 输入框：事件目标就是输入框 → 全局快捷键整体 return */
      appPrompt("测试", "ab", () => { });
      await wait(150);
      const inp = document.getElementById("pm-input");
      inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
      out.inInput = S._spaceDown;
      out.inInputDefaultPrevented = null;
      document.getElementById("pm-cancel").click();
      await wait(80);
      /* 弹窗开着但焦点在背景上 */
      const ms2 = document.getElementById("modal-settings");
      ms2.classList.add("show");
      document.body.focus();
      __key("keydown", "Enter", "Enter");
      out.inModal = S._spaceDown;
      document.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", bubbles: true }));
      ms2.classList.remove("show");
      await wait(50);
      /* 焦点在按钮上（刚点过工具栏），且【光标也停在那个按钮上】→ 回车是"点按钮"，不平移。
         1.4.24 起光标在画布上时 Enter 让位给平移（中键被驱动映射成 Enter 的机器要靠它拖画布），
         所以这里必须把光标也放到按钮上才是真正的"回车归按钮"场景。 */
      const btn = document.getElementById("btn-app-more");
      const _br = btn.getBoundingClientRect();
      __ptr("pointermove", { clientX: _br.left + _br.width / 2, clientY: _br.top + _br.height / 2 });
      btn.focus();
      __key("keydown", "Enter", "Enter");
      out.onButton = { armed: S._spaceDown, active: (document.activeElement && document.activeElement.id) || "" };
      document.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", bubbles: true }));
      btn.blur();
      await wait(30);
      __key("keydown", "Enter", "Enter");
      out.afterBlur = S._spaceDown;
      __key("keyup", "Enter", "Enter");
      /* 在画布上按一下 → 焦点自动从按钮让位 */
      btn.focus();
      __ptr("pointerdown", { button: 0, buttons: 1 });
      __ptr("pointerup", { button: 0, buttons: 0 });
      await wait(40);
      out.focusAfterCanvas = (document.activeElement && document.activeElement.tagName) || "";
      __key("keydown", "Enter", "Enter");
      out.panAfterCanvas = S._spaceDown;
      __key("keyup", "Enter", "Enter");
      return out;
    });
    ok(D.inInput === false || D.inInput === undefined, "输入框里按 Enter 不平移", "S._spaceDown=" + D.inInput);
    ok(!D.inModal, "弹窗开着（焦点在背景）时 Enter 不穿到画布", "S._spaceDown=" + D.inModal);
    ok(!D.onButton.armed, "焦点在按钮上时 Enter 留给按钮（不平移）", "焦点=" + D.onButton.active);
    ok(D.afterBlur === true, "按钮失焦后 Enter 恢复平移");
    ok(D.panAfterCanvas === true, "点过画布（焦点让位给 CANVAS/BODY）后 Enter 正常平移", "焦点=" + D.focusAfterCanvas);

    /* ================= ⑤ 笔指针 + 失焦复位 ================= */
    console.log("⑤ 笔指针按住 Enter 也平移；窗口失焦清空平移键");
    const E = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      await __reset();
      __key("keydown", "Enter", "Enter");
      const r = document.getElementById("canvas-holder").getBoundingClientRect();
      const x0 = r.left + 420, y0 = r.top + 320;
      const before = { x: S.pan.x, y: S.pan.y };
      __ptr("pointerdown", { pointerType: "pen", clientX: x0, clientY: y0, button: 0, buttons: 1, pressure: 0.4 });
      const mode = dragMode;
      __ptr("pointermove", { pointerType: "pen", clientX: x0 + 55, clientY: y0 + 25, button: -1, buttons: 1, pressure: 0.4 });
      __ptr("pointerup", { pointerType: "pen", clientX: x0 + 55, clientY: y0 + 25, button: 0, buttons: 0, pressure: 0 });
      await wait(40);
      const pen = { dx: +(S.pan.x - before.x).toFixed(2), dy: +(S.pan.y - before.y).toFixed(2), mode, objs: S.objs.length };
      /* 失焦复位 */
      window.dispatchEvent(new Event("blur"));
      const blurred = S._spaceDown === false;
      __key("keyup", "Enter", "Enter");
      return { pen, blurred };
    });
    ok(E.pen.mode === "pan" && E.pen.dx === 55 && E.pen.dy === 25, "笔尖 + Enter 拖动 = 平移（与空格行为一致）",
      `${E.pen.mode} (${E.pen.dx},${E.pen.dy})`);
    ok(E.pen.objs === 0, "笔 + Enter 平移不落墨", "新增对象 " + E.pen.objs);
    ok(E.blurred, "窗口失焦时平移键状态被清空（回来还能正常写字）");

    /* ================= ⑥ 开关式回归：中键 + 右键不受影响 ================= */
    console.log("⑥ 相邻功能没被带坏：右键菜单、E 临时橡皮");
    const F = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      await __reset();
      const out = {};
      /* E 键临时橡皮 */
      __key("keydown", "e", "KeyE");
      out.eraserOn = { tool: S.tool, temp: S._tempTool };
      __key("keyup", "e", "KeyE");
      out.eraserOff = { tool: S.tool, temp: S._tempTool };
      /* 中键不弹浏览器默认滚动/菜单（dragMode=pan 且没进入选区） */
      const r = document.getElementById("canvas-holder").getBoundingClientRect();
      __ptr("pointerdown", { clientX: r.left + 500, clientY: r.top + 300, button: 1, buttons: 4 });
      out.midMode = dragMode;
      __ptr("pointerup", { clientX: r.left + 500, clientY: r.top + 300, button: 1, buttons: 0 });
      out.midEnd = dragMode;
      await wait(30);
      return out;
    });
    ok(F.eraserOn.tool === "eraser" && F.eraserOff.tool === "pen", "E 临时橡皮仍然按下切/松开还原",
      `${F.eraserOn.tool} → ${F.eraserOff.tool}`);
    ok(F.midMode === "pan" && F.midEnd === null, "中键平移按下/抬起状态干净", `${F.midMode} → ${F.midEnd}`);

    console.log("\n  合计 " + pass + " PASS / " + fail + " FAIL");
    await browser.close();
  } finally { try { proc.kill(); } catch (e) { } }
  process.exitCode = fail ? 1 : 0;
})();
