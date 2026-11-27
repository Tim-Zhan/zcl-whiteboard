/* 关闭按钮 = 收进托盘（1.4.89）
   用户要求：点标题栏的 X 不要退出软件，收起来；真正退出只能在托盘菜单里点。

   要钉住的四件事（都是主进程行为，渲染层点不到标题栏，所以主进程开了一对只在
   CDP 会话里注册的钩子 wb-test-close / wb-test-show / wb-test-quit）：
     ① 点 X 之后窗口不可见、进程还活着、托盘图标已建；
     ② 没被误标成"退出"（quitForReal 仍 false）；
     ③ 托盘能把窗口叫回来（show），且连点两次 X 不会变成退出（幂等）；
     ④ 托盘"退出"之后进程真的没了 —— 防止做成"永远退不掉的僵尸进程"。

   用法：node verify/check-close.js */
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9486;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }
async function cdpAlive() { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); return r.ok; } catch (e) { return false; } }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-close-" + process.pid)], { stdio: "ignore", env });
  let exited = false;
  proc.on("exit", () => { exited = true; });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const page = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await page.waitForLoadState("domcontentloaded");
    await sleep(3000);

    console.log("\n① 钩子与基线");
    const has = await page.evaluate(() => !!(window.wbTestBridge && typeof window.wbTestBridge.close === "function"));
    ok(has, "回归钩子只在 CDP 会话注入（wbTestBridge.close 存在）", `has=${has}`);
    const before = await page.evaluate(() => ({ vis: document.visibilityState, w: innerWidth }));
    ok(before.w > 100, "窗口有正常尺寸（不是 0×0 的假启动）", `innerWidth=${before.w}`);

    console.log("\n② 应用内那个红色 × 只是装饰（1.4.90）");
    /* 红色 × 只在画布视图的顶栏里（画廊页是 display:none），先进画布再量 */
    await page.evaluate(() => { if (typeof newBoard === "function") newBoard("装饰叉回归"); });
    await sleep(600);
    const deco = await page.evaluate(() => {
      const b = document.getElementById("btn-close");
      if (!b) return { err: "missing" };
      const r = b.getBoundingClientRect();
      const cs = getComputedStyle(b);
      return {
        isBtn: b.tagName === "BUTTON", w: r.width, h: r.height,
        cx: r.left + r.width / 2, cy: r.top + r.height / 2,
        hasOnclick: !!b.onclick, title: b.getAttribute("title") || "",
        pe: cs.pointerEvents, cursor: cs.cursor, objs: (typeof S !== "undefined" && S.objs) ? S.objs.length : -1
      };
    });
    ok(deco && deco.isBtn && deco.w > 10, "红色 × 仍在界面上（1:1 复刻官方 UI，只是没功能）", `w=${deco && deco.w} h=${deco && deco.h}`);
    ok(deco && deco.hasOnclick === false, "按钮上没有绑 click 处理（onclick 为空）", `onclick=${deco && deco.hasOnclick}`);
    ok(deco && deco.title === "", "不再挂着 title=\"关闭\" 的错误暗示", `title="${deco && deco.title}"`);
    ok(deco && deco.pe !== "none", "没有设 pointer-events:none（否则点击会穿到画布上落笔）", `pointer-events=${deco && deco.pe}`);
    /* 真实鼠标点一下：必须什么都不发生（窗口不收起、不多出一笔） */
    await page.mouse.move(deco.cx, deco.cy);
    await page.mouse.down();
    await page.mouse.up();
    await sleep(400);
    const afterDeco = await page.evaluate(() => ({
      objs: (typeof S !== "undefined" && S.objs) ? S.objs.length : -1
    }));
    const stAfterDeco = await page.evaluate(() => window.wbTestBridge.state());
    ok(stAfterDeco && stAfterDeco.visible === true, "点红色 × 后窗口仍可见（没被收起）", `visible=${stAfterDeco && stAfterDeco.visible}`);
    ok(stAfterDeco && stAfterDeco.quitForReal === false, "点红色 × 没有被当成退出", `quitForReal=${stAfterDeco && stAfterDeco.quitForReal}`);
    ok(deco && afterDeco.objs === deco.objs, "点击没有穿透到画布（对象数不变，没开始落笔）",
      `${deco && deco.objs} → ${afterDeco.objs}`);

    console.log("\n③ 点系统标题栏 X → 收进托盘，进程不退");
    const r1 = await page.evaluate(() => window.wbTestBridge.close());
    ok(r1 && r1.visible === false, "点 X 后窗口不可见（收起来了，不是退出）", `visible=${r1 && r1.visible}`);
    ok(r1 && r1.tray === true, "托盘图标已创建", `tray=${r1 && r1.tray}`);
    ok(r1 && r1.quitForReal === false, "没有被标成真退出", `quitForReal=${r1 && r1.quitForReal}`);
    ok(!r1 || !r1.threw, "close 过程没有抛异常", `threw="${(r1 && r1.threw) || ""}"`);
    ok(await cdpAlive(), "收进托盘后进程仍然活着（CDP 仍可连）", "");
    const alive = await page.evaluate(() => 1 + 1);
    ok(alive === 2, "页面 JS 仍在运行（不是卡死的隐藏窗口）", `1+1=${alive}`);

    console.log("\n④ 幂等 + 叫得回来");
    const r2 = await page.evaluate(() => window.wbTestBridge.close());
    ok(r2 && r2.visible === false && r2.quitForReal === false, "再点一次 X 仍是收起（不会累计成退出）",
      `visible=${r2 && r2.visible} quit=${r2 && r2.quitForReal}`);
    const r3 = await page.evaluate(() => window.wbTestBridge.show());
    ok(r3 && r3.visible === true, "托盘「打开白板」能把窗口叫回来", `visible=${r3 && r3.visible}`);

    console.log("\n⑤ 托盘「退出」必须真退出");
    await page.evaluate(() => window.wbTestBridge.close());   /* 先收起，模拟"人已经关掉窗口"再退出 */
    await sleep(200);
    let qerr = "";
    try { const qr = await page.evaluate(() => window.wbTestBridge.quit()); if (!qr || !qr.ok) qerr = "bad:" + JSON.stringify(qr); } catch (e) { qerr = String((e && e.message) || e); }
    ok(!qerr, "托盘退出指令已送达主进程", qerr);
    let gone = false;
    for (let i = 0; i < 80; i++) {
      if (exited || !(await cdpAlive())) { gone = true; break; }
      await sleep(250);
    }
    ok(gone, "托盘退出后进程真的结束（不会变僵尸进程）", `exited=${exited}`);

    console.log(`\n${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})();
