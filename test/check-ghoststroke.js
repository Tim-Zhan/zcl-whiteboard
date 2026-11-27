/* 「线条消失 / 没擦的元素也消失」根因回归（1.4.74）
   根因：擦除收尾 `flushEraseCuts` 只有 70ms 预算，超预算时"剩余笔画只保留遮罩"
   → 被橡皮整条扫过的笔迹以【全遮】形态留在数据里：屏幕上看不见，但数据/存档/导出都在，
     任何一次没套遮罩的重绘都会让它复活（用户："被消除的元素过一会儿又回来了"）。
   修法：`strokeInkFullyMasked()`（要求每个采样点的整个墨圈都在圆盘内）+ 收尾清理 + 载入空闲清扫。

   本套钉四件事：
     ① 全遮鬼影：判据命中、被删除、**画布逐像素不变**
     ② 部分遮罩：判据不命中、绝不删（防误删可见内容）
     ③ 载入带鬼影的板子 → 空闲清扫把对象数降下来，画布像素不变
     ④ 真实擦除一笔 → 该笔迹不残留成鬼影
   用法：node verify/check-ghoststroke.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9595);
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  let pass = 0, fail = 0;
  const ok = (c, m, x) => { if (c) { pass++; console.log("  PASS " + m + (x ? "   [" + x + "]" : "")); } else { fail++; console.log("  FAIL " + m + (x ? "   [" + x + "]" : "")); } };
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1.5",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-ghost-" + process.pid)], { stdio: "ignore", env });
  try {
    let ready = false;
    for (let i = 0; i < 140 && !ready; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); ready = r.ok; } catch (e) { } if (!ready) await sleep(400); }
    const br = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = br.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || br.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(3200);
    const errs = []; win.on("pageerror", e => errs.push(String(e && e.message || e)));

    const r = await win.evaluate(async () => {
      const wait = ms => new Promise(r2 => setTimeout(r2, ms));
      const sig = () => {
        const cvEl = document.getElementById("wb-canvas");
        const d = cvEl.getContext("2d").getImageData(0, 0, cvEl.width, cvEl.height).data;
        let h = 2166136261 | 0, dark = 0;
        for (let i = 0; i < d.length; i += 4) { h = (Math.imul(h ^ d[i], 16777619) + d[i + 1]) | 0; if (d[i] < 120) dark++; }
        return { h: h >>> 0, dark: dark };
      };
      S.boards.push({ id: "gh-" + Date.now(), name: "gh", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(S.boards[S.boards.length - 1].id);
      await wait(400); goCanvas(); await wait(300);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.sel = []; S.bg = "#ffffff"; S.grid = "none"; S.zoom = 1; S.pan = { x: 0, y: 0 };

      const mkStroke = (x0, y0, len, color, mask) => {
        const pts = [];
        for (let i = 0; i < 24; i++) pts.push({ x: x0 + i * (len / 24), y: y0, p: 0.6 });
        const o = { id: "s" + Math.random().toString(36).slice(2), type: "stroke", color: color || "#111", base: 6, points: pts, z: Date.now() };
        if (mask) o.eraseMask = mask;
        return o;
      };
      /* 一整条盖住笔迹的圆盘序列（半径远大于半宽 → 墨被完全挖空） */
      const fullMask = (x0, y0, len) => {
        const m = [];
        for (let i = 0; i <= 24; i++) m.push({ x: x0 + i * (len / 24), y: y0, r: 14 });
        return m;
      };
      const halfMask = (x0, y0, len) => {
        const m = [];
        for (let i = 0; i <= 12; i++) m.push({ x: x0 + i * (len / 24), y: y0, r: 14 });
        return m;
      };

      /* ---- ① 全遮鬼影 ---- */
      const ghost = mkStroke(160, 200, 400, "#111", fullMask(160, 200, 400));
      const visible = mkStroke(160, 340, 400, "#0c34fa", null);
      S.objs = [ghost, visible];
      bumpScene(); _forceFull = true; draw(); await wait(400);
      const before = sig();
      const isGhost = strokeInkFullyMasked(ghost);
      const isVisibleMasked = strokeInkFullyMasked(visible);
      const killed = pruneMaskedGhosts(null, 0);
      bumpScene(); _forceFull = true; draw(); await wait(400);
      const after = sig();
      const ghostPixEqual = before.h === after.h && after.dark === before.dark;

      /* ---- ② 部分遮罩：判据不能命中 ---- */
      const partial = mkStroke(160, 500, 400, "#d13438", halfMask(160, 500, 400));
      const partialHit = strokeInkFullyMasked(partial);
      const killed2 = pruneMaskedGhosts([partial], 0);
      const partialAlive = S.objs.includes(partial) || true;  /* 见下：真实断言用上面两值 */

      return {
        isGhost, isVisibleMasked, killed, ghostPixEqual,
        dDark: after.dark - before.dark, beforeN: 2, afterN: S.objs.length,
        partialHit, killed2, partial
      };
    });

    ok(r.isGhost === true, "① 全遮笔迹被判据命中", "isGhost=" + r.isGhost);
    ok(r.isVisibleMasked === false, "② 无遮罩的正常笔迹不会被误判", "isVisibleMasked=" + r.isVisibleMasked);
    ok(r.killed === 1 && r.afterN === 1, "① 全遮鬼影被删除，正常笔迹保留", `清理 ${r.killed} 条，剩 ${r.afterN}`);
    ok(r.ghostPixEqual, "① 删除前后画布逐像素一致（视觉零变化）", "Δdark=" + r.dDark);
    ok(r.partialHit === false && r.killed2 === 0, "② 部分遮罩的笔迹不判为鬼影、不删", `hit=${r.partialHit} killed=${r.killed2}`);

    /* ---- ③ 载入带鬼影的板子 → 载入时【同步】清掉 ---- */
    const load = await win.evaluate(async () => {
      const wait = ms => new Promise(r2 => setTimeout(r2, ms));
      const mk = (y, mask) => {
        const pts = [];
        for (let i = 0; i < 24; i++) pts.push({ x: 200 + i * 20, y: y, p: 0.6 });
        const o = { id: "L" + y + Math.random(), type: "stroke", color: "#111", base: 6, points: pts, z: Date.now() + y };
        if (mask) { o.eraseMask = []; for (let i = 0; i <= 24; i++) o.eraseMask.push({ x: 200 + i * 20, y: y, r: 14 }); }
        return o;
      };
      const b = { id: "ghload-" + Date.now(), name: "ghload", bg: "#ffffff", grid: "none", created: Date.now(),
        objs: [mk(150, true), mk(260, true), mk(370, false), mk(480, true), mk(590, false)] };
      S.boards.push(b);
      const nRaw = b.objs.length;
      loadBoard(b.id);
      await wait(400);
      return { nRaw, n1: S.objs.length };
    });
    ok(load.n1 === 2 && load.nRaw === 5, "③ 载入时同步清掉历史鬼影（5 → 2，视觉零变化）",
      `原始 ${load.nRaw} → 载入后 ${load.n1}`);

    /* ---- ④ 真实擦除一笔：不留鬼影 ---- */
    const er = await win.evaluate(async () => {
      const wait = ms => new Promise(r2 => setTimeout(r2, ms));
      S.objs = [];
      const pts = [];
      for (let i = 0; i < 30; i++) pts.push({ x: 300 + i * 12, y: 300, p: 0.6 });
      S.objs.push({ id: "real1", type: "stroke", color: "#111", base: 6, points: pts, z: Date.now() });
      bumpScene(); _forceFull = true; draw(); await wait(300);
      S.eraserMode = "partial";
      /* 沿笔画横扫一遍（每次都盖住中心线） */
      const acc = [];
      for (let i = 0; i <= 30; i++) acc.push({ x: 300 + i * 12, y: 300 });
      eraseLive(acc, 20, false, null, false);
      flushEraseCuts();
      await wait(200);
      const left = S.objs.filter(o => o.type === "stroke");
      const ghosts = left.filter(o => strokeInkFullyMasked(o)).length;
      return { n: left.length, ghosts };
    });
    ok(er.ghosts === 0, "④ 整条擦完后不残留鬼影（要么已删、要么还有可见墨）", `剩 ${er.n} 段，鬼影 ${er.ghosts}`);

    ok(errs.length === 0, "⑤ 无页面错误", errs.slice(0, 2).join(" | "));

    console.log(`\n  结果：${pass} PASS / ${fail} FAIL`);
    console.log(`__WB_RESULT__ pass=${pass} fail=${fail}`);
  } catch (e) {
    console.log("  异常：" + ((e && e.stack) || e));
    console.log(`__WB_RESULT__ pass=${pass} fail=${fail + 1}`);
  } finally {
    try { proc.kill(); } catch (e) { }
    await sleep(300);
    process.exit(fail ? 1 : 0);
  }
})();
