/* check-erasersame.js —— 笔上按钮召唤的橡皮 与 工具栏选的橡皮 必须是同一套代码（1.4.24）
   用户原话：「按笔上的按键使用的橡皮，还是需要轻轻按压数位板它才能擦掉字。但是如果我不用
   笔上的按键召唤橡皮，直接在工具栏里选择橡皮，就不需要用劲按数位板才能擦字，我要你把用笔
   召唤出来的橡皮，和工具栏召唤出来的橡皮用同一套代码。」
   断言（只看行为等价 + 都不需要压力门槛）：
     ① 工具栏橡皮：轻触（buttons=1、pressure=0）也能起擦
     ② 笔按钮橡皮：只按侧键（buttons=2、pressure=0、无接触位）移动也能起擦
     ③ 两条路进的都是 dragMode="eraser"，走同一个 eraserPath/applyEraseStep
     ④ 同一条轨迹下，两条路擦掉的内容量一致（几何结果相同）
     ⑤ 纯悬停（buttons=0、pressure=0）两条路都不擦
     ⑥ 擦完一次撤销能回来
   用法：node verify/check-erasersame.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9611;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-erasame-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    await win.evaluate(() => {
      window.__pen = (type, opt) => {
        const holder = document.getElementById("canvas-holder");
        const r = holder.getBoundingClientRect();
        const ev = new PointerEvent(type, Object.assign({
          bubbles: true, cancelable: true, pointerId: 73, pointerType: "pen",
          clientX: r.left + 400, clientY: r.top + 300, pressure: 0.6, isPrimary: true
        }, opt || {}));
        holder.dispatchEvent(ev);
        return ev;
      };
      /* 一条横线（y=300，x 100→640），返回总点数——擦除后点数下降即"擦到东西了" */
      window.__reset = () => {
        if (S.page !== "canvas") goCanvas();
        S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.grid = "none"; S.bg = "#fff";
        const pts = [];
        for (let k = 0; k < 90; k++) pts.push({ x: 100 + k * 6, y: 300, p: 0.7 });
        S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 6, opacity: 1, pressureMode: false, z: 1 });
        S.eraserR = 9; S.eraserSp = null; S.eraserWidth = null; S.eraserSpWin = null;
        bumpScene(); drawNow();
        return __ink();
      };
      window.__ink = () => (S.objs || []).reduce((n, o) => n + (o.points ? o.points.length : 0), 0);
      /* 擦出来的缺口：直接沿 y=300 读像素，找最长的"无墨区间"（世界坐标）。
         比点数/包围盒都稳 —— 这就是用户眼睛看到的那段空白。 */
      window.__gap = () => {
        drawNow();
        const dpr = window.devicePixelRatio || 1;
        const x0 = 90, x1 = 660, Y = Math.round(300 * dpr);
        const img = ctx.getImageData(Math.round(x0 * dpr), Y, Math.round((x1 - x0) * dpr), 1).data;
        let best = 0, bs = 0, be = 0, run = 0, rs = 0;
        for (let i = 0; i < img.length / 4; i++) {
          const light = img[i * 4] > 200 && img[i * 4 + 1] > 200 && img[i * 4 + 2] > 200;
          const x = x0 + i / dpr;
          if (light) { if (!run) rs = x; run++; if (run > best) { best = run; bs = rs; be = x; } }
          else run = 0;
        }
        return { start: Math.round(bs), end: Math.round(be), len: Math.round(best / dpr), mid: Math.round((bs + be) / 2) };
      };
      /* 统一的"擦一条弧线"：起点 (360,300) → 沿 x 走 220px */
      window.__sweep = async (mode) => {
        const r = document.getElementById("canvas-holder").getBoundingClientRect();
        const X0 = r.left + 360, Y = r.top + 300;
        const steps = 12;
        if (mode === "toolbar") {
          __pen("pointerdown", { button: 0, buttons: 1, pressure: 0, clientX: X0, clientY: Y });
        } else if (mode === "pendrop") {
          /* 1.4.25 真实驱动序列：空中按侧键 → 工具变橡皮；笔尖落下时驱动【丢了侧键位】
             （buttons 只剩 bit0）→ 旧实现立刻还原成笔，这一笔就变成画线。 */
          __pen("pointerdown", { button: 2, buttons: 2, pressure: 0, clientX: X0, clientY: Y });
          __pen("pointerdown", { button: 0, buttons: 1, pressure: 0.35, clientX: X0, clientY: Y });
        } else {
          __pen("pointerdown", { button: 2, buttons: 2, pressure: 0, clientX: X0 - 60, clientY: Y });
          __pen("pointermove", { button: -1, buttons: 2, pressure: 0, clientX: X0, clientY: Y });
        }
        const started = { drag: dragMode, path: !!eraserPath, tool: S.tool };
        for (let i = 1; i <= steps; i++) {
          const bt = mode === "toolbar" ? 1 : (mode === "pendrop" ? 1 : 2);
          __pen("pointermove", { button: -1, buttons: bt, pressure: mode === "pendrop" ? 0.35 : 0, clientX: X0 + i * 18, clientY: Y });
          await new Promise(r2 => setTimeout(r2, 12));
        }
        const mid = { tool: S.tool, src: S._tempSrc, drag: dragMode };
        __pen("pointerup", { button: mode === "toolbar" ? 0 : 2, buttons: 0, pressure: 0, clientX: X0 + steps * 18, clientY: Y });
        await new Promise(r2 => setTimeout(r2, 140));
        return { started, mid, ink: __ink(), objs: S.objs.length, gap: __gap() };
      };
      /* 纯悬停：不带任何按钮位、压力 0 */
      window.__hover = async () => {
        const r = document.getElementById("canvas-holder").getBoundingClientRect();
        const X0 = r.left + 360, Y = r.top + 300;
        for (let i = 1; i <= 8; i++) __pen("pointermove", { button: -1, buttons: 0, pressure: 0, clientX: X0 + i * 18, clientY: Y });
        await new Promise(r2 => setTimeout(r2, 80));
        return { drag: dragMode, ink: __ink(), tool: S.tool };
      };
    });

    console.log("① 工具栏橡皮：轻触（无压力）就擦");
    const A = await win.evaluate(async () => {
      const n0 = __reset(); setTool("eraser", true);
      const r = await __sweep("toolbar");
      return { n0, ...r };
    });
    ok(A.started.drag === "eraser" && A.started.path, "工具栏橡皮：pointerdown 即进入 dragMode=eraser", `${A.started.drag}/${A.started.path}`);
    ok(A.ink < A.n0, "工具栏橡皮：pressure=0 的轻触也擦掉了墨迹", `${A.n0} → ${A.ink} 点`);

    console.log("② 笔按钮橡皮：只按侧键（无接触位、无压力）也擦");
    const B = await win.evaluate(async () => {
      const n0 = __reset(); setTool("pen", true);
      const r = await __sweep("penbtn");
      return { n0, ...r };
    });
    ok(B.started.tool === "eraser", "笔按钮路径的工具确实被切成橡皮", B.started.tool);
    ok(B.started.drag === "eraser" && B.started.path, "笔按钮橡皮：移动即进入 dragMode=eraser（与工具栏同一分支）", `${B.started.drag}/${B.started.path}`);
    ok(B.ink < B.n0, "笔按钮橡皮：pressure=0 也擦掉了墨迹（不需要用力按板子）", `${B.n0} → ${B.ink} 点`);

    console.log("②b 笔尖落下时驱动丢了侧键位（真实驱动行为）→ 工具不许跳回笔、仍然擦");
    const B2 = await win.evaluate(async () => {
      const n0 = __reset(); setTool("pen", true);
      const r = await __sweep("pendrop");
      /* 擦断会把一条笔画切成两段（对象数 +1 是正常的切分结果）。
         真正要防的是"工具被弹回笔、又画了一条" —— 那会多出一个
         颜色/线宽与题干完全不同的对象，这里把它们收集起来对比。 */
      const styles = [...new Set((S.objs || []).map(o => o.color + "/" + o.width))];
      return { n0, ...r, styles };
    });
    ok(B2.started.tool === "eraser", "笔尖落下这一下工具仍然是橡皮（没有被兜底复位打回笔）", B2.started.tool);
    ok(B2.started.drag === "eraser", "落笔即进入 dragMode=eraser（不用等用力压）", B2.started.drag);
    ok(B2.mid.tool === "eraser", "拖动过程中工具一直保持橡皮（侧键位丢失不弹回）", `${B2.mid.tool}/${B2.mid.src}`);
    ok(B2.ink < B2.n0, "墨迹被擦掉了", `${B2.n0} → ${B2.ink} 点`);
    ok(B2.styles.length === 1, "没有多画出一条新笔迹（对象只有原笔画/它的切分碎片）", B2.styles.join(" | "));


    console.log("③ 两条路擦出的缺口一致（同一套擦除实现）");    const dA = A.n0 - A.ink, dB = B.n0 - B.ink;
    ok(dA > 0 && dB > 0 && Math.abs(A.gap.len - B.gap.len) <= Math.max(10, A.gap.len * 0.25),
      "缺口长度一致", `工具栏 ${A.gap.len}px / 笔按钮 ${B.gap.len}px`);
    ok(Math.abs(A.gap.mid - B.gap.mid) <= 30,
      "缺口中心位置一致（擦的是同一段墨迹）", `工具栏 x≈${A.gap.mid} / 笔按钮 x≈${B.gap.mid}`);

    console.log("④ 悬停不擦");
    const H = await win.evaluate(async () => {
      const n0 = __reset(); setTool("eraser", true);
      const h1 = await __hover();
      const n1 = __ink();
      setTool("pen", true);
      const h2 = await __hover();
      return { n0, h1, n1, h2, n2: __ink() };
    });
    ok(H.h1.drag !== "eraser" && H.n1 === H.n0, "工具栏橡皮：纯悬停不动手", `${H.h1.drag}/${H.n0}→${H.n1}`);
    ok(H.h2.drag !== "eraser" && H.n2 === H.n0, "笔按钮未按下时纯悬停也不擦", `${H.h2.drag}/${H.n0}→${H.n2}`);

    console.log("⑤ 擦完可撤销");
    const U = await win.evaluate(async () => {
      __reset(); setTool("eraser", true);
      /* 基准快照：真实使用里"写完这一笔"就是一次 commit，history[histIdx] === 当前状态。
         1.4.56 起橡皮松手压的是【擦后】快照（否则 redo 丢擦除），所以这里必须先有基准，
         否则撤销会落到上一段测试残留的陈旧条目上 —— 那是测试构造缺陷，不是产品行为。 */
      S.history = []; S.histIdx = -1; pushHist();
      const before = __ink();
      await __sweep("toolbar");
      const after = __ink();
      undo(); drawNow();
      return { before, after, undo: __ink() };
    });
    ok(U.after < U.before && U.undo === U.before, "一次撤销回到擦前状态", `${U.before}→${U.after}→${U.undo}`);

    await browser.close();
  } catch (e) {
    console.log("ERR", e && e.stack || e);
    fail++;
  } finally { try { proc.kill(); } catch (e) { } }
  console.log(`\n合计 ${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
