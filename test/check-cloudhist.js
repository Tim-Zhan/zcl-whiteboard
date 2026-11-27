/* check-cloudhist.js —— 版本历史 / 设置同步 / 冲突副本 / 写后校验 / 空间守卫（1.4.137）

   这一批四个能力都靠同一个前提："网盘只有文件读写，没有服务端逻辑"。所以每条判据
   都必须是**端到端真的在 mock WebDAV 上跑出来的**，不能只看函数返回值。

   判据：
     ① 首次同步后 manifest 每条带 dev（设备短名）
     ② 改动后再同步 → 云端旧版被归档到 versions/<id>/，报告 vers=1
     ③ 版本文件名 = 被覆盖那一版的 updated（可读、可排序）
     ④ 版本列表按时间降序、能取回旧内容（取回的就是旧版本，不是当前版）
     ⑤ 保留上限：连续 5 次改动 + WB_VER_KEEP=3 → 目录里最多 3 份
     ⑥ 版本弹层能打开且列出条目（渲染端真渲染，不是只有 IPC）
     ⑦ 画廊右键菜单有"版本历史"入口
     ⑧ 设置随同步上传：settings/prefs.json 存在且 cloud-list 能读回
     ⑨ 设置恢复：clApplyPrefs 写回 localStorage 且主题立即生效
     ⑩ 冲突副本：云端 updated 更新且内容不同 → 本地这份进 conflicts/，云端不动
     ⑪ 冲突副本能被列出并下载成新板（不覆盖原板）
     ⑫ 写后校验：服务端静默截断 → 该块判失败（size-mismatch），不计入上传数
     ⑬ 空间守卫：剩余空间装不下 → 只传最近的几块，报告 quotaSkipped>0
     ⑭ 探不到配额时不做任何拦截（unknown 必须放行）
     ⑮ 全程无页面异常

   用法：node verify/check-cloudhist.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os"), fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9873);
const UD = path.join(os.tmpdir(), "wbv-cloudhist-" + process.pid + "-" + Date.now());
const SHOTS = path.join(BUILD, "_shots");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const USER = "13800000000", PASS = "app-pass-123456";
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log("  PASS " + name + (detail ? "  [" + detail + "]" : "")); }
  else { fail++; console.log("  FAIL " + name + (detail ? "  [" + detail + "]" : "")); }
}

/* 板内容要足够大，才能让"空间守卫"的阈值判断有实际意义（几百字节的板怎么算都装得下）。
   ⚠ tag 必须放进 JSON **内部** —— 早先图省事在 JSON.stringify 之后追加 `/*v1*\/`，
   于是"下载冲突副本"那一步 JSON.parse 直接失败（端到端链路里存的就是这份文本）。
   这是测试数据把自己坑了，不是产品问题；但正好说明判据必须走到 parse 之后。 */
function board(id, name, updated, tag) {
  const objs = [];
  for (let i = 0; i < 120; i++) objs.push({ type: "stroke", w: 3, color: "#111", points: [{ x: i, y: i }, { x: i + 3, y: i + 30 }] });
  const body = { id, name, updated, tag: String(tag || ""), objs };
  return { id, name, updated, cat: "", catName: "", json: JSON.stringify(body), thumb: PNG };
}

async function startMock(env) {
  const p = spawn(process.execPath, [path.join(__dirname, "_mock-webdav.js"), "0"], {
    stdio: ["ignore", "pipe", "pipe"], env: Object.assign({}, process.env, env || {})
  });
  const port = await new Promise((res) => {
    let buf = "";
    const t = setTimeout(() => res(0), 8000);
    p.stdout.on("data", (d) => { buf += String(d); const m = /READY (\d+)/.exec(buf); if (m) { clearTimeout(t); res(Number(m[1])); } });
  });
  return { proc: p, port };
}

