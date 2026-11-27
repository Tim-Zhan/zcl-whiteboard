/* check-serialize.js —— 切片序列化（1.4.32）等价性回归
   背景：为消除"保存时 70ms 的 JSON.stringify 卡顿"，boardToJsonAsync 按 100 个对象切片、
   片间让出主线程。它是【数据层】改动，一旦产出和同步版不一致就是静默的数据损坏，
   所以这里逐字节比对，并覆盖边界：0 个对象 / 1 个 / 正好 100 / 250 个（跨三片）、
   带图片(dataUrl 必须被剥离、idbKey 必须保留)、带运行时字段(_thumbStale 等)、
   带 base64 缩略图、带 group 子对象。
   用法：node verify/check-serialize.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9625;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-ser-" + process.pid + "-" + Date.now())],
    { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3000);

    /* 构造一块"什么都有"的板 */
    const prep = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      S.boards.push({ id: "ser-" + Date.now(), name: "序列化", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(S.boards[S.boards.length - 1].id);
      await wait(300); goCanvas(); await wait(350);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      document.querySelectorAll(".pop-near").forEach(e => e.classList.remove("show"));
      const mk = (n) => {
        const pts = [];
        for (let i = 0; i < 12; i++) pts.push({ x: 40 + i * 6, y: 60 + (n % 7) * 20, p: 0.55, t: 1000 + i });
        return { type: "stroke", points: pts, color: "#1f1f1f", width: 2.5, opacity: 1, z: n + 1, pressureMode: true };
      };
      window.__mkBoard = (n) => {
        const objs = [];
        for (let i = 0; i < n; i++) objs.push(mk(i));
        /* 文本 / 形状 / 分组 / 图片 / 运行时字段 / 缩略图 各塞一个 */
        objs.push({ type: "text", x: 10, y: 10, w: 100, h: 20, text: "你好 \"quoted\" \\ back", color: "#333", size: 18, z: 9000 });
        objs.push({ type: "shape", kind: "rect", x: 20, y: 30, w: 50, h: 40, color: "#0a0", fill: "#0f0", z: 9001 });
        objs.push({ type: "group", x: 0, y: 0, z: 9002, children: [{ type: "stroke", points: [{ x: 1, y: 1, p: 0.5 }], color: "#111", width: 2, z: 9003 }] });
        const img = { type: "image", x: 0, y: 0, w: 10, h: 10, z: 9004, dataUrl: "data:image/png;base64," + "A".repeat(400), idbKey: "k1", imgLoaded: true, _thumbStale: true, _inkPath: null };
        objs.push(img);
        return { id: "serb", name: "序列化", bg: "#ffffff", grid: "lines", updated: 123456789, thumb: "data:image/jpeg;base64," + "B".repeat(300), objs, _thumbStale: true };
      };
      return { ok: true };
    });

    /* ① 逐字节等价（多组规模） */
    const cmp = await win.evaluate(async () => {
      const out = [];
      for (const n of [0, 1, 99, 100, 101, 250, 800]) {
        const b = window.__mkBoard(n);
        const a = boardToJson(b);
        const c = await boardToJsonAsync(b);
        out.push({ n, same: a === c, lenA: a.length, lenC: c.length, leak: c.indexOf("@@WB_OBJS_SLICE@@") >= 0 });
      }
      return out;
    });
    cmp.forEach(r => ok(r.same, `切片序列化与同步版逐字节一致（${r.n} 个对象）`, `len=${r.lenA}/${r.lenC}${r.leak ? " 占位符泄漏!" : ""}`));
    ok(cmp.every(r => !r.leak), "占位符没有泄漏进产出", String(cmp.filter(r => r.leak).length));

    /* ② 解析回来结构完好 */
    const rt = await win.evaluate(async () => {
      const b = window.__mkBoard(250);
      const j = await boardToJsonAsync(b);
      const o = JSON.parse(j);
      const stroke = o.objs[0], img = o.objs.find(x => x.type === "image"), txt = o.objs.find(x => x.type === "text");
      /* 1.4.115：落盘的点是数组形式 [x,y,p,...]；这里同时验证"双读能否还原成对象" */
      const p0 = stroke.points[0], arrForm = Array.isArray(p0);
      const hb = JSON.parse(j); hydrateInkGeom(hb.objs);
      const hp = hb.objs[0].points[0];
      return {
        objs: o.objs.length, points: stroke.points.length, arrForm,
        pressure: arrForm ? p0[2] : p0.p, pm: stroke.pressureMode,
        hyOk: !Array.isArray(hp) && hp.p === (arrForm ? p0[2] : p0.p) && hp.x === (arrForm ? p0[0] : p0.x),
        text: txt.text, imgHasDataUrl: "dataUrl" in img, imgKey: img.idbKey, hasStale: "_thumbStale" in o || "_thumbStale" in img,
        thumb: (o.thumb || "").length, grid: o.grid, updated: o.updated, groupKids: (o.objs.find(x => x.type === "group").children || []).length
      };
    });
    ok(rt.objs === 254, "解析后对象数正确（250 笔 + 文本/形状/组/图片）", String(rt.objs));
    ok(rt.points === 12 && rt.pressure === 0.55 && rt.pm === true, "笔画点数/压感/压感模式原样保留", `${rt.points} 点 p=${rt.pressure} pm=${rt.pm}`);
    ok(rt.arrForm === true, "1.4.115 落盘用数组点（坐标量化 + 去掉 x/y/p 键名）", String(rt.arrForm));
    ok(rt.hyOk === true, "双读还原：数组点 hydrate 回 {x,y} 且坐标/压感与落盘一致", String(rt.hyOk));
    ok(rt.text === "你好 \"quoted\" \\ back", "含引号与反斜杠的文本转义正确", JSON.stringify(rt.text));
    ok(rt.imgHasDataUrl === false && rt.imgKey === "k1", "图片 dataUrl 被剥离、idbKey 保留（图片本体走 images store）", `dataUrl=${rt.imgHasDataUrl} key=${rt.imgKey}`);
    ok(rt.hasStale === false, "运行时字段 _thumbStale 不落盘", String(rt.hasStale));
    ok(rt.thumb > 200 && rt.grid === "lines" && rt.updated === 123456789, "缩略图/网格/updated 等板级字段原样保留", `thumb=${rt.thumb} grid=${rt.grid}`);
    ok(rt.groupKids === 1, "组内子对象正常序列化", String(rt.groupKids));

    /* ③ 真正落盘的那份 JSON 就是切片产出（走 saveAll → IndexedDB） */
    const disk = await win.evaluate(async () => {
      S.objs = window.__mkBoard(160).objs;
      S.boardName = "落盘校验"; bumpScene(); saveAll(true);
      await new Promise(r => setTimeout(r, 900));
      const recs = await idbAllRecs("boards");
      const rec = recs.find(x => x.json && x.json.indexOf("落盘校验") >= 0);
      if (!rec) return { none: true };
      const o = JSON.parse(rec.json);
      const mem = S.boards.find(x => x.id === S.boardId);
      return { objs: o.objs.length, memObjs: (mem.objs || []).length, same: JSON.stringify(o) === JSON.stringify(JSON.parse(await boardToJsonAsync(mem))) };
    });
    ok(!disk.none && disk.objs === disk.memObjs && disk.objs > 0, "IndexedDB 里落盘的 JSON 就是当前板内容（对象数一致）", disk.none ? "没读到记录" : `${disk.objs} vs ${disk.memObjs}`);
    ok(disk.same === true, "落盘内容与切片序列化产出内容完全一致", String(disk.same));

    /* ④ 切片是真的分片执行（不是偷偷同步跑完） */
    const yielding = await win.evaluate(async () => {
      const b = window.__mkBoard(600);
      let ticks = 0;
      const t = setInterval(() => ticks++, 0);
      await boardToJsonAsync(b);
      clearInterval(t);
      return ticks;
    });
    ok(yielding >= 3, "序列化过程中确实让出了主线程（1200 个对象期间至少跑了几次宏任务）", `${yielding} 次`);

    console.log(`\n  ${pass} PASS / ${fail} FAIL  (serialize)\n`);
    if (fail) process.exitCode = 1;
  } finally { try { proc.kill(); } catch (e) { } }
})();
