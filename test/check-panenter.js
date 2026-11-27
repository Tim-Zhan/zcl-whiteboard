/* check-panenter.js —— 鼠标中键被驱动映射成 Enter 时的平移体验（1.4.24）
   用户原话：「我的 Enter 键绑在鼠标中键上，所以我要拖动画布的时候，你那里输出响应的应该是
   Enter 键，你确保我在鼠标中键上使用 Enter 键移动画布的体验和原生鼠标中键映射的是鼠标中键
   时的体验一样。」
   驱动把中键改成 Enter 后，按下中键只发 Enter 的 keydown/keyup：没有 pointerdown(button=1)，
   有时连 buttons 位都没有 —— 旧的平移只在 pointerdown 里起，所以按中键拖不动。
   本套断言：
     ① Enter 按下 + 指针移动（buttons=0，模拟按钮被吞）→ 起拖，位移与移动距离逐像素一致
     ② 1~2px 手抖不会误起拖
     ③ 指针移动时若带中键位（buttons=4，驱动保留了按钮状态）→ 同样起拖
     ④ 松开 Enter = 松手：dragMode 立刻退出、随后能正常写字
     ⑤ 与原生中键拖拽、Enter+左键拖拽的位移逐像素相同
     ⑥ 平移期间不产生墨迹、不误擦
     ⑦ 失焦 / 页面隐藏时复位（不会"卡在平移态"）
     ⑧ 焦点停在工具栏按钮上时（刚点过工具）光标在画布上仍能平移，光标在工具栏上时 Enter 仍归按钮
   用法：node verify/check-panenter.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9613;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-panenter-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    await win.evaluate(() => {
      window.__ptr = (type, opt) => {
        const holder = document.getElementById("canvas-holder");
        const r = holder.getBoundingClientRect();
        holder.dispatchEvent(new PointerEvent(type, Object.assign({
          bubbles: true, cancelable: true, pointerId: 96, pointerType: "mouse",
          clientX: r.left + 420, clientY: r.top + 320, buttons: 0, button: -1, isPrimary: true
        }, opt || {})));
      };
      window.__key = (type, key) => document.dispatchEvent(new KeyboardEvent(type, { key, code: key, bubbles: true, cancelable: true }));
      window.__st = () => ({ x: Math.round(S.pan.x), y: Math.round(S.pan.y), drag: dragMode, n: S.objs.length, armed: _panArmed, fb: _panFallback });
      window.__scene = () => {
        if (S.page !== "canvas") goCanvas();
        S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.grid = "none"; S.bg = "#fff";
        setTool("pen", true); bumpScene(); drawNow(); panKeysReset();
      };
      window.__base = (() => { const r = document.getElementById("canvas-holder").getBoundingClientRect(); return { x: r.left + 420, y: r.top + 320 }; })();
    });

    console.log("① Enter 按住 + 指针移动（驱动吞掉按钮，buttons=0）");
    const A = await win.evaluate(async () => {
      const w = ms => new Promise(r => setTimeout(r, ms));
      __scene(); await w(120);
      __ptr("pointermove", { clientX: __base.x, clientY: __base.y });
      __key("keydown", "Enter");
      __ptr("pointermove", { clientX: __base.x + 1, clientY: __base.y + 1 });   /* 1px 手抖 */
      const jitter = __st();
      __ptr("pointermove", { clientX: __base.x + 120, clientY: __base.y + 60 });
      __ptr("pointermove", { clientX: __base.x + 180, clientY: __base.y + 90 });
      await w(80);
      const drag = __st();
      __key("keyup", "Enter");
      await w(80);
      return { jitter, drag, up: __st() };
    });
    ok(A.jitter.drag !== "pan" && A.jitter.x === 0, "1px 手抖不起拖（避免鼠标抖一下就平移）", `${A.jitter.drag}/${A.jitter.x}`);
    ok(A.drag.drag === "pan" && A.drag.fb, "Enter 按住一移动就进入 dragMode=pan（move 兜底起拖）", `${A.drag.drag}/fb=${A.drag.fb}`);
    ok(A.drag.x === 180 && A.drag.y === 90, "位移与指针移动逐像素一致（起点是按键那一刻，不丢前几像素）", `${A.drag.x}/${A.drag.y}`);
    ok(A.up.drag === null && !A.up.fb, "松开 Enter = 松手，立刻退出平移", `${A.up.drag}/fb=${A.up.fb}`);

    console.log("② 驱动保留按钮位（pointermove 带 buttons=4）");
    const B = await win.evaluate(async () => {
      const w = ms => new Promise(r => setTimeout(r, ms));
      __scene(); await w(120);
      __ptr("pointermove", { clientX: __base.x, clientY: __base.y });
      __key("keydown", "Enter");
      __ptr("pointermove", { clientX: __base.x + 30, clientY: __base.y, buttons: 4 });
      __ptr("pointermove", { clientX: __base.x + 70, clientY: __base.y + 20, buttons: 4 });
      await w(60);
      const drag = __st();
      __key("keyup", "Enter");
      await w(60);
      return { drag, up: __st() };
    });
    ok(B.drag.drag === "pan" && B.drag.x === 70 && B.drag.y === 20, "带 buttons=4 的移动同样平移，位移准确",
      `${B.drag.drag} ${B.drag.x}/${B.drag.y}`);
    ok(B.up.drag === null, "松键收尾（没有 pointerup 也不会卡住）", String(B.up.drag));

    console.log("③ 三条入口位移一致（原生中键 / Enter+左键 / Enter 兜底）");
    const C = await win.evaluate(async () => {
      const w = ms => new Promise(r => setTimeout(r, ms));
      const run = async (mode) => {
        __scene(); await w(120);
        const dx = 140, dy = 70;
        if (mode === "middle") {
          __ptr("pointerdown", { clientX: __base.x, clientY: __base.y, button: 1, buttons: 4 });
          __ptr("pointermove", { clientX: __base.x + dx, clientY: __base.y + dy, buttons: 4 });
          __ptr("pointerup", { clientX: __base.x + dx, clientY: __base.y + dy, button: 1, buttons: 0 });
        } else if (mode === "enterLeft") {
          __ptr("pointermove", { clientX: __base.x, clientY: __base.y });
          __key("keydown", "Enter");
          __ptr("pointerdown", { clientX: __base.x, clientY: __base.y, button: 0, buttons: 1 });
          __ptr("pointermove", { clientX: __base.x + dx, clientY: __base.y + dy, buttons: 1 });
          __ptr("pointerup", { clientX: __base.x + dx, clientY: __base.y + dy, button: 0, buttons: 0 });
          __key("keyup", "Enter");
        } else {
          __ptr("pointermove", { clientX: __base.x, clientY: __base.y });
          __key("keydown", "Enter");
          __ptr("pointermove", { clientX: __base.x + dx, clientY: __base.y + dy });
          __key("keyup", "Enter");
        }
        await w(80);
        const st = __st();
        return { x: st.x, y: st.y, n: st.n };
      };
      return { mid: await run("middle"), left: await run("enterLeft"), fallback: await run("enter"), };
    });
    ok(C.mid.x === 140 && C.mid.y === 70, "原生中键：位移 140/70", `${C.mid.x}/${C.mid.y}`);
    ok(C.left.x === C.mid.x && C.left.y === C.mid.y, "Enter+左键：与中键完全一致", `${C.left.x}/${C.left.y}`);
    ok(C.fallback.x === C.mid.x && C.fallback.y === C.mid.y, "Enter 兜底（中键被映射）：与中键完全一致", `${C.fallback.x}/${C.fallback.y}`);
    ok(C.mid.n === 0 && C.left.n === 0 && C.fallback.n === 0, "三种平移都不产生墨迹", `${C.mid.n}/${C.left.n}/${C.fallback.n}`);

    console.log("④ 平移后立刻能写字");
    const D = await win.evaluate(async () => {
      const w = ms => new Promise(r => setTimeout(r, ms));
      __scene(); await w(120);
      __ptr("pointermove", { clientX: __base.x, clientY: __base.y });
      __key("keydown", "Enter");
      __ptr("pointermove", { clientX: __base.x + 60, clientY: __base.y + 30 });
      __key("keyup", "Enter");
      await w(80);
      __ptr("pointerdown", { clientX: __base.x, clientY: __base.y, button: 0, buttons: 1 });
      for (let i = 1; i <= 8; i++) __ptr("pointermove", { clientX: __base.x + i * 12, clientY: __base.y + i * 3, buttons: 1 });
      __ptr("pointerup", { clientX: __base.x + 96, clientY: __base.y + 24, button: 0, buttons: 0 });
      await w(120);
      return __st();
    });
    ok(D.n === 1 && D.drag !== "pan", "松键之后左键正常写出 1 条笔画", `笔画=${D.n} drag=${D.drag}`);

    console.log("⑤ 失焦复位（不会卡在平移态）");
    const E = await win.evaluate(async () => {
      const w = ms => new Promise(r => setTimeout(r, ms));
      __scene(); await w(120);
      __ptr("pointermove", { clientX: __base.x, clientY: __base.y });
      __key("keydown", "Enter");
      __ptr("pointermove", { clientX: __base.x + 50, clientY: __base.y });
      const during = __st();
      window.dispatchEvent(new Event("blur"));
      await w(60);
      return { during, after: __st() };
    });
    ok(E.during.drag === "pan", "平移中（blur 之前）dragMode=pan", String(E.during.drag));
    ok(E.after.drag === null && !E.after.armed, "窗口失焦 → 平移结束、不再响应指针移动", `${E.after.drag}/armed=${E.after.armed}`);

    console.log("⑥ 焦点停在工具栏按钮上（刚点过工具）—— 中键映射的 Enter 仍能平移，且不会把按钮再点一次");
    const F = await win.evaluate(async () => {
      const w = ms => new Promise(r => setTimeout(r, ms));
      __scene(); await w(120);
      const btn = document.querySelector("#t-eraser");
      btn.focus();
      const focused = document.activeElement === btn;
      /* 光标回到画布 → 中键（=Enter）按下并拖 */
      __ptr("pointermove", { clientX: __base.x, clientY: __base.y });
      __key("keydown", "Enter");
      const armed = __st();
      __ptr("pointermove", { clientX: __base.x + 90, clientY: __base.y + 40 });
      await w(60);
      const drag = __st();
      __key("keyup", "Enter");
      await w(60);
      const toolAfter = S.tool;
      /* 反向：焦点重新落回按钮、光标停在按钮上 → Enter 仍归按钮，不武装平移 */
      btn.focus();
      const r2 = btn.getBoundingClientRect();
      __ptr("pointermove", { clientX: r2.left + r2.width / 2, clientY: r2.top + r2.height / 2 });
      __key("keydown", "Enter");
      const onBar = __st();
      __key("keyup", "Enter");
      await w(40);
      return { focused, armed: armed.armed, drag, toolAfter, onBarArmed: onBar.armed };
    });
    ok(F.focused, "前置：焦点确实停在工具栏按钮上", "t-eraser");
    ok(F.armed, "光标在画布上 → 焦点在按钮上也能武装平移（否则中键从此不能拖）", String(F.armed));
    ok(F.drag.drag === "pan" && F.drag.x === 90 && F.drag.y === 40, "位移准确 90/40", `${F.drag.drag} ${F.drag.x}/${F.drag.y}`);
    ok(F.toolAfter === "pen", "平移没有把焦点按钮再点一次（工具仍是笔）", String(F.toolAfter));
    ok(!F.onBarArmed, "光标停在工具栏上 → Enter 仍归按钮（不武装平移）", String(F.onBarArmed));

    await browser.close();
  } catch (e) {
    console.log("ERR", e && e.stack || e);
    fail++;
  } finally { try { proc.kill(); } catch (e) { } }
  console.log(`\n合计 ${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
