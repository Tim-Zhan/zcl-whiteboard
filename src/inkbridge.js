/* ══════════════════════════════════════════════════════════════════════════════
   1.4.63 手写公式识别桥 —— ink-on / CoMER（Apache-2.0）

   1.4.62 只有一条路：整张图丢给模型，拿回一个 LaTeX；拿不回来（模型返回空串）
   就掉进逐字几何识别 —— 那套只认数字和 +-×÷，用户看到的就是「无法识别」。
   1.4.63 把它改成**多候选 + 多变体**，把"空"这种情况尽量消化在这一层：

     ① 尺度 + 笔宽归一化（`normalize`）：库把笔迹按原始坐标画好再缩到 128px 高，
        于是"写多大笔就多粗"。132px 的书写区里写 40px 高的公式，3px 的笔会被放大
        成 9.6px，笔画糊成一团。现在先把坐标缩成固定 128px 高、笔宽固定 4.0，
        写 40px 和写 260px 进去是同一张图（实测逐字一致）。
     ② 直接取 beam 前 k（`_decode`）：库自带的 `recognize()` 在 mode="auto" 下会
        做结构过滤，全被过滤掉时返回**空串**。空串在 UI 里等于"没认出来"。
        这里绕开过滤，自己拿 `beamDecode()` 的原始候选，让上层按"能不能转成
        可绘制表达式"来挑。
     ③ 变体重试（`_line`）：主笔宽拿不到可用候选 → 换细一档、粗一档再试。
     ④ 分块（`splitBlocks`）：y 方向明显分离的多块 → 各自识别，各自出候选。
     ⑤ 永远不返回空：最差也把"结构最完整的那个候选"交上去，让用户点着改。

   为什么必须在 wbapp:// 下跑：ONNX Runtime Web 要用 fetch 拉 .wasm、还要 ES
   module import，file:// 下两样都被 Chromium 硬禁（origin=null）。
   加载策略：**懒加载**，第一次识别才初始化引擎（模型 7.2MB + wasm 编译 ~1.2s）。
   ══════════════════════════════════════════════════════════════════════════════ */
import * as ort from "onnxruntime-web";
import {
  InferenceEngine, preprocessStrokes, loadVocab,
  decodeToTokenArray, repairLatex, isCompleteExpression
} from "./ink/lib/core.js";

/* wasmPaths 必须是**绝对 URL**：ORT 会相对脚本自身 URL 再拼一次。
   单线程：多线程要 SharedArrayBuffer + COOP/COEP，自定义协议下没有。 */
ort.env.wasm.wasmPaths = new URL("./ink/ort/", location.href).href;
ort.env.wasm.numThreads = 1;
ort.env.logLevel = "error";

const MBASE = new URL("./ink/model/", location.href).href;

/* ── 笔宽与尺度归一化（1.4.63 的核心改动，实测出来的）───────────────────
   库里的 `renderStrokes` 会把笔迹按原始坐标画到一张画布上，再等比缩到 128px 高。
   于是**用户写多大，笔就多粗**：在 132px 高的书写区里写 40px 高的公式，笔宽 3px
   会被放大成 9.6px —— 数字和符号糊成一团，这才是"有时认得出有时认不出"的主因。
   `Math.max(2, lineWidth)` 那道下限还让"按比例算细一点"完全失效（实测 norm2.3 与
   norm1.6 输出逐字相同，就是都被夹到 2）。

   解法：**先把坐标缩放成固定 128px 高，再固定笔宽**。这样写 40px 和写 260px 进去
   完全是同一张图（实测两者输出逐字一致）。
   笔宽 4.0 是扫出来的平台中心（10 组 CROHME 严格全对：w128 1.2/1.8/2.4 → 3/10，
   3.0 → 4/10，3.4/4.0/5.0 → 5/10，6.0/8.0 → 4/10）。 */
const PEN = 4.0;
const PEN_THIN = 2.6;
const PEN_THICK = 5.6;
const TARGET_H = 128;
const VARIANTS = [
  { id: "norm", w: PEN },
  { id: "thin", w: PEN_THIN },
  { id: "thick", w: PEN_THICK }
];
const BEAM = 3;
const MAX_CAND = 4;
const MAX_BLOCKS = 3;

