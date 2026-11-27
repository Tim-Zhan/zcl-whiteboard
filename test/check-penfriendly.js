/* check-penfriendly.js —— 1.4.30：笔操作适配 + 首次使用说明 + 命令面板
   用户两句话：
     「由于我大部分时间都使用写字笔，所有你把你的软件的操作逻辑啥的都最好适配方便笔操作」
     「第一次使用时弹出软件使用说明」
   本套验证：
     ① 首次启动弹出引导、4 页（3 页内容 + 最后一页变"开始使用"）
     ② 关掉后写 localStorage，重载不再弹；设置里的"使用说明"能再次打开
     ③ Ctrl+K 打开命令面板、可搜索、Enter 执行后关闭
     ④ 命令面板能搜画布里的文本/便签并居中定位（超越原版的那一条）
     ⑤ 掌拒：笔在写时手指按下被丢弃；笔拿开后手指仍能正常画
     ⑥ 笔长按 640ms 弹出右键菜单
     ⑦ 笔悬停显示笔尖预览（圆环尺寸 = 笔宽 × 缩放）
     ⑧ 设置里新增 4 个笔相关开关，且都有持久化
   用法：node verify/check-penfriendly.js */
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9688;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

const UD = path.join(os.tmpdir(), "wbv-penfriendly-" + process.pid + "-" + Date.now());

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome", "--user-data-dir=" + UD], { stdio: "ignore", env });
  let browser = null;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3400);

    /* ---------- ① 首次弹出 ---------- */
    const w1 = await win.evaluate(() => {
      const m = document.getElementById("modal-welcome");
      return { show: m.classList.contains("show"), title: document.getElementById("wl-title").textContent, dots: document.querySelectorAll("#wl-dots .wl-dot").length, next: document.getElementById("wl-next").textContent };
    });
    ok(w1.show, "① 第一次启动自动弹出使用说明", "title=" + w1.title);
    ok(w1.dots === 3, "① 引导共 3 页（圆点数量）", "dots=" + w1.dots);
    ok(/下一步/.test(w1.next), "① 第一页按钮是「下一步」", w1.next);

    /* ---------- ② 翻页 → 最后一页 ---------- */
    const w2 = await win.evaluate(async () => {
      const titles = [];
      for (let i = 0; i < 2; i++) {
        document.getElementById("wl-next").click();
        await new Promise(r => setTimeout(r, 120));
        titles.push(document.getElementById("wl-title").textContent);
      }
      return { titles, next: document.getElementById("wl-next").textContent, skipShown: getComputedStyle(document.getElementById("wl-skip")).display !== "none" };
    });
    ok(w2.titles.length === 2 && w2.titles[0] !== w2.titles[1], "② 翻页后标题变化", w2.titles.join(" → "));
    ok(/开始使用/.test(w2.next), "② 最后一页按钮变成「开始使用」", w2.next);
    ok(!w2.skipShown, "② 最后一页隐藏「跳过」", "display=" + (w2.skipShown ? "有" : "隐藏"));

    /* ---------- ③ 关闭 + 记忆 ---------- */
    const w3 = await win.evaluate(() => {
      document.getElementById("wl-next").click();
      const m = document.getElementById("modal-welcome");
      return { show: m.classList.contains("show"), flag: localStorage.getItem("wbc.welcome.v1") };
    });
    ok(!w3.show && w3.flag === "1", "③ 点「开始使用」关闭并记住（不再骚扰）", "flag=" + w3.flag);

    await win.reload({ waitUntil: "domcontentloaded" });
    await sleep(3000);
    const w4 = await win.evaluate(() => document.getElementById("modal-welcome").classList.contains("show"));
    ok(!w4, "③ 重开应用不再弹", "show=" + w4);

    /* ---------- ③b 设置里能再看 ---------- */
    const w5 = await win.evaluate(async () => {
      document.getElementById("btn-app-more").click();
      await new Promise(r => setTimeout(r, 320));
      const it = document.querySelector('[data-sr="welcome"]');
      if (!it) return { found: false };
      it.scrollIntoView({ block: "center" });
      await new Promise(r => setTimeout(r, 200));
      it.click();
      await new Promise(r => setTimeout(r, 200));
      return { found: true, show: document.getElementById("modal-welcome").classList.contains("show"), railHidden: !document.getElementById("settings-rail").classList.contains("show") };
    });
    ok(w5.found && w5.show, "③ 设置 →「软件使用说明」能重新打开", "found=" + w5.found);
    ok(w5.railHidden, "③ 打开说明时自动收起设置栏（不叠两层）", "rail.show=" + !w5.railHidden);
    await win.evaluate("welcomeDone(); 0");

    /* ---------- 进入画布 ---------- */
    await win.evaluate(`goCanvas(); new Promise(r=>setTimeout(r,700));`);

    /* ---------- ④ 命令面板 ---------- */
    await win.keyboard.press("Control+k");
    await sleep(320);
    const c1 = await win.evaluate(() => ({
      show: document.getElementById("cmdk").classList.contains("show"),
      focused: document.activeElement && document.activeElement.id,
      count: document.getElementById("ck-count").textContent
    }));
    ok(c1.show, "④ Ctrl+K 打开命令面板", "count=" + c1.count);
    ok(c1.focused === "ck-q", "④ 打开后焦点在搜索框（可直接打字）", c1.focused);

    await win.keyboard.type("橡皮");
    await sleep(260);
    const c2 = await win.evaluate(() => ({
      first: (document.querySelector("#ck-list .ck-item .ck-t") || {}).textContent || "",
      n: document.querySelectorAll("#ck-list .ck-item").length
    }));
    ok(/橡皮/.test(c2.first), "④ 搜索「橡皮」首条命中", c2.first);

    await win.evaluate(() => { document.getElementById("ck-q").value = "撤销"; document.getElementById("ck-q").dispatchEvent(new Event("input")); 0; });
    await sleep(180);
    const before = await win.evaluate(() => S.histIdx);
    await win.keyboard.press("Enter");
    await sleep(300);
    const c3 = await win.evaluate(() => ({ show: document.getElementById("cmdk").classList.contains("show"), hist: S.histIdx }));
    ok(!c3.show, "④ Enter 执行后面板关闭", "show=" + c3.show);

    /* ---------- ⑤ 画布内搜索定位 ---------- */
    const c4 = await win.evaluate(async () => {
      S.objs = S.objs.filter(o => o.type !== "text");
      const o = { type: "text", x: 2400, y: 1800, text: "季度预算复盘", color: "#1f1f1f", fontSize: 24, fontFamily: "Segoe UI", z: Date.now() };
      S.objs.push(o);
      S.zoom = 1; S.pan = { x: 20, y: 20 }; invalidateScene(); _forceFull = true; draw();
      ckOpen();
      const q = document.getElementById("ck-q");
      q.value = "预算"; q.dispatchEvent(new Event("input"));
      await new Promise(r => setTimeout(r, 160));
      const items = [...document.querySelectorAll("#ck-list .ck-item")];
      const hit = items.find(el => /季度预算复盘/.test(el.textContent));
      const grp = hit ? hit.querySelector(".ck-g").textContent : "";
      if (hit) hit.click();
      await new Promise(r => setTimeout(r, 320));
      return { found: !!hit, grp, sel: S.sel.length ? S.sel[0].text : "", closed: !document.getElementById("cmdk").classList.contains("show"), pan: { x: Math.round(S.pan.x), y: Math.round(S.pan.y) } };
    });
    ok(c4.found, "⑤ 命令面板能搜到画布里的文本", "group=" + c4.grp);
    ok(c4.sel === "季度预算复盘" && c4.closed, "⑤ 点结果后选中并关闭面板", "sel=" + c4.sel);
    ok(c4.pan.x !== 20 || c4.pan.y !== 20, "⑤ 视图已居中到该对象", "pan=" + c4.pan.x + "," + c4.pan.y);

    /* ---------- ⑥ 掌拒 ---------- */
    const p1 = await win.evaluate(async () => {
      S.objs = []; S.tool = "pen"; S.page = "canvas"; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 };
      const holder = document.getElementById("canvas-holder");
      const mk = (type, pt, x, y, extra) => new PointerEvent(type, Object.assign({
        pointerId: pt === "pen" ? 91 : 92, pointerType: pt, clientX: x, clientY: y,
        bubbles: true, cancelable: true, isPrimary: true, button: 0, buttons: 1, pressure: 0.4
      }, extra || {}));
      /* 笔落笔 */
      holder.dispatchEvent(mk("pointerdown", "pen", 600, 400));
      const afterPen = dragMode;
      /* 笔还按着时，手掌按上来 */
      holder.dispatchEvent(mk("pointerdown", "touch", 720, 520));
      const afterPalm = dragMode;
      holder.dispatchEvent(mk("pointerup", "pen", 600, 400));
      await new Promise(r => setTimeout(r, 60));
      return { afterPen, afterPalm };
    });
    ok(p1.afterPen === "draw", "⑥ 笔落笔进入绘制", "dragMode=" + p1.afterPen);
    ok(p1.afterPalm === "draw", "⑥ 笔在写时手掌按下被丢弃（不抢手势、不另起一笔）", "dragMode=" + p1.afterPalm);

    const p2 = await win.evaluate(async () => {
      const holder = document.getElementById("canvas-holder");
      await new Promise(r => setTimeout(r, 1100));   /* 等掌拒窗口（900ms）过去 */
      const mk = (type, pt, x, y) => new PointerEvent(type, {
        pointerId: pt === "pen" ? 93 : 94, pointerType: pt, clientX: x, clientY: y,
        bubbles: true, cancelable: true, isPrimary: true, button: 0, buttons: 1, pressure: 0.4
      });
      holder.dispatchEvent(mk("pointerdown", "touch", 700, 500));
      const dm = dragMode;
      holder.dispatchEvent(mk("pointerup", "touch", 700, 500));
      return { dm };
    });
    ok(p2.dm === "draw", "⑥ 笔拿开之后手指仍能正常画（掌拒只看笔活动窗口）", "dragMode=" + p2.dm);

    /* ---------- ⑦ 长按菜单 ---------- */
    const p3 = await win.evaluate(async () => {
      document.getElementById("ctx-menu").classList.remove("show");
      S.objs = []; S.sel = []; S.tool = "pen";
      const holder = document.getElementById("canvas-holder");
      const ev = (t, x, y) => new PointerEvent(t, { pointerId: 95, pointerType: "pen", clientX: x, clientY: y, bubbles: true, cancelable: true, isPrimary: true, button: 0, buttons: 1, pressure: 0.4 });
      holder.dispatchEvent(ev("pointerdown", 640, 430));
      await new Promise(r => setTimeout(r, 780));
      const open = document.getElementById("ctx-menu").classList.contains("show");
      holder.dispatchEvent(ev("pointerup", 640, 430));
      await new Promise(r => setTimeout(r, 120));
      document.getElementById("ctx-menu").classList.remove("show");
      return { open };
    });
    ok(p3.open, "⑦ 笔长按 640ms 弹出右键菜单", "ctx-menu.show=" + p3.open);

    const p4 = await win.evaluate(async () => {
      document.getElementById("ctx-menu").classList.remove("show");
      const holder = document.getElementById("canvas-holder");
      const ev = (t, x, y) => new PointerEvent(t, { pointerId: 96, pointerType: "pen", clientX: x, clientY: y, bubbles: true, cancelable: true, isPrimary: true, button: 0, buttons: 1, pressure: 0.4 });
      holder.dispatchEvent(ev("pointerdown", 640, 430));
      await new Promise(r => setTimeout(r, 180));
      holder.dispatchEvent(ev("pointermove", 760, 520));      /* 移动 → 取消长按 */
      await new Promise(r => setTimeout(r, 640));
      const open = document.getElementById("ctx-menu").classList.contains("show");
      holder.dispatchEvent(ev("pointerup", 760, 520));
      return { open };
    });
    ok(!p4.open, "⑦ 拖动超过 8px 不弹菜单（不打断平移/拖动）", "ctx-menu.show=" + p4.open);

    /* ---------- ⑧ 笔尖预览 ---------- */
    const p5 = await win.evaluate(async () => {
      S.tool = "pen"; S.width = 4; S.zoom = 2; S.sel = []; draw();
      const holder = document.getElementById("canvas-holder");
      holder.dispatchEvent(new PointerEvent("pointermove", { pointerId: 97, pointerType: "pen", clientX: 500, clientY: 300, bubbles: true, cancelable: true, isPrimary: true, button: -1, buttons: 0, pressure: 0 }));
      await new Promise(r => setTimeout(r, 90));
      const el = document.getElementById("pen-preview");
      const cs = getComputedStyle(el);
      return { disp: cs.display, w: parseFloat(el.style.width), tr: el.style.transform };
    });
    ok(p5.disp === "block", "⑧ 笔悬停（未接触）显示笔尖预览", "display=" + p5.disp);
    ok(Math.abs(p5.w - 8) <= 1.5, "⑧ 预览直径 = 笔宽 × 缩放（4×2=8px）", "w=" + p5.w);
    ok(/translate\(/.test(p5.tr), "⑧ 预览跟随笔尖位置", p5.tr);

    const p6 = await win.evaluate(async () => {
      const holder = document.getElementById("canvas-holder");
      holder.dispatchEvent(new PointerEvent("pointermove", { pointerId: 97, pointerType: "pen", clientX: 520, clientY: 320, bubbles: true, cancelable: true, isPrimary: true, button: 0, buttons: 1, pressure: 0.5 }));
      await new Promise(r => setTimeout(r, 90));
      return getComputedStyle(document.getElementById("pen-preview")).display;
    });
    ok(p6 === "none", "⑧ 笔一接触就收起预览（看真实笔迹）", "display=" + p6);

    /* ⑧b 橡皮不用笔尖预览（1.4.34）：橡皮已有专属自适应圈，再叠一个按 zoom 缩放的固定圈会让
       "自适应大小/缩放"看起来不对 —— 内圈不随速度变，外圈随缩放翻倍，和真实擦除半径对不上。 */
    const pe = await win.evaluate(async () => {
      S.tool = "eraser"; S.zoom = 3; S.eraserR = 20; draw();
      const holder = document.getElementById("canvas-holder");
      holder.dispatchEvent(new PointerEvent("pointermove", { pointerId: 98, pointerType: "pen", clientX: 400, clientY: 400, bubbles: true, cancelable: true, isPrimary: true, button: -1, buttons: 0, pressure: 0 }));
      await new Promise(r => setTimeout(r, 90));
      const pv = document.getElementById("pen-preview");
      const ec = document.getElementById("eraser-cursor");
      return {
        pv: getComputedStyle(pv).display,
        ec: getComputedStyle(ec).display,
        ecW: parseFloat(ec.style.width)
      };
    });
    ok(pe.pv === "none", "⑧b 橡皮悬停不画笔尖预览（避免两个圈打架）", "pen-preview=" + pe.pv);
    ok(pe.ec === "block" && Math.abs(pe.ecW - 40) <= 1.5, "⑧b 橡皮只有一个自适应圈，尺寸=2×半径（不乘缩放）",
      `display=${pe.ec} w=${pe.ecW}（zoom=3, r=20 → 期望 40px）`);

    /* ---------- ⑨ 设置项 ---------- */
    const s1 = await win.evaluate(() => {
      const ids = ["sr-palmreject", "sr-penpreview", "sr-longpress", "sr-penquiet"];
      return ids.map(id => { const el = document.getElementById(id); return !!el && el.classList.contains("on"); });
    });
    ok(s1.every(Boolean), "⑨ 设置里 4 个笔开关都在且默认开", s1.join(","));

    const s2 = await win.evaluate(() => {
      srToggle("sr-penpreview");
      const p = JSON.parse(localStorage.getItem("wbc.penprefs.v1") || "{}");
      const off = S.penPreview === false;
      srToggle("sr-penpreview");
      const p2 = JSON.parse(localStorage.getItem("wbc.penprefs.v1") || "{}");
      return { off, saved: p.penPreview, back: p2.penPreview };
    });
    ok(s2.off && s2.saved === false && s2.back === true, "⑨ 关闭后落盘、再打开恢复", "saved=" + s2.saved + " back=" + s2.back);

    console.log(`\n${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally {
    try { if (browser) await browser.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
})();
