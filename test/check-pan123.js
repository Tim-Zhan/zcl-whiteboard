/* check-pan123.js —— 123 云盘「网页端接口」后端：签名 + 上传 + 下载 + 回收站 + 增量（1.4.119 新增）
   为什么要有这套：123 的 WebDAV 是 VIP 专属，用户要求"登录后自动传/自动读"，
   于是改成复用登录窗口的真实令牌去调网页端接口。这条链路有三处"错了不会报错、
   只会全线鉴权失败"的地方，必须单独钉住：

     ① auth-key 签名 —— 东八区时间查表后取 CRC32。表顺序/时区错一位就全废。
        用 CRC32 已知向量 "123456789" → 3421780262 卡住 CRC 本身，
        再由 mock 用**另一套 CRC 实现**（zlib.crc32）独立重算，两边必须一致。
     ② AWS SigV4 —— 123 的 S3 直传要用。用 AWS 官方 get-vanilla 用例的签名卡住。
     ③ 三步上传 —— upload_request → PUT → upload_complete，任何一步没接上，
        云端只会留下一个 0 字节的"幽灵文件"。

   其余行为跟 check-clouddav 对齐（同一套上层同步逻辑，只是换了传输层）：
     增量零重传 / 只传变过的 / 本地删→云端回收站 / 恢复 / 新机器不清空云端。

   用法：node verify/check-pan123.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os"), fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9861);
const UD = path.join(os.tmpdir(), "wbv-pan-" + process.pid + "-" + Date.now());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TOKEN = "test-token";
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log("  PASS " + name + (detail ? "  [" + detail + "]" : "")); }
  else { fail++; console.log("  FAIL " + name + (detail ? "  [" + detail + "]" : "")); }
}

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

  const mock = spawn(process.execPath, [path.join(__dirname, "_mock-123.js")], { stdio: ["ignore", "pipe", "pipe"] });
  let mockPort = 0;
  mock.stderr.on("data", (d) => console.log("mock-err: " + String(d).trim()));
  mockPort = await new Promise((res) => {
    let buf = "";
    const t = setTimeout(() => res(0), 8000);
    mock.stdout.on("data", (d) => {
      buf += String(d);
      const m = /READY (\d+)/.exec(buf);
      if (m) { clearTimeout(t); res(Number(m[1])); }
    });
  });
  if (!mockPort) { console.log("mock 123 起不来"); process.exitCode = 1; mock.kill(); return; }
  const BASE = "http://127.0.0.1:" + mockPort;
  console.log("mock 123: " + BASE);

  const env = { ...process.env, WB_PAN_BASE: BASE };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
  const errs = [];

  const dump = async () => (await (await fetch(BASE + "/__dump")).json()).data;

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

    ok(!!(await win.evaluate(() => !!(window.cloudBridge && window.cloudBridge.save))), "⓪ preload 暴露了 cloudBridge");

    /* ── ⓪ 算法自检：跟外部已知答案比，不看自己跟自己对 ── */
    const st = await win.evaluate(() => window.cloudBridge.selftest());
    ok(st && st.crc === "3421780262", "⓪ CRC32 命中已知向量（\"123456789\" → 3421780262）", st && st.crc);
    ok(st && st.sigv4 === "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
      "⓪ SigV4 命中 AWS 官方 get-vanilla 用例", st && String(st.sigv4).slice(0, 24) + "…");
    /* 1.4.121 自动续期：有效期解析错不会有任何报错，只会"永远不续" —— 必须单独钉 */
    ok(st && st.jwt && st.jwt.sec === 1893456000 && st.jwt.ms === 1893456000 && st.jwt.bad === 0,
      "⓪ 令牌到期时间解析（秒 / 毫秒 / 垃圾串）", st && JSON.stringify(st.jwt));
    ok(st && /^\d+=\d+-\d+-\d+$/.test(String(st.sign)), "⓪ auth-key 形状正确（<时间签名>=<ts>-<rnd>-<数据签名>）", st && st.sign);

    /* ── ① 令牌错：必须明确报 auth，不能笼统失败 ── */
    const bad = await win.evaluate(async () => await window.cloudBridge.save({ kind: "pan", token: "wrong-token" }));
    ok(bad && bad.ok === false && bad.err === "auth", "① 令牌错 → 明确报 auth", JSON.stringify(bad && bad.err));

    /* ── ② 令牌对：连上 + 建好目录骨架 ── */
    const good = await win.evaluate(async (t) => await window.cloudBridge.save({ kind: "pan", token: t }), TOKEN);
    ok(good && good.ok && good.connected && good.kind === "pan", "① 正确令牌 → 已连接（后端识别为 pan）", "kind=" + (good && good.kind) + " ready=" + (good && good.ready));
    const d0 = await dump();
    const dirs = d0.files.filter((f) => f.type === 1).map((f) => f.name).sort();
    ok(dirs.includes("ZCL-Whiteboard-Backup") && dirs.includes("boards") && dirs.includes("thumbs") && dirs.includes("deleted"),
      "① 云端自动建好目录骨架（ZCL-Whiteboard-Backup / boards / thumbs / deleted）", dirs.join(","));

    const st0 = await win.evaluate(() => window.cloudBridge.state());
    ok(st0 && st0.connected && !st0.token && !st0.pass, "① 渲染进程拿不到令牌明文（只有 hasToken）", "hasToken=" + (st0 && st0.hasToken));

    /* ── ③ 首次同步 ── */
    const b1 = board("panb1", "英语第一课", 1000);
    const b2 = board("panb2", "数学草稿", 1000);
    const s1 = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [b1, b2] });
    ok(s1 && s1.ok && s1.up === 2, "② 首次同步：2 块全部上传", "up=" + (s1 && s1.up) + " fail=" + JSON.stringify((s1 && s1.failed) || []));

    /* 云端真身：不只是"接口说成功"，要看文件真的落地且不是 0 字节 */
    const d1 = await dump();
    const uploaded = d1.files.filter((f) => /^panb\d\.json$/.test(f.name));
    ok(uploaded.length === 2 && uploaded.every((f) => f.done && f.size > 0),
      "② 云端 boards/ 里真的有两个非空文件（不是幽灵文件）", uploaded.map((f) => f.name + ":" + f.size).join(","));

    /* ── ④ 重复同步：零重传 ── */
    const s2 = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [b1, b2] });
    ok(s2 && s2.ok && s2.up === 0 && s2.skipped === 2, "② 内容没变再同步 → 一块都不重传", "up=" + (s2 && s2.up) + " skip=" + (s2 && s2.skipped));

    /* ── ⑤ 只传变过的那一块 ──
       ⚠ 1.4.124：这里必须是**内容真的变了**（多了一笔）。只把 updated 调大不算改过 ——
       1.4.124 的内容指纹正是用来短路"只刷新时间戳"的，改时间戳还期望重传就自相矛盾了。 */
    const b1b = board("panb1", "英语第一课", 2000);
    b1b.json = JSON.stringify({ id: "panb1", name: "英语第一课", updated: 2000, objs: [{ type: "stroke", points: [] }, { type: "stroke", points: [] }] });
    const s3 = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [b1b, b2] });
    ok(s3 && s3.ok && s3.up === 1 && s3.skipped === 1, "③ 只有改过的那块重传", "up=" + (s3 && s3.up) + " skip=" + (s3 && s3.skipped));

    /* ── ⑥ 列云端 + 缩略图 dataURL ── */
    const L1 = await win.evaluate(() => window.cloudBridge.list());
    ok(L1 && L1.ok && (L1.boards || []).length === 2, "④ 列云端：2 块板", "n=" + ((L1 && L1.boards || []).length));
    ok((L1.boards || []).filter((b) => /^data:image\//.test(b.thumbData || "")).length === 2,
      "④ 缩略图以 dataURL 返回（新机器画廊靠它出图）");
    const named = (L1.boards || []).find((b) => b.id === "panb1");
    ok(named && named.name === "英语第一课", "④ 中文板名原样保留", named && named.name);

    /* ── ⑦ 下载：拿回来的内容必须跟云端一致（走 download_info → 302 → 字节）── */
    const f1 = await win.evaluate(async () => await window.cloudBridge.fetch({ id: "panb1" }));
    ok(f1 && f1.ok && String(f1.json || "").includes("panb1") && f1.bytes > 0, "④ 下载一块板：内容非空且是那块板", "bytes=" + (f1 && f1.bytes));

    /* ── ⑧ 本地删一块 → 云端回收站（move 不是删）── */
    const s4 = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [b2] });
    ok(s4 && s4.ok && s4.moved === 1, "⑤ 本地删掉的板 → 移入云端回收站", "moved=" + (s4 && s4.moved));
    const L2 = await win.evaluate(() => window.cloudBridge.list());
    ok(L2 && (L2.boards || []).length === 1 && (L2.trash || []).length === 1, "⑤ 画廊侧 1 块、回收站 1 块",
      "boards=" + ((L2.boards || []).length) + " trash=" + ((L2.trash || []).length));
    ok((L2.trash[0] || {}).name === "英语第一课", "⑤ 回收站里是那块板", (L2.trash[0] || {}).name);

    /* ── ⑨ 回收站单块下载 + 恢复 ── */
    const f2 = await win.evaluate(async () => await window.cloudBridge.fetch({ id: "panb1", trash: true }));
    ok(f2 && f2.ok && f2.bytes > 0, "⑦ 回收站里的板能单独下载", "bytes=" + (f2 && f2.bytes));
    const r1 = await win.evaluate(async () => await window.cloudBridge.restore({ id: "panb1" }));
    ok(r1 && r1.ok, "⑦ 恢复 → 搬回 boards/（连同 manifest 元数据）", JSON.stringify((r1 && r1.err) || "ok"));
    const L3 = await win.evaluate(() => window.cloudBridge.list());
    ok(L3 && (L3.boards || []).length === 2 && (L3.trash || []).length === 0, "⑦ 恢复后：画廊 2 块、回收站 0 块",
      "boards=" + ((L3.boards || []).length) + " trash=" + ((L3.trash || []).length));

    /* ── ⑩ 恢复后再同步不留副本 ── */
    const s5 = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [b1b, b2] });
    ok(s5 && s5.ok && s5.moved === 0, "⑧ 恢复后再同步不会把它又移走", "moved=" + (s5 && s5.moved));

    /* ── ⑪ S3 直传路径（换一种上传实现，覆盖 AccessKeyId 分支）── */
    await fetch(BASE + "/__mode?m=s3");
    const b1c = board("panb1", "英语第一课", 3000);
    const s6 = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [b1c, b2] });
    const d2 = await dump();
    const s3file = d2.files.find((f) => f.name === "panb1.json");
    ok(s6 && s6.ok && s6.up === 1 && s3file && s3file.done && s3file.size > 0,
      "⑨ 临时密钥分支（AWS SigV4 直传 S3）也能传上去", "up=" + (s6 && s6.up) + " size=" + (s3file && s3file.size));

    /* ── ⑫ 新机器保护 ── */
    await win.evaluate(async () => { await window.cloudBridge.logout({ clearSession: false }); });
    const resave = await win.evaluate(async (t) => {
      const r = await window.cloudBridge.save({ kind: "pan", token: t });
      if (!r || !r.ok) return r;
      return await window.cloudBridge.sync({ boards: [] });
    }, TOKEN);
    const L5 = await win.evaluate(() => window.cloudBridge.list());
    ok(resave && resave.ok && resave.moved === 0, "⑥ 新机器（没有同步记录）同步空集合 → 云端一块都不动", "moved=" + (resave && resave.moved));
    ok(L5 && (L5.boards || []).length === 2, "⑥ 云端 2 块仍然完好", "boards=" + ((L5.boards || []).length));

    /* ── ⑬ 分类表跟着备份（1.4.123）：新机器登录后要能复原分类 ── */
    const CATS = [{ id: "cat_a", name: "数学" }, { id: "cat_b", name: "英语" }];
    const s7 = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [b1c, b2], cats: CATS });
    const d3 = await dump();
    const cf = d3.files.find((f) => f.name === "cats.json");
    ok(s7 && s7.ok && s7.cats === 2 && cf && cf.done && cf.size > 0,
      "⑬ 分类表也上传（settings/cats.json）", "cats=" + (s7 && s7.cats) + " size=" + (cf && cf.size));
    const L6 = await win.evaluate(() => window.cloudBridge.list());
    ok((L6.cats || []).length === 2 && (L6.cats || []).map((c) => c.name).join(",") === "数学,英语",
      "⑬ 云端清单带回分类（渲染进程据此复原 S.cats）", JSON.stringify((L6.cats || []).map((c) => c.name)));
    /* 幂等：分类没变不能反复重写（每次备份都多传一遍文件） */
    const s8 = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [b1c, b2], cats: CATS });
    const d4 = await dump();
    const cf2 = d4.files.find((f) => f.name === "cats.json");
    ok(s8 && s8.ok && cf2 && cf2.size === (cf && cf.size) && cf2.id === (cf && cf.id),
      "⑬ 分类没变 → 不重写（同一个文件、同样大小）", "id=" + (cf2 && cf2.id) + " size=" + (cf2 && cf2.size));

    /* ── ⑭ 1.4.124：画廊三坑（真实事故：重开像新装 / 本地板全变未下载）──
       ① 本地板还没从 IndexedDB 读回来时，云端清单**不许**抢先把整屏画成"☁ 未下载"
          （否则用户看到的是"我的板全被搬到云上了"）；
       ② 换机器后云端记录里的 cat 是**上传那台机器**的分类 id，本机没有同 id，
          必须靠 catName 兜底，否则"分类里看不到云端的板"；
       ③ "☁ 未下载"标记必须让开左上角的分类角标（两者都在 left:6/top:6 会叠在一起）。 */
    const G = await win.evaluate(() => {
      const out = {};
      const localCat = (S.cats || [])[0] || { id: "cat_a", name: "数学" };
      /* 这个用例跑在全新 userData 上，S.cats 可能还没被云端清单灌进来 ——
         先把要用的分类塞进去，否则 renderBoards 开头会把失效的 galCat 重置成"全部"，
         断言就变成"两张都显示"（第一版就是这么假通过的）。 */
      if (!catById(localCat.id)) S.cats.push({ id: localCat.id, name: localCat.name });
      /* 两个"只存在云端"的板：cat 用外来的 id，catName 和本地分类同名 */
      CL.cloudBoards = [
        { id: "cloudonly-1", name: "只有云端的板", updated: 1700000000000, cat: "foreign_cat_id", catName: localCat.name, thumbData: "" },
        { id: "cloudonly-2", name: "另一个", updated: 1700000000000, cat: "", catName: "", thumbData: "" }
      ];
      /* ② 分类视图：选本地那个分类，应能看到 catName 匹配的那张云卡 */
      S.galCat = localCat.id;
      renderBoards();
      out.byCat = document.querySelectorAll("#board-grid .board-card.cloud-only").length;
      /* ③ 未下载标记的位置（读伪元素计算样式） */
      const card = document.querySelector("#board-grid .board-card.cloud-only");
      if (card) {
        const th = card.querySelector(".board-thumb");
        const cs = th ? getComputedStyle(th, "::after") : null;
        out.afterLeft = cs ? cs.left : "?";
        out.afterRight = cs ? cs.right : "?";
        out.thW = th ? th.clientWidth : 0;
      }
      /* ① 本地未就绪 → 一张云卡都不许画 */
      const keep = S.cats; S.cats = keep;
      const savedReady = _boardsReady;
      _boardsReady = false;
      S.galCat = "";
      renderBoards();
      out.beforeReady = document.querySelectorAll("#board-grid .board-card.cloud-only").length;
      _boardsReady = savedReady;
      /* 收尾还原 */
      CL.cloudBoards = []; CL.cloudSig = ""; S.galCat = "";
      renderBoards();
      return out;
    });
    ok(G.byCat === 1, "⑭ 分类视图里能看到云端专有的板（catName 兜底跨机器分类 id）", "cloudCards=" + G.byCat);
    /* left 的 computed 值不是 "auto"（绝对定位会被解析成 used value），所以按"落在右半边"判定：
       right 固定 6px + 起点超过缩略区宽度一半 = 不可能是左上角那个位置。 */
    ok(G.afterRight === "6px" && parseFloat(G.afterLeft) > G.thW * 0.5,
      "⑭ 「☁ 未下载」标记在右上角，不再压住左上角分类角标",
      "left=" + G.afterLeft + " right=" + G.afterRight + " thW=" + G.thW);
    ok(G.beforeReady === 0, "⑭ 本地板没读完时不许把画廊画成「全是未下载」", "cloudCards=" + G.beforeReady);

    /* ── ⑮ 1.4.124：同一块板不许变成两块 / 不许重复下载 ──
       用户问的三件事：
         a. 打开一块板、什么都没改就关掉 —— 自动保存仍会刷新 updated，
            旧逻辑据此把整块重传一遍（几十 MB）。内容指纹应该短路掉这次重传。
         b. 入参里万一出现两块同 id 的板（历史 bug / 导入重复），manifest 不能出现两条。
         c. 云端清单出现两条同 id 时，画廊只能画一张卡（否则"点哪张都下同一块"）。 */
    const dA = await dump();
    const fOld = dA.files.find((f) => f.name === "panb1.json");
    const b1Later = Object.assign({}, b1c, { updated: (Number(b1c.updated) || 0) + 7200000 });
    const s9 = await win.evaluate(async (p) => await window.cloudBridge.sync(p), { boards: [b1Later, b2], cats: CATS });
    const dB = await dump();
    const fNew = dB.files.find((f) => f.name === "panb1.json");
    ok(s9 && s9.ok && (s9.same || 0) >= 1 && fOld && fNew && fNew.id === fOld.id && (s9.up || 0) === 0,
      "⑮ 只刷新了时间戳（内容没变）→ 一个字节都不重传",
      "same=" + (s9 && s9.same) + " up=" + (s9 && s9.up) + " fileId=" + (fNew && fNew.id === (fOld && fOld.id)) + " r=" + JSON.stringify(s9));

    /* 必须把 b1Later 也带上：同步是"全量清单"语义，少给一块会被判成"本地删了"而进回收站 */
    const s10 = await win.evaluate(async (p) => await window.cloudBridge.sync(p),
      { boards: [b1Later, b2, Object.assign({}, b2, { name: "同 id 的第二块" })], cats: CATS });
    const L8 = await win.evaluate(() => window.cloudBridge.list());
    ok((L8.boards || []).filter((b) => b.id === "panb2").length === 1 && (L8.boards || []).length === 2,
      "⑮ 入参同 id 两块 → manifest 只留一条（不会变成两块）",
      "n=" + (L8.boards || []).length + " dup=" + (L8.boards || []).filter((b) => b.id === "panb2").length);

    const D3 = await win.evaluate(() => {
      const keep = CL.cloudBoards;
      CL.cloudBoards = [
        { id: "dupX", name: "重复A", updated: 1, thumbData: "" },
        { id: "dupX", name: "重复B", updated: 1, thumbData: "" }
      ];
      S.galCat = "";
      renderBoards();
      const n = document.querySelectorAll("#board-grid .board-card.cloud-only").length;
      CL.cloudBoards = keep; renderBoards();
      return n;
    });
    ok(D3 === 1, "⑮ 云端清单同 id 两条 → 画廊只画一张卡（不会看起来像重复下载）", "cards=" + D3);

    ok(errs.length === 0, "⑩ 全程无页面异常", errs.slice(0, 2).join(" | ") || "0");

    console.log("\n123 网页端接口备份：PASS " + pass + " / FAIL " + fail);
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
