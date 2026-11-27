/* check-erasercursor.js —— 1.4.28：橡皮光标圈"消失"的回归
   用户原话：「出现了一个新 bug，橡皮图标被隐藏了，导致我都不知道橡皮在哪。」
   根因：updateEraserCursor 用 el._eOn 做"只在状态变化时写 display"的缓存，
   而 setTool 切走时直接 el.style.display="none" 却没同步 _eOn → 缓存一直以为"已显示"，
   再切回橡皮时判定"没变化"，跳过写 display，圈永远不出现（第二次进橡皮必现）。
   本套验证：
     ① 初始是笔时圈隐藏
     ② 切到橡皮 → 圈出现（这是以前第一次能正常显示的那次）
     ③ 切回笔 → 隐藏
     ④ 再切回橡皮 → 仍然出现（核心回归：以前这里就没了）
     ⑤ 来回切 5 次都正常（缓存彻底不再漂移）
     ⑥ 圈跟随真实鼠标位置（transform 里的 clientX/Y 对得上）
     ⑦ 圈挂在 body 下（不再被 #page-canvas 的 animation 变成 containing block）
     ⑧ setEraserSize 改半径时宽高同步，且位置不丢
     ⑨ 非法坐标不写非法 transform（不会掉回 left:0;top:0）
   用法：node verify/check-erasercursor.js */
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9678;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

const PROBE = `(() => {
  const el = document.getElementById("eraser-cursor");
  if (!el) return { missing: true };
  const cs = getComputedStyle(el), r = el.getBoundingClientRect();
  return { display: cs.display, w: Math.round(r.width), h: Math.round(r.height),
    x: Math.round(r.x), y: Math.round(r.y), tr: el.style.transform || "",
    sw: el.style.width, _eOn: el._eOn, parent: el.parentNode && el.parentNode.id || el.parentNode && el.parentNode.tagName };
})()`;

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-ercur-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);
    await win.evaluate(`goCanvas(); new Promise(r=>setTimeout(r,700));`);

    /* ---------- ① 初始（笔）---------- */
    await win.evaluate(`setTool("pen"); 0`);
    await sleep(200);
    const p1 = await win.evaluate(PROBE);
    ok(!p1.missing && p1.display === "none", "① 笔工具下橡皮圈隐藏", p1.display);

    /* ---------- ② 切到橡皮 ---------- */
    await win.mouse.move(620, 420);
    await sleep(120);
    await win.evaluate(`setTool("eraser"); 0`);
    await sleep(220);
    const p2 = await win.evaluate(PROBE);
    ok(p2.display === "block", "② 切到橡皮，圈出现", p2.display);

    /* ---------- ③ 切回笔 ---------- */
    await win.evaluate(`setTool("pen"); 0`);
    await sleep(160);
    const p3 = await win.evaluate(PROBE);
    ok(p3.display === "none", "③ 切回笔，圈隐藏", p3.display);

    /* ---------- ④ 再切回橡皮（核心回归）---------- */
    await win.evaluate(`setTool("eraser"); 0`);
    await sleep(220);
    const p4 = await win.evaluate(PROBE);
    ok(p4.display === "block", "④ 再次切回橡皮，圈仍然出现（旧版这里就没了）", p4.display + " _eOn=" + p4._eOn);

    /* ---------- ⑤ 来回切 5 次 ---------- */
    const cyc = await win.evaluate(async () => {
      const out = [];
      for (let i = 0; i < 5; i++) {
        setTool("pen"); await new Promise(r => setTimeout(r, 60));
        setTool("eraser"); await new Promise(r => setTimeout(r, 90));
        out.push(getComputedStyle(document.getElementById("eraser-cursor")).display);
      }
      return out;
    });
    ok(cyc.every(d => d === "block"), "⑤ 笔↔橡皮来回切 5 次，圈每次都出现", cyc.join(","));

    /* ---------- ⑥ 跟随真实鼠标 ---------- */
    await win.mouse.move(700, 500);
    await sleep(160);
    const p6 = await win.evaluate(PROBE);
    ok(/translate\(700px,\s*500px\)/.test(p6.tr) || (Math.abs(p6.x - 700) <= 2 && Math.abs(p6.y - 500) <= 2),
      "⑥ 圈跟随真实鼠标（transform 与屏幕位置一致）", p6.tr + " 中心≈" + p6.x + "," + p6.y);

    /* ---------- ⑦ 挂在 body ---------- */
    ok(p6.parent === "BODY", "⑦ 橡皮圈挂在 body 下（不受 #page-canvas 的 transform 影响）",
      "parent=" + p6.parent);

    /* ---------- ⑧ 改半径 ---------- */
    const p8 = await win.evaluate(() => {
      setEraserSize(20);
      const el = document.getElementById("eraser-cursor");
      const r = el.getBoundingClientRect();
      return { sw: parseFloat(el.style.width), w: Math.round(r.width), tr: el.style.transform, disp: getComputedStyle(el).display };
    });
    ok(p8.sw === 40 && p8.w >= 40 && p8.disp === "block", "⑧ setEraserSize(20) 后直径 40px 且仍显示",
      "style.width=" + p8.sw + " 实测=" + p8.w);
    ok(/translate\(700px,\s*500px\)/.test(p8.tr), "⑧ 改半径不丢位置", p8.tr);

    /* ---------- ⑨ 非法坐标 ---------- */
    const p9 = await win.evaluate(() => {
      const el = document.getElementById("eraser-cursor");
      const before = el.style.transform;
      updateEraserCursor({ clientX: undefined, clientY: undefined });
      updateEraserCursor({ clientX: NaN, clientY: 100 });
      const after = el.style.transform;
      return { before, after, bad: /undefined|NaN/.test(after) };
    });
    ok(!p9.bad && p9.after === p9.before, "⑨ 非法坐标不写非法 transform（不会掉回左上角）",
      "bad=" + p9.bad);

    console.log(`\n${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})();
