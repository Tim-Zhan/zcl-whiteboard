/* check-startup.js —— 1.4.101：大板启动 / 打开白板 / 撤销基线 的守门员
   本版改了三处，都在"启动那条路"上，最容易在别的改动里被悄悄改回去：
     ① 启动屏不再固定 420ms 撤掉，改成【板数据就绪】(bootDone) 才撤，只留 6s 兜底；
        `loadBoardsFromIdb` 每 12ms 让一次主线程并报进度（大库 1~3s 的同步解析会卡启动动画）；
     ② 打开大板先上一帧遮罩 (#board-load) 再做同步重活，小板的路径完全不变（不许闪）；
     ③ `loadBoard` 不再同步 pushHist（2500 笔要给每个点建一份克隆，占掉 1/3 载入时间），
        改成记 `_pendingHistSeed = bd.objs`，第一次 commit() 时压进历史当"载入那一刻"。
   红线：
     · 分片不许退化成一次性同步解析（rAF 在加载期间必须还能跑）；
     · 遮罩必须"先上屏再做重活"，做完必须撤（不许卡在屏幕上）；
     · 种子只能被消费一次，且不许泄漏到新板（否则新板第一次撤销回到上一块板）；
     · 打开板后第一次撤销必须回到"刚打开的样子"，第二次就该拒绝（历史里不许有成对重复）。
   用法：node verify/check-startup.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9923);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-startup-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  let browser;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(2800);

    /* ---------- ① 启动屏：等数据就绪、动画真实存在 ---------- */
    const a1 = await win.evaluate(async () => {
      const kf = [];
      const walk = rules => { for (const r of rules) { try { if (r.type === 7) kf.push(r.name); else if (r.cssRules) walk(r.cssRules); } catch (e) { } } };
      for (const sh of document.styleSheets) { try { walk(sh.cssRules); } catch (e) { } }
      /* 1.4.112：显隐从 display 换成 opacity+visibility（display 不可过渡、每次重建合成层）。
         注意：过渡中的 computed 值在加 class 的当帧仍是起点值，必须等过渡走完再量。 */
      const bl = document.getElementById("board-load");
      const rd = el => { const s = getComputedStyle(el); return s.visibility + "/" + Number(s.opacity).toFixed(2); };
      const dflt = bl ? rd(bl) : "none";
      let onVis = "none";
      if (bl) {
        bl.classList.add("on");
        await new Promise(r => setTimeout(r, 220));
        onVis = rd(bl);
        bl.classList.remove("on");
        await new Promise(r => setTimeout(r, 220));
      }
      return {
        bootDone: _bootDone, ready: _boardsReady,
        splashGone: !document.getElementById("splash"),
        kf, dflt, onVis,
        hasTip: !!document.getElementById("splash-tip"),
      };
    });
    ok(a1.splashGone === true, "① 板数据就绪后启动屏已从 DOM 移除（不是靠固定计时）", a1.splashGone);
    ok(a1.bootDone === true && a1.ready === true, "① _boardsReady 与 bootDone 都已置位", a1.ready + " / " + a1.bootDone);
    /* 启动屏：logo 入场 / 文案升起 / 无限滑条；开板遮罩：转圈。任一被删都退回静态白屏或死画面。 */
    ok(["spLogoIn", "spRise", "spGlide"].every(n => a1.kf.includes(n)) && a1.kf.includes("blRing"),
      "① 加载动画的 @keyframes 真实存在（删掉就是静态白屏）", a1.kf.filter(n => /^sp|^bl/.test(n)).join(","));
    ok(a1.dflt === "hidden/0.00" && a1.onVis === "visible/1.00",
      "① #board-load 默认隐藏（opacity+visibility），加 .on 才显示", a1.dflt + " → " + a1.onVis);

    /* ② bootDone 幂等 + 淡出后移除 + 没有启动屏时不抛错 */
    const a2 = await win.evaluate(async () => {
      const sp = document.createElement("div");
      sp.id = "splash";            /* 不写行内 opacity：行内优先级会盖掉 .sp-out，量出来永远是 1 */
      document.body.appendChild(sp);
      _bootDone = false; bootDone(); bootDone();      /* 第二次必须是无操作，不许抛 */
      /* 1.4.112：淡出改走 class（.sp-out{opacity:0}），CSS 过渡才有合成层可用；
         判据 = 机制生效（class）+ 视觉归零（computed opacity），两者缺一都不是"淡出"。 */
      const outed = sp.classList.contains("sp-out");
      await new Promise(r => setTimeout(r, 200));
      const opNum = parseFloat(getComputedStyle(sp).opacity);
      await new Promise(r => setTimeout(r, 160));
      const gone = !document.getElementById("splash");
      bootDone();                                     /* 节点已没了再调一次：不许抛错 */
      _bootDone = true;
      return { outed, opNum, gone, twiceSafe: true };
    });
    ok(a2.outed === true && a2.opNum < 0.1, "② bootDone 把启动屏淡到 opacity 0", "sp-out=" + a2.outed + " op=" + a2.opNum);
    ok(a2.gone === true, "② 280ms 后启动屏节点被移除", a2.gone);
    ok(a2.twiceSafe === true, "② bootDone 幂等、节点缺失时也不抛错", true);

    /* ---------- ③ loadBoardsFromIdb：分片让主线程 + 进度递增 ---------- */
    const a3 = await win.evaluate(async () => {
      /* 1.4.113：读取路径从 idbAllRecs(getAll) 改成 idbPageRecs(分页游标)+idbCount。
         两个都要 stub —— 只 stub getAll 那条已经没人调了，会去读真实（空）库。 */
      const bak = idbAllRecs, bakP = idbPageRecs, bakC = idbCount;
      /* 40 块板 × 300 笔：约 6MB JSON，正是"大库同步解析会卡住启动屏"的量级 */
      const mkRec = (i, updated) => {
        const objs = [];
        for (let k = 0; k < 300; k++) {
          const pts = [];
          for (let j = 0; j < 8; j++) pts.push({ x: 10 + j * 3, y: 20 + k, p: 0.5 });
          objs.push({ type: "stroke", points: pts, width: 2, color: "#111", opacity: 1, z: k });
        }
        return { id: "b" + i, json: JSON.stringify({ id: "b" + i, name: "板" + i, updated, objs }) };
      };
      const recs = [];
      for (let i = 0; i < 40; i++) recs.push(mkRec(i, 1000 + i));
      recs.push({ id: "bad", json: "{这不是 json" });     /* 坏记录：必须跳过 */
      recs.push({ id: "del", json: mkRec(99, 5).json, deleted: true });  /* 已删除：跳过 */
      idbAllRecs = async () => recs;
      idbCount = async () => recs.length;
      idbPageRecs = async (store, after, limit) => {
        const from = (after == null) ? 0 : recs.findIndex(r => r.id === after) + 1;
        const page = recs.slice(from, from + limit);
        return { recs: page, last: page.length ? page[page.length - 1].id : null };
      };

      let running = true, ticks = 0;
      (function loop() { ticks++; if (running) requestAnimationFrame(loop); })();
      const prog = [];
      const t0 = performance.now();
      const list = await loadBoardsFromIdb((d, a) => prog.push([d, a]));
      const ms = performance.now() - t0;
      running = false;
      idbAllRecs = bak; idbPageRecs = bakP; idbCount = bakC;
      let mono = true;
      for (let i = 1; i < prog.length; i++) if (prog[i][0] < prog[i - 1][0]) mono = false;
      const sorted = list.every((b, i) => i === 0 || (b.updated || 0) >= (list[i - 1].updated || 0));
      return {
        n: list.length, progN: prog.length, mono, ticks, ms: Math.round(ms),
        last: prog.length ? prog[prog.length - 1] : null, sorted,
        badSkipped: !list.some(b => b.id === "bad" || b.id === "del"),
        objs: list.length ? list[0].objs.length : -1,
      };
    });
    ok(a3.n === 40 && a3.badSkipped === true, "③ 40 块有效板全部解析，坏 json / 已删除记录被跳过", a3.n + " 块");
    ok(a3.objs === 300, "③ 解析出来的对象数与存档一致", a3.objs);
    /* 判据口径（1.4.101 实测教训）：这里**不能**钉"回调次数 / 帧数"的绝对值 ——
       同样的 42 条记录，冷 JIT 解析 ~60ms（让出 4~5 次），
       热身后 19ms（只让出 1 次）⇒ 断言变成"测这台机器有多慢"，随机红。
       真正的不变量只有两条：
         · 至少报过一次【中间】进度（progN>=2）⇒ 解析确实被切过片，不是一次性同步跑完；
         · 期间至少跑过一帧（ticks>=2）⇒ 主线程真的交还给了浏览器（启动动画能继续走）。 */
    ok(a3.progN >= 2 && a3.mono === true, "③ 解析被切片：中途报过进度且 done 单调递增", a3.progN + " 次");
    ok(a3.last && a3.last[0] === a3.last[1] && a3.last[1] === 42, "③ 最后一次进度 = 总条数（含跳过的）", JSON.stringify(a3.last));
    ok(a3.ticks >= 2, "③ 加载期间 rAF 还在跑 ⇒ 主线程真的被让出（不是一次性同步解析）", a3.ticks + " 帧 / " + a3.ms + "ms");
    ok(a3.sorted === true, "③ 返回列表按 updated 升序", true);

    /* ---------- ④ openBoardSmart：小板不闪、大板先上遮罩 ---------- */
    await win.evaluate(() => goCanvas());
    await sleep(300);
    const a4 = await win.evaluate(() => {
      const mkStroke = (y) => {
        const pts = [];
        for (let j = 0; j < 5; j++) pts.push({ x: 40 + j * 8, y, p: 0.5 });
        return { type: "stroke", points: pts, width: 2, color: "#222", opacity: 1, z: y };
      };
      const small = { id: "sm", name: "小板", updated: 2, objs: [] };
      for (let i = 0; i < 5; i++) small.objs.push(mkStroke(100 + i * 10));
      const big = { id: "bg", name: "大板", updated: 3, objs: [] };
      for (let i = 0; i < 700; i++) big.objs.push(mkStroke(50 + (i % 120) * 9));
      S.boards.push(small, big);
      const el = document.getElementById("board-load");

      openBoardSmart("sm");
      const smallOn = el.classList.contains("on");
      const smallN = S.objs.length, smallId = S.boardId;

      openBoardSmart("bg");
      const bigOn = el.classList.contains("on");
      const tip = (document.getElementById("board-load-tip") || {}).textContent || "";
      return { smallOn, smallN, smallId, bigOn, tip, bigN: big.objs.length };
    });
    ok(a4.smallOn === false && a4.smallN === 5 && a4.smallId === "sm", "④ 小板走同步路径：不弹遮罩、内容立刻到位", a4.smallN + " 个对象");
    ok(a4.bigOn === true, "④ 大板在重活开始【之前】就把遮罩挂上了", a4.bigOn);
    ok(a4.tip.includes("700"), "④ 遮罩文案带对象数（用户知道在等什么）", a4.tip);

    await sleep(600);
    const a5 = await win.evaluate(() => {
      const el = document.getElementById("board-load");
      return { on: el.classList.contains("on"), n: S.objs.length, id: S.boardId, seed: _pendingHistSeed };
    });
    ok(a5.on === false && a5.n === 700 && a5.id === "bg", "④ 大板打开后遮罩撤掉、对象完整", a5.n + " 个 / on=" + a5.on);

    /* ---------- ⑤ 撤销基线（_pendingHistSeed）---------- */
    const a6 = await win.evaluate(() => {
      const bd = S.boards.find(b => b.id === "bg");
      const seedIsBoard = _pendingHistSeed === bd.objs;   /* 只记引用、不做克隆（这就是省下来的那 1/3 载入时间）*/
      const histEmpty = S.history.length === 0 && S.histIdx === -1;
      S.objs.push({ type: "stroke", points: [{ x: 1, y: 1, p: 0.5 }, { x: 30, y: 20, p: 0.5 }], width: 2, color: "#222", opacity: 1, z: 99999 });
      bumpScene(); pushHist();
      const afterSeed = _pendingHistSeed;
      const h0 = S.history.length, hIdx = S.histIdx;
      const firstIsSeed = S.history[0] === bd.objs;
      const curN = S.history[hIdx].length;
      undo();
      const backN = S.objs.length;
      undo();                                   /* histIdx 已到 0 → 必须拒绝，不许再变 */
      return { seedIsBoard, histEmpty, afterSeed, h0, hIdx, firstIsSeed, curN, backN, afterN: S.objs.length, idx: S.histIdx };
    });
    ok(a6.seedIsBoard === true && a6.histEmpty === true, "⑤ 载入后不建历史，只记 _pendingHistSeed === bd.objs（免克隆）", a6.seedIsBoard);
    ok(a6.afterSeed === null && a6.h0 === 2 && a6.hIdx === 1, "⑤ 第一次改动把基线压进历史，种子随即清空", "len=" + a6.h0 + " idx=" + a6.hIdx);
    ok(a6.firstIsSeed === true && a6.curN === 701, "⑤ 历史 = [载入时, 改动后]，且首条就是那块存档数组", a6.curN + " 个对象");
    ok(a6.backN === 700, "⑤ 第一次撤销回到「刚打开的样子」", "701 → " + a6.backN);
    ok(a6.afterN === 700 && a6.idx === 0, "⑤ 再撤销被拒绝（历史里没有成对的重复项）", "idx=" + a6.idx + " n=" + a6.afterN);

    /* ---------- ⑥ 种子不许泄漏到新板 ---------- */
    const a7 = await win.evaluate(() => {
      _pendingHistSeed = ["上一块板的残留"];
      newBoard("测试新板");
      const afterNew = _pendingHistSeed;
      const len = S.history.length;
      const firstN = len ? S.history[len - 1].length : -1;
      return { afterNew, len, firstN };
    });
    ok(a7.afterNew === null && a7.len === 1 && a7.firstN === 0, "⑥ 新建白板清掉种子，历史里只有一张空板", "len=" + a7.len + " n=" + a7.firstN);

    console.log("\n  合计 " + pass + " PASS / " + fail + " FAIL");
    process.exitCode = fail ? 1 : 0;
  } catch (e) { console.error("ERR", e && e.message); process.exitCode = 1; }
  finally { if (browser) await browser.close().catch(() => { }); proc.kill(); }
})();
