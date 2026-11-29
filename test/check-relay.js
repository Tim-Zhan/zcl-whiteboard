/* 中继兜底探针（1.4.150）：模拟「打洞打不通」——对称 NAT、没有公网 IPv6、或者封了 UDP。
   做法：两端都关掉 WebRTC（setNoRtc），只留信令通道，然后强制转中继。
   验的是「连不上时还能不能用」，这条路径以前根本不存在（只能干等或放弃）。

   判据：
     ① 两端 mode 都是 relay（dcState 为空，证明真的没走点对点）
     ② 两端都显示已连接
     ③ 双向笔画同步（点数/颜色/坐标逐项比）
     ④ 房主每 10 秒推的全量是幂等的：等过一个周期后对象数不增
     ⑤ 断开后各自保留
   用法：node build/verify/check-relay.js */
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
  const port = 9630 + (process.pid % 40) + (tag === "A" ? 0 : 60);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${port}`, "--no-sandbox",
    "--disable-gpu-sandbox", "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-relay-" + tag + "-" + process.pid)],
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
    console.log("== 起两个实例，两端都关掉打洞（模拟对称 NAT / 没有 IPv6）==");
    A = await boot("A");
    B = await boot("B");
    for (const x of [A, B]) {
      await x.page.evaluate(() => { S.objs = []; S.sel = []; invalidateScene(); bumpScene(); draw(); });
    }
    ck("两端协作模块就绪",
      await A.page.evaluate(() => window.__wbCollab.state().ready) &&
      await B.page.evaluate(() => window.__wbCollab.state().ready));

    const code = String(100000 + Math.floor(Math.random() * 900000));
    await A.page.evaluate((c) => {
      document.querySelector("#collab-btn").click();
      window.__wbCollab.setNoRtc(true);
      window.__wbCollab.hostRemote(c);
    }, code);
    ck("A 的信令通道就绪", await until(A.page, () => window.__wbCollab.state().remoteReady, 25000),
      "code=" + code);

    await B.page.evaluate((c) => {
      document.querySelector("#collab-btn").click();
      window.__wbCollab.setNoRtc(true);
      window.__wbCollab.joinRemote(c);
    }, code);
    ck("B 的信令通道就绪", await until(B.page, () => window.__wbCollab.state().remoteReady, 25000));

    console.log("== ① 强制转中继 ==");
    await A.page.evaluate(() => window.__wbCollab.forceRelay());
    await B.page.evaluate(() => window.__wbCollab.forceRelay());
    const aOn = await until(A.page, () => window.__wbCollab.state().mode === "relay", 12000);
    const bOn = await until(B.page, () => window.__wbCollab.state().mode === "relay", 12000);
    ck("A 进入中继模式", aOn, JSON.stringify(await A.page.evaluate(() => window.__wbCollab.state())));
    ck("B 进入中继模式", bOn, JSON.stringify(await B.page.evaluate(() => window.__wbCollab.state())));
    ck("两端都没有走点对点（dc 未打开）",
      (await A.page.evaluate(() => window.__wbCollab.state().dcState)) === "" &&
      (await B.page.evaluate(() => window.__wbCollab.state().dcState)) === "");
    ck("两端都没有走局域网",
      (await A.page.evaluate(() => window.__wbCollab.state().lanOn)) === false &&
      (await B.page.evaluate(() => window.__wbCollab.state().lanOn)) === false);
    ck("两端界面显示已连接",
      await until(A.page, () => window.__wbCollab.state().connected, 12000) &&
      await until(B.page, () => window.__wbCollab.state().connected, 12000));

    console.log("== ② A 画一笔 → B 收到（经中转）==");
    await A.page.evaluate(() => {
      const pts = [];
      for (let i = 0; i < 18; i++) pts.push({ x: 300 + i * 7, y: 420 + Math.sin(i / 2) * 14, p: 0.6 });
      commit(() => {
        S.objs.push({ type: "stroke", points: pts, color: "#e01b24", width: 6, opacity: 1, z: Date.now(), pressureMode: false });
      });
    });
    const bGot = await until(B.page, () => S.objs.length === 1, 20000);
    const bInfo = await B.page.evaluate(() => {
      const o = S.objs[0] || null;
      return o ? { n: o.points.length, x0: +o.points[0].x.toFixed(2), c: o.color, w: o.width } : null;
    });
    ck("B 收到 A 的笔画", bGot, bInfo ? JSON.stringify(bInfo) : "无");
    ck("内容一致（18 点 / x=300 / 红 / 宽 6）",
      !!bInfo && bInfo.n === 18 && Math.abs(bInfo.x0 - 300) < 0.01 && bInfo.c === "#e01b24" && bInfo.w === 6);

    console.log("== ③ B 画一笔 → A 收到 ==");
    await B.page.evaluate(() => {
      const pts = [];
      for (let i = 0; i < 12; i++) pts.push({ x: 700 + i * 5, y: 260 + i * 4, p: 0.5 });
      commit(() => {
        S.objs.push({ type: "stroke", points: pts, color: "#1a7f37", width: 4, opacity: 1, z: Date.now(), pressureMode: false });
      });
    });
    const aGot = await until(A.page, () => S.objs.length === 2, 20000);
    ck("A 收到 B 的笔画", aGot, "A=" + (await A.page.evaluate(() => S.objs.length)));
    ck("内容一致（12 点 / 绿）", await A.page.evaluate(() => {
      const o = S.objs.find((x) => x.color === "#1a7f37");
      return !!o && o.points.length === 12;
    }));

    console.log("== ④ 等一个心跳周期（房主每 10 秒推全量，必须是幂等的）==");
    await sleep(12000);
    const aN = await A.page.evaluate(() => S.objs.length);
    const bN = await B.page.evaluate(() => S.objs.length);
    ck("中继心跳没有让对象数增长", aN === 2 && bN === 2, "A=" + aN + " B=" + bN);
    ck("两端对象集合仍然一致", aN === bN);

    console.log("== ⑤ 断开后各自保留 ==");
    await A.page.evaluate(() => { window.collabSignal.close(); });
    await sleep(1500);
    ck("A 断开后仍有 2 笔", (await A.page.evaluate(() => S.objs.length)) === 2);
    ck("B 断开后仍有 2 笔", (await B.page.evaluate(() => S.objs.length)) === 2);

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
