/* check-resize.js —— 缩放框"自己变大 / 大过屏幕"（1.4.81 新增）
   用户报：「缩放图片或者文字那个缩放框，明明我鼠标没有动，但它还自己变大，
           而且它可以变得超级巨大，甚至我鼠标在屏幕里，它能大过我的屏幕。」
   两条根因（本套分别钉住）：
     ① 文字分支拿【实时 fontSize】乘比例（o.fontSize = o.fontSize * kk）：
        每来一个 pointermove 就再乘一次 —— 指针停着不动（笔悬空/手抖照样派发 move）
        也会指数放大（修复前实测 24px → 98 → 4809 → 235517 → 1100 万）。
     ② pointerup 丢失（笔离开感应区/在窗口外松手/捕获被收走）时 dragMode 永久停在
        "resize"，之后任何悬停、滚轮缩放都在继续喂坐标给 applyResize。
   用法：node verify/check-resize.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9723);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return; } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}
let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

/* 页内公用：造对象 + 抓住 se 手柄 + 发一串指针事件 */
const HELPERS = () => {
  window.__rz = {
    async setup(kind) {
      S.objs = []; S.sel = []; S.clip = null;
      if (kind === "text") {
        S.objs.push({ type: "text", x: 300, y: 300, text: "缩放测试文字", color: "#111", fontSize: 24, fontFamily: "Segoe UI", z: 1 });
      } else {
        const c = document.createElement("canvas"); c.width = 200; c.height = 150;
        c.getContext("2d").fillStyle = "#2563eb"; c.getContext("2d").fillRect(0, 0, 200, 150);
        addImageFromDataUrl(c.toDataURL("image/png"), { x: 460, y: 460 }, "", 200);
        for (let i = 0; i < 40 && !S.objs.some(o => o.type === "image"); i++) await new Promise(r => setTimeout(r, 60));
      }
      const o = S.objs[0];
      S.sel = [o]; draw(); updateSelBox();
      await new Promise(r => setTimeout(r, 120));
      const se = document.querySelector("#sel-box .hnd.se");
      const hr = se.getBoundingClientRect();
      this.cx = Math.round(hr.x + hr.width / 2);
      this.cy = Math.round(hr.y + hr.height / 2);
      this.se = se;
      return { o, cx: this.cx, cy: this.cy };
    },
    ev(t, dx, dy, buttons) {
      this.se.dispatchEvent(new PointerEvent(t, {
        clientX: this.cx + dx, clientY: this.cy + dy, buttons, pointerId: 1,
        pointerType: "mouse", bubbles: true, cancelable: true, isPrimary: true
      }));
    },
    size(o) {
      const b = objBounds(o);
      return { w: +b.w.toFixed(1), h: +b.h.toFixed(1), fs: o.fontSize ? +o.fontSize.toFixed(2) : null };
    }
  };
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-rzck-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  const errs = [];
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    win.on("pageerror", e => errs.push(String(e && e.message || e)));
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);
    await win.evaluate(() => { try { newBoard(); } catch (e) { } }); await sleep(700);
    await win.evaluate(HELPERS);

    /* ---------- ① 文字：拖出去一点，字号必须"按初始值 × 比例"算一次 ---------- */
    const r1 = await win.evaluate(async () => {
      const { o } = await window.__rz.setup("text");
      const before = window.__rz.size(o);
      window.__rz.ev("pointerdown", 0, 0, 1);
      for (let i = 1; i <= 6; i++) window.__rz.ev("pointermove", i * 8, i * 6, 1);
      const s1 = window.__rz.size(o);
      window.__rz.ev("pointerup", 48, 36, 0);
      return { before, s1 };
    });
    ok(r1.before.fs === 24, "① 起始字号 24（前提）", "fs=" + r1.before.fs);
    ok(r1.s1.fs > 24 && r1.s1.fs < 60, "① 拖出去 6 格：字号按比例一次放大（不是指数）", "24 → " + r1.s1.fs);

    /* ---------- ② 指针完全不动，但事件继续来（笔悬空/手抖）→ 尺寸必须纹丝不动 ---------- */
    const r2 = await win.evaluate(async () => {
      const o = S.objs[0];
      const a = window.__rz.size(o);
      for (let i = 0; i < 40; i++) window.__rz.ev("pointermove", 48, 36, 1);
      const b = window.__rz.size(o);
      window.__rz.ev("pointerup", 48, 36, 0);
      return { a, b };
    });
    ok(r2.a.fs === r2.b.fs && r2.a.w === r2.b.w && r2.a.h === r2.b.h,
      "② 指针不动 + 40 个 move：文字尺寸完全不变（用户报的核心症状）",
      r2.a.fs + " → " + r2.b.fs);

    /* ---------- ③ 图片同样不动 ---------- */
    const r3 = await win.evaluate(async () => {
      const { o } = await window.__rz.setup("image");
      const before = window.__rz.size(o);
      window.__rz.ev("pointerdown", 0, 0, 1);
      for (let i = 1; i <= 5; i++) window.__rz.ev("pointermove", i * 10, i * 8, 1);
      const mid = window.__rz.size(o);
      for (let i = 0; i < 40; i++) window.__rz.ev("pointermove", 50, 40, 1);
      const after = window.__rz.size(o);
      window.__rz.ev("pointerup", 50, 40, 0);
      return { before, mid, after };
    });
    ok(r3.mid.w > r3.before.w, "③ 图片拖动确实放大（前提）", r3.before.w + " → " + r3.mid.w);
    ok(r3.after.w === r3.mid.w && r3.after.h === r3.mid.h,
      "③ 图片：指针不动 + 40 个 move 尺寸不变", r3.mid.w + " → " + r3.after.w);

    /* ---------- ④ pointerup 丢失 → 一个"没有按键"的 move 必须收尾 ---------- */
    const r4 = await win.evaluate(async () => {
      const { o } = await window.__rz.setup("image");
      window.__rz.ev("pointerdown", 0, 0, 1);
      for (let i = 1; i <= 4; i++) window.__rz.ev("pointermove", i * 10, i * 8, 1);
      const mid = window.__rz.size(o);
      const during = dragMode;
      /* 不发 pointerup：直接来一串"悬空"move（buttons=0），模拟松手事件丢了 */
      for (let i = 0; i < 6; i++) window.__rz.ev("pointermove", 40, 32, 0);
      const after = window.__rz.size(o);
      return { during, afterMode: dragMode, mid, after, hist: S.history.length };
    });
    ok(r4.during === "resize", "④ 按下手柄后进入 resize（前提）", r4.during);
    ok(r4.afterMode === null, "④ 松手事件丢失时，悬停一下就把拖动收尾（不再卡在 resize）", "dragMode=" + r4.afterMode);
    ok(r4.after.w === r4.mid.w, "④ 收尾之后尺寸不再被悬停改写", r4.mid.w + " → " + r4.after.w);

    /* ---------- ⑤ 极端坐标：倍率必须有硬上限 ---------- */
    const r5 = await win.evaluate(async () => {
      const { o } = await window.__rz.setup("text");
      const before = window.__rz.size(o);
      window.__rz.ev("pointerdown", 0, 0, 1);
      window.__rz.ev("pointermove", 60000, 60000, 1);   /* 远超视口 */
      const wild = window.__rz.size(o);
      window.__rz.ev("pointerup", 60000, 60000, 0);
      return { before, wild };
    });
    ok(r5.wild.fs <= r5.before.fs * 40 + 1,
      "⑤ 指针甩到视口外：单帧倍率被夹在 40 倍以内（不会失控）",
      r5.before.fs + " → " + r5.wild.fs);

    /* ---------- ⑥ 多选（文字 + 图片）等比缩放，相对布局保持 ---------- */
    const r6 = await win.evaluate(async () => {
      S.objs = []; S.sel = [];
      S.objs.push({ type: "text", x: 300, y: 300, text: "带文字", color: "#111", fontSize: 24, fontFamily: "Segoe UI", z: 1 });
      const c = document.createElement("canvas"); c.width = 200; c.height = 150;
      c.getContext("2d").fillStyle = "#2563eb"; c.getContext("2d").fillRect(0, 0, 200, 150);
      addImageFromDataUrl(c.toDataURL("image/png"), { x: 800, y: 500 }, "", 200);
      for (let i = 0; i < 40 && S.objs.filter(o => o.type === "image").length < 1; i++) await new Promise(r => setTimeout(r, 60));
      S.sel = S.objs.slice(); draw(); updateSelBox();
      await new Promise(r => setTimeout(r, 140));
      const se = document.querySelector("#sel-box .hnd.se");
      const hr = se.getBoundingClientRect();
      const cx = Math.round(hr.x + hr.width / 2), cy = Math.round(hr.y + hr.height / 2);
      const send = (t, dx, dy, buttons) => se.dispatchEvent(new PointerEvent(t, {
        clientX: cx + dx, clientY: cy + dy, buttons, pointerId: 1, pointerType: "mouse", bubbles: true, cancelable: true, isPrimary: true
      }));
      const t0 = S.objs.find(o => o.type === "text"), i0 = S.objs.find(o => o.type === "image");
      const before = { fs: t0.fontSize, iw: i0.w, tx: t0.x, ix: i0.x };
      send("pointerdown", 0, 0, 1);
      for (let i = 1; i <= 6; i++) send("pointermove", i * 14, i * 12, 1);
      for (let i = 0; i < 20; i++) send("pointermove", 84, 72, 1);
      const after = { fs: t0.fontSize, iw: i0.w, tx: t0.x, ix: i0.x };
      send("pointerup", 84, 72, 0);
      return { before, after };
    });
    const kTxt = r6.after.fs / r6.before.fs, kImg = r6.after.iw / r6.before.iw;
    ok(kTxt > 1.02 && Math.abs(kTxt - kImg) < 0.06,
      "⑥ 多选缩放：文字与图片按同一比例（相对布局不乱）",
      "文字×" + kTxt.toFixed(3) + " 图片×" + kImg.toFixed(3));

    /* ---------- ⑦ 缩放后撤销回到原尺寸 ---------- */
    const r7 = await win.evaluate(async () => {
      S.objs = []; S.sel = [];
      S.objs.push({ type: "text", x: 320, y: 320, text: "可撤销", color: "#111", fontSize: 24, fontFamily: "Segoe UI", z: 1 });
      draw(); pushHist();                  /* 造一个基准历史点 */
      const o = S.objs[0];
      S.sel = [o]; draw(); updateSelBox();
      await new Promise(r => setTimeout(r, 140));
      const se = document.querySelector("#sel-box .hnd.se");
      const hr = se.getBoundingClientRect();
      const cx = Math.round(hr.x + hr.width / 2), cy = Math.round(hr.y + hr.height / 2);
      const send = (t, dx, dy, buttons) => se.dispatchEvent(new PointerEvent(t, {
        clientX: cx + dx, clientY: cy + dy, buttons, pointerId: 1, pointerType: "mouse", bubbles: true, cancelable: true, isPrimary: true
      }));
      const base = o.fontSize;
      send("pointerdown", 0, 0, 1);
      for (let i = 1; i <= 6; i++) send("pointermove", i * 12, i * 10, 1);
      send("pointerup", 72, 60, 0);
      const zoomed = S.objs[0].fontSize;
      undo();
      const back = (S.objs[0] || {}).fontSize;
      return { base, zoomed, back };
    });
    ok(r7.zoomed > r7.base * 1.02, "⑦ 缩放生效（前提）", r7.base + " → " + r7.zoomed);
    ok(Math.abs(r7.back - r7.base) < 0.01, "⑦ 撤销回到缩放前的字号", "back=" + r7.back);

    ok(errs.length === 0, "⑧ 全流程无页面异常", errs.length ? errs.slice(0, 2).join(" | ") : "无");
  } catch (e) {
    fail++;
    console.log("  FAIL 脚本异常  [" + (e && e.message || e) + "]");
  } finally {
    console.log("");
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + fail);
    console.log(pass + " PASS / " + fail + " FAIL  (resize)");
    try { proc.kill(); } catch (e) { }
    await sleep(400);
  }
})();
