/* check-exportshare.js —— 导出文件名清洗 + 「分享到微信」入口（1.4.58 新增）
   用户报两件事：
     ①「导出的界面加一个按钮：直接分享到微信，按后自动跳转到微信分享界面，而不保存在本地。」
     ②「默认导出的文件名称有问题，直接保存名字不合法，需要手动改名才可保存。」
   ② 的根因是默认板名 `白板 11/12 14:30`（toLocaleString 2-digit 带 `/` 和 `:`），
   这两个都是 Windows 文件名非法字符。修法有两层：板名源头改成 `11-12 14-30`，
   外加导出前统一过 `wbSafeName()`、主进程 `save-file` 再兜一道 `safeFileName()`。
   本套只做「零副作用」的断言 —— 真正的 `wechat-share-image` 会把微信窗口切到前台，
   不适合放进回归（会抢用户焦点），那条由 `_dbg-wechat.js` 一次性实测。
   用法：node verify/check-exportshare.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os"), FS = require("fs");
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

/* 源码级闸门（Node 侧直接读文件，不依赖运行期）：防止以后有人新开一条导出链路绕过清洗 */
const htmlSrc = FS.readFileSync(path.join(APP, "Whiteboard.html"), "utf8");
const mainSrc = FS.readFileSync(path.join(APP, "main.js"), "utf8");

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-expshare-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  const errs = [];
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    win.on("pageerror", e => errs.push(String(e && e.message || e)));
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);
    await win.evaluate(() => { try { newBoard(); } catch (e) { } }); await sleep(700);

    const r = await win.evaluate(() => {
      const bad = /[\\\/:*?"<>|\x00-\x1f]/;
      const out = {};
      out.hasBtn = !!document.querySelector("#modal-export #exp-wechat");
      out.btnText = (document.querySelector("#exp-wechat") || {}).textContent || "";
      out.fn = typeof wbSafeName === "function";
      if (out.fn) {
        out.s1 = wbSafeName("白板 11/12 14:30");        /* 用户报的那个默认名 */
        out.s2 = wbSafeName('会议: a/b*c?d"e<f>g|h');
        out.s3 = wbSafeName("abc. .");                  /* 结尾点 + 空格 */
        out.s4 = wbSafeName("");
        out.s5 = wbSafeName("///");
        out.s6 = wbSafeName("CON");
        out.s7 = wbSafeName("会议: 11/12.docx");        /* 扩展名要留住 */
        out.s8 = wbSafeName("x".repeat(200));
        out.illegalHit = ["s1", "s2", "s3", "s7"].filter(k => bad.test(out[k]));
      }
      out.boardName = S.boardName;
      out.boardNameIllegal = bad.test(S.boardName);
      /* 导出按钮当前状态（默认格式 PNG） */
      const wb = document.querySelector("#exp-wechat");
      out.enabledOnPng = wb ? !wb.disabled : false;
      return out;
    });

    /* 切格式 → 分享按钮必须跟着置灰/恢复（SVG / 白板文件都进不了剪贴板位图） */
    const r2 = await win.evaluate(() => {
      const fmt = document.querySelector("#exp-fmt");
      const wb = document.querySelector("#exp-wechat");
      if (!fmt || !wb) return null;
      fmt.value = "svg"; fmt.dispatchEvent(new Event("change"));
      const offSvg = wb.disabled;
      fmt.value = "wb"; fmt.dispatchEvent(new Event("change"));
      const offWb = wb.disabled;
      fmt.value = "png"; fmt.dispatchEvent(new Event("change"));
      const onPng = !wb.disabled;
      /* 置灰状态下点一下不能有副作用（IPC 一次都不该发） */
      return { offSvg, offWb, onPng };
    });

    /* 主进程 IPC 契约：非 PNG 直接拒绝，且在任何剪贴板/窗口操作之前返回
       （只验返回体形状，不产生焦点切换，也不改用户剪贴板） */
    const r3 = await win.evaluate(async () => {
      if (!(window.wechatBridge && typeof window.wechatBridge.shareImage === "function")) return { bridge: false };
      const a = await window.wechatBridge.shareImage("data:text/plain;base64,QUJD");
      const b = await window.wechatBridge.shareImage("");
      return { bridge: true, a, b };
    });

    console.log("  结果: " + JSON.stringify({
      s1: r.s1, s2: r.s2, s3: r.s3, s4: r.s4, s5: r.s5, s6: r.s6, s7: r.s7,
      boardName: r.boardName, btnText: (r.btnText || "").trim()
    }));

    ok(r.hasBtn, "① 导出弹窗里有「分享到微信」按钮", (r.btnText || "").trim());
    ok(r.enabledOnPng, "② 默认格式 PNG 时按钮可用");
    ok(r2 && r2.offSvg && r2.offWb && r2.onPng, "③ 切成 SVG / 白板文件时按钮置灰，切回 PNG 恢复",
      r2 ? ("svg=" + r2.offSvg + " wb=" + r2.offWb + " png=" + r2.onPng) : "n/a");
    ok(r.fn, "④ 渲染进程有统一的文件名清洗函数 wbSafeName");
    ok(r.s1 === "白板 11_12 14_30", "⑤ 用户报的默认名 `白板 11/12 14:30` 被清洗成合法名", r.s1);
    ok(r.illegalHit.length === 0, "⑥ 全字符集清洗：\\ / : * ? \" < > | 一个都不留",
      "命中非法字符的项 " + JSON.stringify(r.illegalHit));
    ok(r.s2 === "会议_ a_b_c_d_e_f_g_h", "⑦ 一整串非法字符逐个替换成下划线", r.s2);
    ok(r.s3 === "abc", "⑧ 结尾的点与空格被去掉（资源管理器会吃掉它们）", r.s3);
    ok(r.s4 === "白板" && r.s5 === "白板", "⑨ 空名 / 全是非法字符时兜底为「白板」", r.s4 + " / " + r.s5);
    ok(r.s6 === "_CON", "⑩ 撞 Windows 保留设备名（CON）时自动加前缀", r.s6);
    ok(r.s7 === "会议_ 11_12.docx", "⑪ 扩展名不被破坏", r.s7);
    ok(r.s8.length <= 80, "⑫ 超长名截断到 80 字符以内", r.s8.length + " 字");
    ok(!r.boardNameIllegal, "⑬ 新建白板的默认板名本身就合法（源头已修）", r.boardName);
    ok(r3.bridge && r3.a && r3.a.ok === false && /只接受 PNG/.test(r3.a.error),
      "⑭ 主进程 wechat-share-image 已挂上且只收 PNG（零副作用拒绝）",
      r3.bridge ? JSON.stringify(r3.a) : "桥不存在");

    /* 源码闸门：4 条导出链路（PNG / SVG / 白板文件 / 通用 download）都必须过清洗 */
    const uses = (htmlSrc.match(/wbSafeName\(/g) || []).length;
    ok(uses >= 4, "⑮ 源码：所有导出入口都过 wbSafeName（≥4 处调用）", uses + " 处");
    ok(!/boardName\s*\+\s*"\.png"/.test(htmlSrc) && !/boardName\s*\+\s*"\.svg"/.test(htmlSrc),
      "⑯ 源码：不再有 `S.boardName+\".png/.svg\"` 裸拼");
    ok(/safeFileName\(payload\s*&&\s*payload\.defaultName/.test(mainSrc),
      "⑰ 源码：主进程 save-file 的 defaultPath 走 safeFileName 兜底");
    ok(/clipboard\.writeImage|ClipboardItem/.test(mainSrc) && /wechat-share-image/.test(mainSrc),
      "⑱ 源码：分享链路先写系统剪贴板再尝试切微信窗口");

    ok(errs.length === 0, "⑲ 全流程无页面异常", errs.length ? errs.slice(0, 2).join(" | ") : "无");
  } catch (e) {
    fail++;
    console.log("  FAIL 脚本异常  [" + (e && e.message || e) + "]");
  } finally {
    console.log("");
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + fail);
    console.log(pass + " PASS / " + fail + " FAIL  (exportshare)");
    try { proc.kill(); } catch (e) { }
    await sleep(400);
  }
})();
