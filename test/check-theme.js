/* 双主题（液态玻璃）验证
   ── 判据 ──────────────────────────────────────────────────────────────────
   ① 默认暗色（1.4.126 的观感不能被默认值改掉）
   ② 切亮色：data-theme / 强调色令牌 / 页面底色 三处同时变（只变一处 = 半套皮）
   ③ 亮色的强调色必须是官方蓝 #0C34FA —— 用户明确要求"和之前白色蓝色的一样"
   ④ 亮色对比度：面板底比页面底亮（玻璃要"更白"），正文 ≥ 4.5:1
   ⑤ 暗色对比度：正文 ≥ 7:1（暗面板上字要清楚）
   ⑥ 主题只换界面：纸张色 / 对象数 / 画布内容一律不动 ← 反向对照
   ⑦ 选择器高亮与持久化跟着走
   ⑧ 切回暗色能复原（防止"一去不回"）
   每条"某处没变"的断言都配一条"某处该变"的正向对照（规则 149）。 */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9381;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitCDP() {
  for (let i = 0; i < 90; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) {}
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
  const udd = path.join(os.tmpdir(), "wbv-theme-" + process.pid);
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox",
    "--disable-gpu-sandbox", "--user-data-dir=" + udd], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    let win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    if (!win) { await sleep(1500); win = ctx.pages()[0]; }
    await win.waitForFunction(() => typeof window.themeApply === "function", { timeout: 40000 });
    await sleep(1600);

    // ── 采集器：一次读齐"令牌 + 实际计算色"，全部在页面里算，避免 RGBA 序列化差异
    const snapshot = () => win.evaluate(() => {
      const de = document.documentElement;
      const cs = getComputedStyle(de);
      const tok = n => (cs.getPropertyValue(n) || "").trim();
      /* 令牌可能是 hex（--g-text:#c6d6ea）、named 或 rgba 三套写法之一。
         不要自己写正则解析 —— 丢给浏览器归一化：计算样式永远回 rgb()/rgba()。
         （1.4.127 首次运行就踩了：hex 令牌让 parse 回 null，lum 直接抛。） */
      const probe = document.createElement("span");
      probe.style.display = "none";
      document.body.appendChild(probe);
      const norm = (v) => { probe.style.color = ""; probe.style.color = v; return getComputedStyle(probe).color; };
      const parse = (c) => {
        if (!c) return null;
        const m = String(norm(c)).match(/rgba?\(([^)]+)\)/);
        if (!m) return null;
        const p = m[1].split(",").map(x => parseFloat(x));
        return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
      };
      const over = (fg, bg) => {           // alpha 合成
        if (!fg || !bg) return null;
        const a = fg.a === undefined ? 1 : fg.a;
        return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 };
      };
      const lum = (c) => {
        const f = v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); };
        return .2126 * f(c.r) + .7152 * f(c.g) + .0722 * f(c.b);
      };
      const ratio = (a, b) => { if (!a || !b) return 0; const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + .05) / (Math.min(l1, l2) + .05); };
      const bodyBg = parse(getComputedStyle(document.body).backgroundColor);
      const panelRaw = parse(tok("--g-panel"));
      const panel = over(panelRaw, bodyBg);
      const textRaw = parse(tok("--g-text"));
      const text = over(textRaw, panel);
      document.getElementById("settings-rail").classList.add("show");
      const railCs = getComputedStyle(document.getElementById("settings-rail"));
      const railBg = over(parse(railCs.backgroundColor), bodyBg);
      const label = document.querySelector(".sr-item .sr-label");
      const labelColor = over(parse(label ? getComputedStyle(label).color : "rgb(0,0,0)"), railBg);
      document.getElementById("settings-rail").classList.remove("show");
      const segOn = document.querySelector(".seg button.on");
      return {
        theme: de.getAttribute("data-theme"),
        pref: de.getAttribute("data-theme-pref"),
        accent: tok("--champagne"),
        slot: tok("--g-slot"),
        bodyBg,
        panel,
        panelLum: panel ? lum(panel) : -1,
        bodyLum: bodyBg ? lum(bodyBg) : -1,
        crText: ratio(text, panel),
        crRail: ratio(labelColor, railBg),
        segOnPick: segOn ? segOn.getAttribute("data-theme-pick") : null,
        stored: (() => { try { return localStorage.getItem("wbc.theme.v1"); } catch (e) { return "ERR"; } })(),
        paper: (typeof S !== "undefined" ? (S.bg || null) : null),
        objs: (typeof S !== "undefined" ? S.objs.length : -1),
        bgToken: tok("--bg"),
        stageHasBlue: (tok("--g-stage") || "").indexOf("12,52,250") >= 0 || (tok("--g-stage") || "").indexOf("12, 52, 250") >= 0
      };
    });

    // ── 造点内容：验证"换皮不动内容"
    await win.evaluate(() => {
      goCanvas();
      try { closePop(); } catch (e) {}
      S.objs.length = 0;
      const a = [];
      for (let i = 0; i <= 8; i++) a.push({ x: 80 + i * 46, y: 220 + Math.sin(i) * 40, p: .6 });
      S.objs.push({ type: "stroke", points: a, width: 5, color: "#1f1f1f", opacity: 1, z: 1 });
      draw();
    });
    await sleep(400);

    // ① 默认
    const d0 = await snapshot();
    chk("① 默认主题是暗色（不改老用户观感）", d0.theme === "dark", d0.theme + " / pref=" + d0.pref);
    chk("①b 暗色强调色 = 香槟金", /#e4b863/i.test(d0.accent), d0.accent);
    chk("①c 画布不算亮（夜底）", d0.bodyLum < .06, "lum=" + d0.bodyLum.toFixed(4));

    // ② 切亮色
    await win.evaluate(() => themeApply("light", true));
    await sleep(420);
    const l1 = await snapshot();
    chk("② data-theme 变 light", l1.theme === "light", l1.theme);
    chk("②b 页面底色变亮（正向对照 ①c）", l1.bodyLum > .75, "lum=" + l1.bodyLum.toFixed(4));
    chk("②c 暗色令牌确实被换掉了（slot/底/字都在变）",
      l1.slot !== d0.slot && l1.bgToken !== d0.bgToken, d0.slot + " → " + l1.slot);

    // ③ 亮色强调色 = 官方蓝
    const accentBlue = /12,\s*52,\s*250|#0C34FA/i.test(l1.accent) || /#0c34fa/i.test(l1.accent);
    chk("③ 亮色强调色是官方蓝 #0C34FA", accentBlue, l1.accent);
    chk("③b 亮色舞台光斑也用蓝", l1.stageHasBlue === true, "stage 含 12,52,250");

    // ④ 亮色玻璃：面板比底亮 + 正文可读
    chk("④ 亮色面板比页面底更亮（玻璃才立得住）", l1.panelLum > l1.bodyLum, "panel=" + l1.panelLum.toFixed(3) + " > body=" + l1.bodyLum.toFixed(3));
    chk("④b 亮色正文对比度 ≥ 4.5", l1.crText >= 4.5, "ratio=" + l1.crText.toFixed(2));
    chk("④c 亮色设置栏正文对比度 ≥ 4.5", l1.crRail >= 4.5, "ratio=" + l1.crRail.toFixed(2));

    // ⑤ 暗色对比度
    chk("⑤ 暗色正文对比度 ≥ 7", d0.crText >= 7, "ratio=" + d0.crText.toFixed(2));
    chk("⑤b 暗色设置栏正文对比度 ≥ 7", d0.crRail >= 7, "ratio=" + d0.crRail.toFixed(2));

    // ⑥ 只换皮不换内容（反向对照：同时确认皮真的换了）
    chk("⑥ 换主题不动对象数", l1.objs === d0.objs && l1.objs === 1, d0.objs + " → " + l1.objs);
    chk("⑥b 换主题不动纸张色", (l1.paper || "") === (d0.paper || ""), JSON.stringify(d0.paper) + " / " + JSON.stringify(l1.paper));
    chk("⑥c 但皮确实换了（正向对照）", l1.accent !== d0.accent, d0.accent + " → " + l1.accent);

    // ⑦ 选择器 + 持久化
    chk("⑦ 分段器高亮跟着走", l1.segOnPick === "light", String(l1.segOnPick));
    chk("⑦b 选择已落盘", l1.stored === "light", String(l1.stored));

    // ⑧ 跟随系统：pref=auto，实际主题必须是两者之一
    await win.evaluate(() => themeApply("auto", true));
    await sleep(360);
    const a1 = await snapshot();
    chk("⑧ 跟随系统：pref=auto 且落在 light/dark", a1.pref === "auto" && (a1.theme === "light" || a1.theme === "dark"), a1.pref + " → " + a1.theme);
    chk("⑧b auto 时不写死成具体主题", a1.stored === "auto", String(a1.stored));

    // ⑨ 切回暗色能复原
    await win.evaluate(() => themeApply("dark", true));
    await sleep(420);
    const d1 = await snapshot();
    chk("⑨ 切回暗色复原", d1.theme === "dark" && Math.abs(d1.bodyLum - d0.bodyLum) < .002, "lum=" + d1.bodyLum.toFixed(4));
    chk("⑨b 切回后强调色复原", d1.accent === d0.accent, d1.accent);

    // ⑩ 首帧主题由 <head> 里的 boot 脚本决定（page.reload 在本环境会挂 30s，不做）
    const boot = await win.evaluate(() => {
      const el = document.getElementById("theme-boot");
      const de = document.documentElement;
      return {
        has: !!el,
        readsKey: el ? el.textContent.indexOf("wbc.theme.v1") >= 0 : false,
        setsAttr: el ? el.textContent.indexOf('setAttribute("data-theme"') >= 0 : false,
        applied: de.getAttribute("data-theme") === "dark" && de.getAttribute("data-theme-pref") === "dark"
      };
    });
    chk("⑩ 首帧主题由 head 里的 boot 脚本决定（不等主脚本）",
      boot.has && boot.readsKey && boot.setsAttr && boot.applied, JSON.stringify(boot));

    // ⑪ 真点一下（防"函数能跑、按钮点不动"）：分段器在设置栏里，
    //    设置栏有点击委托（.sr-item 会被当成一个设置开关），必须确认没被吃掉。
    await win.evaluate(() => { document.getElementById("settings-rail").classList.add("show"); });
    await sleep(320);
    const before = await win.evaluate(() => {
      /* 开关本身没有 aria-checked，状态是 .on 这个类（见 .sr-toggle.on） */
      const sw = document.querySelector("#sr-shape");
      return { theme: document.documentElement.getAttribute("data-theme"), sw: sw ? sw.classList.contains("on") : "missing" };
    });
    await win.click('#seg-theme button[data-theme-pick="light"]');
    await sleep(420);
    const afterLight = await win.evaluate(() => ({
      theme: document.documentElement.getAttribute("data-theme"),
      pref: document.documentElement.getAttribute("data-theme-pref"),
      railOpen: document.getElementById("settings-rail").classList.contains("show"),
      sw: (() => { const sw = document.querySelector("#sr-shape"); return sw ? sw.classList.contains("on") : "missing"; })(),
      on: (() => { const b = document.querySelector("#seg-theme button.on"); return b ? b.dataset.themePick : null; })()
    }));
    chk("⑪ 点「亮色」真的切了主题", afterLight.theme === "light" && afterLight.pref === "light", JSON.stringify(afterLight));
    chk("⑪b 分段高亮跟着点走", afterLight.on === "light", String(afterLight.on));
    chk("⑪c 点分段器没把设置栏关掉", afterLight.railOpen === true);
    chk("⑪d 也没误触下面第一个开关（负向对照）", afterLight.sw === before.sw, before.sw + " → " + afterLight.sw);

    await win.click('#seg-theme button[data-theme-pick="dark"]');
    await sleep(360);
    const afterDark = await win.evaluate(() => document.documentElement.getAttribute("data-theme"));
    chk("⑪e 点「暗色」能切回去", afterDark === "dark", afterDark);
    await win.evaluate(() => document.getElementById("settings-rail").classList.remove("show"));

    console.log(`\n${pass} 通过 / ${fail} 失败`);
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.error("失败:", e.message);
    process.exitCode = 1;
  } finally {
    try { proc.kill(); } catch (e) {}
    setTimeout(() => process.exit(process.exitCode || 0), 400);
  }
})();
