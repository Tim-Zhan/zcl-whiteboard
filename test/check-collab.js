/* 协作真机探针（1.4.148）：起两个 Electron 实例，一个开房、一个输号，验完整链路。
   判据（全部必须真过，不许"看起来对"）：
     ① A 开房拿到 6 位数字房间号
     ② B 只输这个号就连上（本机 UDP 广播 → TCP 直连）
     ③ A 画一笔 → B 的 S.objs 出现同一条（点数/坐标一致）
     ④ B 画一笔 → A 也收到（双向，不是单向管道）
     ⑤ 断开后两边各自的白板都还在（不互相清空）
   用法：node verify/check-collab.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
function ck(name, ok, extra) {
  if (ok) { pass++; console.log("  ✓ " + name + (extra ? "  " + extra : "")); }
  else { fail++; console.log("  ✗ " + name + (extra ? "  " + extra : "")); }
}

async function boot(tag) {
  const port = 9600 + (process.pid % 60) + (tag === "A" ? 0 : 70);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${port}`, "--no-sandbox",
    "--disable-gpu-sandbox", "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-collab-" + tag + "-" + process.pid)],
    { stdio: "ignore", env });
  let ok = false;
  for (let i = 0; i < 160 && !ok; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); ok = r.ok; } catch (e) { }
    if (!ok) await sleep(400);
  }
  if (!ok) throw new Error(tag + " 起不来");
  const b = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const ctx = b.contexts()[0];
  let pg = ctx.pages().find((p) => /Whiteboard\.html/i.test(p.url()));
  if (!pg) { pg = await ctx.waitForEvent("page", { timeout: 30000 }).catch(() => null); }
  if (!pg) pg = ctx.pages()[0];
  await pg.waitForLoadState("domcontentloaded");
  await sleep(3500);
  return { proc, browser: b, page: pg, port };
}

/* 等某个条件成立（页面内求值），返回是否成立 */
async function until(page, fn, ms, step) {
  const t0 = Date.now();
  while (Date.now() - t0 < (ms || 15000)) {
    let v = false;
    try { v = await page.evaluate(fn); } catch (e) { }
    if (v) return true;
    await sleep(step || 250);
  }
  return false;
}

