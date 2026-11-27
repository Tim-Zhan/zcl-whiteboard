/* 层级 / 锁定 / 完成勾 回归（2026-11-01）
   用户三条需求：
   1. 用途是写字 → 图片默认永远在最底层，新写的任何东西都在图片上层
   2. 需要调"两张重叠图片谁在前" → 右键图片「置于顶层」，但**只在图片带内部生效**，
      墨迹永远压在图片之上（1.4.64 起的口径；旧口径是图片能越过墨迹，那是用户报的 bug）
   3. 右键图片锁定后，必须有看得见解锁入口（对象菜单 + 套索浮动栏 + 空白处"解除全部锁定"）
   4. 左侧工具栏第一槽的"完成勾"（退出书写→抓取画布）必须回来
   5. 图片置顶后写字不能退回整帧重建（当前走 append 纯追加，比 patch 更强）
   用法：node verify/check-layer.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9481;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-layer-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3500);

    /* ---------- 准备：图片（z 故意给得极大）+ 一条已有笔画 ---------- */
    const prep = await win.evaluate(async () => {
      goCanvas(); await new Promise(r => setTimeout(r, 450));
      S.objs = [];
      const tc = document.createElement("canvas"); tc.width = 400; tc.height = 300;
      const g = tc.getContext("2d"); g.fillStyle = "#378ADD"; g.fillRect(0, 0, 400, 300);
      const io = { type: "image", x: 420, y: 260, w: 400, h: 300, dataUrl: tc.toDataURL(), z: Date.now(), protected: true, imgLoaded: false };
      S.objs.push(io);
      try { ensureImg(io); } catch (e) { }
      /* 第二张图片（1.4.64 新增）：压在图片①上面、z 明显更小。
         用来验证"图片置顶只在图片带内部生效" —— 这是用户抱怨的那个场景：
         为了让两张重叠图片里下面那张露出来，右键「置于顶层」，结果连带把墨迹也压住了。 */
      const tc2 = document.createElement("canvas"); tc2.width = 260; tc2.height = 180;
      const g2 = tc2.getContext("2d"); g2.fillStyle = "#E0A030"; g2.fillRect(0, 0, 260, 180);
      const io2 = { type: "image", x: 760, y: 100, w: 260, h: 180, dataUrl: tc2.toDataURL(), z: 100, protected: true, imgLoaded: false };
      S.objs.push(io2);
      try { ensureImg(io2); } catch (e) { }
      // 已有笔画：z 明显【小于】图片（模拟历史存档里 z 乱序的情况）
      S.objs.push({ type: "stroke", points: [{ x: 460, y: 320, p: .6 }, { x: 700, y: 460, p: .6 }], color: "#000", width: 5, opacity: 1, z: 1000, pressureMode: true });
      bumpScene(); _forceFull = true; draw();
      await new Promise(r => setTimeout(r, 600));
      setTool("select"); S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; draw(); updateSelBox();
      const hr = document.getElementById("canvas-holder").getBoundingClientRect();
      return { hr: hr.toJSON(), n: S.objs.length, order: sortedObjs(sceneSig().all).map(o => o.type) };
    });
    console.log("prep", JSON.stringify({ n: prep.n, order: prep.order }));

    // 1) 图片默认沉底：即使图片的 z 远大于笔画
    ok(prep.order[0] === "image" && prep.order[prep.order.length - 1] === "stroke",
      "图片默认在最底层（与 o.z 大小无关）", prep.order.join(" < "));

    // 2) 新写的字在图片上层
    const r2 = await win.evaluate(async () => {
      S.objs.push({ type: "stroke", points: [{ x: 500, y: 380, p: .6 }, { x: 620, y: 430, p: .6 }], color: "#E71224", width: 5, opacity: 1, z: Date.now(), pressureMode: true });
      bumpScene(); draw();
      const ord = sortedObjs(sceneSig().all).map(o => o.type);
      return { ord, lastIsStroke: ord[ord.length - 1] === "stroke", imgIdx: ord.indexOf("image") };
    });
    ok(r2.lastIsStroke && r2.imgIdx === 0, "新写的墨迹显示在图片上层", r2.ord.join(" < "));

    // 3) 右键【下面那张】图片 → 置于顶层（1.4.64 的核心场景：两张重叠图片）
    /* 图片① 420..820 × 260..560；图片② 760..1020 × 100..280（z 更小 = 在下面）。
       点图片② 的独占区域（y 100..260 里图片① 够不着的地方）才能选中下面那张。 */
    const ptImg2 = { x: prep.hr.x + 900, y: prep.hr.y + 150 };
    const ptImg = { x: prep.hr.x + 770, y: prep.hr.y + 520 };   // 图片① 独占区（锁定段用）
    const ptOverlap = { x: prep.hr.x + 790, y: prep.hr.y + 270 }; // 两图重叠区 x760..820 × y260..280
    await win.mouse.click(ptImg2.x, ptImg2.y, { button: "right" });
    await sleep(250);
    const m1 = await win.evaluate(() => ({
      show: document.getElementById("ctx-menu").classList.contains("show"),
      sel: S.sel.map(o => o.type),
      selX: S.sel[0] && S.sel[0].x,
      lockText: document.getElementById("mi-lock").textContent,
      unlockVisible: document.getElementById("mi-unlock").offsetParent !== null,
    }));
    ok(m1.show && m1.sel[0] === "image" && m1.selX === 760, "右键命中下面那张重叠图片", JSON.stringify(m1.sel) + " x=" + m1.selX);
    ok(m1.lockText === "锁定位置" && m1.unlockVisible === false, "未锁定时：只有「锁定位置」，没有「解除锁定」", m1.lockText);

    const beforeFront = await win.evaluate(() => {
      const imgs = sortedObjs(sceneSig().all).filter(o => o.type === "image");
      return { topX: imgs[imgs.length - 1] && imgs[imgs.length - 1].x };
    });
    ok(beforeFront.topX === 420, "置顶前：图片①（z 更大）压在图片②上面", "topImgX=" + beforeFront.topX);

    await win.evaluate(() => document.querySelector('#ctx-menu [data-a="front"]').click());
    await sleep(250);
    const r3 = await win.evaluate(() => {
      const arr = sortedObjs(sceneSig().all);
      const imgs = arr.filter(o => o.type === "image");
      return {
        ord: arr.map(o => o.type),
        lifted: S.objs.filter(o => o.zLifted).length,
        imgZ: imgs.map(o => o.x + ":" + o.z),
        topImgX: imgs[imgs.length - 1].x,
      };
    });
    /* 1.4.64 新口径（严格于旧口径）：图片"置顶"只在图片带内部生效 ——
       图片② 排到了图片之间最前（真正解决了用户"两张重叠图谁在前"的诉求），
       但**仍然在所有墨迹之下**，而且不再打 zLifted（标志与渲染必须一致）。 */
    ok(r3.topImgX === 760, "「置于顶层」把下面那张图片提到了图片之间最前", "topImgX=" + r3.topImgX + " z=" + r3.imgZ.join(","));
    ok(r3.ord[0] === "image" && r3.ord[r3.ord.length - 1] === "stroke",
      "图片置顶后依然沉在墨迹之下（1.4.64：线条永远在图片之上）", r3.ord.join(" < "));
    ok(r3.lifted === 0, "图片不再被标记 zLifted（标志与渲染口径一致）", "lifted=" + r3.lifted);

    // 3b) 重叠区右键：命中的必须是刚置顶的图片②
    await win.mouse.click(ptOverlap.x, ptOverlap.y, { button: "right" });
    await sleep(250);
    const ov = await win.evaluate(() => ({ type: S.sel[0] && S.sel[0].type, x: S.sel[0] && S.sel[0].x }));
    ok(ov.type === "image" && ov.x === 760, "重叠区右键命中置顶后的图片②（图片间 z 序真的变了）", ov.type + " x=" + ov.x);
    await win.keyboard.press("Escape");
    await sleep(150);

    // 4) 置顶后新写的字仍然落在图片【之上】，且走纯追加（不整帧重建）
    const r4 = await win.evaluate(async () => {
      const before = S.objs.length;
      S.objs.push({ type: "stroke", points: [{ x: 820, y: 400, p: .6 }, { x: 940, y: 450, p: .6 }], color: "#02A556", width: 5, opacity: 1, z: Date.now() + 99999, pressureMode: true });
      bumpScene(); _forceFull = false; draw();
      await new Promise(r => setTimeout(r, 60));
      const arr = sortedObjs(sceneSig().all);
      return { ord: arr.map(o => o.type), act: _lastAct, added: S.objs.length - before, imgIdx: arr.findIndex(o => o.type === "image") };
    });
    ok(r4.ord[r4.ord.length - 1] === "stroke" && r4.imgIdx >= 0,
      "图片置顶后，新写的字仍然落在图片之上（旧版会沉到图下 = 用户报的 bug）", r4.ord.join(" < "));
    ok(r4.act === "append",
      "置顶后写字走纯追加（比 patch 更强：整段增量零重建）", "act=" + r4.act);

    // 5) 锁定 → 必须有可见的解锁入口
    await win.mouse.click(ptImg.x, ptImg.y, { button: "right" });
    await sleep(250);
    const selType = await win.evaluate(() => S.sel.map(o => o.type));
    ok(selType[0] === "image", "图片① 独占区右键仍能命中图片", selType.join(","));
    await win.evaluate(() => document.getElementById("mi-lock").click());
    await sleep(250);
    const r5 = await win.evaluate(() => ({ locked: S.objs.filter(o => o.locked).length }));
    ok(r5.locked === 1, "点「锁定位置」后对象被锁定", JSON.stringify(r5));

    await win.mouse.click(ptImg.x, ptImg.y, { button: "right" });
    await sleep(250);
    const r6 = await win.evaluate(() => ({
      unlockVisible: document.getElementById("mi-unlock").offsetParent !== null,
      unlockText: document.getElementById("mi-unlock").textContent,
      lockVisible: document.getElementById("mi-lock").offsetParent !== null,
      boxLocked: document.getElementById("sel-box").classList.contains("locked"),
    }));
    ok(r6.unlockVisible && r6.unlockText === "解除锁定", "锁定后右键菜单出现「解除锁定」", JSON.stringify(r6));
    ok(!r6.lockVisible, "锁定后不再显示「锁定位置」（两项互斥）", "lockVisible=" + r6.lockVisible);
    ok(r6.boxLocked, "选中框变成锁定态（虚线，提示拖不动）", "boxLocked=" + r6.boxLocked);

    await win.evaluate(() => document.getElementById("mi-unlock").click());
    await sleep(250);
    const r7 = await win.evaluate(() => ({ locked: S.objs.filter(o => o.locked).length }));
    ok(r7.locked === 0, "点「解除锁定」能解掉", JSON.stringify(r7));

    // 6) 套索浮动栏的解锁按钮
    const r8 = await win.evaluate(async () => {
      S.objs[0].locked = true; S.sel = [S.objs[0]]; draw(); updateSelBox();
      await new Promise(r => setTimeout(r, 80));
      const b = document.getElementById("ltb-unlock");
      const tb = document.getElementById("lasso-tb");
      const vis = b ? b.offsetParent !== null : false;
      const dbg = { tbShow: tb.classList.contains("show"), tbDisp: getComputedStyle(tb).display, btnDisp: b ? getComputedStyle(b).display : "?", btnInline: b ? b.style.display : "?" };
      b.click();
      await new Promise(r => setTimeout(r, 60));
      return { vis, dbg, locked: S.objs.filter(o => o.locked).length };
    });
    ok(r8.vis, "选中锁定对象时，套索浮动栏出现解锁定按钮", JSON.stringify(r8.dbg));
    ok(r8.locked === 0, "浮动栏的解锁定按钮真的能解开", JSON.stringify(r8));

    // 7) 空白处「解除全部锁定」
    const r9 = await win.evaluate(async () => {
      S.objs.forEach(o => o.locked = true);
      S.sel = []; draw(); updateSelBox();
      const hr = document.getElementById("canvas-holder").getBoundingClientRect();
      document.getElementById("canvas-holder").dispatchEvent(new MouseEvent("contextmenu", {
        clientX: hr.x + hr.width - 40, clientY: hr.y + hr.height - 40, bubbles: true, cancelable: true, button: 2
      }));
      await new Promise(r => setTimeout(r, 60));
      const el = document.getElementById("mi-unlock-all");
      const vis = el.offsetParent !== null;
      const canvasMode = document.getElementById("ctx-menu").classList.contains("canvas-mode");
      el.click();
      await new Promise(r => setTimeout(r, 60));
      return { vis, canvasMode, locked: S.objs.filter(o => o.locked).length };
    });
    ok(r9.canvasMode && r9.vis, "空白处右键出现「解除全部锁定」", JSON.stringify(r9));
    ok(r9.locked === 0, "「解除全部锁定」把所有对象都解开", JSON.stringify(r9));

    // 8) 完成勾回来了
    const r10 = await win.evaluate(() => {
      const tb = document.getElementById("toolbar");
      const vis = [...tb.querySelectorAll("button")].filter(b => b.offsetParent !== null);
      const p = document.getElementById("t-pen");
      return {
        first: vis[0] ? vis[0].id : "", visible: p.offsetParent !== null,
        title: p.title, top: Math.round(p.getBoundingClientRect().top),
      };
    });
    ok(r10.visible && r10.first === "t-pen", "完成勾在第一槽且可见", JSON.stringify(r10));

    await win.click("#t-pen");
    await sleep(200);
    const r11 = await win.evaluate(() => ({ tool: S.tool, active: document.getElementById("t-pen").classList.contains("active"), pop: document.getElementById("pop-ink").classList.contains("show") }));
    ok(r11.tool === "hand", "点完成勾 → 切到抓取画布（hand）", JSON.stringify(r11));
    ok(r11.active, "抓取状态下完成勾高亮（用户看得出笔已收起）");
    ok(!r11.pop, "点完成勾会收起笔面板");

    // 9) 完成勾之后还能正常写字（工具能切回来）
    await win.evaluate(() => { document.querySelector('#toolbar .pen-chip[data-c="#000000"]').click(); });
    await sleep(200);
    const r12 = await win.evaluate(() => ({ tool: S.tool, color: S.color }));
    ok(r12.tool === "pen", "点笔可以重新进入书写", JSON.stringify(r12));

    console.log(`\n${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})();
