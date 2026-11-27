/* check-longpress.js —— 长按 0.6 秒弹右键菜单的开关（1.4.34）
   用户要求：新增可开关的按钮；明确位置与默认状态；关闭后长按不再触发菜单且不影响其他交互；
   开关状态能正确保存和读取。
   开关有两条入口，同一个状态 S.longPressMenu（默认 true=开）：
     · 设置栏「⋯ → 笔与触控 → 长按画布 0.6 秒弹出右键菜单」
     · 右键菜单「长按 0.6 秒弹出本菜单：开/关」（就地切换）
   断言：
     ① 默认开启，设置栏开关与菜单项文案一致
     ② 按住 0.6s 弹菜单
     ③ 0.45s 就松手 → 不弹
     ④ 按住后移动超过 8px → 不弹（否则"按住拖动平移"会被打断）
     ⑤ 点菜单项能关闭，文案/开关同步，且立即落盘
     ⑥ 关闭后长按 1s 不弹
     ⑦ 关闭后书写照常（照样出一笔），不残留长按状态
     ⑧ 关闭状态重载后仍然关闭（读回正确）
     ⑨ 重新打开后长按又能弹
     ⑩ 设置栏开关也能关闭（两条入口同源）
   用法：node verify/check-longpress.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9698;
const UD = path.join(require("os").tmpdir(), "wbv-longpress-" + process.pid + "-" + Date.now());
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 90; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}
function launch() {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  return spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
}

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

const INJECT = () => {
  window.__down = (type, x, y) => {
    const holder = document.getElementById("canvas-holder");
    holder.dispatchEvent(new PointerEvent("pointerdown", {
      pointerId: 71, pointerType: type, clientX: x, clientY: y, bubbles: true, cancelable: true,
      isPrimary: true, button: 0, buttons: 1, pressure: type === "pen" ? 0.5 : 0.5
    }));
  };
  window.__move = (type, x, y) => {
    const holder = document.getElementById("canvas-holder");
    holder.dispatchEvent(new PointerEvent("pointermove", {
      pointerId: 71, pointerType: type, clientX: x, clientY: y, bubbles: true, cancelable: true,
      isPrimary: true, button: -1, buttons: 1, pressure: 0.5
    }));
  };
  window.__up = (type, x, y) => {
    const holder = document.getElementById("canvas-holder");
    holder.dispatchEvent(new PointerEvent("pointerup", {
      pointerId: 71, pointerType: type, clientX: x, clientY: y, bubbles: true, cancelable: true,
      isPrimary: true, button: 0, buttons: 0, pressure: 0
    }));
  };
  window.__menu = () => document.getElementById("ctx-menu").classList.contains("show");
  window.__closeMenu = () => document.getElementById("ctx-menu").classList.remove("show");
  window.__ui = () => {
    const rail = document.getElementById("sr-longpress");
    const mi = document.getElementById("mi-longpress");
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem("wbc.penprefs.v1") || "{}").longPressMenu; } catch (e) { }
    return {
      state: S.longPressMenu, railOn: !!(rail && rail.classList.contains("on")),
      mi: mi ? mi.textContent : "(无)", saved, timer: !!S._lpTimer, act: window.__wbAct
    };
  };
};

(async () => {
  const proc = launch();
  let browser, win;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);
    await win.evaluate(INJECT);
    await win.evaluate(async () => { newBoard("长按用例"); S.zoom = 1; S.pan = { x: 0, y: 0 }; S.tool = "pen"; _forceFull = true; draw(); await new Promise(r => setTimeout(r, 200)); });

    const a = await win.evaluate(() => __ui());
    ok(a.state === true && a.railOn === true && /开$/.test(a.mi.trim()) && a.saved !== false,
      "① 默认开启：状态/设置栏开关/菜单项文案一致", `state=${a.state} rail=${a.railOn} mi="${a.mi}" saved=${a.saved}`);

    const b = await win.evaluate(async () => {
      __down("pen", 700, 500); await new Promise(r => setTimeout(r, 760));
      const open = __menu(); __closeMenu(); __up("pen", 700, 500);
      return { open };
    });
    ok(b.open === true, "② 按住 0.6 秒弹出右键菜单", "menu.show=" + b.open);

    const c = await win.evaluate(async () => {
      __down("pen", 720, 520); await new Promise(r => setTimeout(r, 450));
      __up("pen", 720, 520); await new Promise(r => setTimeout(r, 400));
      const open = __menu(); __closeMenu();
      return { open, timer: !!S._lpTimer };
    });
    ok(c.open === false, "③ 没到 0.6 秒就松手 → 不弹", "menu.show=" + c.open);

    const d = await win.evaluate(async () => {
      __down("pen", 740, 540); await new Promise(r => setTimeout(r, 120));
      __move("pen", 762, 540);                       /* 移动 22px > 8px */
      await new Promise(r => setTimeout(r, 800));
      const open = __menu(); __closeMenu(); __up("pen", 762, 540);
      return { open, timer: !!S._lpTimer };
    });
    ok(d.open === false && d.timer === false, "④ 移动超过 8px 取消长按（不打断拖动/平移）", `menu=${d.open} timer=${d.timer}`);

    /* ⑤ 菜单项就地关闭 */
    const e1 = await win.evaluate(async () => {
      document.getElementById("mi-longpress").click();
      await new Promise(r => setTimeout(r, 120));
      return __ui();
    });
    ok(e1.state === false && e1.railOn === false && /关$/.test(e1.mi.trim()) && e1.saved === false,
      "⑤ 点右键菜单里的开关能关闭，文案/设置栏/落盘三处同步",
      `state=${e1.state} rail=${e1.railOn} mi="${e1.mi}" saved=${e1.saved}`);

    const f = await win.evaluate(async () => {
      const before = S.objs.length;
      __down("pen", 760, 560); await new Promise(r => setTimeout(r, 1000));
      const open = __menu(); __closeMenu();
      __up("pen", 760, 560); await new Promise(r => setTimeout(r, 250));
      return { open, timer: !!S._lpTimer, before, after: S.objs.length };
    });
    ok(f.open === false && f.timer === false, "⑥ 关闭后长按 1 秒也不弹（定时器未挂起）", `menu=${f.open} timer=${f.timer}`);

    const g = await win.evaluate(async () => {
      const before = S.objs.length;
      __down("pen", 400, 300);
      for (let i = 1; i <= 8; i++) { __move("pen", 400 + i * 12, 300 + i * 2); await new Promise(r => setTimeout(r, 14)); }
      __up("pen", 496, 316);
      await new Promise(r => setTimeout(r, 200));
      return { before, after: S.objs.length, lpFired: !!S._lpFired, menu: __menu() };
    });
    ok(g.after === g.before + 1 && g.menu === false, "⑦ 关闭开关不影响书写（照样出一笔、不误弹菜单）", `对象 ${g.before}→${g.after}`);

    await win.reload({ waitUntil: "domcontentloaded" });
    await sleep(2600);
    await win.evaluate(INJECT);
    /* 重载后可能停在白板列表页：longPressArm 只在 S.page==="canvas" 生效，先进一块板 */
    await win.evaluate(async () => {
      newBoard("长按用例2"); S.zoom = 1; S.pan = { x: 0, y: 0 }; S.tool = "pen";
      _forceFull = true; draw(); await new Promise(r => setTimeout(r, 200));
    });
    const h = await win.evaluate(() => __ui());
    ok(h.state === false && h.railOn === false && /关$/.test(h.mi.trim()),
      "⑧ 重载后仍是关闭状态（读取正确）", `state=${h.state} mi="${h.mi}"`);

    const i2 = await win.evaluate(async () => {
      document.getElementById("mi-longpress").click();      /* 再点一次 → 打开 */
      await new Promise(r => setTimeout(r, 120));
      const st = __ui();
      __down("pen", 520, 420); await new Promise(r => setTimeout(r, 760));
      const open = __menu(); __closeMenu(); __up("pen", 520, 420);
      return { st, open };
    });
    ok(i2.st.state === true && i2.open === true, "⑨ 重新打开后长按又能弹菜单", `state=${i2.st.state} menu=${i2.open}`);

    const j = await win.evaluate(async () => {
      document.getElementById("sr-longpress").click();      /* 设置栏开关 */
      await new Promise(r => setTimeout(r, 120));
      const off = __ui();
      __down("pen", 540, 440); await new Promise(r => setTimeout(r, 800));
      const open = __menu(); __closeMenu(); __up("pen", 540, 440);
      document.getElementById("sr-longpress").click();
      await new Promise(r => setTimeout(r, 120));
      return { off, open, back: __ui() };
    });
    ok(j.off.state === false && j.open === false && j.back.state === true,
      "⑩ 设置栏开关同样生效（两条入口同一状态）",
      `关后 state=${j.off.state} menu=${j.open} 再开=${j.back.state}`);

  } catch (e) {
    console.log("EXCEPTION " + e.message); fail++;
  } finally {
    try { await browser?.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
  console.log(`\n合计 ${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
