/* check-clouddav.js —— 123 云盘 WebDAV 备份：协议实现 + 增量同步 + 云端回收站（1.4.118 新增）
   为什么用 mock 而不是真账号：开发机没有 123 云盘账号。但"传输层实现对不对"必须实测，
   所以这套件把客户端真正用到的 6 个 WebDAV 方法在本地跑一遍（_mock-webdav.js，内存文件树，
   D: 命名空间前缀、PUT 到不存在的父目录返回 409 —— 与真实服务器行为一致）。

   钉住的行为（全部是用户明确提的需求）：
     ① 凭据错 → 明确报 auth（不是笼统"失败"），正确 → connected
     ② 首次同步全传；同样内容再同步 → 一块都不重传（增量靠每板 updated）
     ③ 只有真变过的板才重传
     ④ 缩略图单独存 thumbs/，列目录时以 dataURL 回给渲染进程（新机器画廊靠它出图）
     ⑤ 本地删掉的板 → 云端 MOVE 进 deleted/（不是 DELETE，误删可捞）
     ⑥ 新机器从没同步过的板绝不能被当成"本地已删"（否则第一次上台就把云端清空）
     ⑦ 回收站能列出、能单块下载、能恢复回 boards/
     ⑧ 恢复后再同步不会在 deleted/ 留副本
   用法：node verify/check-clouddav.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os"), fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9851);
const UD = path.join(os.tmpdir(), "wbv-cloud-" + process.pid + "-" + Date.now());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const USER = "13800000000", PASS = "app-pass-123456";

let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log("  PASS " + name + (detail ? "  [" + detail + "]" : "")); }
  else { fail++; console.log("  FAIL " + name + (detail ? "  [" + detail + "]" : "")); }
}

/* 1×1 PNG：当作板缩略图 */
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function board(id, name, updated, withThumb) {
  return {
    id, name, updated,
    cat: "c1", catName: "英语",
    json: JSON.stringify({ id, name, updated, objs: [{ type: "stroke", points: [] }] }),
    thumb: withThumb === false ? "" : PNG
  };
}

