/* 笔刷二级界面 1:1 几何校验（对照官方截图的像素级测量）
   参考图测量值（卡片自身坐标，卡片左上为原点）：
     卡片左缘→色条左边 = 39px
     色条 = 4px 宽 × 307px 高（圆头）
     笔宽列中心 x = 125.5（= 色条中心），每项 44px 圆，黑点 18/14/10/6px
     色盘 4×4 的 40px 圆，行列间距均 84px
     选中态 = 向外扩 7~8px 的浅灰环 #E5E5E5
   本脚本只校验相对几何（绝对量随卡片内边距定义，1px 边框不参与）。 */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9387;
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
  const udd = path.join(require("os").tmpdir(), "wbv-inkui-" + process.pid);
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
      /* 1.4.17：默认笔宽改成 1.2mm（= 第 4 档，最细）。这里不再写死 3 ——
         写死 3 在新档位 9/5/2.2/1.2 下会落到第 3 档(2.2)，"默认选中最细档"必然失败。 */
      S._defWidth = S.width;
      S.color = "#E71224"; S.effectPen = "off"; S.colorTool = "pen"; S.width = SIZE_PRESETS[SIZE_PRESETS.length - 1].w;
      openInkPop("pen");
    });
    /* 等弹窗入场动画结束（wbPopIn 从 scale(.94) 弹到 1，否则量到的是动画中间值） */
    await sleep(600);
    const M = await win.evaluate(() => {
      const popEl = document.querySelector("#pop-ink");
      const card = popEl.getBoundingClientRect();
      /* 1.4.12：笔面板整体 transform:scale(var(--ink-k)) 等比缩小（用户反馈比官方大）。
         下面所有实测值先除以 K，还原成"官方 1:1 基准几何"再断言 ——
         以后只调 CSS 里的 --ink-k，断言不用改。 */
      const K = parseFloat(getComputedStyle(popEl).getPropertyValue("--ink-k")) || 1;
      const nz = v => v / K;
      const strip = document.querySelector("#ink-strip").getBoundingClientRect();
      const siz = [...document.querySelectorAll("#ink-sizecol .sz-item")].map(e => {
        const r = e.getBoundingClientRect();
        const d = e.querySelector(".sz-dot").getBoundingClientRect();
        return { x: nz(r.x - card.x), y: nz(r.y - card.y), w: nz(r.width), h: nz(r.height), cx: nz(r.x + r.width / 2 - card.x), cy: nz(r.y + r.height / 2 - card.y), dot: nz(d.width) };
      });
      const sws = [...document.querySelectorAll("#swatches .sw")].map(e => {
        const r = e.getBoundingClientRect();
        return { x: nz(r.x - card.x), y: nz(r.y - card.y), w: nz(r.width), h: nz(r.height), cx: nz(r.x + r.width / 2 - card.x), cy: nz(r.y + r.height / 2 - card.y), on: e.classList.contains("on"), fx: e.classList.contains("fx"), shadow: getComputedStyle(e).boxShadow };
      });
      const stripBg = getComputedStyle(document.querySelector("#ink-strip")).backgroundColor;
      const fxImgs = sws.filter(s => s.fx).map(s => {
        const el = [...document.querySelectorAll("#swatches .sw")].find(e => { const r = e.getBoundingClientRect(); return Math.abs(nz(r.x - card.x) - s.x) < 1.2 && Math.abs(nz(r.y - card.y) - s.y) < 1.2; });
        return (el.style.backgroundImage || "").slice(0, 24);
      });
      return {
        k: K,
        defW: (typeof S !== "undefined" ? S._defWidth : null),
        raw: { w: card.width, h: card.height },
        card: { w: nz(card.width), h: nz(card.height) },
        strip: { x: nz(strip.x - card.x), y: nz(strip.y - card.y), w: nz(strip.width), h: nz(strip.height), bg: stripBg },
        siz, sws, fxImgs,
        errs: window.__errs || []
      };
    });
    const R = M;
    /* ---- 0) 整体尺寸：用户反馈"比官方太大、比例不协调" → 必须真的变小，但仍保持等比 ---- */
    chk("面板整体等比缩小（--ink-k 在 0.7~0.9）", R.k > 0.7 && R.k < 0.9, "k=" + R.k);
    chk("面板视觉宽高明显小于原来（≤480 × ≤340）", R.raw.w <= 480 && R.raw.h <= 340, Math.round(R.raw.w) + "×" + Math.round(R.raw.h));
    chk("缩放下内部几何仍按官方比例（基准尺寸不变）", near(R.card.w, 594, 2) && near(R.card.h, 406, 2), Math.round(R.card.w) + "×" + Math.round(R.card.h));
    /* ---- 1) 色条 ---- */
    chk("色条左边距卡片 39px", near(R.strip.x, 39, 1.5), "x=" + R.strip.x);
    chk("色条宽 4px", near(R.strip.w, 4, 0.6), "w=" + R.strip.w);
    chk("色条高 307px", near(R.strip.h, 307, 1.5), "h=" + R.strip.h);
    chk("色条 = 当前墨色 #E71224", R.strip.bg.replace(/\s/g, "") === "rgb(231,18,36)", R.strip.bg);

    /* ---- 2) 笔宽列 ---- */
    chk("笔宽列 4 项", R.siz.length === 4, "n=" + R.siz.length);
    chk("笔宽项直径 44px", R.siz.every(s => near(s.w, 44, 0.6) && near(s.h, 44, 0.6)), JSON.stringify(R.siz.map(s => s.w)));
    chk("黑点 18/14/10/6px", JSON.stringify(R.siz.map(s => Math.round(s.dot))) === JSON.stringify([18, 14, 10, 6]), JSON.stringify(R.siz.map(s => s.dot)));
    chk("笔宽行距 84px", near(R.siz[1].cy - R.siz[0].cy, 84, 1) && near(R.siz[3].cy - R.siz[2].cy, 84, 1), R.siz.map(s => Math.round(s.cy)).join(","));
    chk("笔宽列中心与色条同轴（相距 84px）", near(R.siz[0].cx - (R.strip.x + R.strip.w / 2), 84, 1), (R.siz[0].cx - (R.strip.x + R.strip.w / 2)).toFixed(2));

    /* ---- 3) 色盘 4×4 ---- */
    chk("色盘 16 格", R.sws.length === 16, "n=" + R.sws.length);
    chk("色块直径 40px", R.sws.every(s => near(s.w, 40, 0.6) && near(s.h, 40, 0.6)), String(R.sws[0].w));
    const cols = [0, 1, 2, 3].map(c => R.sws[c].cx);
    const rows = [0, 4, 8, 12].map(i => R.sws[i].cy);
    chk("列间距 84px", cols.slice(1).every((v, i) => near(v - cols[i], 84, 1)), cols.map(v => v.toFixed(1)).join(","));
    chk("行间距 84px", rows.slice(1).every((v, i) => near(v - rows[i], 84, 1)), rows.map(v => v.toFixed(1)).join(","));
    chk("色盘首列与笔宽列相距 84px", near(R.sws[0].cx - R.siz[0].cx, 84, 1), (R.sws[0].cx - R.siz[0].cx).toFixed(2));

    /* ---- 4) 官方顺序与特效球位置 ---- */
    const expect = ["#ffc114", "#f6630c", "#e71224", null, "#5b2d90", "#ab228b", "#d20078", null,
      "#0069bf", "#32ccff", "#02a556", "#c0c0c0", "#000000", "#b7b7b7", "#e3e3e3", "#c09e66"];
    const actual = await win.evaluate(() => {
      const card = document.querySelector("#pop-ink").getBoundingClientRect();
      return [...document.querySelectorAll("#swatches .sw")].map(e => {
        const r = e.getBoundingClientRect();
        const idx = [...document.querySelectorAll("#swatches .sw")].indexOf(e);
        return { i: idx, bg: getComputedStyle(e).backgroundColor, img: (e.style.backgroundImage || "").indexOf("data:image") >= 0 };
      });
    });
    const orderOk = expect.every((c, i) => {
      const a = actual[i];
      if (c === null) return a.img;
      const rgb = "rgb(" + [1, 3, 5].map(k => parseInt(c.substr(k, 2), 16)).join(",") + ")";
      return a.bg.replace(/\s/g, "") === rgb;
    });
    chk("官方色序 + 第1行末=彩虹球 / 第2行末=银河球", orderOk, JSON.stringify(actual.map(a => a.img ? "FX" : a.bg)));

    /* ---- 5) 选中态 = 外扩浅灰环 ---- */
    const sel = R.sws.find(s => s.on);
    chk("默认选中 = 第1行第3列（红）", sel && Math.abs(sel.cx - R.sws[2].cx) < 1 && Math.abs(sel.cy - R.sws[0].cy) < 1);
    /* 1.4.126 玻璃皮肤：选中环从官方浅灰 #E5E5E5 换成香槟金（夜色里浅灰环读不出来）。
       判据保留"有一圈外扩环"，两种配色都接受 —— 这是皮肤层，不是行为层。 */
    chk("选中色块带外环（灰 / 香槟金）", !!sel && /rgb\(229, 229, 229\)|rgba\(228, 184, 99/.test(sel.shadow), sel ? sel.shadow : "none");
    const szOn = await win.evaluate(() => {
      const el = document.querySelector("#ink-sizecol .sz-item.on");
      return el ? { shadow: getComputedStyle(el).boxShadow, idx: [...document.querySelectorAll("#ink-sizecol .sz-item")].indexOf(el) } : null;
    });
    chk("当前笔宽 = 最细档 → 选中态落在第4项", szOn && szOn.idx === 3, szOn ? "idx=" + szOn.idx : "null");
    chk("应用默认笔宽 = 最细档 1.2mm（用户报：最细还是太粗）", Math.abs(M.defW - 1.2) < 1e-6, String(M.defW));
    chk("选中笔宽项带外环（灰 / 香槟金）", !!szOn && /rgb\(229, 229, 229\)|rgba\(228, 184, 99/.test(szOn.shadow), szOn ? szOn.shadow : "none");

    /* ---- 6) 交互：点色 → 色条跟随；点档 → 宽度变化 ---- */
    const act = await win.evaluate(() => {
      const sw = [...document.querySelectorAll("#swatches .sw")][8];   /* 行3列1 = 蓝 */
      sw.click();
      const strip = getComputedStyle(document.querySelector("#ink-strip")).backgroundColor;
      const items = [...document.querySelectorAll("#ink-sizecol .sz-item")];
      items[0].click();
      const w1 = S.width;
      const onIdx = items.findIndex(e => e.classList.contains("on"));
      const sl = document.querySelector("#fine-size");
      sl.value = 7.4; sl.dispatchEvent(new Event("input"));
      return { strip, w1, onIdx, w2: S.width, val: document.querySelector("#fine-val").textContent };
    });
    chk("点色块 → 左缘色条跟随", act.strip.replace(/\s/g, "") === "rgb(0,105,191)", act.strip);
    chk("点第1档 → 宽度变 9.0", near(act.w1, 9, 0.01), String(act.w1));
    chk("选中档随宽度切换", act.onIdx === 0, "idx=" + act.onIdx);
    chk("连续滑条 → 宽度 7.4 且数值同步", near(act.w2, 7.4, 0.01) && act.val === "7.4mm", act.w2 + " / " + act.val);

    /* ---- 7) 橡皮：面板必须留着，否则粗细/模式永远调不到 ---- */
    const era = await win.evaluate(() => {
      const btn = document.querySelector('#ink-tools .ink-tool[data-t="eraser"]');
      btn.click();
      const row = document.querySelector("#eraser-mode-row");
      const sizes = document.querySelector("#eraser-sizes");
      const slider = sizes ? sizes.querySelector("input[type=range]") : null;
      const shown = getComputedStyle(row).display !== "none";
      const popShown = document.querySelector("#pop-ink").classList.contains("show");
      let newR = -1;
      if (slider) { slider.value = 30; slider.dispatchEvent(new Event("input")); newR = S.eraserR; }
      return { shown, popShown, hasSlider: !!slider, newR, tool: S.tool };
    });
    chk("面板内点橡皮 → 面板保持打开", era.popShown && era.tool === "eraser", "tool=" + era.tool + " show=" + era.popShown);
    chk("橡皮模式行 + 粗细滑条可见", era.shown && era.hasSlider, "row=" + era.shown + " slider=" + era.hasSlider);
    chk("橡皮粗细滑条生效", era.newR === 30, "eraserR=" + era.newR);

    /* ---- 8) 荧光笔：色条/宽度切换到荧光笔自己的设置 ---- */
    const hl = await win.evaluate(() => {
      document.querySelector('#ink-tools .ink-tool[data-t="hl"]').click();
      return {
        tool: S.tool, colorTool: S.colorTool,
        strip: getComputedStyle(document.querySelector("#ink-strip")).backgroundColor,
        val: document.querySelector("#fine-val").textContent
      };
    });
    chk("切荧光笔 → 色条用荧光笔色", hl.tool === "hl" && hl.colorTool === "hl" && hl.strip.replace(/\s/g, "") === "rgb(255,255,0)", JSON.stringify(hl));

    /* ---- 截图（与官方图对照） ---- */
    await win.evaluate(() => {
      S.color = "#E71224"; S.effectPen = "off"; S.colorTool = "pen"; S.width = 3;
      setTool("pen", true); expandInkUI();
    });
    await sleep(600);
    const tbState = await win.evaluate(() => ({
      pen: getComputedStyle(document.querySelector("#toolbar-pen")).display,
      tb: getComputedStyle(document.querySelector("#toolbar")).display,
      left: document.querySelector("#pop-ink").className
    }));
    chk("面板展开时 13 键笔工具栏可见、左侧工具栏收起", tbState.pen === "flex" && tbState.tb === "none", JSON.stringify(tbState));
    const shotWin = await win.screenshot();
    fs.writeFileSync(path.join(__dirname, "ink-window.png"), shotWin);
    const clip = await win.evaluate(() => {
      const r = document.querySelector("#pop-ink").getBoundingClientRect();
      return { x: Math.max(0, r.x - 14), y: Math.max(0, r.y - 14), width: Math.min(r.width + 28, 1400), height: Math.min(r.height + 28, 900) };
    });
    const shot = await win.screenshot({ clip });
    fs.writeFileSync(path.join(__dirname, "ink-panel.png"), shot);
    console.log("  截图: ink-panel.png");

    console.log(`\n${pass} 通过 / ${fail} 失败`);
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.error("失败:", e.message, e.stack);
    process.exitCode = 1;
  } finally {
    try { proc.kill(); } catch (e) {}
  }
})();
