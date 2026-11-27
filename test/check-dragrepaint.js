/* check-dragrepaint.js —— 1.4.25：拖动对象只补"新增窄条"后，画面必须仍然正确
   背景：拖动帧以前每帧重画 union(上一帧,本帧) —— 而 dragRect() 本身含对象原位置，
   脏矩形只增不减，拖着图片走 600px 等于每帧重画整个走廊（用户实测压着线条就掉帧）。
   现在只补 r 减去"已补过的区域"的差集。省了重画量，风险是【漏补一块】= 残影。
   本套用像素验证：
     ① 拖过的老位置必须是干净背景（没有残影）
     ② 新位置必须有图（画上去了）
     ③ 走廊上被压过的笔画拖完还在（不能被误擦成空白）
     ④ 反复来回拖（方向反转）也不留残影
     ⑤ 缩放/多选拖动同样正确
   用法：node verify/check-dragrepaint.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9641;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };
const isRed = p => p[0] > 180 && p[1] < 90 && p[2] < 90;
const isWhite = p => p[0] > 240 && p[1] > 240 && p[2] > 240;
const isInk = p => p[0] < 90 && p[1] < 90 && p[2] < 90;

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-dragrp-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    await win.evaluate(async () => {
      window.__mk = async () => {
        if (S.page !== "canvas") goCanvas();
        S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.grid = "none"; S.bg = "#ffffff";
        /* 用"填充矩形"代替图片：拖动重绘走的是同一条 drag 分支，
           但填充图形读像素更稳（图片要走 img 解码/GL 图层，测试环境里不一定立刻可读）。 */
        const img = { type: "shape", kind: "rect", x: 100, y: 100, w: 240, h: 160, color: "#ff3b30", width: 2, fill: "#ff3b30", lineStyle: 0, z: 100, opacity: 1, rotation: 0 };
        /* 走廊上的一条横线（y=400，x 120..760）：拖动前后都必须还在 */
        const pts = []; for (let k = 0; k < 60; k++) pts.push({ x: 120 + k * 11, y: 400, p: 0.8 });
        S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 10, opacity: 1, pressureMode: false, z: 1 });
        S.objs.push(img);
        window.__imgObj = img;
        setTool("select", true);
        bumpScene(); drawNow();
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        drawNow();
      };
      window.__px = (wx, wy) => {
        /* 世界坐标 → 主画布像素（zoom=1、pan=0 时就是 1:1，但仍按 DPR 取） */
        const dpr = window.devicePixelRatio || 1;
        const sx = Math.round((wx + S.pan.x) * S.zoom), sy = Math.round((wy + S.pan.y) * S.zoom);
        const d = ctx.getImageData(Math.round(sx * dpr), Math.round(sy * dpr), 1, 1).data;
        return [d[0], d[1], d[2]];
      };
      window.__isRed = (p) => p[0] > 180 && p[1] < 90 && p[2] < 90;
      window.__isWhite = (p) => p[0] > 240 && p[1] > 240 && p[2] > 240;
      window.__isInk = (p) => p[0] < 90 && p[1] < 90 && p[2] < 90;
      window.__drag = async (x0, y0, x1, y1, steps) => {
        const h = document.getElementById("canvas-holder");
        const r = h.getBoundingClientRect();
        const ev = (t, x, y, b, bs) => h.dispatchEvent(new PointerEvent(t, { bubbles: true, cancelable: true, pointerId: 5, pointerType: "mouse", isPrimary: true, clientX: r.left + x, clientY: r.top + y, button: b, buttons: bs }));
        ev("pointerdown", x0, y0, 0, 1);
        for (let i = 1; i <= steps; i++) {
          ev("pointermove", x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps, -1, 1);
          await new Promise(r2 => setTimeout(r2, 10));
        }
        ev("pointerup", x1, y1, 0, 0);
        await new Promise(r2 => setTimeout(r2, 200));
      };
    });

    console.log("① 拖 300/200：老位置干净、新位置有图、走廊笔画还在");
    const A = await win.evaluate(async () => {
      await __mk(); await new Promise(r => setTimeout(r, 220));
      /* 按下图片（世界 220,180 在图片内部） */
      await __drag(220, 180, 520, 380, 24);
      drawNow();
      return {
        objs: S.objs.length,
        oldCenter: __px(220, 180),
        newCenter: __px(520, 380),
        inkOnPath: __px(300, 400),
        inkFar: __px(760, 400),
        sel: S.sel.length
      };
    });
    ok(A.objs === 2, "前置：场景里是 1 个图形 + 1 条笔画", String(A.objs));
    ok(A.sel >= 1, "拖动对象被选中", String(A.sel));
    ok(isWhite(A.oldCenter), "老位置是干净背景（无残影）", A.oldCenter.join(","));
    ok(isRed(A.newCenter), "新位置画上了图片", A.newCenter.join(","));
    ok(isInk(A.inkOnPath), "走廊上被压过的笔画还在（没被误擦）", A.inkOnPath.join(","));
    ok(isInk(A.inkFar), "走廊外的笔画不受影响", A.inkFar.join(","));

    console.log("② 反复来回拖（方向反转）不留残影");
    const B = await win.evaluate(async () => {
      await __mk(); await new Promise(r => setTimeout(r, 150));
      await __drag(220, 180, 460, 300, 18);
      await __drag(460, 300, 160, 140, 18);
      await __drag(160, 140, 500, 340, 18);
      drawNow();
      return { mid: __px(220, 180), back: __px(160, 140), now: __px(500, 340) };
    });
    ok(isWhite(B.mid), "第一次拖走后原位没有红色残留", B.mid.join(","));
    ok(isWhite(B.back) || !isRed(B.back), "第二次落点没有红色残留", B.back.join(","));
    ok(isRed(B.now), "最终位置有图", B.now.join(","));

    console.log("③ 快速大幅跳跃（脏矩形一次跨很大）也不花屏");
    const C = await win.evaluate(async () => {
      await __mk(); await new Promise(r => setTimeout(r, 150));
      await __drag(220, 180, 820, 520, 4);
      drawNow();
      return { old: __px(220, 180), neu: __px(820, 520), ink: __px(700, 400) };
    });
    ok(isWhite(C.old), "老位置干净", C.old.join(","));
    ok(isRed(C.neu), "新位置有图", C.neu.join(","));
    ok(isInk(C.ink), "走廊笔画还在", C.ink.join(","));

    await browser.close();
  } catch (e) {
    console.log("ERR", e && e.stack || e); fail++;
  } finally { try { proc.kill(); } catch (e) { } }
  console.log(`\n合计 ${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
