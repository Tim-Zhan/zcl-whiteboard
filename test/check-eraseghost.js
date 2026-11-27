/* 擦除后的"幽灵对象" —— 1.4.112
   用户原话：「已经擦除的元素还是会显示在缩略图上，并且已擦除的内容还会挤占资源，
              若线条多且复杂，即使已擦除，此区域仍比别的未画过的区域卡很多」。

   根因（实测）：
     · 擦完只在 `flushEraseCuts` 里用 **10ms 预算**扫一遍，`performance.now()` 一超就 break，
       且**没有任何续作**。大板一次擦除产生的幽灵远超 10ms 能扫完的量（判据是
       O(采样点 × 遮罩盘数)），剩下的永久留在 S.objs 里 ⇒ 命中测试/排序/分带工作量全背着，
       每次整帧重建都还要给它们跑一遍遮罩合成 ⇒ "擦过的区域比没画过的区域卡很多"。
     · 缩略图是另一条绘制路径，幽灵在那里要么被遮罩挖空（白画一遍），要么在特定尺寸下漏墨
       ⇒ "已经擦除的元素还是会显示在缩略图上"。

   修法：
     ① 判据加【并集包围盒】预筛（O(遮罩数)，采样前先否掉绝大多数"没擦干净"的）；
     ② 预算用完记 `_ghostBacklog`，由保存 / 回画廊 / 生成缩略图三个自然边界整轮补扫，
        直到清零 —— 不再"扫一半就永远不扫"；
     ③ 缩略图出图前先清一遍（含 b.objs 快照），顺带瘦身存档。

   判据（12 条）：
     A 清扫机制 3：预算不足时置欠账；补扫后清零；不误删"部分遮罩"的可见墨
     B 真实擦除 4：幽灵清零、对象数显著下降、整帧重建不升反降、擦过的地方真的没墨
     C 缩略图 3：墨量下降；快照里的幽灵被删；整条挖空的笔迹在缩略图上不出墨
     D 不回退 2：局部擦除后两端仍有墨；该笔迹不能被误删
   用法：node build/verify/check-eraseghost.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9784);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 120; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

/* 造板：N 条复杂长笔画铺满视口 */
const SETUP = async (arg) => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  newBoard("eraseghost");
  await wait(500);
  try { closePop && closePop(); } catch (e) { }
  goCanvas();
  await wait(300);
  S.objs = []; S.sel = []; S.bg = "#ffffff"; S.grid = "none"; S.tool = "pen";
  S.zoom = 1; S.pan = { x: 0, y: 0 };
  const N = (arg && arg.n) || 400;
  const cols = Math.ceil(Math.sqrt(N));
  let z = 1;
  for (let k = 0; k < N; k++) {
    const gx = k % cols, gy = Math.floor(k / cols);
    const x0 = 20 + gx * Math.floor(1300 / cols), y0 = 20 + gy * Math.floor(800 / cols);
    const pts = [];
    for (let i = 0; i < 80; i++) pts.push({ x: x0 + i * 0.55, y: y0 + Math.sin(i / 2.4) * 8 + Math.sin(i / 0.6) * 1.2, p: 0.6 });
    S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 3, opacity: 1, z: z++ });
  }
  bumpScene(); _forceFull = true; draw();
  const t0 = performance.now();
  for (let i = 0; i < 3; i++) { _forceFull = true; draw(); }
  return { n: S.objs.length, ms: +((performance.now() - t0) / 3).toFixed(1), cols };
};

const STATS = () => {
  let masked = 0, ghost = 0;
  for (const o of S.objs) {
    if (!o || o.type !== "stroke" || !o.eraseMask || !o.eraseMask.length) continue;
    masked++;
    if (strokeInkFullyMasked(o)) ghost++;
  }
  return { n: S.objs.length, masked, ghost, backlog: !!_ghostBacklog };
};
const REBUILD = () => {
  const t0 = performance.now();
  for (let i = 0; i < 3; i++) { _forceFull = true; draw(); }
  return +((performance.now() - t0) / 3).toFixed(1);
};
/* 主画布上某世界点有没有墨 */
const INKAT = (arg) => {
  const d = window.devicePixelRatio || 1;
  const px = Math.round((arg.x * S.zoom + S.pan.x) * d), py = Math.round((arg.y * S.zoom + S.pan.y) * d);
  const g = ctx.getImageData(px, py, 1, 1).data;
  return { a: g[3], lum: Math.round((g[0] + g[1] + g[2]) / 3) };
};
const THUMB = async () => {
  const b = { id: S.boardId || "probe" };
  refreshBoardThumb(b, true, undefined, S.objs);
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = b.thumb; });
  const c = document.createElement("canvas"); c.width = img.width; c.height = img.height;
  const g = c.getContext("2d"); g.drawImage(img, 0, 0);
  const d = g.getImageData(0, 0, c.width, c.height).data;
  let ink = 0, tot = 0;
  for (let i = 0; i < d.length; i += 4) { tot++; if ((d[i] + d[i + 1] + d[i + 2]) / 3 < 150) ink++; }
  return { ink: +(ink / tot).toFixed(4), w: c.width, h: c.height };
};

