/* check-inktrail.js —— 官方低延迟墨迹（Ink API / navigator.ink，1.4.87）
   这一层是纯增益：把"已经画到哪一点"告诉系统合成器，由它在下一帧之前补上最后一小段，
   绕开 JS 事件循环与 rAF 排队。官方 UWP 的"湿墨"就是同一思路（低延迟线程上画湿墨，
   抬笔才在 UI 线程落成干墨）。
   钉七条：
     ① 本机运行时真的提供 navigator.ink（Electron 45 / Chrome 156 实测有；没有则整层自动关闭）
     ② 真实笔事件被接受：feeds 增长、无异常、presenter 已就绪
     ③ 鼠标不喂（鼠标有光标，且抖动来自人手，不差这一帧）
     ④ 荧光笔不喂（半透明叠色由合成器单独画会和真实墨迹再叠一层 → 颜色变深）
     ⑤ 合成事件不喂、也不把"测试环境"误记成"这层坏了"（规范只接受受信任事件）
     ⑥ 设置里关掉后不再喂
     ⑦ 喂了也不影响落笔提交（笔画照样进 S.objs、drawing 复位）
   用法：node verify/check-inktrail.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9603;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-inrail-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  let browser;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    const cdp = await ctx.newCDPSession(win);
    const pen = (type, x, y, buttons, force, ptrType) => cdp.send("Input.dispatchMouseEvent", {
      type, x, y, button: "left", buttons, clickCount: 1,
      pointerType: ptrType || "pen", force: force, tiltX: 0, tiltY: 0,
    });

    /* 准备：空板、4x、黑笔；关预测（与本层无关，避免混淆） */
    await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goCanvas(); await wait(400); closePop();
      S.boards = S.boards || []; S.objs = []; S.sel = []; S.bg = "#ffffff"; S.grid = "none";
      S.zoom = 4; S.pan = { x: 200, y: 300 };
      S.pressureOn = true; S.taperOn = true; S.penSeen = true; S.inkPredictionOn = false;
      setTool("pen"); S.width = 1.2; S.color = "#101010"; S.colorTool = "pen";
      _forceFull = true; drawNow(); await wait(200);
    });

    const st = () => win.evaluate(() => window.__inkTrailState());

    /* ===== ① 运行时支持 + 1.4.92 默认开 + 直径跟压感 ===== */
    console.log("\n① 运行时是否提供官方 Ink API / 默认开（1.4.92）");
    const s0 = await st();
    ok(s0.nav === true, "navigator.ink 存在（本机 Electron/Chromium 提供）", `nav=${s0.nav}`);
    ok(s0.ok === true, "层处于可用状态（未被上一次异常永久关闭）", `err="${s0.err}"`);
    const d0 = await win.evaluate(() => ({ on: S.inkTrailOn, feeds: window.__inkTrailState().feeds, cls: (document.getElementById("sr-inktrail") || {}).className || "" }));
    ok(d0.on === true, "1.4.92 默认开（直径跟随压感后不再是等宽直棍）", `S.inkTrailOn=${d0.on}`);
    ok(/\bon\b/.test(d0.cls), "设置面板开关的初态也是开", `class="${d0.cls}"`);
    /* 直径映射：湿墨必须和真实笔迹用同一套压感曲线，否则抬笔那一下会"变粗/变细" */
    const dia = await win.evaluate(() => {
      const o = { width: 4 };
      const ev = p => ({ pressure: p, pointerType: "pen", isTrusted: true });
      const pOn = S.pressureOn; S.pressureOn = true;
      const r = { lo: inkTrailDiameter(ev(0.5), o) / (4 * S.zoom), mid: inkTrailDiameter(ev(0.5), o), hi: inkTrailDiameter(ev(0.92), o), low: inkTrailDiameter(ev(0.12), o) };
      S.pressureOn = false;
      r.flat = inkTrailDiameter(ev(0.92), o) / (4 * S.zoom);
      S.pressureOn = pOn;
      return r;
    });
    ok(dia.mid > dia.low && dia.hi > dia.mid, "压感越大直径越粗（0.12 < 0.5 < 0.92）",
      `${dia.low.toFixed(2)} < ${dia.mid.toFixed(2)} < ${dia.hi.toFixed(2)}`);
    ok(Math.abs(dia.flat - 1) < 0.02, "关掉压感时直径退回 base×zoom（与无压感笔迹一致）", `k=${dia.flat.toFixed(3)}`);
    await win.evaluate(() => { S.inkTrailOn = true; const el = document.getElementById("sr-inktrail"); if (el) el.classList.add("on"); });

    /* ===== ② 真实笔事件被接受 ===== */
    console.log("\n② 真实笔事件 → 合成器接管");
    const stroke = async (ptrType, tool) => {
      /* setTool 会展开笔面板（#ink-flyout 盖在画布上，实测事件全落到它上面）→ 必须收起来 */
      await win.evaluate(([tool]) => { setTool(tool); closePop(); S.drawing = null; dragMode = null; }, [tool]);
      await sleep(120);
      const x0 = 240, y0 = 430;
      await pen("mousePressed", x0, y0, 1, 0.4, ptrType);
      await sleep(16);
      for (let i = 1; i <= 12; i++) { await pen("mouseMoved", x0 + i * 9, y0 + Math.sin(i * 0.3) * 10, 1, 0.4, ptrType); await sleep(8); }
      await sleep(60);
      await pen("mouseReleased", x0 + 12 * 9, y0, 0, 0, ptrType);
      await sleep(80);
    };
    const before = (await st()).feeds;
    await stroke("pen", "pen");
    const s1 = await st();
    ok(s1.feeds > before, "笔事件触发 updateInkTrailStartPoint", `${before} → ${s1.feeds}`);
    ok(s1.live === true, "DelegatedInkTrailPresenter 已就绪（不是空壳）", `live=${s1.live}`);
    ok(s1.ok === true, "全程零异常（抛错会永久关闭这一层）", `err="${s1.err}"`);
    /* 1.4.92：湿墨走的是 pointerrawupdate（比 pointermove 更早拿到坐标）。
       如果这条路被 Chromium 拒了，raw 会停 0 且 rawOk=false，但 pointermove 通道仍在工作 ——
       所以这里断言 raw 通道真的通了，否则"更早"就只是注释里的话。 */
    ok(s1.raw > 0 && s1.rawOk === true,
      "走 pointerrawupdate（原始指针通道）", `raw=${s1.raw} feeds=${s1.feeds} rawOk=${s1.rawOk}`);

    /* ===== ③ 鼠标不喂 ===== */
    console.log("\n③ 鼠标不喂");
    const b3 = (await st()).feeds;
    await stroke("mouse", "pen");
    const s3 = await st();
    ok(s3.feeds === b3, "鼠标书写不触发", `${b3} → ${s3.feeds}`);

    /* ===== ④ 荧光笔不喂 ===== */
    console.log("\n④ 荧光笔不喂（半透明叠色会被合成器再叠一层）");
    const b4 = (await st()).feeds;
    await stroke("pen", "hl");
    const s4 = await st();
    ok(s4.feeds === b4, "荧光笔不触发", `${b4} → ${s4.feeds}`);

    /* ===== ⑤ 合成事件不喂，也不算坏 ===== */
    console.log("\n⑤ 合成事件（非受信任）→ 跳过且不误判");
    const b5 = (await st()).feeds;
    await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      setTool("pen"); S.drawing = null; dragMode = null;
      const holder = document.getElementById("canvas-holder"), r = holder.getBoundingClientRect();
      const pe = (t, x, y, b) => new PointerEvent(t, {
        bubbles: true, cancelable: true, composed: true, pointerId: 77, pointerType: "pen", isPrimary: true,
        clientX: r.left + x, clientY: r.top + y, buttons: b, pressure: 0.4,
      });
      holder.dispatchEvent(pe("pointerdown", 220, 500, 1));
      for (let i = 1; i <= 10; i++) { holder.dispatchEvent(pe("pointermove", 220 + i * 9, 500, 1)); await wait(6); }
      holder.dispatchEvent(pe("pointerup", 310, 500, 0));
      await wait(60);
    });
    const s5 = await st();
    ok(s5.feeds === b5, "合成事件不触发", `${b5} → ${s5.feeds}`);
    ok(s5.ok === true, "没有被误记为故障（isTrusted 闸门在前）", `err="${s5.err}"`);

    /* ===== ⑥ 设置里关掉 ===== */
    console.log("\n⑥ 设置关掉 → 不再喂");
    await win.evaluate(() => { S.inkTrailOn = false; const el = document.getElementById("sr-inktrail"); if (el) el.classList.remove("on"); });
    const b6 = (await st()).feeds;
    await stroke("pen", "pen");
    const s6 = await st();
    ok(s6.feeds === b6, "关掉后不触发", `${b6} → ${s6.feeds}`);
    await win.evaluate(() => { S.inkTrailOn = true; const el = document.getElementById("sr-inktrail"); if (el) el.classList.add("on"); });

    /* ===== ⑦ 不影响落笔提交 ===== */
    console.log("\n⑦ 喂了也不影响落笔提交");
    const r7 = await win.evaluate(() => ({ n: S.objs.length, drawing: !!S.drawing, drag: dragMode }));
    ok(r7.n >= 3, "三次真实书写都进了 S.objs", `objs=${r7.n}`);
    ok(r7.drawing === false, "没有卡在\"书写中\"", `drawing=${r7.drawing} drag=${r7.drag}`);

    /* ===== ⑧ 设置面板里的开关真的能点 =====
       1.4.90 修：srToggle 的 id 绑定列表里漏了 sr-inktrail ⇒ 点了 class 不动、状态也不动，
       用户看到的是"这个开关坏了"。这条钉住"class/状态/落盘三者同步"。 */
    console.log("\n⑧ 设置面板里的开关真的能点（1.4.90）");
    const t8 = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      document.querySelector("#btn-app-more").click(); await wait(260);
      const el = document.getElementById("sr-inktrail");
      const before = { cls: el.classList.contains("on"), st: S.inkTrailOn };
      el.click(); await wait(160);
      const mid = { cls: el.classList.contains("on"), st: S.inkTrailOn };
      let disk = null;
      try { disk = JSON.parse(localStorage.getItem("wbc.penprefs.v1") || "{}").inkTrailOn; } catch (e) { }
      el.click(); await wait(160);
      const after = { cls: el.classList.contains("on"), st: S.inkTrailOn };
      document.querySelector("#btn-app-more").click(); await wait(200);
      return { before, mid, after, disk };
    });
    ok(t8.before.cls === t8.before.st, "初态：开关的 class 与 S.inkTrailOn 一致", JSON.stringify(t8.before));
    ok(t8.mid.cls === !t8.before.cls && t8.mid.st === t8.mid.cls, "点一下真的反过来（class 与状态同步）", JSON.stringify(t8.mid));
    ok(t8.after.cls === t8.before.cls && t8.after.st === t8.after.cls, "再点一下真的回去", JSON.stringify(t8.after));
    ok(t8.disk === t8.mid.st, "切换后写进 pen prefs（重启不会被默认值顶回）", `disk=${t8.disk} mid=${t8.mid.st}`);

    console.log(`\n${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.error("ERROR", e && e.stack || e);
    process.exitCode = 2;
  } finally {
    try { await browser?.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
})();
