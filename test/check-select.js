/* 选中框缩放回归（2026-10-31 1.3.7「套索和选中图片后只能移动，缩放失效」）
   覆盖：
     1. 选中图片后，四角手柄必须是该点最上层元素（此前 #sel-box 无 z-index，
        被 z-index:1 的 wb-canvas 完全盖住 → 手柄看不见也点不到）
     2. 真鼠标拖拽 se 手柄 → 图片宽高变大且宽高比保持（等比缩放）
     3. 缩放后蓝框跟随对象（框尺寸 = 对象屏幕尺寸）
     4. zoom=2 时手柄仍在正确屏幕位置，且拖拽能改变对象尺寸
     5. 套索选中的多个对象一起缩放（相对布局保持）
   用法：node verify/check-select.js [板子序号] */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9449;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-real-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3500);
    /* 默认选【对象最多的板】：原来硬编码 41，干净环境（没有历史板）一定越界崩溃。
       这条用例靠"磁盘上刚好有第 42 块板"才能跑，属于测试自身脆弱。 */
    const idx = process.argv[2] ? parseInt(process.argv[2], 10) : await win.evaluate(() => {
      let bi = 0, bn = -1;
      (S.boards || []).forEach((b, i) => { const n = (b.objs || []).length; if (n > bn) { bn = n; bi = i; } });
      return S.boards && S.boards.length ? bi : -1;
    });

    async function prep(zoom) {
      return await win.evaluate(async ({ idx, zoom }) => {
        if (S.boards && S.boards[idx]) {
          loadBoard(S.boards[idx].id);
          await new Promise(r => setTimeout(r, 900));
        }
        /* 板子为空 → 自己造几个对象，避免越界崩溃 */
        if (!S.objs || S.objs.length < 3 || !S.objs.some(o => o.type === 'image')) {
          S.objs = [];
          /* 必须含一个【图片】对象：本用例要验"拖角缩放时图片保持宽高比"，
             只造 shape 会让那条断言落空（宽高比自然不保持）。 */
          const tc = document.createElement('canvas'); tc.width = 200; tc.height = 150;
          const tg = tc.getContext('2d'); tg.fillStyle = '#378ADD'; tg.fillRect(0, 0, 200, 150);
          const io = { type: 'image', x: 300, y: 260, w: 200, h: 150, dataUrl: tc.toDataURL(), z: Date.now(), protected: true, imgLoaded: false };
          S.objs.push(io);
          try { ensureImg(io); } catch (e) { }
          for (let i = 0; i < 3; i++) {
            S.objs.push({ type: 'shape', kind: 'rect', x: 220 + i * 170, y: 200 + i * 100, w: 110, h: 80, color: '#378ADD', fill: '#B5D4F4', sw: 2, z: Date.now() + 10 + i });
          }
          await new Promise(r => setTimeout(r, 500));
          try { bumpScene(); } catch (e) { }
          _forceFull = true; draw();
          await new Promise(r => setTimeout(r, 300));
        }
        goCanvas();
        await new Promise(r => setTimeout(r, 420));   /* 等页面进入动画结束，否则量到的框是动画中间态 */
        document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
        document.querySelectorAll(".pop-near").forEach(e => e.classList.remove("show"));
        S.tool = "select";
        S.zoom = zoom; S.pan = { x: 40, y: 40 };
        /* 200% 时整页图片的右下角会跑出窗口，选一个"屏幕上完整可见"的小对象来验手柄。
           2026-10-31 修正：旧条件只看对象自身尺寸，不看它在视窗里的位置 ——
           导入居中后内容整体落在 pan 偏移之后，挑中的字块屏幕 y≈1336（视窗高 866），
           elementFromPoint 在视窗外自然返回 null，误报成"手柄点不到"。
           手柄能不能点是屏幕问题，判定就必须用屏幕坐标。 */
        const inView = (o) => {
          const b = objBounds(o);
          const x = b.x * zoom + S.pan.x, y = b.y * zoom + S.pan.y;
          const w = b.w * zoom, h = b.h * zoom;
          return w > 40 && h > 40 && w < 520 && h < 520 &&
                 x > 60 && y > 60 && x + w < innerWidth - 60 && y + h < innerHeight - 60;
        };
        const img = zoom > 1
          ? (S.objs.find(inView) || S.objs.find(o => { const b = objBounds(o); return b.w * zoom < 520 && b.h * zoom < 520; }) || S.objs[0])
          : (S.objs.filter(o => o.type === "image" && inView(o))[0] || S.objs.filter(o => o.type === "image")[0] || S.objs[0]);
        S.sel = [img]; draw(); updateSelBox(); updateSelBox();
        const box = document.getElementById("sel-box");
        const se = box.querySelector(".hnd.se").getBoundingClientRect();
        const bb = objBounds(img);
        return {
          type: img.type, w: bb.w, h: bb.h, x: bb.x, y: bb.y, cx0: img.x, cy0: img.y,
          screen: { w: bb.w * zoom, h: bb.h * zoom },
          boxRect: box.getBoundingClientRect().toJSON(),
          hnd: se.toJSON(), cx: se.left + se.width / 2, cy: se.top + se.height / 2,
        };
      }, { idx, zoom });
    }

    async function dragHandle(cx, cy, dx, dy) {
      await win.mouse.move(cx, cy);
      await win.mouse.down();
      for (let i = 1; i <= 10; i++) { await win.mouse.move(cx + dx * i / 10, cy + dy * i / 10); await sleep(16); }
      await win.mouse.up();
      await sleep(150);
    }

    // ---- 1/2/3: 100% 选中图片并拖右下角 ----
    console.log("[zoom=100%]");
    let s = await prep(1);
    const top = await win.evaluate(({ x, y }) => {
      const e = document.elementFromPoint(x, y);
      return e ? (e.className || e.id || e.tagName) : null;
    }, { x: s.cx, y: s.cy });
    ok(/hnd/.test(String(top)), "手柄是最上层元素", "topEl=" + top);
    ok(Math.abs(s.boxRect.width - s.screen.w) <= 2 && Math.abs(s.boxRect.height - s.screen.h) <= 2, "蓝框与对象屏幕尺寸一致",
      `box=${s.boxRect.width.toFixed(1)}x${s.boxRect.height.toFixed(1)} obj=${s.screen.w.toFixed(1)}x${s.screen.h.toFixed(1)}`);

    await dragHandle(s.cx, s.cy, 70, 70);
    let a = await win.evaluate(() => { const o = S.sel[0]; const b = objBounds(o); const box = document.getElementById("sel-box").getBoundingClientRect(); return { w: b.w, h: b.h, bw: box.width, bh: box.height, z: S.zoom }; });
    ok(a.w > s.w * 1.05 && a.h > s.h * 1.05, "拖右下角后对象变大", `${s.w.toFixed(0)}x${s.h.toFixed(0)} → ${a.w.toFixed(0)}x${a.h.toFixed(0)}`);
    const ratio0 = s.w / s.h, ratio1 = a.w / a.h;
    ok(Math.abs(ratio1 - ratio0) / ratio0 < 0.02, "图片宽高比保持（等比）", ratio0.toFixed(3) + " → " + ratio1.toFixed(3));
    ok(Math.abs(a.bw - a.w * a.z) <= 2.5 && Math.abs(a.bh - a.h * a.z) <= 2.5, "缩放后蓝框跟随", `box=${a.bw.toFixed(0)}x${a.bh.toFixed(0)}`);

    // ---- 4: zoom=200% ----
    console.log("[zoom=200%]");
    s = await prep(2);
    const top2 = await win.evaluate(({ x, y }) => { const e = document.elementFromPoint(x, y); return e ? (e.className || e.id || e.tagName) : null; }, { x: s.cx, y: s.cy });
    ok(/hnd/.test(String(top2)), "200% 下手柄仍可命中", "topEl=" + top2);
    await dragHandle(s.cx, s.cy, 80, 80);
    a = await win.evaluate(() => { const o = S.sel[0]; const b = objBounds(o); return { w: b.w, h: b.h, z: S.zoom }; });
    ok(a.w > s.w * 1.05, "200% 下拖拽仍能放大", `${s.w.toFixed(0)} → ${a.w.toFixed(0)}`);

    // ---- 5: 多选（套索）整体缩放 ----
    console.log("[多选]");
    const multi = await win.evaluate(async (idx) => {
      /* 干净环境（无历史板）时 idx===-1，S.boards[-1] 是 undefined —— prep() 有防护，这里以前漏了，
         直接抛 "Cannot read properties of undefined (reading 'id')"，整套用例连 0 FAIL 都印不出来。 */
      if (S.boards && S.boards[idx]) {
        loadBoard(S.boards[idx].id);
        await new Promise(r => setTimeout(r, 900));
      } else if (!S.objs || S.objs.length < 3) {
        S.objs = [];
        for (let i = 0; i < 3; i++) {
          S.objs.push({ type: 'shape', kind: 'rect', x: 220 + i * 170, y: 200 + i * 100, w: 110, h: 80, color: '#378ADD', fill: '#B5D4F4', sw: 2, z: Date.now() + i });
        }
        try { bumpScene(); } catch (e) { }
        _forceFull = true; draw();
        await new Promise(r => setTimeout(r, 300));
      }
      goCanvas();
      await new Promise(r => setTimeout(r, 420));
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.tool = "lasso"; S.zoom = 1; S.pan = { x: 40, y: 40 };
      const objs = S.objs.slice(0, 3);
      S.sel = objs; draw(); updateSelBox();
      const box = document.getElementById("sel-box");
      const se = box.querySelector(".hnd.se").getBoundingClientRect();
      return { n: S.sel.length, before: objs.map(o => ({ w: o.w, h: o.h, x: o.x, y: o.y })), cx: se.left + se.width / 2, cy: se.top + se.height / 2, bw: box.getBoundingClientRect().width };
    }, idx);
    await dragHandle(multi.cx, multi.cy, 90, 90);
    const after = await win.evaluate(() => ({ sel: S.sel.length, after: S.sel.map(o => ({ w: o.w, h: o.h, x: o.x, y: o.y })), bw: document.getElementById("sel-box").getBoundingClientRect().width }));
    const grew = after.after.filter((o, i) => (o.w || 0) * (o.h || 0) > (multi.before[i].w || 1) * (multi.before[i].h || 1) * 1.05).length;
    ok(after.sel === multi.n && grew >= multi.n - 1, "多选（套索）整体缩放生效", `${multi.n} 个对象，${grew} 个变大；框 ${multi.bw.toFixed(0)}→${after.bw.toFixed(0)}`);
    ok(after.bw > multi.bw * 1.05, "多选蓝框随缩放扩大", `${multi.bw.toFixed(0)} → ${after.bw.toFixed(0)}`);

    console.log(`\n${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})();
