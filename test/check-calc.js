/* check-calc.js —— 内置计算器（1.4.60 新增）
   用户诉求（原话）："这是计算器，我需要你把它加到白板功能中，就放在白板右侧单独一个按钮，
   按完按钮，激活这个计算器……把除了 fx-991 开头的窗口留下，另两个全部隐藏，
   并且确保计算器窗口在最上层。" 后续补："这里面有两个版本计算器，增添按钮，让我选择使用哪个"
   以及 "设置里新增计算器按钮是否显示开关"。

   本套只钉【渲染层 + IPC 契约】这一半（UI、型号卡片、缩略图、设置开关与持久化）。
   真正的"起进程 → 枚举 HWND → 只留 fx-991 → 其余 SW_HIDE → HWND_TOPMOST"是
   主进程 + Win32 的事，回归里不能点（会弹窗抢焦点、还要等 4s 首次编译 PowerShell 类型），
   由一次性实测脚本 `build/_dbg-calclaunch.js` 覆盖，见 NOTES-DETAIL 1.4.60。
   本套钉住：
     ① 按钮默认显示，且排在内容导航左边（两个白块不重叠）
     ② 点按钮弹出型号浮层，浮层在按钮左侧、不出屏
     ③ 两个型号卡片齐全（fx-991CN X / fx-991CN CW），缩略图真的解码成功
     ④ IPC 契约：calc-state 返回 available=true + 两个型号
     ⑤ 点浮层外 / Esc / 关闭按钮 都能收起
     ⑥ 设置里的开关存在，关掉后按钮立即隐藏且写进 penprefs
     ⑦ 刷新页面后仍然是隐藏（持久化真的生效）
     ⑧ 打开回来立即恢复显示
     ⑨ 无页面异常
     ⑩ 引擎 9 处补丁就位 + PE 子系统 GUI + 默认后端 direct3d11（可被 WB_CALC_RENDER 覆盖）
         + CASIO_ENV 真的传下去 + fx-991 被 Park 过还能恢复
   用法：node verify/check-calc.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os"), fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9771);
const UD = path.join(os.tmpdir(), "wbv-calc-" + process.pid + "-" + Date.now());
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
  /* 必须显式清掉偏好：整套依赖"默认显示"，上一套留下的 calcBtn=false 会让 ① 假失败 */
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
  let browser, win;
  const errs = [];
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    win.on("pageerror", e => errs.push(String(e && e.message || e)));
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);
    /* 必须先进画布页：右下角这三块（缩放 / 内容导航 / 计算器）都挂在画布页容器里，
       停在列表页时 getBoundingClientRect() 全是 0×0，①b/②b 会假失败。 */
    const page = await win.evaluate(async () => {
      goCanvas();
      await new Promise(r => setTimeout(r, 900));
      return { page: S.page, vw: innerWidth, vh: innerHeight };
    });
    ok(page.page === "canvas" && page.vw > 200, "⓪ 已进入画布页（否则右下角按钮没有布局）",
      `page=${page.page} viewport=${page.vw}×${page.vh}`);

    /* ① 按钮默认显示 + 与内容导航不重叠 */
    const geo = await win.evaluate(() => {
      const b = document.getElementById("calc-bar"), n = document.getElementById("cnav-bar");
      const rb = b.getBoundingClientRect(), rn = n.getBoundingClientRect();
      return {
        has: !!b, disp: getComputedStyle(b).display,
        bx: Math.round(rb.left), bx2: Math.round(rb.right), by: Math.round(rb.bottom),
        nx: Math.round(rn.left), nx2: Math.round(rn.right), ny: Math.round(rn.bottom),
        vw: innerWidth
      };
    });
    ok(geo.has && geo.disp !== "none", "①a 计算器按钮默认显示", `display=${geo.disp}`);
    ok(geo.bx2 <= geo.nx, "①b 按钮排在内容导航左边，两块不重叠",
      `计算器 right=${geo.bx2} / 内容导航 left=${geo.nx}（同一底边 ${geo.by}/${geo.ny}）`);

    /* ②③ 点按钮弹浮层，两个型号卡片 + 缩略图解码 */
    const pop = await win.evaluate(async () => {
      document.getElementById("calc-btn").click();
      await new Promise(r => setTimeout(r, 520));
      const p = document.getElementById("calc-pop"), b = document.getElementById("calc-btn");
      const rp = p.getBoundingClientRect(), rb = b.getBoundingClientRect();
      const items = [...p.querySelectorAll(".calc-item")];
      return {
        show: p.classList.contains("show"),
        left: Math.round(rp.left), top: Math.round(rp.top),
        btnLeft: Math.round(rb.left), inScreen: rp.left >= 0 && rp.top >= 0 && rp.right <= innerWidth && rp.bottom <= innerHeight,
        keys: items.map(e => e.dataset.calc),
        names: items.map(e => (e.querySelector(".calc-nm") || {}).textContent || ""),
        thumbs: items.map(e => { const i = e.querySelector("img"); return i ? (i.naturalWidth || 0) : -1; })
      };
    });
    ok(pop.show, "②a 点按钮弹出型号浮层", "show=" + pop.show);
    ok(pop.left < pop.btnLeft, "②b 浮层贴在按钮左侧（不盖住缩放条）", `浮层 left=${pop.left} 按钮 left=${pop.btnLeft}`);
    ok(pop.inScreen, "②c 浮层完整在屏幕内", `left/top=${pop.left}/${pop.top}`);
    ok(pop.keys.length === 2 && pop.keys[0] === "x" && pop.keys[1] === "cw", "③a 两个型号卡片齐全", JSON.stringify(pop.keys));
    ok(/fx-991CN X/.test(pop.names[0] || "") && /fx-991CN CW/.test(pop.names[1] || ""), "③b 卡片文案是 fx-991CN X / CW",
      JSON.stringify(pop.names.map(s => s.split("\n")[0].trim())));
    ok(pop.thumbs.every(w => w > 20), "③c 两张界面缩略图真的解码成功（casio 资源已随包）", "naturalWidth=" + JSON.stringify(pop.thumbs));

    /* ④ IPC 契约 */
    const st = await win.evaluate(async () => {
      if (!window.calcBridge) return { noBridge: true };
      const s = await window.calcBridge.state();
      return { available: s.available, models: (s.models || []).map(m => m.name), running: s.running };
    });
    ok(!st.noBridge && st.available === true && st.models.length === 2, "④ calc-state 报告组件可用 + 两个型号",
      `available=${st.available} models=${JSON.stringify(st.models || [])} running=${st.running}`);

    /* ⑤ 三种关闭方式 */
    const close1 = await win.evaluate(async () => {
      document.body.dispatchEvent(new MouseEvent("click", { clientX: 5, clientY: 5, bubbles: true }));
      await new Promise(r => setTimeout(r, 260));
      return !document.getElementById("calc-pop").classList.contains("show");
    });
    const close2 = await win.evaluate(async () => {
      document.getElementById("calc-btn").click();
      await new Promise(r => setTimeout(r, 300));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await new Promise(r => setTimeout(r, 200));
      return !document.getElementById("calc-pop").classList.contains("show");
    });
    const close3 = await win.evaluate(async () => {
      document.getElementById("calc-btn").click();
      await new Promise(r => setTimeout(r, 300));
      document.getElementById("calc-x").click();
      await new Promise(r => setTimeout(r, 200));
      return !document.getElementById("calc-pop").classList.contains("show");
    });
    ok(close1 && close2 && close3, "⑤ 点浮层外 / Esc / 关闭按钮 都能收起", `外=${close1} Esc=${close2} x=${close3}`);

    /* ⑥ 设置开关：关掉 → 立即隐藏 + 写进 penprefs */
    const off = await win.evaluate(async () => {
      const sw = document.getElementById("set-calcbtn");
      sw.checked = false;
      sw.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise(r => setTimeout(r, 260));
      let pref = null;
      try { pref = JSON.parse(localStorage.getItem("wbc.penprefs.v1") || "{}"); } catch (e) { }
      return {
        hasSw: !!sw, disp: getComputedStyle(document.getElementById("calc-bar")).display,
        pref: pref ? pref.calcBtn : "nopref", s: S.calcBtn
      };
    });
    ok(off.hasSw, "⑥a 设置面板里有「计算器按钮」开关", "hasSw=" + off.hasSw);
    ok(off.disp === "none" && off.s === false, "⑥b 关掉后按钮立即隐藏", `display=${off.disp} S.calcBtn=${off.s}`);
    ok(off.pref === false, "⑥c 选择写进了 penprefs（wbc.penprefs.v1.calcBtn）", "pref=" + JSON.stringify(off.pref));

    /* ⑦ 刷新后仍然隐藏（持久化真的生效） */
    await win.reload({ waitUntil: "domcontentloaded" });
    await sleep(2900);
    const after = await win.evaluate(() => ({
      disp: getComputedStyle(document.getElementById("calc-bar")).display,
      s: S.calcBtn,
      cb: (document.getElementById("set-calcbtn") || {}).checked
    }));
    ok(after.disp === "none" && after.s === false && after.cb === false, "⑦ 刷新页面后按钮仍然隐藏（持久化生效）",
      `display=${after.disp} S.calcBtn=${after.s} 开关=${after.cb}`);

    /* ⑧ 打开回来立即恢复 */
    const on = await win.evaluate(async () => {
      const sw = document.getElementById("set-calcbtn");
      sw.checked = true;
      sw.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise(r => setTimeout(r, 260));
      return { disp: getComputedStyle(document.getElementById("calc-bar")).display, s: S.calcBtn };
    });
    ok(on.disp !== "none" && on.s === true, "⑧ 打开开关立即恢复显示", `display=${on.disp} S.calcBtn=${on.s}`);

    ok(errs.length === 0, "⑨ 全程无页面异常", errs.length ? errs.slice(0, 2).join(" | ") : "无");

    /* ---------- ⑩ 1.4.82：引擎补丁 + 渲染后端 ----------
       1.4.80 只把后端钉在 direct3d11，因为当时（未打补丁的引擎）实测 software 会出横向噪点带。
       1.4.82 换成同一份引擎的已打补丁版本后重测：software 与 direct3d11 **逐像素一致**
       （差异>12 的点 0 个），噪点带是引擎 A-4 那处 bug 造成的，不是软件渲染本身画不对。
       所以这里既钉"引擎真的打过补丁了"，也钉"默认后端 + 可覆盖"。
       真去起进程要弹窗 + 等 4s + 依赖显卡，回归只做静态断言；实际画面由
       `_dbg/calcrepro.js` + `_dbg/lcdcheck.py` 的整屏逐像素比对覆盖（见 NOTES-DETAIL 1.4.82）。 */
    const src = fs.readFileSync(path.join(APP, "main.js"), "utf8");
    const exePath = path.join(APP, "casio", "CasioEmuNeu.exe");
    const E = fs.readFileSync(exePath);
    /* 9 处补丁：A-1/A-2 调试窗口隐藏、A-3 主窗口先隐藏、A-4 放开软件渲染、
       C×3 关闭态对比度 x8→x1、D×2 CNCW 双平面权重 0.3/0.7→1.0/0.0 */
    const PATCHES = [
      ["A-1", 0x17af9, "28200000"], ["A-2", 0x17b1a, "28200000"],
      ["A-3", 0x46c1, "28"], ["A-4", 0x17b45, "00"],
      ["C-1", 0x27c673, "45"], ["C-2", 0x27d3b3, "45"], ["C-3", 0x27e0f3, "45"],
      ["D-1", 0x292488, "000000000000f03f"], ["D-2", 0x292480, "0000000000000000"],
    ];
    let bad = [];
    for (const [id, off, want] of PATCHES) {
      const n = want.length / 2;
      const got = E.slice(off, off + n).toString("hex");
      if (got !== want) bad.push(`${id}@0x${off.toString(16)}=${got}`);
    }
    ok(bad.length === 0, "⑩ 引擎 9 处补丁全部就位（否则 CNCW 液晶仍压暗/字形仍发虚）",
      bad.length ? bad.join(" ") : "9/9");
    const pe = E.readUInt32LE(0x3c);
    ok(E.readUInt16LE(pe + 0x5c) === 2, "⑩ PE 子系统是 GUI(2)，引擎不再自带控制台窗口",
      String(E.readUInt16LE(pe + 0x5c)));
    ok(/ok \? want : "direct3d11"/.test(src) && /WB_CALC_RENDER/.test(src),
      "⑩ 默认后端 direct3d11，且 WB_CALC_RENDER 可覆盖（换机排障不用重打包）",
      /WB_CALC_RENDER/.test(src) ? "有" : "缺失");
    ok(/psRunAsync\(psCalcLaunchScript\(exe,\s*dir\),\s*35000,\s*CASIO_ENV\)/.test(src),
      "⑩ 启动计算器时确实把 CASIO_ENV 传下去了（否则环境变量到不了子进程）",
      /CASIO_ENV\)/.test(src) ? "传了" : "没传");
    ok(/public static bool Unpark\(IntPtr h\)/.test(src) && (src.match(/Unpark\(Hs\[i\]\)/g) || []).length >= 2
      && /Parked\.TryGetValue/.test(src),
      "⑩ fx-991 被 Park 过能整回来（清分层 + 搬回原位置，缺一样就是\"出来一下又没了\"）",
      (src.match(/Unpark\(Hs\[i\]\)/g) || []).length + " 处调用");
  } catch (e) {
    fail++;
    console.log("  FAIL 脚本异常  [" + (e && e.message || e) + "]");
  } finally {
    console.log("");
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + fail);
    console.log(pass + " PASS / " + fail + " FAIL  (calc)");
    try { await browser?.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
    await sleep(600);
    process.exit(fail ? 1 : 0);
  }
})();
