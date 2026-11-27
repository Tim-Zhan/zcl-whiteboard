/* check-timerlive.js —— 教育计时器「秒数必须真的在走 + 操作逻辑」（1.4.116 新增）
   用户报：「教育计时器经常卡住，秒数不动」「计时器操作逻辑怪怪的」。
   两条根因（都在 check 里钉住）：
     ① 秒数靠 setInterval(1000) 里 `sec+=1`：主线程一忙/窗口被遮挡就丢拍（不追平）；
     ② tick 里调 draw()，但 `sec` 不进 `sceneSig` ⇒ `_act="hit"` ⇒ 贴回旧位图，
        屏幕上一个数字都不动（只有缩放/平移/撤销才"跳"一下）。
   断言：
     A 插入：只插一个、插完退回上一个工具（旧版切到"指示笔"）、默认正计时 00:00
     B 点 ▶ 后真的在走：**屏幕上**那一小块像素在变化（不是只有对象字段变）
     C 秒数与墙钟一致（±1s），并且主线程被阻塞 2.2 秒后自动追平（不丢时间）
     D 暂停后画面与秒数都不再变；↺ 归零
     E 右键菜单：设倒计时 5 分钟 → 05:00；跑完自动停在 00:00
     F 计时器推进【只重画那一小块】：tick 帧的 `_act` 必须是 hit（不是 full）
   用法：node verify/check-timerlive.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9837);
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  let pass = 0, fail = 0;
  const ok = (c, m, x) => { if (c) { pass++; console.log("  PASS " + m + (x !== undefined ? "   [" + x + "]" : "")); } else { fail++; console.log("  FAIL " + m + (x !== undefined ? "   [" + x + "]" : "")); } };
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-tmr-" + process.pid)], { stdio: "ignore", env });
  const errs = [];
  try {
    let ready = false;
    for (let i = 0; i < 140 && !ready; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); ready = r.ok; } catch (e) { } if (!ready) await sleep(400); }
    if (!ready) throw new Error("CDP 未就绪");
    const br = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = br.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || br.contexts()[0].pages()[0];
    win.on("pageerror", e => errs.push(String((e && e.message) || e)));
    await win.waitForLoadState("domcontentloaded"); await sleep(3000);

    const init = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const id = "tmr-" + Date.now();
      S.boards.push({ id: id, name: "tmr", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(id); await wait(400); goCanvas(); await wait(200);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.grid = "none"; S.bg = "#ffffff";
      setTool("pen"); bumpScene(); invalidateScene(); _forceFull = true; draw();
      const cr = document.getElementById("canvas-holder").getBoundingClientRect();
      return { off: { x: cr.x, y: cr.y } };
    });

    /* ---------- A 插入 ---------- */
    await win.evaluate(() => setTool("timer"));
    await win.mouse.move(init.off.x + 300, init.off.y + 220);
    await win.mouse.down(); await win.mouse.up();
    await sleep(400);
    const ins = await win.evaluate(() => ({
      n: S.objs.filter(o => o.type === "timer").length,
      tool: S.tool, prev: S.prevTool, sel: S.sel.length,
      o: (() => { const t = S.objs.find(o => o.type === "timer"); return t ? { mode: t.mode, sec: t.sec, running: !!t.running, dur: t.dur, acc: t.acc } : null; })(),
    }));
    ok(ins.n === 1, "A① 点一下只插入一个计时器（旧版点一下就再插一个）", "计时器 " + ins.n + " 个");
    ok(ins.tool === "pen", "A② 插完退回上一个工具（旧版切到指示笔，接着一点就出激光）", "tool=" + ins.tool);
    ok(ins.o && ins.o.mode === "up" && ins.o.running === false && ins.o.sec === 0, "A③ 默认正计时 00:00 且未运行", JSON.stringify(ins.o));

    /* ---------- B 点 ▶ 真的在走（屏幕像素） ---------- */
    const btn = await win.evaluate(() => {
      const o = S.objs.find(x => x.type === "timer");
      const g = timerBtns(o);
      const p = scrPt({ x: g.toggle.x + g.toggle.w / 2, y: g.toggle.y + g.toggle.h / 2 });
      const r = document.getElementById("wb-canvas").getBoundingClientRect();
      return { x: r.left + p.x, y: r.top + p.y, world: { x: g.toggle.x, y: g.toggle.y } };
    });
    await win.mouse.move(btn.x, btn.y);
    await win.mouse.down(); await win.mouse.up();
    await sleep(300);
    const running = await win.evaluate(() => { const o = S.objs.find(x => x.type === "timer"); return { running: !!o.running, sec: o.sec, acc: o.acc, startT: o.startT }; });
    ok(running.running === true && running.startT > 0, "B① 点 ▶ 后进入运行态（startT 落墙钟）", JSON.stringify(running));

    const shot = async () => win.evaluate(() => {
      const o = S.objs.find(x => x.type === "timer");
      const b = objBounds(o);
      const cv = document.getElementById("wb-canvas");
      const g = cv.getContext("2d");
      const dpr = window.devicePixelRatio || 1;
      const x0 = Math.max(0, Math.round((b.x * S.zoom + S.pan.x) * dpr));
      const y0 = Math.max(0, Math.round((b.y * S.zoom + S.pan.y) * dpr));
      const w = Math.min(cv.width - x0, Math.round(b.w * S.zoom * dpr));
      const h = Math.min(cv.height - y0, Math.round(b.h * S.zoom * dpr));
      const d = g.getImageData(x0, y0, w, h).data;
      let sig = 0;
      for (let i = 0; i < d.length; i += 4) sig = (sig * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7) | 0;
      return { sig, sec: o.sec, act: window.__wbAct, w, h };
    });
    const s1 = await shot();
    await sleep(1400);
    const s2 = await shot();
    const s3 = await shot();
    await sleep(1400);
    const s4 = await shot();
    ok(s1.sig !== s2.sig, "B② 运行中【屏幕上】的秒数像素在变（旧版这里永远不变）", s1.sig + " → " + s2.sig);
    ok(s3.sig !== s4.sig, "B③ 持续在走（不是只跳一次）", s3.sig + " → " + s4.sig);
    ok(s4.sec >= 2 && s4.sec <= 5, "B④ 秒数与墙钟一致（约 2.5 秒后应为 2~5）", "sec=" + s4.sec);
    ok(s4.act === "hit", "B⑤ tick 只重画计时器那一小块（帧分支 = hit，不是 full）", "act=" + s4.act);

    /* ---------- C 主线程被阻塞后自动追平 ---------- */
    const blocked = await win.evaluate(async () => {
      const o = S.objs.find(x => x.type === "timer");
      const before = o.sec;
      const t0 = Date.now();
      while (Date.now() - t0 < 2200) { }         /* 卡住主线程 2.2 秒（模拟整帧重建/系统卡顿） */
      await new Promise(r => setTimeout(r, 700));
      const after = S.objs.find(x => x.type === "timer");
      const wall = (Date.now() - after.startT) / 1000;
      return { before, after: after.sec, wall: +wall.toFixed(2) };
    });
    ok(Math.abs(blocked.after - blocked.wall) <= 1.2 && blocked.after - blocked.before >= 2,
      "C① 阻塞 2.2 秒后自动追平（累加式计时在这里会永久丢 2 秒）", JSON.stringify(blocked));

    /* ---------- D 暂停 / 归零 ---------- */
    await win.mouse.move(btn.x, btn.y);
    await win.mouse.down(); await win.mouse.up();
    await sleep(250);
    const p1 = await shot();
    await sleep(1300);
    const p2 = await shot();
    const pausedState = await win.evaluate(() => { const o = S.objs.find(x => x.type === "timer"); return { running: !!o.running, acc: o.acc, startT: o.startT }; });
    ok(!pausedState.running && pausedState.startT === 0, "D① 再点一次暂停（startT 归零，acc 留下已过秒数）", JSON.stringify(pausedState));
    ok(p1.sig === p2.sig, "D② 暂停后屏幕不再变化", p1.sig + " / " + p2.sig);
    const resetBtn = await win.evaluate(() => {
      const o = S.objs.find(x => x.type === "timer");
      const g = timerBtns(o);
      const p = scrPt({ x: g.reset.x + g.reset.w / 2, y: g.reset.y + g.reset.h / 2 });
      const r = document.getElementById("wb-canvas").getBoundingClientRect();
      return { x: r.left + p.x, y: r.top + p.y };
    });
    await win.mouse.move(resetBtn.x, resetBtn.y);
    await win.mouse.down(); await win.mouse.up();
    await sleep(300);
    const rst = await win.evaluate(() => { const o = S.objs.find(x => x.type === "timer"); return { sec: o.sec, acc: o.acc, running: !!o.running }; });
    ok(rst.sec === 0 && rst.acc === 0 && !rst.running, "D③ 点 ↺ 归零并停下", JSON.stringify(rst));

    /* ---------- E 右键菜单 → 倒计时 5 分钟 ---------- */
    await win.evaluate(() => {
      S.sel = S.objs.filter(o => o.type === "timer");
      openCtx(400, 300, false);
      document.querySelector('#ctx-menu .mi[data-a="timer-mode-down"]').click();
    });
    await sleep(350);
    const down = await win.evaluate(() => {
      const o = S.objs.find(x => x.type === "timer");
      return { mode: o.mode, dur: o.dur, sec: o.sec, acc: o.acc, running: !!o.running };
    });
    ok(down.mode === "down" && down.dur === 300 && down.sec === 300, "E① 菜单「设为倒计时 5 分钟」→ 05:00 待启动", JSON.stringify(down));
    const cnt = await win.evaluate(async () => {
      const o = S.objs.find(x => x.type === "timer");
      o.dur = 2; o.acc = 0; o.running = true; o.startT = Date.now(); o.sec = 2;
      timerRefreshNow([o]);
      await new Promise(r => setTimeout(r, 2900));
      const t = S.objs.find(x => x.type === "timer");
      return { sec: t.sec, running: !!t.running, acc: t.acc };
    });
    ok(cnt.sec === 0 && cnt.running === false, "E② 倒计时归零后自动停在 00:00", JSON.stringify(cnt));

    ok(errs.length === 0, "F① 无页面异常", errs.slice(0, 2).join(" | ") || "0");
    console.log("\n计时器：PASS " + pass + " / FAIL " + fail);
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.log("异常：" + (e && e.stack || e));
    process.exitCode = 1;
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})();
