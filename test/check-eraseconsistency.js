/* 擦除一致性回归（1.4.84）
   —— 钉住用户报的那类缺陷：擦除（局部重绘）之后的画面必须逐块等于整帧重建，
      并且缩放 / 平移之后仍然一致（不能"擦完消失、缩放后又冒出来"）。

   ① 抬笔与擦除落在同一帧（finalizeDrawing 已 push、draw 还没跑）→ 新写的字不许丢。
      修复前实测每笔稳定丢 131 像素墨（_audit/erasecoalesce.js），修复后 0。
   ② 稳态擦一笔：局部重绘 vs 整帧重建，成块缺失必须为 0。
   ③ 擦完缩放：结果不改（缩放只换倍率，不改擦除几何）。
   ④ 擦完平移：结果不改。
   ⑤ 擦完撤销：回到擦前状态（局部重绘 vs 整帧重建一致）。
   ⑥ 一次粘贴大量对象后立刻擦：脏区涨过半屏必须自动退化成整帧重建（不许漏画）。
   用法：node verify/check-eraseconsistency.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9469;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-econ-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3500);

    const res = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      S.boards.push({ id: "econ-" + Date.now(), name: "擦除一致性", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(S.boards[S.boards.length - 1].id);
      await wait(500); goCanvas(); await wait(400);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.bg = "#ffffff"; S.grid = "none";
      const dpr = window.devicePixelRatio || 1;
      const out = {};

      const isInk = (d, i) => d[i + 3] > 40 && (d[i] + d[i + 1] + d[i + 2]) / 3 < 190;
      const grab = () => ctx.getImageData(0, 0, cv.width, cv.height);
      const inkBox = (im, b) => {
        const d = im.data, W = im.width, H = im.height;
        const x0 = Math.max(0, Math.floor((b.x * S.zoom + S.pan.x) * dpr) - 3);
        const y0 = Math.max(0, Math.floor((b.y * S.zoom + S.pan.y) * dpr) - 3);
        const x1 = Math.min(W, Math.ceil(((b.x + b.w) * S.zoom + S.pan.x) * dpr) + 3);
        const y1 = Math.min(H, Math.ceil(((b.y + b.h) * S.zoom + S.pan.y) * dpr) + 3);
        let n = 0;
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = (y * W + x) * 4; if (isInk(d, i)) n++; }
        return n;
      };
      /* 只统计"成块缺失"（≥40 像素的 4-连通域），把 AA 相位噪声滤掉 */
      const blocks = (A, B) => {
        const d1 = A.data, d2 = B.data, W = A.width, H = A.height;
        const miss = new Uint8Array(W * H);
        let any = 0;
        for (let p = 0, i = 0; p < W * H; p++, i += 4) if (!isInk(d1, i) && isInk(d2, i)) { miss[p] = 1; any++; }
        if (!any) return { blk: 0, total: 0, worst: 0 };
        const seen = new Uint8Array(W * H), stack = new Int32Array(W * H);
        let blk = 0, total = 0, worst = 0;
        for (let p = 0; p < W * H; p++) {
          if (!miss[p] || seen[p]) continue;
          let top = 0; stack[top++] = p; seen[p] = 1;
          let cnt = 0;
          while (top) {
            const q = stack[--top]; cnt++;
            const qx = q % W, qy = (q - qx) / W;
            if (qx > 0 && miss[q - 1] && !seen[q - 1]) { seen[q - 1] = 1; stack[top++] = q - 1; }
            if (qx < W - 1 && miss[q + 1] && !seen[q + 1]) { seen[q + 1] = 1; stack[top++] = q + 1; }
            if (qy > 0 && miss[q - W] && !seen[q - W]) { seen[q - W] = 1; stack[top++] = q - W; }
            if (qy < H - 1 && miss[q + W] && !seen[q + W]) { seen[q + W] = 1; stack[top++] = q + W; }
          }
          if (cnt >= 40) { blk++; total += cnt; if (cnt > worst) worst = cnt; }
        }
        return { blk, total, worst };
      };
      const mk = (cx, cy, n, w) => {
        const pts = [];
        for (let i = 0; i < n; i++) {
          const t = i / (n - 1);
          pts.push({ x: cx + t * 62, y: cy + Math.sin(t * Math.PI * 2.3) * 11, p: 0.30 + 0.20 * Math.abs(Math.sin(t * 4.1)) });
        }
        return { type: "stroke", points: pts, color: "#1f1f1f", width: w, opacity: 1, pressureMode: true, z: Date.now() + Math.random() };
      };
      const scene = () => {
        const a = [];
        for (let k = 0; k < 7; k++) for (let j = 0; j < 3; j++) a.push(mk(110 + k * 150, 180 + j * 52, 44, 1.2));
        return a;
      };
      const reset = async () => {
        /* 用 commit 建基线：场景要进历史栈，否则 ⑤ 的 undo 会撤到"空板"（历史里没有这一条） */
        commit(() => { S.objs = scene(); });
        S.zoom = 1; S.pan = { x: 0, y: 0 };
        _forceFull = true; drawNow(); await wait(180); drawNow();
      };
      const fullTruth = async () => { _forceFull = true; drawNow(); await wait(150); drawNow(); return grab(); };
      /* 真实 PointerEvent 擦除：会走 onEraserDown（历史快照 / 起擦收编 / 松手切分），
         撤销栈才是完整的。①~④⑥ 用直接调用是为了快，⑤ 必须走这条。 */
      const eraseReal = async (o, r) => {
        const p = o.points, a = Math.floor(p.length * 0.3), b = Math.floor(p.length * 0.7);
        const seg = []; for (let i = a; i <= b; i++) if (p[i]) seg.push({ x: p[i].x, y: p[i].y });
        const holderEl = cv.parentElement, rc = holderEl.getBoundingClientRect();
        const toClient = w => { const q = scrPt(w); return { x: rc.left + q.x, y: rc.top + q.y }; };
        const pe = (type, c, btns, pr) => new PointerEvent(type, {
          pointerId: 21, pointerType: "pen", isPrimary: true, bubbles: true, cancelable: true, composed: true,
          clientX: c.x, clientY: c.y, buttons: btns, pressure: pr, width: 1, height: 1,
        });
        setTool("eraser"); setEraserSize(r == null ? 5 : r);
        holderEl.dispatchEvent(pe("pointerdown", toClient(seg[0]), 1, 0.5));
        await wait(20);
        for (let i = 1; i < seg.length; i += 3) { holderEl.dispatchEvent(pe("pointermove", toClient(seg[i]), 1, 0.5)); await wait(16); }
        holderEl.dispatchEvent(pe("pointerup", toClient(seg[seg.length - 1]), 0, 0));
        await wait(180); drawNow(); await wait(100); drawNow();
      };
      const eraseOn = (o, r) => {
        const p = o.points, a = Math.floor(p.length * 0.3), b = Math.floor(p.length * 0.7);
        const seg = []; for (let i = a; i <= b; i++) if (p[i]) seg.push({ x: p[i].x, y: p[i].y });
        eraseLive(seg, r == null ? 5 : r, false);
        try { flushEraseCuts(); } catch (e) { }
        return seg;
      };

      /* ---- ① 同帧：抬笔（未 draw）→ 擦别处 ---- */
      await reset();
      {
        let lost = 0, lostMax = 0, dirtyCovers = 0;
        for (let t = 0; t < 3; t++) {
          const A = mk(110 + 4 * 150, 330 + t * 6, 44, 1.2);
          S.objs.push(A); bumpScene();              /* finalizeDrawing 的那一步，但不 draw */
          const ab = objBounds(A);
          eraseOn(S.objs[3 * 3 + 1], 5);            /* 擦第 4 个"字"（不在 A 的位置） */
          reqDraw(); await wait(30); drawNow(); await wait(60); drawNow();
          const g1 = grab();
          const a1 = inkBox(g1, ab);
          const dd = _lastDirtyD;
          if (dd && dd.wx <= ab.x && dd.wy <= ab.y && dd.wx + dd.ww >= ab.x + ab.w && dd.wy + dd.wh >= ab.y + ab.h) dirtyCovers++;
          const g2 = await fullTruth();
          const a2 = inkBox(g2, ab);
          const d = a2 - a1;
          lost += d; if (d > lostMax) lostMax = d;
        }
        out.c1 = { lost, lostMax, dirtyCovers };
      }

      /* ---- ② 稳态擦一笔 ---- */
      await reset();
      {
        eraseOn(S.objs[3 * 3 + 1], 5);
        reqDraw(); await wait(40); drawNow(); await wait(80); drawNow();
        const act = window.__wbAct;
        const A = grab();
        const B = await fullTruth();
        out.c2 = { act, ...blocks(A, B) };
      }

      /* ---- ③ 擦完缩放：结果不许变 ---- */
      await reset();
      {
        eraseOn(S.objs[3 * 3 + 1], 5);
        reqDraw(); await wait(40); drawNow(); await wait(80); drawNow();
        S.zoom = 1.45; reqDraw(); drawNow(); await wait(60);
        let t = performance.now();
        while ((_band || _zoomPending) && performance.now() - t < 8000) { drawNow(); await wait(50); }
        drawNow(); await wait(120);
        const A = grab();
        const B = await fullTruth();
        /* 再回到 1.0：擦除结果必须还在（不能"缩放一下擦痕就没了"） */
        const inkA = (() => { const d = A.data; let n = 0; for (let i = 0; i < d.length; i += 4) if (isInk(d, i)) n++; return n; })();
        out.c3 = { ...blocks(A, B), inkA };
      }

      /* ---- ④ 擦完平移 ---- */
      await reset();
      {
        eraseOn(S.objs[3 * 3 + 1], 5);
        reqDraw(); await wait(40); drawNow(); await wait(80); drawNow();
        S.pan.x += 70; S.pan.y += 45; reqDraw(); drawNow(); await wait(120); drawNow();
        const A = grab();
        const B = await fullTruth();
        out.c4 = { act: window.__wbAct, ...blocks(A, B) };
      }

      /* ---- ⑤ 擦完撤销 ---- */
      await reset();
      {
        const inkAll = (im) => { const d = im.data; let n = 0; for (let i = 0; i < d.length; i += 4) if (isInk(d, i)) n++; return n; };
        const before = inkAll(grab());
        await eraseReal(S.objs[3 * 3 + 1], 5);
        const erased = inkAll(grab());
        /* 一次擦除可能产生 1~2 条历史（拖动挖洞 + 松手切分），撤到墨量不再增长为止 */
        let steps = 0;
        for (let k = 0; k < 4; k++) {
          const prev = inkAll(grab());
          try { undo(); } catch (e) { }
          reqDraw(); await wait(60); drawNow(); await wait(90); drawNow();
          steps++;
          if (inkAll(grab()) <= prev + 2) break;
        }
        const A = grab();
        const B = await fullTruth();
        const blk = blocks(A, B);
        const after = inkAll(A);
        out.c5 = { ...blk, before, erased, after, steps, recovered: (after - erased) / Math.max(1, before - erased) };
      }

      /* ---- ⑥ 大批粘贴后立刻擦：脏区涨过半屏要自动退化 ---- */
      await reset();
      {
        for (let k = 0; k < 120; k++) S.objs.push(mk(60 + (k % 12) * 105, 470 + Math.floor(k / 12) * 30, 26, 1.2));
        bumpScene();
        eraseOn(S.objs[3 * 3 + 1], 5);
        reqDraw(); await wait(40); drawNow(); await wait(120); drawNow();
        const act = window.__wbAct;
        const A = grab();
        const B = await fullTruth();
        out.c6 = { act, ...blocks(A, B) };
      }
      return out;
    });

    console.log("\n① 同帧「写+擦」：新写的字不许丢");
    ok(res.c1.lost === 0, "3 轮共丢 0 像素墨", `lost=${res.c1.lost} maxPerRound=${res.c1.lostMax}`);
    ok(res.c1.dirtyCovers === 3, "擦除脏区覆盖了新笔画（growDirtyForNewObjs 生效）", `${res.c1.dirtyCovers}/3`);

    console.log("\n② 稳态擦除 = 整帧重建");
    ok(res.c2.blk === 0, "成块缺失为 0", `act=${res.c2.act} blk=${res.c2.blk} total=${res.c2.total}`);

    console.log("\n③ 擦完缩放：结果不变");
    ok(res.c3.blk === 0, "缩放后仍等于整帧重建", `blk=${res.c3.blk} total=${res.c3.total}`);
    ok(res.c3.inkA > 2000, "缩放后墨量仍在（擦痕没有整体消失）", `ink=${res.c3.inkA}`);

    console.log("\n④ 擦完平移：结果不变");
    ok(res.c4.blk === 0, "平移后仍等于整帧重建", `act=${res.c4.act} blk=${res.c4.blk} total=${res.c4.total}`);

    console.log("\n⑤ 擦完撤销：回到擦前");
    ok(res.c5.blk === 0, "撤销后仍等于整帧重建", `blk=${res.c5.blk} total=${res.c5.total}`);
    ok(res.c5.recovered > 0.85, "撤销把擦掉的墨恢复回来（≥85%）", `before=${res.c5.before} erased=${res.c5.erased} after=${res.c5.after} steps=${res.c5.steps}`);

    console.log("\n⑥ 大批粘贴后立刻擦");
    ok(res.c6.blk === 0, "不许漏画（脏区过大时自动整帧重建）", `act=${res.c6.act} blk=${res.c6.blk} total=${res.c6.total}`);

    console.log(`\n结果：${pass} / ${pass + fail} PASS / ${fail} FAIL`);
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})();
