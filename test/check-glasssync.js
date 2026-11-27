/* 1.4.139：全站玻璃"同族"回归。
   用户两轮反馈：
     "不要只改画廊效果，把别的地方效果同步一下啊，不然有点割裂"
     "新建白板框效果没了"
   真凶不是某一处写错，而是**霜半径的档位太多**：卡片文字带 5px、新建卡 0、
   菜单 6、模态 9、顶栏 10、设置栏 14、设置栏标题条 22、若干浮层 18~28。
   同一个屏幕里出现 0/5/6/9/10/14/22/28 八种"磨砂程度"，观感必然割裂。
   本脚本用**确定性指标**（computed 半径）守住三件事：
     ① 全站没有 >10px 的霜（1.4.128 之前那批 22/24/28 就是"乳白"的来源）；
     ② 每个表面的半径落在它那一档的区间里；
     ③ 承载内容的表面（卡片/新建卡/设置栏/菜单）彼此相差 ≤2px —— 这才是"同一套"。
   node build/verify/check-glasssync.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");
const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9953;
const sleep = ms => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
function chk(name, ok, info) {
  if (ok) { pass++; console.log("  PASS " + name + (info ? "  " + info : "")); }
  else { fail++; console.log("  FAIL " + name + (info ? "  " + info : "")); }
}

async function waitCDP() {
  for (let i = 0; i < 150; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { }
    await sleep(400);
  }
  throw new Error("no cdp");
}

/* 全站扫描：凡是 computed backdrop-filter 里带 blur 的，都记下来 */
const SCAN = `(function(){
  const out=[];
  const all=document.querySelectorAll("body *");
  for(let i=0;i<all.length;i++){
    const el=all[i];
    const cs=getComputedStyle(el);
    const bf=cs.backdropFilter||cs.webkitBackdropFilter||"none";
    if(!bf||bf==="none") continue;
    const m=/blur\\(([\\d.]+)px\\)/.exec(bf);
    if(!m) continue;
    const r=el.getBoundingClientRect();
    out.push({
      tag:el.tagName.toLowerCase(),
      cls:String(el.className||"").slice(0,40),
      id:el.id||"",
      blur:parseFloat(m[1]),
      url:/url\\(/.test(bf),
      w:Math.round(r.width), h:Math.round(r.height)
    });
  }
  return out;
})()`;

/* 读单个元素的霜（pseudo 传 "::after" 读伪元素） */
const one = `(function(sel, pseudo){
  const el=document.querySelector(sel);
  if(!el) return null;
  const cs=getComputedStyle(el, pseudo||null);
  const bf=cs.backdropFilter||cs.webkitBackdropFilter||"none";
  const m=/blur\\(([\\d.]+)px\\)/.exec(bf);
  return { bf:bf, blur:m?parseFloat(m[1]):0 };
})`;

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const ud = path.join(os.tmpdir(), "wbv-gsync-chk-" + process.pid);
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1.5", "--wb-welcome=off", "--window-position=-3200,-3200",
    "--user-data-dir=" + ud], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP("http://127.0.0.1:" + PORT);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard/i.test(p.url())) || ctx.pages()[0];
    await win.waitForFunction(() => typeof window.newBoard === "function", { timeout: 40000 });
    await sleep(1500);

    await win.evaluate(() => {
      S.boards = [];
      for (let i = 0; i < 10; i++) S.boards.push({
        id: "q" + i, name: "第 " + (i + 1) + " 块白板", objs: [], bg: "#fff", grid: "none",
        thumb: "", updated: Date.now() - i * 36e5
      });
      try { goList(true); } catch (e) { }
      try { document.getElementById("splash")?.remove(); } catch (e) { }
    });
    await sleep(900);

    for (const theme of ["light", "dark"]) {
      await win.evaluate((t) => { try { themeApply(t, false); } catch (e) { document.documentElement.setAttribute("data-theme", t); } }, theme);
      await sleep(600);
      const items = await win.evaluate(SCAN);
      const max = items.reduce((a, b) => Math.max(a, b.blur), 0);
      const over = items.filter(x => x.blur > 10);
      if (theme === "light") {
        /* 全站明细只打一次，便于以后排查 */
        const by = {};
        items.forEach(x => { const k = x.blur; by[k] = (by[k] || 0) + 1; });
        console.log("  半径分布（" + items.length + " 个挂霜元素）:", JSON.stringify(by));
        const top = items.slice().sort((a, b) => b.blur - a.blur).slice(0, 4)
          .map(x => (x.id ? "#" + x.id : "." + x.cls.split(" ")[0]) + "=" + x.blur).join(", ");
        console.log("  最大的四个:", top || "—");
      }
      chk("① [" + theme + "] 全站没有 >10px 的霜（22/24/28 是「乳白」的来源）",
        over.length === 0, over.length ? JSON.stringify(over.slice(0, 4).map(x => x.cls + "=" + x.blur)) : "max=" + max);

      const after = await win.evaluate(one + "('#page-list .board-card', '::after')");
      const nc = await win.evaluate(one + "('#page-list .new-card')");
      const rail = await win.evaluate(one + "('#settings-rail')");
      const head = await win.evaluate(one + "('#settings-rail .sr-head')");
      const menu = await win.evaluate(one + "('#gal-sort-menu')");
      const modal = await win.evaluate(one + "('#modal-cloud .modal')");

      chk("② [" + theme + "] 卡片文字带 4~6px", !!after && after.blur >= 4 && after.blur <= 6, after && after.blur + "px");
      chk("③ [" + theme + "] 新建卡常驻玻璃 4~6px（「效果没了」的回归）",
        !!nc && nc.blur >= 4 && nc.blur <= 6, nc && nc.blur + "px");
      chk("④ [" + theme + "] 设置栏 4~8px（原来 14px）", !!rail && rail.blur >= 4 && rail.blur <= 8, rail && rail.blur + "px");
      chk("⑤ [" + theme + "] 设置栏标题条 4~8px（原来 22px）", !!head && head.blur >= 4 && head.blur <= 8, head && head.blur + "px");
      chk("⑥ [" + theme + "] 菜单 4~8px", !!menu && menu.blur >= 4 && menu.blur <= 8, menu && menu.blur + "px");
      chk("⑦ [" + theme + "] 模态 7~10px（表单允许厚一档）", !!modal && modal.blur >= 7 && modal.blur <= 10, modal && modal.blur + "px");

      /* ⑧ 同族的量化定义：承载内容的四个表面，半径极差 ≤2px */
      const set = [after, nc, rail, head, menu].filter(Boolean).map(x => x.blur);
      const spread = set.length ? Math.max(...set) - Math.min(...set) : 99;
      chk("⑧ [" + theme + "] 卡片/新建卡/设置栏/标题条/菜单 霜半径极差 ≤2px（「同一套」）",
        spread <= 2, "[" + set.join(",") + "] 极差=" + spread);
    }

    console.log("\n结果：PASS " + pass + " / FAIL " + fail);
    process.exitCode = fail ? 1 : 0;
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})().catch(e => { console.error(e); process.exit(1); });