function bboxOf(list) {
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (const s of list) {
    for (const p of (s.points || s)) {
      if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x;
      if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y;
    }
  }
  return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
}
/* 把一组笔画搬进"128px 高、原点在左上"的坐标系，并按给定笔宽画 */
function normalize(list, penW) {
  const b = bboxOf(list);
  const k = TARGET_H / Math.max(1, b.h);
  return list.map(s => ({
    lineWidth: penW,
    points: (s.points || s).map(p => ({ x: (p.x - b.x0) * k, y: (p.y - b.y0) * k }))
  }));
}
/* 笔画是不是空/太短。库里的 isStrokeMeaningful 门槛（8px + 15px 路径）会把
   "写得小但完整"的公式直接拒掉，这里放宽到只挡"确实没写东西"。 */
function looksEmpty(list) {
  const b = bboxOf(list);
  if (b.w < 5 && b.h < 5) return true;
  let len = 0;
  for (const s of list) {
    const pts = s.points || s;
    for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  }
  return len < 10;
}
/* 按 y 分块：只有"上下明显分离"才算两块（公式内部的分数/上下标会互相重叠，
   不会被打散）。 */
function splitBlocks(list) {
  const items = list.map(s => ({ s, b: bboxOf([s]) })).sort((a, b) => a.b.y0 - b.b.y0);
  const blocks = [];
  for (const it of items) {
    const cur = blocks[blocks.length - 1];
    if (cur) {
      const ov = Math.min(cur.b.y1, it.b.y1) - Math.max(cur.b.y0, it.b.y0);
      const minH = Math.max(1, Math.min(cur.b.y1 - cur.b.y0, it.b.y1 - it.b.y0));
      if (ov > 0.28 * minH) {
        cur.items.push(it.s);
        cur.b = {
          x0: Math.min(cur.b.x0, it.b.x0), y0: Math.min(cur.b.y0, it.b.y0),
          x1: Math.max(cur.b.x1, it.b.x1), y1: Math.max(cur.b.y1, it.b.y1)
        };
        continue;
      }
    }
    blocks.push({ items: [it.s], b: Object.assign({}, it.b) });
  }
  return blocks.length > MAX_BLOCKS
    ? blocks.slice(0, MAX_BLOCKS)
    : blocks;
}

