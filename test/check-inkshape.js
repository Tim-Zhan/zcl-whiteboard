/* 本地几何识别回归（1.4.74）
   本轮的核心目标是"形状笔松手即变"，做法是让常见形状走**本地几何**（0.1ms），
   只把"说不准"的交给官方 InkAnalyzer（池化后仍要 240ms）。要钉死的是四类性质：

     ① 准确率：圆/椭圆/矩形/三角/菱形 必须与官方引擎同结论（否则用户会看到"画圆变方"）；
     ② 不瞎猜：五边形/螺旋/涂鸦这类本地不认的，必须返回 null 交给引擎，不许硬套一个形状；
     ③ 方向：开放笔画（直线/折线）**不许转成 shape**（我们的 shapePath 里 line/arrow
        画不出斜向），只把墨迹拉直/简化 —— 而且拉直后方向必须与原笔迹一致；
     ④ 真的省了：形状笔画一个圆，官方引擎调用次数增量必须 = 0；
        反向对照（关掉快路径）时增量必须 = 1，证明快路径确实在生效。

   用法：node verify/check-inkshape.js
   环境：APP_DIR 可指向装机目录；PORT 可换端口。 */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9602);
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  let pass = 0, fail = 0;
  const ok = (c, m, x) => { if (c) { pass++; console.log("  PASS " + m + (x ? "   [" + x + "]" : "")); } else { fail++; console.log("  FAIL " + m + (x ? "   [" + x + "]" : "")); } };
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1.5",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-inkshape-" + process.pid)], { stdio: "ignore", env });
  try {
    let ready = false;
    for (let i = 0; i < 140 && !ready; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); ready = r.ok; } catch (e) { } if (!ready) await sleep(400); }
    if (!ready) throw new Error("CDP 未就绪");
    const br = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = br.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(3200);
    const errs = []; win.on("pageerror", e => errs.push(String((e && e.message) || e)));

    /* ---------- 建一块干净板子 ---------- */
    const init = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const id = "fs-" + Date.now();
      S.boards.push({ id: id, name: "fastshape", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(id);
      await wait(500);
      goCanvas(); await wait(200);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.sel = []; S.objs = []; S.bg = "#ffffff"; S.grid = "none";
      S.zoom = 1; S.pan = { x: 0, y: 0 };
      bumpScene(); _forceFull = true; draw(); await wait(150);
      if (window.inkBridge && window.inkBridge.reset) await window.inkBridge.reset();
      return { hasFast: typeof window.__fastShapeOf === "function", hasBridge: !!window.inkBridge };
    });
    console.log("  环境：fastShapeOf=" + init.hasFast + "  inkBridge=" + init.hasBridge);
    ok(init.hasFast, "① 快路径函数已注入（window.__fastShapeOf）");

    /* ---------- 语料 + 双引擎对照 ---------- */
    const res = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const J = (pts, amp) => pts.map(q => ({ x: q.x + (Math.random() * 2 - 1) * amp, y: q.y + (Math.random() * 2 - 1) * amp, p: 0.62 }));
      const mk = (fn, N, close) => {
        const a = [];
        for (let i = 0; i <= N; i++) {
          const t = i / N;
          const q = fn(close ? t % 1 : t, t);
          a.push({ x: q.x, y: q.y, p: 0.62 });
        }
        return a;
      };
      const circleP = (cx, cy, r) => (t) => ({ x: cx + r * Math.cos(t * Math.PI * 2), y: cy + r * Math.sin(t * Math.PI * 2) });
      const ellipseP = (cx, cy, rx, ry) => (t) => ({ x: cx + rx * Math.cos(t * Math.PI * 2), y: cy + ry * Math.sin(t * Math.PI * 2) });
      /* 矩形：沿周长走一圈（起点在左上角，顺时针） */
      const rectP = (x, y, w, h) => (t) => {
        const p = t * 4;
        if (p < 1) return { x: x + w * p, y: y };
        if (p < 2) return { x: x + w, y: y + h * (p - 1) };
        if (p < 3) return { x: x + w * (1 - (p - 2)), y: y + h };
        return { x: x, y: y + h * (1 - (p - 3)) };
      };
      const triP = (cx, cy, r) => (t) => {
        const a = t * Math.PI * 2 - Math.PI / 2;
        const k = Math.floor(t * 3), f = (t * 3) % 1;
        const pt = (i) => { const ang = -Math.PI / 2 + i * (Math.PI * 2 / 3); return { x: cx + r * Math.cos(ang), y: cy + r * Math.sin(ang) }; };
        const p0 = pt(k % 3), p1 = pt((k + 1) % 3);
        return { x: p0.x + (p1.x - p0.x) * f, y: p0.y + (p1.y - p0.y) * f };
      };
      const diaP = (cx, cy, r) => (t) => {
        const k = Math.floor(t * 4), f = (t * 4) % 1;
        const pt = (i) => { const ang = -Math.PI / 2 + i * (Math.PI / 2); return { x: cx + r * Math.cos(ang), y: cy + r * Math.sin(ang) }; };
        const p0 = pt(k % 4), p1 = pt((k + 1) % 4);
        return { x: p0.x + (p1.x - p0.x) * f, y: p0.y + (p1.y - p0.y) * f };
      };
      const pentP = (cx, cy, r) => (t) => {
        const k = Math.floor(t * 5), f = (t * 5) % 1;
        const pt = (i) => { const ang = -Math.PI / 2 + i * (Math.PI * 2 / 5); return { x: cx + r * Math.cos(ang), y: cy + r * Math.sin(ang) }; };
        const p0 = pt(k % 5), p1 = pt((k + 1) % 5);
        return { x: p0.x + (p1.x - p0.x) * f, y: p0.y + (p1.y - p0.y) * f };
      };

      const samples = [
        { id: "circle", kind: "circle", pts: J(mk(circleP(300, 300, 90), 72, true), 1.6) },
        { id: "ellipse", kind: "ellipse", pts: J(mk(ellipseP(600, 300, 130, 70), 72, true), 1.6) },
        { id: "rect", kind: "rect", pts: J(mk(rectP(200, 500, 220, 130), 88, true), 1.6) },
        { id: "triangle", kind: "triangle", pts: J(mk(triP(600, 560, 100), 66, true), 1.6) },
        { id: "diamond", kind: "diamond", pts: J(mk(diaP(900, 320, 95), 66, true), 1.6) },
        { id: "lineDiag", kind: "open", pts: J([{ x: 200, y: 800 }, { x: 520, y: 640 }].reduce((a, q, i, arr) => {
            if (i === 0) return a;
            const p0 = arr[i - 1];
            for (let k = 1; k <= 30; k++) a.push({ x: p0.x + (q.x - p0.x) * k / 30, y: p0.y + (q.y - p0.y) * k / 30 });
            return a;
          }, [{ x: 200, y: 800 }]), 1.2) },
        { id: "lineHoriz", kind: "open", pts: J((() => { const a = []; for (let i = 0; i <= 40; i++) a.push({ x: 200 + i * 12, y: 900 }); return a; })(), 1.2) },
        { id: "polyL", kind: "open", pts: J((() => {
            const a = []; const cor = [{ x: 800, y: 760 }, { x: 800, y: 900 }, { x: 1000, y: 900 }];
            for (let s = 0; s < 2; s++) { const p0 = cor[s], p1 = cor[s + 1]; for (let k = 0; k < 24; k++) a.push({ x: p0.x + (p1.x - p0.x) * k / 24, y: p0.y + (p1.y - p0.y) * k / 24 }); }
            a.push(cor[2]); return a;
          })(), 1.4) },
        { id: "pentagon", kind: "poly5", pts: J(mk(pentP(1100, 560, 95), 66, true), 1.6) },
        { id: "spiral", kind: "spiral", pts: J((() => {
            const a = []; for (let i = 0; i <= 160; i++) { const t = i / 160, ang = t * Math.PI * 6, r = 12 + t * 100; a.push({ x: 1150 + r * Math.cos(ang), y: 820 + r * Math.sin(ang) }); } return a;
          })(), 1.4) },
        { id: "scribble", kind: "scribble", pts: J((() => {
            const a = []; for (let i = 0; i <= 200; i++) { const t = i / 200; a.push({ x: 300 + t * 380, y: 1000 + Math.sin(t * 40) * 26 + Math.sin(t * 11) * 14 }); } return a;
          })(), 1.4) }
      ];

      /* 本地识别（计时，取 p50） */
      const local = [];
      const t0 = performance.now();
      for (const sp of samples) {
        const b = objBounds({ type: "stroke", points: sp.pts });
        const tt = performance.now();
        const r = window.__fastShapeOf(sp.pts, b) || null;
        const ms = performance.now() - tt;
        local.push({ id: sp.id, want: sp.kind, act: r ? r.act : null, kind: r ? r.kind || null : null, conf: r ? r.conf : 0, ms: ms, box: [Math.round(b.w), Math.round(b.h)], dbg: r && r.dbg ? r.dbg : null });
      }
      const totalMs = performance.now() - t0;

      /* 官方引擎（同一批样本，逐个调用；带缓存的话第二次会 0ms，这里每个都不同） */
      const eng = [];
      for (const sp of samples) {
        let k = null, ms = 0;
        try {
          const r = await inkEngineCall({ strokes: [sp.pts.map(p => [p.x, p.y, 0, p.p == null ? 0.5 : p.p])] });
          ms = r && r.ms || 0;
          if (r && r.shapes && r.shapes.length) k = r.shapes[0].kind;
        } catch (e) { }
        eng.push({ id: sp.id, kind: k, ms: ms });
      }
      const stats = window.inkBridge && window.inkBridge.stats ? await window.inkBridge.stats() : null;
      return { local: local, eng: eng, totalMs: totalMs, stats: stats };
    });

    const L = {}; res.local.forEach(x => L[x.id] = x);
    const E = {}; res.eng.forEach(x => E[x.id] = x);
    console.log("  本地识别：" + res.local.map(x => `${x.id}=${x.act || "-"}${x.kind ? "/" + x.kind : ""}(${x.conf})`).join("  "));
    console.log("  官方引擎：" + res.eng.map(x => `${x.id}=${x.kind || "无"}`).join("  "));
    const p50 = (() => { const a = res.local.map(x => x.ms).sort((x, y) => x - y); return a[Math.floor(a.length / 2)]; })();
    console.log(`  本地耗时：p50=${p50.toFixed(3)}ms 合计=${res.totalMs.toFixed(1)}ms（${res.local.length} 个样本）`);
    console.log("  引擎统计：" + JSON.stringify(res.stats));

    /* ② 准确率：**以"我们画的是什么"为真值**，不以引擎为准。
       引擎自己也会看走眼（同一批抖动三角形它时而 EquilateralTriangle、时而什么都不给），
       而且它的识别质量不在本轮修复范围。所以拆成两条：
         · 本地 vs 真值：必须 5/5 —— 这是我们自己的承诺；
         · 引擎给出结论时，不允许与本地冲突（两套引擎说法不一致，用户一定会撞见）。 */
    const map = {
      Circle: "circle", Ellipse: "ellipse", Rectangle: "rect", Square: "rect",
      Triangle: "triangle", EquilateralTriangle: "triangle", IsoscelesTriangle: "triangle", RightTriangle: "triangle",
      Diamond: "diamond", Quadrilateral: "quad", Trapezoid: "quad", Parallelogram: "quad",
      Pentagon: "pentagon", Hexagon: "hexagon", BlockArrow: "arrow"
    };
    let localHit = 0, engHit = 0, conflict = 0;
    for (const id of ["circle", "ellipse", "rect", "triangle", "diamond"]) {
      const lk = (L[id] && L[id].kind) || null;
      const ek = map[(E[id] && E[id].kind) || ""] || null;
      const dv = L[id] && L[id].dbg ? JSON.stringify(L[id].dbg.dev) + " ratio=" + L[id].dbg.ratio.toFixed(3) : "";
      if (lk === id) localHit++; else console.log(`    本地错判：${id} → ${lk}  ${dv}`);
      if (ek === id) engHit++;
      if (lk && ek && lk !== ek) { conflict++; console.log(`    本地与引擎冲突：${id} 本地=${lk} 引擎=${ek}`); }
    }
    ok(localHit === 5, "② 本地识别五类闭合形状全对（以真值为准，5/5）", `p50=${p50.toFixed(3)}ms`);
    ok(conflict === 0, "② 本地与官方引擎无结论冲突", `冲突 ${conflict} 处；引擎自评 ${engHit}/5`);
    console.log(`    官方引擎自评：${engHit}/5（只作记录，不参与判定）`);

    /* ③ 不瞎猜 */
    ok(!L.pentagon.act, "③ 五边形：本地返回 null（不硬套形状，交给官方引擎）", "act=" + L.pentagon.act);
    ok(!L.spiral.act, "③ 螺旋：本地返回 null", "act=" + L.spiral.act);
    ok(!L.scribble.act, "③ 涂鸦（波浪涂改）：本地返回 null", "act=" + L.scribble.act);

    /* ④ 开放笔画：只拉直/简化，不转 shape */
    ok(L.lineDiag.act === "straighten" || L.lineDiag.act === "simplify", "④ 斜线：本地判为直线（act=straighten）", "act=" + L.lineDiag.act);
    ok(L.lineHoriz.act === "straighten", "④ 水平线：本地判为直线", "act=" + L.lineHoriz.act);
    ok(L.polyL.act === "simplify" || L.polyL.act === "straighten", "④ L 形折线：本地给简化点（act=simplify）", "act=" + L.polyL.act);
    ok(!L.lineDiag.kind && !L.polyL.kind, "④ 开放笔画不产出 shape（避免 line 形状画反方向）");

    /* ⑤ 性能 */
    ok(p50 < 1.0, "⑤ 本地识别 p50 < 1ms", p50.toFixed(3) + "ms");

    /* ---------- ⑥ 端到端：形状笔真的绕过引擎 ---------- */
    const e2e = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const before = await window.inkBridge.stats();
      /* 造一笔"圆"（带抖动），塞进板子，然后走真实的 attemptAutoShape */
      const pts = [];
      for (let i = 0; i <= 80; i++) {
        const t = i / 80 * Math.PI * 2;
        pts.push({ x: 400 + 100 * Math.cos(t) + (Math.random() * 2 - 1) * 1.5, y: 400 + 100 * Math.sin(t) + (Math.random() * 2 - 1) * 1.5, p: 0.62 });
      }
      const o = { id: "e2e-" + Math.random(), type: "stroke", color: "#1f1f1f", width: 3, points: pts, z: Date.now(), pressureMode: true };
      S.objs.push(o);
      const t0 = performance.now();
      const hit = await attemptAutoShape(o);
      const ms = performance.now() - t0;
      const after = await window.inkBridge.stats();
      const obj = S.objs.find(x => x && (x.type === "shape" && Math.abs(x.x - 300) < 40)) || S.objs[S.objs.length - 1];

      /* 反向对照：关掉快路径，同样的笔画必须落到引擎 */
      window.__NO_FASTSHAPE = 1;
      const pts2 = pts.map(p => ({ x: p.x + 3, y: p.y + 3, p: p.p }));
      const o2 = { id: "e2e2-" + Math.random(), type: "stroke", color: "#1f1f1f", width: 3, points: pts2, z: Date.now() + 1, pressureMode: true };
      S.objs.push(o2);
      const t1 = performance.now();
      const hit2 = await attemptAutoShape(o2);
      const ms2 = performance.now() - t1;
      const after2 = await window.inkBridge.stats();
      window.__NO_FASTSHAPE = 0;
      return {
        hit: hit, ms: Math.round(ms), objKind: obj && obj.kind, objType: obj && obj.type,
        calls0: before.calls, calls1: after.calls, calls2: after2.calls,
        hit2: hit2, ms2: Math.round(ms2),
        poolHits: after2.poolHits, cold: after2.coldStarts, cache: after2.cacheHits, fails: after2.fails
      };
    });
    console.log("  端到端：" + JSON.stringify(e2e));
    ok(e2e.hit && e2e.objType === "shape" && e2e.objKind === "circle", "⑥ 形状笔：一笔手绘圆 → 变成 circle 形状", `type=${e2e.objType} kind=${e2e.objKind}`);
    ok(e2e.calls1 === e2e.calls0, "⑥ 快路径命中时【官方引擎调用次数不增加】", `${e2e.calls0} → ${e2e.calls1}`);
    ok(e2e.ms < 60, "⑥ 端到端耗时 < 60ms（原来恒为 240~370ms）", e2e.ms + "ms");
    ok(e2e.calls2 === e2e.calls1 + 1, "⑥ 反向对照：关掉快路径后确实落到引擎（调用 +1）", `${e2e.calls1} → ${e2e.calls2}，落引擎耗时 ${e2e.ms2}ms`);

    /* ---------- ⑦ 进程池 / 缓存 ---------- */
    /* 池化必须"同负载 A/B"才算数：光机实测冷 395ms / 池 261ms，
       但应用里跑着 Playwright，绝对值会整体上移 —— 所以比的是【同一轮测试内】的差。 */
    const pool = await win.evaluate(async () => {
      const wait = ms => new Promise(r2 => setTimeout(r2, ms));
      const body = (cx) => {
        const pts = [];
        for (let i = 0; i <= 60; i++) { const t = i / 60 * Math.PI * 2; pts.push([cx + 70 * Math.cos(t), 500 + 70 * Math.sin(t), i * 5, 0.6]); }
        return JSON.stringify({ strokes: [pts] });
      };
      const call = async (bd) => { const r = await window.inkBridge.analyze(bd); return { ms: r.ms, err: r.error || null, cached: !!r.cached }; };
      await window.inkBridge.reset();

      /* A：清空池 → 每次都新起进程（现状基线） */
      await window.inkBridge.clearPool();
      const cold = [];
      for (let k = 0; k < 3; k++) { cold.push(await call(body(300 + k * 37))); await wait(400); }

      /* B：预热 + 等它就绪，再发 3 次（每次之间补位，给 2.2s 让补位进程起完） */
      await window.inkBridge.clearPool();
      await window.inkBridge.warm();
      await wait(2500);
      const warm = [];
      for (let k = 0; k < 3; k++) { warm.push(await call(body(700 + k * 41))); await wait(2200); }

      /* C：同一 payload 两次 → 第二次必须命中缓存 */
      const bd = body(1200);
      const f1 = await window.inkBridge.analyze(bd);
      const f2 = await window.inkBridge.analyze(bd);
      const st = await window.inkBridge.stats();
      return { cold: cold, warm: warm, first: { ms: f1.ms, cached: !!f1.cached }, second: { ms: f2.ms, cached: !!f2.cached }, stats: st };
    });

    const med = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];
    const coldM = med(pool.cold.map(x => x.ms)), warmM = med(pool.warm.map(x => x.ms));
    console.log("  冷启动（清空池，每次新起进程）：" + pool.cold.map(x => x.ms).join("/") + " → 中位 " + coldM + "ms");
    console.log("  池命中（预热 + 等就绪）      ：" + pool.warm.map(x => x.ms).join("/") + " → 中位 " + warmM + "ms");
    console.log("  缓存：" + JSON.stringify(pool.first) + " → " + JSON.stringify(pool.second));
    console.log("  统计：" + JSON.stringify(pool.stats));

    ok(pool.cold.every(x => !x.err) && pool.warm.every(x => !x.err), "⑦ 池化/冷启动调用全部成功（无降级报错）",
      JSON.stringify(pool.cold.concat(pool.warm).map(x => x.err).filter(Boolean)));
    ok(pool.stats.poolHits >= 3 && pool.stats.coldStarts >= 3, "⑦ 两条路径都真的走到了（池命中与冷启动各有样本）",
      `poolHits=${pool.stats.poolHits} coldStarts=${pool.stats.coldStarts}`);
    ok(warmM < coldM - 25, "⑦ 同负载 A/B：池命中比冷启动快 ≥25ms", `${coldM}ms → ${warmM}ms（省 ${coldM - warmM}ms）`);
    ok(pool.first.cached === false && pool.second.cached === true, "⑦ 相同 payload 第二次命中缓存", `${pool.first.ms}ms → ${pool.second.ms}ms`);
    ok(pool.second.ms < 30, "⑦ 缓存命中耗时 < 30ms", pool.second.ms + "ms");

    ok(errs.length === 0, "⑧ 无页面异常", errs.slice(0, 2).join(" | "));
    console.log(`\n  结果：${pass} PASS / ${fail} FAIL`);
    console.log(`__WB_RESULT__ pass=${pass} fail=${fail}`);
    try { await br.close(); } catch (e) { }
  } catch (e) {
    console.log("  异常：" + ((e && e.stack) || e));
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + (fail + 1));
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})();
