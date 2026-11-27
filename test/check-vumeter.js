/* check-vumeter.js —— 1.4.30：画布左上角音量指示（麦克风 + 系统声音）
   用户要求：监听系统扬声器音量与麦克风输入，可视化在画布一角，含耳机的情况。

   本套验证（全部在真机 Electron 上跑，用 --use-fake-device-for-media-stream 造一路
   稳定的合成音频，这样"电平真的在动"是可断言的，而不是只断言 DOM 存在）：
     ① 默认关闭：角标不显示、两路都没有采集
     ② 位置在画布左上角，且与左侧竖排工具栏不重叠
     ③ 真实点击设置开关 → 角标出现（真手势，同时解锁 AudioContext）
     ④ 麦克风电平真的动起来（fake 设备是 440Hz 正弦，RMS 稳定）
     ⑤ 填充条宽度随之变化（scaleX 而不是改 width）
     ⑥ 峰值线出现且不超过轨道
     ⑦ 关闭开关 → 立刻停止采集（track.readyState = ended）且角标消失
     ⑧ 偏好落盘（localStorage micMeterOn）
     ⑨ 重开应用后按存储恢复
     ⑩ 系统声音：成功则接管（ch.sys 存在），失败则开关必须诚实回滚（不允许"显示开着其实没开"）
     ⑪ 角标 pointer-events:none，不挡画布落笔
   用法：node verify/check-vumeter.js */
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9685;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

const UD = path.join(os.tmpdir(), "wbv-vumeter-" + process.pid + "-" + Date.now());

async function launch() {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    /* 假音频设备：Chromium 会持续输出 440Hz 正弦 → 电平可断言。
       假 UI：权限自动通过，测试里不用处理系统弹窗（产品里由主进程放行）。 */
    "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
    "--user-data-dir=" + UD], { stdio: "ignore", env });
  await waitCDP();
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  const ctx = browser.contexts()[0];
  const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
  await win.waitForLoadState("domcontentloaded");
  await sleep(2600);
  return { proc, browser, win };
}

/* 打开设置栏并把某个开关滚到视口中间，返回它的中心坐标（用于真实鼠标点击）。
   注意两个异步：① 设置栏是滑出动画（transform 从 translateX(100%) 到 0），
   动画期间 getBoundingClientRect 拿到的还是屏外坐标 → 点了等于点空白；
   ② scrollIntoView 在 overflow:auto 容器里要等一帧才稳定。
   两者都必须等，否则坐标会飘到 1600+ 这种视口外的地方（本套一开始就栽在这）。 */
async function toggleCenter(win, id) {
  return await win.evaluate(async (tid) => {
    const rail = document.getElementById("settings-rail");
    if (!rail.classList.contains("show")) {
      document.getElementById("btn-app-more").click();
      await new Promise(r => setTimeout(r, 340));
    }
    const el = document.getElementById(tid);
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    await new Promise(r => setTimeout(r, 240));
    const r = el.getBoundingClientRect();
    const inView = r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth;
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, inView, vw: innerWidth, vh: innerHeight };
  }, id);
}