const InkBridge = {
  state: "idle",          /* idle | loading | ready | error */
  ready: false,
  error: "",
  lastMs: 0,
  lastTuned: "",          /* 最终用的是哪个笔宽变体 */
  engine: null,
  vocab: null,
  _p: null,
  /* 打分钩子：由 plotink 注入「LaTeX 能不能变成可绘制表达式」的判断。
     不注入时退化成"结构完整 + 非空"。 */
  scorer: null,

  ensure() {
    if (this.state === "ready") return Promise.resolve(true);
    if (this._p) return this._p;
    this.state = "loading";
    this._p = (async () => {
      try {
        const eng = new InferenceEngine({
          encoderUrl: MBASE + "encoder_int8.onnx",
          decoderUrl: MBASE + "decoder_int8.onnx",
          executionProvider: "wasm",
          beamWidth: BEAM,
          maxDecodeSteps: 160
        });
        await eng.init();
        this.vocab = await loadVocab(MBASE + "vocab.json");
        this.engine = eng;
        this.state = "ready";
        this.ready = true;
        return true;
      } catch (e) {
        this.state = "error";
        this.error = String((e && e.message) || e).slice(0, 200);
        this._p = null;
        return false;
      }
    })();
    return this._p;
  },

  /* 一次前向：编码一次 + beam 取前 k。返回 [{latex, logProb, complete}]，
     顺序即置信度顺序。 */
  async _decode(list, penW) {
    const strokes = normalize(list, penW);
    const pre = preprocessStrokes(strokes);
    const pv = new ort.Tensor("float32", pre.tensor, [1, 1, pre.height, pre.width]);
    const pm = new ort.Tensor("bool", pre.mask, [1, pre.maskHeight, pre.maskWidth]);
    const er = await this.engine.encoderSession.run({ pixel_values: pv, pixel_mask: pm });
    pv.dispose(); pm.dispose();
    const feats = er["encoder_features"], mask = er["encoder_mask"];
    try {
      const { sos, eos } = this.vocab.special_tokens;
      const V = this.vocab.vocab_size;
      const raw = await this.engine.beamDecode(feats, mask, sos, eos, V, BEAM, null);
      const out = [];
      for (const c of raw) {
        const rep = repairLatex(decodeToTokenArray(c.ids, this.vocab));
        const latex = rep.join(" ").trim();
        if (!latex) continue;
        if (out.some(o => o.latex === latex)) continue;
        out.push({ latex, logProb: c.logProb, complete: isCompleteExpression(rep) });
      }
      return out.slice(0, MAX_CAND);
    } finally {
      feats.dispose(); mask.dispose();
    }
  },

  _score(c) {
    try {
      if (this.scorer) {
        const r = this.scorer(c.latex);
        c.expr = r.expr || "";
        c.bad = r.bad || "";
        c.ok = !!c.expr && !c.bad;
      } else {
        c.ok = c.complete;
      }
    } catch (e) {
      c.ok = false;
    }
    return c;
  },

  /* 单块：按变体依次试，拿到"能落地"的候选就停。
     最差也返回全部已得候选（非空），不再返回空。 */
  async _block(items, opt) {
    const all = [];
    const tried = [];
    for (const v of VARIANTS) {
      tried.push(v.id);
      let cands = [];
      try { cands = await this._decode(items, v.w); }
      catch (e) { (this._errs || (this._errs = [])).push(v.id + ":" + ((e && e.message) || e)); }
      for (const c of cands) {
        c.variant = v.id;
        if (!all.some(o => o.latex === c.latex)) all.push(this._score(c));
      }
      if (all.some(c => c.ok)) break;
      if (opt && opt.single) break;      /* 多块场景只试主变体，控时 */
    }
    all.sort((a, b) => (b.ok ? 1 : 0) - (a.ok ? 1 : 0) || b.logProb - a.logProb);
    return { cands: all, tuned: tried[tried.length - 1] };
  },

  /* 主入口。返回：
     { ok, blocks:[{cands:[{latex,expr,ok,variant,complete}]}], multi, ms, error }
     blocks[0] 是主块。ok=false 时 cands 仍可能有内容（供用户点着改）。 */
  async recognize(strokes) {
    const list = (strokes || []).filter(s => s && (s.points || s).length);
    if (!list.length) return { ok: false, blocks: [], error: "书写区是空的" };
    if (looksEmpty(list)) return { ok: false, blocks: [], error: "笔画太短了，写大一点" };
    const t0 = performance.now();
    if (!(await this.ensure())) {
      return { ok: false, blocks: [], error: "识别引擎没加载起来：" + (this.error || "未知原因") };
    }
    const bs = splitBlocks(list);
    const multi = bs.length > 1;
    const blocks = [];
    for (const b of bs) {
      const r = await this._block(b.items, { single: multi });
      blocks.push({ cands: r.cands, tuned: r.tuned, n: b.items.length });
    }
    this.lastMs = Math.round(performance.now() - t0);
    this.lastTuned = blocks[0] ? blocks[0].tuned : "";
    const ok = blocks.some(b => b.cands.some(c => c.ok));
    const any = blocks.some(b => b.cands.length);
    return {
      ok, blocks, multi, ms: this.lastMs,
      error: any ? "" : "模型没给出候选（笔迹可能太乱/太挤），可以直接用键盘输入"
    };
  },

  /* 兼容 1.4.62 的调用形状：{ok, latex, ms, error} —— 只取主块最佳候选 */
  async recognizeOne(strokes) {
    const r = await this.recognize(strokes);
    const b = r.blocks[0];
    const c = b && b.cands[0];
    return {
      ok: !!(c && c.latex), latex: c ? c.latex : "", expr: c ? (c.expr || "") : "",
      convOk: !!(c && c.ok), blocks: r.blocks, multi: r.multi,
      ms: r.ms, error: r.error
    };
  },

  /* 给回归用：不加载模型也能确认资源在位 */
  async probe() {
    const out = {};
    for (const f of ["encoder_int8.onnx", "decoder_int8.onnx", "vocab.json"]) {
      try { const r = await fetch(MBASE + f); out[f] = r.ok ? (await r.arrayBuffer()).byteLength : -r.status; }
      catch (e) { out[f] = -1; }
    }
    return out;
  }
};

window.InkBridge = InkBridge;
