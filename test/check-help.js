/* 帮助文档回归（1.4.12）：用户要求"更新帮助里的使用指南"。
   验的是【内容真的在页面上】，不是源码里 grep 到就算数：
     ① 从菜单入口真实点开帮助弹窗；
     ② 新增的几块说明（批量导入 SVG / 白板备份 / 卡片三个点 / 擦到边缘精确 / 笔面板缩小）都在正文里；
     ③ 章节编号从 1 连续递增（不钉死总节数，改内容时最容易被破坏的就是编号）；
     ④ 正文可见高度正常（没有被标签写坏撑爆/截断）。
   用法：node verify/check-help.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9533;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-help-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3000);

    /* 走真实入口：设置栏 → 帮助 */
    const opened = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      document.querySelector("#modal-help").classList.remove("show");
      const sr = document.querySelector('#settings-rail .sr-item[data-sr="help"]');
      if (!sr) return { ok: false, why: "设置栏里没有「帮助」入口" };
      sr.click(); await wait(300);
      const m = document.getElementById("modal-help");
      const st = m.classList.contains("show");
      const body = [...m.querySelectorAll("div")].map(d => d.innerText).join("\n");
      const txt = body;
      const heads = [...txt.matchAll(/(?:^|\n)(\d{1,2})\.\s?([^\n]{2,24})/g)].map(x => ({ n: +x[1], t: x[2].trim() }));
      const secs = [...new Set(heads.map(h => h.n))].sort((a, b) => a - b);
      const box = [...m.querySelectorAll("div")].find(d => d.style && /max-height:\s*62vh/.test(d.getAttribute("style") || ""));
      return {
        ok: true, shown: st,
        hasBatch: /批量导入/.test(txt), hasBackup: /白板备份/.test(txt),
        hasCardMenu: /三个点/.test(txt), hasEdge: /擦到边缘也精确/.test(txt),
        hasPanel: /面板整体尺寸/.test(txt), hasFaq: /常见问题/.test(txt),
        hasAlign: /对齐/.test(txt) && /分布/.test(txt),
        hasCopyImg: /复制为图片/.test(txt), hasTextEdit: /改字/.test(txt),
        secs, len: txt.length, scrollH: box ? box.scrollHeight : 0, clientH: box ? box.clientHeight : 0,
      };
    });
    if (!opened.ok) { console.log("  FAIL " + opened.why); fail++; }
    else {
      ok(opened.shown, "帮助弹窗从菜单入口能正常打开");
      ok(opened.hasBatch && opened.hasBackup, "帮助里有「批量导入 SVG」和「白板备份」章节",
        "批量=" + opened.hasBatch + " 备份=" + opened.hasBackup);
      ok(opened.hasCardMenu, "帮助里写了卡片三个点菜单（打开/重命名/导出/删除）");
      ok(opened.hasEdge && opened.hasPanel, "帮助里写了「擦到边缘精确」和「笔面板尺寸」的新行为");
      ok(opened.hasAlign && opened.hasCopyImg && opened.hasTextEdit,
        "帮助里写了「对齐 / 分布」「复制为图片」「改字」",
        "对齐=" + opened.hasAlign + " 复制图=" + opened.hasCopyImg + " 改字=" + opened.hasTextEdit);
      // 章节编号必须是 1 起步、逐个 +1、没有空号（新增章节时最容易断号 → 这里只认"连续"，
      // 不钉死总节数，否则每加一节就要改测试）。仍要求至少 15 节，防止帮文档被误删。
      const secs = opened.secs, secOk = secs.length >= 15 && secs.every((n, i) => n === i + 1);
      ok(secOk, "章节编号从 1 连续递增（当前共 " + secs.length + " 节）", secs.join(","));
      ok(opened.len > 5000 && opened.scrollH > opened.clientH, "正文完整且可滚动（没被标签写坏）",
        "字数 " + opened.len + " 滚动高 " + opened.scrollH + " > 视口 " + opened.clientH);
    }
    console.log("\n  合计 " + pass + " PASS / " + fail + " FAIL");
    await browser.close();
  } finally { try { proc.kill(); } catch (e) { } }
})();
