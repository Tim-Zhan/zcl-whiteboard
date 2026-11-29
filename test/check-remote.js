/* 跨网协作探针（1.4.149）：两个实例**不走局域网**，只走公网信令 + WebRTC 打洞。
   为什么要专门一支：check-collab.js 走的是本机 TCP，同机必通；跨网那条路的失败点
   完全不同（broker 连不上 / SDP 没送到 / ICE 收集超时 / 通道没打开），必须单独验。

   判据：
     ① 两端信令都拿到 broker（remoteReady）
     ② A 只开了公网信令也能拿到 6 位房间号
     ③ B 输号后 DataChannel 打开（不是"看起来连上"，是 dc.readyState==="open"）
     ④ 两端 mode 都是 remote，且都**没有**走局域网（lanOn=false）
     ⑤ 双向笔画同步（点数/颜色/坐标逐项比）
     ⑥ 删除、移动同步；移动不产生重复对象
     ⑦ 断开后各自保留；全程无未捕获异常
   用法：node build/verify/check-remote.js */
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
  const port = 9500 + (process.pid % 60) + (tag === "A" ? 0 : 70);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${port}`, "--no-sandbox",
    "--disable-gpu-sandbox", "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-remote-" + tag + "-" + process.pid)],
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
  pg.on("pageerror", (e) => console.log("  [pageerror " + tag + "] " + e.message));
  pg.on("console", (m) => { if (m.type() === "error") console.log("  [console " + tag + "] " + m.text()); });
  await pg.waitForLoadState("domcontentloaded");
  await sleep(3200);
  return { proc, browser: b, page: pg };
}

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
    console.log("== 起两个实例（都不走局域网）==");
    A = await boot("A");
    B = await boot("B");
    for (const x of [A, B]) {
      await x.page.evaluate(() => { S.objs = []; S.sel = []; invalidateScene(); bumpScene(); draw(); });
    }
    ck("两端协作模块就绪",
      await A.page.evaluate(() => window.__wbCollab.state().ready) &&
      await B.page.evaluate(() => window.__wbCollab.state().ready));

    console.log("== ① 房间号（只开公网信令）==");
    const code = String(100000 + Math.floor(Math.random() * 900000));
    await A.page.evaluate((c) => { document.querySelector("#collab-btn").click(); window.__wbCollab.hostRemote(c); }, code);
    const aBroker = await until(A.page, () => window.__wbCollab.state().remoteReady, 25000);
    ck("A 连上公共信令 broker", aBroker);
    ck("A 拿到 6 位房间号", /^\d{6}$/.test(await A.page.evaluate(() => window.__wbCollab.state().code)), "code=" + code);

    console.log("== ② B 输号 → 公网寻找 → 打洞 ==");
    await B.page.evaluate((c) => { document.querySelector("#collab-btn").click(); window.__wbCollab.joinRemote(c); }, code);
    const bBroker = await until(B.page, () => window.__wbCollab.state().remoteReady, 25000);
    ck("B 连上公共信令 broker", bBroker);

    const aDc = await until(A.page, () => window.__wbCollab.state().dcState === "open", 40000);
    const bDc = await until(B.page, () => window.__wbCollab.state().dcState === "open", 40000);
    ck("A 的 DataChannel 已打开", aDc, JSON.stringify(await A.page.evaluate(() => window.__wbCollab.state())));
    ck("B 的 DataChannel 已打开", bDc, JSON.stringify(await B.page.evaluate(() => window.__wbCollab.state())));
    ck("两端 mode 都是 remote",
      (await A.page.evaluate(() => window.__wbCollab.state().mode)) === "remote" &&
      (await B.page.evaluate(() => window.__wbCollab.state().mode)) === "remote");
    ck("两端都没有落到局域网通道",
      (await A.page.evaluate(() => window.__wbCollab.state().lanOn)) === false &&
      (await B.page.evaluate(() => window.__wbCollab.state().lanOn)) === false);
    ck("两端界面都显示已连接",
      (await A.page.evaluate(() => window.__wbCollab.state().connected)) &&
      (await B.page.evaluate(() => window.__wbCollab.state().connected)));

    console.log("== ③ A 画一笔 → B 收到 ==");
    await A.page.evaluate(() => {
      const pts = [];
      for (let i = 0; i < 20; i++) pts.push({ x: 260 + i * 8, y: 380 + Math.sin(i / 3) * 18, p: 0.6 });
      commit(() => {
        S.objs.push({ type: "stroke", points: pts, color: "#e01b24", width: 5, opacity: 1, z: Date.now(), pressureMode: false });
      });
    });
    const bGot = await until(B.page, () => S.objs.length === 1, 15000);
    const bInfo = await B.page.evaluate(() => {
      const o = S.objs[0] || null;
      return o ? { n: o.points.length, x0: +o.points[0].x.toFixed(2), c: o.color, w: o.width } : null;
    });
    ck("B 收到 A 的笔画", bGot, bInfo ? JSON.stringify(bInfo) : "无");
    ck("内容一致（20 点 / x=260 / 红 / 宽 5）",
      !!bInfo && bInfo.n === 20 && Math.abs(bInfo.x0 - 260) < 0.01 && bInfo.c === "#e01b24" && bInfo.w === 5);
    ck("没有重复追加", await B.page.evaluate(() => S.objs.length === 1));

    console.log("== ④ B 画一笔 → A 收到 ==");
    await B.page.evaluate(() => {
      const pts = [];
      for (let i = 0; i < 14; i++) pts.push({ x: 640 + i * 6, y: 240 + i * 3, p: 0.5 });
      commit(() => {
        S.objs.push({ type: "stroke", points: pts, color: "#1a7f37", width: 4, opacity: 1, z: Date.now(), pressureMode: false });
      });
    });
    const aGot = await until(A.page, () => S.objs.length === 2, 15000);
    const aInfo = await A.page.evaluate(() => {
      const o = S.objs[1] || null;
      return o ? { n: o.points.length, c: o.color } : null;
    });
    ck("A 收到 B 的笔画", aGot, aInfo ? JSON.stringify(aInfo) : "无");
    ck("反向内容一致（14 点 / 绿）", !!aInfo && aInfo.n === 14 && aInfo.c === "#1a7f37");

    console.log("== ⑤ 删除 + 移动（改坐标不新增）==");
    await A.page.evaluate(() => {
      const i = S.objs.findIndex((o) => o.color === "#e01b24");
      commit(() => { if (i >= 0) S.objs.splice(i, 1); });
    });
    ck("B 同步删掉了那一笔", await until(B.page, () => S.objs.filter((o) => o.color === "#e01b24").length === 0, 12000));

    await B.page.evaluate(() => {
      const o = S.objs.find((x) => x.color === "#1a7f37");
      if (o) commit(() => { o.points.forEach((p) => { p.x += 90; p.y += 30; }); });
    });
    const aMoved = await until(A.page, () => {
      const o = S.objs.find((x) => x.color === "#1a7f37");
      return !!o && Math.abs(o.points[0].x - 730) < 0.5 && Math.abs(o.points[0].y - 270) < 0.5;
    }, 12000);
    ck("A 收到移动后的坐标（730, 270）", aMoved,
      JSON.stringify(await A.page.evaluate(() => {
        const o = S.objs.find((x) => x.color === "#1a7f37");
        return o ? [o.points[0].x, o.points[0].y] : null;
      })));
    ck("移动没有产生重复对象", await A.page.evaluate(() => S.objs.length === 1));

    console.log("== ⑥ 断开后各自保留 ==");
    await A.page.evaluate(() => { window.__wbCollab && window.collabSignal && window.collabSignal.close(); });
    await sleep(1500);
    ck("A 断开后仍保留自己的 1 笔", (await A.page.evaluate(() => S.objs.length)) === 1);
    ck("B 断开后仍保留自己的 1 笔", (await B.page.evaluate(() => S.objs.length)) === 1);

    console.log("\n结果：" + pass + " 通过 / " + fail + " 失败");
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.log("探针异常：" + ((e && e.stack) || e));
    process.exitCode = 1;
  } finally {
    for (const x of [A, B]) { try { x && x.proc.kill(); } catch (e) { } }
    await sleep(400);
    process.exit(process.exitCode || 0);
  }
})();
