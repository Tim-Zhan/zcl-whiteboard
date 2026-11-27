/* check-hkhold.js —— 快捷键「长按切换」+ 这一节的动效（1.4.106 新增）
   用户报：「快捷键在旁边再帮我加一个功能，长按切换（从当前使用的工具切换到快捷键指定的工具，
   松手后再切回之前使用的工具）。优化动效动画特效等，太简陋了。」

   判据分四层，缺一层就会"看起来能点、按下去没反应"或"按了不还原"：
     A 数据层：只有工具类可长按；默认全关；非工具类拒绝开启；
     B UI 层：芯片只出现在 13 个工具行、点一下能开/能关、落库、重渲染后仍保持、
               展开文案（disclosure）真的把行撑开了；
     C 端到端：开长按 → 按住切过去/松手还原；没开 → 按一下永远切过去（老语义没被改）；
               按住期间手动换工具不被抢回；两键叠层按栈还原；修饰键先松也能还原；
               笔槽键连颜色一起还原；输入框里不触发；失焦兜底还原；
     D 动效层：行的入场动画、芯片/键帽的过渡、左侧强调竖条真的挂上了（不是只写在注释里）。
   用法：node build/verify/check-hkhold.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9791);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return; } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}
let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

const PREP = () => {
  window.__sleep = ms => new Promise(r => setTimeout(r, ms));
  newBoard("zhh");
  return __sleep(600).then(() => {
    S.zoom = 1; S.pan = { x: 40, y: 40 }; S.objs = []; S.sel = []; S.history = []; S.histIdx = -1;
    S.hotkeys = {};          /* 每个用例从默认表出发 */
    S.hkHold = {};           /* 每个用例从"全关"出发 */
    S._holdStack = [];
    try { hkRenderList(); } catch (e) { }
    try { $("#settings-rail").classList.add("show"); } catch (e) { }
    setTool("pen", true);
    return { n: HK_DEFS.length, holdable: HK_HOLDABLE.length };
  });
};
/* 页内小工具：构造按键事件（只给 code / 修饰键，模拟物理键位） */
const KEY = (args) => {
  const [type, code, mods] = args;
  const ev = new KeyboardEvent(type, Object.assign({ code, key: "", bubbles: true }, mods || {}));
  (document.activeElement && document.activeElement !== document.body ? document.activeElement : document).dispatchEvent(ev);
  return true;
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-hkhold-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  let browser = null;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP("http://127.0.0.1:" + PORT);
    const ctx = browser.contexts()[0];
    let win = null;
    while (!win) { const ps = ctx.pages(); if (ps.length) win = ps[0]; else await sleep(200); }
    await sleep(2200);
    const prep = await win.evaluate(PREP);
    console.log(`快捷键 ${prep.n} 条 / 可长按 ${prep.holdable} 条`);

    /* ===== A 数据层 ===== */
    const a = await win.evaluate(() => {
      const allExist = HK_HOLDABLE.every(id => HK_DEFS.some(x => x.id === id));
      const noneEdit = HK_HOLDABLE.every(id => !/^(edit|file|view|win|cmd)\./.test(id));
      const defOff = Object.keys(S.hkHold || {}).length === 0;
      hkHoldSet("edit.undo", true);                 /* 非工具类：必须拒绝 */
      const reject = hkHoldOn("edit.undo") === false;
      hkHoldSet("tool.eraser", true);               /* 工具类：必须接受 */
      const accept = hkHoldOn("tool.eraser") === true;
      hkHoldSet("tool.eraser", false);
      const back = hkHoldOn("tool.eraser") === false;
      return { allExist, noneEdit, defOff, reject, accept, back, n: HK_HOLDABLE.length };
    });
    ok(a.n === 13, "A① 可长按条目 = 13 个工具键（笔/橡皮/荧光/激光/标尺/选择/套索/文本/便签/形状/3 个笔槽）", String(a.n));
    ok(a.allExist, "A② 这些 id 全部存在于快捷键表（没有拼错的幽灵条目）", String(a.allExist));
    ok(a.noneEdit, "A③ 编辑/文件/视图类不在可长按名单里（按一下就结束，没有松手还原可言）", String(a.noneEdit));
    ok(a.defOff, "A④ 默认全关（不替老用户改掉「按一下切过去」的习惯）", String(a.defOff));
    ok(a.reject, "A⑤ 给非工具类开长按会被拒绝（不留下无效标记）", String(a.reject));
    ok(a.accept && a.back, "A⑥ 工具类开关能落、能撤", `开=${a.accept} 关=${a.back}`);

    /* ===== B UI 层 ===== */
    const b = await win.evaluate(async () => {
      const sleep = window.__sleep;
      hkRenderList();
      await sleep(60);
      const chips = document.querySelectorAll("#hk-list .hk-hold");
      const onEditRow = !!document.querySelector('.hk-row[data-hkid="edit.undo"] .hk-hold');
      const onEraserRow = !!document.querySelector('.hk-row[data-hkid="tool.eraser"] .hk-hold');
      /* 点芯片 = 开（点完列表会整体重建，必须重新查节点） */
      document.querySelector('.hk-hold[data-hkhold="tool.eraser"]').click();
      await sleep(80);
      const afterOn = {
        flag: hkHoldOn("tool.eraser"),
        cls: document.querySelector('.hk-hold[data-hkhold="tool.eraser"]').classList.contains("on"),
        row: document.querySelector('.hk-row[data-hkid="tool.eraser"]').classList.contains("hold-on"),
      };
      const ls = JSON.parse(localStorage.getItem("wbc.penprefs.v1") || "{}");
      const saved = !!(ls.hkHold && ls.hkHold["tool.eraser"] === true);
      /* 重渲染后仍保持 */
      hkRenderList(); await sleep(40);
      const keep = document.querySelector('.hk-hold[data-hkhold="tool.eraser"]').classList.contains("on");
      /* 展开文案：行被撑高（disclosure），且 .hk-note 里点出了键帽 */
      const rowEl = document.querySelector('.hk-row[data-hkid="tool.eraser"]');
      const noteH = rowEl.querySelector(".hk-note").getBoundingClientRect().height;
      const noteTx = rowEl.querySelector(".hk-note").textContent;
      const closedH = document.querySelector('.hk-row[data-hkid="tool.hl"] .hk-note').getBoundingClientRect().height;
      /* 再点一下 = 关 */
      document.querySelector('.hk-hold[data-hkhold="tool.eraser"]').click();
      await sleep(80);
      const afterOff = {
        flag: hkHoldOn("tool.eraser"),
        cls: document.querySelector('.hk-hold[data-hkhold="tool.eraser"]').classList.contains("on"),
      };
      return { chips: chips.length, onEditRow, onEraserRow, afterOn, saved, keep, noteH, closedH, noteTx, afterOff };
    });
    ok(b.chips === 13, "B① 只有 13 个工具行渲染出「长按」芯片", b.chips + " 个");
    ok(!b.onEditRow && b.onEraserRow, "B② 芯片长在工具行上、编辑行没有", `编辑=${b.onEditRow} 橡皮=${b.onEraserRow}`);
    ok(b.afterOn.flag && b.afterOn.cls && b.afterOn.row, "B③ 点芯片开启：状态 + 芯片高亮 + 整行标记都到位", JSON.stringify(b.afterOn));
    ok(b.saved, "B④ 开关写进了持久化偏好（重开软件仍生效）", String(b.saved));
    ok(b.keep, "B⑤ 列表整体重建后开关仍然保持（不是只改了当前 DOM）", String(b.keep));
    ok(b.noteH > 8 && b.closedH < 2, "B⑥ 开启后行下方展开一句说明（关闭的行高度为 0）", `开=${b.noteH.toFixed(1)}px 关=${b.closedH.toFixed(1)}px`);
    ok(/按住/.test(b.noteTx) && /松手/.test(b.noteTx), "B⑦ 展开的文案说清了「按住切过去、松手还原」", b.noteTx.trim().slice(0, 40));
    ok(!b.afterOff.flag && !b.afterOff.cls, "B⑧ 再点一下关闭（不会越点越乱）", JSON.stringify(b.afterOff));

    const resetAll = await win.evaluate(async () => {
      const sleep = window.__sleep;
      hkHoldSet("tool.eraser", true); hkHoldSet("tool.lasso", true);
      document.querySelector('#settings-rail .sr-item[data-sr="hotkey-reset-all"]').click();
      await sleep(80);
      return { n: Object.keys(S.hkHold || {}).length, cls: !!document.querySelector('.hk-hold.on') };
    });
    ok(resetAll.n === 0 && !resetAll.cls, "B⑨ 「全部恢复默认」把长按开关一起关掉（同一份配置）", JSON.stringify(resetAll));

    /* ===== C 端到端 ===== */
    const c1 = await win.evaluate(async () => {
      const sleep = window.__sleep;
      hkSetBinding("tool.eraser", null);      /* Alt+X */
      hkSetBinding("tool.pen", null);         /* Alt+W */
      hkHoldSet("tool.eraser", true);
      setTool("pen", true);
      const press = () => document.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyX", key: "x", altKey: true, bubbles: true }));
      const release = () => document.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyX", key: "x", bubbles: true }));
      press(); await sleep(40); const down = S.tool;
      release(); await sleep(40); const up = S.tool;
      return { down, up };
    });
    ok(c1.down === "eraser" && c1.up === "pen", "C① 开了长按：按住切到橡皮、松手回到笔", `按下=${c1.down} 松手=${c1.up}`);

    const c2 = await win.evaluate(async () => {
      const sleep = window.__sleep;
      hkHoldSet("tool.eraser", false);          /* 关掉长按 */
      setTool("pen", true);
      document.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyX", key: "x", altKey: true, bubbles: true }));
      await sleep(40); const down = S.tool;
      document.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyX", key: "x", bubbles: true }));
      await sleep(40); const up = S.tool;
      return { down, up };
    });
    ok(c2.down === "eraser" && c2.up === "eraser", "C② 没开长按：按一下就是切过去，松手不还原（老语义原样保留）", `按下=${c2.down} 松手=${c2.up}`);

    const c3 = await win.evaluate(async () => {
      const sleep = window.__sleep;
      hkHoldSet("tool.eraser", true);
      setTool("pen", true);
      document.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyX", key: "x", altKey: true, bubbles: true }));
      await sleep(40);
      setTool("lasso", true);                    /* 按住期间自己换了工具 */
      document.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyX", key: "x", bubbles: true }));
      await sleep(40);
      const t = S.tool;
      hkHoldSet("tool.eraser", false);
      setTool("pen", true);
      return { t };
    });
    ok(c3.t === "lasso", "C③ 按住期间手动换了工具 → 松手不把工具抢回去", c3.t);

    const c4 = await win.evaluate(async () => {
      const sleep = window.__sleep;
      hkSetBinding("tool.ruler", null);          /* Alt+R */
      hkHoldSet("tool.eraser", true); hkHoldSet("tool.ruler", true);
      setTool("pen", true);
      const kd = (code, alt) => document.dispatchEvent(new KeyboardEvent("keydown", { code, altKey: !!alt, bubbles: true }));
      const ku = code => document.dispatchEvent(new KeyboardEvent("keyup", { code, bubbles: true }));
      kd("KeyX", 1); await sleep(30); const t1 = S.tool;    /* 橡皮 */
      kd("KeyR", 1); await sleep(30); const t2 = S.tool;    /* 标尺（叠在橡皮上） */
      ku("KeyR");    await sleep(30); const t3 = S.tool;    /* 应该是橡皮 */
      ku("KeyX");    await sleep(30); const t4 = S.tool;    /* 应该是笔 */
      hkHoldSet("tool.eraser", false); hkHoldSet("tool.ruler", false);
      setTool("pen", true);
      return { t1, t2, t3, t4 };
    });
    ok(c4.t1 === "eraser" && c4.t2 === "ruler" && c4.t3 === "eraser" && c4.t4 === "pen",
      "C④ 两键叠层按栈还原：笔→橡皮→标尺，先松标尺回橡皮、再松橡皮回笔",
      `${c4.t1}→${c4.t2}→${c4.t3}→${c4.t4}`);

    const c5 = await win.evaluate(async () => {
      const sleep = window.__sleep;
      /* 这一条要验的是"抬起时只比物理键 code"：绑定本身带 Ctrl+Alt，用户先松两个修饰键、最后松主键 */
      hkSetBinding("tool.eraser", "Ctrl+Alt+KeyX");
      hkHoldSet("tool.eraser", true);
      setTool("pen", true);
      document.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyX", key: "x", altKey: true, ctrlKey: true, bubbles: true }));
      await sleep(30); const down = S.tool;
      /* 先松修饰键、再松主键：抬起事件里没有 Alt/Ctrl */
      document.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyX", key: "x", bubbles: true }));
      await sleep(30); const up = S.tool;
      hkHoldSet("tool.eraser", false); hkSetBinding("tool.eraser", null); setTool("pen", true);
      return { down, up };
    });
    ok(c5.down === "eraser" && c5.up === "pen", "C⑤ 先松修饰键再松主键也能还原（抬起只比物理键 code，不重新匹配绑定）", `按下=${c5.down} 松手=${c5.up}`);

    const c6 = await win.evaluate(async () => {
      const sleep = window.__sleep;
      hkHoldSet("pen.slot2", true);
      setTool("pen", true);
      S.penSlot = "black"; S.color = "#000000";
      document.dispatchEvent(new KeyboardEvent("keydown", { code: "Digit2", key: "2", altKey: true, bubbles: true }));
      await sleep(40);
      const down = { tool: S.tool, slot: S.penSlot, color: S.color };
      document.dispatchEvent(new KeyboardEvent("keyup", { code: "Digit2", bubbles: true }));
      await sleep(40);
      const up = { tool: S.tool, slot: S.penSlot, color: S.color };
      hkHoldSet("pen.slot2", false);
      return { down, up };
    });
    ok(c6.down.slot === "red" && c6.up.slot === "black" && c6.up.color === "#000000",
      "C⑥ 笔槽键长按：颜色/槽位跟着切、松手一起还原（不只剩工具对）",
      `按住=${c6.down.slot}/${c6.down.color} 松手=${c6.up.slot}/${c6.up.color}`);

    const c7 = await win.evaluate(async () => {
      const sleep = window.__sleep;
      hkHoldSet("tool.eraser", true);
      setTool("pen", true);
      const si = document.getElementById("hk-search");
      si.focus();
      si.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyX", key: "x", altKey: true, bubbles: true }));
      await sleep(40);
      const t = S.tool;
      si.blur();
      hkHoldSet("tool.eraser", false); setTool("pen", true);
      return { t };
    });
    ok(c7.t === "pen", "C⑦ 焦点在输入框里按长按键不触发（不会一边打字一边换工具）", c7.t);

    const c8 = await win.evaluate(async () => {
      const sleep = window.__sleep;
      hkHoldSet("tool.eraser", true);
      setTool("pen", true);
      document.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyX", key: "x", altKey: true, bubbles: true }));
      await sleep(30); const down = S.tool;
      window.dispatchEvent(new Event("blur"));            /* 窗口失焦（拿不到 keyup） */
      await sleep(40); const after = S.tool;
      hkHoldSet("tool.eraser", false); setTool("pen", true);
      return { down, after };
    });
    ok(c8.down === "eraser" && c8.after === "pen", "C⑧ 窗口失焦时兜底还原（否则橡皮会一直粘着）", `按下=${c8.down} 失焦后=${c8.after}`);

    const c9 = await win.evaluate(async () => {
      const sleep = window.__sleep;
      hkHoldSet("tool.eraser", true);
      setTool("pen", true);
      for (let i = 0; i < 3; i++) document.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyX", key: "x", altKey: true, repeat: i > 0, bubbles: true }));
      await sleep(30);
      const depth = (S._holdStack || []).length;
      document.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyX", bubbles: true }));
      await sleep(30);
      const t = S.tool;
      hkHoldSet("tool.eraser", false); setTool("pen", true);
      return { depth, t };
    });
    ok(c9.depth === 1 && c9.t === "pen", "C⑨ 系统重复按键（repeat）不会把栈叠成多层，一次松手就还原", `栈深=${c9.depth} 松手=${c9.t}`);

    /* ===== D 动效层 ===== */
    const d = await win.evaluate(async () => {
      const sleep = window.__sleep;
      document.documentElement.setAttribute("data-motion", "exquisite");
      try { MO.railIn(); } catch (e) { }
      hkRenderList();
      await sleep(40);
      const row = document.querySelector('.hk-row[data-hkid="tool.eraser"]');
      const chip = document.querySelector('.hk-hold[data-hkhold="tool.eraser"]');
      const cs = getComputedStyle(row);
      const before = getComputedStyle(row, "::before");
      const csChip = getComputedStyle(chip);
      const csKey = getComputedStyle(row.querySelector(".hk-key"));
      const anim = cs.animationName;
      const iVal = row.style.getPropertyValue("--i");
      const legend = !!document.querySelector(".hk-legend");
      const sticky = getComputedStyle(document.querySelector("#hk-list .hk-group")).position;
      return {
        anim, iVal: iVal || "(空)", legend, sticky,
        rowTrans: cs.transitionDuration, chipTrans: csChip.transitionDuration,
        keyTrans: csKey.transitionDuration, barW: before.width, barX: before.left,
        chipH: chip.getBoundingClientRect().height, rowH: row.getBoundingClientRect().height,
      };
    });
    ok(d.anim === "hkRowIn" && d.iVal !== "(空)", "D① 每行有错峰入场动画（animation: hkRowIn + --i 序号）", `${d.anim} / --i=${d.iVal}`);
    ok(d.legend, "D② 快捷键区里有「长按」图例（先解释再让用户点）", String(d.legend));
    ok(d.sticky === "sticky", "D③ 分组标题吸顶（59 行滚起来仍知道在哪一组）", d.sticky);
    ok(parseFloat(d.chipTrans) > 0 && parseFloat(d.keyTrans) > 0 && parseFloat(d.rowTrans) > 0,
      "D④ 芯片/键帽/整行都有过渡时长（不是瞬间硬切）",
      `行 ${d.rowTrans} 芯片 ${d.chipTrans} 键帽 ${d.keyTrans}`);
    ok(d.barW === "2px", "D⑤ 悬停引导用左侧 2px 强调竖条（CSS 真的生效）", `${d.barW} @ ${d.barX}`);
    ok(d.chipH >= 17 && d.chipH <= 21, "D⑥ 芯片高度 19px：不撑高行（行高保持紧凑）", `芯片=${d.chipH} 行=${d.rowH}`);

    const d2 = await win.evaluate(async () => {
      const sleep = window.__sleep;
      const rail = document.getElementById("settings-rail");
      rail.classList.add("show");
      hkSetBinding("tool.eraser", null);
      hkHoldSet("tool.eraser", true);
      await sleep(30);
      setTool("pen", true);
      document.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyX", altKey: true, bubbles: true }));
      await sleep(30);
      const holding = !!document.querySelector('.hk-hold[data-hkhold="tool.eraser"].ph');
      document.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyX", bubbles: true }));
      await sleep(30);
      const after = !!document.querySelector('.hk-hold[data-hkhold="tool.eraser"].ph');
      hkHoldSet("tool.eraser", false);
      setTool("pen", true);
      return { holding, after };
    });
    ok(d2.holding && !d2.after, "D⑦ 真正按住时芯片有「生效中」呼吸态，松手即灭（设置栏开着时可见）", `按住=${d2.holding} 松手=${d2.after}`);

    console.log(`\n合计 ${pass} PASS / ${fail} FAIL`);
  } catch (e) {
    console.log("ERROR " + (e && e.stack || e));
    fail++;
  } finally {
    try { if (browser) await browser.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
    setTimeout(() => process.exit(fail ? 1 : 0), 300);
  }
})();
