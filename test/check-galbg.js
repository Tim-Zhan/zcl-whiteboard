/* 画廊背景自定义 + 卡片分层 + 新建卡（1.4.130）
   ── 判据 ──────────────────────────────────────────────────────────────────
   ① 色卡 7 个（6 预设 + 1 自定义），且前几个预设**真的不同色**（不是一堆白点）
   ② 默认值 214 / 78%，"清透蓝"处于选中态
   ③ 点"雾青"：--gal-h/--gal-s 变、#page-list 的渐变变、localStorage 落盘
   ④ 再点"暖沙"：再变一次（防"只生效一次"）
   ⑤ 刷新后保持（head 里的 galbg-boot 恢复），且**不是**默认值 ← 反向对照
   ⑥ 切主题后用户选的色相不被主题默认值顶掉；两套主题的渐变各自不同
   ⑦ 白板页底色不受画廊色相影响（作用域只在 #page-list）← 反向对照
   ⑧ 新建卡是虚线幽灵卡：border-style 含 dashed、背景里不再有实心品牌蓝
   ⑨ 卡片有 1px 描边 + ≥3 段阴影（分层靠边缘不靠填充）
   ⑩ 取色器能把色相带过去，且饱和度被压缩（≤72%）
   ⑪ 无页面异常
   每条"变了/没变"都配一条对照（规则 149）。 */
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9385;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitCDP() {
  for (let i = 0; i < 90; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}
let pass = 0, fail = 0;
function chk(name, ok, extra) {
  if (ok) { pass++; console.log("  PASS", name, extra === undefined ? "" : extra); }
  else { fail++; console.log("  FAIL", name, extra === undefined ? "" : extra); }
}

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const udd = path.join(os.tmpdir(), "wbv-galbg-" + process.pid);
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox",
    "--disable-gpu-sandbox", "--user-data-dir=" + udd], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    let win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    if (!win) { await sleep(1500); win = ctx.pages()[0]; }
    await win.waitForFunction(() => typeof window.themeApply === "function", { timeout: 40000 });
    await sleep(1500);

    const pageErrs = [];
    win.on("pageerror", e => pageErrs.push(String(e && e.message)));

    // 造 3 块板，保证画廊有卡
    await win.evaluate(() => {
      const mk = i => ({ id: "gb-" + i, name: "板 " + i, objs: [], bg: "#ffffff", grid: "none",
        created: Date.now() - i * 86400000, updated: Date.now() - i * 3600000 });
      S.boards = [0, 1, 2].map(mk);
      try { renderBoards(); } catch (e) { }
      document.getElementById("splash")?.remove();
    });
    await sleep(900);
    await win.evaluate(() => window.themeApply("light", false));
    await sleep(600);

    // 打开设置栏（色卡是打开时才构建的）
    await win.evaluate(() => {
      const r = document.getElementById("settings-rail");
      if (!r.classList.contains("show")) document.getElementById("btn-gal-settings").click();
    });
    await sleep(700);

    const read = () => win.evaluate(() => {
      const de = document.documentElement;
      const cs = getComputedStyle(de);
      const pl = getComputedStyle(document.getElementById("page-list"));
      const dots = [...document.querySelectorAll("#galbg-picks .galbg-dot")];
      return {
        h: (cs.getPropertyValue("--gal-h") || "").trim(),
        s: (cs.getPropertyValue("--gal-s") || "").trim(),
        stage: pl.backgroundImage,
        n: dots.length,
        presetN: dots.filter(d => !d.classList.contains("galbg-custom")).length,
        customN: dots.filter(d => d.classList.contains("galbg-custom")).length,
        onIdx: dots.findIndex(d => d.classList.contains("on")),
        titles: dots.map(d => d.title),
        colors: dots.slice(0, 5).map(d => getComputedStyle(d).backgroundImage),
        stored: localStorage.getItem("wb.galbg.v1")
      };
    });

    // ── ① 色卡存在且可分辨
    let a = await read();
    chk("① 色卡 7 个（6 预设 + 1 自定义）", a.n === 7 && a.presetN === 6 && a.customN === 1,
      `总=${a.n} 预设=${a.presetN} 自定义=${a.customN}`);
    const distinct = new Set(a.colors).size;
    chk("①b 前 5 个色卡是不同颜色（不是一排白点）", distinct === 5, `不同配色数=${distinct}/5`);

    // ── ② 默认值
    chk("② 默认色相/饱和度 = 214 / 78%", a.h === "214" && a.s === "78%", `${a.h} / ${a.s}`);
    chk("②b 默认选中第一个（清透蓝）", a.onIdx === 0, `选中索引=${a.onIdx}（${a.titles[a.onIdx]}）`);

    // ── ③ 点雾青
    const before = a.stage;
    await win.evaluate(() => document.querySelectorAll("#galbg-picks .galbg-dot")[1].click());
    await sleep(500);
    a = await read();
    chk("③ 点「雾青」后色相/饱和度 = 190 / 62%", a.h === "190" && a.s === "62%", `${a.h} / ${a.s}`);
    chk("③b 画廊底色真的变了", a.stage !== before, `变化=${a.stage !== before}`);
    chk("③c 落盘到 localStorage", a.stored === "190,62", `stored=${a.stored}`);
    chk("③d 选中态跟着走（索引 1）", a.onIdx === 1, `选中=${a.onIdx}`);

    // ── ④ 再点暖沙
    const mid = a.stage;
    await win.evaluate(() => document.querySelectorAll("#galbg-picks .galbg-dot")[3].click());
    await sleep(500);
    a = await read();
    chk("④ 再点「暖沙」→ 35 / 62% 且底色再变", a.h === "35" && a.stage !== mid, `${a.h} / ${a.s}，变=${a.stage !== mid}`);

    // ── ⑤ 刷新保持
    const stageBeforeReload = a.stage;
    await win.evaluate(() => { document.documentElement.style.removeProperty("--gal-h"); document.documentElement.style.removeProperty("--gal-s"); });
    await win.evaluate(() => { window.__gbProbe = 1; });
    await Promise.race([win.reload(), sleep(25000)]);
    await sleep(2400);
    // 刷新后主题回落到 localStorage 的偏好（默认暗色），把环境复原成"亮色 + 有板 + 设置栏开着"再比，
    // 否则比的是两套主题的表达式，判据本身就不成立。
    await win.evaluate(() => {
      const mk = i => ({ id: "gb-" + i, name: "板 " + i, objs: [], bg: "#ffffff", grid: "none",
        created: Date.now() - i * 86400000, updated: Date.now() - i * 3600000 });
      S.boards = [0, 1, 2].map(mk);
      try { renderBoards(); } catch (e) { }
      document.getElementById("splash")?.remove();
    });
    await sleep(700);
    await win.evaluate(() => window.themeApply("light", false));
    await sleep(600);
    await win.evaluate(() => {
      const r = document.getElementById("settings-rail");
      if (!r.classList.contains("show")) document.getElementById("btn-gal-settings").click();
    });
    await sleep(800);
    const reloaded = await win.evaluate(() => {
      const de = document.documentElement;
      const cs = getComputedStyle(de);
      return {
        isNew: typeof window.__gbProbe === "undefined",
        h: (cs.getPropertyValue("--gal-h") || "").trim(),
        s: (cs.getPropertyValue("--gal-s") || "").trim(),
        stage: getComputedStyle(document.getElementById("page-list")).backgroundImage,
        dots: document.querySelectorAll("#galbg-picks .galbg-dot").length
      };
    });
    chk("⑤ 刷新后色相仍是 35（boot 生效）", reloaded.h === "35", `h=${reloaded.h} s=${reloaded.s}`);
    chk("⑤b 反向对照：刷新后不是默认 214", reloaded.h !== "214", `h=${reloaded.h}`);
    chk("⑤c 刷新后底色与刷新前一致（同为亮色下比）", reloaded.stage === stageBeforeReload,
      `一致=${reloaded.stage === stageBeforeReload}`);
    chk("⑤d 刷新后色卡重新构建（7 个）", reloaded.dots === 7, `dots=${reloaded.dots}`);

    // ── ⑥ 切主题不被顶掉
    const lightStage = reloaded.stage;
    await win.evaluate(() => window.themeApply("dark", false));
    await sleep(700);
    const dark = await win.evaluate(() => {
      const de = document.documentElement;
      const cs = getComputedStyle(de);
      return { h: (cs.getPropertyValue("--gal-h") || "").trim(),
               stage: getComputedStyle(document.getElementById("page-list")).backgroundImage };
    });
    chk("⑥ 切暗色后用户选的色相（35）不被主题默认顶掉", dark.h === "35", `暗色 h=${dark.h}`);
    chk("⑥b 两套主题的底色表达式各自不同（同一色相、不同亮度）",
      dark.stage !== lightStage, `不同=${dark.stage !== lightStage}`);

    // ── ⑦ 白板页不受影响
    await win.evaluate(() => window.themeApply("light", false));
    await sleep(500);
    const canvasBgBefore = await win.evaluate(() => getComputedStyle(document.getElementById("page-canvas")).backgroundColor);
    await win.evaluate(() => document.querySelectorAll("#galbg-picks .galbg-dot")[4].click());
    await sleep(500);
    const canvasBgAfter = await win.evaluate(() => getComputedStyle(document.getElementById("page-canvas")).backgroundColor);
    chk("⑦ 换画廊色相不动白板页底色（反向对照）", canvasBgBefore === canvasBgAfter,
      `${canvasBgBefore} → ${canvasBgAfter}`);

    // ── ⑧ 新建卡
    const nc = await win.evaluate(() => {
      const e = document.querySelector(".new-card");
      if (!e) return null;
      const cs = getComputedStyle(e);
      return { bs: cs.borderStyle, bg: cs.backgroundImage, bw: cs.borderTopWidth };
    });
    chk("⑧ 新建卡是虚线框", !!nc && /dashed/.test(nc.bs), nc && `border-style=${nc.bs}`);
    chk("⑧b 新建卡背景里没有实心品牌蓝（不再是整块蓝卡）",
      !!nc && !/rgb\(12,\s*52,\s*250\)/.test(nc.bg) && !/rgba\(12,\s*52,\s*250,\s*0?\.?[5-9]/.test(nc.bg),
      nc && nc.bg.slice(0, 70));

    // ── ⑨ 卡片分层靠边缘
    const card = await win.evaluate(() => {
      const e = document.querySelector(".board-card");
      if (!e) return null;
      const cs = getComputedStyle(e);
      return { bw: cs.borderTopWidth, bs: cs.borderTopStyle, sh: cs.boxShadow, br: cs.borderRadius };
    });
    const shadowParts = card ? card.sh.split(/,(?![^(]*\))/).length : 0;
    /* 注意：1px 在非整数缩放下会算成 0.909091px，判"有描边"用 >0.5 而不是 >=1 */
    chk("⑨ 卡片有 1px 描边", !!card && parseFloat(card.bw) > 0.5 && card.bs !== "none", card && `${card.bw} ${card.bs}`);
    chk("⑨b 卡片 ≥3 段阴影（墨环 + 近影 + 远影）", shadowParts >= 3, `段数=${shadowParts}`);

    // ── ⑩ 取色器
    const custom = await win.evaluate(async () => {
      const inp = document.getElementById("galbg-color");
      if (!inp) return null;
      inp.value = "#7a3fd0";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise(r => setTimeout(r, 300));
      const cs = getComputedStyle(document.documentElement);
      return { h: parseFloat(cs.getPropertyValue("--gal-h")), s: parseFloat(cs.getPropertyValue("--gal-s")) };
    });
    chk("⑩ 取色器把 #7a3fd0 的色相带进背景（≈264）",
      !!custom && Math.abs(custom.h - 264) <= 3, custom && `h=${custom.h}`);
    chk("⑩b 饱和度被压缩到 ≤72%（不会艳成色块）", !!custom && custom.s <= 72, custom && `s=${custom.s}%`);

    // ── ⑪ 无异常
    chk("⑪ 无页面异常", pageErrs.length === 0, pageErrs.length ? pageErrs.slice(0, 3).join(" | ") : "无");

    console.log(`\n合计 ${pass} PASS / ${fail} FAIL  (galbg)`);
  } catch (e) {
    console.log("ERR", e && e.stack || e);
    fail++;
  } finally {
    try { proc.kill(); } catch (e) { }
  }
  process.exit(fail ? 1 : 0);
})();
