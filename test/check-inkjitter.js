/* 笔迹预测"末端跳动"回归（1.4.75）
   用户：「画线感觉最新画出来的线条末端在跳，一边画一边跳，好难受」。
   根因在 1.4.73 换成 `getPredictedEvents()` 之后：
     ① 系统预测点本身在跳，而我们每帧把 `pred` **整条替换** → 末端一前一后；
     ② 同笔里有的 move 有系统点、有的没有 → 在"系统点"和"外推"之间来回切，尾巴长度忽长忽短；
     ③ 无方向/幅度门限 → 拐弯时预测点甩到笔尖外侧再弹回；多点预测（最多 3 个 + 1.55× 的长点）
        就是"长尾巴回弹"的来源。

   本套件用**人为抽风的预测点**（比真机更极端）量三件事：
     ① 末端不许往回跳（相邻两帧预测点沿运动方向后退 ≤ 4px）；
     ② 末端的领先量必须封顶（≤18.5px），且永远在笔尖前方（不许落到笔尖后面）；
     ③ 一笔之内预测**来源不切换**（`_predSrc` 恒定）；
     ④ 抽风到"前后翻转"时**不许**自动关闭预测开关（1.4.143 起开关只归用户），
        降级只作用于本笔：后面几帧停止外推，且不弹任何提示。

   用法：node verify/check-inkjitter.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9660);
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  let pass = 0, fail = 0;
  const ok = (c, m, x) => { if (c) { pass++; console.log("  PASS " + m + (x ? "   [" + x + "]" : "")); } else { fail++; console.log("  FAIL " + m + (x ? "   [" + x + "]" : "")); } };
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1.5",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-inkjit-" + process.pid)], { stdio: "ignore", env });
  try {
    let ready = false;
    for (let i = 0; i < 140 && !ready; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); ready = r.ok; } catch (e) { } if (!ready) await sleep(400); }
    if (!ready) throw new Error("CDP 未就绪");
    const br = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = br.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || br.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(3200);
    const errs = []; win.on("pageerror", e => errs.push(String((e && e.message) || e)));

    const setup = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const id = "jit-" + Date.now();
      S.boards.push({ id: id, name: "jit", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(id); await wait(500); goCanvas(); await wait(200);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 };
      S.tool = "pen"; S.inkPredictionOn = true;
      bumpScene(); _forceFull = true; draw(); await wait(150);

      /* 人为抽风的预测点：比真机更极端，用来逼出"末端跳" */
      window.__predMode = "noisy";
      window.__predK = 0;
      window.__lastC = { x: 0, y: 0 };
      function mkPE(x, y) {
        return new PointerEvent("pointermove", {
          pointerId: 9, pointerType: "pen", isPrimary: true, buttons: 1,
          pressure: 0.6, clientX: x, clientY: y, bubbles: true
        });
      }
      if (!PointerEvent.prototype.__jitPatched) {
        PointerEvent.prototype.getPredictedEvents = function () {
          const mode = window.__predMode;
          if (!mode || mode === "none") return [];
          const c = window.__lastC, k = ++window.__predK;
          if (mode === "noisy") {
            /* 真实驱动的典型症状：方向对、但**领先量忽远忽近**（4~34px），
               外加一点横向抖动。这正是"尾巴一伸一缩"的来源。 */
            const dx = 4 + (k % 6) * 6;
            const dy = (k % 2 ? 1 : -1) * 3;
            return [mkPE(c.x + dx, c.y + dy), mkPE(c.x + dx + 14, c.y + dy * 2)];
          }
          if (mode === "flip") {
            /* 前后翻转：一半帧在笔尖前、一半在后面（真实驱动偶发） */
            const sgn = (k % 2 ? 1 : -1);
            return [mkPE(c.x + sgn * 15, c.y)];
          }
          return [];
        };
        PointerEvent.prototype.__jitPatched = 1;
      }
      return { hostOk: !!document.getElementById("canvas-holder") };
    });
    ok(setup.hostOk, "① 画布容器就绪");

    /* 一笔画 40 个真实点（每步 +7px），逐帧记录 笔尖 / 预测点 */
    const trace = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const host = document.getElementById("canvas-holder");
      const r = host.getBoundingClientRect();
      const fire = (type, x, y) => {
        window.__lastC = { x: r.left + x, y: r.top + y };
        host.dispatchEvent(new PointerEvent(type, {
          pointerId: 9, pointerType: "pen", isPrimary: true, buttons: type === "pointerup" ? 0 : 1,
          pressure: type === "pointerup" ? 0 : 0.6, clientX: r.left + x, clientY: r.top + y, bubbles: true
        }));
      };
      const frames = [];
      fire("pointerdown", 260, 320);
      for (let i = 1; i <= 40; i++) {
        fire("pointermove", 260 + i * 7, 320);
        const d = S.drawing;
        frames.push({
          tip: d && d.points && d.points.length ? { x: d.points[d.points.length - 1].x, y: d.points[d.points.length - 1].y } : null,
          pred: d && d.pred && d.pred.length ? { x: d.pred[d.pred.length - 1].x, y: d.pred[d.pred.length - 1].y } : null,
          src: d ? d._predSrc : undefined,
          npred: d && d.pred ? d.pred.length : 0
        });
      }
      fire("pointerup", 260 + 40 * 7, 320);
      await wait(200);
      const st = S.objs.filter(o => o.type === "stroke").pop();
      return { frames, committed: st ? { n: st.points.length, hasPred: !!st.pred } : null };
    });

    const F = trace.frames;
    const withPred = F.filter(f => f.pred && f.tip);
    let maxBack = 0, maxAhead = 0, minAhead = 1e9;
    for (let i = 1; i < withPred.length; i++) {
      const prev = withPred[i - 1], cur = withPred[i];
      /* 笔在往 +x 走：预测点若比上一帧更靠左，就是"往回跳" */
      maxBack = Math.max(maxBack, prev.pred.x - cur.pred.x);
    }
    withPred.forEach(f => {
      const d = Math.hypot(f.pred.x - f.tip.x, f.pred.y - f.tip.y);
      maxAhead = Math.max(maxAhead, d);
      minAhead = Math.min(minAhead, d);
    });
    /* 第一帧只有 2 个真实点（还不预测），`_predSrc` 尚未决定 —— 那一帧不参与"是否切换"的判定 */
    const srcs = Array.from(new Set(F.filter(f => f.src !== undefined).map(f => String(f.src))));
    const maxNpred = Math.max(0, ...F.map(f => f.npred));
    console.log(`  帧数=${F.length} 有预测=${withPred.length} 最大后退=${maxBack.toFixed(1)}px 领先范围=${minAhead.toFixed(1)}~${maxAhead.toFixed(1)}px`);
    console.log(`  预测来源=${JSON.stringify(srcs)} 单帧最多 ${maxNpred} 个点  落盘点数=${trace.committed ? trace.committed.n : "-"}`);

    ok(withPred.length > 20, "② 40 个采样里大部分帧都有预测（不是干脆不预测）", withPred.length + " 帧");
    ok(maxBack <= 4, "① 末端不往回跳（相邻帧后退 ≤4px）", maxBack.toFixed(1) + "px");
    ok(maxAhead <= 18.6, "② 预测领先量封顶（≤18.5px，原来最多 3 个点/40px）", maxAhead.toFixed(1) + "px");
    ok(minAhead >= 0, "② 预测点永远在笔尖前方（不落到笔后面）", minAhead.toFixed(1) + "px");
    ok(srcs.length === 1, "③ 一笔之内预测来源不切换（不会在系统点/外推之间来回切）", JSON.stringify(srcs));
    ok(maxNpred === 1, "③ 单帧最多 1 个预测点（多点是长尾巴回弹的来源）", "max=" + maxNpred);
    ok(!!trace.committed && trace.committed.n === 41 && !trace.committed.hasPred,
      "④ 落盘笔画只含 41 个真实点、没有 pred 字段", JSON.stringify(trace.committed));

    /* ⑤ 极端抽风（前后翻转）→ 开关**绝不许**被自动关闭；只允许本笔停止外推。
       1.4.143：用户明确要求「预测开关只由我控制」，旧版这里会把 S.inkPredictionOn
       写成 false（并落到 localStorage 的 penprefs），一次坏驱动就永久关掉功能。 */
    const adaptive = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const host = document.getElementById("canvas-holder");
      const r = host.getBoundingClientRect();
      const fire = (type, x, y) => {
        window.__lastC = { x: r.left + x, y: r.top + y };
        host.dispatchEvent(new PointerEvent(type, {
          pointerId: 9, pointerType: "pen", isPrimary: true, buttons: type === "pointerup" ? 0 : 1,
          pressure: type === "pointerup" ? 0 : 0.6, clientX: r.left + x, clientY: r.top + y, bubbles: true
        }));
      };
      S.inkPredictionOn = true;
      window.__predMode = "flip";
      let toasts = 0;
      const _t = window.toast;
      window.toast = function () { toasts++; return _t.apply(this, arguments); };
      const seq = [];
      fire("pointerdown", 300, 500);
      for (let i = 1; i <= 24; i++) {
        fire("pointermove", 300 + i * 6, 500);
        const d = S.drawing;
        seq.push({
          on: S.inkPredictionOn !== false,
          npred: d && d.pred ? d.pred.length : 0,
          jit: d ? (d._predJit || 0) : -1
        });
      }
      fire("pointerup", 300 + 24 * 6, 500);
      await wait(150);
      window.toast = _t;
      window.__predMode = "none";
      const tail = seq.slice(-6);
      const firstPred = seq.findIndex(s => s.npred > 0);
      const maxJit = Math.max.apply(null, seq.map(s => s.jit));
      const allOn = seq.every(s => s.on) && S.inkPredictionOn !== false;
      S.inkPredictionOn = true;
      /* 关键：存档里也必须是 true。旧版把 false 写进 penprefs ⇒ 重启后被"用户的设置"顶回关闭，
         这才是用户反馈里最难忍的部分（一次抖动 = 永久关）。 */
      savePenPrefs();
      let pref = null;
      try { pref = JSON.parse(localStorage.getItem("wbc.penprefs.v1") || "{}").inkPredictionOn; } catch (e) { }
      return {
        allOn: allOn, stillOn: S.inkPredictionOn !== false, toasts: toasts, maxJit: maxJit,
        firstPred: firstPred, tailTail: tail.map(s => s.npred), lastNpred: seq[seq.length - 1].npred,
        pref: pref
      };
    });
    console.log("  抖动：" + JSON.stringify(adaptive));
    ok(adaptive.maxJit >= 3, "⑤ 抽风样本确实触发了抖动计数（≥3，证明用例不空转）", "jit=" + adaptive.maxJit);
    ok(adaptive.allOn && adaptive.stillOn, "⑤ 抖动不自动关闭预测开关（开关只归用户）", "inkPredictionOn=" + adaptive.stillOn);
    ok(adaptive.toasts === 0, "⑤ 不再弹「已关闭笔迹预测」", "toasts=" + adaptive.toasts);
    ok(adaptive.pref === true, "⑤ 存档里的 inkPredictionOn 仍是 true（重启不会被顶成关闭）", "pref=" + adaptive.pref);
    ok(adaptive.firstPred >= 0 && adaptive.lastNpred === 0,
      "⑤ 降级只作用于本笔：后面几帧停止外推", "首帧有预测=" + adaptive.firstPred + " 末帧 pred=" + adaptive.lastNpred + " 尾段=" + JSON.stringify(adaptive.tailTail));

    ok(errs.length === 0, "⑥ 无页面异常", errs.slice(0, 2).join(" | "));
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
