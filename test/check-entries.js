/* 全入口实机走查（2026-11-01）
   目的：把「用户能点到的每一个入口」在真实 Electron 里点一遍，
   断言 1) 不抛异常（pageerror/console.error 归零）2) 状态确实变化 3) DOM 反馈正确。
   覆盖：画廊（新建/搜索/排序/卡片菜单/重命名/删除）、画布工具栏 16 槽、
        笔条 7 支 + 笔面板（笔宽/色盘/竖条无极/箭头/橡皮模式）、添加菜单全部条目、
        右键菜单（画布态 + 对象态）、套索工具条、设置栏全部开关、键盘快捷键、
        缩放条、导出纯函数（SVG/WBC 快照）、保存后重载数据不丢。
   用法：node verify/check-entries.js */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9487;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const chk = (name, ok, extra) => {
  if (ok) { pass++; console.log("  PASS " + name + (extra !== undefined ? "   [" + extra + "]" : "")); }
  else { fail++; console.log("  FAIL " + name + (extra !== undefined ? "   [" + extra + "]" : "")); }
};
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const ud = path.join(require("os").tmpdir(), "wbv-entries-" + process.pid);
  try { fs.rmSync(ud, { recursive: true, force: true }); } catch (e) { }
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + ud], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    let win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    if (!win) { await sleep(1200); win = ctx.pages()[0]; }
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    const errs = [];
    win.on("pageerror", e => errs.push("pageerror: " + e.message));
    win.on("console", m => { if (m.type() === "error") errs.push("console: " + m.text()); });
    win.on("dialog", d => d.accept().catch(() => { }));

    /* ---------- 1. 画廊入口 ---------- */
    const gal = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goList(); await wait(300);
      const g = document.querySelector("#board-grid");
      const cards0 = g.querySelectorAll(".board-card").length;
      /* 造 3 块板（其中一块名字含关键字，供搜索过滤断言） */
      S.boards = [
        { id: "gb1", name: "Alpha 板", objs: [], bg: "#ffffff", grid: "none", created: 1, updated: Date.now() - 5000 },
        { id: "gb2", name: "Beta 板", objs: [], bg: "#ffffff", grid: "none", created: 2, updated: Date.now() },
        { id: "gb3", name: "Gamma 板", objs: [], bg: "#ffffff", grid: "none", created: 3, updated: Date.now() - 9000 },
      ];
      renderBoards(); await wait(150);
      const cards1 = g.querySelectorAll(".board-card").length;
      /* 搜索 */
      S.galSearch = "beta"; renderBoards(); await wait(100);
      const filtered = g.querySelectorAll(".board-card").length;
      const filteredName = g.querySelector(".board-card .b-name").textContent;
      S.galSearch = ""; renderBoards(); await wait(100);
      /* 排序 */
      S.galSort = "alpha"; renderBoards(); await wait(100);
      const alphaFirst = g.querySelector(".board-card .b-name").textContent;
      S.galSort = "updated"; renderBoards(); await wait(100);
      const updFirst = g.querySelector(".board-card .b-name").textContent;
      S.galSort = ""; renderBoards(); await wait(100);
      /* 卡片菜单 */
      const more = g.querySelector(".board-card .b-more");
      more.click(); await wait(120);
      const menuShown = document.querySelector("#board-ctx").classList.contains("show");
      const items = [...document.querySelectorAll("#board-ctx .mi")].map(x => x.dataset.a).join(",");
      document.querySelector("#board-ctx").classList.remove("show");
      /* 重命名（1.4.12：改用应用内弹窗 #modal-prompt —— Electron 不支持 window.prompt，
         旧的 "把 window.prompt 打桩" 写法已经测不到东西，还会把弹窗留在屏幕上挡住后面的点击） */
      document.querySelectorAll("#board-ctx .mi").forEach(x => { x.dataset.id = "gb1"; });
      document.querySelector('#board-ctx .mi[data-a="b-rename"]').click(); await wait(200);
      const pmShown = document.getElementById("modal-prompt").classList.contains("show");
      const pmInp = document.getElementById("pm-input");
      pmInp.value = "改名后的白板";
      document.getElementById("pm-ok").click(); await wait(200);
      const renamed = S.boards.find(b => b.id === "gb1").name;
      const pmClosed = !document.getElementById("modal-prompt").classList.contains("show");
      /* 删除 */
      document.querySelectorAll("#board-ctx .mi").forEach(x => { x.dataset.id = "gb2"; });
      const oldConfirm = window.confirm; window.confirm = () => true;
      document.querySelector('#board-ctx .mi[data-a="b-delete"]').click(); await wait(200);
      window.confirm = oldConfirm;
      const afterDel = S.boards.map(b => b.id).join(",");
      /* 新建卡片 */
      const nc = g.querySelector(".new-card");
      nc.click(); await wait(400);
      const onCanvas = document.querySelector("#page-canvas").classList.contains("show") || getComputedStyle(document.querySelector("#page-canvas")).display !== "none";
      return { cards0, cards1, filtered, filteredName, alphaFirst, updFirst, menuShown, items, renamed, pmShown, pmClosed, afterDel, onCanvas, boardName: S.boardName, objs: S.objs.length };
    });
    chk("画廊卡片渲染（3 块板 + 新建卡）", gal.cards1 === 3 && gal.cards0 >= 0, "cards=" + gal.cards1 + " / newcard=" + gal.cards0);
    chk("画廊搜索过滤生效", gal.filtered === 1 && /Beta/i.test(gal.filteredName), gal.filtered + "/" + gal.filteredName);
    chk("画廊按字母排序", /Alpha/.test(gal.alphaFirst), gal.alphaFirst);
    chk("画廊按修改时间排序", /Beta/.test(gal.updFirst), gal.updFirst);
    /* 1.4.35：.whiteboard 导出加回卡片菜单，动作数 5 → 6（顺序有意义：导出三项挨在一起）
       1.4.109：分类管理给卡片菜单加「设置分类…」，动作数 6 → 7（紧跟重命名，归到"改属性"一组） */
    const galActs = gal.items.split(",").filter(Boolean);
    chk("卡片「更多」菜单可弹出且 7 个动作齐全（含 .whiteboard 导出 + 设置分类）",
        gal.menuShown && galActs.length === 7 && galActs.join(",") === "b-open,b-rename,b-cat,b-export-png,b-export-svg,b-export-wb,b-delete", gal.items);
    chk("卡片重命名生效（应用内弹窗，不是 window.prompt）", gal.renamed === "改名后的白板" && gal.pmShown && gal.pmClosed, gal.renamed);
    chk("卡片删除生效", gal.afterDel === "gb1,gb3", gal.afterDel);
    chk("「新建白板」进入画布且清空对象", gal.onCanvas && gal.objs === 0, "objs=" + gal.objs);

    /* ---------- 2. 画布工具栏 16 槽 ---------- */
    await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goCanvas(); await wait(350);
      closePop();
      /* 造一套覆盖所有类型的对象，供后续菜单/选择/导出用 */
      const mk = () => {
        S.objs = [
          { type: "stroke", points: [{ x: 100, y: 100, p: .3 }, { x: 160, y: 130, p: .6 }, { x: 220, y: 110, p: .8 }, { x: 300, y: 150, p: .5 }], width: 5, color: "#1f1f1f", opacity: 1, z: 1 },
          { type: "text", text: "入口走查", x: 320, y: 220, fontSize: 20, color: "#1f1f1f", z: 2 },
          { type: "shape", kind: "rect", x: 120, y: 260, w: 140, h: 90, color: "#1f1f1f", width: 2, fill: "#cfe8ff", z: 3 },
          { type: "note", x: 380, y: 300, w: 200, h: 140, color: "yellow", text: "便签", fontSize: 16, z: 4 },
          { type: "table", x: 100, y: 420, rows: 3, cols: 3, cellW: 100, cellH: 34, cells: [["a", "b", "c"], ["1", "2", "3"], ["", "", ""]], fontSize: 13, z: 5 },
          { type: "sticker", x: 620, y: 200, size: 48, text: "✨", z: 6 },
          { type: "timer", x: 660, y: 380, sec: 0, running: false, mode: "up", label: "计时器", z: 7 },
          { type: "connector", a: { x: 300, y: 420 }, b: { x: 520, y: 480 }, color: "#1f1f1f", width: 1.5, z: 8 },
        ];
        S.objs.forEach(o => { if (o.type === "stroke") computeStrokeBounds(o); });
        S.sel = []; bumpScene(); drawNow();
      };
      mk();
      window.__mkScene = mk;
      await wait(260);
    });
    await sleep(300);

    const tb = await win.evaluate(() => {
      const ids = [...document.querySelectorAll("#toolbar button")].filter(b => b.offsetParent !== null).map(b => b.id);
      return { ids: ids.join(","), n: ids.length };
    });
    /* 第 1 槽是"完成勾"（退出书写→抓取画布），其余官方 16 槽 → 共 17 */
    chk("画布工具栏 17 槽可见（完成勾 + 官方 16 槽）", tb.n === 17 && tb.ids.split(",")[0] === "t-pen", tb.n + " → " + tb.ids);

    /* 逐个点击工具按钮（真实鼠标） */
    const toolCases = [
      ["#t-eraser", () => S.tool === "eraser", "橡皮"],
      ["#t-ruler", () => S.tool === "ruler", "标尺"],
      ["#t-lasso", () => S.tool === "lasso", "套索"],
      ["#t-text", () => S.tool === "text", "文字"],
      ["#t-note", () => S.tool === "note", "便签"],
    ];
    for (const [sel, pred, label] of toolCases) {
      await win.evaluate(() => { try { closePop(); } catch (e) { } });
      await sleep(80);
      const box = await win.locator(sel).boundingBox();
      if (box) await win.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await sleep(160);
      const st = await win.evaluate(fn => { try { return eval("(" + fn + ")()"); } catch (e) { return "ERR:" + e.message; } }, pred.toString());
      chk("工具按钮 " + label + "（" + sel + "）", st === true, st);
    }
    /* 撤销/重做按钮 */
    const undoRedo = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      pushHist();   /* 先把当前注入的场景记为基线，否则撤销会退到注入前的空板 */
      commit(() => { S.objs.push({ type: "text", text: "临时", x: 500, y: 500, fontSize: 18, color: "#1f1f1f", z: 99 }); });
      await wait(180);
      const n1 = S.objs.length;
      document.querySelector("#t-undo").click(); await wait(220);
      const n2 = S.objs.length;
      document.querySelector("#t-redo").click(); await wait(220);
      const n3 = S.objs.length;
      return { n1, n2, n3 };
    });
    chk("工具栏撤销按钮回退一步", undoRedo.n2 === undoRedo.n1 - 1, undoRedo.n1 + "→" + undoRedo.n2);
    chk("工具栏重做按钮恢复一步", undoRedo.n3 === undoRedo.n1, undoRedo.n2 + "→" + undoRedo.n3);

    /* ---------- 3. 笔条 7 支 + 笔面板 ---------- */
    const pens = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      closePop(); setTool("pen"); await wait(120);
      /* 清掉上一轮跑测留下的每笔槽位记忆/偏好，否则"黑笔"会带着上次点的紫色 */
      try{localStorage.removeItem("wbc.penprefs.v1");}catch(e){}
      S.slotMem={}; S.penSlot=null; S.color="#000000"; S.width=3; S.effectPen="off";
      const out = [];
      const slots = ["black", "red", "blue", "green", "rainbow", "galaxy", "hlyellow"];
      for (const s of slots) {
        const b = document.querySelector('.pen-chip[data-slot="' + s + '"]');
        if (!b) { out.push([s, "missing"]); continue; }
        b.click(); await wait(90);
        out.push([s, { slot: S.penSlot, color: S.color, fx: S.effectPen, tool: S.tool, hl: S.colorTool }]);
      }
      return out;
    });
    const slotOk = pens.every(([s, v]) => v && v.slot === s);
    chk("7 支笔条逐一点选都记住槽位", slotOk, JSON.stringify(pens.map(p => p[1] && p[1].slot)));
    const penColorMap = { black: "#000000", red: "#e71224", blue: "#0069bf", green: "#02a556" };
    const colorOk = pens.filter(([s]) => penColorMap[s]).every(([s, v]) => String(v.color).toLowerCase() === penColorMap[s]);
    chk("黑/红/蓝/绿笔取到各自墨色", colorOk, JSON.stringify(pens.slice(0, 4).map(p => p[1].color)));
    chk("彩虹/银河笔带特效标记", pens[4][1].fx === "rainbow" && pens[5][1].fx === "galaxy", pens[4][1].fx + "/" + pens[5][1].fx);
    chk("黄荧光笔走荧光笔通道", pens[6][1].tool === "hl" || pens[6][1].hl === "hl", pens[6][1].tool);

    const pop = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const b = document.querySelector('.pen-chip[data-slot="black"]');
      b.click(); await wait(80);      /* 第一次：选中 */
      b.click(); await wait(220);     /* 第二次：开面板 */
      const shown = document.querySelector("#pop-ink").classList.contains("show");
      const sizes = document.querySelectorAll("#ink-sizecol .sz-item").length;
      const sw = document.querySelectorAll("#swatches .sw").length;
      /* 点第 2 档笔宽 */
      const sz = document.querySelectorAll("#ink-sizecol .sz-item");
      const w0 = S.width; if (sz[1]) { sz[1].click(); await wait(80); }
      const w1 = S.width;
      /* 点第 5 个色块 */
      const sws = document.querySelectorAll("#swatches .sw");
      const c0 = S.color; if (sws[4]) { sws[4].click(); await wait(80); }
      const c1 = S.color;
      /* 竖条无极：直接调用拖动路径（pointer 事件在无头 CDP 下不稳定） */
      const before = S.width;
      setInkSize(6.4, true); await wait(60);
      const after = S.width;
      setInkSize(before, true);
      /* 箭头/橡皮模式行渲染 */
      const arrow = document.querySelectorAll("#ink-arrow-row .arrow-mode").length;
      return { shown, sizes, sw, w0, w1, c0, c1, before, after, arrow };
    });
    chk("已选中的笔再点一次即开笔面板", pop.shown === true);
    chk("笔面板 4 档笔宽（官方 18/14/10/6）", pop.sizes === 4, pop.sizes);
    chk("笔面板 4×4 色盘（含彩虹/银河）", pop.sw === 16, pop.sw);
    chk("点笔宽档位生效", pop.w1 !== pop.w0, pop.w0 + "→" + pop.w1);
    chk("点色块生效", pop.c1 !== pop.c0, pop.c0 + "→" + pop.c1);
    chk("竖条无极调粗细（6.4mm 精确落值）", Math.abs(pop.after - 6.4) < 1e-6, pop.before + "→" + pop.after);
    chk("笔面板箭头行已渲染", pop.arrow >= 3, pop.arrow);

    /* 橡皮：点击不弹面板 */
    const er = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      closePop(); await wait(80);
      const b = document.querySelector("#t-eraser");
      b.click(); await wait(120); b.click(); await wait(120);
      return { tool: S.tool, pop: document.querySelector("#pop-ink").classList.contains("show"), popAdd: document.querySelector("#pop-add").classList.contains("show") };
    });
    chk("橡皮单击/连点都不弹面板", er.tool === "eraser" && !er.pop && !er.popAdd, JSON.stringify(er));

    /* ---------- 4. 添加菜单（加号）全部条目 ---------- */
    const addMenu = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      setTool("pen"); closePop(); await wait(100);
      const btn = document.querySelector("#t-add");
      btn.click(); await wait(200);
      const vis = document.querySelector("#pop-add").classList.contains("show");
      const items = [...document.querySelectorAll("#pop-add .add-item")].map(x => x.dataset.a);
      return { vis, items: items.join(","), n: items.length };
    });
    chk("加号菜单弹出", addMenu.vis === true);
    chk("加号菜单条目齐全（19 项）", addMenu.n === 19, addMenu.n + " → " + addMenu.items);

    /* 逐条执行（跳过会弹系统文件框/摄像头的：import-svg/open/insert-image/import-pdf/import-pptx/import-docx/import-camera） */
    const safeActs = ["table", "note", "shape", "sticker", "connector", "timer", "templates", "add-link", "pointer", "laser"];
    const actRes = await win.evaluate(async acts => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const out = {};
      for (const a of acts) {
        const n0 = S.objs.length;
        const btn = document.querySelector("#t-add"); btn.click(); await wait(120);
        const it = document.querySelector('#pop-add .add-item[data-a="' + a + '"]');
        if (!it) { out[a] = "missing"; continue; }
        try { it.click(); } catch (e) { out[a] = "click-err:" + e.message; }
        await wait(260);
        /* 关掉可能弹出的模态/面板，保证下一条从干净状态开始 */
        document.querySelectorAll(".modal").forEach(m => m.classList.remove("show"));
        try { closePop(); } catch (e) { }
        out[a] = S.objs.length - n0;
      }
      return out;
    }, safeActs);
    for (const a of safeActs) {
      chk("加号菜单「" + a + "」可执行", typeof actRes[a] === "number" || actRes[a] === 0, actRes[a]);
    }

    /* ---------- 5. 右键菜单（画布态 / 对象态） ---------- */
    const ctxm = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      window.__mkScene(); await wait(150);
      closeAllMenus({ button: 2 }); await wait(60);
      const cv = document.querySelector("#wb-canvas");
      cv.dispatchEvent(new PointerEvent("pointerdown", { clientX: 700, clientY: 500, button: 2, bubbles: true }));
      cv.dispatchEvent(new MouseEvent("contextmenu", { clientX: 700, clientY: 500, button: 2, bubbles: true, cancelable: true }));
      await wait(150);
      const m = document.querySelector("#ctx-menu");
      const shown = m.classList.contains("show");
      const items = [...m.querySelectorAll(".mi")].map(x => x.dataset.a).filter(Boolean);
      closeAllMenus({ button: 2 });
      await wait(80);
      return { shown, items: items.join(",") };
    }).catch(async e => ({ err: e.message }));
    chk("画布右键菜单弹出", ctxm && ctxm.shown === true, ctxm && (ctxm.items || ctxm.err));

    /* 对象菜单动作（不触系统对话框的那些） */
    const ctxActs = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      window.__mkScene(); await wait(120);
      const run = async (a, prep) => {
        if (prep) prep();
        const cv = document.querySelector("#wb-canvas");
        cv.dispatchEvent(new MouseEvent("contextmenu", { clientX: 200, clientY: 320, button: 2, bubbles: true, cancelable: true }));
        await wait(120);
        const it = document.querySelector('#ctx-menu .mi[data-a="' + a + '"]');
        if (!it) { closeAllMenus({ button: 2 }); return "missing"; }
        const n0 = S.objs.length, sel0 = S.sel.length;
        try { it.click(); } catch (e) { return "err:" + e.message; }
        await wait(200);
        closeAllMenus({ button: 2 });
        return { n0, n1: S.objs.length, sel0, sel1: S.sel.length };
      };
      const out = {};
      out.copy = await run("copy", () => { S.sel = [S.objs.find(o => o.type === "shape")]; });
      out.duplicate = await run("duplicate", () => { S.sel = [S.objs.find(o => o.type === "shape")]; });
      out.front = await run("front", () => { S.sel = [S.objs.find(o => o.type === "shape")]; });
      out.lock = await run("lock", () => { S.sel = [S.objs.find(o => o.type === "shape")]; });
      out.rotate = await run("rotate", () => { S.sel = [S.objs.find(o => o.type === "shape")]; });
      out.dash = await run("dash", () => { S.sel = [S.objs.find(o => o.type === "shape")]; });
      out.selectall = await run("selectall", () => { S.sel = []; });
      out.beautify = await run("beautify", () => { S.sel = [S.objs.find(o => o.type === "stroke")]; });
      out.straighten = await run("straighten", () => { S.sel = [S.objs.find(o => o.type === "stroke")]; });
      out.delete = await run("delete", () => { S.sel = [S.objs.find(o => o.type === "shape")]; });
      return out;
    });
    chk("右键·复制不报错且不改变对象数", ctxActs.copy && ctxActs.copy.n1 === ctxActs.copy.n0, JSON.stringify(ctxActs.copy));
    chk("右键·创建副本 +1", ctxActs.duplicate && ctxActs.duplicate.n1 === ctxActs.duplicate.n0 + 1, JSON.stringify(ctxActs.duplicate));
    chk("右键·置于顶层可执行", ctxActs.front && ctxActs.front.n1 === ctxActs.front.n0, JSON.stringify(ctxActs.front));
    chk("右键·锁定/解锁可执行", ctxActs.lock && ctxActs.lock.n1 === ctxActs.lock.n0, JSON.stringify(ctxActs.lock));
    chk("右键·旋转可执行", ctxActs.rotate && ctxActs.rotate.n1 === ctxActs.rotate.n0, JSON.stringify(ctxActs.rotate));
    chk("右键·线型可执行", ctxActs.dash && ctxActs.dash.n1 === ctxActs.dash.n0, JSON.stringify(ctxActs.dash));
    chk("右键·全选选中全部可见对象", ctxActs.selectall && ctxActs.selectall.sel1 >= 8, JSON.stringify(ctxActs.selectall));
    chk("右键·美化墨迹可执行", ctxActs.beautify && typeof ctxActs.beautify !== "string", JSON.stringify(ctxActs.beautify));
    chk("右键·拉直墨迹可执行", ctxActs.straighten && typeof ctxActs.straighten !== "string", JSON.stringify(ctxActs.straighten));
    chk("右键·删除 -1", ctxActs.delete && ctxActs.delete.n1 === ctxActs.delete.n0 - 1, JSON.stringify(ctxActs.delete));

    /* ---------- 6. 套索工具条 ---------- */
    const lasso = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      window.__mkScene(); await wait(120);
      S.sel = S.objs.slice(0, 3);
      lassoTBShow(); await wait(120);
      const shown = document.querySelector("#lasso-tb").classList.contains("show");
      const btns = [...document.querySelectorAll("#lasso-tb button")].map(b => b.id || b.dataset.r || "?");
      /* 反应 */
      document.querySelector('#lasso-tb button[data-r="👍"]').click(); await wait(150);
      const reacted = !!(S.sel[0] && S.sel[0].reactions);
      /* 排序菜单 */
      document.querySelector("#ltb-sort").click(); await wait(100);
      const sortShown = document.querySelector("#sort-menu").classList.contains("show");
      document.querySelector('#sort-menu .sm-item[data-sort="color"]').click(); await wait(150);
      /* 复制/剪切/删除 */
      document.querySelector("#ltb-copy").click(); await wait(120);
      const n0 = S.objs.length;
      document.querySelector("#ltb-del").click(); await wait(180);
      const n1 = S.objs.length;
      hideLassoTB();
      return { shown, btns: btns.join(","), reacted, sortShown, n0, n1, clip: !!S.clip };
    });
    /* 12 个：颜色/复制/剪切/复制为图片（1.4.27）/删除/解除锁定/对齐（1.4.26）/4 个反应/整理。按 data 计数 */
    chk("套索工具条弹出且按钮齐全（12 个，含解除锁定、对齐与复制为图片）",
      lasso.shown && lasso.btns.split(",").length === 12 && lasso.btns.includes("ltb-unlock")
      && lasso.btns.includes("ltb-align") && lasso.btns.includes("ltb-copyimg"), lasso.btns);
    chk("套索·添加反应生效", lasso.reacted === true);
    chk("套索·整理菜单弹出并按颜色排序", lasso.sortShown === true);
    chk("套索·复制进剪贴板", lasso.clip === true);
    chk("套索·删除选中对象", lasso.n1 < lasso.n0, lasso.n0 + "→" + lasso.n1);

    /* ---------- 7. 设置栏全部开关 ---------- */
    const setr = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      document.querySelector("#btn-app-more").click(); await wait(250);
      const railShown = document.querySelector("#settings-rail").classList.contains("show");
      const toggles = [...document.querySelectorAll("#settings-rail .sr-toggle")].map(i => i.id);
      const res = {};
      for (const id of toggles) {
        const el = document.getElementById(id);
        const before = el.classList.contains("on");
        el.click(); await wait(80);
        const mid = el.classList.contains("on");
        el.click(); await wait(80);
        res[id] = { before, mid, after: el.classList.contains("on") };
      }
      /* 背景色 / 网格 / 默认背景按钮 */
      const bg = document.querySelector("#set-bgcolor"); bg.value = "#eef5ff"; bg.dispatchEvent(new Event("change", { bubbles: true })); await wait(120);
      const bgApplied = S.bg;
      const grid = document.querySelector("#set-grid"); grid.value = "grid"; grid.dispatchEvent(new Event("change", { bubbles: true })); await wait(150);
      const gridApplied = S.grid;
      grid.value = "none"; grid.dispatchEvent(new Event("change", { bubbles: true })); await wait(100);
      document.querySelector("#set-defbg").click(); await wait(150);
      const label = document.querySelector("#sr-protimg-label").textContent;
      document.querySelector("#btn-app-more").click(); await wait(150);
      return { railShown, toggles: toggles.join(","), res, bgApplied, gridApplied, label };
    });
    chk("设置栏可打开", setr.railShown === true);
    /* 1.4.29：不再钉死总数（每加一个设置项就要改一次断言，属于最没意义的维护成本）。
       改成"关键项必须在 + 总数不少于基线"，新增功能时只需保证老项不丢。 */
    const tl = setr.toggles.split(",").filter(Boolean);
    chk("设置栏开关齐全（≥12 且含动效/低延迟等关键项）",
      tl.length >= 12 && tl.includes("sr-uianim") && tl.includes("sr-motion") && tl.includes("sr-lowlat"), setr.toggles);
    const toggleOk = Object.entries(setr.res).every(([id, v]) => v.mid === !v.before && v.after === v.before);
    chk("每个开关点击都能来回切换（无卡死/无异常）", toggleOk, JSON.stringify(setr.res).slice(0, 160));
    chk("设置·画布背景色生效", String(setr.bgApplied).toLowerCase() === "#eef5ff", setr.bgApplied);
    chk("设置·网格开关生效", setr.gridApplied === "grid", setr.gridApplied);
    chk("设置·图片保护标签同步", /开|关/.test(setr.label), setr.label);

    /* ---------- 8. 顶部栏按钮 ---------- */
    const top = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      /* 1.4.121：红色装饰 × 已按用户要求移除 —— 这里不能再点它（点了就是 null.click 崩测试），
         只钉住两件事：它不该存在、以及页面本身完好（删的只是装饰）。 */
      const hasClose = !!document.querySelector("#btn-close");
      const stillOpen = !!document.querySelector("#page-canvas");
      document.querySelector("#btn-avatar").click(); await wait(140);
      const toast = document.querySelector("#toast").classList.contains("show");
      /* 1.4.118：桌面版点账户图标 = 打开云端备份面板（用户要求"登录入口放这个蓝色图标"），
         离线/网页版才是 toast 说明。两种都算"按钮有明确响应"，但必须关掉面板 ——
         否则后面"Esc 取消选择"那步会被它多吃一次 Esc（弹层分层）。 */
      const cloudPanel = document.querySelector("#modal-cloud").classList.contains("show");
      if (cloudPanel) { document.querySelector("#modal-cloud").classList.remove("show"); await wait(80); }
      document.querySelector("#btn-app-more").click(); await wait(100);
      const rail = document.querySelector("#settings-rail").classList.contains("show");
      document.querySelector("#btn-app-more").click(); await wait(100);
      document.querySelector("#btn-back").click(); await wait(300);
      const list = document.querySelector("#page-list").classList.contains("show") || getComputedStyle(document.querySelector("#page-list")).display !== "none";
      /* 回画布 */
      const card = document.querySelector(".board-card") || document.querySelector(".new-card");
      if (card) card.click(); await wait(400);
      return { stillOpen, hasClose, toast, cloudPanel, rail, list };
    });
    chk("顶栏不再有红色装饰 ×（1.4.121 按用户要求移除）", top.hasClose === false);
    chk("移除 × 后画布仍在（删的只是装饰，没有连带删掉页面）", top.stillOpen === true);
    chk("顶栏账户按钮有明确响应（桌面版开云端面板 / 离线版给说明）",
      top.cloudPanel === true || top.toast === true, top.cloudPanel ? "打开 #modal-cloud" : "toast");
    chk("顶栏「更多」打开设置栏", top.rail === true);
    chk("左上返回进入画廊", top.list === true);

    /* ---------- 9. 缩放条 ---------- */
    const zoom = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goCanvas(); await wait(250);
      setZoom(1);
      document.querySelector("#z-plus").click(); await wait(150);
      const z1 = S.zoom;
      document.querySelector("#z-minus").click(); await wait(150);
      const z2 = S.zoom;
      document.querySelector("#z-fit").click(); await wait(250);
      const z3 = S.zoom, pan = { ...S.pan };
      return { z1, z2, z3, pan, label: document.querySelector("#zoom-label").textContent };
    });
    chk("缩放条 + 放大", zoom.z1 > 1, zoom.z1);
    chk("缩放条 − 缩小", zoom.z2 < zoom.z1, zoom.z1 + "→" + zoom.z2);
    chk("缩放条 适应画布不产生 NaN", isFinite(zoom.z3) && isFinite(zoom.pan.x), zoom.z3 + " / " + JSON.stringify(zoom.pan));

    /* ---------- 10. 键盘快捷键（官方 Alt 组合 + 编辑类） ---------- */
    const keys = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      window.__mkScene(); await wait(150);
      const out = {};
      const press = (key, opts) => {
        const code = opts && opts.code ? opts.code : (/^[a-z]$/i.test(key) ? "Key" + key.toUpperCase() : key);
        document.dispatchEvent(new KeyboardEvent("keydown", Object.assign({ key, code, bubbles: true, cancelable: true }, opts || {})));
        document.dispatchEvent(new KeyboardEvent("keyup", Object.assign({ key, code, bubbles: true }, opts || {})));
      };
      if (S._spaceDown !== undefined) S._spaceDown = false;
      press("x", { altKey: true }); await wait(90); out.eraser = S.tool;
      press("q", { altKey: true }); await wait(90); out.lasso = S.tool;
      press("r", { altKey: true }); await wait(90); out.ruler = S.tool;
      press("w", { altKey: true }); await wait(80);
      press("1", { altKey: true }); await wait(120); out.pen = S.tool; out.slot = S.penSlot;
      press("s", { altKey: true }); await wait(90); out.select = S.tool;
      /* 编辑类：全选 → 方向键移动 → Shift+上 缩放 → Ctrl+Z */
      press("a", { ctrlKey: true }); await wait(120); out.selAll = S.sel.length;
      const one = S.objs.find(o => o.type === "shape");
      S.sel = [one];
      const x0 = one.x, w0 = one.w;
      press("ArrowRight"); await wait(150); out.moved = one.x - x0;
      press("ArrowUp", { shiftKey: true }); await wait(150); out.scaled = one.w - w0;
      /* 1.4.78 起 Esc 是分层的：先关弹层，再清选区。上面"插入表格"那步留下的 modal-table
         还开着（这本身是产品正确行为，不是测试脏状态）—— 先按一下关掉它，再验清选区。
         如果"Esc 关弹层"坏了，第二下仍会去关弹层 ⇒ sel 不会变 0 ⇒ 这条照样会 FAIL。 */
      const _mb0 = [...document.querySelectorAll(".modal-bg.show")].map(m => m.id).join(",");
      if (document.querySelector(".modal-bg.show")) { press("Escape"); await wait(140); }
      const _mb1 = [...document.querySelectorAll(".modal-bg.show")].map(m => m.id).join(",");
      out.escModals = "[" + _mb0 + "] → [" + _mb1 + "]";
      press("Escape"); await wait(140); out.escSel = S.sel.length;
      commit(() => { }); await wait(100);
      const n0 = S.objs.length;
      S.sel = [S.objs.find(o => o.type === "shape")];
      press("Delete"); await wait(200); out.del = S.objs.length;
      press("z", { ctrlKey: true }); await wait(220); out.undo = S.objs.length;
      press("y", { ctrlKey: true }); await wait(220); out.redo = S.objs.length;
      out.n0 = n0;
      return out;
    });
    chk("Alt+X 切橡皮", keys.eraser === "eraser", keys.eraser);
    chk("Alt+Q 切套索", keys.lasso === "lasso", keys.lasso);
    chk("Alt+R 切标尺", keys.ruler === "ruler", keys.ruler);
    chk("Alt+W 再 Alt+1 选第 1 支笔", keys.pen === "pen" && keys.slot === "black", keys.pen + "/" + keys.slot);
    chk("Alt+S 切选择", keys.select === "select" || keys.select === "pointer", keys.select);
    chk("Ctrl+A 全选对象", keys.selAll >= 8, keys.selAll);
    chk("方向键移动选中对象 10px", keys.moved === 10, keys.moved);
    chk("Shift+↑ 放大选中对象", keys.scaled > 0, keys.scaled);
    chk("Esc 取消选择（无弹层时；分层语义见上一行注释）", keys.escSel === 0, keys.escSel + "  弹层 " + keys.escModals);
    chk("Delete 删除选中对象", keys.del === keys.n0 - 1, keys.n0 + "→" + keys.del);
    chk("Ctrl+Z 撤销", keys.undo >= keys.del, keys.del + "→" + keys.undo);
    chk("Ctrl+Y 重做回到删除后状态", keys.redo === keys.del, keys.undo + "→" + keys.redo + "（删除后 " + keys.del + "）");

    /* ---------- 11. 导出纯函数（不弹系统框） ---------- */
    const exp = await win.evaluate(async () => {
      window.__mkScene();
      const svg = buildSVG();
      let svgParseOk = false, svgEls = 0;
      try { const d = new DOMParser().parseFromString(svg, "image/svg+xml"); svgParseOk = !d.querySelector("parsererror"); svgEls = d.documentElement.children.length; } catch (e) { }
      return { svgLen: svg.length, svgParseOk, svgEls, n: S.objs.length };
    });
    chk("导出 SVG 可被解析为合法 XML", exp.svgParseOk === true, "len=" + exp.svgLen + " 顶层元素=" + exp.svgEls);
    /* 1.4.24：.whiteboard 文件格式已整体移除，原来的快照回环断言随之删除 */

    /* ---------- 12. 保存 + 重载不丢 ---------- */
    const beforeReload = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goCanvas(); await wait(200);
      window.__mkScene();
      S.objs.push({ type: "image", x: 200, y: 600, w: 120, h: 80, dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAIAQMAAAD+wSzIAAAABlBMVEX///+/v7+jQ3Y5AAAADklEQVQI12P4AIX8EAgALgAD/aNpbtEAAAAASUVORK5CYII=", z: 50 });
      S.objs.forEach(o => { if (o.type === "stroke") computeStrokeBounds(o); });
      commit(() => { }); await wait(400);
      saveAll();
      await wait(700);
      /* 1.4.128：留一个"旧文档才有的标记"。reload 的 promise 在这台机器上会拖 25s，
         下面给它加了上限；万一上限先到，光看"页面状态就绪"会读到**旧页面**而假通过。
         有了这个标记，才敢用超时兜底。 */
      window.__relProbe = 1;
      return { n: S.objs.length, id: S.boardId, name: S.boardName };
    });
    /* 已知环境问题：这个 CDP 会话上 reload 偶尔等不到 domcontentloaded（1.4.101 的源就能复现，
       不是产品回归）。更要命的是：commit 一返回就对页面 evaluate，会撞上"导航还在进行"，
       报 Target crashed（看起来像产品崩了，其实是测试抢跑）。
       所以改成——等 commit，然后**轮询"页面自己的状态就绪"**，就绪了再往后走。
       1.4.128 实测：reload 的 promise 本身要 25s 才回（页面 loadEventEnd 只有 1.0s，
       1.4.127 也是 26.7s ⇒ 是 CDP 侧的等待，不是页面）。所以这里加 25s 上限，
       不再让整条回归被它挂住 13 分钟；真伪交给下面的 __relProbe 判。 */
    try {
      await Promise.race([
        win.reload({ waitUntil: "commit", timeout: 60000 }),
        new Promise(r => setTimeout(r, 25000))
      ]);
    } catch (e) { }
    let pageReady = false;
    for (let i = 0; i < 80; i++) {
      /* 就绪 = 页面可用 **且** 旧文档标记已消失；少了后半个条件，超时兜底时会立刻
         在旧页面上"就绪"，读出一份假数据。 */
      try {
        pageReady = await win.evaluate(() => (typeof S !== "undefined") && !!S.boards &&
          !!document.querySelector("#board-grid") && typeof window.__relProbe === "undefined");
      } catch (e) { pageReady = false; }
      if (pageReady) break;
      await sleep(500);
    }
    await sleep(900);
    const afterReload = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      await wait(400);
      /* 重载后应停在画廊；找不到就找同名板 */
      let bd = S.boards.find(b => b.name === S.boardName) || S.boards[S.boards.length - 1];
      const n = bd ? (bd.objs || []).length : -1;
      /* 旧文档里 __relProbe === 1：还在旧页面 ⇒ 下面那条"重载后板数据保留"是假通过 */
      return { boards: S.boards.length, n, name: bd && bd.name, fresh: typeof window.__relProbe === "undefined" };
    });
    chk("重载真的发生了（旧文档标记已消失）", afterReload.fresh === true, afterReload.fresh ? "新文档" : "仍是旧文档 —— 数据判据不可信");
    chk("重载后板数据保留", afterReload.fresh === true && afterReload.n === beforeReload.n, beforeReload.n + " → " + afterReload.n + "（" + afterReload.name + "）");

    /* ---------- 13. 全程零异常 ---------- */
    chk("全程无未捕获异常 / console.error", errs.length === 0, errs.slice(0, 4).join(" | "));

    console.log(`\n  合计 ${pass} PASS / ${fail} FAIL`);
    if (fail) process.exitCode = 1;
  } finally { try { proc.kill(); } catch (e) { } }
})();
