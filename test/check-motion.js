/* check-motion.js —— 1.4.29：动效分级（精致 / 普通）与"即时生效"回归
   用户要求：「优化动画效果，使其更精致、更优雅、丝滑。同时保留普通动画方案。
             在设置中新增一个开关，供我选择是否启用精致动效，并确保切换后动效可即时生效。」
   本套验证：
     ① 默认档位是精致（<html data-motion="exquisite">），且设置里开关默认开
     ② 精致档的关键时序确实更长（设置栏 300ms / 开关 170ms / 卡片 moCardIn）
     ③ 点开关 → 同一 tick 内 data-motion 就变了（不需要重开、不需要重绘）
     ④ 同一 tick 内 computed transition-duration 立刻变短（CSS 变量即时换值）
     ⑤ 偏好写进 localStorage（motionFx:false）
     ⑥ 重载页面后仍是普通档（head 里的预置脚本保证首帧不闪）
     ⑦ 再切回精致 → 时序变量回到长值（双向即时）
     ⑧ 与「界面过渡动画」互不覆盖：noanim 打开时两档的 duration 都归零，关掉后恢复
     ⑨ 设置栏改成常驻 + 滑出后不产生横向滚动条（scrollWidth 不超过 clientWidth）
     ⑩ 设置栏收起后 visibility:hidden 且不可点（不会挡住画布右侧 300px）
     ⑪ 错峰序号：精致档给 .sr-item 写 --i 且带动画，普通档不带动画
     ⑫ 画廊卡片序号 --ci 只在精致档写入（普通档等价原方案，零额外开销）
   用法：node verify/check-motion.js */
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9691;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

