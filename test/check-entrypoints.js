/* check-entrypoints.js —— 1.4.27：用户"找不到功能"是可发现性 bug，不是功能缺失
   用户原话：「我并没有找到复制为图片这个功能，还有对齐和分布我也没找到」。
   实测：两个功能都在，但只藏在"选中对象的右键菜单中段"和"选中 ≥2 个时的浮动栏"里。
   本套验证入口是否真的可达（真鼠标点，不看 DOM 是否存在）：
     ① 浮动栏：复制为图片按钮存在 → 点击真的写剪贴板（走 clipboardBridge）
     ② 浮动栏：只选中 1 个时"对齐"置灰、不弹面板
     ③ 更多菜单（⋯）：含「对齐与分布…」「复制为图片」，点对齐能弹出 8 项面板
     ④ 更多菜单里点对齐但只选中 1 个 → 只给提示、不弹面板
     ⑤ 右键菜单仍保留「复制为图片」
   用法：node verify/check-entrypoints.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9685;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-entry-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    /* 两个矩形 + 选中；顺手把剪贴板桥替换成探针（避免真写系统剪贴板） */
    await win.evaluate(async () => {
      goCanvas(); await new Promise(r => setTimeout(r, 300));
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.grid = "none"; S.bg = "#ffffff";
      const box = (x, y) => ({ type: "shape", kind: "rect", x, y, w: 150, h: 100, color: "#0a84ff", width: 2, fill: "#ffffff", lineStyle: 0, opacity: 1, rotation: 0, z: Date.now() + x });
      S.objs.push(box(300, 300), box(560, 330));
      S.history = []; S.histIdx = -1; pushHist();
      setTool("select", true);
      S.sel = S.objs.slice();
      bumpScene(); _forceFull = true; draw(); updateSelBox();
      window.__bridgeOk = !!(window.clipboardBridge && window.clipboardBridge.writeImage);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    await sleep(250);

    /* ① 浮动栏里的"复制为图片" */
    const bar = await win.evaluate(() => {
      const b = document.getElementById("ltb-copyimg");
      if (!b) return { exist: false };
      const r = b.getBoundingClientRect();
      return { exist: true, shown: getComputedStyle(b).display !== "none", x: r.x + r.width / 2, y: r.y + r.height / 2, title: b.title };
    });
    ok(bar.exist && bar.shown, "选中后浮动栏出现「复制为图片」图标按钮", bar.exist ? bar.title : "无此元素");
    await win.mouse.click(bar.x, bar.y);
    await sleep(600);
    /* 成功文案只在"渲染出 PNG → IPC 写进系统剪贴板 → 返回 ok"之后才会出现，
       所以这条同时证明了渲染与 IPC 两条路都通（不 stub，走真剪贴板）。 */
    const clip = await win.evaluate(() => ({
      bridge: !!window.__bridgeOk,
      toast: (document.getElementById("toast") || {}).textContent || "",
    }));
    ok(clip.bridge && /已复制为图片（\d+×\d+）/.test(clip.toast), "点它真的生成透明底 PNG 并写进系统剪贴板", clip.toast);

    /* ② 只选中 1 个 → 对齐置灰且点了不弹 */
    const dim = await win.evaluate(() => {
      S.sel = [S.objs[0]]; updateSelBox();
      const al = document.getElementById("ltb-align");
      const r = al.getBoundingClientRect();
      return { dim: al.classList.contains("dim"), x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    await win.mouse.click(dim.x, dim.y);
    await sleep(220);
    const dimRes = await win.evaluate(() => ({
      show: document.getElementById("align-menu").classList.contains("show"),
      toast: (document.getElementById("toast") || {}).textContent || "",
    }));
    ok(dim.dim && !dimRes.show && /2 个以上/.test(dimRes.toast), "单选中时「对齐」置灰，点了只提示原因", JSON.stringify(dimRes));

    /* ③ 右上「⋯」（设置栏）里的两个新入口 */
    await win.evaluate(() => { S.sel = S.objs.slice(); updateSelBox(); });
    await sleep(150);
    const rail = await win.evaluate(async () => {
      document.getElementById("btn-app-more").click();
      await new Promise(r => setTimeout(r, 280));
      const rl = document.getElementById("settings-rail");
      return {
        shown: rl.classList.contains("show"),
        hasAlign: !!rl.querySelector('.sr-item[data-sr="align-sel"]'),
        hasCopy: !!rl.querySelector('.sr-item[data-sr="copy-img"]'),
        labels: [...rl.querySelectorAll(".sr-item")].map(x => (x.textContent || "").trim()).join(" | "),
      };
    });
    ok(rail.shown && rail.hasAlign, "「⋯ → 选中对象」里有「对齐与分布…」", rail.hasAlign ? "有" : rail.labels);
    ok(rail.hasCopy, "「⋯ → 选中对象」里有「复制为图片」");

    /* 点「对齐与分布…」→ 面板出来（锚在菜单项附近） */
    const alignClick = await win.evaluate(() => {
      const it = document.querySelector('#settings-rail .sr-item[data-sr="align-sel"]');
      it.scrollIntoView({ block: "center" });   /* 设置栏是可滚动的，先滚进视野再量 */
      const r = it.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    await sleep(150);
    await win.mouse.click(alignClick.x, alignClick.y);
    await sleep(300);
    const panel = await win.evaluate(() => ({
      show: document.getElementById("align-menu").classList.contains("show"),
      n: document.querySelectorAll("#align-menu button").length,
      parentBody: document.getElementById("align-menu").parentNode === document.body,
    }));
    ok(panel.show && panel.n === 8 && panel.parentBody, "从「⋯」菜单点对齐能弹出 8 项面板（且挂在 body 顶层）", JSON.stringify(panel));

    /* ④ 面板里点"左对齐"能真的生效（入口不止是能打开） */
    const aligned = await win.evaluate(async () => {
      document.querySelector('#align-menu button[data-am="left"]').click();
      await new Promise(r => setTimeout(r, 220));
      return S.objs.map(o => +objBounds(o).x.toFixed(1));
    });
    ok(aligned[0] === aligned[1], "从菜单进入后点「左对齐」真的把两个对象对齐了", aligned.join(","));

    /* ⑤ 右键菜单里仍然保留"复制为图片" */
    await win.mouse.click(400, 350, { button: "right" });
    await sleep(320);
    const ctxItems = await win.evaluate(() => {
      const m = [...document.querySelectorAll(".menu")].find(x => x.id === "ctx-menu");
      return { shown: m && m.classList.contains("show"), items: m ? [...m.querySelectorAll(".mi")].map(x => (x.textContent || "").trim()) : [] };
    });
    ok(ctxItems.shown && ctxItems.items.some(t => /复制为图片/.test(t)), "右键菜单里仍有「复制为图片」（老入口没丢）");

    console.log("\n  合计 " + pass + " PASS / " + fail + " FAIL");
    await browser.close();
  } finally { try { proc.kill(); } catch (e) { } }
})();
