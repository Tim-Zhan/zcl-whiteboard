/* 右键菜单 + 导入居中回归（2026-10-31 1.3.7）
   1. 空白处右键 → 画布菜单（粘贴/全选/撤销/重做/插入/缩放），对象专属项隐藏，菜单不出屏
   2. 点"全选" → 全部对象被选中
   3. 对象上右键 → 对象菜单（含剪切/复制/组合/删除），画布项隐藏
   4. 导入 SVG → 内容 bbox 中心 = 视窗中心（误差 ≤ 6px）
   5. 插入图片 → 图片中心 = 视窗中心
   用法：node verify/check-menu.js [板子序号] */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9457;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-real-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3500);
    /* 默认选对象最多的板（原来硬编码 41，干净环境必崩）：这条用例只想在一块有内容的板上
       验右键菜单与居中插入，板子序号本身没有语义。 */
    const idx = process.argv[2] ? parseInt(process.argv[2], 10) : await win.evaluate(() => {
      let bi = 0, bn = -1;
      (S.boards || []).forEach((b, i) => { const n = (b.objs || []).length; if (n > bn) { bn = n; bi = i; } });
      return S.boards && S.boards.length ? bi : -1;
    });

    // 准备：打开板子，视图固定，关掉面板
    const prep = await win.evaluate(async (idx) => {
      if (S.boards && S.boards[idx]) {
        loadBoard(S.boards[idx].id);
        await new Promise(r => setTimeout(r, 900));
      }
      goCanvas(); await new Promise(r => setTimeout(r, 450));
      if (!S.objs || S.objs.length < 2) {
        for (let i = 0; i < 3; i++) {
          S.objs.push({ type: 'shape', kind: 'rect', x: 240 + i * 160, y: 220 + i * 90, w: 110, h: 80, color: '#378ADD', fill: '#B5D4F4', sw: 2, z: Date.now() + i });
        }
        try { bumpScene(); } catch (e) { }
        _forceFull = true; draw();
        await new Promise(r => setTimeout(r, 300));
      }
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      document.querySelectorAll(".pop-near").forEach(e => e.classList.remove("show"));
      S.zoom = 1; S.pan = { x: 40, y: 40 }; S.sel = []; draw();
      const hr = document.getElementById("canvas-holder").getBoundingClientRect();
      return { hr: hr.toJSON(), n: S.objs.length, offsetParent: document.getElementById("ctx-menu").offsetParent ? document.getElementById("ctx-menu").offsetParent.id : null };
    }, idx);
    console.log("prep", JSON.stringify(prep));

    // 1) 空白处右键（全画布扫网格找一块真正没有对象的地方）
    //    不能只试 3 个固定点：批量跑时窗口尺寸/已有对象不同，3 个点可能全被盖住 → 偶发 null
    const emptyPt = await win.evaluate(({ hr }) => {
      const cand = [];
      for (let gy = 1; gy <= 9; gy++) {
        for (let gx = 1; gx <= 9; gx++) {
          cand.push([hr.x + hr.width * (gx / 10), hr.y + hr.height * (gy / 10)]);
        }
      }
      // 优先试右下方（离工具栏最远，右键菜单不会被挤）
      cand.sort((a, b) => (b[1] - a[1]) || (b[0] - a[0]));
      for (const [x, y] of cand) {
        const w = worldPt({ clientX: x, clientY: y });
        const hit = S.objs.some(o => { const b = objBounds(o); return w.x >= b.x && w.x <= b.x + b.w && w.y >= b.y && w.y <= b.y + b.h; });
        if (!hit) return { x, y };
      }
      return null;
    }, prep);
    ok(!!emptyPt, "找到画布空白点", JSON.stringify(emptyPt));

    await win.mouse.move(emptyPt.x, emptyPt.y);
    await win.mouse.down({ button: "right" });
    await win.mouse.up({ button: "right" });
    await sleep(180);
    const m1 = await win.evaluate(() => {
      const m = document.getElementById("ctx-menu");
      const vis = [...m.querySelectorAll(".mi")].filter(e => e.offsetParent !== null && !e.classList.contains("sep")).map(e => e.textContent.trim());
      const r = m.getBoundingClientRect();
      const hr = document.getElementById("canvas-holder").getBoundingClientRect();
      return { show: m.classList.contains("show"), canvas: m.classList.contains("canvas-mode"), vis, rect: r.toJSON(), hr: hr.toJSON() };
    });
    ok(m1.show && m1.canvas, "空白右键 → 画布菜单显示", "canvas-mode=" + m1.canvas);
    const need = ["粘贴", "全选", "撤销", "重做", "插入图片", "导入", "缩放 100%", "适应窗口"];
    const missing = need.filter(k => !m1.vis.some(v => v.includes(k)));
    ok(missing.length === 0, "画布菜单项齐全", missing.length ? "缺:" + missing.join(",") : m1.vis.join(" / "));
    ok(!m1.vis.some(v => v.includes("组合") || v.includes("置于顶层")), "对象专属项已隐藏", m1.vis.join(" / "));
    ok(m1.rect.x >= m1.hr.x - 1 && m1.rect.y >= m1.hr.y - 1 && m1.rect.right <= m1.hr.right + 1 && m1.rect.bottom <= m1.hr.bottom + 1, "菜单不出画布区域",
      `menu=${m1.rect.x.toFixed(0)},${m1.rect.y.toFixed(0)} ${m1.rect.width.toFixed(0)}x${m1.rect.height.toFixed(0)}`);

    // 2) 点"全选"
    await win.evaluate(() => { [...document.querySelectorAll("#ctx-menu .mi")].find(e => e.textContent.includes("全选")).click(); });
    await sleep(250);
    const selAll = await win.evaluate(() => ({ sel: S.sel.length, n: S.objs.length }));
    ok(selAll.sel === selAll.n && selAll.n > 0, "全选生效", `${selAll.sel}/${selAll.n}`);

    // 3) 对象上右键
    const objPt = await win.evaluate(() => {
      const o = S.objs.find(o => o.type === "image") || S.objs[0];
      const b = objBounds(o);
      const p = scrPt({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
      const r = document.getElementById("canvas-holder").getBoundingClientRect();
      return { x: r.x + p.x, y: r.y + p.y };
    });
    await win.mouse.move(objPt.x, objPt.y);
    await win.mouse.down({ button: "right" });
    await win.mouse.up({ button: "right" });
    await sleep(180);
    const m2 = await win.evaluate(() => {
      const m = document.getElementById("ctx-menu");
      const vis = [...m.querySelectorAll(".mi")].filter(e => e.offsetParent !== null && !e.classList.contains("sep")).map(e => e.textContent.trim());
      return { show: m.classList.contains("show"), canvas: m.classList.contains("canvas-mode"), vis };
    });
    ok(m2.show && !m2.canvas, "对象右键 → 对象菜单", "canvas-mode=" + m2.canvas);
    ok(m2.vis.some(v => v.includes("置于顶层")) && m2.vis.some(v => v.includes("删除")), "对象菜单项存在", m2.vis.join(" / "));
    ok(!m2.vis.some(v => v.includes("全选")), "对象菜单不含画布项", m2.vis.join(" / "));

    // 4) 导入 SVG 居中
    const imp = await win.evaluate(async () => {
      document.getElementById("ctx-menu").classList.remove("show");
      S.sel = []; draw();
      S.zoom = 1; S.pan = { x: -120, y: -80 };    // 故意给一个非零平移，验证是"视窗中心"而不是"画布原点"
      const before = S.objs.length;
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200" viewBox="0 0 300 200"><rect x="10" y="10" width="280" height="180" fill="#cfe6ff" stroke="#1f1f1f"/><path d="M30 150 L150 40 L270 150" fill="none" stroke="#d13438" stroke-width="4"/></svg>`;
      await importSVG(svg, "t.svg");
      await new Promise(r => setTimeout(r, 700));
      const added = S.objs.slice(before);
      const bb = objsBBox(added);
      const r = document.getElementById("canvas-holder").getBoundingClientRect();
      const cx = r.x + (bb.x + bb.w / 2) * S.zoom + S.pan.x;
      const cy = r.y + (bb.y + bb.h / 2) * S.zoom + S.pan.y;
      return { added: added.length, cx, cy, vcx: r.x + r.width / 2, vcy: r.y + r.height / 2, zoom: S.zoom, bb };
    });
    ok(imp.added > 0, "SVG 导入成功", imp.added + " 个对象");
    ok(Math.abs(imp.cx - imp.vcx) <= 6 && Math.abs(imp.cy - imp.vcy) <= 6, "导入内容居中于视窗",
      `内容中心=${imp.cx.toFixed(0)},${imp.cy.toFixed(0)} 视窗中心=${imp.vcx.toFixed(0)},${imp.vcy.toFixed(0)}`);

    // 5) 插入图片居中（直接调用插入后的落点计算，避免依赖文件选择框）
    const img = await win.evaluate(async () => {
      const c = viewCenterWorld();
      const cv2 = document.createElement("canvas"); cv2.width = 200; cv2.height = 120;
      const g = cv2.getContext("2d"); g.fillStyle = "#ffd"; g.fillRect(0, 0, 200, 120);
      const im = new Image();
      await new Promise(res => { im.onload = res; im.src = cv2.toDataURL(); });
      const w = 200, h = 120;
      const o = { type: "image", x: c.x - w / 2, y: c.y - h / 2, w, h, dataUrl: im.src, img: im, z: Date.now(), protected: true };
      commit(() => { S.objs.push(o); }); draw();
      const b = objBounds(o);
      const pos = scrPt({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
      const r = document.getElementById("canvas-holder").getBoundingClientRect();
      return { cx: r.x + pos.x, cy: r.y + pos.y, vcx: r.x + r.width / 2, vcy: r.y + r.height / 2 };
    });
    ok(Math.abs(img.cx - img.vcx) <= 6 && Math.abs(img.cy - img.vcy) <= 6, "插入图片居中于视窗",
      `${img.cx.toFixed(0)},${img.cy.toFixed(0)} vs ${img.vcx.toFixed(0)},${img.vcy.toFixed(0)}`);

    console.log(`\n${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})();
