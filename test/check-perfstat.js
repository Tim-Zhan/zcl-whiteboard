/* 帧时分布度量 —— 1.4.114
   动机：到 1.4.113 为止，所有性能结论都是"单次点值"或"同一改动前后各量一次"。
   我们知道"整帧 2.2ms"，但不知道 99% 的帧长什么样、最长那一帧是谁、有多少帧超过 50ms。
   用户感知的卡顿从来不是平均值，而是最差的那 1%。

   判据（12 条）：
     A 默认关闭 2：不开 ?perf=1 时 __perfStat / __perfSeed 都不存在；页面上不建 rAF 采样
     B 开启后结构 3：__perfStat 存在；返回字段齐全；2s 内采到足够帧
     C 抓到真卡 5：220ms×5 阻塞后 max≥200、over50≥5、p99 被拉高、
                    longtask 有条目、long-animation-frame 有 blockingDuration
     D 分位数数学 4：灌 1..100 已知序列，p50=51 / p95=95 / p99=99 / over50=50
     E 可清零 1：__perfStat(true) 后样本归零（但不清时间基准，否则下一帧被当首帧丢掉）
   用法：node build/verify/check-perfstat.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9793);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 120; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-perf-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  let browser;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(2200);

    console.log("=== A 默认关闭 ===");
    const d0 = await win.evaluate(() => ({ stat: typeof window.__perfStat, seed: typeof window.__perfSeed }));
    ok(d0.stat === "undefined", "A① 不开 ?perf=1 时没有 __perfStat", d0.stat);
    ok(d0.seed === "undefined", "A② 不开 ?perf=1 时没有 __perfSeed", d0.seed);

    const base = win.url().split("?")[0];
    await win.goto(base + "?perf=1", { waitUntil: "domcontentloaded" });
    await sleep(2200);

    console.log("=== B 开启后结构 ===");
    const a0 = await win.evaluate(() => {
      if (typeof window.__perfStat !== "function") return { ok: false };
      const s = window.__perfStat(false);
      return { ok: true, keys: Object.keys(s), n: s.n };
    });
    ok(a0.ok, "B① ?perf=1 下 __perfStat 存在");
    const need = ["n", "p50", "p95", "p99", "max", "over50", "longTasks", "longFrames"];
    const miss = a0.ok ? need.filter(k => !a0.keys.includes(k)) : need;
    ok(!miss.length, "B② 返回字段齐全", miss.length ? "缺 " + miss.join(",") : need.length + " 个字段");
    ok(a0.n >= 60, "B③ 2.2s 内采到足够帧", a0.n + " 帧");

    await win.evaluate(() => window.__perfStat(true));
    await sleep(1500);
    const b0 = await win.evaluate(() => window.__perfStat(false));
    ok(b0.p50 >= 5 && b0.p50 <= 120, "B④ 静止时 p50 接近刷新率", b0.p50 + "ms / n=" + b0.n);

    console.log("=== C 抓到真卡 ===");
    await win.evaluate(() => window.__perfStat(true));
    /* 必须页面自己 setTimeout 调度：CDP/evaluate 直接跑同步块不计入任务队列，
       longtask 一条都不会有（这个坑踩过一次，别改回去）。 */
    await win.evaluate(() => new Promise(res => {
      let k = 0;
      const one = () => setTimeout(() => {
        const t = performance.now(); while (performance.now() - t < 220) { }
        if (++k < 5) one(); else res();
      }, 30);
      one();
    }));
    await sleep(900);
    const c0 = await win.evaluate(() => window.__perfStat(false));
    const bigLT = (c0.longTasks || []).filter(e => e.ms >= 200);
    const bigLF = (c0.longFrames || []).filter(e => e.ms >= 200);
    ok(c0.max >= 200, "C① 帧间隔记到了阻塞（max）", c0.max + "ms");
    ok(c0.over50 >= 5, "C② over50 计数正确", c0.over50 + " 帧");
    ok(c0.p99 >= 150, "C③ p99 被 5% 的慢帧拉高", c0.p99 + "ms");
    ok(bigLT.length >= 1, "C④ longtask 有条目", bigLT.map(e => e.ms).join("/") || "无");
    const blk = (c0.longFrames || []).map(e => e.block || 0).sort((a, b) => b - a)[0] || 0;
    ok(bigLF.length >= 1 && blk >= 100, "C⑤ long-animation-frame 带阻塞归因", bigLF.map(e => e.ms + "(" + e.block + ")").join("/") || "无");

    console.log("=== D 分位数数学 ===");
    const e0 = await win.evaluate(() => {
      const seq = []; for (let i = 1; i <= 100; i++) seq.push(i);
      window.__perfSeed(seq);
      const s = window.__perfStat(false);
      return { p50: s.p50, p95: s.p95, p99: s.p99, max: s.max, over50: s.over50 };
    });
    ok(e0.p50 === 51, "D① p50（1..100）", e0.p50);
    ok(e0.p95 === 95, "D② p95（1..100）", e0.p95);
    ok(e0.p99 === 99, "D③ p99（1..100）", e0.p99);
    ok(e0.max === 100 && e0.over50 === 50, "D④ max 与 over50（1..100）", e0.max + " / " + e0.over50);

    console.log("=== E 可清零 ===");
    const z0 = await win.evaluate(() => { window.__perfStat(true); return window.__perfStat(false); });
    ok(z0.n <= 3, "E① 清零后样本归零", "n=" + z0.n);

    console.log("\n  合计 " + pass + " PASS / " + fail + " FAIL");
    await browser.close();
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.error("check-perfstat 崩了：", e && e.message);
    process.exitCode = 1;
  } finally { try { proc.kill(); } catch (e) { } }
})();
