/* 画廊滚动帧时：顶栏那层折射是常驻的，滚起来每帧都要重新抓背景。
   同一段滚动跑两遍：开折射 / 关折射，比 p95 与掉帧数。
   判据：开折射的 p95 不超过关掉的 1.35 倍，且掉帧（>20ms）增量 ≤ 3。 */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");
const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9448;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }
const stat = ts => { const s = [...ts].sort((a, b) => a - b); return { p50: +s[Math.floor(s.length * .5)].toFixed(1), p95: +s[Math.floor(s.length * .95)].toFixed(1), max: +s[s.length - 1].toFixed(1), drop: s.filter(v => v > 20).length, n: s.length }; };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--wb-welcome=off", "--user-data-dir=" + path.join(os.tmpdir(), "wbv-lgperf-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const c0 = browser.contexts()[0];
    let win = c0.pages().find(p => /Whiteboard\.html/i.test(p.url())) || c0.pages()[0];
    await win.waitForFunction(() => typeof window.newBoard === "function", { timeout: 40000 });
    await sleep(1200);
    try { await win.bringToFront(); } catch (e) { }
    await win.evaluate(() => {
      document.getElementById("splash")?.remove();
      const mk = i => ({ id: "pf" + i, name: "板 " + i, objs: [], bg: "#fff", grid: "none", created: Date.now() - i * 864e5, updated: Date.now() - i * 36e5 });
      S.boards = Array.from({ length: 24 }, (_, i) => mk(i));
      try { renderBoards(); } catch (e) { }
    });
    await sleep(1000);

    const run = async () => win.evaluate(async () => {
      const sc = document.getElementById("page-list");
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const ts = [];
      let last = performance.now(), stop = false;
      const tick = () => { const n = performance.now(); ts.push(n - last); last = n; if (!stop) requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
      sc.scrollTop = 0; await wait(200);
      for (let i = 0; i < 90; i++) { sc.scrollTop = i * 9; await new Promise(r => requestAnimationFrame(r)); }
      await wait(120);
      stop = true; await wait(60);
      return ts.filter(v => v < 500);
    });
    const on = stat(await run());
    await win.evaluate(() => window.LG.setEnabled(false));
    await sleep(400);
    const off = stat(await run());
    console.log("  开折射:", JSON.stringify(on));
    console.log("  关折射:", JSON.stringify(off));
    const okP95 = on.p95 <= off.p95 * 1.35, okDrop = on.drop - off.drop <= 3;
    console.log(`  → p95 ${on.p95} vs ${off.p95}（${(on.p95 / off.p95).toFixed(2)}×）| 掉帧 ${on.drop} vs ${off.drop}`);
    console.log(okP95 && okDrop ? "  PASS 常驻折射的滚动代价可接受" : "  FAIL 滚动代价超标");
    await browser.close();
    process.exit(okP95 && okDrop ? 0 : 1);
  } catch (e) { console.error("ERR", e && e.stack || e); try { proc.kill(); } catch (e2) { } process.exit(2); }
  finally { try { proc.kill(); } catch (e) { } }
})();
