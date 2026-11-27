/* check-clouddel.js —— 本地删掉的白板要进云端回收站，且画廊不能再显示"☁ 未下载"（1.4.131）

   用户原话：「本地删除的白板自动线上文件更新到云端回收站，不要在画廊显示未下载」

   这套件钉住的核心是那条**旧逻辑必然失效**的路径：
   一块板是"从云端下载到本机"的（本机从没上传过它 ⇒ 不在 syncedIds 里），
   用户在本地删掉它 —— 旧代码的 gone 判据只认 syncedIds，于是这块板
   永远留在云端 manifest 里，画廊里永久显示一张"☁ 未下载"。

   判据：
     ① 手机器：云端有 2 块（co1/co2），本机 syncedIds 为空
     ② 把 co1 下到本地（模拟"点开过这块板"）
     ③ 右键删除 co1 → 画廊**立刻**不再出现 co1 的"未下载"卡（不等同步）
     ④ 删除名单落盘（wb.clouddel.v1 含 co1）
     ⑤ 后台自动同步（不需要用户点备份）→ 云端 manifest 不再有 co1
     ⑥ 云端回收站里有 co1（旧逻辑这里必红）
     ⑦ 名单已清账（同步成功后从 localStorage 移除）
     ⑧ 反向对照：co2 仍然显示为"云端专有"卡 —— 证明不是"把所有云端卡都藏了"
     ⑨ 离线删除兜底：名单里留一条 co2 再重启，画廊仍然不显示它
     ⑩ 全程无页面异常
   用法：node verify/check-clouddel.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os"), fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9866);
const UD = path.join(os.tmpdir(), "wbv-clouddel-" + process.pid + "-" + Date.now());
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

    /* ① 另一台机器把两块板推到云端，然后清掉本机 syncedIds */
    const pushed = await win.evaluate(async (a) => {
      const r = await window.cloudBridge.save({ url: a.url, user: a.user, pass: a.pass, account: "老师", avatar: "" });
      if (!r || !r.ok) return r;
      const s = await window.cloudBridge.sync({ boards: a.boards });
      await window.cloudBridge.logout({ clearSession: false });
      const r2 = await window.cloudBridge.save({ url: a.url, user: a.user, pass: a.pass, account: "老师", avatar: "" });
      CL.state = await window.cloudBridge.state();
      if (typeof clRefresh === "function") await clRefresh();
      return { sync: s, resave: r2, synced: (CL.state && CL.state.syncedIds) || [] };
    }, { url: `http://127.0.0.1:${davPort}/webdav`, user: USER, pass: PASS, boards: [mkBoard("co1", "会被删掉的板", 3), mkBoard("co2", "留着的板", 2)] });
    ok(pushed && pushed.sync && pushed.sync.ok, "① 云端已有 2 块板", "up=" + (pushed && pushed.sync && pushed.sync.up));
    const syncedIds0 = await win.evaluate(() => ((CL.state && CL.state.syncedIds) || []).map(String));
    ok(syncedIds0.indexOf("co1") < 0, "① 本机 syncedIds 里没有 co1（模拟「从云端下载来的板」）", JSON.stringify(syncedIds0));

    /* ② 把 co1 下到本地（等价于用户在画廊点开过它） */
    const local = await win.evaluate(async () => {
      const r = await window.cloudBridge.fetch({ id: "co1" });
      if (!r || !r.ok) return { ok: false, err: r && r.err };
      const b = JSON.parse(r.json);
      S.boards.push(b);
      try { await saveAll(); } catch (e) { }
      renderBoards();
      return { ok: true, ids: S.boards.map((x) => x.id) };
    });
    ok(local.ok && local.ids.indexOf("co1") >= 0, "② co1 已下到本地", JSON.stringify(local.ids));
    await sleep(800);

    /* ③ 右键 → 删除（confirm 直接放行）
       落盘断言要"抓写入动作"而不是"读当前值"：本地 mock 同步很快，250ms 后名单
       已经清账了，直接读 localStorage 永远读到空数组（第一版就这么冤红过）。 */
    const delClicked = await win.evaluate(() => {
      window.confirm = () => true;
      window.__delWrites = [];
      const _set = localStorage.setItem.bind(localStorage);
      localStorage.setItem = function (k, v) {
        if (k === "wb.clouddel.v1") window.__delWrites.push(String(v));
        return _set(k, v);
      };
      const card = document.querySelector('.board-card[data-bid="co1"]');
      if (!card) return "no-card";
      card.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 420, clientY: 300 }));
      const mi = document.querySelector('#board-ctx .mi[data-a="b-delete"]');
      if (!mi) return "no-menu";
      mi.click();
      return "ok";
    });
    ok(delClicked === "ok", "③ 右键菜单里的删除点了下去", delClicked);
    await sleep(250);

    /* ④ 删除后的**即刻**状态（此时同步还没跑完） */
    const now = await win.evaluate(() => ({
      boards: S.boards.map((b) => b.id),
      cloud: (CL.cloudBoards || []).map((b) => b.id),
      cloudOnly: Array.from(document.querySelectorAll(".board-card.cloud-only")).map((c) => c.dataset.cid),
      pending: JSON.parse(localStorage.getItem("wb.clouddel.v1") || "[]"),
      writes: window.__delWrites || []
    }));
    ok(now.boards.indexOf("co1") < 0, "④ 本地已删掉 co1", JSON.stringify(now.boards));
    ok(now.cloud.indexOf("co1") < 0, "④ 内存里的云端清单也把它摘了", JSON.stringify(now.cloud));
    ok(now.cloudOnly.indexOf("co1") < 0, "④ 画廊立刻不再显示 co1 的「☁ 未下载」", JSON.stringify(now.cloudOnly));
    ok(now.writes.some((w) => w.indexOf("co1") >= 0), "④ 删除名单确实写进了 localStorage（抓到写入，不是看当前值）", JSON.stringify(now.writes));
    await win.screenshot({ path: path.join(SHOTS, "clouddel-after-delete.png") });

    /* ⑤⑥ 等后台同步把云端文件搬进回收站（不点任何按钮） */
    let last = null;
    for (let i = 0; i < 50; i++) {
      await sleep(500);
      last = await win.evaluate(async () => {
        const r = await window.cloudBridge.list();
        return {
          ok: !!(r && r.ok),
          ids: ((r && r.boards) || []).map((b) => String(b.id)),
          trash: ((r && r.trash) || []).map((b) => String(b.id))
        };
      });
      if (last.ok && last.ids.indexOf("co1") < 0 && last.trash.indexOf("co1") >= 0) break;
    }
    ok(last && last.ok, "⑤ 云端清单可读", JSON.stringify(last));
    ok(last && last.ids.indexOf("co1") < 0, "⑤ 云端 manifest 里不再有 co1", last && JSON.stringify(last.ids));
    ok(last && last.trash.indexOf("co1") >= 0, "⑥ 云端回收站里有 co1（旧逻辑：syncedIds 没有它 ⇒ 永远不会到这里）", last && JSON.stringify(last.trash));
    ok(last && last.ids.indexOf("co2") >= 0, "⑥ 反向对照：没被删的 co2 还在云端", last && JSON.stringify(last.ids));

    /* ⑦ 名单清账 */
    const pendingAfter = await win.evaluate(() => JSON.parse(localStorage.getItem("wb.clouddel.v1") || "[]"));
    ok(pendingAfter.indexOf("co1") < 0, "⑦ 同步成功后名单已清账", JSON.stringify(pendingAfter));

    /* ⑧ 画廊里 co2 仍然作为"云端专有"出现 */
    await win.evaluate(async () => { await clRefreshCloudBoards(true); renderBoards(); });
    await sleep(700);
    const onlyCards = await win.evaluate(() => Array.from(document.querySelectorAll(".board-card.cloud-only")).map((c) => c.dataset.cid));
    ok(onlyCards.indexOf("co2") >= 0, "⑧ co2 仍显示为「云端 · 尚未下载」", JSON.stringify(onlyCards));
    ok(onlyCards.indexOf("co1") < 0, "⑧ co1 一张卡都不剩", JSON.stringify(onlyCards));
    await win.screenshot({ path: path.join(SHOTS, "clouddel-gallery.png") });

    /* ⑨ 离线删除兜底：名单里留一条再重启，画廊仍然不显示它（离线删的板不能借重启"复活"） */
    await win.evaluate(() => { localStorage.setItem("wb.clouddel.v1", JSON.stringify(["co2"])); });
    await win.evaluate(() => { window.__cdProbe = 1; });
    await Promise.race([win.reload(), sleep(25000)]);
    await sleep(2600);
    const afterReload = await win.evaluate(() => ({
      isNew: typeof window.__cdProbe === "undefined",
      cloudOnly: Array.from(document.querySelectorAll(".board-card.cloud-only")).map((c) => c.dataset.cid),
      pending: JSON.parse(localStorage.getItem("wb.clouddel.v1") || "[]")
    }));
    ok(afterReload.isNew, "⑨ 页面确实重载了（不是读到旧文档）", "isNew=" + afterReload.isNew);
    ok(afterReload.pending.indexOf("co2") >= 0, "⑨ 名单在重启后仍在", JSON.stringify(afterReload.pending));
    ok(afterReload.cloudOnly.indexOf("co2") < 0, "⑨ 重启后画廊仍然不显示 co2（离线删的不会复活）", JSON.stringify(afterReload.cloudOnly));

    ok(errs.length === 0, "⑩ 全程无页面异常", errs.slice(0, 2).join(" | ") || "0");

    console.log("\n删板→云端回收站：PASS " + pass + " / FAIL " + fail);
    console.log(`__WB_RESULT__ pass=${pass} fail=${fail}`);
  } finally {
    try { proc.kill(); } catch (e) { }
    try { mock.kill(); } catch (e) { }
  }
})().catch((e) => { console.error("ERR", (e && e.stack) || e); process.exit(1); });
