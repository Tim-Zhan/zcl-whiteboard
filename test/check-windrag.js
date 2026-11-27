/* 顶栏拖窗手柄回归（1.4.144）
   用户：「现在最上方没有按钮的地方也无法拖动窗口。我需要最上方无交互按钮的地方都可以拖动视窗。」

   判据用 Windows 自己的命中测试（`_hittest.py`，发 WM_NCHITTEST）：
     1 = HTCLIENT  → 客户区，鼠标事件进渲染进程（能点、能画）
     2 = HTCAPTION → 被当标题栏，浏览器进程拿去做"拖窗口"
   为什么不能用页面事件：`app-region` 是浏览器进程层的判定，被判成 caption 的那一下
   渲染进程**根本收不到** pointerdown —— 用事件数不出来（规则 186、195）。

   覆盖：
     ① 画廊顶栏有多段手柄（原来只有标题那段 132px）
     ② 最宽的一段 ≥200px（搜索框右侧那一大片空白，用户报的就是它）
     ③ 每个手柄中心 = HTCAPTION
     ④ 每个按钮/输入框中心仍 = HTCLIENT（不许为了能拖把按钮吃掉）
     ⑤ 顶栏里"离任何按钮都 >8px"的空白点全部 = HTCAPTION
     ⑥ 画布页：中间整段空白可拖、三个圆钮仍可点
     ⑦ 画布页最上 12px 仍是 HTCLIENT（规则 195：那里拖是移动画布，不是移动窗口）
     ⑧ 反证：把最大那段手柄 display:none 后，同一个点立刻退回 HTCLIENT
        —— 证明⑤测的确实是手柄，不是环境噪声

   用法：node verify/check-windrag.js */
const { spawn, execFileSync } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9672);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* 一次问一批点；python 非 0 退出时 stdout 里仍有 JSON（_osclick 那套经验） */
function hit(pid, pts) {
  if (!pts.length) return [];
  const args = [path.join(__dirname, "_hittest.py"), String(pid)]
    .concat(pts.map(p => Math.round(p[0]) + "," + Math.round(p[1])));
  let out = "";
  try { out = execFileSync("python", args, { encoding: "utf8" }); }
  catch (e) { out = (e && e.stdout) || ""; }
  try { return (JSON.parse(out).res || []); } catch (e) { return []; }
}
const HTCLIENT = 1, HTCAPTION = 2;

