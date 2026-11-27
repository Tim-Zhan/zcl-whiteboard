/* check-hotkeys.js —— 全功能快捷键可编辑（1.4.102 新增）
   用户报：「设置里只有一个临时橡皮擦可以让我选快捷键，我需要让所有功能都可以用快捷键，
   我都可以编辑。」

   判据分三层，缺一层就会"看起来能改、实际按了没反应"：
     A 数据层：HK_DEFS 完整、默认无冲突、hkIs 的修饰键严格匹配、清除/恢复语义正确；
     B UI 层：设置栏真的渲染出全部条目、搜索能过滤、点行进录制态、改/清/复原都落库；
     C 端到端：改键之后**真的**按新键才生效、旧键失效（不是只改了字符串）；
               临时橡皮（老功能）在改造后仍然按住生效、松开还原。
   用法：node verify/check-hotkeys.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9781);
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
  newBoard("zhk");
  return __sleep(600).then(() => {
    S.zoom = 1; S.pan = { x: 40, y: 40 }; S.objs = []; S.sel = []; S.history = []; S.histIdx = -1;
    S.hotkeys = {};                    /* 每个用例从默认表出发 */
    try { hkRenderList(); } catch (e) { }
    return { n: HK_DEFS.length };
  });
};
/* 页内：构造一个"只有 code 的按键对象"，专门用来验 hkIs 的匹配语义 */
const MATCH = (args) => {
  const [id, ev] = args;
  return hkIs(id, ev);
};
const DEFAULTS = () => {
  const bad = [], dup = [];
  HK_DEFS.forEach(x => {
    if (!x.id || !x.n || !x.d || !hkParse(x.d)) bad.push(x.id || "?");
  });
  for (let i = 0; i < HK_DEFS.length; i++) {
    for (let j = i + 1; j < HK_DEFS.length; j++) {
      if (HK_DEFS[i].d === HK_DEFS[j].d) dup.push(HK_DEFS[i].id + "=" + HK_DEFS[j].id);
    }
  }
  return { n: HK_DEFS.length, bad, dup, groups: Array.from(new Set(HK_DEFS.map(x => x.g))) };
};
(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-hkck-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  let browser = null;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP("http://127.0.0.1:" + PORT);
    const ctx = browser.contexts()[0];
    let win = null;
    while (!win) { const ps = ctx.pages(); if (ps.length) win = ps[0]; else await sleep(200); }
    await sleep(2200);
    const prep = await win.evaluate(PREP);
    console.log(`快捷键条目 ${prep.n} 条`);

    /* ===== A 数据层 ===== */
    const d = await win.evaluate(DEFAULTS);
    ok(d.n >= 44, "A① 快捷键表覆盖全部功能（≥44 条，原来只有 1 条）", d.n + " 条 / " + d.groups.length + " 组：" + d.groups.join("·"));
    ok(d.bad.length === 0, "A② 每一条都有名称与可解析的默认绑定", d.bad.join(",") || "全部合法");
    ok(d.dup.length === 0, "A③ 默认绑定两两不冲突", d.dup.join(",") || "无重复");

    const m = await win.evaluate(MATCH, ["edit.undo", { code: "KeyZ", ctrlKey: true }]);
    ok(m === true, "A④ Ctrl+Z 命中撤销", String(m));
    const m2 = await win.evaluate(MATCH, ["edit.undo", { code: "KeyZ", ctrlKey: true, shiftKey: true }]);
    ok(m2 === false, "A⑤ 修饰键严格匹配：Ctrl+Shift+Z 不会误命中撤销", String(m2));
    const m3 = await win.evaluate(MATCH, ["edit.undo", { code: "KeyZ", metaKey: true }]);
    ok(m3 === true, "A⑥ Ctrl 绑定同时接受 Meta（跨平台习惯）", String(m3));
    const m4 = await win.evaluate(MATCH, ["view.zoomIn", { code: "Equal", altKey: true, shiftKey: true }]);
    ok(m4 === true, "A⑦ 别名保留：Alt+Shift+= 仍能放大", String(m4));
    /* CapsLock 场景：e.key 会是 "Z"，旧实现按 e.key 判定会失效；这里只给 code，必须命中 */
    const m5 = await win.evaluate(MATCH, ["edit.undo", { code: "KeyZ", key: "Z", ctrlKey: true }]);
    ok(m5 === true, "A⑧ 大写锁定（e.key=\"Z\"）下 Ctrl+Z 依然命中（判定只看 e.code）", String(m5));

    const set = await win.evaluate(() => {
      /* 先测冲突（此刻 undo 还是默认 Ctrl+Z），再改绑 —— 顺序反了会测出"没人占用"的假象 */
      const own = hkOwner("Ctrl+KeyZ", "edit.redo");
      hkSetBinding("edit.undo", "Ctrl+Shift+KeyZ");
      const a = hkIs("edit.undo", { code: "KeyZ", ctrlKey: true, shiftKey: true });
      const b = hkIs("edit.undo", { code: "KeyZ", ctrlKey: true });
      hkSetBinding("edit.undo", "");
      const c = hkIs("edit.undo", { code: "KeyZ", ctrlKey: true, shiftKey: true });
      const cfg = hkGet("edit.undo");
      hkSetBinding("edit.undo", null);
      const e = hkIs("edit.undo", { code: "KeyZ", ctrlKey: true });
      const ls = JSON.parse(localStorage.getItem("wbc.penprefs.v1") || "{}");
      return { newHit: a, oldHit: b, owner: own ? own.id : null, clearedHit: c, cfg, back: e, lsHas: !!(ls.hotkeys && typeof ls.hotkeys === "object") };
    });
    ok(set.newHit === true && set.oldHit === false, "A⑨ 改绑后新键生效、旧键失效", `新=${set.newHit} 旧=${set.oldHit}`);
    ok(set.owner === "edit.undo", "A⑩ 冲突检测能指出占用者（供录制器拒绝重复绑定）", String(set.owner));
    ok(set.clearedHit === false && set.cfg === "", "A⑪ 清除（空串）后该功能不再响应键盘", `cfg=${JSON.stringify(set.cfg)}`);
    ok(set.back === true, "A⑫ 恢复默认后回到原绑定", String(set.back));
    ok(set.lsHas === true, "A⑬ 整张表写进了持久化偏好", String(set.lsHas));

    /* ===== B UI 层 ===== */
    await win.evaluate(() => { $("#settings-rail").classList.add("show"); });
    await sleep(320);
    const ui = await win.evaluate(() => {
      const box = document.getElementById("hk-list");
      const rows = box ? box.querySelectorAll(".hk-row") : [];
      const firstKb = rows.length ? rows[0].querySelector(".hk-key").textContent : "";
      return { rows: rows.length, firstKb, groups: box ? box.querySelectorAll(".hk-group").length : 0 };
    });
    ok(ui.rows === prep.n, "B① 设置栏真的渲染出全部快捷键（不是只渲染一条）", ui.rows + " 行 / " + ui.groups + " 组");
    ok(!!ui.firstKb && ui.firstKb !== "", "B② 每行都显示当前键帽", ui.firstKb);

    const search = await win.evaluate(async () => {
      const si = document.getElementById("hk-search");
      si.value = "橡皮"; si.dispatchEvent(new Event("input"));
      await new Promise(r => setTimeout(r, 60));
      const rows = document.querySelectorAll("#hk-list .hk-row");
      const ids = Array.from(rows).map(r => r.dataset.hkid);
      si.value = ""; si.dispatchEvent(new Event("input"));
      await new Promise(r => setTimeout(r, 60));
      return { filtered: ids.length, hasTemp: ids.indexOf("tempEraser") >= 0, ids: ids.join(","), all: document.querySelectorAll("#hk-list .hk-row").length };
    });
    ok(search.hasTemp && search.filtered > 0 && search.filtered < search.all, "B③ 搜索能过滤（不是把列表清空或全留）", `${search.filtered} 条：${search.ids}`);
    ok(search.all === prep.n, "B③ 清空搜索后恢复全部条目", String(search.all));

    /* 点行 → 进入录制态 → 按新键 */
    await win.evaluate(() => {
      const row = document.querySelector('#hk-list .hk-row[data-hkid="edit.del"]');
      row.click();
    });
    const rec = await win.evaluate(() => ({
      rec: !!document.querySelector('#hk-list .hk-row[data-hkid="edit.del"] .hk-key.rec'),
      flag: S._hkRec === true,
    }));
    ok(rec.rec && rec.flag, "B④ 点一行进入录制态（键帽高亮 + 全局录制锁）", `rec=${rec.rec} flag=${rec.flag}`);

    const typed = await win.evaluate(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyQ", key: "q", altKey: true, ctrlKey: true, bubbles: true }));
      await new Promise(r => setTimeout(r, 80));
      return { bind: hkGet("edit.del"), rec: !!document.querySelector('#hk-list .hk-row[data-hkid="edit.del"] .hk-key.rec'), flag: S._hkRec === true };
    });
    ok(typed.bind === "Ctrl+Alt+KeyQ", "B⑤ 按下组合键后写入新绑定", String(typed.bind));
    ok(!typed.rec && typed.flag === false, "B⑤ 录制结束必须解除全局拦截（否则之后所有快捷键静默失效）", `rec=${typed.rec} flag=${typed.flag}`);

    const conflict = await win.evaluate(async () => {
      const row = document.querySelector('#hk-list .hk-row[data-hkid="edit.redo"]');
      row.click();
      document.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyZ", key: "z", ctrlKey: true, bubbles: true }));
      await new Promise(r => setTimeout(r, 60));
      return { bind: hkGet("edit.redo"), flag: S._hkRec };
    });
    ok(conflict.bind === "Ctrl+KeyY", "B⑥ 录到已被占用的键 → 拒绝写入，原绑定不变", String(conflict.bind));

    const clearBtn = await win.evaluate(async () => {
      const q = () => document.querySelector('#hk-list .hk-row[data-hkid="edit.del"]');
      q().querySelectorAll(".hk-reset")[1].click();     /* ✕ = 清除 */
      await new Promise(r => setTimeout(r, 60));
      const t = q().querySelector(".hk-key").textContent;   /* 必须重新查：列表是整体重建的 */
      q().querySelectorAll(".hk-reset")[0].click();     /* ↺ = 恢复默认 */
      await new Promise(r => setTimeout(r, 60));
      return { cleared: t, back: hkGet("edit.del"), shown: q().querySelector(".hk-key").textContent };
    });
    ok(clearBtn.cleared === "未设置", "B⑦ ✕ 清除：键帽显示「未设置」", clearBtn.cleared);
    ok(clearBtn.back === "Delete" && clearBtn.shown === "Del", "B⑦ ↺ 恢复默认：回到 Delete 且键帽同步", `${clearBtn.back} / ${clearBtn.shown}`);

    const resetAll = await win.evaluate(async () => {
      hkSetBinding("edit.undo", "Ctrl+Alt+KeyU");
      const row = document.querySelector('#settings-rail .sr-item[data-sr="hotkey-reset-all"]');
      row.click();
      await new Promise(r => setTimeout(r, 60));
      const ls = JSON.parse(localStorage.getItem("wbc.penprefs.v1") || "{}");
      return { back: hkGet("edit.undo"), hotkeys: JSON.stringify(ls.hotkeys || {}) };
    });
    ok(resetAll.back === "Ctrl+KeyZ", "B⑧ 「全部恢复默认」把改过的键位一并复原", String(resetAll.back));

    /* ===== C 端到端 ===== */
    const e2e = await win.evaluate(async () => {
      const sleep = window.__sleep;
      /* 造三条历史：两个矩形 */
      commit(() => {
        S.objs.push({ type: "shape", kind: "rect", x: 60, y: 60, w: 120, h: 80, color: "#1f1f1f", z: 1 });
      });
      commit(() => {
        S.objs.push({ type: "shape", kind: "rect", x: 240, y: 60, w: 120, h: 80, color: "#1f1f1f", z: 2 });
      });
      await sleep(30);
      const n0 = S.objs.length;
      hkSetBinding("edit.undo", "Ctrl+Shift+KeyZ");
      document.activeElement && document.activeElement.blur && document.activeElement.blur();
      /* 旧键：不许撤销 */
      document.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyZ", key: "z", ctrlKey: true, bubbles: true }));
      await sleep(120);
      const nOld = S.objs.length;
      /* 新键：必须撤销 */
      document.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyZ", key: "z", ctrlKey: true, shiftKey: true, bubbles: true }));
      await sleep(160);
      const nNew = S.objs.length;
      hkSetBinding("edit.undo", null);
      return { n0, nOld, nNew };
    });
    ok(e2e.nOld === e2e.n0, "C① 改绑后旧键 Ctrl+Z 不再触发撤销", `${e2e.n0} → ${e2e.nOld}`);
    ok(e2e.nNew === e2e.n0 - 1, "C② 改绑后新键 Ctrl+Shift+Z 真的撤销了一个对象", `${e2e.nOld} → ${e2e.nNew}`);

    /* 工具键：改 Alt+X（橡皮）之后，新键切工具，旧键不动 */
    const toolE2E = await win.evaluate(async () => {
      const sleep = window.__sleep;
      setTool("pen");
      hkSetBinding("tool.eraser", "Ctrl+Alt+KeyE");
      document.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyX", altKey: true, bubbles: true }));
      await sleep(80);
      const oldT = S.tool;
      document.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyE", ctrlKey: true, altKey: true, bubbles: true }));
      await sleep(80);
      const newT = S.tool;
      hkSetBinding("tool.eraser", null);
      setTool("pen");
      return { oldT, newT };
    });
    ok(toolE2E.oldT === "pen" && toolE2E.newT === "eraser", "C③ 工具切换键同样受改绑影响（旧键不切、新键切）", `旧键=${toolE2E.oldT} 新键=${toolE2E.newT}`);

    /* 老功能回归：临时橡皮按住生效、松开还原 */
    const temp = await win.evaluate(async () => {
      const sleep = window.__sleep;
      hkSetBinding("tempEraser", null);
      setTool("pen");
      document.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyE", key: "e", bubbles: true }));
      await sleep(60);
      const down = S.tool;
      document.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyE", key: "e", bubbles: true }));
      await sleep(60);
      return { down, up: S.tool };
    });
    ok(temp.down === "eraser" && temp.up === "pen", "C④ 临时橡皮仍按住生效、松开还原（改造没打断老链路）", `按下=${temp.down} 松开=${temp.up}`);

    /* 按住平移键后再松开修饰键：不允许卡住（1.4.102 的记账口径） */
    const panRec = await win.evaluate(async () => {
      const sleep = window.__sleep;
      const seq = [];
      document.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true }));
      await sleep(40); seq.push(!!S._spaceDown);
      document.dispatchEvent(new KeyboardEvent("keyup", { code: "Space", key: " ", bubbles: true }));
      await sleep(40); seq.push(!!S._spaceDown);
      return seq;
    });
    ok(panRec[0] === true && panRec[1] === false, "C⑤ 空格临时平移按下/抬起成对生效（记账键，不靠重新匹配）", JSON.stringify(panRec));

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
