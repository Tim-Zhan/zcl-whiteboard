/* 备份系统 / 批量导入 SVG 回归（2026-11-01，1.4.12）
   覆盖用户三条要求：
   1. 主页面选一个文件夹 → 文件夹里每个 .svg 各建一块白板
   2. 所有白板自动备份到一个文件夹（路径可在主页面右上角设置里改）
      —— 是【备份】不是存储：删掉白板，备份文件夹里的文件必须还在
   3. 重装后选同一个文件夹 → 自动把白板导回画廊（包括已删掉的）
   用法：node verify/check-backup.js */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9492;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };
const ls = d => { try { return fs.readdirSync(d); } catch (e) { return []; } };

const ROOT = path.join(os.tmpdir(), "wbv-backup-" + process.pid);
const SVGDIR = path.join(ROOT, "svg-src");
const BKDIR = path.join(ROOT, "my-backup");

const SVGS = {
  "a-rect.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120" viewBox="0 0 200 120"><rect x="10" y="10" width="180" height="100" fill="#3b7fd4"/></svg>',
  "b-path.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120" viewBox="0 0 200 120"><path d="M10 100 L60 20 L110 100 Z" fill="none" stroke="#c0392b" stroke-width="4"/></svg>',
  "c-mix.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120" viewBox="0 0 200 120"><circle cx="100" cy="60" r="40" fill="#2ecc71"/><text x="20" y="30" font-size="18" fill="#111">Hi</text></svg>'
};
/* 嵌套子目录也要能扫到 */
const SUBSVG = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect x="4" y="4" width="72" height="72" fill="#888"/></svg>';

