/* 画廊性能地板（1.4.137）
   ── 为什么不用"帧时"当判据 ───────────────────────────────────────────────
   用户反馈"画廊掉帧严重"，但同一台机器上滚动的帧时测量噪声有 ±8ms
   （120 卡 / dsf1.5 下 p95 在三轮里能跳 17.3 → 27.1 → 18.7），1~2ms 的
   改善会被噪声整个盖住。所以这里守的是**确定性的结构指标**：
   每帧要被换成 backdrop 采样的像素总面积 = Σ(元素面积) —— 它只由 DOM 与
   计算样式决定，测几次都一样，也能长期防回退（下次谁再给卡片加常驻
   backdrop-filter，这条会直接红）。
   ── 判据 ──────────────────────────────────────────────────────────────────
   ① 稳态卡面**没有** backdrop-filter（模糊交给底部文字片，面积 -79%）
   ② 底部文字片 ::after 仍有霜（玻璃的"厚"必须留在 chrome 上）
   ③ 视口内所有卡的 backdrop 采样面积 < 阈值（默认 1 张卡那么大的 8 倍）
   ④ hover 那张卡挂上了 url(#lgc-f)（折射没被删掉，只是改成按需）
   ⑤ 指针移走后 url 消失（稳态回到零位移滤镜）
   ⑥ 多选态 .picked 只有霜、没有 url（全选 200 张时不能有 200 个位移滤镜）
   ⑦ 入场 620ms 内 html.g-enter 生效，之后自动摘除
   ⑧ 共享位移图已建好（#lgc-f + lgc-on），否则 hover 第一次会现算
   用法：node verify/check-galperf.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9459;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 100; i++) {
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

/* 视口内"每帧要换 backdrop 采样"的面积：卡面与文字片分开算。
   ⚠ 只读元素自己的 computed style 会漏掉 ::after —— 而文字片正是现在
   唯一常驻的那层霜，漏了它这条断言就是空的。 */
