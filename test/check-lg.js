/* 液态玻璃折射（1.4.128）验证
   ── 判据 ──────────────────────────────────────────────────────────────────
   ① 引擎在位：window.LG 存在，模态/顶栏/画廊浮层都挂上了 .lg
   ② 滤镜链完整：backdrop-filter 里**同时**有 url(#…) 与 blur()（只挂 blur = 退回 1.4.127）
   ③ feDisplacementMap 的 scale > 0，位移贴图是 data:image/png 且解码后非空
   ④ 位移贴图不是常数：R/G 通道极差 > 20（写成常数 = 折射消失 —— 参考文档里的头号坑）
   ⑤ 贴图中心必须是中性 128/128（中心不弯，只有边缘弯）
   ⑥ 真机像素：开/关折射的面板截图必须有差异，且差异**集中在边缘带**
      （边缘带平均差异 > 中心 3 倍）—— 只比"有没有差异"会被模糊/抗锯齿骗过去（规则 149）
   ⑦ 负向对照：关→开再截一次，与第一次逐像素一致（证明差异来自折射，不是渲染抖动）
   ⑧ 画布常驻面板**不许**挂折射（#toolbar / #zoom-bar 的 backdrop-filter 里没有 url(）
      —— 这是 MEMORY 20/21/23 的性能红线，挂了就是每帧抓一次背景
   ⑨ LG.setEnabled(false) 只摘折射、保留同样的霜（blur 仍在，url 消失）
   ⑩ 两套主题都有折射（换主题不能把滤镜弄丢）
   ⑪ 尺寸变了要重建：换一个更宽的模态，scale 与贴图尺寸随之变化
   用法：node verify/check-lg.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");
const { PNG } = require(path.resolve(__dirname, "..", "node_modules", "pngjs"));

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9447;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 90; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}

let pass = 0, fail = 0;
function chk(name, ok, extra) {
  if (ok) { pass++; console.log("  PASS", name, extra === undefined ? "" : extra); }
  else { fail++; console.log("  FAIL", name, extra === undefined ? "" : extra); }
}
const shotBuf = async (win, clip) => PNG.sync.read(await win.screenshot(clip ? { clip } : {}));
function diffStats(A, B, W, H, bandPx) {
  /* 边框带 vs 中心区：两边都取同样多像素，比"平均绝对差" */
  let eSum = 0, eN = 0, cSum = 0, cN = 0;
  for (let y = 2; y < H - 2; y++) {
    for (let x = 2; x < W - 2; x++) {
      const i = (y * A.width + x) * 4;
      const d = Math.abs(A.data[i] - B.data[i]) + Math.abs(A.data[i + 1] - B.data[i + 1]) + Math.abs(A.data[i + 2] - B.data[i + 2]);
      const near = x < bandPx || y < bandPx || x > W - bandPx || y > H - bandPx;
      const far = x > bandPx * 2 && y > bandPx * 2 && x < W - bandPx * 2 && y < H - bandPx * 2;
      if (near) { eSum += d; eN++; }
      else if (far) { cSum += d; cN++; }
    }
  }
  return { edge: +(eSum / Math.max(1, eN)).toFixed(3), center: +(cSum / Math.max(1, cN)).toFixed(3) };
}
function maxDiff(A, B) {
  let m = 0;
  for (let i = 0; i < A.data.length; i += 4) {
    const d = Math.abs(A.data[i] - B.data[i]) + Math.abs(A.data[i + 1] - B.data[i + 1]) + Math.abs(A.data[i + 2] - B.data[i + 2]);
    if (d > m) m = d;
  }
  return m;
}

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const udd = path.join(os.tmpdir(), "wbv-lg-" + process.pid);
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding", "--wb-welcome=off", "--user-data-dir=" + udd], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    let win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForFunction(() => typeof window.newBoard === "function", { timeout: 40000 });
    await sleep(1500);
    try { await win.bringToFront(); } catch (e) { }

    /* ── ① 引擎与挂载 ─────────────────────────────────────────────────── */
    const eng = await win.evaluate(() => ({
      hasLG: typeof window.LG === "object" && typeof window.LG.scan === "function",
      modals: document.querySelectorAll(".modal").length,
      attached: document.querySelectorAll(".modal.lg").length,
      topbar: !!document.querySelector(".l-top-fx.lg"),
      svgHost: !!document.querySelector('svg[aria-hidden="true"]')
    }));
    chk("① 引擎在位（window.LG + 承载 SVG）", eng.hasLG && eng.svgHost, JSON.stringify(eng));
    chk("①b 全部模态都挂上了折射", eng.attached === eng.modals && eng.modals > 10, `${eng.attached}/${eng.modals}`);
    chk("①c 画廊顶栏的折射层是真实元素（.l-top 自己不能带 backdrop-filter）", eng.topbar === true);

    /* ── ②③ 滤镜链与位移贴图 ─────────────────────────────────────────── */
    const f = await win.evaluate(async () => {
      document.getElementById("modal-cats").classList.add("show");
      await new Promise(r => setTimeout(r, 500));
      const el = document.querySelector("#modal-cats .modal");
      const st = el.__lg;
      const cs = getComputedStyle(el);
      const bf = cs.backdropFilter || cs.webkitBackdropFilter || "";
      const dm = st && st.dm, img = st && st.img;
      let range = null, center = null, bytes = 0;
      if (img) {
        const href = img.getAttributeNS("http://www.w3.org/1999/xlink", "href") || img.getAttribute("href") || "";
        bytes = href.length;
        if (/^data:image\/png;base64,/.test(href)) {
          const im = new Image();
          await new Promise(res => { im.onload = res; im.onerror = res; im.src = href; });
          const c = document.createElement("canvas");
          c.width = im.width; c.height = im.height;
          const g = c.getContext("2d");
          g.drawImage(im, 0, 0);
          const d = g.getImageData(0, 0, c.width, c.height).data;
          let rMin = 255, rMax = 0, gMin = 255, gMax = 0;
          for (let i = 0; i < d.length; i += 4) {
            if (d[i] < rMin) rMin = d[i]; if (d[i] > rMax) rMax = d[i];
            if (d[i + 1] < gMin) gMin = d[i + 1]; if (d[i + 1] > gMax) gMax = d[i + 1];
          }
          const ci = ((c.height >> 1) * c.width + (c.width >> 1)) * 4;
          range = { r: rMax - rMin, g: gMax - gMin };
          center = [d[ci], d[ci + 1]];
        }
      }
      return {
        bf, hasUrl: /url\(["']?#'?lgf/.test(bf), hasBlur: /blur\(/.test(bf),
        scale: dm ? +dm.getAttribute("scale") : null, bytes, range, center,
        mapW: img ? +img.getAttribute("width") : 0
      };
    });
    chk("② 滤镜链里同时有 url(#折射) 与 blur()", f.hasUrl && f.hasBlur, f.bf);
    chk("③ feDisplacementMap 的 scale > 0", f.scale > 0, "scale=" + f.scale);
    chk("③b 位移贴图是 png data URL 且有内容", f.bytes > 2000, "bytes=" + f.bytes);
    chk("④ 位移贴图不是常数（R/G 极差 > 20，否则折射=0）", !!f.range && f.range.r > 20 && f.range.g > 20, JSON.stringify(f.range));
    chk("⑤ 贴图中心是中性 128/128（中心平、只有边缘弯）", !!f.center && Math.abs(f.center[0] - 128) <= 2 && Math.abs(f.center[1] - 128) <= 2, JSON.stringify(f.center));

    /* ── ⑥⑦ 真机像素：在**自建沙盒**里量位移分布 ───────────────────────
       为什么不用真模态量：画廊会在后台自己重渲染（缩略图/自动保存），
       透过去的背景一变，整块都在差，量出来"边缘/中心=1.5"，完全测不出位移形状。
       沙盒 = 一块固定条纹底 + 一块挂在它上面的玻璃 + 同一套 LG.attach，
       只跑滤镜本身，A/B/C 三次截图必须严格可复现。 */
    const sand = await win.evaluate(async () => {
      const old = document.getElementById("__lgsand");
      if (old) old.remove();
      const host = document.createElement("div");
      host.id = "__lgsand";
      /* 底必须是**柔和渐变**，不能用硬边条纹：带 url() 的图层栅格化会带半像素相位，
         硬边图案上半像素就够炸出整块差异，量出来的"边缘/中心"恒为 1（踩过两次）。
         柔和渐变没有硬边，位移才会只在真正被推开的边缘带显形。 */
      host.style.cssText = "position:fixed;left:40px;top:80px;width:360px;height:280px;z-index:2147483000;" +
        "background:radial-gradient(circle at 34% 42%, #fdfdfd 0 30px, #9aa2ad 90px, #3d434c 190px, #23272d 100%)";
      const g = document.createElement("div");
      g.id = "__lgsand_g";
      g.style.cssText = "position:absolute;left:40px;top:40px;width:280px;height:200px;border-radius:22px;" +
        "background:rgba(10,17,30,.30);--gl-frost:saturate(100%) blur(1px);--lg-chip:rgba(10,17,30,.30)";
      host.appendChild(g);
      document.body.appendChild(host);
      window.LG.attach(g, { band: 56, depth: 22 });
      await new Promise(r => setTimeout(r, 700));
      const b = g.getBoundingClientRect();
      return { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height),
               scale: +g.__lg.dm.getAttribute("scale") };
    });
    const A2 = await shotBuf(win, sand);
    await win.evaluate(() => window.LG.setEnabled(false));
    await sleep(400);
    const B2 = await shotBuf(win, sand);
    await win.evaluate(() => window.LG.setEnabled(true));
    await sleep(1200);
    const C2 = await shotBuf(win, sand);

    /* 留证：把 A/B/差异图落盘，断言失败时能直接看是哪一块在动 */
    try {
      const fs = require("fs");
      const AUD = path.join(BUILD, "..", "_audit");
      fs.writeFileSync(path.join(AUD, "lg-sand-on.png"), PNG.sync.write(A2));
      fs.writeFileSync(path.join(AUD, "lg-sand-off.png"), PNG.sync.write(B2));
      const d = new PNG({ width: A2.width, height: A2.height });
      for (let i = 0; i < A2.data.length; i += 4) {
        const v = Math.min(255, (Math.abs(A2.data[i] - B2.data[i]) + Math.abs(A2.data[i + 1] - B2.data[i + 1]) + Math.abs(A2.data[i + 2] - B2.data[i + 2])) * 2);
        d.data[i] = v; d.data[i + 1] = v; d.data[i + 2] = v; d.data[i + 3] = 255;
      }
      fs.writeFileSync(path.join(AUD, "lg-sand-diff.png"), PNG.sync.write(d));
    } catch (e) { }
    /* 沿"向内第几圈"打一条差异剖面：折射带有多宽、中心到底动不动，一次全看清 */
    const rings = [];
    {
      const W = sand.width, H = sand.height;
      const bins = [[0, 10], [10, 24], [24, 44], [44, 70], [70, 120], [120, 999]];
      const acc = bins.map(() => ({ s: 0, n: 0 }));
      for (let y = 2; y < H - 2; y++) for (let x = 2; x < W - 2; x++) {
        const inset = Math.min(x, y, W - 1 - x, H - 1 - y);
        const b = bins.findIndex(([a, z]) => inset >= a && inset < z);
        if (b < 0) continue;
        const i = (y * A2.width + x) * 4;
        acc[b].s += Math.abs(A2.data[i] - B2.data[i]) + Math.abs(A2.data[i + 1] - B2.data[i + 1]) + Math.abs(A2.data[i + 2] - B2.data[i + 2]);
        acc[b].n++;
      }
      bins.forEach(([a, z], i) => rings.push(`${a}-${z === 999 ? "∞" : z}px:${(acc[i].s / Math.max(1, acc[i].n)).toFixed(1)}`));
    }
    console.log("   [沙盒 rings] " + rings.join("  "));
    const again2 = maxDiff(A2, C2);
    const ring0 = parseFloat(rings[0].split(":")[1]);     /* 0~10px 贴边 */
    const ringMid = parseFloat(rings[3].split(":")[1]);   /* 44~70px */
    const core = parseFloat(rings[5].split(":")[1]);      /* 120px 以内之外 = 正中间那条 */
    console.log("   [沙盒] scale", sand.scale, "| 贴边", ring0, "| 中圈", ringMid, "| 核心", core, "| 关开回环最大差", again2);
    /* 判据写成"剖面形状"而不是"边缘/中心比值"：
       带 url() 的图层栅格化会带一点相位，内圈数值不会是 0，比值法在这种底上恒为 1（踩过）。
       真正靠得住的是：贴边那圈动得最多，越往中间越小，正中心几乎不动。 */
    chk("⑥ 沙盒里折射确实产生了像素位移", ring0 > 10, "ring0=" + ring0);
    chk("⑥b 位移强度从边缘向内递减（贴边 > 中圈 > 核心）", ring0 > ringMid * 1.1 && ringMid > core && core < ring0 * 0.4,
      `ring0=${ring0} ringMid=${ringMid} core=${core}`);
    chk("⑦ 负向对照：关掉再打开，两次截图逐像素一致", again2 <= 2, "maxdiff=" + again2);

    /* 真模态上也必须有变化（只判"有"，不判分布 —— 背景会动，规则 149） */
    await win.evaluate(() => { const h = document.getElementById("__lgsand"); if (h) h.remove(); });
    await win.evaluate(() => document.getElementById("modal-cats").classList.add("show"));
    await sleep(600);
    const realBox = await win.evaluate(() => {
      const m = document.querySelector("#modal-cats .modal").getBoundingClientRect();
      return { x: Math.round(m.x), y: Math.round(m.y), width: Math.round(m.width), height: Math.round(m.height) };
    });
    const R1 = await shotBuf(win, realBox);
    await win.evaluate(() => window.LG.setEnabled(false));
    await sleep(450);
    const R2 = await shotBuf(win, realBox);
    await win.evaluate(() => window.LG.setEnabled(true));
    await sleep(900);
    const rst = diffStats(R1, R2, realBox.width, realBox.height, 34);
    console.log("   [真模态] 边缘带差异", rst.edge, "| 中心", rst.center);
    chk("⑥c 真模态上换掉折射也会改变像素（集成不是空转）", rst.edge > 0.3, "edge=" + rst.edge);

    /* ── ⑨ 开关语义：只摘折射、保留霜 ─────────────────────────────────── */
    const sw = await win.evaluate(async () => {
      const el = document.querySelector("#modal-cats .modal");
      const read = () => {
        const cs = getComputedStyle(el);
        return cs.backdropFilter || cs.webkitBackdropFilter || "";
      };
      window.LG.setEnabled(false);
      await new Promise(r => setTimeout(r, 120));
      const off = read();
      window.LG.setEnabled(true);
      await new Promise(r => setTimeout(r, 120));
      return { off: off, on: read() };
    });
    chk("⑨ 关折射后 blur 仍在、url 消失", /blur\(/.test(sw.off) && !/url\(/.test(sw.off), sw.off);
    chk("⑨b 打开后 url 回来", /url\(/.test(sw.on), sw.on);

    /* ── ⑩ 两套主题都有折射 ───────────────────────────────────────────── */
    const both = [];
    for (const t of ["light", "dark"]) {
      await win.evaluate((t) => window.themeApply(t, false), t);
      await sleep(400);
      both.push(await win.evaluate(() => {
        const el = document.querySelector("#modal-cats .modal");
        const cs = getComputedStyle(el);
        const bf = cs.backdropFilter || cs.webkitBackdropFilter || "";
        return { bf, hasUrl: /url\(["']?#?lgf/.test(bf), theme: document.documentElement.getAttribute("data-theme") };
      }));
    }
    chk("⑩ 亮色主题下折射仍在", both[0].hasUrl && both[0].theme === "light", both[0].bf);
    chk("⑩b 暗色主题下折射仍在", both[1].hasUrl && both[1].theme === "dark", both[1].bf);

    /* ── ⑪ 尺寸变化要重建贴图 ─────────────────────────────────────────── */
    const resz = await win.evaluate(async () => {
      const before = (() => {
        const el = document.querySelector("#modal-cats .modal");
        return { w: el.__lg.W, scale: +el.__lg.dm.getAttribute("scale"), mapW: +el.__lg.img.getAttribute("width") };
      })();
      document.getElementById("modal-cats").classList.remove("show");
      await new Promise(r => setTimeout(r, 250));
      const wide = document.getElementById("modal-pdf");
      wide.classList.add("show");
      await new Promise(r => setTimeout(r, 700));
      const el = document.querySelector("#modal-pdf .modal");
      const after = el.__lg ? { w: el.__lg.W, scale: +el.__lg.dm.getAttribute("scale"), mapW: +el.__lg.img.getAttribute("width") } : null;
      wide.classList.remove("show");
      return { before, after };
    });
    chk("⑪ 不同尺寸的面板各自重建贴图（width 与 scale 不同）",
      !!resz.after && resz.after.w !== resz.before.w && resz.after.mapW !== resz.before.mapW,
      JSON.stringify(resz));

    /* ── ⑧ 画布常驻面板不许挂折射（性能红线） ─────────────────────────── */
    const canvas = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      if (!S.boards.length) S.boards.push({ id: "lgv", name: "lgv", objs: [], bg: "#ffffff", grid: "none", created: Date.now(), updated: Date.now() });
      loadBoard(S.boards[0].id);
      await wait(600);
      try { goCanvas(); } catch (e) { }
      await wait(900);
      const ids = ["toolbar", "zoom-bar", "toolbar-pen"];
      const out = {};
      for (const id of ids) {
        const el = document.getElementById(id);
        if (!el) { out[id] = "(无此元素)"; continue; }
        const cs = getComputedStyle(el);
        out[id] = cs.backdropFilter || cs.webkitBackdropFilter || "none";
        out[id + "__lg"] = !!el.__lg;
      }
      out.lg = document.querySelectorAll(".lg").length;
      return out;
    });
    const badBound = ["toolbar", "zoom-bar", "toolbar-pen"].filter(k => /url\(/.test(canvas[k] || ""));
    chk("⑧ 画布常驻面板没有挂折射（守性能红线）", badBound.length === 0,
      badBound.length ? "违例: " + badBound.join(",") : JSON.stringify(canvas));

    /* ---------- ⑫ 顶栏的材质分工（1.4.131：乳白蒙层的根因）----------
       LG.attach() 会给元素加 `.lg` 类，而 `.lg{background:var(--lg-chip)}` 是 82%/86% 的
       **实底**。它一旦落在承担 backdrop-filter 的那个元素上，就等于"算完折射再用一块近乎
       不透明的板把自己盖掉"：只透出 14%，无论怎么调折射强度都看不出弯折，观感只剩
       "一块乳白 / 深灰的板"。1.4.128~1.4.130 一直调不好就是这个，所以这里必须钉死：
         折射层自己透明 → 着色在它**之上**的 ::before → 内容再压在纱上。 */
    try { goList(); } catch (e) { }
    await sleep(900);
    const mat = await win.evaluate(() => {
      const bar = document.querySelector("#page-list > .l-top") || document.querySelector(".l-top");
      const fx = bar && bar.querySelector(".l-top-fx");
      const main = document.querySelector("#page-list > .l-main") || document.querySelector(".l-main");
      if (!bar || !fx || !main) return { err: "顶栏结构缺失" };
      const cs = getComputedStyle(bar), cf = getComputedStyle(fx);
      const cb = getComputedStyle(bar, "::before");
      const kid = Array.from(bar.children).find(c => !c.classList.contains("l-top-fx"));
      const clear = (v) => /rgba\(0, 0, 0, 0\)|transparent/.test(String(v));
      const pl = document.getElementById("page-list");
      return {
        fxBg: cf.backgroundColor, fxClear: clear(cf.backgroundColor),
        barBg: cs.backgroundColor, barImg: cs.backgroundImage, barClear: clear(cs.backgroundColor) && cs.backgroundImage === "none",
        veilZ: cb.zIndex, veilImg: cb.backgroundImage.slice(0, 16),
        fxZ: cf.zIndex, kidZ: kid ? getComputedStyle(kid).zIndex : "none",
        pos: cs.position, padTop: parseFloat(getComputedStyle(main).paddingTop),
        barH: bar.getBoundingClientRect().height,
        listShown: pl ? getComputedStyle(pl).display : "missing",
        tbh: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--tb-h")) || 0
      };
    });
    chk("⑫ 折射层自己不涂实底（否则折射被自己盖掉 8 成）", mat.fxClear === true, mat.fxBg);
    chk("⑫b 顶栏本体背景透明（否则污染 backdrop 采样，边缘对比度减半）", mat.barClear === true,
      mat.barBg + " / " + mat.barImg);
    chk("⑫c 着色纱压在折射之上（fx z=0 < 纱 z=1 < 内容 z≥2，纱是渐变）",
      Number(mat.fxZ) === 0 && Number(mat.veilZ) === 1 && Number(mat.kidZ) >= 2 && /gradient/.test(mat.veilImg),
      `fx=${mat.fxZ} veil=${mat.veilZ} kid=${mat.kidZ} img=${mat.veilImg}`);
    /* ⚠ 这里**不要求**画廊可见：⑧ 段末尾停在了画布页，goList() 在测试上下文里可能被
       saveAll 打断（display 仍是 none）。而 ⑫ 钉的是纯 CSS 结构契约 ——
       position / padding / z-index 在 display:none 下照样能算出正确值，
       只有 getBoundingClientRect 会归零（barH=0 就是这个原因，别拿它做判据）。 */
    chk("⑫d 顶栏覆盖在滚动区之上，滚动区补足同高 padding（卡片才能从玻璃下穿过）",
      mat.pos === "absolute" && Math.abs(mat.padTop - (mat.tbh + 40)) <= 2,
      `pos=${mat.pos} padTop=${mat.padTop} tb-h=${mat.tbh} list=${mat.listShown}`);

    /* ---------- ⑬ 1.4.132：可点 / 材质 alpha / 色卡一致 ----------
       这一组钉的是本轮的四个根因：
         · 顶栏 `-webkit-app-region:drag` 覆盖整条 ⇒ 后代控件看得见点不到；
         · 卡片 / 笔面板还留着 86~97% 的实底（"乳白"本体）；
         · 色卡与底色两套亮度/饱和系数（"预览有颜色、铺上去是白的"）。 */
    await win.evaluate(() => {
      try {
        if (!document.querySelector(".board-card")) {
          S.boards.push({ id: "__lg132", name: "材质用例", objs: [], bg: "#ffffff", grid: "none", thumb: "", updated: Date.now() });
          goList(); renderBoards();
        }
      } catch (e) { }
    });
    await sleep(500);
    /* 色卡由 galbgInit 在"打开设置栏"时构建，不打开就没有 .galbg-dot */
    await win.evaluate(() => {
      try {
        const r = document.getElementById("settings-rail");
        if (!r.classList.contains("show")) document.getElementById("btn-gal-settings").click();
      } catch (e) { }
    });
    await sleep(900);
    const m132 = await win.evaluate(() => {
      const de = document.documentElement;
      const cs = getComputedStyle(de);
      const alphaOf = (el) => {
        if (!el) return -1;
        const cs2 = getComputedStyle(el);
        /* 卡片/工具栏的底色是 linear-gradient ⇒ backgroundColor 是 transparent，
           真正的 alpha 在第一层渐变里。两处都要看，取更小的那个（更透的一层）。 */
        const src = [String(cs2.backgroundColor), String(cs2.backgroundImage)].join(" ");
        const all = [...src.matchAll(/rgba?\(([^)]+)\)/g)]
          .map(m => m[1].split(",").map(x => parseFloat(x)))
          .map(p => (p.length > 3 ? p[3] : 1))
          .filter(a => a > 0);
        if (all.length) return Math.min(...all);
        const m = String(cs2.backgroundColor).match(/rgba?\(([^)]+)\)/);
        if (!m) return -1;
        const p = m[1].split(",").map(x => parseFloat(x));
        return p.length > 3 ? p[3] : 1;
      };
      const bar = document.querySelector("#page-list .l-top") || document.querySelector(".l-top");
      const bad = [];
      if (bar) {
        bar.querySelectorAll("*").forEach(el => {
          if (el.classList.contains("l-top-fx")) return;
          if (getComputedStyle(el).webkitAppRegion === "drag") bad.push(el.id || el.className || el.tagName);
        });
      }
      /* 1.4.133：拖窗手柄改成 .l-top 的**兄弟节点**（实测：放进顶栏内部或挂在
         顶栏自身上，都会把整条 46px 变成 HTCAPTION，按钮就点不动了）。
         这里顺手量一下手柄右缘有没有盖到「＋ 新建」。 */
      const grip = document.querySelector("#page-list>.gal-drag");
      const nb = document.getElementById("btn-gal-new");
      const gripInfo = grip ? {
        drag: getComputedStyle(grip).webkitAppRegion,
        right: Math.round(grip.getBoundingClientRect().right),
        z: getComputedStyle(grip).zIndex
      } : null;
      const newLeft = nb ? Math.round(nb.getBoundingClientRect().left) : -1;
      /* ① 先把图片背景切成"无"，量卡片/工具栏的玻璃不透明度（默认图模式下卡片
         是不透明瓷盘，那是另一条设计，不能拿来判"有没有变白卡"） */
      const hadImg = document.documentElement.getAttribute("data-galimg");
      try { galbgImgApply("none", false); } catch (e) { }
      return {
        barDragBad: bad.slice(0, 5),
        barSelf: bar ? getComputedStyle(bar).webkitAppRegion : "none",
        grip: gripInfo, newLeft: newLeft,
        cardAlpha: alphaOf(document.querySelector(".board-card")),
        tbAlpha: alphaOf(document.getElementById("toolbar")),
        popInk: alphaOf(document.getElementById("pop-ink")),
        galSb: (cs.getPropertyValue("--gal-sb") || "").trim(),
        dotA: (cs.getPropertyValue("--gal-dot-a") || "").trim(),
        l1: (cs.getPropertyValue("--gal-l1") || "").trim(),
        dotBg: (() => { const d = document.querySelector(".galbg-dot:not(.galbg-custom)"); return d ? getComputedStyle(d).backgroundImage.slice(0, 30) : "none"; })(),
        hadImg: hadImg
      };
    });
    chk("⑬ 顶栏后代没有残留 drag 区（否则菜单项/图标 span 点不动）",
      m132.barDragBad.length === 0, JSON.stringify(m132.barDragBad));
    chk("⑬b 顶栏自身 no-drag（drag 挂上去=整条变标题栏，按钮全点不动）", m132.barSelf === "no-drag", m132.barSelf);
    chk("⑬b2 拖窗手柄是顶栏的兄弟节点、且没盖到「＋ 新建」",
      !!m132.grip && m132.grip.drag === "drag" && m132.grip.right <= m132.newLeft,
      JSON.stringify(m132.grip) + " newLeft=" + m132.newLeft);
    chk("⑬c 卡片填充 ≤ 62%（不是白卡；已切到纯色背景再量）", m132.cardAlpha >= 0 && m132.cardAlpha <= 0.62, "alpha=" + m132.cardAlpha);
    chk("⑬d 笔面板不再是 97% 白（改前是 rgba(250,252,255,.97)）",
      m132.popInk >= 0 && m132.popInk <= 0.62, "alpha=" + m132.popInk);
    chk("⑬e 色卡与底色共用同一组令牌（--gal-sb 有值 / 亮度档位一致）",
      parseFloat(m132.galSb) > 0 && !!m132.dotA && m132.dotA === m132.l1 && /gradient/.test(m132.dotBg),
      `sb=${m132.galSb} dot=${m132.dotA} l1=${m132.l1} bg=${m132.dotBg}`);

    /* ⑭ 默认背景图（1.4.133 新增）：纯白底 + ZCL 字标，随主题换反色版 */
    const mDef = await win.evaluate(`(function(){
      const d=document.documentElement;
      const lay=document.getElementById("gal-img-layer");
      const info=(attr,bg)=>({ attr:attr, bg:bg, len:(bg||"").length });
      const before = info(d.getAttribute("data-galimg"), (lay.style.backgroundImage||"").slice(0,40));
      const lenBefore = (lay.style.backgroundImage||"").length;
      galbgImgApply("default", false);
      const def = { attr:d.getAttribute("data-galimg"), len:(lay.style.backgroundImage||"").length,
                    svg:/svg%2Bxml|svg\\+xml/.test(lay.style.backgroundImage||"") };
      const dark = d.getAttribute("data-theme")==="dark";
      themeApply(dark?"light":"dark", false);
      const other = (lay.style.backgroundImage||"");
      themeApply(dark?"dark":"light", false);
      galbgImgApply("none", false);
      const none = { attr:d.getAttribute("data-galimg"), bg:(lay.style.backgroundImage||"") };
      galbgImgApply("default", false);
      return { before:before, lenBefore:lenBefore, def:def, diffTheme: other!==(lay.style.backgroundImage||""), none:none };
    })()`);
    chk("⑭ 默认背景是内置 SVG 图（纯白底 ZCL 字标）",
      mDef.def.attr === "d" && mDef.def.len > 500 && mDef.def.svg, JSON.stringify(mDef.def));
    chk("⑭b 亮/暗两套主题的默认图不同（黑字白底 / 白字黑底）", mDef.diffTheme === true, "diffTheme=" + mDef.diffTheme);
    chk("⑭c 清除图片后 data-galimg 消失、图层清空",
      !mDef.none.attr && mDef.none.bg === "", JSON.stringify(mDef.none));

    /* ── ⑮ 卡片玻璃的材质（1.4.135：用户"再透一点 / 太毛玻璃 / 字标别柔化"）──
       模糊是折射的稀释剂：18px 时边缘那圈弯折被整块抹平，观感就是毛玻璃；
       填充 alpha 决定"背景透不透"；字标图层一旦加了 blur，整页变成一团雾，
       而且卡片缝隙里（锐利）和卡片里（模糊）会成为同一个图形的两种质感。 */
    const mGl = await win.evaluate(`(function(){
      const card=document.querySelector(".board-card");
      if(!card) return { err:"没有卡片" };
      const cs=getComputedStyle(card);
      const bf=cs.backdropFilter||cs.webkitBackdropFilter||"";
      const pick=(s,re)=>{ const m=s.match(re); return m?parseFloat(m[1]):-1; };
      const am=(cs.backgroundImage||"").match(/rgba\\(\\s*\\d+\\s*,\\s*\\d+\\s*,\\s*\\d+\\s*,\\s*([\\d.]+)\\s*\\)/);
      const lay=document.getElementById("gal-img-layer");
      /* 缩略图透明度：不依赖当前有没有带图的板（空板画廊里 .board-thumb 里可能没有
         img）。规则是 html[data-theme] .board-thumb img，与板卡本身无关，
         临时造一个游离的探针元素就能量到，测完立刻摘掉。 */
      let thumbOp=-1;
      try{
        const probe=document.createElement("div");
        probe.className="board-thumb";
        const pim=document.createElement("img");
        probe.appendChild(pim);
        (document.body||document.documentElement).appendChild(probe);
        thumbOp=parseFloat(getComputedStyle(pim).opacity);
        probe.remove();
      }catch(e){}
      /* 背景 SVG 里不同色值的个数：纯色底 1~2 个，带四角光晕的 ≥ 6 个 */
      let bgSrc=""; try{ bgSrc=decodeURIComponent((lay&&lay.style.backgroundImage)||""); }catch(e){}
      const cols={}; (bgSrc.match(/#[0-9a-fA-F]{6}/g)||[]).forEach(function(s){ cols[s.toLowerCase()]=1; });
      return {
        bf:bf,
        blur:pick(bf,/blur\\(([\\d.]+)px\\)/),
        /* 1.4.137：卡面不挂霜之后，厚度由 ::after 承担 —— 断言的落点跟着搬 */
        aftBlur:pick((getComputedStyle(card,"::after").backdropFilter||getComputedStyle(card,"::after").webkitBackdropFilter||""),/blur\\(([\\d.]+)px\\)/),
        hasUrl:/url\\(/.test(bf),
        fillA:am?parseFloat(am[1]):-1,
        layFilter:lay?getComputedStyle(lay).filter:"(无图层)",
        thumbOp:thumbOp,
        bgColors:Object.keys(cols).length,
        galAttr:document.documentElement.getAttribute("data-galimg")
      };
    })()`);
    chk("⑮ 文字片霜的模糊 ≤ 8px（再大就退化成毛玻璃）",
      mGl.aftBlur > 0 && mGl.aftBlur <= 8, "afterBlur=" + mGl.aftBlur + "px / 卡面=" + mGl.bf);
    chk("⑮a 卡面自己**不**挂常驻霜（1.4.137：面积 -79%，模糊交给文字片）",
      mGl.blur < 0 || mGl.bf === "none" || mGl.bf === "", "卡面=" + mGl.bf);
    chk("⑮b 卡面填充 alpha ≤ 0.14（背景必须真的透出来）",
      mGl.fillA >= 0 && mGl.fillA <= 0.14, "alpha=" + mGl.fillA);
    chk("⑮c 默认背景的字标图层不加模糊（保持锐利）",
      !/blur\(/.test(mGl.layFilter || ""), mGl.layFilter);
    chk("⑮d 缩略图本身也透（opacity < 1，否则卡片 90% 面积仍是白塑料）",
      mGl.thumbOp > 0 && mGl.thumbOp < 1, "thumb opacity=" + mGl.thumbOp);
    chk("⑮e 默认背景有颜色层次（不是纯色底 —— 纯白底上玻璃无处可透）",
      mGl.bgColors >= 4, "色值数=" + mGl.bgColors);

    /* ── ⑯ 滚动不许改变卡片材质 ───────────────────────────────────────────
       1.4.134 用 `html.lgc-scroll` 做滚动让位（滚起来只剩霜、停手 140ms 才挂回），
       用户实测的反应是"折射不是实时的，而是我停止滚动才更新"。
       1.4.137 把折射改成 hover 触发之后，**稳态**本来就没有位移滤镜可让，
       这条的语义跟着变成"滚动前后材质逐字节相同，不许有任何让位类"——
       比原来更严：原来只查 url 在不在，现在还查霜和填充有没有变。 */
    await win.mouse.move(4, 660);
    await sleep(260);
    const mRt = await win.evaluate(async () => {
      const de = document.documentElement;
      const card = document.querySelector(".board-card");
      if (!card) return { err: "没有卡片" };
      const read = () => {
        const cs = getComputedStyle(card);
        const af = getComputedStyle(card, "::after");
        return (cs.backdropFilter || cs.webkitBackdropFilter || "") + "|" + (af.backdropFilter || af.webkitBackdropFilter || "");
      };
      const before = read();
      const main = document.querySelector("#page-list > .l-main") || document.querySelector(".l-main");
      if (main) main.dispatchEvent(new Event("scroll", { bubbles: true }));
      document.dispatchEvent(new Event("scroll", { bubbles: true }));
      await new Promise(r => setTimeout(r, 40));
      const during = { bf: read(), cls: de.classList.contains("lgc-scroll") };
      await new Promise(r => setTimeout(r, 280));
      return { before: before, during: during, after: read(), clsAfter: de.classList.contains("lgc-scroll") };
    });
    chk("⑯ 滚动前后卡片材质完全一致（不做任何让位）",
      mRt.before === mRt.during.bf && mRt.before === mRt.after
      && !mRt.during.cls && !mRt.clsAfter,
      `稳定=${mRt.before === mRt.during.bf && mRt.before === mRt.after} cls=${mRt.during.cls}/${mRt.clsAfter}`);

    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
    await browser.close();
    process.exit(fail ? 1 : 0);
  } catch (e) {
    console.error("ERR", e && e.stack || e);
    try { proc.kill(); } catch (e2) { }
    process.exit(2);
  } finally { try { proc.kill(); } catch (e) { } }
})();
