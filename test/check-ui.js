/* UI 验证：左侧工具栏形态 + 缩放范围 50%~500% + 官方缩放百分比提示（画布正中）
   断言：工具栏贴左竖排、按钮齐全、缩放钳制到 50/500、HUD 显示正确文本 */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9361;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitCDP() {
  for (let i = 0; i < 90; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) {}
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}

let pass = 0, fail = 0;
function chk(name, ok, extra) {
  if (ok) { pass++; console.log("  PASS", name, extra === undefined ? "" : extra); }
  else { fail++; console.log("  FAIL", name, extra === undefined ? "" : extra); }
}

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const udd = path.join(require("os").tmpdir(), "wbv-ui-" + process.pid);
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox",
    "--disable-gpu-sandbox", "--user-data-dir=" + udd], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    let win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    if (!win) { await sleep(1500); win = ctx.pages()[0]; }
    await win.waitForLoadState("domcontentloaded");
    await sleep(2200);

    await win.evaluate(() => {
      goCanvas();
      try { closePop(); } catch (e) {}
      S.objs.length = 0;
      const a = [];
      for (let i = 0; i <= 10; i++) a.push({ x: 60 + i * 42, y: 200 + Math.sin(i / 1.5) * 46, p: 0.55 });
      S.objs.push({ type: "stroke", points: a, width: 5, color: "#1f1f1f", opacity: 1, z: 1 });
      S.zoom = 1.47; S.pan = { x: 60, y: 60 };
      updateZoomLabel();
      draw();
    });
    await sleep(500);

    const ui = await win.evaluate(() => {
      const tb = document.querySelector("#toolbar");
      const r = tb.getBoundingClientRect();
      const btns = [...tb.querySelectorAll("button")].filter(b => b.offsetParent !== null);
      const cs = getComputedStyle(tb);
      const hud = document.querySelector("#zoom-hud");
      const hr = hud.getBoundingClientRect();
      return {
        tbPos: S.tbPos,
        cls: tb.className,
        rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
        dir: cs.flexDirection,
        radius: cs.borderTopLeftRadius + "/" + cs.borderTopRightRadius,
        nBtn: btns.length,
        ids: btns.map(b => b.id).join(","),
        firstVisible: btns.length ? btns[0].id : "",
        chipSlots: [...tb.querySelectorAll(".pen-chip")].filter(b => b.offsetParent !== null).map(b => b.dataset.slot || "").join(","),
        pitch: (() => { const ts = [...tb.querySelectorAll("button")].filter(b => b.offsetParent !== null); return ts.length > 1 ? +(ts[1].getBoundingClientRect().top - ts[0].getBoundingClientRect().top).toFixed(1) : -1; })(),
        hudText: hud.textContent,
        hudShown: hud.classList.contains("show"),
        hudCenter: [Math.round(hr.left + hr.width / 2), Math.round(hr.top + hr.height / 2)],
        hudBox: [Math.round(hr.width), Math.round(hr.height)],
        hudBg: getComputedStyle(hud).backgroundColor,
        hudColor: getComputedStyle(hud).color,
        win: [innerWidth, innerHeight],
      };
    });
    console.log("UI:", JSON.stringify(ui, null, 0));

    chk("工具栏位置=left", ui.tbPos === "left", ui.tbPos);
    chk("工具栏贴左边（left≈0）", ui.rect[0] === 0, ui.rect[0]);
    chk("工具栏竖排", ui.dir === "column", ui.dir);
    chk("右侧圆角（左边 0）", /^0px/.test(ui.radius), ui.radius);
    chk("按钮数量=17（第 1 槽=完成勾，其余官方 16 槽）", ui.nBtn === 17, ui.nBtn);
    const allIds = ui.ids.split(",");
    for (const id of ["t-eraser", "t-ruler", "t-lasso", "t-text", "t-note", "t-image", "t-add", "t-undo", "t-redo", "t-hl"])
      chk("存在按钮 #" + id, allIds.includes(id));
    const chips = allIds.filter(() => true);
    chk("笔条 7 个成员（黑/红/蓝/绿/彩虹/银河/黄荧光）", (ui.chipSlots || "").split(",").filter(Boolean).join(",") === "black,red,blue,green,rainbow,galaxy,hlyellow", ui.chipSlots);
    /* 2026-11-01：用户要求把"完成勾"（退出书写→抓取画布）加回左侧最上方。
       它曾经被 1.4.8 的官方 16 槽重排误标成 tb-hidden，勾就消失了。 */
    chk("完成勾在第一槽（最上方）且可见", allIds[0] === "t-pen" && (ui.firstVisible || "") === "t-pen", allIds[0] + " / " + ui.firstVisible);
    chk("旧入口仍然隐藏（t-shape/t-hl-pink）", !chips.includes("t-shape") && !chips.includes("t-hl-pink"));
    chk("槽距=官方 43.7px", ui.pitch === 43.7, ui.pitch);
    chk("缩放提示在画布正中（画布已全出血，中心=视口中心）", Math.abs(ui.hudCenter[0] - ui.win[0] / 2) <= 2 && Math.abs(ui.hudCenter[1] - ui.win[1] / 2) <= 3, JSON.stringify(ui.hudCenter) + " win " + JSON.stringify(ui.win));
    chk("缩放提示为深灰底白字", ui.hudBg !== "rgba(0, 0, 0, 0)" && /rgb\(255, 255, 255\)/.test(ui.hudColor), ui.hudBg + " / " + ui.hudColor);

    // 缩放范围
    const zr = await win.evaluate(() => {
      const out = {};
      setZoom(99); out.max = S.zoom;
      setZoom(0.01); out.min = S.zoom;
      setZoom(1); out.mid = S.zoom;
      setZoom(0.3); out.mid30 = S.zoom;   /* 1.4.59：旧版这里会被钳到 0.5 */
      /* 滚轮路径也要钳制（惯性会连续放大） */
      for (let i = 0; i < 200; i++) zoomAt(window.innerWidth / 2, window.innerHeight / 2, 1.2);
      out.wheelMax = S.zoom;
      for (let i = 0; i < 400; i++) zoomAt(window.innerWidth / 2, window.innerHeight / 2, 0.8);
      out.wheelMin = S.zoom;
      out.label = document.querySelector("#zoom-label").textContent;
      out.hud = document.querySelector("#zoom-hud").textContent;
      out.lastHudShow = document.querySelector("#zoom-hud").classList.contains("show");
      out.panFinite = isFinite(S.pan.x) && isFinite(S.pan.y);
      return out;
    });
    console.log("ZOOM:", JSON.stringify(zr));
    chk("最大 500%", Math.abs(zr.max - 5) < 1e-9, zr.max);
    /* 1.4.59：用户要求把最小缩放从 50% 放开到 10%（看整块板子）。
       这里三条判据跟着产品规格改口径；同时新增"30% 真的生效"——
       旧代码 setZoom(0.3) 会静默钳回 0.5，那一条是加强、不是放宽。 */
    chk("最小 10%", Math.abs(zr.min - 0.1) < 1e-9, zr.min);
    chk("滚轮上限 500%", Math.abs(zr.wheelMax - 5) < 1e-9, zr.wheelMax);
    chk("滚轮下限 10%", Math.abs(zr.wheelMin - 0.1) < 1e-9, zr.wheelMin);
    chk("缩放后 HUD 可见且数值同步", zr.lastHudShow && zr.hud === "10%", zr.hud + " show=" + zr.lastHudShow);
    chk("30% 真的生效（旧版会被钳到 50%）", Math.abs(zr.mid30 - 0.3) < 1e-9, zr.mid30);
    chk("键盘快捷键不再把 pan 算成 NaN", zr.panFinite === true);

    // 工具栏位置三态（设置里可切）：left / top / bottom 都要落到正确方位
    const pos = await win.evaluate(() => {
      const out = {};
      for (const p of ["bottom", "top", "left"]) {
        S.tbPos = p; applyToolbarPos();
        const r = document.querySelector("#toolbar").getBoundingClientRect();
        out[p] = [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height),
                  getComputedStyle(document.querySelector("#toolbar")).flexDirection];
      }
      return out;
    });
    console.log("TBPOS:", JSON.stringify(pos));
    chk("底部横排贴底居中", pos.bottom[3] > pos.bottom[2] === false && pos.bottom[1] > 600 && pos.bottom[4] === "row", JSON.stringify(pos.bottom));
    chk("顶部横排贴顶居中", pos.top[1] < 70 && pos.top[4] === "row", JSON.stringify(pos.top));
    chk("左侧竖排贴左边", pos.left[0] === 0 && pos.left[4] === "column", JSON.stringify(pos.left));

    // HUD 淡出
    const fade = await win.evaluate(async () => {
      setZoom(2); await new Promise(r => setTimeout(r, 1400));
      return document.querySelector("#zoom-hud").classList.contains("show");
    });
    chk("松手约 1s 后 HUD 淡出", fade === false);

    await win.evaluate(() => { S.zoom = 1.47; S.pan = { x: 40, y: 40 }; updateZoomLabel(); draw(); });
    await sleep(400);
    const shot = await win.screenshot();
    fs.writeFileSync(path.join(__dirname, "ui-canvas.png"), shot);
    // 只截左侧工具栏放大看图标
    const tb = await win.evaluate(() => { const r = document.querySelector("#toolbar").getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; });
    const shot2 = await win.screenshot({ clip: { x: Math.max(0, tb.x), y: Math.max(0, tb.y - 10), width: Math.min(120, tb.width + 60), height: Math.min(tb.height + 20, 760) } });
    fs.writeFileSync(path.join(__dirname, "ui-toolbar.png"), shot2);
    console.log("截图: ui-canvas.png / ui-toolbar.png");

    console.log(`\n${pass} 通过 / ${fail} 失败`);
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.error("失败:", e.message);
    process.exitCode = 1;
  } finally {
    try { proc.kill(); } catch (e) {}
    setTimeout(() => process.exit(process.exitCode || 0), 400);
  }
})();
