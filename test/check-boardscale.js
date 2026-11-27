/* check-boardscale.js —— 1.4.113：画板数量增长时的三条硬约束
   用户问：「会不会随着画板越来越多而卡」。三条 O(N)/O(N×M) 路径是本版要钉住的：
     A 启动读取【不许】getAll 整库（旧实现把整个库的 JSON 字符串一次读进内存，
       160k 对象实测 57.6MB；必须分页读，任何时刻只多留一页）
     B 保存【不许】遍历全部板的全部对象（旧实现每 1.5s 自动保存都对全库跑
       ensureImageKeys：40 板×400 笔 1ms / 400 板×2000 笔 57ms —— 板越多写字越顿）
     C 画廊卡片【不许】让屏幕外的卡参与布局/绘制/图片解码
   红线：
     · A 分页不许丢板、不许跳过坏记录/已删除记录；
     · B 兜底还在（`_sigAllDirty` 时必须扫全库，否则迁移/恢复的图会丢 idbKey）；
     · C 不许"为了快少建卡"——卡片总数必须等于板数+1（新建占位）。
   用法：node verify/check-boardscale.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9924);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-bscale-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  let browser;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);

    const N = 30, M = 200;

    /* ================= A：启动读取分页 ================= */
    const A = await win.evaluate(async ({ N, M }) => {
      const bakP = idbPageRecs, bakC = idbCount, bakA = idbAllRecs;
      const mkRec = (i, updated) => {
        const objs = [];
        for (let k = 0; k < M; k++) objs.push({ type: "stroke", points: [{ x: 1, y: k, p: .5 }, { x: 9, y: k, p: .5 }], width: 2, color: "#111", opacity: 1, z: k });
        return { id: "bs" + i, json: JSON.stringify({ id: "bs" + i, name: "板" + i, updated, objs }) };
      };
      const recs = [];
      for (let i = 0; i < N; i++) recs.push(mkRec(i, 1000 + i));
      recs.push({ id: "bad", json: "{不是 json" });
      recs.push({ id: "del", json: mkRec(99, 5).json, deleted: true });

      let getAllCalls = 0, pageCalls = 0, maxPage = 0, totalSeen = 0;
      idbAllRecs = async () => { getAllCalls++; return recs; };
      idbCount = async () => recs.length;
      idbPageRecs = async (store, after, limit) => {
        pageCalls++;
        const from = (after == null) ? 0 : recs.findIndex(r => r.id === after) + 1;
        const page = recs.slice(from, from + limit);
        maxPage = Math.max(maxPage, page.length);
        totalSeen += page.length;
        return { recs: page, last: page.length ? page[page.length - 1].id : null };
      };
      const prog = [];
      const list = await loadBoardsFromIdb((d, a) => prog.push([d, a]));
      idbPageRecs = bakP; idbCount = bakC; idbAllRecs = bakA;
      let mono = true;
      for (let i = 1; i < prog.length; i++) if (prog[i][0] < prog[i - 1][0]) mono = false;
      const objsOk = list.every(b => (b.objs || []).length === M);
      return {
        n: list.length, getAllCalls, pageCalls, maxPage, totalSeen, recsN: recs.length,
        mono, lastProg: prog.length ? prog[prog.length - 1] : null, objsOk,
        pageSize: (typeof IDB_READ_PAGE !== "undefined") ? IDB_READ_PAGE : 0,
      };
    }, { N, M });

    ok(A.getAllCalls === 0, "A① 启动读取不再走 getAll（整库 JSON 一次性进内存）", "getAll 调用 " + A.getAllCalls + " 次");
    ok(A.pageCalls >= Math.ceil(A.recsN / (A.pageSize || 8)), "A② 读取被分页（每页 ≤ " + (A.pageSize || 8) + " 条）", A.pageCalls + " 页 / 共 " + A.recsN + " 条");
    ok(A.maxPage <= (A.pageSize || 8), "A③ 单页条数不超上限（分页真的生效，不是一次拿完）", "maxPage=" + A.maxPage);
    ok(A.n === N && A.objsOk, "A④ 分页不丢板：坏 json / 已删除记录被跳过、其余完整", A.n + " 块 / 对象数对=" + A.objsOk);
    ok(A.mono && A.lastProg && A.lastProg[0] === A.recsN && A.lastProg[1] === A.recsN, "A⑤ 进度单调且末次 = 总条数", JSON.stringify(A.lastProg));

    /* ================= B：保存只扫脏板 ================= */
    const B = await win.evaluate(async ({ N, M }) => {
      const mkObjs = m => { const a = []; for (let k = 0; k < m; k++) a.push({ type: "stroke", points: [{ x: 1, y: k, p: .5 }, { x: 9, y: k, p: .5 }], width: 2, color: "#111", opacity: 1, z: k }); return a; };
      const boards = [];
      /* 图不用 dataUrl（本组只关心"扫了多少对象"），但保留 image 类型走同一条遍历分支 */
      for (let i = 0; i < N; i++) boards.push({ id: "bsv" + i, name: "板" + i, updated: 2000 + i, objs: mkObjs(M), thumb: "data:," });

      const bakBoards = S.boards, bakObjs = S.objs, bakDirty = _sigAllDirty;
      const bakPut = idbPutRec, bakEIK = ensureImageKeys;

      /* 当前板挂一块"活对象"，与真实场景一致（新落笔只在这里） */
      const curObjs = mkObjs(M);
      S.boards = boards; S.objs = curObjs;
      _sigAllDirty = false;
      for (const b of S.boards) _boardSigCache[b.id] = boardSigOf(b);

      let scanObjs = -1, scanBoards = -1, puts = [];
      ensureImageKeys = function (list) {
        scanBoards = list.length;
        scanObjs = list.reduce((s, b) => s + ((b && b.objs) ? b.objs.length : 0), 0);
        return bakEIK(list);
      };
      idbPutRec = async function (store, rec) { puts.push(store + ":" + (rec && rec.id || "")); return bakPut(store, rec); };

      /* ① 无脏板 */
      await persistBoardsIdb();
      const clean = { scanObjs, scanBoards, boardsPut: puts.filter(x => x.startsWith(IDB_BOARDS + ":")).length };

      /* ② 一块变脏 */
      boards[3].updated = Date.now(); boards[3].name = "改名";
      scanObjs = -1; scanBoards = -1; puts = [];
      await persistBoardsIdb();
      const one = { scanObjs, scanBoards, boardsPut: puts.filter(x => x.startsWith(IDB_BOARDS + ":")).length };

      /* ③ 兜底：_sigAllDirty 必须扫全库 */
      _sigAllDirty = true;
      scanObjs = -1; scanBoards = -1; puts = [];
      await persistBoardsIdb();
      const all = { scanObjs, scanBoards, boardsPut: puts.filter(x => x.startsWith(IDB_BOARDS + ":")).length };

      idbPutRec = bakPut; ensureImageKeys = bakEIK;
      S.boards = bakBoards; S.objs = bakObjs; _sigAllDirty = bakDirty;
      return { N, M, full: N * M, clean, one, all };
    }, { N, M });

    /* 无脏板时：只该扫当前活对象那一份（M），不该是 N×M */
    ok(B.clean.scanObjs <= B.M + 1, "B① 无改动时保存不遍历全库（只扫当前活对象）", B.clean.scanObjs + " 对象 / 全库 " + B.full);
    ok(B.clean.scanBoards <= 1, "B② 扫描集只含当前板壳", B.clean.scanBoards + " 个板");
    ok(B.clean.boardsPut === 0, "B③ 没有脏板就不写任何板（只写索引）", "写板 " + B.clean.boardsPut + " 次");
    ok(B.one.scanObjs <= B.M * 2 + 1 && B.one.boardsPut === 1, "B④ 一块变脏只扫 2 份（脏板 + 当前活对象）、只写 1 块",
      "扫 " + B.one.scanObjs + " 对象 / 写 " + B.one.boardsPut + " 块");
    ok(B.all.scanObjs >= B.full, "B⑤ 兜底还在：_sigAllDirty 时扫全库（迁移/恢复不丢 idbKey）", B.all.scanObjs + " ≥ " + B.full);

    /* ================= C：画廊卡片 ================= */
    const C = await win.evaluate(({ N, M }) => {
      const bakBoards = S.boards, bakPage = S.page, bakSearch = S.galSearch, bakCat = S.galCat;
      const boards = [];
      for (let i = 0; i < N; i++) boards.push({ id: "bg" + i, name: "板" + i, updated: 3000 + i, objs: [], thumb: "data:image/png;base64,AA" });
      S.boards = boards; S.galSearch = ""; S.galCat = ""; S.page = "list";
      try { $("#page-list").style.display = "flex"; } catch (e) { }
      renderBoards();
      const g = document.getElementById("board-grid");
      const cards = g.querySelectorAll(".board-card");
      const first = cards[0];
      const cs = first ? getComputedStyle(first) : null;
      const im = g.querySelector(".board-card img");
      const r = {
        cards: cards.length, boards: boards.length,
        newCards: g.querySelectorAll(".new-card").length,
        cv: cs ? cs.contentVisibility : "none",
        cis: cs ? (cs.containIntrinsicSize || "") : "",
        loading: im ? im.getAttribute("loading") : "",
        decoding: im ? im.getAttribute("decoding") : "",
      };
      S.boards = bakBoards; S.page = bakPage; S.galSearch = bakSearch; S.galCat = bakCat;
      try { renderBoards(); } catch (e) { }
      return r;
    }, { N, M });

    ok(C.cards === C.boards && C.newCards === 1, "C① 卡片全部建出（板卡 N 张 + 新建占位 1 个），没有为省性能少建",
      C.cards + " 张卡 + " + C.newCards + " 个占位 / 共 " + C.boards + " 块板");
    ok(C.cv === "auto", "C② 卡片启用 content-visibility:auto（屏幕外跳过布局/绘制）", C.cv);
    ok(!!C.cis, "C③ 有 contain-intrinsic-size 占位（否则跳过时高度塌成 0、滚动条乱跳）", C.cis);
    ok(C.loading === "lazy" && C.decoding === "async", "C④ 缩略图懒解码（屏幕外的 dataURL 不进解码队列）", C.loading + " / " + C.decoding);

    console.log("  ---");
    console.log("  合计 " + pass + " PASS / " + fail + " FAIL");
  } catch (e) {
    console.error("脚本异常:", e && e.message);
    fail++;
  } finally {
    try { if (browser) await browser.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
  process.exit(fail ? 1 : 0);
})();
