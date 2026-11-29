/* Cloudflare 信令分支探针（1.4.150）：在真应用里跑通「配置了 CF 地址」这条分支。
   没有部署也能验：本地起 collab/signal/dev-server.js（路由与 worker.js 完全一致），
   两个 Electron 实例用 WB_CF_SIGNAL 指过去、并用 WB_NO_MQTT=1 关掉公共 MQTT ——
   于是所有消息只可能经过 Cloudflare 那条通道，走通就证明分支没写错。

   判据：
     ① 两端 open() 成功且 providers.cf=true、mqtt=0（证明没偷偷走 MQTT）
     ② 两端 info() 里 cf=true / mqtt=0
     ③ 关掉打洞 + 强制中继后，双向笔画仍能同步（数据确实经 CF 长轮询转发）
     ④ TURN 未配置时 ice() 只给 STUN（turn=false），不报错
   用法：node build/verify/check-cf.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 8820 + Math.floor(Math.random() * 80);

let pass = 0, fail = 0;
function ck(name, ok, extra) {
  if (ok) { pass++; console.log("  ✓ " + name + (extra ? "  " + extra : "")); }
  else { fail++; console.log("  ✗ " + name + (extra ? "  " + extra : "")); }
}

async function boot(tag, extraEnv) {
  const port = 9520 + (process.pid % 40) + (tag === "A" ? 0 : 60);
  const env = { ...process.env, ...extraEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${port}`, "--no-sandbox",
    "--disable-gpu-sandbox", "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-cf-" + tag + "-" + process.pid)],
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
  let srv = null, A = null, B = null;
  try {
    console.log("== 起本地信令服务（与 worker.js 同一套路由）==");
    srv = spawn(process.execPath, [path.join(BUILD, "..", "collab", "signal", "dev-server.js")], {
      env: { ...process.env, PORT: String(PORT) }, stdio: "ignore"
    });
    const base = "http://127.0.0.1:" + PORT;
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { const r = await fetch(base + "/health"); up = r.ok; } catch (e) { }
      if (!up) await sleep(150);
    }
    ck("信令服务可用", up, base);
    if (!up) throw new Error("dev-server 起不来");

    console.log("== 两个实例：只走 Cloudflare（WB_NO_MQTT=1）==");
    const env = { WB_CF_SIGNAL: base, WB_NO_MQTT: "1" };
    A = await boot("A", env);
    B = await boot("B", env);
    for (const x of [A, B]) {
      await x.page.evaluate(() => { S.objs = []; S.sel = []; invalidateScene(); bumpScene(); draw(); });
    }

    const code = String(100000 + Math.floor(Math.random() * 900000));
    await A.page.evaluate((c) => {
      document.querySelector("#collab-btn").click();
      window.__wbCollab.setNoRtc(true);
      window.__wbCollab.hostRemote(c);
    }, code);
    ck("A 的信令打开成功", await until(A.page, () => window.__wbCollab.state().remoteReady, 20000), "code=" + code);

    await B.page.evaluate((c) => {
      document.querySelector("#collab-btn").click();
      window.__wbCollab.setNoRtc(true);
      window.__wbCollab.joinRemote(c);
    }, code);
    ck("B 的信令打开成功", await until(B.page, () => window.__wbCollab.state().remoteReady, 20000));

    const ia = await A.page.evaluate(() => window.collabSignal.info());
    const ib = await B.page.evaluate(() => window.collabSignal.info());
    ck("A 的通道状态：cf=true / mqtt=0", ia.cf === true && ia.mqtt === 0, JSON.stringify(ia));
    ck("B 的通道状态：cf=true / mqtt=0", ib.cf === true && ib.mqtt === 0, JSON.stringify(ib));
    ck("没有 TURN 时 turn=false", (await A.page.evaluate(() => window.__wbCollab.state().turn)) === false);

    console.log("== 强制中继 → 数据必须经 Cloudflare 转发 ==");
    await A.page.evaluate(() => window.__wbCollab.forceRelay());
    await B.page.evaluate(() => window.__wbCollab.forceRelay());
    ck("A 进入中继", await until(A.page, () => window.__wbCollab.state().mode === "relay", 12000));
    ck("B 进入中继", await until(B.page, () => window.__wbCollab.state().mode === "relay", 12000));
    ck("两端显示已连接",
      await until(A.page, () => window.__wbCollab.state().connected, 12000) &&
      await until(B.page, () => window.__wbCollab.state().connected, 12000));

    await A.page.evaluate(() => {
      const pts = [];
      for (let i = 0; i < 16; i++) pts.push({ x: 200 + i * 9, y: 500 + Math.cos(i / 2) * 16, p: 0.7 });
      commit(() => {
        S.objs.push({ type: "stroke", points: pts, color: "#2f6df6", width: 5, opacity: 1, z: Date.now(), pressureMode: false });
      });
    });
    const bGot = await until(B.page, () => S.objs.length === 1, 20000);
    const bInfo = await B.page.evaluate(() => {
      const o = S.objs[0] || null;
      return o ? { n: o.points.length, c: o.color } : null;
    });
    ck("B 经 Cloudflare 收到 A 的笔画", bGot, bInfo ? JSON.stringify(bInfo) : "无");
    ck("内容一致（16 点 / 蓝）", !!bInfo && bInfo.n === 16 && bInfo.c === "#2f6df6");

    await B.page.evaluate(() => {
      const pts = [];
      for (let i = 0; i < 10; i++) pts.push({ x: 620 + i * 6, y: 300 + i * 3, p: 0.5 });
      commit(() => {
        S.objs.push({ type: "stroke", points: pts, color: "#1a7f37", width: 4, opacity: 1, z: Date.now(), pressureMode: false });
      });
    });
    ck("A 经 Cloudflare 收到 B 的笔画", await until(A.page, () => S.objs.length === 2, 20000),
      "A=" + (await A.page.evaluate(() => S.objs.length)));

    console.log("\n结果：" + pass + " 通过 / " + fail + " 失败");
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.log("探针异常：" + ((e && e.stack) || e));
    process.exitCode = 1;
  } finally {
    for (const x of [A, B]) { try { x && x.proc.kill(); } catch (e) { } }
    try { srv && srv.kill(); } catch (e) { }
    await sleep(400);
    process.exit(process.exitCode || 0);
  }
})();
