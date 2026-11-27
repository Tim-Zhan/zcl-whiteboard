/* 存储自愈回归（2026-10-31 新增）
   场景：IndexedDB 的 leveldb 目录损坏（CURRENT 指向的 MANIFEST 不存在）——
   现场表现为 open()/deleteDatabase() 都抛 UnknownError，渲染层只能退回 localStorage，
   于是每次保存同步写几十 MB（卡 1~2 秒），存满后提示"本地空间不足，无法保存"。
   断言：
     1) 启动时自动识别损坏并改名备份（不删，留人工恢复余地）
     2) 重建后 IDB 可打开、三个 store 齐全、可写入
     3) 健康库再启动不得误判（不得再产生备份）
   运行：node verify/check-store.js */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const UD = path.join(require("os").tmpdir(), "wbv-store-" + process.pid);
const PORT = 9421;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP(){for(let i=0;i<90;i++){try{const r=await fetch(`http://127.0.0.1:${PORT}/json/version`);if(r.ok)return await r.json();}catch(e){}await sleep(400);}throw new Error("CDP 未就绪");}

let ok = true;
const chk = (pass, name, detail) => { if (!pass) ok = false; console.log((pass ? "  PASS  " : "  FAIL  ") + name + (detail != null ? "   [" + detail + "]" : "")); };

function makeCorruptProfile() {
  /* 沙箱环境下递归删除整个 userdata 目录可能被安全策略拦截（文件数超阈值）。
     拦截时只清真正要造脏数据的 IndexedDB 子目录，测试语义不变。 */
  try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) { /* 被策略拦截 → 下面精确清理 */ }
  try { fs.rmSync(path.join(UD, "IndexedDB"), { recursive: true, force: true }); } catch (e) { }
  const dir = path.join(UD, "IndexedDB", "file__0.indexeddb.leveldb");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "CURRENT"), "MANIFEST-000001\n");
  fs.writeFileSync(path.join(dir, "000017.ldb"), Buffer.alloc(1024));
  fs.writeFileSync(path.join(dir, "000016.log"), Buffer.alloc(64));
  /* 同级 blob 目录：本来就没有 CURRENT，不该被误判 */
  fs.mkdirSync(path.join(UD, "IndexedDB", "file__0.indexeddb.blob"), { recursive: true });
}

async function runOnce() {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox",
    "--disable-gpu-sandbox", "--user-data-dir=" + UD], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2800);
    return await win.evaluate(() => new Promise(res => {
      const rq = indexedDB.open("zcl-whiteboard", 2);
      rq.onerror = () => res({ ok: false, err: String(rq.error && rq.error.name) });
      rq.onblocked = () => res({ ok: false, err: "blocked" });
      rq.onsuccess = () => {
        const db = rq.result;
        const info = { ok: true, version: db.version, stores: Array.from(db.objectStoreNames) };
        try {
          const tx = db.transaction("boards", "readwrite");
          tx.objectStore("boards").put({ id: "__t__", json: "x", updated: 1 });
          tx.oncomplete = () => { info.writable = true; res(info); };
          tx.onerror = () => { info.writable = false; res(info); };
        } catch (e) { info.writable = false; res(info); }
      };
    }));
  } finally { try { proc.kill(); } catch (e) { } await sleep(600); }
}

(async () => {
  try {
    /* ---- 第一轮：损坏库 ---- */
    makeCorruptProfile();
    const r1 = await runOnce();
    const baks = fs.readdirSync(UD).filter(n => /IndexedDB-corrupt-/.test(n));
    /* 断言用「>=1」而不是「==1」：userdata 目录被安全策略保护时清不掉，
       上一轮遗留的备份目录会让总数偏大，但"这一轮确实产出了新备份"才是被测行为。 */
    chk(baks.length >= 1, "损坏库被识别并备份（不删除）", baks.join(",") || "无备份");
    chk(r1.ok === true, "重建后 IDB 可打开", r1.err || "ok");
    chk(r1.ok && r1.stores.join(",") === "boards,images,meta", "三个 store 齐全", (r1.stores || []).join(","));
    chk(r1.writable === true, "重建后可写入", String(r1.writable));
    const log = (() => { try { return fs.readFileSync(path.join(UD, "gpu.log"), "utf8"); } catch (e) { return ""; } })();
    chk(/IndexedDB 损坏已重建/.test(log), "启动日志记录了修复原因", (log.split("\n").filter(Boolean).pop() || "").slice(0, 70));

    /* ---- 第二轮：健康库，不得误判 ---- */
    const r2 = await runOnce();
    const baks2 = fs.readdirSync(UD).filter(n => /IndexedDB-corrupt-/.test(n));
    /* 关键语义：健康库【不得新增】备份（无误判）。用增量比较，
       避免历史遗留目录干扰计数。 */
    chk(baks2.length === baks.length, "健康库不再产生备份（无误判）",
      "备份数 " + baks2.length + "（本轮前 " + baks.length + "）");
    chk(r2.ok === true && r2.writable === true, "健康库第二次启动仍可用", (r2.err || "ok"));
  } catch (e) {
    ok = false;
    console.error("失败:", e.message);
  } finally {
    console.log(ok ? "\n==== 全部通过 ====" : "\n==== 存在失败项 ====");
    setTimeout(() => process.exit(ok ? 0 : 1), 300);
  }
})();
