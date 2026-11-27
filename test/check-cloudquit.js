/* check-cloudquit.js —— 备份频率「关闭软件时」（1.4.136 新增）
   钉住四件事：
     ① 下拉里有 quit 选项（文案「关闭软件时」），且排在 off 之后；
     ② 选中后主进程**真的接受**这个值（白名单漏了就会被归一成 off —— 静默失效）；
     ③ 选 quit 时"小时/星期"下拉必须隐藏（它不属于 quit）；
     ④ preload 暴露了 onQuitBackup / quitBackupDone 两个口子（缺一个退出时就不会备份）。
   用法：node verify/check-cloudquit.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9695);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 120; i++) {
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

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-quitbk-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);

    const errs = [];
    win.on("pageerror", e => errs.push(String((e && e.message) || e)));

    const ui = await win.evaluate(() => {
      const m = document.querySelector("#modal-cloud");
      if (m) m.classList.add("show");
      const s = document.querySelector("#cl-freq");
      const opts = s ? Array.from(s.options).map(o => ({ v: o.value, t: o.textContent.trim() })) : [];
      return { opts, hasSel: !!s };
    });
    ok(ui.hasSel, "① 备份频率下拉存在");
    const q = ui.opts.find(o => o.v === "quit");
    ok(!!q, "② 有 quit 选项", JSON.stringify(ui.opts.map(o => o.v)));
    ok(!!q && /关闭软件时/.test(q.t), "② 文案是「关闭软件时」", q && q.t);
    ok(ui.opts.length > 0 && ui.opts[0].v === "off" && ui.opts[1].v === "quit",
      "② 位置紧跟「关闭」（用户一眼能看到，不用滚到底）", ui.opts.map(o => o.v).join(","));

    /* 选中 + 触发 change：走的是真实 UI 链路（clPaintWhen → clSaveFreq → IPC） */
    const after = await win.evaluate(async () => {
      const s = document.querySelector("#cl-freq");
      s.value = "quit";
      s.dispatchEvent(new Event("change"));
      await new Promise(r => setTimeout(r, 700));
      const st = await window.cloudBridge.state();
      const h = document.querySelector("#cl-hour"), w = document.querySelector("#cl-weekday");
      return {
        mode: st && st.freq && st.freq.mode,
        hourShown: h ? getComputedStyle(h).display !== "none" : null,
        weekShown: w ? getComputedStyle(w).display !== "none" : null,
        toast: (document.querySelector("#toast") || {}).textContent || ""
      };
    });
    ok(after.mode === "quit", "③ 主进程接受了 quit（白名单没漏）", "mode=" + after.mode);
    ok(after.hourShown === false && after.weekShown === false, "④ 选 quit 时小时/星期下拉隐藏",
      "hour=" + after.hourShown + " week=" + after.weekShown);
    ok(/已保存/.test(after.toast), "④ 保存有反馈", after.toast);

    const bridge = await win.evaluate(() => ({
      on: typeof (window.cloudBridge || {}).onQuitBackup,
      done: typeof (window.cloudBridge || {}).quitBackupDone
    }));
    ok(bridge.on === "function" && bridge.done === "function",
      "⑤ preload 暴露了退出备份的双向口子", JSON.stringify(bridge));

    /* 反向对照：切回 off 不会留下 quit 的残留 */
    const back = await win.evaluate(async () => {
      const s = document.querySelector("#cl-freq");
      s.value = "off"; s.dispatchEvent(new Event("change"));
      await new Promise(r => setTimeout(r, 600));
      const st = await window.cloudBridge.state();
      return st && st.freq && st.freq.mode;
    });
    ok(back === "off", "⑥ 切回「关闭」能存回去（不是只写不改）", "mode=" + back);

    ok(errs.length === 0, "⑦ 全程无页面异常", errs.join(" | "));
    console.log("\n  " + pass + " PASS / " + fail + " FAIL");
    process.exitCode = fail ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})().catch(e => { console.error("ERR", (e && e.stack) || e); process.exit(1); });