/* 一次读取所有判定所需的量，减少往返；dur 取第一段（transform），避免多段拼接干扰比较 */
const PROBE = `(() => {
  const rail = document.getElementById("settings-rail");
  const sw = document.querySelector("#settings-rail .sr-toggle");
  const card = document.querySelector(".board-card");
  const item = document.querySelector("#settings-rail .sr-item");
  const first = s => String(s || "").split(",")[0].trim();
  const ms = s => { const v = first(s); return v.endsWith("ms") ? parseFloat(v) : parseFloat(v) * 1000; };
  let prefs = null; try { prefs = JSON.parse(localStorage.getItem("wbc.penprefs.v1") || "{}").motionFx; } catch (e) { prefs = "err"; }
  return {
    motion: document.documentElement.getAttribute("data-motion"),
    prefs: prefs,
    toggleOn: !!document.getElementById("sr-motion") && document.getElementById("sr-motion").classList.contains("on"),
    railDur: ms(rail && getComputedStyle(rail).transitionDuration),
    railOp: rail && getComputedStyle(rail).opacity,
    railPE: rail && getComputedStyle(rail).pointerEvents,
    swDur: ms(sw && getComputedStyle(sw).transitionDuration),
    cardAnim: card ? getComputedStyle(card).animationName : "(no card)",
    cardCi: card ? card.style.getPropertyValue("--ci") : "",
    thumbCls: (() => { const im = document.querySelector(".board-thumb img"); return im ? im.className : "(no img)"; })(),
    itemAnim: item ? getComputedStyle(item).animationName : "(no item)",
    itemI: item ? item.style.getPropertyValue("--i") : "",
    noanim: document.body.classList.contains("noanim"),
    scrollW: document.documentElement.scrollWidth,
    clientW: document.documentElement.clientWidth,
  };
})()`;

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-motion-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  let browser = null;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    let win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);
    const enter = async () => { await win.evaluate(`goCanvas(); 0`); await sleep(600); };
    await enter();

    /* ---------- ① 默认 = 精致 ---------- */
    let p = await win.evaluate(PROBE);
    ok(p.motion === "exquisite", "① 默认档位是精致（data-motion=exquisite）", p.motion);
    ok(p.toggleOn === true, "① 设置里「精致动效」默认开", String(p.toggleOn));
    ok(p.prefs !== false, "① 未手动关过时不会写死 false", String(p.prefs));

    /* ---------- ② 精致档时序 ---------- */
    /* 全新 user-data-dir 里没有白板 = 画廊只有"新建白板"卡，没有 .board-card。
       临时 push 一张（不落盘、不打开）只为验证卡片入场，断言完立刻清掉。 */
    const cards = await win.evaluate(`(() => {
      S.boards.push({ id: "__mtest", name: "动效用例", created: Date.now(), updated: Date.now(),
        thumb: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" });
      renderBoards();
      return document.querySelectorAll(".board-card").length;
    })()`);
    await sleep(80);
    ok(cards === 1, "② 造出 1 张板卡用于验证入场动画", String(cards));

    /* 1.4.131 语义变更：入场动画只由**进画廊**（goList）触发，renderBoards() 不带参 = 非入场。
       增删板 / 搜索防抖 / 切分类 / 排序 / 云端刷新都走非入场路径 —— 之前它们**无条件重播**
       整屏 260ms 落入 + 前 10 张 blur(12px) 渐显，用户说的"画廊掉帧"就是这一帧
       （实测程序化滚动/真实滚轮/hover 全部 60fps p95≈17ms，唯一长帧是重播动画）。
       所以这里先正向钉住"非入场不播"，再钉"入场要播" —— 只删旧断言会失去回归意义。 */
    const flat = await win.evaluate(`(() => {
      const c = document.querySelector(".board-card");
      const im = c ? c.querySelector("img") : null;
      return { anim: c ? getComputedStyle(c).animationName : "no-card",
               ci: c ? c.style.getPropertyValue("--ci") : "",
               thumb: im ? String(im.className) : "" };
    })()`);
    ok(flat.anim === "none", "② 非入场路径不重播卡片动画（增删/搜索/分类共用，1.4.131 掉帧修复）", flat.anim);
    ok(flat.ci === "", "② 非入场路径不写错峰序号 --ci", flat.ci);
    ok(flat.thumb.indexOf("fx-in") < 0, "② 非入场路径不给缩略图挂模糊渐显", flat.thumb);

    /* 走真实入口：从画布回到画廊（goList → renderBoards(true)） */
    await win.evaluate(`goList(); 0`);
    /* 只等 60ms：goList 里的 renderBoards(true) 是同步的，入场动画时长 260ms，
       窗口开大了反而可能被后面的 flushStaleThumbs 兜底重绘（非入场）抹掉而假红。 */
    await sleep(60);
    p = await win.evaluate(PROBE);
    /* 1.4.80：时序体系整体重排（微 110 / 快 170 / 准 260 / 慢 420）。
       设置栏 360→300ms、开关 200→170ms —— 时长变短是因为主曲线换了：
       旧曲线 .12,.9,.2,1 在 12% 时长处就走完 62%（实测 45ms 已滑到 109/300px），
       新曲线 .28,.78,.28,1 在 25% 处才到 50%。所以 300ms 的新设置栏比 360ms 的旧版"更慢更稳"。 */
    ok(p.railDur >= 280, "② 精致档设置栏过渡 ≈300ms", Math.round(p.railDur) + "ms");
    ok(p.swDur >= 150, "② 精致档开关过渡 ≈170ms", Math.round(p.swDur) + "ms");
    ok(p.cardAnim === "moCardIn", "② 精致档画廊卡片有错峰入场动画", p.cardAnim);
    ok(String(p.cardCi).length > 0, "② 卡片写入了错峰序号 --ci", p.cardCi);
    ok(p.thumbCls === "fx-in", "② 缩略图挂了模糊渐显标记（只发前 10 张）", p.thumbCls);

    /* ---------- ③④ 点开关，同一 tick 内观察 ---------- */
    const flip = await win.evaluate(`(() => {
      const el = document.getElementById("sr-motion");
      const before = {
        motion: document.documentElement.getAttribute("data-motion"),
        rail: getComputedStyle(document.getElementById("settings-rail")).transitionDuration.split(",")[0].trim(),
        sw: getComputedStyle(document.querySelector("#settings-rail .sr-toggle")).transitionDuration.split(",")[0].trim(),
      };
      el.click();                      /* 同一次求值里点完立刻读，不留任何等待窗口 */
      const after = {
        motion: document.documentElement.getAttribute("data-motion"),
        rail: getComputedStyle(document.getElementById("settings-rail")).transitionDuration.split(",")[0].trim(),
        sw: getComputedStyle(document.querySelector("#settings-rail .sr-toggle")).transitionDuration.split(",")[0].trim(),
        on: el.classList.contains("on"),
      };
      return { before, after };
    })()`);
    ok(flip.after.motion === "normal" && flip.before.motion === "exquisite", "③ 点击开关当帧就切到普通档（无需重开）", flip.before.motion + "→" + flip.after.motion);
    ok(flip.before.rail === "0.3s" && flip.after.rail === "0.167s", "④ 当帧 computed 过渡时长立即由 0.3s→0.167s（变量即时生效）", flip.before.rail + "→" + flip.after.rail);
    ok(flip.after.sw === "0.167s", "④ 开关自身过渡当帧回到 167ms", flip.after.sw);
    ok(flip.after.on === false, "④ 开关 UI 与档位保持同步", String(flip.after.on));

    /* ---------- ⑤ 持久化 ---------- */
    await sleep(120);
    p = await win.evaluate(PROBE);
    ok(p.prefs === false, "⑤ 偏好写入 localStorage（motionFx:false）", String(p.prefs));

    /* ---------- 普通档：不应有错峰/入场动画 ---------- */
    ok(p.cardAnim === "none", "普通档画廊卡片没有入场动画（等价原方案）", p.cardAnim);
    ok(String(p.cardCi).length === 0 || p.cardCi === "0", "普通档不写卡片错峰序号", '"' + p.cardCi + '"');
    await win.evaluate(`S.boards = S.boards.filter(b => b.id !== "__mtest"); renderBoards(); 0`);

    /* ---------- ⑥ 重载后仍是普通档 ---------- */
    await win.reload({ waitUntil: "domcontentloaded" });
    const early = await win.evaluate(`document.documentElement.getAttribute("data-motion")`);
    ok(early === "normal", "⑥ 重载后首帧（DOMContentLoaded）就是普通档，不闪", String(early));
    await sleep(2400);
    await enter();
    p = await win.evaluate(PROBE);
    ok(p.motion === "normal" && p.toggleOn === false, "⑥ 重载后开关与档位一致", p.motion + " on=" + p.toggleOn);
    ok(p.railDur <= 180, "⑥ 重载后设置栏过渡是普通档 167ms", Math.round(p.railDur) + "ms");

    /* ---------- ⑦ 再切回精致（双向即时） ---------- */
    const back = await win.evaluate(`(() => {
      document.getElementById("sr-motion").click();
      return { motion: document.documentElement.getAttribute("data-motion"),
        rail: getComputedStyle(document.getElementById("settings-rail")).transitionDuration.split(",")[0].trim() };
    })()`);
    ok(back.motion === "exquisite" && back.rail === "0.3s", "⑦ 切回精致同样当帧生效", back.motion + " / " + back.rail);

    /* 设置栏的开合只认"目标状态"，不靠 click 翻转 + 固定 sleep：
       全量回归里前一条用例/前一次点击可能已经把栏打开，再 toggle 一次就变成关闭，
       于是 ⑪ 读到 translateX=300、⑩ 读到 opacity=1（1.4.31 全量里出现的两条假 FAIL）。
       这里改成"要开就确保打开、要关就确保关闭"，然后轮询到过渡停稳为止。 */
    async function setRail(open){
      await win.evaluate((want)=>{
        const r=document.getElementById("settings-rail");
        if(r.classList.contains("show")!==want) document.getElementById("btn-app-more").click();
      }, open);
      for(let i=0;i<50;i++){
        const st=await win.evaluate(()=>{const r=document.getElementById("settings-rail");const cs=getComputedStyle(r);
          return {show:r.classList.contains("show"),t:cs.transform,op:cs.opacity,pe:cs.pointerEvents,vis:cs.visibility};});
        /* 收起态的"终点"以 visibility:hidden 为准：它只在过渡结束时翻转，不会被中间帧骗到；
           opacity 在 360ms 内是连续值，光看它容易读到 0.99 这类中间态。 */
        const settled = open ? (/^none$/.test(st.t)||/matrix\(1, 0, 0, 1, 0, 0\)/.test(st.t)) : (st.vis==="hidden" && Number(st.op)===0);
        if(settled)return st;
        await sleep(40);
      }
      return null;
    }

    /* ---------- ⑪ 错峰序号（精致档打开设置栏） ---------- */
    await setRail(true);
    const railOn = await win.evaluate(`(() => {
      const items = [...document.querySelectorAll("#settings-rail .sr-item")];
      const first = items[0], mid = items[Math.min(6, items.length - 1)];
      return {
        shown: document.getElementById("settings-rail").classList.contains("show"),
        n: items.length,
        i0: first.style.getPropertyValue("--i"),
        i6: mid.style.getPropertyValue("--i"),
        anim: getComputedStyle(mid).animationName,
        railX: getComputedStyle(document.getElementById("settings-rail")).transform,
      };
    })()`);
    ok(railOn.shown === true && railOn.n >= 12, "⑪ 设置栏展开，条目齐全", railOn.n + " 项");
    ok(railOn.i0 !== "" && Number(railOn.i6) > Number(railOn.i0), "⑪ 条目写入递增错峰序号 --i", railOn.i0 + "," + railOn.i6);
    ok(railOn.anim === "moItemIn", "⑪ 精致档条目播放入场动画", railOn.anim);
    ok(railOn.railX === "none" || /matrix\(1, 0, 0, 1, 0, 0\)/.test(railOn.railX), "⑪ 展开后停在原位（translateX 归零）", railOn.railX);

    /* ---------- ⑨ 无横向滚动条 ---------- */
    p = await win.evaluate(PROBE);
    ok(p.scrollW <= p.clientW + 1, "⑨ 设置栏常驻 + 滑出不产生横向滚动条", p.scrollW + "/" + p.clientW);

    /* ---------- ⑩ 收起后不可见、不可点 ---------- */
    await setRail(false);
    const closed = await win.evaluate(()=>{const r=document.getElementById("settings-rail");const cs=getComputedStyle(r);
      return {op:cs.opacity,pe:cs.pointerEvents,vis:cs.visibility,tr:cs.transform};});
    ok(Number(closed.op) === 0 && closed.pe === "none" && closed.vis === "hidden",
      "⑩ 收起后完全透明且不可点（不挡画布）", closed.op + "/" + closed.pe + "/" + closed.vis + "/" + closed.tr);
    const blocked = await win.evaluate(`(() => {
      const el = document.elementFromPoint(innerWidth - 150, innerHeight - 200);
      return el ? (el.closest("#settings-rail") ? "rail" : el.id || el.tagName) : "null";
    })()`);
    ok(blocked !== "rail", "⑩ 画布右侧不再被收起的设置栏挡住", blocked);

    /* ---------- ⑧ 与「界面过渡动画」互不覆盖 ---------- */
    const both = await win.evaluate(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      document.getElementById("btn-app-more").click(); await wait(120);
      const ui = document.getElementById("sr-uianim");
      const rail = document.getElementById("settings-rail");
      const d = () => getComputedStyle(rail).transitionDuration.split(",")[0].trim();
      const before = { noanim: document.body.classList.contains("noanim"), dur: d() };
      ui.click(); await wait(120);              /* 关掉界面过渡动画 */
      const off = { noanim: document.body.classList.contains("noanim"), dur: d() };
      ui.click(); await wait(120);              /* 开回来 */
      const on = { noanim: document.body.classList.contains("noanim"), dur: d() };
      document.getElementById("btn-app-more").click();
      return { before, off, on, motion: document.documentElement.getAttribute("data-motion") };
    })()`);
    ok(both.before.noanim === false && !/^0s/.test(both.before.dur), "⑧ 两档都正常时保留过渡", both.before.dur);
    ok(both.off.noanim === true && /^0s/.test(both.off.dur), "⑧ 关掉「界面过渡动画」后连精致档也归零（互不覆盖）", both.off.dur);
    ok(both.on.noanim === false && both.motion === "exquisite" && parseFloat(both.on.dur) > 0.24, "⑧ 重新打开后精致档时长恢复", both.on.dur);

    /* ---------- 收尾：把偏好还原成默认，避免污染同一 user-data-dir 的后续用例 ---------- */
    await win.evaluate(`(() => {
      const p = JSON.parse(localStorage.getItem("wbc.penprefs.v1") || "{}");
      p.motionFx = true; localStorage.setItem("wbc.penprefs.v1", JSON.stringify(p));
      document.documentElement.setAttribute("data-motion", "exquisite");
    })()`);
  } catch (e) {
    fail++;
    console.log("  FAIL 执行异常：" + (e && e.message || e));
  } finally {
    try { if (browser) await browser.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
  console.log("\n  motion: " + pass + " PASS / " + fail + " FAIL");
  process.exit(fail ? 1 : 0);
})();