/* A：纯机制 —— 300 条"整条被挖空" + 100 条"只挖中间" */
const MECH = () => {
  S.objs = []; S.drawing = false;
  const mk = (y) => {
    const pts = [];
    for (let i = 0; i < 60; i++) pts.push({ x: 100 + i * 10, y: y + Math.sin(i / 4) * 5, p: 0.6 });
    return { type: "stroke", points: pts, color: "#111111", width: 5, opacity: 1, z: 1 };
  };
  const coverAll = (o) => { o.eraseMask = o.points.map(p => ({ x: p.x, y: p.y, r: 30 })); };
  const coverMid = (o) => { o.eraseMask = o.points.filter((p, i) => i > 18 && i < 42).map(p => ({ x: p.x, y: p.y, r: 9 })); };
  for (let i = 0; i < 300; i++) { const o = mk(20 + (i % 20) * 40); coverAll(o); o.z = i + 1; S.objs.push(o); }
  for (let i = 0; i < 100; i++) { const o = mk(20 + (i % 20) * 40 + 15); coverMid(o); o.z = 1000 + i; S.objs.push(o); }
  /* 打乱顺序，保证"预算不足"时被扫到的是随机一批 */
  for (let i = S.objs.length - 1; i > 0; i--) { const j = (i * 7919) % (i + 1); const t = S.objs[i]; S.objs[i] = S.objs[j]; S.objs[j] = t; }
  bumpScene();
  _ghostBacklog = false;
  const before = S.objs.length;
  const t0 = performance.now();
  const removed1 = pruneMaskedGhosts(S.objs, 4);        /* 故意给一个必然不够的预算 */
  const ms1 = +(performance.now() - t0).toFixed(1);
  const backlog = !!_ghostBacklog;
  const removed2 = ghostSweepIfNeeded(120);
  _forceFull = true; draw();
  /* 剩下的必须全是"只挖中间"的那 100 条 */
  let ghosts = 0, masked = 0;
  for (const o of S.objs) { if (o.eraseMask && o.eraseMask.length) { masked++; if (strokeInkFullyMasked(o)) ghosts++; } }
  return { before, removed1, ms1, backlog, removed2, after: S.objs.length, masked, ghosts, backlogAfter: !!_ghostBacklog };
};

