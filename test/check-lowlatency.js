/* check-lowlatency.js —— 设置里的「低延迟画布」开关（1.4.23）
   desynchronized 只能【创建上下文时】指定，切换必须换一个 canvas 元素，风险点全在"换"这一步：
     ① 默认关：开机就是普通同步画布（不改变老用户手感）
     ② 开启：新 canvas 的 getContextAttributes().desynchronized === true
     ③ 换元素后：DOM 里只有 1 个 #wb-canvas、还在 canvas-holder 里、尺寸/DPR 正确
     ④ 换元素后画面还在（读像素证明内容真的画出来了，不是空白）
     ⑤ 换元素后事件只接一次（画一笔只能多 1 个对象，不能变 2 —— 监听器重复绑定是"换画布"最典型的坑）
     ⑥ 再关掉能回到 false（可来回切）
     ⑦ 开关状态落盘（localStorage 里有 lowLatency），重开软件仍是上次的选择
   用法：node verify/check-lowlatency.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9593;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-lowlat-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    await win.evaluate(() => {
      window.__ptr = (type, opt) => {
        const holder = document.getElementById("canvas-holder");
        const r = holder.getBoundingClientRect();
        holder.dispatchEvent(new PointerEvent(type, Object.assign({
          bubbles: true, cancelable: true, pointerId: 93, pointerType: "mouse",
          clientX: r.left + 300, clientY: r.top + 260, buttons: 0, button: -1, isPrimary: true,
        }, opt || {})));
      };
      /* 黑矩形场景 → 返回画布中心是否真的有墨（避免"元素换了、内容没了"） */
      window.__scene = async () => {
        const wait = ms => new Promise(r => setTimeout(r, ms));
        goCanvas(); await wait(250); closePop();
        S.objs = [{ type: "shape", kind: "rect", x: 100, y: 100, w: 240, h: 180,
          fill: "#000000", color: "#000000", width: 0, opacity: 1, z: 1 }];
        S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.bg = "#ffffff"; S.grid = "none";
        bumpScene(); _forceFull = true; drawNow(); await wait(200);
      };
      window.__inkAt = () => {
        const dpr = window.devicePixelRatio || 1;
        const c = cv.getContext("2d");
        const x = Math.round(200 * dpr), y = Math.round(180 * dpr);
        const d = c.getImageData(x, y, 1, 1).data;
        return { rgb: [d[0], d[1], d[2]], dark: d[0] < 90 && d[1] < 90 && d[2] < 90 };
      };
      window.__flush = async () => { const t = cv.getContext("2d"); t.getImageData(0, 0, 1, 1); };
    });

    /* ================= ① 默认开（1.4.86 起） =================
       1.4.86 把默认改成开：旧 penprefs 里没有 llv 字段时按"开"处理并写回 llv=2
       （见 llPrefOn 的注释）。所以全新 profile 下 S.lowLatency 就是 true、
       desynchronized 生效、设置面板勾选。下面 ② 测的是【关掉】这条路径。 */
    console.log("① 默认开启（1.4.86 起：书写跟手优先）");
    const A = await win.evaluate(async () => {
      await __scene();
      const ga = ctx.getContextAttributes ? ctx.getContextAttributes() : {};
      return {
        flag: S.lowLatency, desync: !!ga.desynchronized, alpha: !!ga.alpha,
        checked: document.getElementById("set-lowlatency").checked,
        pref: localStorage.getItem("wbc.penprefs.v1"),
        ink: __inkAt(),
      };
    });
    ok(A.flag === true, "S.lowLatency 默认 true");
    ok(A.desync === true, "2D 上下文默认 desynchronized=true", "desynchronized=" + A.desync);
    ok(A.alpha === true, "仍然保留 alpha:true（GL 叠层的老约束没破）");
    ok(A.checked === true, "设置面板里的开关默认已勾选");
    ok(A.ink.dark, "基线场景画出来了（中心有墨）", "rgb=" + A.ink.rgb.join(","));

    /* ================= ② 关掉：换元素 + 失效 ================= */
    console.log("② 关掉开关 → 换成新 canvas，desynchronized 失效");
    const B = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const oldCv = cv, oldCtx = ctx;
      const box = document.getElementById("set-lowlatency");
      box.checked = false;
      box.dispatchEvent(new Event("change", { bubbles: true }));
      await wait(300);
      const ga = ctx.getContextAttributes ? ctx.getContextAttributes() : {};
      const sameEl = cv === oldCv, sameCtx = ctx === oldCtx;
      const list = document.querySelectorAll("#wb-canvas");
      const el = list[0];
      return {
        flag: S.lowLatency, desync: !!ga.desynchronized, alpha: !!ga.alpha,
        sameEl, sameCtx, count: list.length,
        inHolder: !!(el && el.closest && el.closest("#canvas-holder")),
        id: el && el.id,
        cssW: el && el.style.width, cssH: el && el.style.height,
        bufW: cv.width, bufH: cv.height,
        matchesHolder: Math.abs(cv.width - Math.round(cv.clientWidth * (window.devicePixelRatio || 1))) <= 1,
        ctxIsLive: cv.getContext("2d") === ctx,
        ink: __inkAt(),
        pref: JSON.parse(localStorage.getItem("wbc.penprefs.v1") || "{}").lowLatency,
      };
    });
    ok(B.flag === false, "S.lowLatency 已置位为 false");
    ok(B.desync === false, "新上下文 desynchronized=false（真的关掉了）", "desynchronized=" + B.desync);
    ok(B.alpha === true, "新上下文仍是 alpha:true");
    ok(!B.sameEl, "canvas 元素被换新（上下文属性不可原地改）");
    ok(!B.sameCtx && B.ctxIsLive, "全局 ctx 指向新上下文（cv.getContext 与 ctx 一致）");
    ok(B.count === 1 && B.id === "wb-canvas" && B.inHolder, "DOM 里只有 1 个 #wb-canvas，且仍在 canvas-holder 里",
      `数量=${B.count} id=${B.id} 在容器内=${B.inHolder}`);
    ok(B.bufW > 100 && B.bufH > 100 && B.matchesHolder, "新画布尺寸按 dpr 重建正确", `${B.bufW}×${B.bufH} css=${B.cssW}×${B.cssH}`);
    ok(B.ink.dark, "换元素后画面仍然在（读像素有墨）", "rgb=" + B.ink.rgb.join(","));
    ok(B.pref === false, "开关状态已落盘（localStorage.lowLatency）", String(B.pref));

    /* ================= ③ 换元素后事件只接一次 ================= */
    console.log("③ 换元素后指针事件不能重复触发（画一笔只能 +1 个对象）");
    const C = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      S.objs = []; S.sel = []; S.pan = { x: 0, y: 0 }; setTool("pen", true);
      bumpScene(); _forceFull = true; drawNow(); await wait(80);
      const r = document.getElementById("canvas-holder").getBoundingClientRect();
      const y = r.top + 300;
      __ptr("pointerdown", { clientX: r.left + 200, clientY: y, button: 0, buttons: 1 });
      __ptr("pointermove", { clientX: r.left + 260, clientY: y, button: -1, buttons: 1 });
      __ptr("pointermove", { clientX: r.left + 320, clientY: y, button: -1, buttons: 1 });
      __ptr("pointerup", { clientX: r.left + 320, clientY: y, button: 0, buttons: 0 });
      await wait(150);
      /* 平移也试一次：位移不能翻倍 */
      const before = { x: S.pan.x, y: S.pan.y };
      const ev = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true });
      document.dispatchEvent(ev);
      __ptr("pointerdown", { clientX: r.left + 400, clientY: y, button: 0, buttons: 1 });
      __ptr("pointermove", { clientX: r.left + 460, clientY: y + 40, button: -1, buttons: 1 });
      const mode = dragMode;
      __ptr("pointerup", { clientX: r.left + 460, clientY: y + 40, button: 0, buttons: 0 });
      document.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", bubbles: true }));
      await wait(80);
      return { objs: S.objs.length, type: S.objs[0] && S.objs[0].type,
        pts: (S.objs[0] && S.objs[0].points || []).length,
        panDx: +(S.pan.x - before.x).toFixed(2), panDy: +(S.pan.y - before.y).toFixed(2), mode };
    });
    ok(C.objs === 1 && C.type === "stroke", "一次落笔只生成 1 条笔画（监听器没有重复绑定）", `${C.objs} 个 / ${C.type}`);
    ok(C.pts >= 3, "笔画采样点齐全", C.pts + " 点");
    ok(C.mode === "pan" && C.panDx === 60 && C.panDy === 40, "新画布上 Enter 平移位移不翻倍", `(${C.panDx},${C.panDy})`);

    /* ================= ④ 再关掉 / 来回切 ================= */
    console.log("④ 关掉 → 回到同步画布（可来回切，不留残留）");
    const D = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      await __scene();
      const box = document.getElementById("set-lowlatency");
      const out = [];
      for (const want of [false, true, false]) {
        box.checked = want;
        box.dispatchEvent(new Event("change", { bubbles: true }));
        await wait(260);
        const ga = ctx.getContextAttributes ? ctx.getContextAttributes() : {};
        out.push({ want, desync: !!ga.desynchronized, flag: S.lowLatency,
          count: document.querySelectorAll("#wb-canvas").length, ink: __inkAt().dark,
          inHolder: !!(cv.closest && cv.closest("#canvas-holder")) });
      }
      return out;
    });
    ok(D.every(r => r.desync === r.want), "来回切换三次，desynchronized 每次都跟开关一致",
      D.map(r => (r.want ? "开" : "关") + "→" + r.desync).join(" "));
    ok(D.every(r => r.flag === r.want), "S.lowLatency 跟着开关走");
    ok(D.every(r => r.count === 1 && r.inHolder), "每次切换后 DOM 里仍只有一个画布且在容器内");
    ok(D.every(r => r.ink), "每次切换后画面都在（不会切出白屏）");

    /* ================= ⑤ 落盘：模拟重开 ================= */
    console.log("⑤ 记住选择：重新加载后仍是上次的开关状态");
    await win.evaluate(async () => {
      const box = document.getElementById("set-lowlatency");
      box.checked = true; box.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise(r => setTimeout(r, 300));
    });
    await win.reload({ waitUntil: "domcontentloaded" });
    await sleep(3000);
    const E = await win.evaluate(() => {
      const ga = ctx.getContextAttributes ? ctx.getContextAttributes() : {};
      return { pref: JSON.parse(localStorage.getItem("wbc.penprefs.v1") || "{}").lowLatency,
        flag: S.lowLatency, desync: !!ga.desynchronized,
        checked: document.getElementById("set-lowlatency").checked };
    });
    ok(E.pref === true, "localStorage 里记着 lowLatency=true", String(E.pref));
    ok(E.flag === true, "重开后 S.lowLatency 从存档恢复");
    ok(E.desync === true, "重开后画布一创建就是 desynchronized（不需要用户再点一次）", "desynchronized=" + E.desync);
    ok(E.checked === true, "重开后设置面板开关也是勾选状态");

    console.log("\n  合计 " + pass + " PASS / " + fail + " FAIL");
    await browser.close();
  } finally { try { proc.kill(); } catch (e) { } }
  process.exitCode = fail ? 1 : 0;
})();
