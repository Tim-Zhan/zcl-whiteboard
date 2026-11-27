/* plotink.js —— 绘制器里的「手写公式」区：笔迹采集 + 识别 + 结果落地
 *
 * 1.4.63 三处改动（都是用户反馈）：
 *   ① 「书写区太小」→ 默认高度 132→240px，可拖着拉高（160~620），
 *      「放大写」把整屏让出来写，Esc 退出；高度记在 localStorage。
 *   ② 「频繁无法识别」→ 识别改成**多候选**：inkbridge 返回 beam 前 4 个候选，
 *      这里把它们排成 2D 卡片让人点。再也看不到"一个字都没认出来"那种死局；
 *      停笔 0.9s 自动识别，不用每次都去点按钮。
 *   ③ 「公式要以手写形式显示」→ 候选卡和函数列表都是 MathLive 的 2D 排版
 *      （平方是右上角小 2、分数上下两层、根号带横线），而且**采用后进的是
 *      同一个 LaTeX** —— 识别与显示天然一致。
 *
 * 识别后端仍是 ink-on / CoMER（见 inkbridge.js）。下面那套「几何特征 + 规则打分」
 * 保留为**兜底**：模型缺文件时仍能用，只承诺数字与运算符。
 *
 * 两条路都遵守同一条规矩：**认错不挡路**。结果先摆出来，改不改、画不画由用户定。
 */
"use strict";

