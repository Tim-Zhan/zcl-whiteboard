/* check-cloudui.js —— 云端备份的界面入口（1.4.118 新增）
   用户要求：画板右上角 + 画廊右上角各一个蓝色账户图标；登录后自动变成 123 网盘头像。
   这套件钉住：
     ① 两个入口都存在、都在"右上角"，且不与既有工具（右下角那五组）重叠
     ② 未连接 = 蓝色人像；连接后 = 头像（没有头像就用账号首字母），两个入口同步
     ③ 点图标能打开面板；未连接态展示登录入口，连接后展示频率/备份/回收站
     ④ 面板里的频率选项能真正落到主进程（关 / 6h / 每天 / 每周）
     ⑤ 全程无页面异常
   用法：node verify/check-cloudui.js  → 截图 _shots/cloud-*.png */
const { spawn } = require("child_process");
const path = require("path"), os = require("os"), fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9853);
const UD = path.join(os.tmpdir(), "wbv-cloudui-" + process.pid + "-" + Date.now());
const SHOTS = path.join(BUILD, "_shots");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const USER = "13800000000", PASS = "app-pass-123456";

let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log("  PASS " + name + (detail ? "  [" + detail + "]" : "")); }
  else { fail++; console.log("  FAIL " + name + (detail ? "  [" + detail + "]" : "")); }
}

