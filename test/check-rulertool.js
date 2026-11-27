/* 标尺工具"不弹面板"回归（1.4.76）
   用户：「现在点标尺会弹出颜色选择等，要求不要弹，和别的笔刷一个逻辑」。
   原来 `setTool("ruler")` 里调了 `openInkPop("ruler")` → `expandInkUI()`，
   后者把 `#pop-ink`（色板 + 粗细）展开 —— 而那个面板里**没有任何标尺专属设置**，
   标尺画出来的线一直用的是当前笔的 `S.color`/`S.width`。所以改成和橡皮/套索一致：
   只切工具 + `closePop()`。

   本套件钉五条：
     ① 点 13 键里的标尺：工具切过去，且 `#pop-ink` 不展开；
     ② 点左栏标尺：同样不展开；
     ③ 对照：点笔（`#tp-black`）也不展开（确认不是"全局禁弹"的退化解）；
     ④ 标尺仍能画：拖一条线 → 落一条 2 点 stroke，颜色 = 当前笔色；
     ⑤ 角度吸附仍生效：偏离水平 ~2° 拖，结果应吸附成水平。

   用法：node verify/check-rulertool.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9670);
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  let pass = 0, fail = 0;
  const ok = (c, m, x) => { if (c) { pass++; console.log("  PASS " + m + (x ? "   [" + x + "]" : "")); } else { fail++; console.log("  FAIL " + m + (x ? "   [" + x + "]" : "")); } };
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1.5",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-ruler-" + process.pid)], { stdio: "ignore", env });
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
      const id = "rul-" + Date.now();
      S.boards.push({ id: id, name: "ruler", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(id); await wait(500); goCanvas(); await wait(200);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 };
      S.color = "#1f1f1f"; S.width = 3; S.tool = "select";
      bumpScene(); _forceFull = true; draw(); await wait(150);
      expandInkUI();      /* 展开 13 键笔面板（标尺按钮在里面） */
      await wait(100);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      return { penStrip: getComputedStyle(document.getElementById("toolbar-pen")).display };
    });
    ok(init.penStrip === "flex", "① 13 键笔面板已展开（标尺按钮可见）", init.penStrip);

    /* ① 13 键里的标尺 */
    const r1 = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      document.getElementById("tp-ruler").click();
      await wait(120);
      return {
        tool: S.tool,
        popShow: document.getElementById("pop-ink").classList.contains("show"),
        anyShow: Array.from(document.querySelectorAll(".pop")).filter(e => e.classList.contains("show")).map(e => e.id),
        strip: getComputedStyle(document.getElementById("toolbar-pen")).display
      };
    });
    ok(r1.tool === "ruler", "① 点标尺切换了工具", "tool=" + r1.tool);
    ok(!r1.popShow && r1.anyShow.length === 0, "① 点标尺【不弹】颜色面板（#pop-ink 不展开）", "show=" + JSON.stringify(r1.anyShow));
    ok(r1.strip === "flex", "① 笔面板保持展开（不会像收起那样把工具栏跳回去）", r1.strip);

    /* ② 左栏标尺 */
    const r2 = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      collapseInkUI(); document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.tool = "select"; await wait(60);
      document.getElementById("t-ruler").click();
      await wait(120);
      return { tool: S.tool, anyShow: Array.from(document.querySelectorAll(".pop")).filter(e => e.classList.contains("show")).map(e => e.id) };
    });
    ok(r2.tool === "ruler" && r2.anyShow.length === 0, "② 左栏标尺同样不弹面板", "tool=" + r2.tool + " show=" + JSON.stringify(r2.anyShow));

    /* ③ 对照：点笔也不弹（确认不是"全局禁弹"） */
    const r3 = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      expandInkUI(); await wait(80);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      document.getElementById("tp-black").click();
      await wait(120);
      return { tool: S.tool, anyShow: Array.from(document.querySelectorAll(".pop")).filter(e => e.classList.contains("show")).map(e => e.id) };
    });
    ok(r3.tool === "pen" && r3.anyShow.length === 0, "③ 对照：点笔同样不弹（笔刷逻辑本来就是选工具不弹面板）", "tool=" + r3.tool + " show=" + JSON.stringify(r3.anyShow));

    /* ④ 标尺能画 + ⑤ 角度吸附 */
    const drawRes = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const host = document.getElementById("canvas-holder");
      const r = host.getBoundingClientRect();
      setTool("ruler");
      S.objs = [];
      const fire = (type, x, y) => host.dispatchEvent(new PointerEvent(type, {
        pointerId: 21, pointerType: "pen", isPrimary: true, buttons: type === "pointerup" ? 0 : 1,
        pressure: type === "pointerup" ? 0 : 0.6, clientX: r.left + x, clientY: r.top + y, bubbles: true
      }));
      /* 水平拖（y 固定），再斜 2° 拖一次 */
      fire("pointerdown", 300, 300);
      for (let i = 1; i <= 8; i++) fire("pointermove", 300 + i * 20, 300);
      fire("pointerup", 460, 300);
      await wait(120);
      const flat = S.objs.filter(o => o.type === "stroke").pop();

      S.objs = [];
      fire("pointerdown", 300, 500);
      for (let i = 1; i <= 8; i++) fire("pointermove", 300 + i * 20, 500 + i * 20 * 0.035);  /* ≈2° */
      fire("pointerup", 300 + 160, 500 + 160 * 0.035);
      await wait(120);
      const slanted = S.objs.filter(o => o.type === "stroke").pop();
      return {
        flat: flat ? { n: flat.points.length, color: flat.color, w: flat.width, x2: flat.points[1].x, y2: flat.points[1].y } : null,
        slanted: slanted ? { n: slanted.points.length, x2: slanted.points[1].x, y2: slanted.points[1].y } : null,
        curColor: S.color
      };
    });
    console.log("  画线：" + JSON.stringify(drawRes));
    ok(!!drawRes.flat && drawRes.flat.n === 2, "④ 标尺拖出一条直线（2 点 stroke）", drawRes.flat ? "点数=" + drawRes.flat.n : "无对象");
    ok(!!drawRes.flat && drawRes.flat.color === drawRes.curColor, "④ 线色 = 当前笔色（不弹面板也能改颜色）",
      (drawRes.flat && drawRes.flat.color) + " vs " + drawRes.curColor);
    ok(!!drawRes.slanted && Math.abs(drawRes.slanted.y2 - 500) < 2.5,
      "⑤ 角度吸附仍生效（偏差 ~2° 被吸成水平）",
      drawRes.slanted ? `端 y=${drawRes.slanted.y2.toFixed(1)}（起点 500）` : "无对象");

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