(function prepare() {
  fs.mkdirSync(path.join(SVGDIR, "sub"), { recursive: true });
  for (const [n, s] of Object.entries(SVGS)) fs.writeFileSync(path.join(SVGDIR, n), s, "utf-8");
  fs.writeFileSync(path.join(SVGDIR, "sub", "d-nested.svg"), SUBSVG, "utf-8");
  fs.mkdirSync(BKDIR, { recursive: true });
})();

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(ROOT, "udd")], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3200);

    /* ---------- 1) 主页面右上角有"设置"入口，能打开 ---------- */
    const btn = await win.evaluate(() => {
      const b = document.getElementById("btn-gal-settings");
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { vis: r.width > 0 && r.height > 0, right: Math.round(innerWidth - r.right), title: b.title };
    });
    ok(!!btn && btn.vis, "主页面右上角有设置按钮且可见", JSON.stringify(btn));
    ok(!!btn && btn.right < 320, "设置按钮位于右上角区域", btn ? "距右缘 " + btn.right + "px" : "-");
    await win.click("#btn-gal-settings");
    await sleep(250);
    const dlg = await win.evaluate(() => {
      /* 1.4.129：备份/导入并进了统一设置栏（#settings-rail），齿轮不再弹独立模态 */
      const m = document.getElementById("settings-rail");
      const has = s => !!m.querySelector(s);
      return {
        show: m.classList.contains("show"),
        pick: has("#bk-pick"), dir: has("#bk-dir"), now: has("#bk-now"),
        restore: has("#bk-restore"), batch: has("#batch-svg")
      };
    });
    ok(dlg.show && dlg.pick && dlg.dir && dlg.now && dlg.restore && dlg.batch, "设置里有备份文件夹与批量导入入口", JSON.stringify(dlg));

    /* ---------- 2) 批量导入：4 个 SVG（含 1 个子目录）→ 4 块白板 ---------- */
    const imp = await win.evaluate(async (dir) => {
      const before = S.boards.length;
      const r = await batchImportSvgFolder(dir);
      /* 1.4.41 起缩略图编码走异步（toBlob + FileReader，见 encodeCanvasAsync）：
         批量导入是"几百块板同步 toDataURL"的重灾区，必须让出去。
         代价是 b.thumb 在函数返回时可能还是空 —— 这里等它落地再断言。
         注意断言的语义没变：导入完成后画廊里 4 张卡片都要有缩略图。 */
      let waited = 0;
      while (waited < 3000 && S.boards.some(b => !b.thumb)) {
        await new Promise(res => setTimeout(res, 50)); waited += 50;
      }
      return {
        r, before, after: S.boards.length, waited,
        names: S.boards.map(b => b.name),
        objCounts: S.boards.map(b => (b.objs || []).length),
        thumbs: S.boards.filter(b => !!b.thumb).length,
        cards: document.querySelectorAll("#board-grid .board-card").length
      };
    }, SVGDIR);
    ok(imp.r && imp.r.ok && imp.r.added === 4, "文件夹里 4 个 SVG 都导入了（含子目录）", JSON.stringify(imp.r));
    ok(imp.after - imp.before === 4, "每张 SVG 单独一块白板", imp.before + " → " + imp.after);
    ok(imp.objCounts.every(n => n > 0), "每块白板都有实际图形", imp.objCounts.join(","));
    ok(imp.names.includes("a-rect") && imp.names.includes("b-path") && imp.names.includes("d-nested"), "白板名 = 文件名（无扩展名）", imp.names.join(" | "));
    ok(imp.thumbs === 4, "每块白板都有画廊缩略图（等异步编码落地）", imp.thumbs + "/4，等了 " + imp.waited + "ms");
    ok(imp.cards === 4, "画廊里真的出现了 4 张卡片", "cards=" + imp.cards);

    /* 再导一次同一文件夹：不能变成 8 块（按来源路径去重） */
    const imp2 = await win.evaluate(async (dir) => {
      const before = S.boards.length;
      const r = await batchImportSvgFolder(dir);
      return { r, before, after: S.boards.length };
    }, SVGDIR);
    ok(imp2.r && imp2.r.ok && imp2.r.added === 0 && imp2.after === imp2.before, "重复导入同一文件夹不会产生重复白板", JSON.stringify(imp2.r));

    /* ---------- 3) 备份：写进用户选的文件夹 ---------- */
    const bk = await win.evaluate(async (dir) => {
      S.bkDir = dir; saveBackupPrefs(); S.bkAuto = true;
      const r = await backupNow({ manual: true });
      return { r, bkDir: S.bkDir, bkCount: S.bkCount, n: S.boards.length };
    }, BKDIR);
    ok(bk.r && bk.r.ok, "手动备份成功", JSON.stringify(bk.r));
    const sub = path.join(BKDIR, "ZCL-Whiteboard-Backup");
    const bfiles = ls(path.join(sub, "boards"));
    ok(fs.existsSync(path.join(sub, "manifest.json")), "备份目录里生成了 manifest.json", sub);
    ok(bfiles.length === 4, "每块白板一个 json 文件", bfiles.length + " 个：" + bfiles.join(","));
    ok(fs.existsSync(path.join(sub, "README.txt")), "备份目录带 README 说明（避免被当成应用数据目录）");
    const man = JSON.parse(fs.readFileSync(path.join(sub, "manifest.json"), "utf-8"));
    ok(man.count === 4 && man.boards.length === 4 && man.app === "zcl-whiteboard", "manifest 索引完整", "count=" + man.count);

    /* ---------- 4) 备份文件是自包含的（含图片正文，不只是引用） ---------- */
    const selfContained = await win.evaluate(async (dir) => {
      /* 造一块带图片的白板，验证备份里保留 dataUrl（boardToJson 会剥掉它，备份不能走那条路） */
      const c = document.createElement("canvas"); c.width = 40; c.height = 30;
      c.getContext("2d").fillStyle = "#ff00ff"; c.getContext("2d").fillRect(0, 0, 40, 30);
      const img = { type: "image", x: 10, y: 10, w: 40, h: 30, dataUrl: c.toDataURL(), z: Date.now() };
      S.boards.push({ id: "img-board-test", name: "图板", objs: [img], updated: Date.now(), thumb: null });
      await backupNow({ manual: true });
      return { ok: true };
    }, BKDIR);
    const imgFile = path.join(sub, "boards", "img-board-test.json");
    const imgTxt = fs.existsSync(imgFile) ? fs.readFileSync(imgFile, "utf-8") : "";
    ok(imgTxt.indexOf("data:image/png;base64") >= 0, "备份里的图片是自包含的（dataUrl 全文，不依赖本机数据库）", "bytes=" + imgTxt.length);
    ok(imgTxt.indexOf('"_inkPath"') < 0 && imgTxt.indexOf('"img":{}') < 0, "备份里没有运行时垃圾字段（Path2D / 假 Image）");

    /* ---------- 5) 关键：删掉白板，备份文件不删 ---------- */
    const del = await win.evaluate(async (dir) => {
      const before = S.boards.length;
      const victim = S.boards.find(b => b.name === "a-rect");
      const vid = victim ? victim.id : null;
      S.boards = S.boards.filter(b => b.id !== vid);
      saveAll();
      await new Promise(r => setTimeout(r, 400));
      await backupNow({ manual: true });
      return { before, after: S.boards.length, vid };
    }, BKDIR);
    ok(del.after === del.before - 1, "在应用里删掉了一块白板", del.before + " → " + del.after);
    const stillThere = fs.existsSync(path.join(sub, "boards", del.vid + ".json"));
    ok(stillThere, "【备份不随删除消失】被删白板的备份文件仍在", del.vid + ".json");
    const man2 = JSON.parse(fs.readFileSync(path.join(sub, "manifest.json"), "utf-8"));
    ok(man2.count === del.after, "manifest 只索引现有白板（旧文件留着但不参与索引）", "count=" + man2.count + " / 文件数=" + ls(path.join(sub, "boards")).length);
    /* 关键：备份索引必须【以磁盘文件为准】，否则删掉的板子永远恢复不出来 */
    const scan2 = await win.evaluate(async (dir) => await window.backupBridge.scan(dir), BKDIR);
    ok(scan2.ok && scan2.boards.length === del.after + 1, "备份索引按文件列出全部白板（含已删除的那块）", "scan=" + scan2.boards.length + " 块");
    ok(scan2.boards.some(b => b.id === del.vid), "已删除的白板仍在可恢复列表中", del.vid);

    /* ---------- 6) 重装/换机：从备份恢复（把删掉的找回来） ---------- */
    const rest = await win.evaluate(async (dir) => {
      const r = await restoreFromBackup(dir);
      return { r, n: S.boards.length, names: S.boards.map(b => b.name) };
    }, BKDIR);
    ok(rest.r && rest.r.ok && rest.r.added === 1, "从备份恢复把删掉的那块补回来了", JSON.stringify(rest.r));
    ok(rest.names.includes("a-rect"), "恢复的白板重新出现在画廊", rest.names.join(" | "));

    /* 再恢复一次：没有缺失就不重复添加（幂等） */
    const rest2 = await win.evaluate(async (dir) => (await restoreFromBackup(dir)), BKDIR);
    ok(rest2.ok && rest2.added === 0, "重复点恢复不会产生重复白板", "added=" + rest2.added);

    /* ---------- 7) 模拟"重装后重新选这个文件夹"：清空画廊再选目录 ---------- */
    const reboot = await win.evaluate(async (dir) => {
      S.boards = []; renderBoards();
      const r = await restoreFromBackup(dir);
      return { r, n: S.boards.length, names: S.boards.map(b => b.name) };
    }, BKDIR);
    ok(reboot.r.ok && reboot.n > 0, "清空画廊后选同一文件夹能自动导回全部白板", "导回 " + reboot.n + " 块：" + reboot.names.join(","));

    /* ---------- 8) 备份偏好持久化（重启后还记得文件夹） ---------- */
    const pref = await win.evaluate(() => JSON.parse(localStorage.getItem("wbc.backup.v1") || "{}"));
    ok(pref.dir && pref.dir === BKDIR, "备份文件夹写进本地偏好（下次启动仍生效）", pref.dir);
    ok(pref.auto === true, "自动备份开关被记住", "auto=" + pref.auto);

    /* ---------- 9) 关闭备份不会删文件 ---------- */
    await win.evaluate(() => { document.getElementById("bk-clear").click(); });
    await sleep(200);
    const afterClear = await win.evaluate(() => ({ dir: S.bkDir }));
    ok(afterClear.dir === "", "「关闭备份」后不再自动备份", "dir=''");
    ok(ls(path.join(sub, "boards")).length >= 5, "关闭备份不会删除文件夹里的任何文件", ls(path.join(sub, "boards")).length + " 个仍在");

    console.log(`\n${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally {
    try { proc.kill(); } catch (e) { }
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (e) { }
  }
})();