(async () => {
  fs.mkdirSync(UD, { recursive: true });

  /* ── mock WebDAV ── */
  const mock = spawn(process.execPath, [path.join(__dirname, "_mock-webdav.js"), "0"], { stdio: ["ignore", "pipe", "pipe"] });
  const davPort = await new Promise((res) => {
    let buf = "";
    const t = setTimeout(() => res(0), 8000);
    mock.stdout.on("data", (d) => {
      buf += String(d);
      const m = /READY (\d+)/.exec(buf);
      if (m) { clearTimeout(t); res(Number(m[1])); }
    });
  });
  if (!davPort) { console.log("mock WebDAV 起不来"); process.exitCode = 1; mock.kill(); return; }
  const DAV = `http://127.0.0.1:${davPort}/webdav`;
  console.log("mock WebDAV: " + DAV);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
  const errs = [];

  try {
    /* 等 CDP */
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
    await sleep(3500);

    ok(!!(await win.evaluate(() => !!(window.cloudBridge && window.cloudBridge.save))), "⓪ preload 暴露了 cloudBridge");

    /* ── ① 错误凭据 ── */
    const bad = await win.evaluate(async (a) => {
      return await window.cloudBridge.save({ url: a.url, user: a.user, pass: "wrong-pass-000" });
    }, { url: DAV, user: USER });
    ok(bad && bad.ok === false && bad.err === "auth", "① 应用密码错 → 明确报 auth（不是笼统失败）", JSON.stringify(bad && bad.err));

    /* ── ② 正确凭据 ── */
    const good = await win.evaluate(async (a) => {
      return await window.cloudBridge.save({ url: a.url, user: a.user, pass: a.pass, account: "测试账号", avatar: "" });
    }, { url: DAV, user: USER, pass: PASS });
    ok(good && good.ok && good.connected, "① 正确凭据 → 已连接并建好目录骨架", "ready=" + (good && good.ready));

    const st0 = await win.evaluate(() => window.cloudBridge.state());
    ok(st0 && st0.connected && !st0.pass, "① 渲染进程拿不到密码明文（只有 hasPass）", "hasPass=" + (st0 && st0.hasPass));

    /* ── ③ 首次同步 ── */
    const b1 = board("cloudb1", "英语第一课", 1000);
    const b2 = board("cloudb2", "数学草稿", 1000);
    const s1 = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [b1, b2] });
    ok(s1 && s1.ok && s1.up === 2 && s1.skipped === 0, "② 首次同步：2 块全部上传", "up=" + (s1 && s1.up));

    /* ── ④ 重复同步：零重传 ── */
    const s2 = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [b1, b2] });
    ok(s2 && s2.ok && s2.up === 0 && s2.skipped === 2, "② 内容没变再同步 → 一块都不重传（增量靠 updated）", "up=" + (s2 && s2.up) + " skip=" + (s2 && s2.skipped));

    /* ── ⑤ 只传变过的那一块 ──
       ⚠ 1.4.124：内容必须真的变（多一笔）。只调 updated 会被内容指纹短路（这是设计意图）。 */
    const b1b = board("cloudb1", "英语第一课", 2000);
    b1b.json = JSON.stringify({ id: "cloudb1", name: "英语第一课", updated: 2000, objs: [{ type: "stroke", points: [] }, { type: "stroke", points: [] }] });
    const s3 = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [b1b, b2] });
    ok(s3 && s3.ok && s3.up === 1 && s3.skipped === 1, "③ 只有改过的那块重传", "up=" + (s3 && s3.up) + " skip=" + (s3 && s3.skipped));

    /* ── ⑥ 列目录：缩略图以 dataURL 回给渲染进程 ── */
    const L1 = await win.evaluate(() => window.cloudBridge.list());
    ok(L1 && L1.ok && (L1.boards || []).length === 2, "④ 列云端：2 块板", "n=" + ((L1 && L1.boards || []).length));
    const withThumb = (L1.boards || []).filter((b) => /^data:image\//.test(b.thumbData || ""));
    ok(withThumb.length === 2, "④ 缩略图以 dataURL 返回（新机器画廊靠它直接出图）", "有图 " + withThumb.length + " / 2");
    const named = (L1.boards || []).find((b) => b.id === "cloudb1");
    ok(named && named.name === "英语第一课" && named.catName === "英语", "④ 板名/分类（中文）在 manifest 里原样保留", named && named.name);

    /* ── ⑦ 本地删掉一块 → 云端回收站 ── */
    const s4 = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [b2] });
    ok(s4 && s4.ok && s4.moved === 1, "⑤ 本地删掉的板 → 云端移入回收站（MOVE，不是 DELETE）", "moved=" + (s4 && s4.moved));

    const L2 = await win.evaluate(() => window.cloudBridge.list());
    ok(L2 && L2.ok && (L2.boards || []).length === 1 && (L2.trash || []).length === 1, "⑤ 画廊侧只剩 1 块，回收站 1 块", "boards=" + ((L2.boards || []).length) + " trash=" + ((L2.trash || []).length));
    ok((L2.trash[0] || {}).name === "英语第一课", "⑤ 回收站里是那块板（名称/episode 正确）", (L2.trash[0] || {}).name);

    /* ── ⑧ 回收站单块下载 ── */
    const f1 = await win.evaluate(async () => await window.cloudBridge.fetch({ id: "cloudb1", trash: true }));
    ok(f1 && f1.ok && String(f1.json || "").includes("cloudb1"), "⑦ 回收站里的板能单独下载（不是批量拉）", "bytes=" + (f1 && f1.bytes));

    /* ── ⑨ 恢复 ── */
    const r1 = await win.evaluate(async () => await window.cloudBridge.restore({ id: "cloudb1" }));
    ok(r1 && r1.ok, "⑦ 回收站恢复 → 移回 boards/", JSON.stringify(r1 && r1.err || "ok"));
    const L3 = await win.evaluate(() => window.cloudBridge.list());
    ok(L3 && L3.ok && (L3.boards || []).length === 2 && (L3.trash || []).length === 0, "⑦ 恢复后：画廊侧 2 块、回收站 0 块", "boards=" + ((L3.boards || []).length));

    /* ── ⑩ 恢复后再同步：deleted/ 不留副本 ── */
    const s5 = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [b1b, b2] });
    ok(s5 && s5.ok && s5.moved === 0, "⑧ 恢复后再同步不会把它又移走", "moved=" + (s5 && s5.moved));
    const L4 = await win.evaluate(() => window.cloudBridge.list());
    ok(L4 && (L4.boards || []).length === 2 && (L4.trash || []).length === 0, "⑧ 云端不存在两份同名副本", "boards=" + ((L4.boards || []).length) + " trash=" + ((L4.trash || []).length));

    /* ── ⑪ 新机器保护：没有"同步过"记录的机器，绝不能把云端独有板当成"本地已删" ──
       退出登录会连配置文件一起删（syncedIds 随之清空）⇒ 等价于"一台干净的新机器"。
       此时用空本地集合同步，moved 必须是 0，否则用户第一次在新电脑上登录就会把云端清空。 */
    await win.evaluate(async () => { await window.cloudBridge.logout({ clearSession: false }); });
    const resave = await win.evaluate(async (a) => {
      const r = await window.cloudBridge.save({ url: a.url, user: a.user, pass: a.pass });
      if (!r || !r.ok) return r;
      return await window.cloudBridge.sync({ boards: [] });
    }, { url: DAV, user: USER, pass: PASS });
    const L5 = await win.evaluate(() => window.cloudBridge.list());
    ok(resave && resave.ok && resave.moved === 0, "⑥ 新机器（没有同步记录）同步空本地集合 → 云端一块都不动", "moved=" + (resave && resave.moved));
    ok(L5 && (L5.boards || []).length === 2, "⑥ 云端 2 块仍然完好", "boards=" + ((L5.boards || []).length));

    ok(errs.length === 0, "⑨ 全程无页面异常", errs.slice(0, 2).join(" | ") || "0");

    console.log("\n云端 WebDAV 备份：PASS " + pass + " / FAIL " + fail);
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
