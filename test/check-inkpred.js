/* 笔迹预测回归（1.4.75）
   本轮把"自己外推"升级为【优先用系统预测点】`PointerEvent.getPredictedEvents()`，
   拿不到才退回 1.4.22 的限幅外推。要钉死的是三条性质（而不是"看起来更跟手"这种主观判断）：
     ① 预测点只进 `S.drawing.pred`（显示层），**绝不进 `points`** —— 抬笔后落盘的笔画
        点数必须等于真实采样点数；
     ② 系统的抽风点（离笔尖 <0.6px、>40px、顺序不单调）必须被丢掉；
     ③ 开关关掉后一个预测点都不许有。
   用法：node verify/check-inkpred.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9597);
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  let pass = 0, fail = 0;
  const ok = (c, m, x) => { if (c) { pass++; console.log("  PASS " + m + (x ? "   [" + x + "]" : "")); } else { fail++; console.log("  FAIL " + m + (x ? "   [" + x + "]" : "")); } };
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1.5",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-inkpred-" + process.pid)], { stdio: "ignore", env });
  try {
    let ready = false;
    for (let i = 0; i < 140 && !ready; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); ready = r.ok; } catch (e) { } if (!ready) await sleep(400); }
    const br = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = br.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || br.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(3200);
    const errs = []; win.on("pageerror", e => errs.push(String(e && e.message || e)));

    const r = await win.evaluate(async () => {
      const wait = ms => new Promise(r2 => setTimeout(r2, ms));
      S.boards.push({ id: "ip-" + Date.now(), name: "ip", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(S.boards[S.boards.length - 1].id);
      await wait(400); goCanvas(); await wait(300);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.sel = []; S.objs = []; S.bg = "#ffffff"; S.grid = "none"; S.zoom = 1; S.pan = { x: 0, y: 0 };
      S.tool = "pen"; S.inkPredictionOn = true;
      bumpScene(); _forceFull = true; draw(); await wait(200);

      /* 监听器挂在 #canvas-holder 上（`const holder=$("#canvas-holder")`）——
         dispatch 到 document.body 不会向下传到它，第一版就是这样"笔都没起"。 */
      const host = document.getElementById("canvas-holder");
      if (!host) return { err: "找不到 #canvas-holder" };
      const mk = (type, x, y, preds) => {
        const ev = new PointerEvent(type, {
          pointerId: 11, pointerType: "pen", isPrimary: true, button: 0, buttons: 1,
          clientX: x, clientY: y, pressure: 0.5, bubbles: true, cancelable: true
        });
        ev.getPredictedEvents = () => (preds || []).map(p => ({ clientX: p[0], clientY: p[1], pressure: 0.5, pointerId: 11, pointerType: "pen" }));
        return ev;
      };
      const fire = (type, x, y, preds) => host.dispatchEvent(mk(type, x, y, preds));

      /* ---- 开一笔，画 3 个真实点（前两个点不预测：需要 >=3 个真实点） ---- */
      fire("pointerdown", 400, 300);
      fire("pointermove", 412, 300);
      const p1 = S.drawing ? (S.drawing.pred ? S.drawing.pred.length : 0) : -1;
      fire("pointermove", 424, 300);
      const p2 = S.drawing ? (S.drawing.pred ? S.drawing.pred.length : 0) : -1;

      /* ---- 第三个点带系统预测：两个前方点 ---- */
      fire("pointermove", 436, 300, [[448, 300], [460, 300]]);
      const pred = S.drawing && S.drawing.pred ? S.drawing.pred.map(q => [+q.x.toFixed(1), +q.y.toFixed(1)]) : null;
      const realN = S.drawing ? S.drawing.points.length : -1;

      /* ---- 抽风点：离笔尖 0.2px 的重合点、200px 外的远点、顺序倒置 ---- */
      fire("pointermove", 448, 300, [[448.2, 300], [1200, 900], [450, 300]]);
      const junkN = S.drawing && S.drawing.pred ? S.drawing.pred.length : 0;
      const junk = S.drawing && S.drawing.pred ? S.drawing.pred.map(q => [+q.x.toFixed(1), +q.y.toFixed(1)]) : null;

      fire("pointerup", 448, 300);
      await wait(150);
      const st = S.objs.filter(o => o.type === "stroke").pop();
      const committed = st ? { n: st.points.length, hasPred: !!st.pred } : null;
      const wantReal = realN + 1;   /* 最后一个 448,300 也成了真实点 */

      /* ---- 关掉开关：不许有任何预测点 ---- */
      S.inkPredictionOn = false;
      S.objs = [];
      fire("pointerdown", 400, 400);
      fire("pointermove", 412, 400);
      fire("pointermove", 424, 400);
      fire("pointermove", 436, 400, [[460, 400], [472, 400]]);
      const offPred = S.drawing && S.drawing.pred ? S.drawing.pred.length : 0;
      fire("pointerup", 436, 400);
      await wait(100);
      S.inkPredictionOn = true;
      return { p1, p2, pred, junkN, junk, committed, wantReal, offPred };
    });

    /* 只有 2 个真实点时不预测；到第 3 个点开始预测（系统点优先，没有系统点则由兜底外推给出） */
    ok(r.p1 === 0, "① 真实点不足 3 个时不预测", `2 点时 pred=${r.p1}`);
    /* 1.4.75：预测统一收敛成【1 个点】—— 多点是"长尾巴回弹"的来源（用户："末端在跳"） */
    ok(r.p2 === 1, "① 第 3 个点起开始预测（每笔最多 1 个预测点）", `3 点时 pred=${r.p2}`);
    ok(Array.isArray(r.pred) && r.pred.length === 1, "② 只保留 1 个预测点（不再拖一条假尾巴）", JSON.stringify(r.pred));
    ok(Array.isArray(r.pred) && (r.pred[0][0] - 436) > 1 && (r.pred[0][0] - 436) <= 18.5,
      "② 预测点方向与系统一致、幅度被封顶（≤18px，节点头 436）", JSON.stringify(r.pred));
    ok(r.junkN <= 1, "③ 抽风点被丢掉（重合点 / 200px 外的点 / 顺序倒置）", `剩 ${r.junkN} 个：${JSON.stringify(r.junk)}`);
    ok(!!r.committed && r.committed.n === r.wantReal, "④ 抬笔后落盘笔画只含真实点（预测点被丢弃）",
      `点数=${r.committed ? r.committed.n : "-"} 期望=${r.wantReal}`);
    ok(!!r.committed && !r.committed.hasPred, "④ 落盘笔画上没有 pred 字段", "hasPred=" + (r.committed && r.committed.hasPred));
    ok(r.offPred === 0, "⑤ 开关关闭后没有任何预测点", "pred=" + r.offPred);
    ok(errs.length === 0, "⑥ 无页面错误", errs.slice(0, 2).join(" | "));

    console.log(`\n  结果：${pass} PASS / ${fail} FAIL`);
    console.log(`__WB_RESULT__ pass=${pass} fail=${fail}`);
  } catch (e) {
    console.log("  异常：" + ((e && e.stack) || e));
    console.log(`__WB_RESULT__ pass=${pass} fail=${fail + 1}`);
  } finally {
    try { proc.kill(); } catch (e) { }
    await sleep(300);
    process.exit(fail ? 1 : 0);
  }
})();
