/* 橡皮「拖动中只挖洞、松手再矢量切分」回归（1.4.14）
   用户 2026-11-02 报：细橡皮擦除时有时候严重掉帧/卡顿。
   根因（实测）：密集手写板上，一次快速细擦【每帧】都切断十几条笔画 ——
     · 对象数爆炸（2000 → 3551），之后每帧都要遍历/排序更多对象；
     · 每条碎片都复制父对象累积的遮罩 → 遮罩条目膨胀；
     · 标脏整条笔画 → 脏区涨到 90×1000，单帧 draw 90ms。
   现在改成：拖动中只挖洞（遮罩，视觉完全一致），松手时用整段轨迹一次性切分。
   本脚本用【真实鼠标】验证两组几何：
   A. 细橡皮（r≈6）划【细笔迹】（宽 3）—— 正常手写场景，松手必须切分成多条；
     ① 拖动中对象数不增长（没有边拖边切）；
     ② 拖动中确实已经挖出缺口（像素上墨迹消失）；
     ③ 松手后笔画真的被切成多条（可分别编辑）；
     ④ 松手切分耗时可控（<800ms）；⑤ 没擦到的地方墨迹仍在。
   B. 极小橡皮（r=3）划【粗笔迹】（宽 20，半宽 10）—— 橡皮够不到墨迹带边缘。
     这时 Lc-L2 ≈ 4.9 > 1.5，按 1.4.13 判据【不许切分】（切了会在没擦的两侧
     凭空削掉一块 = 用户报过的"右边没擦也出现凹槽"），只能挖一个洞。
     ⑥ 对象数不变（没切）⑦ 墨迹带上下边缘完好（无凭空凹槽）⑧ 中间确实挖出洞。
   用法：node verify/check-erasecut.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9489;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-erasecut-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx0 = browser.contexts()[0];
    const win = ctx0.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx0.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3500);

    const prep = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const bid = "ec-" + Date.now();
      S.boards.push({ id: bid, name: "收尾切分", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(bid); await wait(400); goCanvas(); await wait(400);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      document.querySelectorAll(".pop-near").forEach(e => e.classList.remove("show"));
      S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.bg = "#ffffff"; S.grid = "none";
      S.protectImported = true; S.eraserMode = "stroke";
      /* A 组：6 条细笔横线：y = 160,220,280,340,400,460，x 从 320 到 860，宽 3
         （宽 4 的笔画半宽 3.8，配 r≈5.7 的橡皮刚好越过 Lc-L2>1.5 的判据 → 本来就该只挖洞，
          见 B 组。正常手写是 2~3px 的细笔，这里取 3。） */
      const ys = [160, 220, 280, 340, 400, 460];
      const objs = ys.map((y, i) => {
        const pts = [];
        for (let k = 0; k < 120; k++) pts.push({ x: 320 + k * 4.5, y: y + Math.sin(k / 9) * 2.0, p: 0.55 });
        return { type: "stroke", points: pts, color: "#1f1f1f", width: 3, opacity: 1, pressureMode: true, z: 2 + i * 1e-3 };
      });
      S.objs = objs; S.sel = []; setTool("eraser"); S.eraserR = 6; S.eraserWidth = 6;
      bumpScene(); draw(); await wait(350);
      const r = document.getElementById("wb-canvas").getBoundingClientRect();
      return { n: S.objs.length, cx: r.left, cy: r.top, dpr: window.devicePixelRatio || 1 };
    });

    /* 真实鼠标：从 (600,120) 竖着划到 (600,500)，细橡皮 r=6 屏幕像素 */
    await win.mouse.move(prep.cx + 600, prep.cy + 120);
    await win.mouse.down();
    const mids = [];
    for (let y = 130; y <= 490; y += 30) {
      await win.mouse.move(prep.cx + 600, prep.cy + y);
      await sleep(22);
      mids.push(await win.evaluate(() => ({ n: S.objs.length, touched: _eraseTouched ? _eraseTouched.size : 0, acc: _eraseAcc ? _eraseAcc.length : 0 })));
    }
    /* 松手前：对象数应保持 6（没有边拖边切），但已经挖出缺口 */
    const beforeUp = await win.evaluate(() => ({ n: S.objs.length, changed: S.eraserChanged, touched: _eraseTouched ? _eraseTouched.size : 0 }));

    const tUp0 = Date.now();
    await win.mouse.up();
    await sleep(400);
    const tUp = Date.now() - tUp0;

    const after = await win.evaluate((dpr) => {
      const cvEl = document.getElementById("wb-canvas");
      const c2 = cvEl.getContext("2d");
      const D = dpr;
      const data = c2.getImageData(0, 0, cvEl.width, cvEl.height).data;
      const W = cvEl.width;
      /* 世界 (x,y) 处是否有墨（深色像素） */
      const ink = (wx, wy) => {
        const px = Math.round(wx * D), py = Math.round(wy * D);
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
          const i = ((py + dy) * W + (px + dx)) * 4;
          if (data[i] < 140 && data[i + 1] < 140 && data[i + 2] < 140) return true;
        }
        return false;
      };
      const ys = [160, 220, 280, 340, 400, 460];
      const at = ys.map(y => ink(600, y));            /* 擦过的地方 */
      const left = ys.map(y => ink(360, y));          /* 左侧没擦 */
      const right = ys.map(y => ink(820, y));         /* 右侧没擦 */
      return {
        objs: S.objs.length,
        strokes: S.objs.filter(o => o.type === "stroke").length,
        withMask: S.objs.filter(o => o.eraseMask && o.eraseMask.length).length,
        at, left, right,
        touched: _eraseTouched ? _eraseTouched.size : -1,
      };
    }, prep.dpr);

    console.log(`  拖动中（最后一步）对象数 ${mids[mids.length - 1].n}，被碰笔画 ${mids[mids.length - 1].touched}，轨迹点 ${mids[mids.length - 1].acc}`);
    const grown = mids.some(m => m.n !== prep.n);

    ok(!grown, "拖动中对象数不增长（没有边拖边切分）", `${prep.n} → ${mids.map(m => m.n).join(",")}`);
    ok(mids[mids.length - 1].touched > 0, "拖动中被碰到的笔画已记入待切分集合", mids[mids.length - 1].touched + " 笔");
    ok(mids[mids.length - 1].acc >= 5, "橡皮轨迹已累积（松手切分用）", mids[mids.length - 1].acc + " 点");
    ok(beforeUp.changed === true, "拖动中已经产生擦除（遮罩挖洞，视觉即时）");
    ok(after.at.every(v => v === false), "擦过的地方墨迹确实消失了", JSON.stringify(after.at));
    ok(after.left.every(v => v === true), "左侧没擦的地方墨迹仍在", JSON.stringify(after.left));
    ok(after.right.every(v => v === true), "右侧没擦的地方墨迹仍在", JSON.stringify(after.right));
    ok(after.objs > prep.n, "松手后笔画被真正切成多条（可分别编辑）", `${prep.n} → ${after.objs}（墨迹对象 ${after.strokes}）`);
    ok(after.touched === -1, "松手后待切分集合已清空（不会漏到下一次）");
    ok(tUp < 800, "松手切分 + 收尾重绘总耗时 <800ms", tUp + "ms");

    /* ================= B 组：粗笔 + 极小橡皮 → 只许挖洞，不许切 ================= */
    const prep2 = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const bid = "ec2-" + Date.now();
      S.boards.push({ id: bid, name: "粗笔小橡皮", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(bid); await wait(500); goCanvas(); await wait(400);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      document.querySelectorAll(".pop-near").forEach(e => e.classList.remove("show"));
      S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.bg = "#ffffff"; S.grid = "none";
      S.protectImported = true; S.eraserMode = "stroke"; S.eraserSp = null;
      /* 一条宽 20 的粗横线（无压感 → 半宽 = 10），中心线 y=300，墨迹带 y∈[290,310]。
         橡皮 r=3（速度感应后实测 4~5），远小于半宽 10 → 够不到带边缘。 */
      const pts = [];
      for (let k = 0; k < 120; k++) pts.push({ x: 320 + k * 4.5, y: 300, p: 0.5 });
      S.objs = [{ type: "stroke", points: pts, color: "#1f1f1f", width: 20, opacity: 1, pressureMode: false, z: 2 }];
      S.sel = []; setTool("eraser"); S.eraserR = 3; S.eraserWidth = 3; S.eraserSp = null;
      bumpScene(); draw(); await wait(350);
      const r = document.getElementById("wb-canvas").getBoundingClientRect();
      return { n: S.objs.length, cx: r.left, cy: r.top };
    });
    await win.mouse.move(prep2.cx + 600, prep2.cy + 240);
    await win.mouse.down();
    for (let y = 250; y <= 360; y += 15) { await win.mouse.move(prep2.cx + 600, prep2.cy + y); await sleep(22); }
    await win.mouse.up();
    await sleep(350);
      const b2 = await win.evaluate((dpr) => {
      const cvEl = document.getElementById("wb-canvas");
      const c2 = cvEl.getContext("2d");
      const D = dpr;
      const data = c2.getImageData(0, 0, cvEl.width, cvEl.height).data;
      const W = cvEl.width;
      const dark = (px, py) => {
        const i = ((py) * W + (px)) * 4;
        return data[i] < 150 && data[i + 1] < 150 && data[i + 2] < 150;
      };
      const ink = (wx, wy) => {
        const px = Math.round(wx * D), py = Math.round(wy * D);
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (dark(px + dx, py + dy)) return true;
        return false;
      };
      /* 沿一条直线扫 x∈[x0,x1]，返回最长的"没墨"连续段宽度（世界 px） */
      const notch = (wy, x0, x1) => {
        const py = Math.round(wy * D);
        let run = 0, best = 0;
        for (let wx = x0; wx <= x1; wx++) {
          if (!dark(Math.round(wx * D), py)) { run++; if (run > best) best = run; }
          else run = 0;
        }
        return Math.round(best / D);
      };
      return {
        objs: S.objs.length,
        center: ink(600, 300),          /* 橡皮正中 → 必须挖掉 */
        leftFar: ink(570, 300),         /* 洞两侧沿笔画方向必须完好（没被切断） */
        rightFar: ink(630, 300),
        notchMid: notch(300, 540, 660),   /* 中心线上的缺口宽度 */
        notchTop: notch(292, 540, 660),   /* 墨迹带上边缘的缺口宽度 */
        notchBot: notch(308, 540, 660),
        inkFar: ink(700, 292) && ink(700, 308),
      };
    }, prep.dpr);
    ok(b2.objs === prep2.n, "粗笔 + 极小橡皮：不切分（仍是 1 条，只挖洞）", `${prep2.n} → ${b2.objs}`);
    ok(b2.center === false, "中间确实挖出了洞", String(b2.center));
    ok(b2.leftFar && b2.rightFar, "洞两侧沿笔画方向墨迹完好（笔画没被切断）", `${b2.leftFar}/${b2.rightFar}`);
    /* 关键：缺口宽度只能 ≈ 橡皮直径（2×r≈10），绝不能把整条边缘削掉。
       若被误判成"可切分"，切点会把碎片端点推到橡皮中心，边缘缺口会拉到几十像素。 */
    ok(b2.notchMid <= 16 && b2.notchTop <= 16 && b2.notchBot <= 16,
      "缺口宽度 ≈ 橡皮直径，边缘没有被整段削掉（无凭空凹槽）", `中心 ${b2.notchMid} / 上缘 ${b2.notchTop} / 下缘 ${b2.notchBot} 世界px`);
    ok(b2.inkFar, "远离橡皮的边缘墨迹仍在");

    console.log(`\n  合计 ${pass} PASS / ${fail} FAIL`);
    if (fail) process.exitCode = 1;
  } finally { try { proc.kill(); } catch (e) { } }
})();