(function () {
  const cv = document.getElementById("ink");
  if (!cv) return;
  const ctx = cv.getContext("2d");
  const base = document.getElementById("ink-baseline");
  const bctx = base ? base.getContext("2d") : null;
  const out = document.getElementById("recog-out");
  const phEl = document.getElementById("ink-ph");
  const wrap = document.getElementById("ink-wrap");
  const sizeEl = document.getElementById("ink-size");

  let strokes = [];       /* [[{x,y}...], ...] 坐标是 CSS px */
  let cur = null;
  let groups = [];        /* 逐字模式：[{chars:[...], pick:0}]；LaTeX 模式：[{latex,expr,ok}] */
  let mode = "chars";     /* chars | latex */
  let dpr = 1;
  let busy = false;
  let autoTimer = 0;

  const INK_H_KEY = "wbc.inkarea.v1";
  const H_DEF = 240, H_MIN = 160, H_MAX = 620;

  /* ── 尺寸 / 重绘 ─────────────────────────────────────────────────── */
  function fit() {
    const r = cv.getBoundingClientRect();
    dpr = window.devicePixelRatio || 1;
    const w = Math.max(80, Math.round(r.width)), h = Math.max(60, Math.round(r.height));
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
    }
    cv._w = w; cv._h = h;
    if (base) {
      if (base.width !== cv.width || base.height !== cv.height) {
        base.width = cv.width; base.height = cv.height;
      }
      base._w = w; base._h = h;
      drawBaseline();
    }
    paint();
    if (sizeEl) sizeEl.textContent = w + "×" + h;
  }

  /* 两条淡淡的横线：不是装饰，是让人把字写在同一水平线上 ——
     手写识别最怕的就是"一行写成上下两行"（会被切成两块）。 */
  function drawBaseline() {
    if (!bctx) return;
    bctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    bctx.clearRect(0, 0, base._w, base._h);
    bctx.strokeStyle = "#eef2f7";
    bctx.lineWidth = 1;
    const ys = [base._h * 0.34, base._h * 0.72];
    for (const y of ys) {
      bctx.beginPath();
      bctx.setLineDash(y === ys[0] ? [3, 5] : []);
      bctx.moveTo(10, Math.round(y) + .5);
      bctx.lineTo(base._w - 10, Math.round(y) + .5);
      bctx.stroke();
    }
    bctx.setLineDash([]);
  }

  function paint() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cv._w, cv._h);
    ctx.strokeStyle = "#1f2329";
    ctx.lineWidth = 2.2;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    const all = cur ? strokes.concat([cur]) : strokes;
    for (const s of all) {
      if (s.length < 2) {
        if (s.length === 1) {
          ctx.beginPath();
          ctx.arc(s[0].x, s[0].y, 1.2, 0, Math.PI * 2);
          ctx.fillStyle = "#1f2329";
          ctx.fill();
        }
        continue;
      }
      ctx.beginPath();
      ctx.moveTo(s[0].x, s[0].y);
      for (let i = 1; i < s.length; i++) ctx.lineTo(s[i].x, s[i].y);
      ctx.stroke();
    }
    /* 空着时显示提示语（"在这里手写公式…"），落笔后自动让位 */
    if (phEl) phEl.style.display = all.length ? "none" : "";
  }

  function pos(e) {
    const r = cv.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  cv.addEventListener("pointerdown", e => {
    if (e.button !== 0) return;
    cv.setPointerCapture(e.pointerId);
    cur = [pos(e)];
    paint();
  });
  cv.addEventListener("pointermove", e => {
    if (!cur) return;
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of evs) {
      const p = pos(ev);
      const last = cur[cur.length - 1];
      if (!last || Math.hypot(p.x - last.x, p.y - last.y) > 1.1) cur.push(p);
    }
    paint();
  });
  function up(e) {
    if (!cur) return;
    if (cur.length > 1) strokes.push(cur);
    cur = null;
    paint();
    if (groups.length) { groups = []; out.innerHTML = ""; }
    scheduleAuto();
  }
  cv.addEventListener("pointerup", up);
  cv.addEventListener("pointercancel", up);

  new ResizeObserver(fit).observe(cv);

  /* ── 书写区高度：拖 / 双击复位 / 放大 ────────────────────────────── */
  function setInkH(h, save) {
    const v = Math.max(H_MIN, Math.min(H_MAX, Math.round(h)));
    if (wrap) wrap.style.height = v + "px";
    if (save) { try { localStorage.setItem(INK_H_KEY, String(v)); } catch (e) { } }
    setTimeout(fit, 0);
  }
  try {
    const h0 = Number(localStorage.getItem(INK_H_KEY));
    if (h0 >= H_MIN && h0 <= H_MAX) setInkH(h0, false);
  } catch (e) { }

  const rz = document.getElementById("ink-resize");
  if (rz) {
    let dragY = null, h0 = 0;
    rz.addEventListener("pointerdown", e => {
      dragY = e.clientY; h0 = wrap ? wrap.getBoundingClientRect().height : H_DEF;
      try { rz.setPointerCapture(e.pointerId); } catch (err) { }
      e.preventDefault();
    });
    rz.addEventListener("pointermove", e => {
      if (dragY == null) return;
      setInkH(h0 + (e.clientY - dragY), false);
    });
    rz.addEventListener("pointerup", e => {
      if (dragY == null) return;
      dragY = null;
      try { rz.releasePointerCapture(e.pointerId); } catch (err) { }
      if (wrap) { try { localStorage.setItem(INK_H_KEY, String(Math.round(wrap.getBoundingClientRect().height))); } catch (err) { } }
    });
    rz.addEventListener("dblclick", () => setInkH(H_DEF, true));
  }

  function big(on) {
    document.body.classList.toggle("ink-big", !!on);
    const bar = document.getElementById("ink-bar");
    if (bar) bar.style.display = on ? "flex" : "none";
    setTimeout(fit, 60);
  }
  const bigBtn = document.getElementById("btn-ink-big");
  if (bigBtn) bigBtn.onclick = () => big(true);
  const bigBtn2 = document.getElementById("btn-ink-big2");
  if (bigBtn2) bigBtn2.onclick = () => big(false);
  const veil = document.getElementById("ink-veil");
  if (veil) veil.onclick = () => big(false);
  window.addEventListener("keydown", e => {
    if (e.key === "Escape" && document.body.classList.contains("ink-big")) { big(false); e.preventDefault(); }
  });

  /* ══════════════════════════════════════════════════════════════════════
     识别：多候选 → 2D 卡片 → 点一下采用
     ══════════════════════════════════════════════════════════════════════ */

  function markupOr(latex, fallback) {
    const P = window.PlotUI;
    if (P && P.markup) { const h = P.markup(latex); if (h) return h; }
    const s = document.createElement("span");
    s.textContent = fallback || latex || "?";
    return s.outerHTML;
  }

  function clearOut() { if (out) out.innerHTML = ""; }

  function head(text, warn, extra) {
    const d = document.createElement("div");
    d.id = "recog-head";
    const tag = document.createElement("span");
    tag.className = "tag" + (warn ? " warn" : "");
    tag.textContent = text;
    d.appendChild(tag);
    if (extra) {
      const e = document.createElement("span");
      e.textContent = extra;
      d.appendChild(e);
    }
    out.appendChild(d);
  }

  /* 一张候选卡：2D 排版 + 原始 LaTeX（小字，供核对）+ 「采用」 */
  function candCard(c, i, label, thumb) {
    const b = document.createElement("button");
    b.className = "cand" + (i === 0 && c.ok ? " best" : "");
    b.dataset.latex = c.latex;

    const idx = document.createElement("span");
    idx.className = "idx";
    idx.textContent = String(i + 1);
    b.appendChild(idx);

    const body = document.createElement("div");
    body.className = "body";
    const m = document.createElement("span");
    m.className = "ml-static";
    m.innerHTML = markupOr(c.latex, c.expr || c.latex);
    body.appendChild(m);
    const raw = document.createElement("div");
    raw.className = "raw";
    raw.textContent = c.latex;
    raw.title = "模型原始输出（点这一张就把它填进上面的 2D 表达式）";
    body.appendChild(raw);
    b.appendChild(body);

    const note = document.createElement("span");
    note.className = "note";
    if (c.ok) note.textContent = c.variant === "norm" ? "采用" : "采用";
    else if (c.expr) note.textContent = "要手改";
    else note.textContent = "结构残缺";
    b.appendChild(note);

    b.onclick = () => adopt(c, thumb);
    return b;
  }

  /* 采用：把候选的 LaTeX 塞进 2D 表达式域 —— 用户看到的就是模型认出来的样子，
     改起来也是在同一个 2D 界面上改（不是去改一行线性文本）。 */
  function adopt(c, thumb) {
    const P = window.PlotUI;
    if (!P) return;
    /* 记回内部状态：mode/groups 是"当前这一份识别结果"，PlotInk.text()/latex() 读它们 */
    mode = "latex";
    groups = [{ latex: c.latex || "", expr: c.expr || "", ok: !!c.ok }];
    if (c.latex) P.setLatex(c.latex);
    if (c.ok) {
      P.hint("已填进表达式：" + (c.expr || c.latex) + " —— 点「绘制」上屏，还能在上面接着改", "ok");
    } else if (c.expr) {
      P.hint("这个候选有函数绘制用不到的符号，已经填进去了，请手改后再绘制", "err");
    } else {
      P.hint("这个候选结构不完整，已填进去供你改", "err");
    }
    /* 笔迹缩略图留给函数列表用（"我当初写的什么样"） */
    window.__inkThumb = thumb || "";
    if (P.setThumb) P.setThumb(thumb || "");
  }

  async function runRecognize() {
    clearTimeout(autoTimer);
    if (busy) return false;
    if (!strokes.length) { PlotUI.hint("先在书写区写一个公式", "err"); return false; }
    busy = true;
    const btn = document.getElementById("btn-recog");
    const btn2 = document.getElementById("btn-recog2");
    const old = btn ? btn.textContent : "";
    if (btn) { btn.disabled = true; btn.textContent = "识别中…"; }
    if (btn2) { btn2.disabled = true; btn2.textContent = "识别中…"; }
    clearOut();
    head("识别中…", false, "第一次要加载模型，约 1~2 秒");
    try {
      if (window.InkBridge) {
        /* plotink 内部是「点数组的数组」，InkBridge 要的是 [{points,lineWidth}] —— 这里转换，
           书写区自己的数据结构不动。 */
        if (!window.InkBridge.scorer) {
          window.InkBridge.scorer = (latex) => {
            try { return window.PlotUI.latexToExpr(latex); } catch (e) { return { expr: "", bad: "" }; }
          };
        }
        const r = await window.InkBridge.recognize(strokes.map(pts => ({ points: pts })));
        if (r.blocks && r.blocks.length && r.blocks.some(b => b.cands.length)) {
          renderLatexBlocks(r);
          if (r.ok) {
            const best = r.blocks[0].cands.find(c => c.ok) || r.blocks[0].cands[0];
            PlotUI.hint("识别完成（" + r.ms + "ms）：点一张候选填进表达式，或直接点「采用并绘制」", "ok");
            /* 主候选自动填进 2D 域：多数情况下认对了就不用再点一次 */
            if (best && best.ok) adopt(best, snapshot());
          } else {
            PlotUI.hint("模型给出的候选都不太对（多半是形近字符），点一张最像的接着改", "err");
            const best = r.blocks[0].cands[0];
            if (best) adopt(best, snapshot());
          }
          return r.ok;
        }
        if (r.error) PlotUI.hint(r.error, "err");
      }
    } catch (e) {
      /* 任何异常都不许把识别按钮卡死，直接落到兜底 */
    } finally {
      busy = false;
      if (btn) { btn.disabled = false; btn.textContent = old; }
      if (btn2) { btn2.disabled = false; btn2.textContent = "识别"; }
    }
    /* ── 兜底：逐字几何识别（模型缺文件/损坏时仍能认数字与运算符）── */
    return fallbackRecognize();
  }

  function renderLatexBlocks(r) {
    clearOut();
    const multi = !!r.multi;
    const th = snapshot();
    head(multi ? ("识别到 " + r.blocks.length + " 处，各给候选") : "识别结果",
      !r.ok, "用时 " + r.ms + "ms" + (r.blocks[0] && r.blocks[0].tuned && r.blocks[0].tuned !== "norm" ? "（试过换笔宽）" : ""));
    r.blocks.forEach((b, bi) => {
      if (multi) {
        const g = document.createElement("div");
        g.id = "recog-head";
        const t = document.createElement("span");
        t.className = "tag";
        t.textContent = "第 " + (bi + 1) + " 处";
        g.appendChild(t);
        out.appendChild(g);
      }
      b.cands.forEach((c, i) => out.appendChild(candCard(c, i, bi, th)));
    });
    /* 「采用并绘制」：省掉"点候选 → 点绘制"两步 */
    const row = document.createElement("div");
    row.className = "row";
    const go = document.createElement("button");
    go.className = "primary";
    go.textContent = "采用并绘制";
    go.onclick = () => {
      const tex = window.PlotUI.latex();
      if (!tex) { PlotUI.hint("先点一张候选", "err"); return; }
      if (PlotUI.addLatex(tex, { thumb: window.__inkThumb || "" })) {
        PlotUI.clearInput();
        PlotUI.hint("已画上去了。要写下一个就点「清空」，或者直接在上面接着写（会自动认新的）", "ok");
      }
    };
    row.appendChild(go);
    out.appendChild(row);
  }

  /* ── 兜底：逐字几何识别 ─────────────────────────────────────────── */
  function bbox(st) {
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (const p of st) {
      if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x;
      if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y;
    }
    return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
  }
  function mergeBox(a, b) {
    return {
      x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0),
      x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1),
      w: Math.max(a.x1, b.x1) - Math.min(a.x0, b.x0),
      h: Math.max(a.y1, b.y1) - Math.min(a.y0, b.y0)
    };
  }
  function dirHist(list) {
    /* 8 个方向桶：b 覆盖 [b*45°-22.5°, b*45°+22.5°)，角度从 +x 逆时针
       （dy 取负号，屏幕 y 向下）。
         b=0/4 → 水平   b=2/6 → 竖直   b=1/3/5/7 → 斜线
       ⚠ 踩过两次：
       ① 最初把"竖直"写成 3/4、"斜线"写成 1/2/5/6 —— 桶边界带 22.5° 偏移，
          竖线其实落在 2/6，结果一条竖线被判成括号、一根十字被判成"3"。
       ② 一开始传进来的是 `list.flat()`（所有笔画拍平成一个点数组），
          **上一笔的末点会和下一笔的首点连成一条假线段** —— 一个"+"因此凭空多出
          一条 45° 斜线，被判成"3"。这里必须按笔画分别累计，绝不拍平。 */
    const h = new Array(8).fill(0);
    let total = 0;
    for (const st of list) {
      for (let i = 1; i < st.length; i++) {
        const dx = st[i].x - st[i - 1].x, dy = st[i].y - st[i - 1].y;
        const len = Math.hypot(dx, dy);
        if (len < 0.5) continue;
        let a = Math.atan2(-dy, dx);
        if (a < 0) a += Math.PI * 2;
        let b = Math.round(a / (Math.PI / 4)) % 8;
        h[b] += len; total += len;
      }
    }
    if (total > 0) for (let i = 0; i < 8; i++) h[i] /= total;
    return h;
  }
  function segIntersect(a, b, c, d) {
    const r0 = a.x, r1 = a.y, r2 = b.x, r3 = b.y;
    const s0 = c.x, s1 = c.y, s2 = d.x, s3 = d.y;
    const den = (r2 - r0) * (s3 - s1) - (r3 - r1) * (s2 - s0);
    if (Math.abs(den) < 1e-9) return false;
    const ua = ((s0 - r0) * (s3 - s1) - (s1 - r1) * (s2 - s0)) / den;
    const ub = ((s0 - r0) * (r3 - r1) - (s1 - r1) * (r2 - r0)) / den;
    /* 端点也算相交（放宽到 ±0.03）。⚠ 一开始写的是 0.08~0.92 的"严格内部"，
       结果十字的交叉点正好落在笔迹的**采样顶点**上：前一段 ua=1.0、后一段 ua=0，
       两边都被判"不相交" → 一个"+"的交叉次数是 0 → 被判成"?"。 */
    return ua > -0.03 && ua < 1.03 && ub > -0.03 && ub < 1.03;
  }
  function crossings(list) {
    let n = 0;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const A = list[i], B = list[j];
        let hit = false;
        for (let a = 1; a < A.length && !hit; a++) {
          for (let b = 1; b < B.length && !hit; b++) {
            if (segIntersect(A[a - 1], A[a], B[b - 1], B[b])) hit = true;
          }
        }
        if (hit) n++;
      }
    }
    return n;
  }
  /* 闭环个数：把字符块栅格化成 40×40，从边框灌水，剩下的非墨区就是"洞" */
  function holes(list, box) {
    const N = 40;
    const w = Math.max(1, box.w), h = Math.max(1, box.h);
    const g = new Uint8Array(N * N);
    for (const st of list) {
      for (let i = 1; i < st.length; i++) {
        const steps = Math.max(1, Math.ceil(Math.hypot(st[i].x - st[i - 1].x, st[i].y - st[i - 1].y) / 1.2));
        for (let s = 0; s <= steps; s++) {
          const t = s / steps;
          const x = st[i - 1].x + (st[i].x - st[i - 1].x) * t - box.x0;
          const y = st[i - 1].y + (st[i].y - st[i - 1].y) * t - box.y0;
          const gx = Math.min(N - 1, Math.max(0, Math.round((x / w) * (N - 1))));
          const gy = Math.min(N - 1, Math.max(0, Math.round((y / h) * (N - 1))));
          g[gy * N + gx] = 1;
        }
      }
    }
    const seen = new Uint8Array(N * N);
    const stack = [];
    for (let i = 0; i < N; i++) stack.push([i, 0], [i, N - 1], [0, i], [N - 1, i]);
    while (stack.length) {
      const [x, y] = stack.pop();
      if (x < 0 || y < 0 || x >= N || y >= N) continue;
      const k = y * N + x;
      if (seen[k] || g[k]) continue;
      seen[k] = 1;
      stack.push([x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]);
    }
    let comp = 0;
    const vis = new Uint8Array(N * N);
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        const k = y * N + x;
        if (g[k] || seen[k] || vis[k]) continue;
        comp++;
        const st2 = [[x, y]];
        vis[k] = 1;
        while (st2.length) {
          const [cx2, cy2] = st2.pop();
          const nb = [[cx2 + 1, cy2], [cx2 - 1, cy2], [cx2, cy2 + 1], [cx2, cy2 - 1]];
          for (const [nx, ny] of nb) {
            if (nx < 0 || ny < 0 || nx >= N || ny >= N) continue;
            const kk = ny * N + nx;
            if (g[kk] || seen[kk] || vis[kk]) continue;
            vis[kk] = 1;
            st2.push([nx, ny]);
          }
        }
      }
    }
    return comp;
  }
  function segment() {
    const items = [];
    for (const s of strokes) {
      if (s.length < 2) continue;
      items.push({ st: s, box: bbox(s) });
    }
    if (!items.length) return [];
    /* 尺度用**整体包围盒高度**，而不是"最高的那一笔"。全是横线的 "=" 单笔高度是 0，
       按单笔高度算就把两条横线当成两个字符了（实测："=" 被切成两个"-"）。 */
    let all = items[0].box;
    for (const it of items) all = mergeBox(all, it.box);
    const H = Math.max(10, all.h);
    items.sort((a, b) => a.box.x0 - b.box.x0);
    const groups2 = [];
    for (const it of items) {
      const g = groups2[groups2.length - 1];
      if (g) {
        const gap = it.box.x0 - g.box.x1;
        const vGap = Math.max(0, Math.max(g.box.y0 - it.box.y1, it.box.y0 - g.box.y1));
        const ovl = Math.min(g.box.x1, it.box.x1) - Math.max(g.box.x0, it.box.x0);
        const minW = Math.max(1, Math.min(g.box.w, it.box.w));
        const xOverlap = ovl / minW;
        if ((xOverlap > 0.45 && vGap < 2.5 * H) || (gap < 0.26 * H && vGap < 0.30 * H)) {
          g.list.push(it.st);
          g.box = mergeBox(g.box, it.box);
          continue;
        }
      }
      groups2.push({ list: [it.st], box: Object.assign({}, it.box) });
    }
    return groups2;
  }
  function classify(g) {
    const box = g.box;
    const list = g.list;
    const n = list.length;
    const aspect = box.w / Math.max(1, box.h);
    const dh = dirHist(list);
    const hRatio = dh[0] + dh[4];
    const vRatio = dh[2] + dh[6];
    const dRatio = dh[1] + dh[3] + dh[5] + dh[7];
    const cross = crossings(list);
    const hol = holes(list, box);
    let closed = false;
    if (n === 1) {
      const a = list[0][0], b = list[0][list[0].length - 1];
      closed = Math.hypot(a.x - b.x, a.y - b.y) < 0.32 * Math.max(box.w, box.h);
    }
    let sy = 0, cnt = 0;
    for (const st of list) for (const p of st) { sy += (p.y - box.y0) / Math.max(1, box.h); cnt++; }
    const cy = cnt ? sy / cnt : 0.5;

    const sc = {};
    const add = (ch, v) => { sc[ch] = (sc[ch] || 0) + v; };
    if (box.w < 9 && box.h < 9 && n === 1) add(".", 6);
    if (n === 1 && aspect > 2.0 && hRatio > 0.62) add("-", 6);
    if (n === 1 && aspect > 3.2) add("-", 2);
    if (n === 1 && aspect < 0.42 && vRatio > 0.6) { add("1", 6); add("(", -2); }
    if (n === 1 && aspect < 0.5 && vRatio > 0.5 && cy < 0.55) add("1", 1);
    if (n === 2 && cross >= 1 && Math.abs(aspect - 1) < 0.9) add("+", 5);
    if (n === 2 && cross === 0 && hRatio > 0.55 && box.h < 0.8 * box.w) add("=", 5);
    if (n === 2 && cross >= 1 && dRatio > 0.5) { add("x", 5); add("+", -1); }
    if (n === 1 && cross === 0 && dRatio > 0.55 && aspect > 0.45 && aspect < 2.2 && hol === 0) add("x", 3);
    if (hol >= 2) add("8", 7);
    if (hol === 1) {
      if (aspect > 1.55) { add("0", 1); }
      else { add("0", 3); if (cy > 0.54) add("6", 3); else add("9", 3); }
    }
    if (hol === 0 && closed && aspect > 0.35 && aspect < 1.7) add("0", 2);
    if (cross >= 1 && vRatio > 0.32 && aspect > 0.45 && aspect < 1.6 && (n >= 3 || vRatio > 0.62)) add("4", 3);
    if (hol === 0 && dRatio > 0.42 && cy < 0.5 && aspect > 0.4 && aspect < 1.7) add("7", 3);
    if (hol === 0 && hRatio > 0.24 && dRatio > 0.24 && n <= 2) {
      if (cy > 0.52) add("2", 3);
      if (cy <= 0.52) add("7", 1);
      add("3", 2);
      add("5", 1);
    }
    if (n === 1 && aspect < 0.62 && box.h > 0.8 * Math.max(box.w, 1) && dRatio > 0.45 && hol === 0) {
      let lx = 0, rx = 0;
      for (const st of list) for (const p of st) {
        if (p.x - box.x0 < box.w / 2) lx++; else rx++;
      }
      if (lx >= rx) add("(", 3); else add(")", 3);
    }
    if (dRatio > 0.5 && cy > 0.58 && hol === 0 && aspect > 0.3 && aspect < 1.8) add("y", 3);

    const arr = Object.keys(sc).map(k => [k, sc[k]]).filter(x => x[1] > 0);
    arr.sort((a, b) => b[1] - a[1]);
    if (!arr.length) return ["?"];
    return arr.slice(0, 4).map(x => x[0]);
  }

  const CYCLE = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "x", "y",
    "+", "-", "=", ".", "(", ")", "^", "PI", "E", "sin(", "cos(", "tan(", "ln(", "sqrt("];

  function renderChips() {
    clearOut();
    const row = document.createElement("div");
    row.className = "row";
    groups.forEach((g, i) => {
      const b = document.createElement("button");
      b.className = "chip" + (g.chars[g.pick] === "?" ? " unc" : "");
      b.textContent = g.chars[g.pick];
      b.title = "点一下换下一个候选；按住 Shift 点可以删掉这一格";
      b.onclick = ev => {
        if (ev.shiftKey) { groups.splice(i, 1); renderChips(); return; }
        const pool = g.chars.length ? g.chars : ["?"];
        g.pick = (g.pick + 1) % pool.length;
        b.textContent = pool[g.pick];
        b.className = "chip" + (pool[g.pick] === "?" ? " unc" : "");
      };
      row.appendChild(b);
    });
    const plus = document.createElement("button");
    plus.className = "chip";
    plus.textContent = "＋";
    plus.title = "手动加一个符号";
    plus.onclick = () => {
      /* 1.4.78：Electron 渲染进程里 window.prompt() 是被移除的 API，调用直接抛
         "prompt() is and will not be supported" —— 旧写法点这个按钮等于没反应（还报一条未捕获错误）。
         改成就地输入框：占位在"＋"的位置，回车/失焦提交，Esc 取消。 */
      if (row.querySelector("input.chip")) return;
      const inp = document.createElement("input");
      inp.className = "chip";
      inp.type = "text";
      inp.maxLength = 16;
      inp.placeholder = "符号";
      inp.title = "输入一个符号后回车；Esc 取消（常用：" + CYCLE.join(" ") + "）";
      inp.style.cssText += ";min-width:56px;width:56px;cursor:text";
      let done = false;
      const fin = ok => {
        if (done) return;
        done = true;
        const v = String(inp.value || "").trim();
        inp.remove();
        if (ok && v) { groups.push({ chars: [v], pick: 0 }); }
        renderChips();
      };
      inp.onkeydown = e => {
        e.stopPropagation();                       /* 别让方向键/空格被窗口级快捷键接走 */
        if (e.key === "Enter") { e.preventDefault(); fin(true); }
        else if (e.key === "Escape") { e.preventDefault(); fin(false); }
      };
      inp.onblur = () => fin(true);
      plus.replaceWith(inp);
      inp.focus();
      inp.select();
    };
    row.appendChild(plus);
    out.appendChild(row);
  }

  function fallbackRecognize() {
    const gs = segment();
    groups = gs.map(g => ({ chars: classify(g), pick: 0 }));
    mode = "chars";
    renderChips();
    const t = currentText();
    if (!t) PlotUI.hint("没认出来 —— 把字写大一点、一行写一个，或者直接用下面的键盘", "err");
    else PlotUI.hint("逐字识别（降级模式）：" + t + "（不对就点方块换候选，Shift+点删除）", "ok");
    return !!t;
  }

  function currentText() {
    if (mode === "latex") return groups.length ? (groups[0].expr || "") : "";
    return groups.map(g => g.chars[g.pick]).filter(c => c && c !== "?").join("");
  }

  /* 笔迹缩略图：给函数列表用（"我当初写的什么样"）。
     裁到笔迹包围盒，留 6px 边，高度 60px，白底。 */
  function snapshot() {
    if (!strokes.length) return "";
    let b = bbox(strokes[0]);
    for (const s of strokes) b = mergeBox(b, bbox(s));
    const pad = 6;
    const w = Math.max(8, b.w + pad * 2), h = Math.max(8, b.h + pad * 2);
    const k = Math.min(3, 60 / h);
    const c = document.createElement("canvas");
    c.width = Math.round(w * k);
    c.height = Math.round(h * k);
    const g = c.getContext("2d");
    g.fillStyle = "#ffffff";
    g.fillRect(0, 0, c.width, c.height);
    g.strokeStyle = "#1f2329";
    g.lineWidth = Math.max(1, 1.6 * k);
    g.lineCap = "round";
    g.lineJoin = "round";
    for (const s of strokes) {
      if (s.length < 2) continue;
      g.beginPath();
      g.moveTo((s[0].x - b.x0 + pad) * k, (s[0].y - b.y0 + pad) * k);
      for (let i = 1; i < s.length; i++) g.lineTo((s[i].x - b.x0 + pad) * k, (s[i].y - b.y0 + pad) * k);
      g.stroke();
    }
    try { return c.toDataURL("image/png"); } catch (e) { return ""; }
  }

  /* ── 停笔自动识别 ────────────────────────────────────────────────── */
  function autoOn() {
    const c = document.getElementById("ink-auto");
    return !c || c.checked;
  }
  function scheduleAuto() {
    clearTimeout(autoTimer);
    if (!autoOn()) return;
    autoTimer = setTimeout(() => { runRecognize(); }, 900);
  }

  /* ── 按钮 ────────────────────────────────────────────────────────── */
  const bind = (id, fn) => { const b = document.getElementById(id); if (b) b.onclick = fn; };
  bind("btn-recog", () => runRecognize());
  bind("btn-recog2", () => runRecognize());
  function undo() {
    if (cur) { cur = null; }
    else if (strokes.length) strokes.pop();
    groups = []; mode = "chars"; clearOut();
    paint();
    PlotUI.hint("撤掉了一笔", "");
  }
  bind("btn-inkundo", undo);
  bind("btn-inkundo2", undo);
  function clearAll() {
    strokes = []; cur = null; groups = []; mode = "chars";
    clearOut();
    paint();
    PlotUI.hint("书写区已清空");
  }
  bind("btn-inkclear", clearAll);
  bind("btn-inkclear2", clearAll);

  window.addEventListener("resize", () => { fit(); });
  setTimeout(fit, 30);
  fit();

  /* 回归钩子（与 wbgl/probe 同类做法）：check-plot 需要"给定笔画 → 看识别结果"，
     而真实 pointer 事件在无头窗口里画不出可控形状。这里只暴露数据入口，不改变逻辑。 */
  window.PlotInk = {
    setStrokes: (list) => {
      strokes = (list || []).map(s => s.slice()); cur = null; groups = []; mode = "chars";
      clearOut(); paint();
    },
    recognize: () => runRecognize(),
    text: () => currentText(),
    mode: () => mode,
    latex: () => (mode === "latex" && groups.length ? groups[0].latex : ""),
    /* 当前 2D 表达式域里的 LaTeX（识别之后就在这儿） */
    exprLatex: () => (window.PlotUI ? window.PlotUI.latex() : ""),
    cands: () => Array.from(document.querySelectorAll("#recog-out .cand")).map(b => b.dataset.latex),
    strokes: () => strokes.length,
    thumb: () => snapshot(),
    setH: (h) => setInkH(h, false),
    big: (on) => big(!!on),
    auto: (on) => { const c = document.getElementById("ink-auto"); if (c) c.checked = !!on; },
    /* 排障用：把每个字符块的原始特征吐出来，判断"是切分错了还是打分错了" */
    dbg: () => segment().map(g => ({
      n: g.list.length, w: Math.round(g.box.w), h: Math.round(g.box.h),
      chars: classify(g)
    })),
    /* 造一个"横线/竖线/圆"这类可控笔画，给回归用 */
    mk: (kind, cx, cy, r) => {
      const pts = [];
      if (kind === "v") { for (let i = -r; i <= r; i += 2) pts.push({ x: cx, y: cy + i }); }
      else if (kind === "h") { for (let i = -r; i <= r; i += 2) pts.push({ x: cx + i, y: cy }); }
      else if (kind === "o") {
        for (let a = 0; a <= 360; a += 12) {
          pts.push({ x: cx + Math.cos(a * Math.PI / 180) * r, y: cy + Math.sin(a * Math.PI / 180) * r });
        }
      }
      return pts;
    }
  };
})();
