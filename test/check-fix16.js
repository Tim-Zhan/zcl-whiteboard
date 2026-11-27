/* 1.4.16 逐行审查修复的回归（2026-11-02）
   每一条都对应一个真实缺陷，断言只认结果，不认"代码看起来改过了"：
     1  空板导出：boundsAll 必须给出合法尺寸（原来 w/h 是负数）
     2  改网格/背景：必须让静态层失效（原来判定成 hit，设置点了没反应）
     3  （.whiteboard 回环随 1.4.24 移除；遮罩只走板数据/备份两条链路）
     4  遮罩跟随平移：translateObjs 必须一起搬圆盘
     5  遮罩跟随缩放：按初始值重算，不能每帧累积
     6  导出 SVG 层级：图片必须排在墨迹【前面】（原来按裸 z 排，照片盖住手写）
     7  导出 SVG 旋转：必须有 rotate(...)（原来 rotation 完全没导出）
     8  导出 SVG 计时器：必须写出来（原来整块消失）
     9  粘贴/复制不能带假 Path2D 缓存（serReplacer）
    10  SVG path：Z 之后的 L 不能丢（"M0 0 L10 0 Z L0 10" 必须两段）
    11  单击不位移不能压历史（原来点十几下把撤销栈点空）
    12  文本框内部点击不能被当成画布手势
   用法：node build/verify/check-fix16.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9541;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-fix16-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    /* ---------- 纯函数部分 ---------- */
    const R = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goCanvas(); await wait(350); closePop();
      const out = {};
      S.bg = "#ffffff"; S.grid = "none"; S.zoom = 1; S.pan = { x: 0, y: 0 };

      /* 1. 空板包围盒 */
      S.objs = []; bumpScene(); draw();
      const b0 = boundsAll();
      out.emptyBox = { w: b0.w, h: b0.h, okWH: b0.w > 0 && b0.h > 0 && isFinite(b0.w) && isFinite(b0.h) };
      const svg0 = buildSVG();
      out.emptySvg = { hasNeg: /width="-\d/.test(svg0), len: svg0.length };

      /* 2. 改网格 → 静态层必须整帧重建 */
      const pts = [];
      for (let i = 0; i <= 60; i++) pts.push({ x: 120 + i * 6, y: 260, p: 0.7 });
      const st = { type: "stroke", points: pts, color: "#111111", width: 8, opacity: 1, z: 5, pressureMode: true };
      computeStrokeBounds(st);
      S.objs = [st]; bumpScene(); draw(); draw();
      out.actHit = _lastAct;
      S.grid = "dot"; draw();
      out.actAfterGrid = _lastAct;
      S.grid = "none"; draw();

      /* 3. （1.4.24：.whiteboard 文件格式已整体移除，原来的回环断言删除） */

      /* 4. 平移必须搬遮罩 */
      const st3 = { type: "stroke", points: pts.map(q => ({ x: q.x, y: q.y, p: 0.5 })), width: 10, color: "#111", z: 7 };
      computeStrokeBounds(st3); st3.eraseMask = [{ x: 200, y: 200, r: 7 }];
      translateObjs([st3], 50, -30);
      out.shift = { x: st3.eraseMask[0].x, y: st3.eraseMask[0].y };

      /* 5. 缩放遮罩（模拟 _em0 + applyEraseMaskScale 两帧，不能累积） */
      const st4 = { type: "stroke", points: pts.map(q => ({ x: q.x, y: q.y, p: 0.5 })), width: 10, color: "#111", z: 8 };
      computeStrokeBounds(st4); st4.eraseMask = [{ x: 400, y: 400, r: 10 }];
      st4._em0 = [{ x: 400, y: 400, r: 10 }];
      applyEraseMaskScale(st4, 2, 2, 300, 300);
      const one = { x: st4.eraseMask[0].x, r: st4.eraseMask[0].r };
      applyEraseMaskScale(st4, 2, 2, 300, 300);   /* 同一 k 再来一帧（应当不变） */
      out.scale = { x1: one.x, r1: one.r, x2: st4.eraseMask[0].x, r2: st4.eraseMask[0].r };
      delete st4._em0;

      /* 6~8. 导出 SVG：层级 / 旋转 / 计时器 */
      const ic = document.createElement("canvas"); ic.width = 40; ic.height = 40;
      ic.getContext("2d").fillRect(0, 0, 40, 40);
      const imgO = { type: "image", x: 100, y: 100, w: 200, h: 200, dataUrl: ic.toDataURL("image/png"), z: Date.now() + 9999 };
      const shRot = { type: "shape", kind: "rect", x: 400, y: 100, w: 80, h: 60, color: "#111", width: 2, fill: "none", z: 3, rotation: Math.PI / 2 };
      const tm = { type: "timer", x: 500, y: 420, sec: 65, mode: "up", z: 4 };
      S.objs = [shRot, imgO, st, tm]; bumpScene(); draw();
      const svg = buildSVG();
      /* 1.4.67：墨迹几何从 `<polyline>` 换成 `<path>`（贝塞尔轮廓填充）。
         定位"墨迹在文件里的位置"必须按**载荷属性** data-wb-ink 找，不能按标签名 ——
         按标签名会让这条断言随导出实现一起失效（1.4.67 就误红过一次）。 */
      const inkAt = (() => {
        const m = svg.match(/<(?:path|polyline)\b[^>]*\bdata-wb-ink=/);
        return m ? m.index : -1;
      })();
      out.order = { img: svg.indexOf("<image "), ink: inkAt, timer: svg.indexOf("01:05"), rot: svg.indexOf("rotate(") };

      /* 9. 剪贴板克隆不带运行时缓存 */
      const st5 = { type: "stroke", points: pts.map(q => ({ x: q.x, y: q.y, p: 0.5 })), width: 6, color: "#111", z: 9, _inkPath: { fake: 1 }, _ssegs: [1, 2] };
      const cl = cloneObjsForClip([st5]);
      out.clip = { hasInkPath: cl[0] && Object.prototype.hasOwnProperty.call(cl[0], "_inkPath"), hasSegs: cl[0] && Object.prototype.hasOwnProperty.call(cl[0], "_ssegs"), n: cl.length };

      /* 10. SVG path：Z 之后接 L 不能丢 */
      try {
        const subs = (typeof wbSvgPath !== "undefined" ? wbSvgPath : window.wbSvgPath).flatten("M0 0 L10 0 Z L0 10", 0.25);
        out.path = { subs: subs.length, pts: subs.reduce((a, s) => a + s.pts.length, 0) };
      } catch (e) { out.path = { err: String(e && e.message || e) }; }

      return out;
    });

    console.log("  " + JSON.stringify({ empty: R.emptyBox, svg: R.emptySvg, clip: R.clip, path: R.path }));
    ok(R.emptyBox.okWH, "空板导出包围盒合法（不再出现负宽高）", `${R.emptyBox.w.toFixed(0)}×${R.emptyBox.h.toFixed(0)}`);
    ok(!R.emptySvg.hasNeg && R.emptySvg.len > 60, "空板导出的 SVG 不非法（没有 width=\"-…\"）", `${R.emptySvg.len} 字符`);
    ok(R.actHit === "hit", "静止时静态层走命中缓存（基线行为没被破坏）", R.actHit);
    ok(R.actAfterGrid === "full", "改网格后静态层整帧重建（设置立刻生效）", R.actAfterGrid);
    ok(R.shift.x === 250 && R.shift.y === 170, "半深擦遮罩随对象平移", `${R.shift.x},${R.shift.y}`);
    ok(R.scale.x1 === 500 && Math.abs(R.scale.r1 - 20) < 1e-6 && R.scale.x2 === 500 && Math.abs(R.scale.r2 - 20) < 1e-6,
      "缩放遮罩按初始值重算（多帧不累积）", `x=${R.scale.x2} r=${R.scale.r2}`);
    ok(R.order.img >= 0 && R.order.ink >= 0 && R.order.img < R.order.ink, "导出 SVG：图片排在墨迹之前（不再盖住手写）", `img@${R.order.img} ink@${R.order.ink}`);
    ok(R.order.rot > 0, "导出 SVG：旋转对象带 rotate(...)", `@${R.order.rot}`);
    ok(R.order.timer > 0, "导出 SVG：计时器被写出（01:05）", `@${R.order.timer}`);
    ok(R.clip.hasInkPath === false && R.clip.hasSegs === false && R.clip.n === 1, "剪贴板克隆剥掉运行时缓存", JSON.stringify(R.clip));
    ok(R.path.subs === 2 && R.path.pts >= 4, "SVG path：Z 之后的 L 不再丢失", `${R.path.subs} 段 / ${R.path.pts} 点`);

    /* ---------- 鼠标部分：单击不压历史 + 文本框手势隔离 ---------- */
    const hb = await win.evaluate(() => {
      const r = document.getElementById("canvas-holder").getBoundingClientRect();
      return { x: r.x, y: r.y };
    });
    await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      S.objs = []; S.sel = []; closePop();
      S.zoom = 1; S.pan = { x: 0, y: 0 }; S.tool = "select";
      const pts = [];
      for (let i = 0; i <= 40; i++) pts.push({ x: 200 + i * 8, y: 200, p: 0.8 });
      const st = { type: "stroke", points: pts, color: "#111", width: 10, opacity: 1, z: 5, pressureMode: true };
      computeStrokeBounds(st); S.objs = [st]; bumpScene(); pushHist(); draw();
      await wait(120);
    });
    const h0 = await win.evaluate(() => S.history.length);
    for (let i = 0; i < 3; i++) {
      await win.mouse.move(hb.x + 300, hb.y + 200);
      await win.mouse.down(); await sleep(40); await win.mouse.up(); await sleep(80);
    }
    const h1 = await win.evaluate(() => ({ n: S.history.length, sel: S.sel.length }));
    ok(h1.sel === 1, "点击确实选中了对象（前提成立）", `sel=${h1.sel}`);
    ok(h1.n === h0, "单击（无位移）不再往历史栈压快照", `${h0} → ${h1.n}`);

    const T = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      S.tool = "text"; setTool("text");
      openTextEdit(680, 300); await wait(150);
      const ta = document.getElementById("text-edit");
      ta.value = "ABC"; ta.focus();
      const r = ta.getBoundingClientRect();
      return { open: !!S.textEdit, x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (T.open) {
      await win.mouse.click(T.x, T.y); await sleep(150);
      const T2 = await win.evaluate(() => ({ open: !!S.textEdit, val: document.getElementById("text-edit").value }));
      ok(T2.open && T2.val.indexOf("ABC") === 0, "点击文本框内部不会把文字定稿/新开空框", `open=${T2.open} val=${JSON.stringify(T2.val)}`);
    } else {
      ok(false, "点击文本框内部不会把文字定稿/新开空框", "文本框没能打开，前提不成立");
    }

    console.log(`\n  合计 ${pass} PASS / ${fail} FAIL\n`);
  } finally {
    try { proc.kill(); } catch (e) { }
  }
  process.exit(fail ? 1 : 0);
})();
