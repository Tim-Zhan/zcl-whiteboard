/* 画廊卡片「三个点」菜单回归（1.4.12）
   用户报：主页面白板卡片右下角的三个点点不动，点开应该弹出删除/重命名等按钮。
   根因两处，本脚本都用【真实鼠标】验：
     ① #board-ctx 长在隐藏的画布页里 → 加了 .show 也永远不可见（已提到 body 顶层 + position:fixed）；
     ② 重命名原来用 window.prompt，Electron 直接抛 "prompt() is not supported." → 点了没反应
        （已改成应用内弹窗 #modal-prompt）。
   另外验：卡片贴着视口右下角时菜单不会跑出屏幕；删除走 confirm 真能删掉。
   用法：node verify/check-cardmenu.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9512;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-cardmenu-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx0 = browser.contexts()[0];
    const win = ctx0.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx0.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3200);

    /* 准备 3 块白板并回到画廊 */
    await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      S.boards.length = 0;
      for (let i = 1; i <= 3; i++) S.boards.push({ id: "cm" + i + "-" + Date.now(), name: "菜单用例" + i, objs: [], bg: "#ffffff", grid: "none", updated: Date.now(), thumb: null });
      renderBoards(); goList(); await wait(600);
    });

    const info = await win.evaluate(() => {
      const cards = [...document.querySelectorAll(".b-card,#board-grid > *")].filter(e => e.querySelector && e.querySelector(".b-more"));
      const btn = cards[0] && cards[0].querySelector(".b-more");
      const r = btn ? btn.getBoundingClientRect() : null;
      return { cards: cards.length, x: r ? r.x + r.width / 2 : 0, y: r ? r.y + r.height / 2 : 0 };
    });
    ok(info.cards >= 3 && info.x > 0, "画廊里有卡片且三个点按钮可定位", "卡片 " + info.cards + " 个");

    /* ① 真实鼠标点三个点 */
    await win.mouse.click(info.x, info.y);
    await sleep(250);
    const m1 = await win.evaluate(() => {
      const m = document.getElementById("board-ctx");
      const r = m.getBoundingClientRect();
      const items = [...m.querySelectorAll(".mi")].filter(x => !x.classList.contains("sep")).map(x => x.textContent.trim());
      return {
        shown: m.classList.contains("show"), inBody: m.parentNode === document.body,
        w: r.width, h: r.height, left: r.left, top: r.top,
        inView: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
        items, idBound: m.querySelector(".mi").dataset.id || "",
      };
    });
    ok(m1.shown, "点三个点后菜单真的显示了（旧版因为挂在隐藏页里永远不可见）");
    ok(m1.inBody, "菜单已提到 body 顶层");
    ok(m1.w > 100 && m1.h > 100 && m1.inView, "菜单有实际尺寸且在视口内", `${m1.w}×${m1.h} @ ${m1.left.toFixed(0)},${m1.top.toFixed(0)}`);
    ok(m1.items.includes("重命名") && m1.items.includes("删除") && m1.items.includes("打开"), "菜单项齐全（打开/重命名/导出/删除）", m1.items.join("/"));
    ok(!!m1.idBound, "菜单已绑定到具体白板", m1.idBound);

    /* ② 重命名：真实鼠标点菜单项 → 应用内弹窗 → 输入 → 回车 */
    const renameRect = await win.evaluate(() => {
      const mi = [...document.querySelectorAll("#board-ctx .mi")].find(x => x.textContent.trim() === "重命名");
      const r = mi.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    await win.mouse.click(renameRect.x, renameRect.y);
    await sleep(300);
    const p1 = await win.evaluate(() => {
      const bg = document.getElementById("modal-prompt");
      return { shown: bg.classList.contains("show"), val: document.getElementById("pm-input").value, focused: document.activeElement === document.getElementById("pm-input") };
    });
    ok(p1.shown, "点「重命名」弹出应用内输入框（window.prompt 在 Electron 里会抛异常，点了没反应）");
    ok(p1.focused, "输入框已聚焦并带出原名称", p1.val);
    await win.keyboard.press("Backspace");
    await win.keyboard.type("改过的名字");
    await win.keyboard.press("Enter");
    await sleep(400);
    const p2 = await win.evaluate(() => ({
      closed: !document.getElementById("modal-prompt").classList.contains("show"),
      names: S.boards.map(b => b.name),
      cardName: (document.querySelector("#board-grid .b-nm, .b-nm") || {}).textContent || "",
    }));
    ok(p2.closed, "按回车后弹窗关闭");
    ok(p2.names.includes("改过的名字"), "白板名真的改了并落库", p2.names.join("/"));

    /* ③ 贴右下角的卡片：菜单必须夹在视口内 */
    const last = await win.evaluate(() => {
      const cards = [...document.querySelectorAll("#board-grid > *")].filter(e => e.querySelector && e.querySelector(".b-more"));
      const btn = cards[cards.length - 1].querySelector(".b-more");
      btn.scrollIntoView({ block: "end" });
      const r = btn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, vw: innerWidth, vh: innerHeight };
    });
    await win.mouse.click(last.x, last.y);
    await sleep(220);
    const m2 = await win.evaluate(() => {
      const r = document.getElementById("board-ctx").getBoundingClientRect();
      return { inView: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, left: r.left, top: r.top };
    });
    ok(m2.inView, "靠近右下角时菜单自动回收到视口内", `${m2.left.toFixed(0)},${m2.top.toFixed(0)}`);

    /* ④ 删除：confirm 真能确认（Electron 支持 confirm，只有 prompt 不支持） */
    win.on("dialog", async d => { try { await d.accept(); } catch (e) { } });
    const delRect = await win.evaluate(() => {
      const mi = [...document.querySelectorAll("#board-ctx .mi")].find(x => x.textContent.trim() === "删除");
      const r = mi.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, cnt: S.boards.length };
    });
    await win.mouse.click(delRect.x, delRect.y);
    await sleep(600);
    const after = await win.evaluate(() => ({ cnt: S.boards.length, cards: [...document.querySelectorAll("#board-grid > *")].filter(e => e.querySelector && e.querySelector(".b-more")).length }));
    ok(after.cnt === delRect.cnt - 1, "点「删除」真的删掉了一块白板", delRect.cnt + " → " + after.cnt);
    ok(after.cards === after.cnt, "卡片列表同步刷新", "卡片 " + after.cards);

    /* ⑤ 空格/Delete 在弹窗输入框里不再穿透到画布 */
    await sleep(200);
    const guard = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const before = S.objs.length;
      appPrompt("测试", "ab", () => { });
      await wait(120);
      const inp = document.getElementById("pm-input");
      inp.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true }));
      inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", code: "Delete", bubbles: true }));
      const space = S._spaceDown === true;
      const del = S.objs.length !== before;
      document.getElementById("pm-cancel").click();
      await wait(60);
      return { space, del };
    });
    ok(!guard.space && !guard.del, "在输入框里按空格/Delete 不会穿透到画布", JSON.stringify(guard));

    console.log("\n  合计 " + pass + " PASS / " + fail + " FAIL");
    await browser.close();
  } finally { try { proc.kill(); } catch (e) { } }
})();