(async () => {
  let pass = 0, fail = 0;
  const ok = (c, m, x) => { if (c) { pass++; console.log("  PASS " + m + (x ? "   [" + x + "]" : "")); } else { fail++; console.log("  FAIL " + m + (x ? "   [" + x + "]" : "")); } };
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-windrag-" + process.pid)], { stdio: "ignore", env });
  const PID = proc.pid;
  try {
    let ready = false;
    for (let i = 0; i < 150 && !ready; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); ready = r.ok; } catch (e) { } if (!ready) await sleep(400); }
    if (!ready) throw new Error("CDP 未就绪");
    const br = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = br.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || br.contexts()[0].pages()[0];
    await win.waitForFunction(() => typeof window.newBoard === "function", { timeout: 40000 });
    await sleep(1500);
    const errs = []; win.on("pageerror", e => errs.push(String((e && e.message) || e)));

    /* ---- 画廊页 ---- */
    await win.evaluate(() => {
      try { document.getElementById("splash")?.remove(); } catch (e) { }
      S.boards = [];
      for (let i = 0; i < 4; i++) S.boards.push({ id: "wr" + i, name: "拖窗 " + i, objs: [], bg: "#ffffff", grid: "none", updated: Date.now() - i * 1000 });
      try { goList(); } catch (e) { }
      try { winDragSync(); } catch (e) { }
    });
    await sleep(900);
    const gal = await win.evaluate(() => {
      const host = document.querySelector("#page-list"), bar = host.querySelector(".l-top");
      const b = bar.getBoundingClientRect(), cs = getComputedStyle(bar);
      const vis = e => getComputedStyle(e).display !== "none" && getComputedStyle(e).visibility !== "hidden";
      const grips = [...host.querySelectorAll(":scope>.gal-drag")].filter(vis).map(e => {
        const r = e.getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height };
      });
      const hits = [...bar.querySelectorAll("button,input,textarea,select,a,[contenteditable='true'],.gal-tools,.gt-search,.gt-sort-wrap")]
        .map(e => { const r = e.getBoundingClientRect(); return { id: e.id || String(e.className), l: r.left, r: r.right, cx: r.left + r.width / 2, cy: r.top + r.height / 2, w: r.width }; })
        .filter(o => o.w > 0 && o.cy > b.top && o.cy < b.top + b.height);
      return {
        bar: { l: b.left, r: b.right, t: b.top, h: b.height, padR: parseFloat(cs.paddingRight) || 0 },
        grips: grips, hits: hits, dsf: devicePixelRatio, iw: innerWidth
      };
    });

    /* 手柄中心 + 按钮中心 + 全条空白采样（离任何 hit >8px 的才算空白） */
    const EDGE = 8;
    let widest = gal.grips.slice().sort((a, b) => b.w - a.w)[0] || null;
    const blank = [];
    for (let x = gal.bar.l + 2; x < gal.bar.r - gal.bar.padR - 2; x += 8) {
      if (gal.hits.some(h => x > h.l - EDGE && x < h.r + EDGE)) continue;
      blank.push([x, gal.bar.t + gal.bar.h / 2]);
    }
    /* 用户报的那两片空白：搜索框（可见圆角框，max-width 320）左右两侧 */
    const srch = gal.hits.find(h => h.id === "gal-search");
    const sidePts = srch ? [[srch.l - 20, srch.cy], [srch.r + 20, srch.cy]] : [];
    const pts = []
      .concat(gal.grips.map(g => [g.x + g.w / 2, g.y + g.h / 2]))
      .concat(gal.hits.map(h => [h.cx, h.cy]))
      .concat(blank)
      .concat(sidePts);
    const res = hit(PID, pts);
    ok(res.length === pts.length, "① 命中测试可用（WM_NCHITTEST 有应答）", res.length + "/" + pts.length + " 点  dsf=" + gal.dsf + " iw=" + gal.iw);

    const nG = gal.grips.length, nH = gal.hits.length;
    const gRes = res.slice(0, nG), hRes = res.slice(nG, nG + nH), bRes = res.slice(nG + nH, nG + nH + blank.length);
    const sRes = res.slice(nG + nH + blank.length);
    const firstBad = arr => (arr.find(r => r && r.hit !== HTCAPTION) || {});
    ok(nG >= 2, "② 画廊顶栏有多段拖窗手柄（原来只有标题那一段）",
      "段数=" + nG + "  宽=" + gal.grips.map(g => Math.round(g.w)).join("/"));
    ok(sRes.length === 2 && sRes.every(r => r && r.hit === HTCAPTION),
      "③ 搜索框左右两侧各 20px 都能拖（用户报的就是这两片）",
      (sRes.map(r => r && r.name).join("/") || "无") + "  最宽段=" + (widest ? Math.round(widest.w) + "px" : "-"));
    ok(gRes.length > 0 && gRes.every(r => r.hit === HTCAPTION), "④ 每个手柄中心 = HTCAPTION（真的能拖）",
      JSON.stringify(gRes.map(r => r.hit)));
    const badH = gal.hits.filter((h, i) => hRes[i] && hRes[i].hit !== HTCLIENT);
    ok(badH.length === 0, "⑤ 每个按钮/输入框中心仍 = HTCLIENT（没被手柄吃掉）",
      badH.length ? badH.map(h => h.id + "@" + Math.round(h.cx)).join(",") : "共 " + nH + " 个");
    const badB = bRes.filter(r => r.hit !== HTCAPTION);
    ok(bRes.length >= 12 && badB.length === 0, "⑥ 顶栏空白（离按钮 >8px）= HTCAPTION",
      badB.length ? "失败 " + badB.length + " 点，首个 x=" + badB[0].css[0] : "采样 " + bRes.length + " 点全部 caption");

    /* ⑧ 反证：撤掉最宽那段手柄，同一个点必须退回 HTCLIENT */
    let proof = null;
    if (widest) {
      const px = Math.round(widest.x + widest.w / 2), py = Math.round(widest.y + widest.h / 2);
      await win.evaluate(idx => {
        const els = [...document.querySelectorAll("#page-list>.gal-drag")].filter(e => getComputedStyle(e).display !== "none");
        els.sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width);
        if (els[0]) { els[0].dataset.prevDisplay = els[0].style.display; els[0].style.display = "none"; }
      });
      await sleep(500);
      proof = hit(PID, [[px, py]])[0];
      await win.evaluate(() => {
        const e = [...document.querySelectorAll("#page-list>.gal-drag")].find(x => x.dataset.prevDisplay !== undefined);
        if (e) { e.style.display = e.dataset.prevDisplay || ""; delete e.dataset.prevDisplay; }
      });
      await sleep(400);
    }
    ok(proof && proof.hit === HTCLIENT, "⑧ 反证：撤掉该手柄后同一点退回 HTCLIENT（判据不空转）",
      proof ? proof.name : "未测到");

    /* ---- 画布页 ---- */
    await win.evaluate(() => { try { goCanvas(); } catch (e) { } try { winDragSync(); } catch (e) { } });
    await sleep(1000);
    const cav = await win.evaluate(() => {
      const host = document.querySelector("#page-canvas"), bar = host.querySelector(".c-top");
      const b = bar.getBoundingClientRect(), cs = getComputedStyle(bar);
      const vis = e => getComputedStyle(e).display !== "none" && getComputedStyle(e).visibility !== "hidden";
      const grips = [...host.querySelectorAll(":scope>.c-drag")].filter(vis).map(e => {
        const r = e.getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height };
      });
      const btns = [...bar.querySelectorAll("button,[contenteditable='true']")].filter(vis).map(e => {
        const r = e.getBoundingClientRect();
        return { id: e.id, l: r.left, r: r.right, cx: r.left + r.width / 2, cy: r.top + r.height / 2, w: r.width };
      });
      return { bar: { l: b.left, r: b.right, t: b.top, h: b.height, padR: parseFloat(cs.paddingRight) || 0 }, grips, btns, iw: innerWidth };
    });
    const back = cav.btns.find(b => b.id === "btn-back");
    const avatar = cav.btns.find(b => b.id === "btn-avatar");
    const more = cav.btns.find(b => b.id === "btn-app-more");
    const cavPts = []
      .concat(cav.btns.map(b => [b.cx, b.cy]))
      .concat(cav.grips.map(g => [g.x + g.w / 2, g.y + g.h / 2]))
      .concat(back ? [[back.r + 80, cav.bar.t + cav.bar.h / 2]] : [])
      .concat(avatar ? [[avatar.l - 80, cav.bar.t + cav.bar.h / 2]] : [])
      .concat([[Math.round(cav.iw / 2), 6]]);
    const cres = hit(PID, cavPts);
    const nb = cav.btns.length, ng = cav.grips.length;
    const cBtn = cres.slice(0, nb), cGrip = cres.slice(nb, nb + ng);
    const cTail = cres.slice(nb + ng);
    console.log("  画布：按钮=" + cav.btns.map(b => b.id).join(",") + "  手柄=" + cav.grips.map(g => Math.round(g.w)).join("/") +
      "  结果=" + JSON.stringify(cres.map(r => r && r.hit)));
    ok(nb >= 3 && cBtn.every(r => r && r.hit === HTCLIENT), "⑦ 画布页三个圆钮仍能点（HTCLIENT）",
      cBtn.map(r => r && r.hit).join(","));
    ok(ng >= 1 && cGrip.every(r => r && r.hit === HTCAPTION), "⑨ 画布页顶栏空白手柄 = HTCAPTION（中间整段都能拖）",
      "段数=" + ng + " 宽=" + cav.grips.map(g => Math.round(g.w)).join("/"));
    ok(cTail.length === 3 && cTail[0] && cTail[0].hit === HTCAPTION && cTail[1] && cTail[1].hit === HTCAPTION,
      "⑩ 返回钮右侧 80px、账户钮左侧 80px 都能拖",
      cTail.slice(0, 2).map(r => r && r.name).join(" / "));
    /* y=6 落在窗口上边框的 resize 热区（HTTOP，拉窗口高度）—— 那是另一件事，
       规则 195 要的是"别被当成标题栏去拖窗口"，所以判据是 **≠ HTCAPTION**。 */
    ok(cTail[2] && cTail[2].hit !== HTCAPTION, "⑪ 最上 12px 不归拖窗（HTCLIENT/HTTOP 都可以，规则 195 不回退）",
      cTail[2] ? cTail[2].name + " @y=6" : "未测到");

    ok(errs.length === 0, "⑫ 无页面异常", errs.slice(0, 2).join(" | "));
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
