/* check-nowbd.js —— 「旧的那套 .whiteboard / .wbd 实现别回来」守卫
   沿革（两次用户指令正相反，别改错方向）：
     · 1.4.24 用户原话：「帮我把这个画板里所有关于点 whiteboard 文件的这种东西全删掉……
       反正是关于点 whiteboard 的文件格式这种东西全删掉，包括它的代码，没有用。」
       → 当时把 .whiteboard / .wbd 整套（openWBFile / exportWhiteboard / makeBoardSummary /
         summaryToObjects / parseWBCPayload / b64*）连同 UI 全部删除。
     · 1.4.35 用户原话：「请把之前那两个功能加回来：一是导入「.whiteboard」文件并支持编辑，
       二是导出为「.whiteboard」文件，并确保导入导出格式与保存格式一致。」
       → 现在 .whiteboard **是正式功能**，新实现是 wbFileObj / exportBoardFile /
         importBoardText / importBoardFile（自包含单板存档，字段口径 = serReplacer 保存口径）。
   所以本套件在 1.4.35 改成守卫"旧的实现形态不复活"：
     ① 旧扩展名 .wbd、旧 data-a（b-export-wbd）、旧「官方扫描/结果」残留仍然不存在
     ② 旧序列化函数仍然不存在（不是改个名偷偷复用旧逻辑），新实现四个函数都在
     ③ 1.4.24 之前的旧 payload {"boards":[...]} 拖进来：不建板、给提示、不崩
     ④ 合法的 .whiteboard 拖进来：能建板、对象齐全（加回来了就得真好用）
     ⑤ PNG / SVG 导出、SVG 再导入没被这轮改动搞坏
   用法：node verify/check-nowbd.js */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9617;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-nowbd-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    console.log("① 旧扩展名 .wbd 与旧入口形态仍然不存在");
    const ui = await win.evaluate(() => {
      const html = document.body.innerHTML.toLowerCase();
      const hits = [];
      ["data-a=\"b-export-wbd\"", "data-a=\"export-wbd\"", "value=\"wbd\"", "btn-scan-official", "scan-result"].forEach(k => { if (html.includes(k)) hits.push(k); });
      /* 可见文案里不许再出现旧扩展名 .wbd（1.4.35 起 .whiteboard 是合法的，不算命中） */
      const text = (document.body.innerText || "").toLowerCase();
      const txtHits = (text.match(/\.wbd\b/g) || []);
      const fmtOpts = [...document.querySelectorAll("#exp-fmt option")].map(o => o.value).join(",");
      const accept = [...document.querySelectorAll("input[type=file]")].map(i => i.getAttribute("accept") || "").join(" | ");
      return { hits, txtHits, fmtOpts, accept };
    });
    ok(ui.hits.length === 0, "DOM 里没有旧 .wbd 入口节点", ui.hits.join(",") || "无");
    ok(ui.txtHits.length === 0, "界面文案里不再出现旧扩展名 .wbd", ui.txtHits.slice(0, 3).join(",") || "无");
    /* 1.4.35：导出格式 png / svg / wb 三项（wb 是 .whiteboard，旧值 wbd 不许回来）
       1.4.73：新增 pdf（矢量导出），顺序固定在最后；旧值 wbd 仍然不许出现。 */
    ok(ui.fmtOpts === "png,svg,wb,pdf", "导出格式 = PNG / SVG / 白板文件 / PDF（值 wb，不是旧的 wbd）", ui.fmtOpts);
    ok(/\.whiteboard/.test(ui.accept) && !/\.wbd\b/.test(ui.accept),
      "文件输入 accept 含 .whiteboard、不含旧 .wbd", ui.accept.slice(0, 90));

    console.log("② 旧序列化代码没复活，新实现在位");
    const code = await win.evaluate(() => {
      const oldNames = ["openWBFile", "exportWhiteboard", "makeBoardSummary", "summaryToObjects", "makeSnapshot", "stNode", "parseWBCPayload", "b64Encode", "b64Decode"];
      const newNames = ["wbFileObj", "exportBoardFile", "importBoardText", "importBoardFile"];
      return {
        gone: oldNames.filter(n => typeof window[n] === "function"),
        live: newNames.filter(n => typeof window[n] === "function")
      };
    });
    ok(code.gone.length === 0, "旧序列化/导入函数全部不存在", code.gone.join(",") || "已删除");
    ok(code.live.length === 4, "新实现四个函数都在（wbFileObj/exportBoardFile/importBoardText/importBoardFile）", code.live.join(","));
    const src = fs.readFileSync(path.join(APP, "Whiteboard.html"), "utf8");
    ok(!/openWBFile|exportWhiteboard|makeBoardSummary|summaryToObjects|parseWBCPayload/.test(src),
      "源码里也没有残留旧引用（不是改个名偷偷复用旧逻辑）",
      `${(src.match(/openWBFile|exportWhiteboard|makeBoardSummary|summaryToObjects|parseWBCPayload/g) || []).length} 处`);

    console.log("③ 旧 payload {\"boards\":[...]} 拖进来：不建板、给提示、不崩");
    const oldDrop = await win.evaluate(async () => {
      const errs = [];
      window.addEventListener("error", e => errs.push(String(e.message)));
      const before = S.boards.length;
      const holder = document.getElementById("canvas-holder");
      const dt = new DataTransfer();
      dt.items.add(new File(['{"boards":[{"id":"old","name":"旧板","objs":[]}],"v":2}'], "旧板.whiteboard", { type: "application/json" }));
      holder.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
      await new Promise(r => setTimeout(r, 500));
      return { errs, added: S.boards.length - before, objs: S.objs.length, toast: (document.querySelector("#toast") || {}).textContent || "" };
    });
    ok(oldDrop.errs.length === 0, "没有抛异常", oldDrop.errs.slice(0, 2).join(" / ") || "无");
    ok(oldDrop.added === 0, "没有为旧 payload 建板", "+" + oldDrop.added);
    ok(/不是 ZCL 白板文件|缺少 fmt/.test(oldDrop.toast), "给出了可读原因（不是静默失败）", oldDrop.toast.slice(0, 40));

    console.log("④ 合法 .whiteboard 拖进来：能建板、对象齐全");
    const goodDrop = await win.evaluate(async () => {
      const w = ms => new Promise(r => setTimeout(r, ms));
      newBoard("被导出的板"); await w(400);
      const pts = []; for (let i = 0; i < 24; i++) pts.push({ x: 220 + i * 9, y: 320 + (i % 3) * 4, p: 0.4 + (i % 5) * 0.12 });
      commit(() => { S.objs.push({ type: "stroke", points: pts, color: "#c0392b", width: 5, opacity: 1, z: 1 }); });
      await w(200);
      /* newBoard() 是"未建档"状态（S.boardId=null，见 5017 行注释），必须先 saveAll() 才拿到板记录 */
      saveAll(); await w(200);
      const srcB = S.boards.find(b => b.id === S.boardId);
      const text = JSON.stringify(wbFileObj(srcB), serReplacer);
      const before = S.boards.length;
      const holder = document.getElementById("canvas-holder");
      const dt = new DataTransfer();
      dt.items.add(new File([text], "跨机传过来的板.whiteboard", { type: "application/json" }));
      holder.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
      await w(900);
      const nb = S.boards[S.boards.length - 1];
      return {
        added: S.boards.length - before, objs: S.objs.length,
        first: (S.objs[0] || {}), name: nb && nb.name, isStroke: (S.objs[0] || {}).type === "stroke",
        pts: ((S.objs[0] || {}).points || []).length
      };
    });
    ok(goodDrop.added === 1, "拖入合法 .whiteboard 建了一块新板", "+" + goodDrop.added);
    ok(goodDrop.objs === 1 && goodDrop.isStroke, "导入后可编辑笔画到位（type=stroke）", `${goodDrop.objs} 个 / ${goodDrop.first.type}`);
    ok(goodDrop.pts === 24, "压感点一个不少", goodDrop.pts + " 点");

    console.log("⑤ PNG / SVG / SVG 再导入仍然好用");
    const rest = await win.evaluate(async () => {
      const w = ms => new Promise(r => setTimeout(r, ms));
      newBoard("no-wbd"); await w(400);
      const pts = []; for (let i = 0; i < 20; i++) pts.push({ x: 200 + i * 8, y: 300, p: 0.6 });
      commit(() => { S.objs.push({ type: "stroke", points: pts, color: "#111", width: 4, opacity: 1, z: 1 }); });
      const svg = buildSVG();
      const png = renderPNGCanvas("all", 800);
      const back = await wbSvg.toObjects(svg, { zBase: 100, maxSide: 2048, pxPerUnit: 1 });
      return { svgLen: svg.length, pngW: png.width, pngH: png.height, reObjs: (back.objs || []).length };
    });
    ok(rest.svgLen > 200, "导出 SVG 正常", `${rest.svgLen} 字符`);
    /* 1.4.28：导出留白从 20px 收到 2px —— 一条水平笔画（内容 8px 高）现在按 800 长边
       收敛后只有 59px 高，这是【对的】。断言改成"长边 = 请求分辨率、短边非退化"。 */
    ok(rest.pngW === 800 && rest.pngH >= 8, "导出 PNG 正常（长边按分辨率收敛，短边随内容比例）",
      `${rest.pngW}×${rest.pngH}`);
    ok(rest.reObjs > 0, "SVG 再导入仍能转回可编辑对象", `${rest.reObjs} 个`);

    await browser.close();
  } catch (e) {
    console.log("ERR", e && e.stack || e);
    fail++;
  } finally { try { proc.kill(); } catch (e) { } }
  console.log(`\n合计 ${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
