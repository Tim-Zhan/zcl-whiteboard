/* check-contentnav.js —— 内容导航（1.4.59 新增）
   用户诉求："画板无限大，有时候找不到我写的字在哪里，帮我在右下角做一个按钮，
   按一下直接跳到有字迹或图片的地方。" 最终形态（用户确认）：**不编号，纯迷你地图，点哪跳哪**。
   实现：右下角按钮 → 弹出整板迷你地图（内容分布示意 + 当前视口虚线框）→ 点任意位置跳过去。
   本套钉住：
     ① 布置三处相隔很远的内容（40 笔 / 30 笔 / 1 图）
     ② 聚类仍是 3 堆（地图范围与"共 N 处"取自它；证明"一堆算一堆"，不是一条线一处）
     ③ 点按钮弹面板，地图画布有效尺寸正确
     ④ 地图上确实有墨（三处内容在图上都有落笔，不是空白图）
     ⑤ 点"30 笔那堆"在地图上的位置 → 视图中心 = 该点（点哪跳哪）
     ⑥ 低倍率（30%）点内容处 → 顺手提到 65%（否则跳过去还是看不清）
     ⑦ 点空白处 → 该点居中，倍率不变（不擅自放大）
     ⑧ 跳转后面板自动关闭
     ⑨ 空板点按钮只提示、不弹、不报错
     ⑩ 无页面异常
   用法：node verify/check-contentnav.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9769);
const UD = path.join(os.tmpdir(), "wbv-cnav-" + process.pid + "-" + Date.now());
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return; } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}
let pass = 0, fail = 0;
const ok = (c, n, extra) => {
  if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
  else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
};

/* 三处内容：A(0,0 起 40 笔) / B(2000,1500 起 30 笔) / C(-1500,800 一张图) */
const PREP = async () => {
  window.__sleep = ms => new Promise(r => setTimeout(r, ms));
  const ink = (x0, y0, n, z0) => {
    for (let k = 0; k < n; k++) {
      const pts = [];
      const ax = x0 + (k % 8) * 34, ay = y0 + Math.floor(k / 8) * 26;
      for (let i = 0; i < 12; i++) pts.push({ x: ax + i * 2.4, y: ay + Math.sin(i / 3) * 4, p: 0.5 });
      S.objs.push({ type: "stroke", points: pts, color: "#222", width: 2, opacity: 1, z: z0 + k });
    }
  };
  newBoard();
  S.objs = [];
  ink(0, 0, 40, 1);
  ink(2000, 1500, 30, 100);
  const c = document.createElement("canvas"); c.width = 40; c.height = 24;
  const g = c.getContext("2d"); g.fillStyle = "#c0392b"; g.fillRect(0, 0, 40, 24);
  const url = c.toDataURL("image/png");
  const im = await new Promise(res => { const i2 = new Image(); i2.onload = () => res(i2); i2.src = url; });
  S.objs.push({ type: "image", x: -1500, y: 800, w: 400, h: 240, img: im, imgLoaded: true, dataUrl: url, z: 900, id: "navimg" });
  S.history = []; S.histIdx = -1;
  S.zoom = 1; S.pan = { x: 0, y: 0 };
  bumpScene(); _forceFull = true; draw();
  await __sleep(200);
  return { n: S.objs.length };
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
  let browser, win;
  const errs = [];
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    win.on("pageerror", e => errs.push(String(e && e.message || e)));
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);

    const prep = await win.evaluate(PREP);
    ok(prep.n === 71, "① 布置 71 个对象（40 笔 + 30 笔 + 1 图，分三处）", "对象数=" + prep.n);

    const cl = await win.evaluate(() => {
      const t0 = performance.now();
      const list = cnClusters();
      const ms = performance.now() - t0;
      return { n: list.length, ms: +ms.toFixed(1), ns: list.map(c => c.n).sort((a, b) => a - b) };
    });
    ok(cl.n === 3, "② 71 个对象聚成 3 处（一堆算一处，不是一条线一处）",
      `处数=${cl.n} 每处对象数=${JSON.stringify(cl.ns)} 耗时=${cl.ms}ms`);

    /* ③④ 打开面板，地图必须画出来（有墨） */
    const open = await win.evaluate(async () => {
      document.getElementById("cnav-btn").click();
      await new Promise(r => setTimeout(r, 400));
      const m = document.getElementById("cnav-map");
      const g = m.getContext("2d");
      const d = g.getImageData(0, 0, m.width, m.height).data;
      let dark = 0;
      for (let i = 0; i < d.length; i += 4) { if (d[i] < 235 || d[i + 1] < 235 || d[i + 2] < 235) dark++; }
      return {
        show: document.getElementById("cnav-pop").classList.contains("show"),
        w: m.width, h: m.height, dark,
        title: (document.getElementById("cnav-cnt") || {}).textContent || "",
        pins: document.querySelectorAll("#cnav-mapwrap .cnav-pin").length
      };
    });
    ok(open.show && open.w > 200 && open.h > 100, "③ 点按钮弹出面板，迷你地图有有效尺寸",
      `show=${open.show} 地图=${open.w}×${open.h} 标题="${open.title}"`);
    ok(open.dark > 300, "④ 地图上确实有内容（不是空白图）", "非背景像素=" + open.dark);
    ok(open.pins === 0, "⑤ 地图上没有编号（用户要求去掉编号）", "编号数=" + open.pins);

    /* ⑥ 点"30 笔那处"在地图上的位置 → 视图中心 = 该点 */
    const hit = await win.evaluate(async () => {
      const st = cnMapState, m = document.getElementById("cnav-map"), r = m.getBoundingClientRect();
      const target = st.list.find(c => c.n === 30) || st.list[1];
      const wx = target.x + target.w / 2, wy = target.y + target.h / 2;
      const px = st.ox + (wx - st.bb.x) * st.k, py = st.oy + (wy - st.bb.y) * st.k;
      m.dispatchEvent(new MouseEvent("click", { clientX: r.left + px, clientY: r.top + py, bubbles: true }));
      await new Promise(r2 => setTimeout(r2, 900));
      return {
        want: [Math.round(wx), Math.round(wy)],
        got: [Math.round((cvW / 2 - S.pan.x) / S.zoom), Math.round((cvH / 2 - S.pan.y) / S.zoom)],
        zoom: +S.zoom.toFixed(3), k: st.k,
        closed: !document.getElementById("cnav-pop").classList.contains("show")
      };
    });
    const dx = Math.abs(hit.got[0] - hit.want[0]), dy = Math.abs(hit.got[1] - hit.want[1]);
    /* 容差 = 地图精度的物理上限：1 地图像素 ≈ 1/k 世界像素，点击坐标本身还有 ≤0.5px 取整 */
    const tol = Math.max(8, Math.ceil(2 / hit.k));
    ok(dx <= tol && dy <= tol, "⑥ 点地图哪里就跳到哪里（该点居中）",
      `目标=${JSON.stringify(hit.want)} 实际=${JSON.stringify(hit.got)} 偏差=${dx}/${dy} 容差=${tol}（1 地图px≈${(1/hit.k).toFixed(1)} 世界px）`);
    ok(hit.closed, "⑦ 跳转后面板自动关闭", "closed=" + hit.closed);

    /* ⑧ 低倍率点内容 → 提到 65%（否则跳过去还是看不清） */
    const up = await win.evaluate(async () => {
      setZoom(0.3);
      await new Promise(r => setTimeout(r, 700));
      document.getElementById("cnav-btn").click();
      await new Promise(r => setTimeout(r, 400));
      const st = cnMapState, m = document.getElementById("cnav-map"), r = m.getBoundingClientRect();
      const t = st.list.find(c => c.n === 40) || st.list[0];
      const px = st.ox + (t.x + t.w / 2 - st.bb.x) * st.k, py = st.oy + (t.y + t.h / 2 - st.bb.y) * st.k;
      m.dispatchEvent(new MouseEvent("click", { clientX: r.left + px, clientY: r.top + py, bubbles: true }));
      await new Promise(r2 => setTimeout(r2, 800));
      return { zoom: +S.zoom.toFixed(3) };
    });
    ok(Math.abs(up.zoom - 0.65) < 0.02, "⑧ 30% 时点内容处：顺手放大到 65%（看得清）", "zoom=" + up.zoom);

    /* ⑨ 点空白：该点居中，倍率不变 */
    const blank = await win.evaluate(async () => {
      setZoom(0.5);
      await new Promise(r => setTimeout(r, 700));
      document.getElementById("cnav-btn").click();
      await new Promise(r => setTimeout(r, 400));
      const st = cnMapState, m = document.getElementById("cnav-map"), r = m.getBoundingClientRect();
      /* 找地图上离所有内容最远的一点 */
      let best = { d: -1, px: 12, py: 12 };
      for (let px = 12; px <= 246; px += 12) {
        for (let py = 12; py <= 168; py += 12) {
          const wx = st.bb.x + (px - st.ox) / st.k, wy = st.bb.y + (py - st.oy) / st.k;
          let near = 1e9;
          st.list.forEach(c => { near = Math.min(near, Math.hypot(c.x + c.w / 2 - wx, c.y + c.h / 2 - wy)); });
          if (near > best.d) best = { d: near, px: px, py: py, wx: wx, wy: wy };
        }
      }
      const z0 = S.zoom;
      m.dispatchEvent(new MouseEvent("click", { clientX: r.left + best.px, clientY: r.top + best.py, bubbles: true }));
      await new Promise(r2 => setTimeout(r2, 800));
      return {
        z0, z1: +S.zoom.toFixed(3), dist: Math.round(best.d),
        want: [Math.round(best.wx), Math.round(best.wy)],
        got: [Math.round((cvW / 2 - S.pan.x) / S.zoom), Math.round((cvH / 2 - S.pan.y) / S.zoom)]
      };
    });
    const bx = Math.abs(blank.got[0] - blank.want[0]), by = Math.abs(blank.got[1] - blank.want[1]);
    ok(bx <= 12 && by <= 12 && Math.abs(blank.z1 - blank.z0) < 1e-6, "⑨ 点空白处：该点居中、倍率不变（不擅自放大）",
      `距最近内容=${blank.dist}px zoom ${blank.z0}→${blank.z1} 偏差=${bx}/${by}`);

    /* ⑩ 空板：只提示 */
    const empty = await win.evaluate(async () => {
      S.objs = []; bumpScene(); _forceFull = true; draw();
      document.getElementById("cnav-btn").click();
      await new Promise(r => setTimeout(r, 300));
      return {
        pop: document.getElementById("cnav-pop").classList.contains("show"),
        toast: (document.getElementById("toast") || {}).textContent || ""
      };
    });
    ok(!empty.pop && /还没有/.test(empty.toast), "⑩ 空板点按钮：只提示不弹面板", `弹=${empty.pop} 提示="${empty.toast}"`);

    ok(errs.length === 0, "⑪ 全程无页面异常", errs.length ? errs.slice(0, 2).join(" | ") : "无");
  } catch (e) {
    fail++;
    console.log("  FAIL 脚本异常  [" + (e && e.message || e) + "]");
  } finally {
    console.log("");
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + fail);
    console.log(pass + " PASS / " + fail + " FAIL  (contentnav)");
    try { await browser?.close(); } catch (e) { }
    try { proc?.kill(); } catch (e) { }
    await sleep(400);
  }
})();
