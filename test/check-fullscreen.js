/* check-fullscreen —— 全屏（1.4.70）
   用户要求：「做个全屏功能（让我选择是否全屏，不是默认全屏），像游戏软件一样，把下面的任务栏挡住」。
   钉住的性质：
     ① 默认**不**全屏（用户明确要求），且状态由主进程说了算；
     ② 按钮 / F11 / Esc 三个入口都能进出；
     ③ 选择被记住（localStorage `wb.fullscreen`），下次启动恢复；
     ④ 全屏后画布跟着变大（`cv.width == cvW*dpr`，不是把旧的位图拉伸）；
     ⑤ Esc 不抢弹层的"取消"语义（有 .pop.show 时 Esc 不许退全屏）；
     ⑥ 不用页面 requestFullscreen（它会吞 Esc），走主进程 setFullScreen。
   用法：node verify/check-fullscreen.js
   注意：本套件不开 `--wb-show`（用户要求回归静默、不抢焦点）；窗口在"透明 + 不激活"状态下
         仍然可以被 setFullScreen，只是屏幕上看不到 —— 状态的读取走 getFullscreen()。 */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9523);

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
  if (cond) { pass++; console.log("  PASS " + msg + (extra === undefined ? "" : "   [" + extra + "]")); }
  else { fail++; console.log("  FAIL " + msg + (extra === undefined ? "" : "   [" + extra + "]")); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1.5",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-fs-" + process.pid)], { stdio: "ignore", env });
  try {
    let ready = false;
    for (let i = 0; i < 160 && !ready; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); ready = r.ok; } catch (e) { } if (!ready) await sleep(400); }
    if (!ready) throw new Error("CDP 未就绪");
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3000);
    await win.evaluate(() => { try { goCanvas(); } catch (e) { } });
    await sleep(500);

    const q = () => win.evaluate(async () => {
      const r = await (window.winBridge ? window.winBridge.getFullscreen() : Promise.resolve({ ok: false, full: null }));
      return {
        api: !!(window.winBridge && window.winBridge.setFullscreen && window.winBridge.toggleFullscreen && window.winBridge.getFullscreen),
        full: r && r.full,
        btn: !!document.querySelector("#fs-btn"),
        on: !!document.querySelector("#fs-btn.on"),
        ls: (() => { try { return localStorage.getItem("wb.fullscreen"); } catch (e) { return "?"; } })(),
        fsOn: !!S.fsOn,
        cvOK: Math.abs(cv.width - Math.round(cvW * (window.devicePixelRatio || 1))) <= 1,
        inner: [innerWidth, innerHeight]
      };
    });

    const a = await q();
    ok(a.api, "① preload 暴露了 winBridge（set/toggle/get/onFullscreen）");
    ok(a.btn, "② 右下角有全屏按钮 #fs-btn");
    ok(a.full === false && a.on === false, "③ 默认不全屏（按钮不带 .on）", `full=${a.full} on=${a.on} ls=${a.ls}`);

    /* 按钮进入全屏 */
    await win.click("#fs-btn"); await sleep(700);
    const b = await q();
    ok(b.full === true, "④ 点按钮进入全屏（主进程 isFullScreen=true）", `full=${b.full}`);
    ok(b.on === true && b.fsOn === true, "⑤ 按钮状态跟着改（.on + S.fsOn）", `on=${b.on} fsOn=${b.fsOn}`);
    ok(b.ls === "1", "⑥ 选择被记住（localStorage wb.fullscreen=1）", `ls=${b.ls}`);
    ok(b.cvOK, "⑦ 全屏后画布跟着窗口重算（cv.width == cvW*dpr）", `inner=${b.inner.join("x")}`);

    /* Esc 退出（没有弹层时） */
    await win.keyboard.press("Escape"); await sleep(700);
    const c = await q();
    ok(c.full === false && c.on === false, "⑧ 全屏时按 Esc 退出全屏", `full=${c.full}`);
    ok(c.ls === "0", "⑨ 退出后记住的选择同步为 0", `ls=${c.ls}`);

    /* F11 进入再退出（主进程 before-input-event 拦的） */
    await win.keyboard.press("F11"); await sleep(700);
    const d = await q();
    ok(d.full === true, "⑩ F11 进入全屏", `full=${d.full}`);
    await win.keyboard.press("F11"); await sleep(700);
    const e = await q();
    ok(e.full === false, "⑪ F11 再按退出全屏", `full=${e.full}`);

    /* Esc 守卫：有弹层时不许退全屏 */
    await win.evaluate(async () => {
      await window.winBridge.setFullscreen(true);
      const p = document.querySelector(".pop");
      if (p) p.classList.add("show");
      else { const d = document.createElement("div"); d.className = "pop show"; d.id = "_fs_test_pop"; document.body.appendChild(d); }
    });
    await sleep(600);
    await win.keyboard.press("Escape"); await sleep(600);
    const f = await q();
    ok(f.full === true, "⑫ 有弹层时 Esc 不退全屏（弹窗的取消语义优先）", `full=${f.full}`);
    await win.evaluate(async () => {
      document.querySelectorAll(".pop.show").forEach(x => x.classList.remove("show"));
      const t = document.getElementById("_fs_test_pop"); if (t) t.remove();
      await window.winBridge.setFullscreen(false);
    });
    await sleep(500);
    const g = await q();
    ok(g.full === false, "⑬ 收尾：回到非全屏", `full=${g.full}`);
    ok(g.on === false, "⑭ 收尾：按钮状态一致", `on=${g.on}`);
  } catch (err) {
    fail++; console.log("  FAIL 运行异常：" + (err && err.message || err));
  } finally {
    try { proc.kill(); } catch (e) { }
  }
  console.log("__WB_RESULT__ pass=" + pass + " fail=" + fail);
  console.log(`check-fullscreen: ${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