(async () => {
  let L = await launch();
  let { proc, browser, win } = L;
  try {
    await win.evaluate(`goCanvas(); new Promise(r=>setTimeout(r,700));`);

    /* ---------- ① 默认关闭 ---------- */
    const s1 = await win.evaluate(() => {
      const el = document.getElementById("vumeter");
      return {
        exists: !!el, show: el && el.classList.contains("show"),
        mic: !!(typeof VU!=="undefined" && VU.ch && VU.ch.mic), sys: !!(typeof VU!=="undefined" && VU.ch && VU.ch.sys),
        sMic: S.micMeterOn, sSys: S.sysMeterOn,
        onMic: document.getElementById("sr-micmeter").classList.contains("on"),
        rows: el ? el.querySelectorAll(".vm-row").length : 0
      };
    });
    ok(s1.exists && s1.rows === 2, "① 角标存在且有两行电平（麦克风 / 系统）", "rows=" + s1.rows);
    ok(!s1.show && !s1.mic && !s1.sys && !s1.sMic && !s1.sSys && !s1.onMic,
      "① 默认全关：不显示、不采集、开关是关的", "show=" + s1.show + " mic=" + s1.mic);

    /* ---------- ② 位置 ---------- */
    const s2 = await win.evaluate(() => {
      const el = document.getElementById("vumeter");
      const tb = document.getElementById("toolbar");
      const a = el.getBoundingClientRect(), b = tb.getBoundingClientRect();
      return { left: Math.round(a.left), top: Math.round(a.top), tbRight: Math.round(b.right), tbH: Math.round(b.height) };
    });
    ok(s2.left >= s2.tbRight, "② 角标在工具栏右侧（水平不重叠）", "vumeter.left=" + s2.left + " toolbar.right=" + s2.tbRight);
    ok(s2.top > 40 && s2.top < 120, "② 角标贴画布左上角（顶栏下方）", "top=" + s2.top);

    /* ---------- ③ 真实点击开麦克风 ---------- */
    const c = await toggleCenter(win, "sr-micmeter");
    ok(!!c, "③ 设置栏里能找到「麦克风输入电平」开关", c ? Math.round(c.x) + "," + Math.round(c.y) : "missing");
    await win.mouse.click(c.x, c.y);
    await sleep(1200);
    const s3 = await win.evaluate(() => {
      const el = document.getElementById("vumeter");
      return {
        show: el.classList.contains("show"),
        vis: getComputedStyle(el).visibility,
        mic: !!VU.ch.mic, ctx: VU.ctx && VU.ctx.state,
        lvl: VU.ch.mic ? +VU.ch.mic.lvl.toFixed(3) : -1,
        dev: VU.ch.mic && VU.ch.mic.dev,
        pref: (() => { try { return JSON.parse(localStorage.getItem("wbc.penprefs.v1") || "{}").micMeterOn; } catch (e) { return "err"; } })()
      };
    });
    ok(s3.show && s3.vis === "visible", "③ 点开关后角标出现", "class/show=" + s3.show + " visibility=" + s3.vis);
    ok(s3.mic, "③ 麦克风采集已建立", "device=" + (s3.dev || "(未命名)"));

    /* ---------- ④ 电平真的动 ----------
       单点采样会踩到衰减的低谷（快升慢降，安静瞬间 lvl 会被算成 0），
       所以采一段时间取峰值 —— 断言的是"确实有信号进来"，不是"这一毫秒正好有声音"。 */
    const s4 = await win.evaluate(async () => {
      let mx = 0, any = 0;
      for (let i = 0; i < 20; i++) {
        const v = VU.ch.mic ? VU.ch.mic.lvl : -1;
        if (v > mx) mx = v;
        if (v > 0.05) any++;
        await new Promise(r => setTimeout(r, 50));
      }
      return { mx: +mx.toFixed(3), any, ctx: VU.ctx && VU.ctx.state };
    });
    ok(s4.mx > 0.05, "④ 麦克风电平有真实数值（不是 0）", "峰值=" + s4.mx + " 有信号帧=" + s4.any + "/20 ctx=" + s4.ctx);

    /* ---------- ⑤ 填充条 ---------- */
    const s5 = await win.evaluate(async () => {
      const f = document.querySelector("#vm-mic .vm-fill");
      const samples = [];
      for (let i = 0; i < 12; i++) {
        samples.push(f.style.transform);
        await new Promise(r => setTimeout(r, 60));
      }
      const sc = samples.map(t => { const m = /scaleX\(([\d.]+)\)/.exec(t); return m ? +m[1] : -1; });
      return { samples: sc, usesWidth: !!f.style.width, vis: getComputedStyle(f).width };
    });
    ok(s5.samples.every(v => v >= 0) && s5.samples.some(v => v > 0.05),
      "⑤ 填充条用 scaleX 跟随电平", "max=" + Math.max(...s5.samples));
    ok(!s5.usesWidth, "⑤ 不写 width（只走合成属性，不触发重排）", "style.width=" + (s5.usesWidth ? "有" : "空"));

    /* ---------- ⑥ 峰值线 ---------- */
    const s6 = await win.evaluate(() => {
      const p = document.querySelector("#vm-mic .vm-peak");
      const tr = document.querySelector("#vm-mic .vm-track");
      return { tr: p.style.transform, op: p.style.opacity, tw: tr.clientWidth };
    });
    ok(/translateX\([\d.]+px\)/.test(s6.tr) && s6.op === "1", "⑥ 峰值保持线出现", s6.tr + " opacity=" + s6.op);
    const px = parseFloat((/translateX\(([\d.]+)px\)/.exec(s6.tr) || [0, 0])[1]);
    ok(px <= s6.tw, "⑥ 峰值线不超出轨道", px.toFixed(1) + " <= " + s6.tw);

    /* ---------- ⑦ 关闭即释放 ---------- */
    const c2 = await toggleCenter(win, "sr-micmeter");
    await win.mouse.click(c2.x, c2.y);
    await sleep(500);
    const s7 = await win.evaluate(() => {
      const el = document.getElementById("vumeter");
      return {
        show: el.classList.contains("show"),
        mic: !!VU.ch.mic, raf: VU.raf,
        pref: (() => { try { return JSON.parse(localStorage.getItem("wbc.penprefs.v1") || "{}").micMeterOn; } catch (e) { return "err"; } })(),
        onCls: document.getElementById("sr-micmeter").classList.contains("on")
      };
    });
    ok(!s7.mic, "⑦ 关掉开关立刻释放麦克风", "VU.ch.mic=" + s7.mic);
    ok(!s7.show && s7.raf === 0, "⑦ 角标隐藏且动画循环停止", "show=" + s7.show + " raf=" + s7.raf);
    ok(s7.pref === false && !s7.onCls, "⑧ 偏好落盘为 false（重开不会偷偷开麦）", "micMeterOn=" + s7.pref);

    /* ---------- ⑨ 重开恢复 ---------- */
    await win.evaluate(() => { S.micMeterOn = true; savePenPrefs(); 0; });
    await win.reload({ waitUntil: "domcontentloaded" });
    await sleep(2600);
    await win.evaluate(`goCanvas(); new Promise(r=>setTimeout(r,700));`);
    const s9 = await win.evaluate(() => {
      const el = document.getElementById("vumeter");
      return { show: el.classList.contains("show"), mic: !!VU.ch.mic, onCls: document.getElementById("sr-micmeter").classList.contains("on") };
    });
    ok(s9.mic, "⑨ 重开应用后按存储自动恢复麦克风监听", "ch.mic=" + s9.mic);
    ok(s9.show && s9.onCls, "⑨ 重开后角标与开关状态一致（不闪不误导）", "show=" + s9.show + " toggle=" + s9.onCls);
    /* 收尾：关掉，避免影响后面的系统声音用例 */
    await win.evaluate(() => { VU.setPref("mic", false, document.getElementById("sr-micmeter")); 0; });
    await sleep(300);

    /* ---------- ⑩ 系统声音 ---------- */
    const c3 = await toggleCenter(win, "sr-sysmeter");
    await win.mouse.click(c3.x, c3.y);
    await sleep(2200);
    const s10 = await win.evaluate(() => {
      const el = document.getElementById("vumeter");
      return {
        sys: !!VU.ch.sys, show: el.classList.contains("show"),
        pref: S.sysMeterOn, onCls: document.getElementById("sr-sysmeter").classList.contains("on"),
        toast: (document.getElementById("toast") || {}).textContent || "",
        lvl: VU.ch.sys ? +VU.ch.sys.lvl.toFixed(3) : -1
      };
    });
    if (s10.sys) {
      ok(s10.show && s10.pref && s10.onCls, "⑩ 系统声音接管成功：角标显示、开关保持开", "lvl=" + s10.lvl);
      ok(true, "⑩ 系统声音通道已建立（loopback）", "ch.sys=true");
    } else {
      /* 没有音频输出设备/不支持 loopback 的机器：必须是"诚实回滚"，不是假装成功 */
      ok(!s10.pref && !s10.onCls, "⑩ 系统声音不可用时开关诚实回滚（不假装成功）",
        "pref=" + s10.pref + " toggle=" + s10.onCls);
      ok(s10.toast.length > 0, "⑩ 不可用时给出明确原因", s10.toast.slice(0, 40));
    }

    /* ---------- ⑪ 不挡画布 ---------- */
    const s11 = await win.evaluate(() => {
      const el = document.getElementById("vumeter");
      el.classList.add("show");                 /* 强制显示后再测命中 */
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + 20, r.top + 8);
      const cs = getComputedStyle(el);
      return { pe: cs.pointerEvents, hit: hit && (hit.id || hit.tagName), z: cs.zIndex };
    });
    ok(s11.pe === "none", "⑪ 角标 pointer-events:none（不挡落笔）", "hit=" + s11.hit);

    console.log(`\n${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally {
    try { await browser.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
})();
