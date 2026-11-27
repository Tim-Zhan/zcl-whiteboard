/* check-exportbox.js —— 1.4.28：导出包围盒只算"看得见"的内容（像素对齐）
   用户原话：「我在菜单里点导出的时候，它的这个包围盒是怎么算的？会不会把那些透明的
   那些东西也给算进去啊？如果算的话给我去掉，我需要像素对齐，不要给我搞出一堆留白。」
   旧实现 boundsAll() 直接遍历 S.objs 的 objBounds 并集，pad 固定 20：
     · 被橡皮整条擦空的笔画（对象还在，eraseMask 已挖空）→ 包围盒一点没小
     · opacity=0 的对象
     · 清空后残留的空文本框（o.tw 还是历史最大宽度）
     · children 全不可见的空组
   本套验证：
     ① 被整条擦空的远处笔画不参与（包围盒 = 内容 + 2px）
     ② opacity=0 的远处对象不参与
     ③ 空文本 / 残留 tw 都按实测字形算（不被 tw=2000 撑成横带）
     ④ 只剩空壳的组不参与
     ⑤ 边界是整数（像素对齐），四周留白正好 2px
     ⑥ 全部对象都不可见 → 回退 800×600 兜底（不返回非法矩形）
     ⑦ PNG 实际像素 = 包围盒（res=0 原始比例）
     ⑧ SVG 的 width/height/viewBox/背景 rect 完全重合（旧版背景四周多 5px）
   用法：node verify/check-exportbox.js */
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9677;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

