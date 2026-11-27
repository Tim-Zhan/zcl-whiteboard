/* 官方引擎健壮性回归（1.4.74）
   用户报：「每次都提示官方引擎不可用，让它能够调用，实在调用不了给它去了」。
   查下来是 **数据脏** 而不是引擎坏：helper 对点里任何 `null` 字段都会 rc=1 崩掉，
   而 JS 的 NaN 经 JSON.stringify 正好变成 null —— 老归档 / 导入的 SVG 路径里一旦有 NaN，
   整批请求就废，页面上就是那句"暂时不可用"，而且每次用到都再来一次。

   这个套件钉四条：
     ① 脏数据（NaN 坐标 / null 压力 / 越界压力）必须被**洗干净**后再发，引擎照样给出正确结果；
     ② 整条都脏 → 静默返回 `no-valid-points`，**不算一次失败**（不弹提示、不触发熔断）；
     ③ 连续失败 3 次 → 本会话停用，后续调用 0ms 返回 `disabled`，且**主进程调用次数不再增长**；
     ④ 停用期间的提示**只出现一次**（用户原话"每次都提示"就是这条）。

   用法：node verify/check-inkrobust.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9630);
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  let pass = 0, fail = 0;
  const ok = (c, m, x) => { if (c) { pass++; console.log("  PASS " + m + (x ? "   [" + x + "]" : "")); } else { fail++; console.log("  FAIL " + m + (x ? "   [" + x + "]" : "")); } };
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-inkrobust-" + process.pid)], { stdio: "ignore", env });
  try {
    let ready = false;
    for (let i = 0; i < 140 && !ready; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); ready = r.ok; } catch (e) { } if (!ready) await sleep(400); }
    if (!ready) throw new Error("CDP 未就绪");
    const br = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = br.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(3000);
    const errs = []; win.on("pageerror", e => errs.push(String((e && e.message) || e)));

    /* ---------- ① 脏数据洗净 ---------- */
    const dirty = await win.evaluate(async () => {
      const mk = () => {
        const a = [];
        for (let i = 0; i <= 60; i++) { const t = i / 60 * Math.PI * 2; a.push({ x: 200 + 80 * Math.cos(t), y: 200 + 80 * Math.sin(t), t: i * 4, p: 0.62 }); }
        return a;
      };
      const base = mk();
      /* 一个 NaN 坐标、一个 null 压力、一个越界压力（1.8）、一个 NaN 时间 */
      const dirtyPts = base.slice();
      dirtyPts[7] = { ...dirtyPts[7], x: NaN };
      dirtyPts[13] = { ...dirtyPts[13], p: null };
      dirtyPts[19] = { ...dirtyPts[19], p: 1.8 };
      dirtyPts[23] = { ...dirtyPts[23], t: NaN };
      /* 直接喂"未清洗"的数组，验证 inkEngineCall 自己会洗 */
      const raw = dirtyPts.map(p => [p.x, p.y, p.t || 0, p.p == null ? 0.5 : p.p]);
      const cleaned = inkCleanStrokes([raw]);
      const r = await inkEngineCall({ strokes: [raw] });
      return {
        cleanedPts: cleaned.length ? cleaned[0].length : 0,
        rawPts: raw.length,
        allFinite: cleaned.length ? cleaned[0].every(q => isFinite(q[0]) && isFinite(q[1]) && isFinite(q[2]) && q[3] >= 0 && q[3] <= 1) : false,
        shapes: (r && r.shapes || []).length,
        kind: r && r.shapes && r.shapes[0] ? r.shapes[0].kind : null,
        err: r && r.error || null
      };
    });
    console.log("  脏数据：" + JSON.stringify(dirty));
    ok(dirty.cleanedPts === dirty.rawPts - 1, "① 非有限坐标的点被丢掉（其余保留）", `${dirty.rawPts} → ${dirty.cleanedPts}`);
    ok(dirty.allFinite, "① 清洗后所有点都是有限值、压力夹在 [0,1]");
    ok(!dirty.err && dirty.shapes === 1 && dirty.kind === "Circle", "① 带 NaN/null 的笔画仍被引擎正确识别为 Circle",
      `shapes=${dirty.shapes} kind=${dirty.kind} err=${dirty.err}`);

    /* ---------- ② 整条脏 → 静默失败，不计入熔断 ---------- */
    const allBad = await win.evaluate(async () => {
      const before = window.__inkEngine();
      const bad = Array.from({ length: 30 }, () => [NaN, NaN, 0, 0.5]);
      const r = await inkEngineCall({ strokes: [bad] });
      const after = window.__inkEngine();
      return { err: r && r.error, failsBefore: before.fails, failsAfter: after.fails, callsBefore: before.calls, callsAfter: after.calls };
    });
    console.log("  全脏：" + JSON.stringify(allBad));
    ok(allBad.err === "no-valid-points", "② 整条都非法时返回 no-valid-points（不发请求）", "err=" + allBad.err);
    ok(allBad.failsAfter === allBad.failsBefore, "② 我们自己数据脏不算引擎失败（不触发熔断）", `${allBad.failsBefore} → ${allBad.failsAfter}`);

    /* ---------- ③④ 熔断与"只提示一次" ---------- */
    const breaker = await win.evaluate(async () => {
      /* 包一层 toast 计数（toast 是全局函数声明，window.toast 即同一个绑定） */
      const _t = window.toast;
      let n = 0;
      window.toast = function () { n++; return _t.apply(this, arguments); };
      window.__engWarned = 0;
      _engState.fails = 0; _engState.disabled = false;

      /* 模拟连续失败：直接把 fails 推到 3 再走失败处理，等价于三次真失败 */
      _engState.fails = 3; _engState.why = "模拟失败";
      inkEngineFail();
      const t1 = n;
      /* 停用后：即使再调 3 次也不许再弹提示、也不许再进主进程 */
      const before = await window.inkBridge.stats();
      let r1 = null, r2 = null, r3 = null;
      r1 = await inkEngineCall({ strokes: [[[0, 0, 0, 0.5], [10, 10, 1, 0.5]]] });
      r2 = await inkEngineCall({ strokes: [[[0, 0, 0, 0.5], [20, 20, 1, 0.5]]] });
      r3 = await inkEngineCall({ strokes: [[[0, 0, 0, 0.5], [30, 30, 1, 0.5]]] });
      const after = await window.inkBridge.stats();
      const t2 = n;
      const st = window.__inkEngine();
      window.toast = _t;
      /* 复位，别把后面（以及用户）的会话带进停用态 */
      window.__inkEngineReset();
      return {
        disabled: st.disabled, toastAfterFuse: t1, toastLater: t2,
        errors: [r1 && r1.error, r2 && r2.error, r3 && r3.error],
        callsBefore: before.calls, callsAfter: after.calls,
        resetDisabled: window.__inkEngine().disabled, warned: window.__engWarned
      };
    });
    console.log("  熔断：" + JSON.stringify(breaker));
    ok(breaker.disabled === true, "③ 连续失败 3 次后本会话停用", "disabled=" + breaker.disabled);
    ok(breaker.errors.every(e => e === "disabled"), "③ 停用后所有调用立刻返回 disabled（0ms，不再进主进程）", JSON.stringify(breaker.errors));
    ok(breaker.callsAfter === breaker.callsBefore, "③ 停用后主进程的引擎调用次数不再增长", `${breaker.callsBefore} → ${breaker.callsAfter}`);
    ok(breaker.toastAfterFuse === 1 && breaker.toastLater === 1, "④ 停用提示只出现一次（不会反复弹）",
      `熔断时 ${breaker.toastAfterFuse} 次，之后又调 3 次仍是 ${breaker.toastLater} 次`);
    ok(breaker.resetDisabled === false, "④ __inkEngineReset() 能恢复尝试（诊断/后续会话用）");

    ok(errs.length === 0, "⑤ 无页面异常", errs.slice(0, 2).join(" | "));
    console.log(`\n  结果：${pass} PASS / ${fail} FAIL`);
    console.log(`__WB_RESULT__ pass=${pass} fail=${fail}`);
    try { await br.close(); } catch (e) { }
  } catch (e) {
    console.log("  异常：" + ((e && e.stack) || e));
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + (fail + 1));
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})();
