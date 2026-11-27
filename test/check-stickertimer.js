/* 贴纸 / 教育计时器「放大就跑」回归（1.4.74）
   用户报：「贴纸和教育计时器没法放大，一放大它们就跑」。
   实测根因两条，都在"世界尺寸"这一层：
     ① `objBounds` 对这两类返回**固定尺寸**（贴纸 o.size、计时器 160×92），
        缩放手柄改的 `o.w/o.h` 根本不参与 → 拖手柄不会变大；
     ② 缩放手柄的默认分支把 **x/y 当左上角**写回，而这两类的 x/y 是**中心点**
        （objBounds 里 -w/2）→ 位置整体跳半个身位，这就是"一放大就跑"。

   本套件钉五条：
     ① 旧存档（没有 w/h）仍按默认尺寸显示（向后兼容）；
     ② objBounds 认 w/h，且以 (x,y) 为中心；
     ③ 拖 SE 手柄放大 2×：宽高 ×2，**中心按锚点走**（不是跳到左上角）；
     ④ 画布放大 2×：屏幕上图形尺寸 ×2、中心不漂（像素级）；
     ⑤ w/h 进存档（JSON 往返不丢）。

   用法：node verify/check-stickertimer.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");
const { PNG } = require("pngjs");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9651);
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  let pass = 0, fail = 0;
  const ok = (c, m, x) => { if (c) { pass++; console.log("  PASS " + m + (x ? "   [" + x + "]" : "")); } else { fail++; console.log("  FAIL " + m + (x ? "   [" + x + "]" : "")); } };
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1.5",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-stchk-" + process.pid)], { stdio: "ignore", env });
  try {
    let ready = false;
    for (let i = 0; i < 140 && !ready; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); ready = r.ok; } catch (e) { } if (!ready) await sleep(400); }
    if (!ready) throw new Error("CDP 未就绪");
    const br = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = br.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || br.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(3200);
    const errs = []; win.on("pageerror", e => errs.push(String((e && e.message) || e)));

    const init = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const id = "st-" + Date.now();
      S.boards.push({ id: id, name: "st", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(id); await wait(500); goCanvas(); await wait(200);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 };
      const cr = document.getElementById("canvas-holder").getBoundingClientRect();
      return { off: { x: cr.x, y: cr.y }, dpr: window.devicePixelRatio || 1 };
    });

    /* ① 向后兼容 + ② bounds 以 (x,y) 为中心 */
    const geo = await win.evaluate(() => {
      const legacyS = { type: "sticker", x: 500, y: 300, text: "█", size: 48 };          /* 旧数据：无 w/h */
      const legacyT = { type: "timer", x: 500, y: 500, sec: 65, running: false, mode: "up" };
      const grownS = { type: "sticker", x: 500, y: 300, text: "█", size: 48, w: 200, h: 200 };
      const grownT = { type: "timer", x: 500, y: 500, w: 320, h: 184, sec: 65 };
      const b = (o) => { const r = objBounds(o); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) }; };
      return { ls: b(legacyS), lt: b(legacyT), gs: b(grownS), gt: b(grownT) };
    });
    console.log("  bounds：" + JSON.stringify(geo));
    ok(geo.ls.w === 48 && geo.ls.h === 48, "① 旧贴纸（无 w/h）仍按 size 显示", JSON.stringify(geo.ls));
    ok(geo.lt.w === 160 && geo.lt.h === 92, "① 旧计时器按默认 160×92", JSON.stringify(geo.lt));
    ok(geo.gs.w === 200 && geo.gs.x === 400, "② 贴纸认 w/h，且以 (x,y) 为中心", JSON.stringify(geo.gs));
    ok(geo.gt.w === 320 && geo.gt.x === 340, "② 计时器认 w/h，且以 (x,y) 为中心", JSON.stringify(geo.gt));

    /* ③ 拖 SE 手柄放大 2×：中心按锚点走，不许跳到左上角 */
    const rz = await win.evaluate(() => {
      const o = { type: "sticker", x: 250, y: 250, text: "█", size: 100, w: 100, h: 100, z: 1 };
      const t = { type: "timer", x: 700, y: 250, w: 100, h: 100, sec: 3, mode: "up", z: 2 };
      S.objs = [o, t]; S.sel = [o, t];
      const before = [objBounds(o), objBounds(t)].map(b => ({ x: b.x, y: b.y, w: b.w, h: b.h }));
      /* 复刻 sel-box 的手柄按下：corner=se + 初始快照 */
      resizeCorner = "se";
      resizeStartBounds = [objBounds(o), objBounds(t)];
      resizeStartPts = [null, null];
      resizeStartM = [null, null];
      resizeStartWidths = [null, null];
      dragMode = "resize";
      /* 选区包围盒左上角是 (200,200)、右下角 (750,300)；拖到让 kx=ky=2 */
      const sel = { x: 200, y: 200, x2: 750, y2: 300 };
      applyResize({ x: sel.x + (sel.x2 - sel.x) * 2, y: sel.y + (sel.y2 - sel.y) * 2 }, false);
      const after = [objBounds(o), objBounds(t)].map(b => ({ x: b.x, y: b.y, w: b.w, h: b.h, cx: b.x + b.w / 2, cy: b.y + b.h / 2 }));
      resizeCorner = null; dragMode = null;
      return { before, after, o: { x: o.x, y: o.y, w: o.w, h: o.h }, t: { x: t.x, y: t.y, w: t.w, h: t.h } };
    });
    console.log("  缩放：" + JSON.stringify(rz));
    const k = 2;
    const expS = { cx: 200 + (rz.before[0].x + rz.before[0].w / 2 - 200) * k, cy: 200 + (rz.before[0].y + rz.before[0].h / 2 - 200) * k };
    ok(Math.abs(rz.after[0].w - rz.before[0].w * k) < 2, "③ 贴纸宽高按手柄比例放大（100 → 200）", `${rz.before[0].w} → ${rz.after[0].w}`);
    ok(Math.abs(rz.after[0].cx - expS.cx) < 3 && Math.abs(rz.after[0].cy - expS.cy) < 3,
      "③ 贴纸中心按锚点走（不会跳到左上角）", `中心 ${rz.after[0].cx.toFixed(0)},${rz.after[0].cy.toFixed(0)} 期望 ${expS.cx},${expS.cy}`);
    ok(Math.abs(rz.after[1].w - rz.before[1].w * k) < 2, "③ 计时器同样能放大（100 → 200）", `${rz.before[1].w} → ${rz.after[1].w}`);
    ok(rz.o.w === rz.o.h, "③ 贴纸等比（不拉扁）", `w=${rz.o.w.toFixed(0)} h=${rz.o.h.toFixed(0)}`);

    /* ④ 画布 2× 缩放：屏幕尺寸 ×2、中心不漂（像素级，用黑色 "█" 与计时器文字） */
    /* 截图 + 在世界点对应的屏幕窗口里量"非白像素"包围盒。
       ⚠ 两个坑（都踩过）：
         · 取景必须让对象【仍在画布内】：zoom=2 时若不调 pan，世界 y=600 会映射到屏幕 900，
           窗口整个落在画布外 → 量到 0，看着像"没画"；
         · 贴纸用字形墨迹量中心会带字体度量偏差（█ 的墨迹中心不在 em 框中心，字号×2 时
           上移量也×2，实测差 11px）——中心漂移改用计时器的**方框**量（几何真值，与字体无关）。 */
    const scanWin = async (wx, wy, halfCss, z, pan) => {
      await win.evaluate(({ zz, pp }) => { S.zoom = zz; S.pan = pp; bumpScene(); _forceFull = true; draw(); }, { zz: z, pp: pan });
      await sleep(500);
      /* ⚠ 必须读【主画布】而不是整页截图：画布上方叠着右侧工具栏、笔色板、音量条，
         截图里它们都是"非白像素"，会把包围盒撑到 390×480（第一版就是这么量错的）。 */
      return win.evaluate(({ wx, wy, half }) => {
        const cv = document.getElementById("wb-canvas");
        const g = cv.getContext("2d");
        const D = window.devicePixelRatio || 1;
        const cx = (wx * S.zoom + S.pan.x) * D, cy = (wy * S.zoom + S.pan.y) * D;
        const h = half * D;
        const x0 = Math.max(0, Math.round(cx - h)), x1 = Math.min(cv.width, Math.round(cx + h));
        const y0 = Math.max(0, Math.round(cy - h)), y1 = Math.min(cv.height, Math.round(cy + h));
        const w = Math.max(1, x1 - x0), hh = Math.max(1, y1 - y0);
        const d = g.getImageData(x0, y0, w, hh).data;
        let minX = 1e9, maxX = -1, minY = 1e9, maxY = -1, n = 0;
        for (let y = 0; y < hh; y++) {
          for (let x = 0; x < w; x++) {
            const i = (y * w + x) * 4;
            const r = d[i], gg = d[i + 1], b = d[i + 2];
            if (r < 246 || gg < 246 || b < 246) {
              n++;
              if (x < minX) minX = x; if (x > maxX) maxX = x;
              if (y < minY) minY = y; if (y > maxY) maxY = y;
            }
          }
        }
        if (!n) return { n: 0 };
        return { n, w: maxX - minX + 1, h: maxY - minY + 1,
                 relCx: x0 + (minX + maxX) / 2, relCy: y0 + (minY + maxY) / 2, D };
      }, { wx, wy, half: halfCss });
    };

    /* 摆两个对象：贴纸(200,200) 80px、计时器(200,480) 200×120 */
    await win.evaluate(() => {
      S.objs = [
        { type: "sticker", x: 200, y: 200, text: "█", size: 80, w: 80, h: 80, color: "#000000", z: 1 },
        { type: "timer", x: 200, y: 480, w: 200, h: 120, sec: 65, running: false, mode: "up", z: 2 }
      ];
      S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 };
    });
    /* 每个对象各自选 pan，保证 zoom=2 时仍落在同一屏幕点、且都在画布内 */
    const s1 = await scanWin(200, 200, 90, 1, { x: 0, y: 0 });
    const s2 = await scanWin(200, 200, 170, 2, { x: -200, y: -200 });
    const t1 = await scanWin(200, 480, 160, 1, { x: 0, y: 0 });
    const t2 = await scanWin(200, 480, 300, 2, { x: -200, y: -480 });
    console.log("  像素 z1：贴纸=" + JSON.stringify(s1) + " 计时器=" + JSON.stringify(t1));
    console.log("  像素 z2：贴纸=" + JSON.stringify(s2) + " 计时器=" + JSON.stringify(t2));
    ok(s1.n > 50 && s2.n > 50, "④ 两档缩放下贴纸都真的画出来了", `z1=${s1.n} z2=${s2.n}`);
    ok(s1.n && s2.n && Math.abs(s2.w / s1.w - 2) < 0.3, "④ 画布放大 2× 后贴纸屏幕尺寸也 ≈2×", (s1.n && s2.n ? (s2.w / s1.w).toFixed(2) : "-"));
    ok(t1.n > 50 && t2.n > 50, "④ 两档缩放下计时器都真的画出来了", `z1=${t1.n} z2=${t2.n}`);
    ok(t1.n && t2.n && Math.abs(t2.w / t1.w - 2) < 0.2, "④ 画布放大 2× 后计时器外框也 ≈2×（可放大）", (t1.n && t2.n ? (t2.w / t1.w).toFixed(2) : "-"));
    ok(t1.n && t2.n && Math.abs(t2.relCx - t1.relCx) < 6 && Math.abs(t2.relCy - t1.relCy) < 6,
      "④ 计时器中心不随缩放漂移（几何真值）",
      `z1=${t1.relCx.toFixed(0)},${t1.relCy.toFixed(0)}  z2=${t2.relCx.toFixed(0)},${t2.relCy.toFixed(0)}`);

    /* ⑤ 序列化保留 w/h */
    const ser = await win.evaluate(() => {
      const o = { type: "timer", x: 100, y: 100, w: 240, h: 140, sec: 9, running: false, mode: "up", z: 3 };
      const back = JSON.parse(JSON.stringify(o, serReplacer));
      return { w: back.w, h: back.h };
    });
    ok(ser.w === 240 && ser.h === 140, "⑤ 缩放过的大小进存档（JSON 往返不丢）", JSON.stringify(ser));

    ok(errs.length === 0, "⑥ 无页面异常", errs.slice(0, 2).join(" | "));
    console.log(`\n  结果：${pass} PASS / ${fail} FAIL`);
    console.log(`__WB_RESULT__ pass=${pass} fail=${fail}`);
    try { await br.close(); } catch (e) { }
  } catch (e) {
    console.log("  异常：" + ((e && e.stack) || e));
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + (fail + 1));
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})();