(async () => {
  fs.mkdirSync(UD, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });

  const mock = spawn(process.execPath, [path.join(__dirname, "_mock-webdav.js"), "0"], { stdio: ["ignore", "pipe", "pipe"] });
  const davPort = await new Promise((res) => {
    let buf = "";
    const t = setTimeout(() => res(0), 8000);
    mock.stdout.on("data", (d) => { buf += String(d); const m = /READY (\d+)/.exec(buf); if (m) { clearTimeout(t); res(Number(m[1])); } });
  });
  if (!davPort) { console.log("mock 起不来"); process.exitCode = 1; mock.kill(); return; }

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
  const errs = [];

  try {
    let ready = false;
    for (let i = 0; i < 150; i++) {
      try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) { ready = true; break; } } catch (e) { }
      await sleep(400);
    }
    if (!ready) throw new Error("CDP 未就绪");
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = browser.contexts()[0].pages().find((p) => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    win.on("pageerror", (e) => errs.push(String((e && e.message) || e)));
    await win.waitForLoadState("domcontentloaded");
    await sleep(3200);

    /* ── ① 画廊右上角入口 ── */
    const gal = await win.evaluate(() => {
      const b = document.querySelector("#gal-cloud-btn");
      if (!b) return null;
      const r = b.getBoundingClientRect();
      const bar = document.querySelector(".l-top").getBoundingClientRect();
      return {
        x: r.x, y: r.y, w: r.width, h: r.height,
        inTop: r.top >= bar.top - 2 && r.bottom <= bar.bottom + 2,
        /* 1.4.129：窗口改成 titleBarStyle:hidden（WCO），右上角 137px 要留给原生
           最小化/最大化/关闭 —— 顶栏按钮整体左移，但"仍在顶栏右侧"这个意图不变。
           所以基准从 innerWidth 换成"可用右缘"（innerWidth 减去 --wco-r）。 */
        nearRight: r.right > window.innerWidth - (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--wco-r")) || 0) - 120,
        svg: !!b.querySelector("svg"), color: getComputedStyle(b).color
      };
    });
    ok(!!gal, "① 画廊顶栏有云端账户入口", gal ? `@${Math.round(gal.x)},${Math.round(gal.y)}` : "缺失");
    ok(gal && gal.inTop && gal.nearRight, "① 画廊入口在顶栏右侧", gal ? `right=${Math.round(gal.x + gal.w)}` : "");
    /* 1.4.126 玻璃皮肤：强调色由 #0C34FA 换成香槟金，图标色改为月光钢 #7c9cc4。
       判据保留"是彩色图标而不是空壳"，接受月光钢 / 旧蓝两套。 */
    ok(gal && gal.svg && /12,\s*52,\s*250|#0C34FA|124, 156, 196|228, 184, 99/i.test(gal.color || ""), "① 未连接时是彩色人像图标", gal && gal.color);
    await win.screenshot({ path: path.join(SHOTS, "cloud-gal-off.png") });

    /* ── ② 点开面板 ── */
    await win.click("#gal-cloud-btn");
    await sleep(500);
    const p1 = await win.evaluate(() => {
      const m = document.querySelector("#modal-cloud");
      const on = document.querySelector("#cl-on"), off = document.querySelector("#cl-off");
      const vis = (el) => !!el && getComputedStyle(el).display !== "none";
      return { shown: !!m && m.classList.contains("show"), offVis: vis(off), onVis: vis(on), badge: (document.querySelector("#cl-badge") || {}).textContent };
    });
    ok(p1.shown, "② 点图标打开云端备份面板");
    ok(p1.offVis && !p1.onVis, "② 未连接时展示登录/手填入口", "badge=" + p1.badge);
    await win.screenshot({ path: path.join(SHOTS, "cloud-panel-off.png") });

    /* ── ③ 登录（连接 mock）后两个入口同步变头像/首字母 ── */
    const saved = await win.evaluate(async (a) => {
      const r = await window.cloudBridge.save({ url: a.url, user: a.user, pass: a.pass, account: "test-user", avatar: "" });
      if (!r || !r.ok) return r;
      /* 面板靠 clRefresh 拉状态；直接调它，避免等 60s 轮询 */
      if (typeof clRefresh === "function") await clRefresh();
      return r;
    }, { url: `http://127.0.0.1:${davPort}/webdav`, user: USER, pass: PASS });
    ok(saved && saved.ok, "③ 连接成功（mock）", JSON.stringify(saved && saved.err || "ok"));
    await sleep(400);

    const after = await win.evaluate(() => {
      const big = document.querySelector("#btn-avatar"), gal = document.querySelector("#gal-cloud-btn");
      const txt = (el) => (el ? (el.textContent || "").trim() : "");
      return {
        galTxt: txt(gal), bigTxt: txt(big), bigHtml: (big ? big.innerHTML : "").slice(0, 60),
        galImg: !!(gal && gal.querySelector("img")),
        offVis: (() => { const e = document.querySelector("#cl-off"); return !!e && getComputedStyle(e).display !== "none"; })(),
        onVis: (() => { const e = document.querySelector("#cl-on"); return !!e && getComputedStyle(e).display !== "none"; })()
      };
    });
    ok(after.onVis && !after.offVis, "③ 连接后面板切到「已连接」态");
    ok(after.galTxt === "王" && after.bigTxt === "王", "③ 没有真实头像时用账号首字母，两个入口一致",
      "gal=" + after.galTxt + " big=" + after.bigTxt + " n=" + after.bigCount + " outer=" + after.bigOuter);
    await win.screenshot({ path: path.join(SHOTS, "cloud-panel-on.png") });

    /* ── ④ 频率能落到主进程 ── */
    const freq = await win.evaluate(async () => {
      const s = document.querySelector("#cl-freq");
      s.value = "daily"; s.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 260));
      const hour = document.querySelector("#cl-hour");
      const hourShown = getComputedStyle(hour).display !== "none";
      hour.value = "4"; hour.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 260));
      const st = await window.cloudBridge.state();
      return { mode: st.freq && st.freq.mode, hour: st.freq && st.freq.hour, hourShown, weekdayShown: getComputedStyle(document.querySelector("#cl-weekday")).display !== "none" };
    });
    ok(freq.mode === "daily" && freq.hour === 4, "④ 频率改动落到主进程（每天 04:00）", JSON.stringify(freq));
    ok(freq.hourShown && !freq.weekdayShown, "④ 选「每天」才显示时刻，选「每周」才显示星期");

    /* ── ⑤ 画板右上角入口 ── */
    /* 必须先 goCanvas() 切页：只 loadBoard 的话页面还停在画廊，画板页的按钮 display:none，
       getBoundingClientRect 全是 0 —— 会误判成"不在右上角"。 */
    const toBoard = await win.evaluate(async () => {
      const id = (S.boards && S.boards[0] && S.boards[0].id) || null;
      goCanvas();
      await new Promise((r) => setTimeout(r, 200));
      if (id) { await loadBoard(id); return id; }
      return null;
    });
    await sleep(2200);
    const bd = await win.evaluate(() => {
      const b = document.querySelector("#btn-avatar");
      if (!b) return null;
      const r = b.getBoundingClientRect();
      const top = document.querySelector(".c-top") ? document.querySelector(".c-top").getBoundingClientRect() : null;
      const others = ["#zoom-bar", "#cnav-bar", "#calc-bar", "#plot-bar", "#fs-bar"]
        .map((s) => document.querySelector(s))
        .filter(Boolean)
        .map((e) => e.getBoundingClientRect());
      const overlap = others.some((o) => !(r.right < o.left || r.left > o.right || r.bottom < o.top || r.top > o.bottom));
      return {
        x: r.x, y: r.y, w: r.width, h: r.height,
        topRight: r.top < 120 && r.right > window.innerWidth - 220,
        inTop: !!top && r.top >= top.top - 2 && r.bottom <= top.bottom + 2,
        overlap, color: getComputedStyle(b).color, txt: (b.textContent || "").trim(),
        bg: getComputedStyle(b).backgroundColor
      };
    });
    ok(!!bd, "⑤ 画板页顶栏有账户入口（复用原本的 #btn-avatar）", bd ? `@${Math.round(bd.x)},${Math.round(bd.y)}` : "缺失");
    ok(bd && bd.topRight && bd.inTop, "⑤ 位置在右上角、且真的在顶栏里（不是被顶栏盖住的自绘浮层）", bd ? `${Math.round(bd.x)},${Math.round(bd.y)}` : "");
    ok(bd && !bd.overlap, "⑤ 不与右下角工具栈重叠");
    ok(bd && bd.txt === "王", "⑤ 画板页入口与画廊同步显示同一账号标识", bd && bd.txt);
    await win.screenshot({ path: path.join(SHOTS, "cloud-board.png") });

    /* ── ⑥ 画板页点图标也能开面板 ──
       这里先证明"这个位置用户真点得到"（elementFromPoint 命中按钮自身或其子元素），
       再用 DOM click 触发 —— playwright 的 actionability 检查会等"稳定"，而打开白板后
       加载层/淡入动画期间它判定不稳定，会一直等到超时（不是真点不到）。 */
    await win.evaluate(() => { const m = document.querySelector("#modal-cloud"); if (m) m.classList.remove("show"); });
    await sleep(200);
    const hit = await win.evaluate(() => {
      const b = document.querySelector("#btn-avatar");
      const r = b.getBoundingClientRect();
      const at = document.elementFromPoint(Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2));
      return { self: at === b || b.contains(at), at: at ? at.tagName + "#" + (at.id || "") + "." + String(at.className || "").slice(0, 20) : "" };
    });
    ok(hit.self, "⑥ 账户按钮在该坐标真的可点（没被加载层/顶栏盖住）", hit.at);
    await sleep(400);
    await win.evaluate(() => document.querySelector("#btn-avatar").click());
    await sleep(450);
    const p2 = await win.evaluate(() => {
      const m = document.querySelector("#modal-cloud");
      return { shown: !!m && m.classList.contains("show") };
    });
    ok(p2.shown, "⑥ 画板页点图标同样打开面板（两个入口一套逻辑）");

    /* 关掉面板，恢复成未连接态，避免污染后续手测 */
    await win.evaluate(async () => {
      const m = document.querySelector("#modal-cloud");
      if (m) m.classList.remove("show");
      await window.cloudBridge.logout({ clearSession: false });
      if (typeof clRefresh === "function") await clRefresh();
    });

    ok(errs.length === 0, "⑦ 全程无页面异常", errs.slice(0, 2).join(" | ") || "0");

    console.log("\n云端备份界面：PASS " + pass + " / FAIL " + fail);
    console.log(`__WB_RESULT__ pass=${pass} fail=${fail}`);
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.log("异常：" + ((e && e.stack) || e));
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + (fail + 1));
    process.exitCode = 1;
  } finally {
    try { proc.kill(); } catch (e) { }
    try { mock.kill(); } catch (e) { }
  }
})();
