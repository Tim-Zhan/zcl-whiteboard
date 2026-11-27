/* check-cats.js —— 画廊分类管理（1.4.109）
   用户需求：多选白板 → 加入现有分类 / 新建分类；分类可在主页查看、支持改名；
            不破坏现有展示与交互；分类与白板的关系清晰可维护。

   本脚本钉四层：
     A 数据层  新建/重名复用/改名同步/删除回落/批量归类/自愈
     B 持久化  分类表落 localStorage；板上的 cat+catName 落 boards；boardSigOf 含分类
     C 界面层  入口按钮/菜单计数/卡片标签/多选勾/筛选/空状态
     D 端到端  多选→加入现有分类、多选→新建分类、改名→卡片同步、删除→板回未分类、
               分类筛选下新建→自动归入、退出多选后点卡片仍能打开白板
   说明：不做整页 reload（既有 check-entries 的 reload 有 30s 超时环境问题），
        持久化用"重新读 localStorage + catLoad(true)"验证等价效果。 */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9871);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return; } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}
let pass = 0, fail = 0;
const ok = (c, n, extra) => {
  if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
  else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--window-size=1400,900", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-cats-" + Date.now())], { stdio: "ignore", env });
  let browser = null;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP("http://127.0.0.1:" + PORT);
    const ctx = browser.contexts()[0]; let win = null;
    while (!win) { const ps = ctx.pages(); if (ps.length) win = ps[0]; else await sleep(200); }
    await sleep(2600);
    win.on("dialog", d => d.accept().catch(() => { }));

    /* ---------- A 数据层 ---------- */
    console.log("\nA 数据层");
    const A = await win.evaluate(async () => {
      const out = {};
      localStorage.removeItem("wbc.cats.v1");
      _catLoaded = false; catLoad(true);
      S.cats = [];
      const c1 = catCreate("工作"), c2 = catCreate("学习");
      out.created = [c1 && c1.name, c2 && c2.name];
      const dup = catCreate("工作");
      out.dupReuse = !!(dup && dup.id === c1.id) && S.cats.length === 2;
      S.boards = [{ id: "t1", name: "A", cat: "", catName: "" },
                  { id: "t2", name: "B", cat: "", catName: "" },
                  { id: "t3", name: "C", cat: "", catName: "" }];
      out.assignN = catAssign(["t1", "t2"], c1.id);
      out.t1 = [S.boards[0].cat, S.boards[0].catName];
      out.t2 = [S.boards[1].cat, S.boards[1].catName];
      out.t3Untouched = S.boards[2].cat === "";
      out.renameOk = catRename(c1.id, "工作2");
      out.t1AfterRename = S.boards[0].catName;
      out.t2AfterRename = S.boards[1].catName;
      out.renameDupBlocked = catRename(c1.id, "学习") === false;
      catAssign(["t3"], c2.id);
      out.countC2 = catCount(c2.id);
      out.delOk = catDelete(c2.id);
      out.t3AfterDel = [S.boards[2].cat, S.boards[2].catName];
      out.catsLeft = S.cats.map(c => c.name);
      out.noneCount = catNoneCount();
      return out;
    });
    ok(A.created[0] === "工作" && A.created[1] === "学习", "A① 新建分类", A.created.join(" / "));
    ok(A.dupReuse, "A② 同名分类复用已有项，不产生重复", "cats=2");
    ok(A.assignN === 2 && A.t1[0] && A.t1[1] === "工作" && A.t2[1] === "工作",
      "A③ 批量归类：两块板同时挂到分类（id + 冗余名）", JSON.stringify(A.t1));
    ok(A.t3Untouched, "A④ 未选中的板不受影响", "t3.cat 仍为空");
    ok(A.renameOk && A.t1AfterRename === "工作2" && A.t2AfterRename === "工作2",
      "A⑤ 改名只改分类表一处，所有板上冗余名同步", A.t1AfterRename + "/" + A.t2AfterRename);
    ok(A.renameDupBlocked, "A⑥ 改成已存在的名字被拒绝", "catRename→false");
    ok(A.delOk && A.t3AfterDel[0] === "" && A.t3AfterDel[1] === "",
      "A⑦ 删除分类：白板回未分类（不删板）", JSON.stringify(A.t3AfterDel));
    ok(A.catsLeft.length === 1 && A.catsLeft[0] === "工作2", "A⑧ 分类表只剩一项", A.catsLeft.join(","));
    ok(A.noneCount === 1, "A⑨ 未分类计数正确", "none=" + A.noneCount);

    const A2 = await win.evaluate(() => {
      localStorage.removeItem("wbc.cats.v1");
      S.cats = [];
      S.boards = [{ id: "s1", name: "X", cat: "cat_gone", catName: "旧分类" }];
      catSync();
      const b = S.boards[0];
      return { cat: b.cat, catName: b.catName, cats: S.cats.map(c => c.name), match: !!catById(b.cat) };
    });
    ok(A2.match && A2.catName === "旧分类" && A2.cats.length === 1,
      "A⑩ 自愈：分类表丢失后凭板上 catName 重建分类", JSON.stringify(A2));

    const A3 = await win.evaluate(() => {
      S.cats = [{ id: "cat_x", name: "甲" }];
      S.boards = [{ id: "z1", name: "Z", cat: "cat_x", catName: "甲" }];
      const before = boardSigOf(S.boards[0]);
      S.boards[0].cat = ""; S.boards[0].catName = "";
      const after = boardSigOf(S.boards[0]);
      S.boards[0].cat = "cat_x"; S.boards[0].catName = "甲";
      return { changed: before !== after };
    });
    ok(A3.changed, "A⑪ boardSigOf 含分类字段（否则 IDB『指纹没变不写』会丢分类）", "sig 变化");

    /* ---------- B 持久化 ---------- */
    console.log("\nB 持久化");
    const B = await win.evaluate(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      S.cats = [{ id: "cat_p", name: "持久" }];
      catSave();
      S.boards = [{ id: "p1", name: "P", cat: "cat_p", catName: "持久", objs: [], updated: 1, bg: "#fff", grid: "none" }];
      saveAll();
      /* 主存储是 IndexedDB（写成功就跳过 localStorage），所以按 IDB 记录验证 */
      await sleep(600);
      let rec = null;
      try {
        const recs = await idbAllRecs(IDB_BOARDS);
        const hit = recs.find(r => r && String(r.id) === "p1") ||
          recs.find(r => r && typeof r.json === "string" && r.json.indexOf('"p1"') >= 0);
        rec = hit ? JSON.parse(hit.json) : null;
      } catch (e) { }
      const cats = JSON.parse(localStorage.getItem("wbc.cats.v1") || "[]");
      return { savedCat: rec && rec.cat, savedName: rec && rec.catName,
        catCount: cats.length, catName: cats[0] && cats[0].name };
    });
    ok(B.savedCat === "cat_p" && B.savedName === "持久",
      "B① 板上的分类随板落 IndexedDB（重启后读得回来）", B.savedCat + "/" + B.savedName);
    ok(B.catCount === 1 && B.catName === "持久", "B② 分类表落 localStorage", B.catCount + " 项 " + B.catName);
    const B2 = await win.evaluate(() => {
      S.cats = []; _catLoaded = false; catLoad(true);
      const names = S.cats.map(c => c.name);
      _catLoaded = false; catLoad(true);
      return { names: names, again: S.cats.map(c => c.name) };
    });
    ok(B2.names[0] === "持久" && B2.again[0] === "持久", "B③ 分类表可重新读回（等价于重启）", B2.names.join(","));

    /* ---------- C 界面层 ---------- */
    console.log("\nC 界面层");
    const C = await win.evaluate(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      S.cats = [{ id: "cat_a", name: "教学" }, { id: "cat_b", name: "会议" }];
      catSave();
      const mk = (i, cat, cn) => ({ id: "c" + i, name: "白板" + i, updated: 100 - i, objs: [], bg: "#fff", grid: "none",
        cat: cat || "", catName: cn || "" });
      S.boards = [mk(1, "cat_a", "教学"), mk(2, "cat_a", "教学"), mk(3, "cat_b", "会议"), mk(4, "", "")];
      S.galCat = ""; S.galSelMode = false; _galSel.clear();
      goList();
      await sleep(200);
      const out = {};
      out.hasBtn = !!document.getElementById("btn-gal-cats") && !!document.getElementById("btn-gal-select");
      catRenderMenu();
      const items = [...document.querySelectorAll("#gal-cat-menu .mi")];
      out.menu = items.map(it => (it.querySelector(".nm") || {}).textContent + ":" + ((it.querySelector(".cnt") || {}).textContent || ""));
      const cards = [...document.querySelectorAll("#board-grid .board-card")];
      out.badges = cards.map(c => { const t = c.querySelector(".b-cat"); return t ? t.textContent : ""; }).filter(x => x);
      out.cardN = cards.length;
      return out;
    });
    ok(C.hasBtn, "C① 顶栏有「分类」「选择」两个入口", "存在");
    ok(C.menu.length === 5 && C.menu[0].endsWith(":4") && C.menu[1].endsWith(":1") &&
       C.menu[2].endsWith(":2") && C.menu[3].endsWith(":1"),
      "C② 菜单项与计数正确（全部4/未分类1/教学2/会议1 + 管理）", C.menu.join(" | "));
    ok(C.badges.length === 3 && C.badges.filter(x => x === "教学").length === 2,
      "C③ 卡片上显示分类标签（3 块有分类，其中 2 块「教学」）", C.badges.join(","));

    const C2 = await win.evaluate(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      S.galCat = "cat_a"; catPaintEntry(); renderBoards(); await sleep(150);
      const n1 = document.querySelectorAll("#board-grid .board-card").length;
      S.galCat = "__none__"; catPaintEntry(); renderBoards(); await sleep(150);
      const n2 = document.querySelectorAll("#board-grid .board-card").length;
      S.galCat = ""; catPaintEntry(); renderBoards(); await sleep(100);
      return { n1: n1, n2: n2 };
    });
    ok(C2.n1 === 2 && C2.n2 === 1, "C④ 筛选：教学→2 块、未分类→1 块", "教学 " + C2.n1 + " / 未分类 " + C2.n2);

    const C3 = await win.evaluate(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      catSelStart(); await sleep(120);
      const cards = [...document.querySelectorAll("#board-grid .board-card")];
      const dot = cards.length && !!cards[0].querySelector(".sel-dot");
      cards[0].click(); cards[1].click();
      await sleep(80);
      const picked = document.querySelectorAll("#board-grid .board-card.picked").length;
      const bar = document.getElementById("gal-selbar");
      const barOn = bar && bar.classList.contains("show");
      const txt = (document.getElementById("gal-sel-n") || {}).textContent;
      const page = S.page;
      return { dot, picked, barOn, txt, page };
    });
    ok(C3.dot, "C⑤ 多选模式下卡片出现勾选圈", "sel-dot 存在");
    ok(C3.picked === 2 && C3.barOn && /已选 2 项/.test(C3.txt || ""),
      "C⑥ 点卡片=选中（不打开白板），底栏计数同步", C3.picked + " picked / " + C3.txt);
    ok(C3.page === "list", "C⑦ 多选期间不会跳进画布", "page=" + C3.page);

    /* ---------- D0 单板三点菜单 → 设置分类（1.4.121 修的"按了没反应"） ----------
       这一步必须用真实 click 走完冒泡链：bug 就是"#board-ctx 的 handler 打开菜单、
       同一个 click 冒泡到 document 的收起监听器又把它关掉"，用手动调用函数测不出来。 */
    const D0 = await win.evaluate(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      S.cats = [{ id: "cat_x", name: "单板分类" }]; catSave();
      S.boards = [{ id: "s1", name: "单", objs: [], updated: 1, cat: "", catName: "" }];
      S.galCat = ""; goList(); await sleep(200);
      openBoardMenu({ clientX: 260, clientY: 260, preventDefault() { }, stopPropagation() { } }, S.boards[0]);
      await sleep(90);
      const ctxOn = document.getElementById("board-ctx").classList.contains("show");
      const mi = document.querySelector('#board-ctx .mi[data-a="b-cat"]');
      if (!mi) return { ctxOn: ctxOn, missing: true };
      mi.click();
      await sleep(180);
      const menu = document.getElementById("gal-addcat-menu");
      const r = menu.getBoundingClientRect();
      const items = [...menu.querySelectorAll(".mi")].map(x => x.textContent.trim());
      return { ctxOn: ctxOn, shown: menu.classList.contains("show"), w: Math.round(r.width), h: Math.round(r.height), n: items.length };
    });
    ok(D0.ctxOn, "D0a 卡片右下角三点能弹出单板菜单", "board-ctx.show");
    ok(D0.shown && D0.w > 100 && D0.n >= 2,
      "D0b 点「设置分类…」后分类菜单留在屏幕上（同一 click 的 document 监听器不能再关掉它）",
      "shown=" + D0.shown + " w=" + D0.w + " h=" + D0.h + " 项=" + D0.n);

    /* ---------- D 端到端 ---------- */
    console.log("\nD 端到端");
    /* D① 多选 → 加入现有分类（真实点击链） */
    const D1 = await win.evaluate(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      S.cats = [{ id: "cat_a", name: "教学" }, { id: "cat_b", name: "会议" }]; catSave();
      S.boards = [
        { id: "d1", name: "一", objs: [], updated: 1, cat: "", catName: "" },
        { id: "d2", name: "二", objs: [], updated: 2, cat: "", catName: "" }
      ];
      S.galCat = ""; goList(); await sleep(150);
      catSelStart(); await sleep(100);
      const cards = [...document.querySelectorAll("#board-grid .board-card")];
      cards[0].click(); cards[1].click(); await sleep(60);
      document.getElementById("gal-sel-add").click(); await sleep(120);
      const menuOn = document.getElementById("gal-addcat-menu").classList.contains("show");
      const items = [...document.querySelectorAll("#gal-addcat-menu .mi")];
      const tgt = items.find(it => /会议/.test(it.textContent));
      tgt.click(); await sleep(200);
      return { menuOn, n: items.length, cat: S.boards.map(b => b.cat), cn: S.boards.map(b => b.catName),
        selMode: S.galSelMode };
    });
    ok(D1.menuOn && D1.n >= 4, "D① 底栏「加入分类」弹出菜单（新建 + 各分类 + 移出）", D1.n + " 项");
    ok(D1.cat.every(c => c === "cat_b") && D1.cn.every(c => c === "会议"),
      "D② 选中的 2 块都被归入「会议」", D1.cat.join(",") + " / " + D1.cn.join(","));
    ok(D1.selMode === false, "D③ 归类后自动退出多选", "selMode=" + D1.selMode);

    /* D④ 多选 → 新建分类（走 appPrompt） */
    const D2 = await win.evaluate(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      S.boards = [
        { id: "e1", name: "甲", objs: [], updated: 1, cat: "", catName: "" },
        { id: "e2", name: "乙", objs: [], updated: 2, cat: "", catName: "" }
      ];
      S.galCat = ""; goList(); await sleep(150);
      catSelStart(); await sleep(100);
      const cards = [...document.querySelectorAll("#board-grid .board-card")];
      cards[0].click(); cards[1].click(); await sleep(60);
      document.getElementById("gal-sel-new").click(); await sleep(150);
      const shown = document.getElementById("modal-prompt").classList.contains("show");
      document.getElementById("pm-input").value = "新分类A";
      document.getElementById("pm-ok").click(); await sleep(250);
      return { shown, cats: S.cats.map(c => c.name), cat: S.boards.map(b => b.catName) };
    });
    ok(D2.shown, "D④ 「新建分类」弹出应用内输入框", "modal-prompt 显示");
    ok(D2.cats.indexOf("新分类A") >= 0 && D2.cat.every(x => x === "新分类A"),
      "D⑤ 新建后选中的板自动归入新分类", D2.cat.join(","));

    /* D⑥ 改名 → 卡片标签同步 */
    const D3 = await win.evaluate(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const c = S.cats.find(x => x.name === "新分类A");
      catRename(c.id, "改过的名");
      renderBoards(); await sleep(150);
      const badges = [...document.querySelectorAll("#board-grid .board-card .b-cat")].map(t => t.textContent);
      const pick = S.boards.find(b => b.id === S.boards[0].id);
      return { badges: badges, cn: pick.catName };
    });
    ok(D3.cn === "改过的名" && D3.badges.every(x => x === "改过的名"),
      "D⑥ 改名后卡片标签与板上冗余名同步更新", D3.badges.join(","));

    /* D⑦ 删除分类（管理弹窗真实点击 + 原生 confirm 自动接受） */
    const D4 = await win.evaluate(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      catOpenModal(); await sleep(150);
      const row = [...document.querySelectorAll("#cat-list .cat-row")].find(r => /改过的名/.test(r.textContent));
      if (!row) return { found: false };
      row.querySelector(".cx").click();
      await sleep(300);
      catRenderModal();
      const rows = [...document.querySelectorAll("#cat-list .cat-row")].map(r => r.querySelector(".cn").textContent);
      return { found: true, rows: rows, cat: S.boards.map(b => b.cat), n: S.boards.length };
    });
    ok(D4.found && D4.rows.every(x => x !== "改过的名"), "D⑦ 管理弹窗删除分类后该行消失", (D4.rows || []).join(","));
    ok(D4.cat && D4.cat.every(c => !c) && D4.n === 2,
      "D⑧ 删除分类后白板还在、只是回了未分类", "板 " + D4.n + " 块 / cat=" + (D4.cat || []).join(","));

    /* D⑨ 分类筛选下新建 → 保存后自动归入 */
    const D5 = await win.evaluate(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      document.getElementById("modal-cats").classList.remove("show");
      S.cats = [{ id: "cat_n", name: "新课" }]; catSave();
      S.boards = [{ id: "n0", name: "旧", objs: [], updated: 1, cat: "", catName: "" }];
      S.galCat = "cat_n"; catPaintEntry(); goList(); await sleep(150);
      newBoard("自动归档测试");
      await sleep(350);
      S.objs.push({ type: "stroke", points: [{ x: 10, y: 10, p: 0.5 }, { x: 60, y: 40, p: 0.5 }],
        color: "#000", width: 3, opacity: 1, z: 1 });
      saveAll();
      await sleep(150);
      const nb = S.boards.find(b => b.id === S.boardId);
      return { id: !!S.boardId, cat: nb && nb.cat, cn: nb && nb.catName, total: S.boards.length };
    });
    ok(D5.cat === "cat_n" && D5.cn === "新课",
      "D⑨ 在「新课」分类下新建的白板，保存后自动归入该分类", (D5.cat || "") + "/" + (D5.cn || ""));

    /* D⑩ 退出多选后点卡片仍能打开白板（不破坏原交互） */
    const D6 = await win.evaluate(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      S.galCat = ""; catPaintEntry(); goList(); await sleep(200);
      S.galSelMode = false; _galSel.clear(); catSelUpdate(); renderBoards(); await sleep(150);
      const card = document.querySelector("#board-grid .board-card");
      const before = S.page;
      if (card) card.click();
      await sleep(600);
      return { before: before, after: S.page, bid: S.boardId };
    });
    ok(D6.before === "list" && D6.after === "canvas" && !!D6.bid,
      "D⑩ 非多选状态点卡片照旧打开白板（原交互未破坏）", D6.before + "→" + D6.after);

    /* D⑪ 回到列表时退出多选且分类入口标签复位 */
    const D7 = await win.evaluate(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      S.galSelMode = true; _galSel.add("n0");
      S.galCat = "cat_n";
      goList(); await sleep(200);
      return { sel: S.galSelMode, selSize: _galSel.size, badge: (document.getElementById("gal-cat-cur") || {}).textContent };
    });
    ok(D7.sel === false && D7.selSize === 0 && D7.badge === "新课",
      "D⑪ 回列表自动退出多选，分类入口显示当前分类名", "badge=" + D7.badge);

    const errs = await win.evaluate(() => (window.__errs || []).slice(0, 3));
    ok(errs.length === 0, "E 无页面异常", errs.length ? errs.join(" | ") : "无");

    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail}`);
    console.log(`${pass} PASS / ${fail} FAIL  (cats)`);
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    fail++;
    console.log("  FAIL 脚本异常  [" + (e && e.message || e) + "]");
    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail}`);
    process.exitCode = 1;
  } finally {
    try { if (browser) await browser.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
})();
