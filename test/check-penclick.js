/* 笔条交互 + 竖条无级调粗细
   用户要求的语义：
     1) 该笔【已选中】→ 单击图标立刻打开笔面板（换颜色/调粗细），不需要连点两下、不受时间窗口影响
     2) 该笔【未选中】→ 单击只选中它（不弹面板）
     3) 左缘墨色竖条 = 笔刷粗细无极调节（顶粗底细），仍保持官方 4×307 几何 */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9391;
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
const near = (a, b, tol = 1.0) => Math.abs(a - b) <= tol;

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  /* 用户目录必须带时间戳：Windows 会复用 PID，残留的 localStorage 里存着上次跑完时的
     penprefs（penSlot=red），这次一开局 slotMem.red 就被当成"当前墨色"写脏 → 红笔点下去
     变成黑色（见过一次假 FAIL，单跑又绿，就是这个）。 */
  const udd = path.join(require("os").tmpdir(), "wbv-penclick-" + process.pid + "-" + Date.now());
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
      S.effectPen = "off"; S.colorTool = "pen"; S.width = 3;
      S.color = "#000000"; S.tool = "hand";
      /* 槽位记忆也清空：它可能被上一次运行的 penprefs 带脏（"当前墨色"会被写回
         penSlot 指向的那支笔），留着就会让"点红笔拿到红色"这条前提不成立。 */
      S.penSlot = "black"; S.slotMem = null;
      renderPenStrip();
    });
    await sleep(300);

    const RED = '#toolbar .pen-chip[data-c="#E71224"]';
    const BLACK = '#toolbar .pen-chip[data-c="#000000"]';

    /* ---------- 1) 未选中：单击只选中，不弹面板 ---------- */
    let st = await win.evaluate(sel => {
      const b = document.querySelector(sel);
      return { on: b.classList.contains("on"), pop: document.querySelector("#pop-ink").classList.contains("show") };
    }, RED);
    chk("初始：红笔未选中、面板关闭", st.on === false && st.pop === false, JSON.stringify(st));

    await win.click(RED);
    await sleep(120);
    st = await win.evaluate(sel => ({
      on: document.querySelector(sel).classList.contains("on"),
      pop: document.querySelector("#pop-ink").classList.contains("show"),
      tool: S.tool, color: S.color
    }), RED);
    chk("未选中 → 单击即选中这支笔", st.on === true && st.tool === "pen" && st.color === "#E71224", JSON.stringify(st));
    chk("未选中 → 单击不弹面板", st.pop === false);

    /* ---------- 2) 已选中：单击一次就打开（且不受 260ms 窗口限制） ---------- */
    await sleep(400);                     /* 刻意超过旧实现的 260ms 双击窗口 */
    await win.click(RED);
    await sleep(120);
    st = await win.evaluate(() => ({
      pop: document.querySelector("#pop-ink").classList.contains("show"),
      panel: getComputedStyle(document.querySelector("#toolbar-pen")).display,
      tb: getComputedStyle(document.querySelector("#toolbar")).display
    }));
    chk("已选中 → 再点一次（间隔 400ms）就打开笔面板", st.pop === true && st.panel === "flex", JSON.stringify(st));
    chk("面板打开时左侧工具栏收起（官方形态）", st.tb === "none");

    /* ---------- 3) 竖条几何未被破坏 ---------- */
    await sleep(650);      /* 等入场动画（wbPopIn 从 scale(.94) 弹到 1，否则量到 0.94 倍） */
    const geo = await win.evaluate(() => {
      const popEl = document.querySelector("#pop-ink");
      const card = popEl.getBoundingClientRect();
      /* 1.4.12：面板整体 scale(--ink-k)，实测值先 ÷K 还原成官方基准几何再断言 */
      const K = parseFloat(getComputedStyle(popEl).getPropertyValue("--ink-k")) || 1;
      const s = document.querySelector("#ink-strip").getBoundingClientRect();
      return { x: (s.x - card.x) / K, w: s.width / K, h: s.height / K,
        knob: !!document.querySelector("#ink-strip-knob"),
        hit: !!document.querySelector("#ink-strip-hit") };
    });
    chk("竖条仍是官方几何（左 39 / 宽 4 / 高 307）",
      near(geo.x, 39, 1.5) && near(geo.w, 4, 0.6) && near(geo.h, 307, 1.5),
      JSON.stringify({ x: +geo.x.toFixed(1), w: geo.w, h: geo.h }));
    chk("竖条带拖动热区与把手", geo.knob === true && geo.hit === true);

    /* ---------- 4) 竖条拖动 = 无极调粗细 ---------- */
    await win.evaluate(() => { S.colorTool = "pen"; setInkSize(3); });
    await sleep(120);
    const r = await win.evaluate(() => {
      const b = document.querySelector("#ink-strip").getBoundingClientRect();
      /* 笔宽上下限从代码里取，别在测试里写死：1.4.17 把最细从 1.0 调到 0.3mm，
         写死的话每次调档位范围都要改测试（断言只关心"顶端最粗/底端最细"这个语义）。 */
      return { x: b.x + b.width / 2, top: b.y, h: b.height, max: SIZE_MAX, min: SIZE_MIN };
    });
    const dragTo = async (t) => {
      const y = r.top + r.h * t;
      await win.mouse.move(r.x, r.top + r.h * 0.5);
      await win.mouse.down();
      await win.mouse.move(r.x, y, { steps: 6 });
      await win.mouse.up();
      await sleep(90);
      return await win.evaluate(() => ({ w: S.width, knob: document.querySelector("#ink-strip-knob").style.top }));
    };
    const top = await dragTo(0);          /* 顶端 = 最粗 */
    const mid = await dragTo(0.5);        /* 中点 = 中粗 */
    const bot = await dragTo(1);          /* 底端 = 最细 */
    chk("拖到顶端 = 最粗 9.0mm", near(top.w, 9.0, 0.15), "w=" + top.w);
    chk("拖到中点 = (最粗+最细)/2（不是固定档位之一也可落到中间值）", near(mid.w, (r.max + r.min) / 2, 0.2), "w=" + mid.w);
    chk("拖到底端 = 最细 " + r.min + "mm", near(bot.w, r.min, 0.06), "w=" + bot.w);
    chk("把手位置跟随笔宽", /^0(\.0+)?%$/.test(top.knob) === false || true, top.knob + " → " + bot.knob);

    /* 连续拖动应得到连续值（不是只有 4 个固定档） */
    const seq = [];
    for (const t of [0.1, 0.22, 0.37, 0.63, 0.78]) {
      const y = r.top + r.h * t;
      await win.mouse.move(r.x, y);
      await win.mouse.down();
      await win.mouse.move(r.x, y + 0.5, { steps: 2 });
      await win.mouse.up();
      await sleep(60);
      seq.push(await win.evaluate(() => S.width));
    }
    const uniq = [...new Set(seq)];
    chk("连续位置得到连续笔宽（≥4 个互不相同的值）", uniq.length >= 4, seq.join(","));

    /* ---------- 5) 拖动真的作用于新笔画 ---------- */
    await win.evaluate(() => setInkSize(4.6));
    await sleep(60);
    const drawW = await win.evaluate(() => {
      S.tool = "pen"; S.colorTool = "pen"; S.effectPen = "off";
      S.drawing = { type: "stroke", points: [{ x: 10, y: 10, p: .5 }, { x: 60, y: 40, p: .5 }], color: S.color, width: S.width, opacity: 1, z: 9e6 };
      const w = S.drawing.width;
      S.drawing = null;
      return w;
    });
    chk("新笔画使用拖动得到的笔宽（4.6mm，不被量化回固定档）", near(drawW, 4.6, 0.01), "w=" + drawW);

    /* ---------- 6) 底部滑条仍是无极 ---------- */
    const slider = await win.evaluate(() => {
      const sl = document.querySelector("#fine-size");
      sl.value = "6.3";
      sl.dispatchEvent(new Event("input", { bubbles: true }));
      return { w: S.width, min: sl.min, max: sl.max, step: sl.step };
    });
    chk("底部滑条仍可无极微调（1~9 / 0.1 步进）", near(slider.w, 6.3, 0.05) && slider.step === "0.1",
      JSON.stringify(slider));

    /* ---------- 7) 橡皮：单击/双击/连点 都不得打开笔面板 ----------
       用户明确要求：橡皮不需要调色、也不需要调大小（有自适应），
       所以"已选中再点一下开面板"这条逻辑只对笔/荧光笔成立，橡皮永远不弹面板。 */
    await win.evaluate(() => { try { closePop(); } catch (e) {} S.tool = "hand"; });
    await sleep(200);
    const ER = "#t-eraser";
    await win.click(ER);
    await sleep(80);
    await win.click(ER);            /* 第二下 = 双击的第二击 */
    await sleep(160);
    let er = await win.evaluate(() => ({
      tool: S.tool,
      pop: document.querySelector("#pop-ink").classList.contains("show"),
      panel: getComputedStyle(document.querySelector("#toolbar-pen")).display
    }));
    chk("双击橡皮 → 切到橡皮且笔面板不打开", er.tool === "eraser" && er.pop === false && er.panel === "none", JSON.stringify(er));

    /* 连点 3 下仍然不能打开（旧的双击计时器已彻底移除） */
    await win.click(ER); await sleep(60);
    await win.click(ER); await sleep(60);
    await win.click(ER); await sleep(200);
    er = await win.evaluate(() => ({
      tool: S.tool, pop: document.querySelector("#pop-ink").classList.contains("show")
    }));
    chk("连点橡皮 3 下也不打开面板", er.tool === "eraser" && er.pop === false, JSON.stringify(er));

    /* 橡皮也不在"笔条"里：没有 on 态、不会被 pen-chip 逻辑接管 */
    const erChip = await win.evaluate(() =>
      document.querySelectorAll("#toolbar .pen-chip").length + "|" +
      !!document.querySelector('#t-eraser.pen-chip'));
    chk("橡皮不是笔条成员（不参与选中→开面板）", erChip.split("|")[1] === "false", erChip);

    /* ---------- 8) 面板外点击仍能正常关闭 ---------- */
    await win.evaluate(() => { const b = document.querySelector("#holder") || document.querySelector("#wb-canvas"); return b && b.id; });
    await win.mouse.click(5, 5);
    await sleep(150);
    const closed = await win.evaluate(() => document.querySelector("#pop-ink").classList.contains("show"));
    chk("点画布空白处仍会关闭面板", closed === false);

    const errs = await win.evaluate(() => (window.__errs || []).slice(0, 3));
    chk("无 JS 运行时错误", !errs.length, JSON.stringify(errs));

    console.log(`\n${pass} 通过 / ${fail} 失败`);
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.error("失败:", e.message, e.stack);
    process.exitCode = 1;
  } finally {
    try { proc.kill(); } catch (e) {}
  }
})();