(async () => {
  fs.mkdirSync(UD, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });

  const mocks = [];
  const A = await startMock({});
  mocks.push(A.proc);
  A.proc.stderr.on("data", (d) => process.stdout.write("  [mockA] " + String(d)));
  if (!A.port) { console.log("mock WebDAV 起不来"); process.exitCode = 1; return; }
  const DAV = `http://127.0.0.1:${A.port}/webdav`;
  console.log("mock WebDAV A: " + DAV);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  /* WB_VER_GAP_MS=0：把"6 小时最多归档一份"的节流关掉，几秒内就能验证归档与淘汰。
     WB_VER_KEEP=3：把保留 8 份缩到 3，同样是为了几秒内跑完淘汰路径。 */
  env.WB_VER_GAP_MS = "0";
  env.WB_VER_KEEP = "3";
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
    await sleep(3500);

    const saved = await win.evaluate(async (a) =>
      await window.cloudBridge.save({ url: a.url, user: a.user, pass: a.pass, account: "测试账号", avatar: "" }),
      { url: DAV, user: USER, pass: PASS });
    ok(!!(saved && saved.ok && saved.connected), "⓪ 连上 mock WebDAV", JSON.stringify(saved && saved.err));
    const stDiag = await win.evaluate(() => window.cloudBridge.state());
    console.log("  [knobs] verKeep=" + stDiag.verKeep + " verGapMs=" + stDiag.verGapMs);

    /* ── ①②③ 首次同步 + 归档 ── */
    const b1 = board("h1", "历史测试板", 1000, "v1");
    const s1 = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [b1] });
    ok(s1 && s1.ok && s1.up === 1, "① 首次同步上传成功", "up=" + (s1 && s1.up));

    let ls = await win.evaluate(() => window.cloudBridge.list());
    const m1 = ((ls && ls.boards) || []).find((b) => b.id === "h1");
    ok(!!(m1 && m1.dev && String(m1.dev).length > 0), "① manifest 记下设备短名（画廊可显示「谁改的」）", "dev=" + (m1 && m1.dev));

    const b1v2 = board("h1", "历史测试板", 2000, "v2");
    const s2 = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [b1v2] });
    ok(s2 && s2.ok && s2.up === 1 && s2.vers === 1, "② 覆盖前把云端旧版归档（不重传旧内容）", "up=" + (s2 && s2.up) + " vers=" + (s2 && s2.vers));

    let vs = await win.evaluate(() => window.cloudBridge.versions({ id: "h1" }));
    const v1 = (vs && vs.items) || [];
    ok(v1.length === 1 && /^1000\.json$/.test(v1[0].name), "③ 版本名 = 被覆盖那一版的 updated", "name=" + (v1[0] && v1[0].name));

    /* 诊断：把云端 manifest 原样打出来 —— "后续归档不再发生"必须靠它区分
       "manifest 没写进去" 还是 "节流真的生效了"。 */
    try {
      const auth = "Basic " + Buffer.from(USER + ":" + PASS).toString("base64");
      const mr = await fetch(`${DAV}/ZCL-Whiteboard-Backup/manifest.json`, { headers: { Authorization: auth } });
      const mt = await mr.text();
      console.log("  [manifest] " + mt.slice(0, 400));
    } catch (e) { console.log("  [manifest] 读失败 " + e.message); }

    /* ── ④ 取回旧版本 ── */
    const oldF = await win.evaluate(async (v) => await window.cloudBridge.fetch({ id: "h1", ver: v }), "1000.json");
    ok(!!(oldF && oldF.ok && /"tag":"v1"/.test(oldF.json) && !/v2/.test(oldF.json)), "④ 取回的是旧内容（不是当前版）", "bytes=" + (oldF && oldF.bytes));

    const curF = await win.evaluate(async () => await window.cloudBridge.fetch({ id: "h1" }));
    ok(!!(curF && curF.ok && /v2/.test(curF.json)), "④ 当前版仍是新的（归档没有动 boards/）", "bytes=" + (curF && curF.bytes));

    /* ── ⑤ 归档 + 保留上限 ── */
    const trace = [];
    for (let i = 3; i <= 6; i++) {
      const bb = board("h1", "历史测试板", i * 1000, "v" + i);
      const rr = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [bb] });
      trace.push(i + ":up=" + (rr && rr.up) + ",vers=" + (rr && rr.vers) + ",fail=" + (((rr && rr.failed) || []).map((f) => f.err).join("|") || "-"));
    }
    vs = await win.evaluate(() => window.cloudBridge.versions({ id: "h1" }));
    const vAll = (vs && vs.items) || [];
    ok(vAll.length === 3, "⑤ 超过 WB_VER_KEEP(3) 的老版本被淘汰", "count=" + vAll.length + " names=" + vAll.map((x) => x.name).join(",") + " ｜ " + trace.join(" ; "));
    ok(vAll.length >= 2 && Number(vAll[0].ts) > Number(vAll[vAll.length - 1].ts), "⑤ 版本列表按时间降序", vAll.map((x) => x.name).join(","));

    /* ── ⑥⑦ 渲染端：版本弹层 + 菜单入口 ── */
    const hasMenu = await win.evaluate(() => !!document.querySelector('#board-ctx .mi[data-a="b-versions"]'));
    ok(hasMenu, "⑦ 画廊右键菜单里有「版本历史…」");

    await win.evaluate(async () => { await clOpenVersions("h1", "历史测试板"); });
    await sleep(600);
    const dlg = await win.evaluate(() => {
      const m = document.querySelector("#modal-clver");
      const rows = document.querySelectorAll("#cl-ver-list .cl-tr").length;
      const btn = document.querySelector("#cl-ver-list [data-clver]");
      return { show: !!(m && m.classList.contains("show")), rows, btn: !!btn, id: (document.querySelector("#cl-ver-list") || {}).dataset ? document.querySelector("#cl-ver-list").dataset.id : "" };
    });
    ok(dlg.show && dlg.rows >= 2 && dlg.btn, "⑥ 版本弹层打开并列出条目", "rows=" + dlg.rows);
    ok(dlg.id === "h1", "⑥ 弹层记住了是哪块板（恢复时不会串板）", "id=" + dlg.id);
    await win.evaluate(() => document.querySelector("#modal-clver").classList.remove("show"));

    /* ── ⑧ 设置同步 ── */
    const prefs = {
      "wbc.theme.v1": "light",
      "wbc.penprefs.v1": JSON.stringify({ color: "#123456", width: 5, glx: true }),
      "wbc.ui.toolbarleft": "1"
    };
    const sp = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [board("h1", "历史测试板", 7000, "v7")], prefs });
    ok(sp && sp.ok && sp.prefs === true, "⑧ 设置随同步一起上传", "prefs=" + (sp && sp.prefs));

    ls = await win.evaluate(() => window.cloudBridge.list());
    const rp = ls && ls.prefs;
    ok(!!(rp && rp.data && rp.data["wbc.theme.v1"] === "light" && rp.dev), "⑧ cloud-list 能读回云端设置（含来源设备）", "dev=" + (rp && rp.dev) + " keys=" + (rp && rp.keys));

    /* ── ⑨ 设置恢复：写回 + 主题立即生效 ── */
    const applied = await win.evaluate((d) => {
      localStorage.setItem("wbc.theme.v1", "dark");
      const n = clApplyPrefs(d);
      return { n, theme: localStorage.getItem("wbc.theme.v1"), attr: document.documentElement.getAttribute("data-theme"), pen: localStorage.getItem("wbc.penprefs.v1") };
    }, rp.data);
    ok(applied.n === 3 && applied.theme === "light" && applied.attr === "light", "⑨ 恢复设置：写回 localStorage 且主题立即生效", "n=" + applied.n + " theme=" + applied.theme);
    const penObj = JSON.parse(applied.pen || "{}");
    ok(penObj.color === "#123456" && penObj.width === 5, "⑨ 笔具偏好也回来了", "color=" + penObj.color);

    /* ── ⑩⑪ 冲突副本 ── */
    /* 本地这份 updated 更旧（4000）但内容不同 —— 云端 7000 更新。
       旧逻辑会静默跳过，本地改动永远丢；现在应另存冲突副本且云端不动。 */
    const bc = board("h1", "历史测试板", 4000, "LOCALCONFLICT");
    const sc = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [bc] });
    ok(sc && sc.ok && sc.conflicts === 1, "⑩ 云端更新且内容不同 → 生成冲突副本", "conflicts=" + (sc && sc.conflicts));

    const cf = await win.evaluate(() => window.cloudBridge.conflicts());
    const cItems = (cf && cf.items) || [];
    ok(cItems.length >= 1 && cItems[0].board.indexOf("历史测试板") >= 0, "⑩ 冲突副本文件名带板名（网盘网页端也认得出）", cItems[0] && cItems[0].name);

    const curAfter = await win.evaluate(async () => await window.cloudBridge.fetch({ id: "h1" }));
    ok(!!(curAfter && /v7/.test(curAfter.json) && !/LOCALCONFLICT/.test(curAfter.json)), "⑩ 云端那份保持不动（冲突不覆盖）");

    const dl = await win.evaluate(async () => {
      CL.conflicts = (await window.cloudBridge.conflicts()).items || [];
      const before = S.boards.length;
      const fname = (CL.conflicts[0] || {}).name;
      await clDownloadConflict(fname);
      return { before, after: S.boards.length, last: (S.boards[S.boards.length - 1] || {}).name || "", fname, has: !!(CL.conflicts[0]) };
    });
    ok(dl.after === dl.before + 1 && /冲突副本/.test(dl.last), "⑪ 下载冲突副本 = 新增一块板（不覆盖原板）", JSON.stringify(dl));

    /* ── ⑫ 写后校验（另一个 mock：PUT 只落一半字节） ── */
    const B = await startMock({ MOCK_DAV_TRUNCATE: "1" });
    mocks.push(B.proc);
    if (B.port) {
      const DAVB = `http://127.0.0.1:${B.port}/webdav`;
      await win.evaluate(async (a) => await window.cloudBridge.save({ url: a.url, user: a.user, pass: a.pass }), { url: DAVB, user: USER, pass: PASS });
      const bt = board("trunc1", "截断测试", 1000, "half");
      const st = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [bt] });
      const failed = (st && st.failed) || [];
      ok(!!(st && st.ok && st.up === 0 && failed.some((f) => f.err === "size-mismatch")),
        "⑫ 服务端静默截断 → 写后校验判失败（坏文件不会躺在云端）",
        "up=" + (st && st.up) + " err=" + failed.map((f) => f.err).join(","));
    } else ok(false, "⑫ 截断 mock 起不来");

    /* ── ⑬ 空间守卫（第三个 mock：剩余 12000 字节） ── */
    const C = await startMock({ MOCK_DAV_QUOTA: "12000" });
    mocks.push(C.proc);
    if (C.port) {
      const DAVC = `http://127.0.0.1:${C.port}/webdav`;
      await win.evaluate(async (a) => await window.cloudBridge.save({ url: a.url, user: a.user, pass: a.pass }), { url: DAVC, user: USER, pass: PASS });
      const q1 = board("q1", "配额甲", 1000, "a");
      const q2 = board("q2", "配额乙", 2000, "b");
      const sq = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [q1, q2] });
      ok(!!(sq && sq.ok && sq.quotaSkipped >= 1 && sq.up <= 1),
        "⑬ 空间不足 → 只传最近的几块，明确回报跳过数",
        "up=" + (sq && sq.up) + " skipped=" + (sq && sq.quotaSkipped) + " avail=" + (sq && sq.quota && sq.quota.avail));
    } else ok(false, "⑬ 配额 mock 起不来");

    /* ── ⑭ 探不到配额必须放行 ── */
    await win.evaluate(async (a) => await window.cloudBridge.save({ url: a.url, user: a.user, pass: a.pass }), { url: DAV, user: USER, pass: PASS });
    const z1 = board("z1", "无配额服务器", 1000, "z");
    const sz = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [z1] });
    ok(!!(sz && sz.ok && sz.up === 1 && !sz.quotaSkipped), "⑭ 服务器不报配额 → 一律放行，不误拦", "up=" + (sz && sz.up));

    /* ── ⑮ 无异常 ── */
    const realErrs = errs.filter((e) => !/ResizeObserver|Script error/i.test(e));
    ok(realErrs.length === 0, "⑮ 全程无页面异常", realErrs.slice(0, 2).join(" | "));

    try { await win.screenshot({ path: path.join(SHOTS, "g137-cloudhist.png") }); } catch (e) { }
  } catch (e) {
    fail++;
    console.log("  FAIL 执行异常：" + ((e && e.stack) || e));
  } finally {
    try { proc.kill(); } catch (e) { }
    for (const p of mocks) { try { p.kill(); } catch (e) { } }
    await sleep(300);
    console.log("\n结果：" + pass + " PASS / " + fail + " FAIL");
    process.exitCode = fail ? 1 : 0;
  }
})();