const AREA_PROBE = `(function(){
  const vh=innerHeight, vw=innerWidth;
  let card=0, cardN=0, hover=0, hoverN=0, after=0, afterN=0, list=[];
  /* 1.4.139：new-card 单独一档。它是**空壳**（只有 + 号和四个字，没有缩略图要
     保护），全屏只有 1 张，所以刻意保留常驻霜 —— 摘掉之后它就是一圈虚线，
     "新建白板框效果没了"。判据转而约束"只准 1 张、霜 ≤6px"。 */
  let nc=0, ncN=0, ncBlur=0;
  document.querySelectorAll("#page-list .board-card, #page-list .new-card").forEach(function(el){
    const r=el.getBoundingClientRect();
    const visW=Math.max(0,Math.min(r.right,vw)-Math.max(r.left,0));
    const visH=Math.max(0,Math.min(r.bottom,vh)-Math.max(r.top,0));
    if(visW<2||visH<2) return;
    const bf=getComputedStyle(el).backdropFilter||getComputedStyle(el).webkitBackdropFilter||"";
    const isHover=el.matches(":hover");
    const isNew=el.classList.contains("new-card");
    if(bf && bf!=="none"){
      const a=Math.round(visW*visH);
      /* hover 那张是设计允许的（1 张），单独记；其余一律算违规 */
      if(isHover){ hover+=a; hoverN++; }
      else if(isNew){
        nc+=a; ncN++;
        const mb=/blur\\(([\\d.]+)px\\)/.exec(bf);
        if(mb) ncBlur=Math.max(ncBlur, parseFloat(mb[1]));
      }
      else { card+=a; cardN++; list.push({ cls:String(el.className), bf:bf.slice(0,44) }); }
    }
    const afs=getComputedStyle(el,"::after");
    const af=afs.backdropFilter||afs.webkitBackdropFilter||"";
    if(af && af!=="none"){
      /* ::after 的高度由 CSS 给（64px），宽度跟卡片一致 */
      const ah=parseFloat(afs.height)||64;
      after+=Math.round(visW*Math.min(ah,visH)); afterN++;
    }
  });
  return { card:card, cardN:cardN, hover:hover, hoverN:hoverN, after:after, afterN:afterN,
           nc:nc, ncN:ncN, ncBlur:ncBlur, list:list };
})()`;

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const ud = path.join(os.tmpdir(), "wbv-galperf-" + process.pid);
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1.5", "--wb-welcome=off",
    "--window-position=-3200,-3200", /* 后台跑，不抢用户焦点 */
    "--user-data-dir=" + ud], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP("http://127.0.0.1:" + PORT);
    const c0 = browser.contexts()[0];
    const win = c0.pages().find(p => /Whiteboard/i.test(p.url())) || c0.pages()[0];
    await win.waitForFunction(() => typeof window.newBoard === "function", { timeout: 40000 });
    await sleep(1500);

    await win.evaluate(() => {
      const mk = () => {
        const c = document.createElement("canvas"); c.width = 520; c.height = 330;
        const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, 520, 330);
        g.fillStyle = "#222"; g.font = "13px sans-serif";
        for (let k = 0; k < 8; k++) g.fillText("6. 已知抛物线 y²=2px 的焦点为 F", 40, 60 + k * 32);
        return c.toDataURL("image/png");
      };
      S.boards = [];
      for (let i = 0; i < 40; i++) S.boards.push({ id: "g" + i, name: "白板 " + i, objs: [], bg: "#fff", grid: "none", thumb: mk(), updated: Date.now() - i * 6e4 });
      try { goList(true); } catch (e) { }
      try { document.getElementById("splash")?.remove(); } catch (e) { }
      const lay = document.getElementById("gal-img-layer");
      const bc = document.createElement("canvas"); bc.width = 1280; bc.height = 820;
      const bg = bc.getContext("2d"); const gr = bg.createLinearGradient(0, 0, 1280, 820);
      gr.addColorStop(0, "#2b4a7d"); gr.addColorStop(1, "#a9563a");
      bg.fillStyle = gr; bg.fillRect(0, 0, 1280, 820);
      if (lay) lay.style.backgroundImage = 'url("' + bc.toDataURL("image/jpeg", .8) + '")';
      document.documentElement.setAttribute("data-galimg", "1");
    });
    await sleep(1400);
    await win.evaluate(() => { window.LGCARD && window.LGCARD.build && window.LGCARD.build(); }).catch(() => { });
    await sleep(700);

    /* ── ⑦ 入场态（g-enter 应该在 620ms 内存在） ─────────────────────────── */
    const enterOn = await win.evaluate(() => document.documentElement.classList.contains("g-enter"));
    await win.evaluate(() => { try { goList(true); } catch (e) { } });
    await sleep(120);
    const enterRight = await win.evaluate(() => ({
      cls: document.documentElement.classList.contains("g-enter"),
      cardBf: (function () {
        const c = document.querySelector("#page-list .board-card");
        if (!c) return "";
        const cs = getComputedStyle(c);
        return (cs.backdropFilter || cs.webkitBackdropFilter || "");
      })()
    }));
    chk("⑦ 进画廊后 120ms 处于入场态（html.g-enter）", enterRight.cls === true);
    chk("⑦b 入场期间卡面不挂霜（正在淡入，看不见却要付重采样的钱）",
      !enterRight.cardBf || enterRight.cardBf === "none", enterRight.cardBf);
    await sleep(900);
    const enterOff = await win.evaluate(() => document.documentElement.classList.contains("g-enter"));
    chk("⑦c 620ms 后入场态自动摘除（稳态不吃这条规则）", enterOff === false);

    /* ── ① 稳态卡面不挂霜 ────────────────────────────────────────────────── */
    const base = await win.evaluate(`(function(){
      const c=document.querySelector("#page-list .board-card");
      if(!c) return {err:"没有卡片"};
      const cs=getComputedStyle(c);
      const bf=cs.backdropFilter||cs.webkitBackdropFilter||"";
      return { bf:bf, area:Math.round(c.getBoundingClientRect().width*c.getBoundingClientRect().height) };
    })()`);
    chk("① 稳态卡面没有 backdrop-filter", !!base.bf && (base.bf === "none" || base.bf === ""), base.bf);

    /* ── ② 文字片仍有霜 ──────────────────────────────────────────────────── */
    const afterBf = await win.evaluate(`(function(){
      const c=document.querySelector("#page-list .board-card");
      if(!c) return "";
      return getComputedStyle(c,"::after").backdropFilter||getComputedStyle(c,"::after").webkitBackdropFilter||"";
    })()`);
    chk("② 底部文字片仍有霜（玻璃厚度留在 chrome 上）", /blur\(\s*[1-9]/.test(afterBf || ""), afterBf);

    /* ── ③ 视口内采样面积 ───────────────────────────────────────────────── */
    /* 先把指针挪开，否则 hover 那张会把卡面面积算进来 */
    await win.mouse.move(4, 660);
    await sleep(350);
    const area = await win.evaluate(AREA_PROBE);
    const oneCard = base.area || 81500;
    const budget = oneCard * 8;
    chk("③ 稳态视口内没有任何卡面挂 backdrop-filter（Hover 那张除外）",
      area.card === 0, "card=" + area.card + " n=" + area.cardN + (area.list.length ? " " + JSON.stringify(area.list) : ""));
    /* 1.4.139：新建卡是唯一的例外 —— 空壳、全屏 1 张、刻意保留玻璃
       （1.4.138 把它一起摘了霜，用户："新建白板框效果没了"）。
       约束落在"只准 1 张 + 霜 ≤6px + 面积不超过 1.4 张卡"。 */
    chk("③a 新建卡保留玻璃（恰好 1 张、霜 ≤6px）",
      area.ncN === 1 && area.ncBlur > 0 && area.ncBlur <= 6,
      "ncN=" + area.ncN + " blur=" + area.ncBlur + " area=" + area.nc);
    chk("③b 最多只有 1 张 hover 在付费",
      area.hoverN <= 1, "hoverN=" + area.hoverN);
    chk("③c 文字片的总采样面积在预算内（< 8 张卡的面积）",
      area.after > 0 && area.after < budget, "after=" + area.after + " budget=" + budget + " n=" + area.afterN);

    /* ── ⑥ 多选态只有霜、没有 url ───────────────────────────────────────── */
    const picked = await win.evaluate(`(function(){
      const c=document.querySelector("#page-list .board-card");
      if(!c) return "";
      c.classList.add("picked");
      const bf=getComputedStyle(c).backdropFilter||getComputedStyle(c).webkitBackdropFilter||"";
      c.classList.remove("picked");
      return bf;
    })()`);
    chk("⑥ 多选态（.picked）只有霜、没有位移滤镜", /blur\(/.test(picked || "") && !/url\(/.test(picked || ""), picked);

    /* ── ④⑤ hover 折射 ─────────────────────────────────────────────────── */
    const ctr = await win.evaluate(() => {
      const r = document.querySelector("#page-list .board-card").getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    await win.mouse.move(ctr.x, ctr.y);
    await sleep(500);
    const hov = await win.evaluate(`(function(){
      const c=document.querySelector("#page-list .board-card");
      const cs=getComputedStyle(c);
      return { bf:cs.backdropFilter||cs.webkitBackdropFilter||"", hovered:c.matches(":hover") };
    })()`);
    chk("④ hover 的卡挂上了折射（url(#lgc-f) + blur）",
      hov.hovered === true && /url\(/.test(hov.bf) && /blur\(/.test(hov.bf), hov.bf);
    await win.mouse.move(4, 660);
    await sleep(500);
    const off = await win.evaluate(`(function(){
      const c=document.querySelector("#page-list .board-card");
      const cs=getComputedStyle(c);
      return { bf:cs.backdropFilter||cs.webkitBackdropFilter||"", hovered:c.matches(":hover") };
    })()`);
    chk("⑤ 指针移走后折射消失（稳态零位移滤镜）",
      off.hovered === false && !/url\(/.test(off.bf), off.bf);

    /* ── ⑧ 共享位移图已建好 ─────────────────────────────────────────────── */
    const mapReady = await win.evaluate(() => ({
      on: document.documentElement.classList.contains("lgc-on"),
      fil: !!document.getElementById("lgc-f"),
      img: !!document.getElementById("lgc-m"),
      href: (function () {
        const e = document.getElementById("lgc-m");
        return e ? String(e.getAttribute("href") || e.getAttributeNS("http://www.w3.org/1999/xlink", "href") || "").slice(0, 22) : "";
      })()
    }));
    chk("⑧ 共享位移图已建好（hover 第一次不用现算）",
      mapReady.on && mapReady.fil && mapReady.img && /^data:image\/png/.test(mapReady.href), JSON.stringify(mapReady));

    /* ── ⑨ 两套主题都成立（切主题不能把 g-enter/材质弄丢） ───────────────── */
    const both = await win.evaluate(`(function(){
      const out=[];
      ["light","dark"].forEach(function(t){
        try{ themeApply(t,false); }catch(e){}
        const c=document.querySelector("#page-list .board-card");
        const cs=getComputedStyle(c), af=getComputedStyle(c,"::after");
        out.push({ t:t,
          cardBf:(cs.backdropFilter||cs.webkitBackdropFilter||""),
          afterBlur:parseFloat(((af.backdropFilter||af.webkitBackdropFilter||"").match(/blur\\(([\\d.]+)px\\)/)||[0,0])[1])
        });
      });
      try{ themeApply("light",false); }catch(e){}
      return out;
    })()`);
    const okBoth = both.every(x => (x.cardBf === "none" || x.cardBf === "") && x.afterBlur > 0);
    chk("⑨ 亮/暗两套主题都满足（卡面无霜 + 文字片有霜）", okBoth, JSON.stringify(both));

    console.log("\n结果：PASS " + pass + " / FAIL " + fail);
    process.exitCode = fail ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})().catch(e => { console.error("ERR", (e && e.stack) || e); process.exit(1); });
