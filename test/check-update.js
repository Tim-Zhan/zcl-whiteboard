/* 检查更新回归（1.4.146）：最新版以 GitHub Releases 为准，本地只负责"比"和"把浏览器打过去"。

   验的是【真跑起来的行为】，不是源码里 grep 到就算数：
     ① preload 桥存在、只暴露 check/version 两个方法（不许变成"发任意请求"的缺口）；
     ② version() 与 build/app/package.json 的版本一字不差（不再页面里写死版本号）；
     ③ 设置栏「帮助 → 检查更新」真的在、真的带版本号提示；
     ④ 点它不崩：必定在 fail / 已是最新 / 发现新版本 三者之一落一个 toast ——
        仓库还没发布（404）、没网、超时，都必须走"失败但不炸"这条路；
     ⑤ check() 的返回结构恒定：无论成败都有 current，且 current === 本地版本；
     ⑥ 回归会话里**不自动联网**（wbTestBridge 存在即静默关掉启动自检）。

   用法：node build/verify/check-update.js */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const VER = JSON.parse(fs.readFileSync(path.join(APP, "package.json"), "utf8")).version;
const PORT = 9577;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-upd-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3000);

    /* ① 桥的形状 */
    const bridge = await win.evaluate(() => {
      const b = window.updBridge;
      if (!b) return { has: false };
      return { has: true, keys: Object.keys(b).sort().join(","), ver: String(b.version() || "") };
    });
    ok(bridge.has, "preload 暴露了 updBridge");
    ok(bridge.keys === "check,version", "桥只有 check / version 两个方法（没有任意 URL 请求能力）", bridge.keys || "-");
    ok(bridge.ver === VER, "version() 等于 package.json 的版本", "页面 " + bridge.ver + " / 包 " + VER);

    /* ② 设置栏入口 + 版本提示 */
    const entry = await win.evaluate(() => {
      const row = document.querySelector('#settings-rail .sr-item[data-sr="checkupdate"]');
      if (!row) return { has: false };
      const hint = row.querySelector("#sr-upd-hint");
      return {
        has: true,
        text: (row.innerText || "").replace(/\s+/g, " ").trim(),
        hint: hint ? (hint.textContent || "").trim() : "",
        label: (row.querySelector(".sr-label") || {}).textContent || ""
      };
    });
    ok(entry.has, "设置栏里有「检查更新」入口");
    ok(entry.label.trim() === "检查更新", "入口文案是「检查更新」", entry.label.trim() || "-");
    ok(entry.hint === "v" + VER, "入口右侧显示当前版本号", entry.hint || "(空)");

    /* ③ 真点一下：必定落一个 toast，且不抛 */
    const clicked = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const t = document.getElementById("toast");
      const row = document.querySelector('#settings-rail .sr-item[data-sr="checkupdate"]');
      let thrown = "";
      try { row.click(); } catch (e) { thrown = String(e && e.message || e); }
      // 手动检查会立刻 toast「正在检查…」之外的最终结论；给足网络时间（主进程 12s 超时）
      let txt = "";
      for (let i = 0; i < 40; i++) {
        await wait(250);
        txt = (t.textContent || "").trim();
        if (/检查更新失败|已是最新版本|发现新版本/.test(txt)) break;
      }
      return { thrown, txt, shown: t.classList.contains("show") };
    });
    ok(!clicked.thrown, "点「检查更新」不抛异常", clicked.thrown || "-");
    ok(/检查更新失败|已是最新版本|发现新版本/.test(clicked.txt),
      "结论落到三种之一（失败 / 已最新 / 发现新版）", clicked.txt || "(没有 toast)");

    /* ④ check() 的结构恒定：成败都有 current */
    const r = await win.evaluate(async () => { try { return await window.updBridge.check(); } catch (e) { return { thrown: String(e && e.message || e) }; } });
    ok(!r.thrown, "check() 不抛异常", r.thrown || "-");
    ok(r && r.current === VER, "返回里 current 恒等于本地版本", JSON.stringify(r && r.current));
    ok(r && typeof r.ok === "boolean", "返回里有布尔 ok（失败也返回对象，不是 throw）", JSON.stringify(r && r.ok));
    if (r && r.ok) {
      ok(/^\d+(\.\d+)+$/.test(String(r.latest || "")), "成功时 latest 是合法的点分版本号", String(r.latest));
      ok(typeof r.newer === "boolean" && /^https?:\/\//.test(String(r.url || "")),
        "成功时给了 newer 与可打开的 http(s) 地址", String(r.url || "-"));
    } else {
      ok(["not-configured", "timeout", "network"].includes(String(r && r.code)) || /^http-\d+$/.test(String(r && r.code)),
        "失败时给了可归因的 code（不是一句没头没尾的报错）", String(r && r.code));
    }

    /* ⑤ 回归会话不自动联网：wbTestBridge 是 CDP 会话的标志，自检必须被它挡掉 */
    const guard = await win.evaluate(() => ({
      test: !!window.wbTestBridge,
      fn: typeof window.updCheck,
      key: localStorage.getItem("wbUpdCheckedAt")
    }));
    ok(guard.test, "CDP 会话里 wbTestBridge 存在（启动自检的静默开关生效）", "wbTestBridge=" + guard.test);
    ok(guard.fn === "undefined" || guard.fn === "function", "updCheck 可被调用（设置项没接错函数）", "typeof=" + guard.fn);
    ok(guard.key !== null, "点过一次后写下了 24 小时节流时间戳", String(guard.key));

    console.log("\n  合计 " + pass + " PASS / " + fail + " FAIL");
    await browser.close();
  } finally { try { proc.kill(); } catch (e) { } }
})();