const RESET = `
  S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 };
  S.grid = "none"; S.bg = "#ffffff"; S.expCrop = null;
  const mkShape = (x, y, w, h, c, extra) => Object.assign(
    { type: "shape", kind: "rect", x, y, w, h, color: c, width: 2, fill: c, lineStyle: 0, opacity: 1, rotation: 0, z: 1 }, extra || {});
  const mkGhost = (x, y) => {
    const pts = []; for (let i = 0; i < 21; i++) pts.push({ x: x + i * 20, y: y + i * 10, p: 0.5, t: i });
    const g = { type: "stroke", points: pts, color: "#1f1f1f", width: 4, opacity: 1, pressureMode: false, z: 9 };
    g.eraseMask = pts.map(p => ({ x: p.x, y: p.y, r: 70 }));
    return g;
  };
`;

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-expbox-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);
    await win.evaluate(`goCanvas(); new Promise(r=>setTimeout(r,300));`);

    /* ---------- ① 被整条擦空的远处笔画 ---------- */
    const c1 = await win.evaluate(new Function(`
      ${RESET}
      S.objs.push(mkShape(100, 100, 80, 60, "#ff3b30", { z: 1 }), mkGhost(900, 700));
      const gb = objBounds(S.objs[1]);
      return { b: boundsAll(), gb, vis: objVisible(S.objs[1]) };
    `));
    ok(c1.vis === false, "① 被橡皮整条挖空的笔画判定为不可见", "objVisible=" + c1.vis);
    ok(c1.b.x === 98 && c1.b.y === 98 && c1.b.w === 84 && c1.b.h === 64,
      "① 远处空笔画不再撑大包围盒（内容 80×60 + 2px = 84×64）",
      JSON.stringify(c1.b) + "；空笔画包围盒 " + Math.round(c1.gb.w) + "×" + Math.round(c1.gb.h));

    /* ---------- ② opacity=0 的远处对象 ---------- */
    const c2 = await win.evaluate(new Function(`
      ${RESET}
      S.objs.push(mkShape(100, 100, 80, 60, "#0a84ff", { z: 1 }),
                  mkShape(2000, 1500, 400, 300, "#0a84ff", { z: 2, opacity: 0 }));
      return { b: boundsAll(), vis: objVisible(S.objs[1]) };
    `));
    ok(c2.vis === false && c2.b.w === 84 && c2.b.h === 64,
      "② opacity=0 的对象被剔除，包围盒只剩可见内容", JSON.stringify(c2.b));

    /* ---------- ③ 空文本 / 残留 tw ---------- */
    const c3 = await win.evaluate(new Function(`
      ${RESET}
      S.objs.push(mkShape(100, 100, 80, 60, "#34c759", { z: 1 }));
      const empty = { type: "text", x: 1500, y: 1200, text: "", fontSize: 18, fontFamily: "Segoe UI",
        fontWeight: "400", color: "#111", opacity: 1, z: 2, tw: 2000 };
      const wide = { type: "text", x: 300, y: 300, text: "Hi", fontSize: 18, fontFamily: "Segoe UI",
        fontWeight: "400", color: "#111", opacity: 1, z: 3, tw: 2000 };
      S.objs.push(empty);
      const onlyVisible = boundsAll();
      S.objs.push(wide);
      const withText = boundsAll();
      return { emptyVis: objVisible(empty), onlyVisible, withText, tw: wide.tw };
    `));
    ok(c3.emptyVis === false, "③ 空文本框不参与包围盒");
    ok(c3.onlyVisible.w === 84 && c3.onlyVisible.h === 64, "③ 空文本没把图撑大", JSON.stringify(c3.onlyVisible));
    ok(c3.withText.w < 250 && c3.tw === 2000,
      "③ 文本按实测字形算（tw 残留 2000 也不撑宽）", "w=" + c3.withText.w + " tw=" + c3.tw);

    /* ---------- ④ 只剩空壳的组 ---------- */
    const c4 = await win.evaluate(new Function(`
      ${RESET}
      const grp = { type: "group", x: 0, y: 0, z: 1, children: [
        mkShape(3000, 3000, 500, 400, "#000", { opacity: 0 }),
        { type: "text", x: 3200, y: 3200, text: "  ", fontSize: 18, color: "#000", opacity: 1, z: 2 },
      ]};
      S.objs.push(mkShape(100, 100, 80, 60, "#ff9500", { z: 0 }), grp);
      return { b: boundsAll(), gvis: objVisible(grp), gb: objVBounds(grp) };
    `));
    ok(c4.gvis === false && c4.gb === null, "④ children 全不可见的组不算可见", "vis=" + c4.gvis);
    ok(c4.b.w === 84 && c4.b.h === 64, "④ 空组没有把包围盒撑到 3000 开外", JSON.stringify(c4.b));

    /* ---------- ⑤ 整像素 & 留白正好 2px ---------- */
    const c5 = await win.evaluate(new Function(`
      ${RESET}
      S.objs.push(mkShape(100.4, 100.6, 80.3, 60.2, "#5856d6", { z: 1 }));
      const b = boundsAll();
      return { b, ints: [b.x, b.y, b.w, b.h].every(v => Number.isInteger(v)),
        padL: 100.4 - b.x, padT: 100.6 - b.y,
        padR: (b.x + b.w) - (100.4 + 80.3), padB: (b.y + b.h) - (100.6 + 60.2) };
    `));
    ok(c5.ints, "⑤ 包围盒四个分量都是整数（像素对齐）", JSON.stringify(c5.b));
    ok(c5.padL >= 1 && c5.padL <= 3 && c5.padR >= 1 && c5.padR <= 3
      && c5.padT >= 1 && c5.padT <= 3 && c5.padB >= 1 && c5.padB <= 3,
      "⑤ 四周留白 1~3px（不再固定 20px）",
      "L" + c5.padL.toFixed(1) + " R" + c5.padR.toFixed(1) + " T" + c5.padT.toFixed(1) + " B" + c5.padB.toFixed(1));

    /* ---------- ⑥ 全不可见 → 兜底 ---------- */
    const c6 = await win.evaluate(new Function(`
      ${RESET}
      S.objs.push(mkGhost(900, 700), mkShape(2000, 1800, 100, 100, "#000", { opacity: 0 }));
      return { b: boundsAll(), anyVis: S.objs.some(o => objVisible(o)) };
    `));
    ok(c6.anyVis === false && c6.b.w === 800 && c6.b.h === 600,
      "⑥ 一个可见对象都没有时回退 800×600（不返回非法矩形）", JSON.stringify(c6.b));

    /* ---------- ⑦ PNG 实际像素 = 包围盒 ---------- */
    const c7 = await win.evaluate(new Function(`
      ${RESET}
      S.objs.push(mkShape(100, 100, 80, 60, "#ff3b30", { z: 1 }), mkGhost(900, 700));
      const b = boundsAll();
      const c = renderPNGCanvas(null, 0);
      return { b, W: c.width, H: c.height };
    `));
    ok(c7.W === c7.b.w && c7.H === c7.b.h,
      "⑦ 导出 PNG 的像素尺寸 = 包围盒（res=0 原始比例）", c7.W + "×" + c7.H + " vs " + c7.b.w + "×" + c7.b.h);

    /* ---------- ⑧ SVG 与 viewBox 完全重合 ---------- */
    const c8 = await win.evaluate(new Function(`
      ${RESET}
      S.objs.push(mkShape(100, 100, 80, 60, "#34c759", { z: 1 }));
      const b = boundsAll();
      const svg = buildSVG();
      const head = svg.slice(0, svg.indexOf(">") + 1);
      const bg = (svg.match(/<rect[^>]*data-wb-bg="1"[^>]*>/) || [""])[0];
      const num = (s, k) => { const m = s.match(new RegExp(k + '="(-?[\\\\d.]+)"')); return m ? +m[1] : NaN; };
      return { b, head, bg,
        sw: num(head, "width"), sh: num(head, "height"),
        vx: num(head, "viewBox"), rx: num(bg, "x"), rw: num(bg, "width") };
    `));
    ok(c8.sw === c8.b.w && c8.sh === c8.b.h,
      "⑧ SVG 的 width/height = 包围盒宽高", c8.sw + "×" + c8.sh + " vs " + c8.b.w + "×" + c8.b.h);
    ok(c8.rx === c8.b.x && c8.rw === c8.b.w,
      "⑧ 背景矩形与 viewBox 重合（旧版四周多 5px）", "rect x=" + c8.rx + " w=" + c8.rw + " / bbox x=" + c8.b.x + " w=" + c8.b.w);

    console.log(`\n${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})();