(async () => {
  let A = null, B = null;
  try {
    console.log("== 起两个实例 ==");
    A = await boot("A");
    B = await boot("B");

    const modOK = await A.page.evaluate(() => !!(window.__wbCollab && window.__wbCollab.state().ready));
    ck("A：协作模块已挂上主脚本（ready）", modOK);
    const modOK2 = await B.page.evaluate(() => !!(window.__wbCollab && window.__wbCollab.state().ready));
    ck("B：协作模块已挂上主脚本（ready）", modOK2);

    /* 清空两边，从空白板开始 */
    for (const x of [A, B]) {
      await x.page.evaluate(() => {
        S.objs = []; S.sel = [];
        invalidateScene(); bumpScene(); draw();
      });
    }

    console.log("== ① A 开房 ==");
    await A.page.evaluate(() => { document.querySelector("#collab-btn").click(); window.__wbCollab.host(); });
    const gotCode = await until(A.page, () => {
      const s = window.__wbCollab.state();
      return s.role === "host" && /^\d{6}$/.test(s.code || "");
    }, 12000);
    const code = await A.page.evaluate(() => window.__wbCollab.state().code);
    ck("A 拿到 6 位房间号", gotCode, "code=" + code);
    ck("房间号是纯数字且 6 位", /^\d{6}$/.test(code || ""), code);
    const codeShown = await A.page.evaluate(() => document.querySelector("#collab-code").textContent.trim());
    ck("界面上真的显示了房间号", codeShown === code, "显示=" + codeShown);

    console.log("== ② B 只输号就连上 ==");
    await B.page.evaluate((c) => { document.querySelector("#collab-btn").click(); window.__wbCollab.join(c); }, code);
    const aConn = await until(A.page, () => window.__wbCollab.state().connected, 20000);
    const bConn = await until(B.page, () => window.__wbCollab.state().connected, 20000);
    ck("A 侧显示已连接", aConn);
    ck("B 侧显示已连接", bConn);

    console.log("== ③ A 画一笔 → B 收到 ==");
    await A.page.evaluate(() => {
      const pts = [];
      for (let i = 0; i < 24; i++) pts.push({ x: 300 + i * 9, y: 400 + Math.sin(i / 3) * 20, p: 0.6 });
      commit(() => {
        S.objs.push({ type: "stroke", points: pts, color: "#e01b24", width: 6, opacity: 1, z: Date.now(), pressureMode: false });
      });
    });
    const bGot = await until(B.page, () => S.objs.length === 1, 12000);
    const bInfo = await B.page.evaluate(() => {
      const o = S.objs[0] || null;
      return o ? { n: o.points.length, x0: +o.points[0].x.toFixed(2), c: o.color, w: o.width } : null;
    });
    ck("B 收到 A 的笔画", bGot, bInfo ? JSON.stringify(bInfo) : "无");
    ck("笔画内容一致（24 点 / x=300 / 红 / 宽 6）",
      !!bInfo && bInfo.n === 24 && Math.abs(bInfo.x0 - 300) < 0.01 && bInfo.c === "#e01b24" && bInfo.w === 6);
    ck("B 的笔数没有翻倍（不是重复追加）", await B.page.evaluate(() => S.objs.length === 1));

    console.log("== ④ B 画一笔 → A 收到 ==");
    await B.page.evaluate(() => {
      const pts = [];
      for (let i = 0; i < 16; i++) pts.push({ x: 700 + i * 7, y: 250 + i * 2, p: 0.5 });
      commit(() => {
        S.objs.push({ type: "stroke", points: pts, color: "#1a7f37", width: 4, opacity: 1, z: Date.now(), pressureMode: false });
      });
    });
    const aGot = await until(A.page, () => S.objs.length === 2, 12000);
    const aInfo = await A.page.evaluate(() => {
      const o = S.objs[1] || null;
      return o ? { n: o.points.length, c: o.color } : null;
    });
    ck("A 收到 B 的笔画", aGot, aInfo ? JSON.stringify(aInfo) : "无");
    ck("反向内容一致（16 点 / 绿）", !!aInfo && aInfo.n === 16 && aInfo.c === "#1a7f37");
    if (!aGot) {
      const dump = async (pg) => pg.evaluate(() => ({
        st: window.__wbCollab.state(),
        n: S.objs.length,
        log: (document.querySelector("#collab-log") || {}).innerText || ""
      }));
      console.log("  [dump A]", JSON.stringify(await dump(A.page)));
      console.log("  [dump B]", JSON.stringify(await dump(B.page)));
    }

    console.log("== ⑤ 远端改动不占撤销栈 ==");
    const histA = await A.page.evaluate(() => (typeof S.history !== "undefined" && S.history ? S.history.length : -1));
    ck("A 的历史条数仍然很少（远端不入栈）", histA >= 0 && histA <= 30, "history=" + histA);

    console.log("== ⑥ 删除同步 ==");
    await A.page.evaluate(() => {
      const i = S.objs.findIndex((o) => o.color === "#e01b24");
      commit(() => { if (i >= 0) S.objs.splice(i, 1); });
    });
    const bDel = await until(B.page, () => S.objs.filter((o) => o.color === "#e01b24").length === 0, 12000);
    ck("B 同步删掉了那一笔", bDel);
    ck("B 只剩 1 笔", await B.page.evaluate(() => S.objs.length === 1));

    console.log("== ⑦ 移动同步（改坐标，不是新增）==");
    await B.page.evaluate(() => {
      const o = S.objs.find((x) => x.color === "#1a7f37");
      if (o) commit(() => { o.points.forEach((p) => { p.x += 120; p.y += 40; }); });
    });
    const aMoved = await until(A.page, () => {
      const o = S.objs.find((x) => x.color === "#1a7f37");
      return !!o && Math.abs(o.points[0].x - 820) < 0.5 && Math.abs(o.points[0].y - 290) < 0.5;
    }, 12000);
    ck("A 收到移动后的坐标（820, 290）", aMoved,
      JSON.stringify(await A.page.evaluate(() => {
        const o = S.objs.find((x) => x.color === "#1a7f37");
        return o ? [o.points[0].x, o.points[0].y] : null;
      })));
    ck("移动没有产生重复对象（A 仍是 1 笔）", await A.page.evaluate(() => S.objs.length === 1));

    console.log("== ⑧ 断开后各自保留 ==");
    await A.page.evaluate(() => { window.collabBridge.stop(); });
    await sleep(1200);
    const aKeep = await A.page.evaluate(() => S.objs.length);
    const bKeep = await B.page.evaluate(() => S.objs.length);
    ck("A 断开后自己还有 1 笔", aKeep === 1, "A=" + aKeep);
    ck("B 断开后自己还有 1 笔", bKeep === 1, "B=" + bKeep);

    console.log("\n结果：" + pass + " 通过 / " + fail + " 失败");
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.log("探针异常：" + (e && e.stack || e));
    process.exitCode = 1;
  } finally {
    for (const x of [A, B]) { try { x && x.proc.kill(); } catch (e) { } }
    await sleep(400);
    process.exit(process.exitCode || 0);
  }
})();