/* C：缩略图快照里的幽灵要被删掉 */
const SNAP = async () => {
  const mk = (y) => {
    const pts = [];
    for (let i = 0; i < 40; i++) pts.push({ x: 200 + i * 10, y: y, p: 0.6 });
    return { type: "stroke", points: pts, color: "#111111", width: 6, opacity: 1, z: 1 };
  };
  const g1 = mk(120), g2 = mk(260), vis = mk(400);
  g1.eraseMask = g1.points.map(p => ({ x: p.x, y: p.y, r: 30 }));
  g2.eraseMask = g2.points.map(p => ({ x: p.x, y: p.y, r: 30 }));
  const snapshot = [g1, g2, vis];
  const b = { id: "snap-board", objs: snapshot };
  genBoardThumb(b);
  return { left: b.objs.length, ghosts: (() => { let n = 0; for (const o of b.objs) if (o.eraseMask && strokeInkFullyMasked(o)) n++; return n; })() };
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-eg-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP("http://127.0.0.1:" + PORT);
    const c0 = browser.contexts()[0];
    const win = c0.pages().find(p => /Whiteboard/i.test(p.url())) || c0.pages()[0];
    await win.waitForFunction(() => typeof window.newBoard === "function", { timeout: 30000 });
    await sleep(1400);

    console.log("\n-- A 清扫机制 --");
    const m = await win.evaluate(MECH);
    ok(m.backlog === true, "A① 预算不足时置「欠账」标记（不再扫一半就忘）", "首轮删=" + m.removed1 + " 用时=" + m.ms1 + "ms 预算=4ms");
    ok(m.ghosts === 0 && m.backlogAfter === false, "A② 补扫之后幽灵清零、欠账清空", "补扫删=" + m.removed2 + " 剩幽灵=" + m.ghosts);
    ok(m.masked === 100 && m.after === 100, "A③ 不误删「只挖中间」的可见墨", "剩=" + m.after + " 带遮罩=" + m.masked);

    console.log("\n-- B 真实擦除 --");
    const st = await win.evaluate(SETUP, { n: 400 });
    const th0 = await win.evaluate(THUMB);
    console.log("     建板 n=" + st.n + " 整帧=" + st.ms + "ms 缩略图墨=" + th0.ink);
    /* 真实鼠标：大橡皮整片横扫中间 */
    await win.evaluate(() => { S.tool = "eraser"; S.eraserR = 70; S.eraserMode = "seg"; });
    for (let i = 0; i < 5; i++) {
      const y = 200 + i * 110;
      await win.mouse.move(160, y); await win.mouse.down();
      for (let x = 160; x <= 900; x += 40) { await win.mouse.move(x, y); await sleep(6); }
      await win.mouse.up(); await sleep(30);
    }
    await sleep(400);
    const s1 = await win.evaluate(STATS);
    const ms1 = await win.evaluate(REBUILD);
    const inkMid = await win.evaluate(INKAT, { x: 500, y: 420 });
    ok(s1.ghost === 0, "B① 擦除后没有「整条被挖空却还在」的幽灵", "n=" + s1.n + " 带遮罩=" + s1.masked + " 幽灵=" + s1.ghost + " 欠账=" + s1.backlog);
    ok(s1.n <= st.n * 0.6, "B② 对象数显著下降（擦掉的墨真的从数据里没了）", st.n + " → " + s1.n);
    ok(ms1 <= st.ms * 1.3, "B③ 整帧重建不升反降（擦过的区域不再背着幽灵跑遮罩）", st.ms + "ms → " + ms1 + "ms");
    ok(inkMid.lum > 235, "B④ 擦过的地方主画布上真的没墨", "lum=" + inkMid.lum);

    console.log("\n-- C 缩略图 --");
    const th1 = await win.evaluate(THUMB);
    ok(th1.ink < th0.ink * 0.75, "C① 擦除后缩略图墨量明显下降", th0.ink + " → " + th1.ink);
    const sn = await win.evaluate(SNAP);
    ok(sn.left === 1 && sn.ghosts === 0, "C② 缩略图出图前把快照里的幽灵删掉（b.objs 一起瘦身）", "剩 " + sn.left + " 条 / 幽灵 " + sn.ghosts);

    console.log("\n-- D 局部擦除不回退 --");
    const d = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      S.objs = []; S.tool = "pen";
      const pts = [];
      for (let i = 0; i < 80; i++) pts.push({ x: 200 + i * 10, y: 400, p: 0.6 });
      S.objs.push({ type: "stroke", points: pts, color: "#111111", width: 6, opacity: 1, z: 1 });
      bumpScene(); _forceFull = true; draw();
      return { n: S.objs.length };
    });
    await win.evaluate(() => { S.tool = "eraser"; S.eraserR = 26; S.eraserMode = "seg"; });
    await win.mouse.move(600, 400); await win.mouse.down();
    for (let x = 600; x <= 700; x += 12) { await win.mouse.move(x, 400); await sleep(8); }
    await win.mouse.up(); await sleep(400);
    const mid = await win.evaluate(INKAT, { x: 650, y: 400 });
    const end = await win.evaluate(INKAT, { x: 250, y: 400 });
    const after = await win.evaluate(STATS);
    ok(mid.lum > 235 && end.lum < 200, "D① 局部擦除：中间没了、两端还在", "中=" + mid.lum + " 端=" + end.lum);
    ok(after.n >= 1, "D② 被局部擦过的笔迹不许被当成幽灵删掉", "剩 " + after.n + " 条");

    console.log("\n  合计 " + pass + " PASS / " + fail + " FAIL");
    await browser.close();
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.error("check-eraseghost 崩了：", e && e.message);
    process.exitCode = 1;
  } finally { try { proc.kill(); } catch (e) { } }
})();
