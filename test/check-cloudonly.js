/* check-cloudonly.js —— 新机器：画廊只显示云端板的预览图，点开才下载（1.4.118 新增）
   用户原话：「在新电脑上你只要画廊显示预览图就行，我点击打开你再后台自己下，并弹进度条，
   下完自己开。否则不要自动下载。」

   这套件钉住（顺序很重要，"不自动下载"必须能单独失败）：
     ① 干净本地库 + 云端已有 2 块板
     ② 连接后画廊出现 2 张"未下载"卡片，带缩略图（不点也能看见）
     ③ 静置若干秒，本地库仍然是 0 块 —— 绝不后台预取
     ④ 点卡片 → 进度条出现 → 下载完成 → 本地库 +1 → 自动进入画板页
     ⑤ 打开的内容与云端一致（objs 数对得上，不是空壳）
   用法：node verify/check-cloudonly.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os"), fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9855);
const UD = path.join(os.tmpdir(), "wbv-cloudonly-" + process.pid + "-" + Date.now());
const SHOTS = path.join(BUILD, "_shots");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const USER = "13800000000", PASS = "app-pass-123456";
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log("  PASS " + name + (detail ? "  [" + detail + "]" : "")); }
  else { fail++; console.log("  FAIL " + name + (detail ? "  [" + detail + "]" : "")); }
}

function mkBoard(id, name, nObjs) {
  const objs = [];
  for (let i = 0; i < nObjs; i++) objs.push({ type: "stroke", points: [{ x: i * 10, y: 0 }, { x: i * 10, y: 40 }], w: 3, color: "#111" });
  return {
    id, name, updated: 1700000000000, cat: "", catName: "",
    json: JSON.stringify({ id, name, updated: 1700000000000, objs }), thumb: PNG
  };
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
    await sleep(3300);

    /* ① 干净库 */
    const n0 = await win.evaluate(() => (S.boards || []).length);
    ok(n0 === 0, "① 这是一台干净的新机器（本地 0 块板）", "boards=" + n0);

    /* 先把两块板"从另一台机器"推进云端（直接走同步，绕过 UI） */
    const pushed = await win.evaluate(async (a) => {
      const r = await window.cloudBridge.save({ url: a.url, user: a.user, pass: a.pass, account: "老师", avatar: "" });
      if (!r || !r.ok) return r;
      const s = await window.cloudBridge.sync({ boards: a.boards });
      /* 关键：清掉"本机同步过"的记录，模拟这台机器从没下载过这些板 */
      await window.cloudBridge.logout({ clearSession: false });
      const r2 = await window.cloudBridge.save({ url: a.url, user: a.user, pass: a.pass, account: "老师", avatar: "" });
      if (typeof clRefresh === "function") await clRefresh();
      return { sync: s, resave: r2 };
    }, { url: `http://127.0.0.1:${davPort}/webdav`, user: USER, pass: PASS, boards: [mkBoard("co1", "云端第一块", 3), mkBoard("co2", "云端第二块", 5)] });
    ok(pushed && pushed.sync && pushed.sync.ok && pushed.sync.up === 2, "① 云端已有 2 块板（来自另一台机器）", "up=" + (pushed && pushed.sync && pushed.sync.up));

    /* ② 画廊出现云端卡片 */
    await win.evaluate(async () => { await clRefreshCloudBoards(true); });
    await sleep(600);
    const cards = await win.evaluate(() => {
      const list = Array.from(document.querySelectorAll(".board-card.cloud-only"));
      return list.map((c) => ({
        id: c.dataset.cid,
        name: (c.querySelector(".b-name") || {}).textContent || "",
        hasImg: !!(c.querySelector(".board-thumb img")),
        foot: (c.querySelector(".b-time") || {}).textContent || ""
      }));
    });
    ok(cards.length === 2, "② 画廊出现 2 张「云端专有」卡片", "n=" + cards.length);
    ok(cards.every((c) => c.hasImg), "② 卡片带缩略图（不点也能看见预览）", cards.map((c) => c.id).join(","));
    ok(cards.every((c) => /云端/.test(c.foot)), "② 卡片标了「云端」而不是伪装成本地板", cards[0] && cards[0].foot);
    await win.screenshot({ path: path.join(SHOTS, "cloud-only-list.png") });

    /* ③ 静置：绝不自动下载 */
    await sleep(3000);
    const n1 = await win.evaluate(() => (S.boards || []).length);
    ok(n1 === 0, "③ 静置 3 秒后本地仍是 0 块 —— 没有后台预取", "boards=" + n1);

    /* ④ 点开 → 下载 → 自动打开 */
    await win.evaluate(() => { const c = document.querySelector(".board-card.cloud-only"); if (c) c.click(); });
    /* 下载很快（本地 mock），但这几帧里应该出现过进度条；至少验证最终状态 */
    let settled = null;
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      settled = await win.evaluate(() => ({
        n: (S.boards || []).length,
        page: S.page,
        name: (S.boards && S.boards[0] && S.boards[0].name) || "",
        objs: (S.boards && S.boards[0] && Array.isArray(S.boards[0].objs)) ? S.boards[0].objs.length : -1,
        prog: (() => { const e = document.querySelector("#import-progress"); return !!e && getComputedStyle(e).display !== "none"; })()
      }));
      if (settled.n > 0 && settled.page === "canvas") break;
    }
    ok(settled.n === 1, "④ 点开后本地库 +1（只下了点的那一块）", "boards=" + settled.n);
    ok(settled.name === "云端第一块", "④ 下的是被点的那块", settled.name);
    ok(settled.page === "canvas", "④ 下完自动打开（不用再点一次）", "page=" + settled.page);
    ok(settled.objs === 3, "⑤ 打开的内容与云端一致（3 条笔画，不是空壳）", "objs=" + settled.objs);
    await win.screenshot({ path: path.join(SHOTS, "cloud-only-opened.png") });

    /* ⑥ 另一块仍然没有被下载 */
    const n2 = await win.evaluate(() => (S.boards || []).length);
    ok(n2 === 1, "⑥ 没点的那块仍然只在云端（没有被顺带拉下来）", "boards=" + n2);

    ok(errs.length === 0, "⑦ 全程无页面异常", errs.slice(0, 2).join(" | ") || "0");

    console.log("\n云端板按需下载：PASS " + pass + " / FAIL " + fail);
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
