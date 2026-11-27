/* 框选取消回归（2026-11-01，1.4.11）
   用户要求：所有框选的蓝色预览框，不管是套索框出来的、还是右键图片选中的，
   都要能"点空白画布"取消框选。

   蓝色预览框其实有三个"面"，少收一个用户就觉得没取消：
     ① S.sel 数据
     ② #sel-box DOM 框 + 套索浮动工具栏
     ③ 画布上逐帧画的蓝色虚线（不是 DOM，不重绘就残留）
   所以每条断言都同时查这三样，并用【真实鼠标事件】驱动（脚本 click() 会绕过
   pointerdown，测试脚本自己的老坑）。

   顺带守住一个连带 bug：浮在画布上的套索工具栏（复制/剪切/删除/解除锁定）
   的按下不能被当成"点空白"，否则真实鼠标永远点不动它。
   用法：node verify/check-clearsel.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9491;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

/* 页面内工具：注入一次，后面反复用 */
const PAGE_HELPERS = () => {
  /* 蓝框状态三合一 */
  window.__boxState = () => {
    const box = document.getElementById("sel-box");
    const cs = getComputedStyle(box);
    /* 画布蓝色虚线：#0078D7 → 蓝色通道 > 蓝色阀值、红低、绿中等 */
    const c = document.getElementById("wb-canvas");
    const g = c.getContext("2d");
    const d = g.getImageData(0, 0, c.width, c.height).data;
    let blue = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] > 120 && d[i] < 70 && d[i + 1] > 85 && d[i + 1] < 165 && d[i + 2] > 175) blue++;
    }
    return {
      sel: S.sel.length,
      dom: cs.display === "block",
      canvasBlue: blue,
      tb: document.getElementById("lasso-tb").classList.contains("show"),
    };
  };
  /* 找一个"真正的空白点"：① 没有任何对象包围盒命中 ② elementFromPoint 落在画布本身
     （这样浮在画布上的套索工具栏/右键菜单不会被当成空白） */
  window.__blankClient = () => {
    const hr = document.getElementById("canvas-holder").getBoundingClientRect();
    for (let y = hr.y + 60; y < hr.y + hr.height - 60; y += 13) {
      for (let x = hr.x + 60; x < hr.x + hr.width - 60; x += 13) {
        const el = document.elementFromPoint(x, y);
        const id = el ? (el.id || "") : "";
        if (!(id === "wb-canvas" || id === "canvas-holder" || id === "gl-canvas")) continue;
        const w = worldPt({ clientX: x, clientY: y });
        let hit = false;
        for (const o of S.objs) {
          try {
            const b = objBounds(o);
            if (w.x >= b.x - 2 && w.x <= b.x + b.w + 2 && w.y >= b.y - 2 && w.y <= b.y + b.h + 2) { hit = true; break; }
          } catch (e) { }
        }
        if (hit) continue;
        return { x: Math.round(x), y: Math.round(y) };
      }
    }
    return null;
  };
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-clearsel-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3500);
    await win.evaluate(PAGE_HELPERS);

    /* ---------- 准备：一张土黄色图片（刻意不用蓝，避免和蓝框抢像素判定）+ 一条已有笔画 ---------- */
    const prep = await win.evaluate(async () => {
      goCanvas(); await new Promise(r => setTimeout(r, 450));
      S.objs = [];
      const tc = document.createElement("canvas"); tc.width = 400; tc.height = 300;
      const g = tc.getContext("2d"); g.fillStyle = "#c8a165"; g.fillRect(0, 0, 400, 300);
      const io = { type: "image", x: 420, y: 260, w: 400, h: 300, dataUrl: tc.toDataURL(), z: Date.now(), protected: true, imgLoaded: false };
      S.objs.push(io); try { ensureImg(io); } catch (e) { }
      S.objs.push({ type: "stroke", points: [{ x: 470, y: 330, p: .6 }, { x: 700, y: 470, p: .6 }], color: "#000", width: 5, opacity: 1, z: 1000, pressureMode: true });
      bumpScene(); _forceFull = true; draw();
      await new Promise(r => setTimeout(r, 600));
      S.zoom = 1; S.pan = { x: 0, y: 0 }; S.sel = []; draw(); updateSelBox();
      const hr = document.getElementById("canvas-holder").getBoundingClientRect();
      return { hr: hr.toJSON(), n: S.objs.length };
    });
    console.log("prep", JSON.stringify(prep));
    const ptImg = { x: prep.hr.x + 770, y: prep.hr.y + 520 };   /* 图片上、避开笔迹 */

    /* ========== 1) 写字工具下：右键图片选中 → 点空白取消 ========== */
    await win.evaluate(() => setTool("pen", true));
    await win.mouse.click(ptImg.x, ptImg.y, { button: "right" });
    await sleep(250);
    const b1 = await win.evaluate(() => window.__boxState());
    ok(b1.sel === 1 && b1.dom && b1.canvasBlue > 20, "右键图片 → 蓝色预览框出现（数据/DOM框/画布虚线三者都在）", JSON.stringify(b1));

    const nBefore = await win.evaluate(() => S.objs.length);
    const blank1 = await win.evaluate(() => window.__blankClient());
    ok(!!blank1, "能找到一处空白画布点", JSON.stringify(blank1));
    await win.mouse.click(blank1.x, blank1.y);
    await sleep(300);
    const a1 = await win.evaluate(() => window.__boxState());
    ok(a1.sel === 0 && !a1.dom && a1.canvasBlue === 0, "写字工具下点空白 → 框选完全取消（含画布虚线，不再残留）", JSON.stringify(a1));
    /* 清掉这一下点出来的墨点，别影响后面的取样 */
    await win.evaluate(n => { S.objs.length = n; bumpScene(); _forceFull = true; draw(); }, nBefore);
    await sleep(200);

    /* ========== 2) 套索工具下：框选 → 点空白取消 ========== */
    await win.evaluate(() => { setTool("lasso"); S.sel = []; hideSelBox(); draw(); });
    await sleep(150);
    await win.mouse.move(prep.hr.x + 440, prep.hr.y + 300);
    await win.mouse.down();
    await win.mouse.move(prep.hr.x + 600, prep.hr.y + 400, { steps: 8 });
    await win.mouse.move(prep.hr.x + 760, prep.hr.y + 500, { steps: 8 });
    await win.mouse.up();
    await sleep(300);
    const b2 = await win.evaluate(() => window.__boxState());
    ok(b2.sel >= 1 && b2.dom && b2.canvasBlue > 20, "套索框选 → 蓝色预览框出现", JSON.stringify(b2));

    const blank2 = await win.evaluate(() => window.__blankClient());
    await win.mouse.click(blank2.x, blank2.y);
    await sleep(350);
    const a2 = await win.evaluate(() => window.__boxState());
    ok(a2.sel === 0 && !a2.dom && a2.canvasBlue === 0, "套索工具下点空白 → 框选完全取消", JSON.stringify(a2));

    /* ========== 3) 抓手（完成勾）工具下：右键选中 → 点空白取消 ========== */
    await win.evaluate(() => setTool("hand"));
    await sleep(120);
    await win.mouse.click(ptImg.x, ptImg.y, { button: "right" });
    await sleep(250);
    const b3 = await win.evaluate(() => window.__boxState());
    ok(b3.sel === 1 && b3.dom, "抓手工具下右键图片 → 蓝框出现", JSON.stringify(b3));
    const blank3 = await win.evaluate(() => window.__blankClient());
    await win.mouse.click(blank3.x, blank3.y);
    await sleep(300);
    const a3 = await win.evaluate(() => window.__boxState());
    ok(a3.sel === 0 && !a3.dom && a3.canvasBlue === 0, "抓手工具下点空白 → 框选完全取消", JSON.stringify(a3));

    /* ========== 4) 选择工具下：右键选中 → 点空白取消 ========== */
    await win.evaluate(() => setTool("select"));
    await sleep(120);
    await win.mouse.click(ptImg.x, ptImg.y, { button: "right" });
    await sleep(250);
    const b4 = await win.evaluate(() => window.__boxState());
    ok(b4.sel === 1 && b4.dom, "选择工具下右键图片 → 蓝框出现", JSON.stringify(b4));
    const blank4 = await win.evaluate(() => window.__blankClient());
    await win.mouse.click(blank4.x, blank4.y);
    await sleep(300);
    const a4 = await win.evaluate(() => window.__boxState());
    ok(a4.sel === 0 && !a4.dom && a4.canvasBlue === 0, "选择工具下点空白 → 框选完全取消", JSON.stringify(a4));

    /* ========== 5) 右键空白处也要取消（点空白的另一种形式） ========== */
    await win.evaluate(() => setTool("pen", true));
    await sleep(120);
    await win.mouse.click(ptImg.x, ptImg.y, { button: "right" });
    await sleep(250);
    const b5 = await win.evaluate(() => window.__boxState());
    ok(b5.sel === 1 && b5.dom, "写字工具下右键图片 → 蓝框出现（准备测右键空白）", JSON.stringify(b5));
    const blank5 = await win.evaluate(() => window.__blankClient());
    await win.mouse.click(blank5.x, blank5.y, { button: "right" });
    await sleep(300);
    const a5 = await win.evaluate(() => window.__boxState());
    ok(a5.sel === 0 && !a5.dom && a5.canvasBlue === 0, "右键空白处 → 框选也取消", JSON.stringify(a5));
    await win.evaluate(() => { document.getElementById("ctx-menu").classList.remove("show"); });

    /* ========== 6) 防回归：套索浮动栏的按钮用真实鼠标必须点得动 ==========
       浮动栏浮在画布上，它的 pointerdown 不能算"点空白"；
       否则按下瞬间选区就被清掉，复制/剪切/删除/解除锁定全部失效
       （这些 handler 靠 click，而 click 要求 down/up 落在同一元素上）。 */
    await win.evaluate(() => { setTool("lasso"); S.sel = [S.objs[0]]; S.clip = null; draw(); updateSelBox(); });
    await sleep(200);
    const tbBox = await win.evaluate(() => {
      const b = document.getElementById("ltb-copy").getBoundingClientRect();
      return { x: b.x + b.width / 2, y: b.y + b.height / 2, shown: document.getElementById("lasso-tb").classList.contains("show") };
    });
    ok(tbBox.shown, "选中对象后套索浮动栏可见", JSON.stringify(tbBox));
    await win.mouse.click(tbBox.x, tbBox.y);
    await sleep(250);
    const r6 = await win.evaluate(() => ({ sel: S.sel.length, clip: S.clip ? S.clip.length : 0 }));
    ok(r6.sel === 1, "真实鼠标点浮动栏「复制」不会把选区清掉", JSON.stringify(r6));
    ok(r6.clip === 1, "浮动的「复制」按钮真的复制到了东西", "clip=" + r6.clip);

    /* ========== 7) 写字工具下点在对象上（不是空白）也不该留着蓝框挡字 ========== */
    await win.evaluate(() => setTool("pen", true));
    await sleep(120);
    await win.mouse.click(ptImg.x, ptImg.y, { button: "right" });
    await sleep(250);
    const n2 = await win.evaluate(() => S.objs.length);
    await win.mouse.click(ptImg.x, ptImg.y);        /* 直接在图片上落笔写字 */
    await sleep(300);
    const a7 = await win.evaluate(() => window.__boxState());
    ok(a7.sel === 0 && !a7.dom, "写字时在对象上落笔，蓝框同样收起（不挡书写）", JSON.stringify(a7));
    await win.evaluate(n => { S.objs.length = n; bumpScene(); _forceFull = true; draw(); }, n2);

    console.log(`\n${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})();
