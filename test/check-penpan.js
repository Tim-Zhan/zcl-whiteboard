/* 数位板鼠标平移回归（1.4.77）
   用户需求：「检测到数位板已连接时，在画板上按住鼠标左键默认执行拖拽/平移画布，而不是用笔刷绘制；
   设置里加开关可启停、状态持久化、插拔按预期生效、断开后恢复原绘制行为；不影响现有绘制与拖拽逻辑。」

   本套件钉 14 条：
     ① 桥与诊断口在位；② 默认开；③ 设置面板三项（开关/提示/立即检测）；
     ④ 有板子+笔工具 → 鼠标左键=平移；⑤ 断开 → 恢复绘制；⑥ 开关关 → 恢复绘制；
     ⑦ Alt+左键 → 临时强制绘制；⑧ 笔指针 → 始终绘制；
     ⑨ 荧光笔同样生效；⑩ 选择工具行为不变（与"无板子"基线逐项相等）；
     ⑪ 空格+左键仍平移且不绘制；⑫ Ctrl+左键仍走原逻辑；
     ⑬ 持久化（落盘 false → 重载后仍是 false）；⑭ 检测通道有结论（pnp / failed 二者其一）。

   用法：node verify/check-penpan.js
   注：本套件**故意不设** `__NO_PENPROBE` —— 要验证真实探测链路（沙箱里会是 failed，
       那是被安全策略拦，属环境限制；断言只要求"有结论"，两种结论都算通过）。 */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9642);
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  let pass = 0, fail = 0;
  const ok = (c, m, x) => { if (c) { pass++; console.log("  PASS " + m + (x ? "   [" + x + "]" : "")); } else { fail++; console.log("  FAIL " + m + (x ? "   [" + x + "]" : "")); } };
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const UD = path.join(os.tmpdir(), "wbv-penpanchk-" + process.pid);
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--user-data-dir=" + UD], { stdio: "ignore", env });
  try {
    let ready = false;
    for (let i = 0; i < 140 && !ready; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); ready = r.ok; } catch (e) { } if (!ready) await sleep(400); }
    if (!ready) throw new Error("CDP 未就绪");
    const br = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = br.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || br.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(3400);
    const errs = []; win.on("pageerror", e => errs.push(String((e && e.message) || e)));

    /* ---------- ① 桥 + 诊断口 + 默认值 ---------- */
    const api = await win.evaluate(() => ({
      hasProbe: !!(window.penBridge && typeof window.penBridge.probe === "function"),
      hasCached: !!(window.penBridge && typeof window.penBridge.cached === "function"),
      hasSet: typeof window.__penDeviceSet === "function",
      hasState: typeof window.__penPanState === "function",
      defOn: S.penMousePan !== false,
      st: typeof window.__penPanState === "function" ? window.__penPanState() : null
    }));
    ok(api.hasProbe && api.hasCached && api.hasSet && api.hasState,
      "① 检测桥与诊断口都在", `probe=${api.hasProbe} cached=${api.hasCached} set=${api.hasSet} state=${api.hasState}`);
    ok(api.defOn, "② 开关默认开启（默认不全屏同理：默认开=按用户描述的行为）", "S.penMousePan=" + api.defOn);

    /* ---------- 进画布 ---------- */
    const geo = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      if (S.page !== "canvas") {
        const id = "penpan-" + Date.now();
        S.boards.push({ id: id, name: "penpan", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
        loadBoard(id); await wait(500); goCanvas(); await wait(300);
      }
      const r = document.getElementById("wb-canvas").getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), page: S.page };
    });
    ok(geo.page === "canvas" && geo.w > 200, "① 已进入画布页且画布有尺寸", JSON.stringify(geo));
    const CX = geo.x + Math.round(geo.w * 0.45), CY = geo.y + Math.round(geo.h * 0.5);

    /* ---------- ③ 设置面板 ---------- */
    const ui = await win.evaluate(async () => {
      /* 入口有三条可能（左侧栏项 / 画廊页设置按钮 / 命令面板），逐个试：
         只认 data-a 会漏 —— 面板项是 <div class="sr-item" data-a="bg">，但有的版本挂在按钮上。 */
      let clicked = false;
      /* 入口的真实属性是 data-sr（`<div class="sr-item" data-sr="bg">设置背景格式</div>`），
         不是 data-a —— 点错会落到画廊页的设置按钮上，把后续画布测试全打乱。 */
      const cands = [
        document.querySelector('[data-sr="bg"]'),
        document.querySelector('#settings-rail [data-sr="bg"]'),
        document.getElementById("btn-gal-settings")
      ].filter(Boolean);
      for (const b of cands) { try { b.click(); clicked = true; break; } catch (e) { } }
      if (!clicked) {
        const it = Array.from(document.querySelectorAll("#settings-rail [data-a], #settings-rail .sr-item, .sr-item"));
        for (const b of it) {
          const t = (b.getAttribute && (b.getAttribute("data-a") || "")) + "|" + (b.textContent || "");
          if (/bg|设置|背景/.test(t) && b.click) { b.click(); clicked = true; break; }
        }
      }
      await new Promise(r => setTimeout(r, 500));
      const cb = document.getElementById("set-penpan");
      const hint = document.getElementById("penpan-hint");
      const btn = document.getElementById("set-penpan-redetect");
      const shown = document.getElementById("modal-settings").classList.contains("show");
      if (shown) document.getElementById("modal-settings").classList.remove("show");
      return { clicked, shown, hasCb: !!cb, checked: cb ? cb.checked : null, hasHint: !!hint, hintLen: hint ? hint.textContent.length : 0, hasBtn: !!btn };
    });
    ok(ui.shown && ui.hasCb && ui.checked === true, "③ 设置面板有开关且反映当前值（开）", JSON.stringify(ui));
    ok(ui.hasHint && ui.hintLen > 8, "③ 开关下方有状态说明（说明检测通道/生效条件）", "len=" + ui.hintLen);
    ok(ui.hasBtn, "③ 有「立即检测」按钮（探测被环境拦住时用户可手动重试）");

    /* ③' 用户真实操作路径：点开关 → 立刻生效 + 落盘（不是只有 savePenPrefs 被直接调时才对） */
    const uiClick = await win.evaluate(async () => {
      const cb = document.getElementById("set-penpan");
      if (!cb) return { err: "no-checkbox" };
      const wait = ms => new Promise(r => setTimeout(r, ms));
      cb.checked = false; cb.dispatchEvent(new Event("change")); await wait(200);
      const off = { s: S.penMousePan, ls: JSON.parse(localStorage.getItem("wbc.penprefs.v1") || "{}").penMousePan };
      cb.checked = true; cb.dispatchEvent(new Event("change")); await wait(200);
      const on = { s: S.penMousePan, ls: JSON.parse(localStorage.getItem("wbc.penprefs.v1") || "{}").penMousePan };
      return { off: off, on: on };
    });
    ok(uiClick.off && uiClick.off.s === false && uiClick.off.ls === false && uiClick.on && uiClick.on.s === true,
      "③ 点开关立刻生效并落盘（关→S/localStorage 都 false；再开→S 为 true）", JSON.stringify(uiClick));

    /* ---------- 通用准备 / 拖动 ---------- */
    const setup = (o) => win.evaluate((o) => {
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 };
      setTool(o.tool || "pen", true);
      S.penMousePan = o.on !== false;
      window.__penDeviceSet(!!o.dev);
      bumpScene(); _forceFull = true; draw();
      return window.__penPanState();
    }, o || {});
    const drag = async (o) => {
      o = o || {};
      const bp = await win.evaluate(() => ({ px: S.pan.x, py: S.pan.y, n: S.objs.length }));
      await win.mouse.move(o.x || CX, o.y || CY);
      if (o.alt) await win.keyboard.down("Alt");
      if (o.shift) await win.keyboard.down("Shift");
      if (o.space) await win.keyboard.down("Space");
      if (o.ctrl) await win.keyboard.down("Control");
      await win.mouse.down();
      for (let i = 1; i <= 8; i++) await win.mouse.move((o.x || CX) + i * 14, (o.y || CY) + i * 6, { steps: 2 });
      await win.mouse.up();
      if (o.ctrl) await win.keyboard.up("Control");
      if (o.space) await win.keyboard.up("Space");
      if (o.shift) await win.keyboard.up("Shift");
      if (o.alt) await win.keyboard.up("Alt");
      await sleep(280);
      const ap = await win.evaluate(() => ({ px: S.pan.x, py: S.pan.y, n: S.objs.length }));
      return { dPanX: Math.round(ap.px - bp.px), dPanY: Math.round(ap.py - bp.py), dObj: ap.n - bp.n };
    };

    /* ---------- ④ 有板子 → 平移 ---------- */
    const st4 = await setup({ dev: true, on: true });
    const r4 = await drag();
    ok(st4.active === true && Math.abs(r4.dPanX) > 50 && r4.dObj === 0,
      "④ 数位板已连接 + 笔工具：鼠标左键拖动 = 平移画布（不落墨）",
      `active=${st4.active} Δpan=(${r4.dPanX},${r4.dPanY}) Δobj=${r4.dObj}`);

    /* ---------- ⑤ 断开 → 恢复绘制 ---------- */
    const st5 = await setup({ dev: false, on: true });
    const r5 = await drag();
    ok(st5.active === false && r5.dPanX === 0 && r5.dObj === 1,
      "⑤ 断开数位板：立刻恢复原绘制行为（左键落墨、不平移）",
      `active=${st5.active} Δpan=${r5.dPanX} Δobj=${r5.dObj}`);

    /* ---------- ⑥ 开关关 → 恢复绘制 ---------- */
    const st6 = await setup({ dev: true, on: false });
    const r6 = await drag();
    ok(st6.active === false && r6.dPanX === 0 && r6.dObj === 1,
      "⑥ 开关关闭：即使连着板子也按工具绘制",
      `active=${st6.active} Δpan=${r6.dPanX} Δobj=${r6.dObj}`);

    /* ---------- ⑦ Alt 临时强制绘制 ---------- */
    await setup({ dev: true, on: true });
    const r7 = await drag({ alt: true });
    ok(r7.dPanX === 0 && r7.dObj === 1,
      "⑦ 按住 Alt + 左键 = 临时绘制（不必进设置关开关）", `Δpan=${r7.dPanX} Δobj=${r7.dObj}`);

    /* ⑦' Shift 同样是"临时绘制"入口 —— Alt 在 autoHideMenuBar 下会弹菜单栏，Shift 没有副作用 */
    await setup({ dev: true, on: true });
    const r7b = await drag({ shift: true });
    ok(r7b.dPanX === 0 && r7b.dObj === 1,
      "⑦ 按住 Shift + 左键 也临时绘制（Alt 会弹菜单栏，Shift 是并行入口）", `Δpan=${r7b.dPanX} Δobj=${r7b.dObj}`);

    /* ---------- ⑧ 笔始终绘制 ---------- */
    await setup({ dev: true, on: true });
    const r8 = await win.evaluate(() => {
      const host = document.getElementById("canvas-holder");
      const mk = (t, pt, x, y, btns) => new PointerEvent(t, {
        pointerId: 31, pointerType: pt, clientX: x, clientY: y, button: 0,
        buttons: btns, pressure: 0.6, bubbles: true, cancelable: true
      });
      const n0 = S.objs.length, p0 = S.pan.x;
      host.dispatchEvent(mk("pointerdown", "pen", 520, 430, 1));
      for (let i = 1; i <= 8; i++) host.dispatchEvent(mk("pointermove", "pen", 520 + i * 12, 430 + i * 5, 1));
      host.dispatchEvent(mk("pointerup", "pen", 616, 470, 0));
      return { dObj: S.objs.length - n0, dPanX: Math.round(S.pan.x - p0) };
    });
    ok(r8.dObj === 1 && r8.dPanX === 0, "⑧ 笔（pointerType=pen）始终绘制，不被平移抢走", `Δobj=${r8.dObj} Δpan=${r8.dPanX}`);

    /* ---------- ⑨ 荧光笔也生效 ---------- */
    const st9 = await setup({ dev: true, on: true, tool: "hl" });
    const r9 = await drag();
    ok(st9.tool === "hl" && Math.abs(r9.dPanX) > 50 && r9.dObj === 0,
      "⑨ 荧光笔（hl）同样按「笔刷」处理：鼠标左键 = 平移", `tool=${st9.tool} Δpan=${r9.dPanX} Δobj=${r9.dObj}`);

    /* ---------- ⑩ 选择工具行为不变（与无板子基线对比） ---------- */
    await setup({ dev: false, on: true, tool: "select" });
    const base = await drag();
    await setup({ dev: true, on: true, tool: "select" });
    const withDev = await drag();
    ok(base.dPanX === withDev.dPanX && base.dObj === withDev.dObj,
      "⑩ 选择工具不受本开关影响（与「无板子」基线逐项相等）",
      `基线=${JSON.stringify(base)} 有板子=${JSON.stringify(withDev)}`);

    /* ---------- ⑪ 空格+左键仍平移、不绘制 ---------- */
    await setup({ dev: true, on: false });
    const r11 = await drag({ space: true });
    ok(Math.abs(r11.dPanX) > 40 && r11.dObj === 0,
      "⑪ 空格+左键 仍平移且不绘制（开关关闭时也一致）", `Δpan=${r11.dPanX} Δobj=${r11.dObj}`);

    /* ---------- ⑫ Ctrl+左键仍走原逻辑（空白处平移） ---------- */
    await setup({ dev: true, on: true });
    const r12 = await drag({ ctrl: true });
    ok(Math.abs(r12.dPanX) > 40 && r12.dObj === 0,
      "⑫ Ctrl+左键 仍是原语义（空白处平移，不做本开关的额外处理）", `Δpan=${r12.dPanX} Δobj=${r12.dObj}`);

    /* ---------- ⑭ 检测通道有结论 ---------- */
    const probe = await win.evaluate(async () => {
      /* 自动化环境不自动探测（主进程 PEN_AUTO_PROBE=false），这里主动触发一次：
         走的是页面内的 penProbe(true)，会同步 _penProbeMode，正是我们要验证的链路。 */
      let r = null;
      try { r = await penProbe(true); } catch (e) { r = { err: String(e && e.message || e) }; }
      const c = await window.penBridge.cached();
      const st = window.__penPanState();
      return { cached: c, mode: st.mode, r: r && { ok: r.ok, connected: r.connected, err: String(r.err || "").slice(0, 60) } };
    });
    ok(probe.mode === "pnp" || probe.mode === "failed",
      "⑭ 检测通道给出了结论（pnp=系统可用 / failed=环境不允许，两种都算通过，不会无限重试）",
      `mode=${probe.mode} auto=${probe.cached && probe.cached.auto} err=${String((probe.r && probe.r.err) || "").slice(0, 40)}`);

    /* ---------- ⑬ 持久化（放最后：要重载页面） ---------- */
    await win.evaluate(() => { S.penMousePan = false; savePenPrefs(); });
    await win.reload();
    await win.waitForLoadState("domcontentloaded");
    await sleep(3200);
    const after = await win.evaluate(() => ({
      v: JSON.parse(localStorage.getItem("wbc.penprefs.v1") || "{}").penMousePan,
      s: S.penMousePan,
      cb: (document.getElementById("set-penpan") || {}).checked
    }));
    ok(after.v === false && after.s === false,
      "⑬ 开关状态持久化：存 false → 重载后仍是 false（localStorage + S 都一致）", JSON.stringify(after));

    ok(errs.length === 0, "运行期没有页面异常", errs.slice(0, 2).join(" | "));
    console.log(`\n  ${pass} PASS / ${fail} FAIL`);
    try { await br.close(); } catch (e) { }
  } catch (e) {
    console.log("  异常：" + ((e && e.message) || e));
    fail++;
    console.log(`\n  ${pass} PASS / ${fail} FAIL`);
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})();
