/* 存档瘦身回归 —— 1.4.115
   改动：坐标量化 1/100（压感 1/1000）+ points/eraseMask 数组化；读端"双读"兼容对象与数组。

   为什么这么改（真实库实测，24 板 / 27004 对象 / 147 万点 / 逻辑 178.4MB）：
     · points 占 80.9%、eraseMask 占 13.0%，两处都是 PointerEvent 原始 double（17 位有效数字）；
     · 每点还多付 12 字节 "x"/"y"/"p" 键名（147 万点 ≈ 17.6MB）；
     · 4 块大板实测：111.4MB → 36.7MB（-67%）；IDB 磁盘同规模 21.9MB → 约 3MB
       （底层对更规整的文本压得更狠，实测"量化-only"就到 7.68MB，自己 gzip 反而 13.2MB）。
   硬前提：`t`/`tiltX`/`tiltY` 必须保留 —— 识别引擎要时序、笔锋要倾斜量。

   判据（20 条）：
     A 写出口径 8：数组点 / 6 元素带 t+tilt / 小数位 ≤2 / 压感保留 / 无 t 时 3 元素 /
                   eraseMask 数组 / 组内递归 / 体积显著下降
     B 双读 5：还原成对象 / 误差 ≤0.005 / p+t+tilt 还原 / 圆盘还原 / 老格式 no-op
     C 幂等 2：同对象重复序列化字节相同 / 落盘→hydrate→再序列化字节相同
     D 视觉 1：量化前后同 canvas 绘制，像素差 ≈0（阈值 0.05%）
     E 迁移 4：登记 / 有脏板时不抢跑 / 已写过直接出队 / meta.fmt=2 且落盘是新格式
   用法：node build/verify/check-archiveslim.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9791);
const UD = path.join(os.tmpdir(), "wbv-slim-" + Date.now());
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 120; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
  let browser;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url()));
    await win.waitForLoadState("domcontentloaded");
    await sleep(2200);

    const T = await win.evaluate(async () => {
      const T = {};
      /* 造点：带 t/tilt（真实落笔）与不带（老数据）各一组 */
      const mkStroke = (n, withT) => ({
        type: "stroke", color: "#0069BF", width: 1.2, opacity: 1, z: 1, pressureMode: true, effect: null,
        points: Array.from({ length: n }, (_, i) => Object.assign(
          { x: 100 + i * 3.14159265358979, y: 200 + i * 2.718281828459045, p: 0.55 },
          withT ? { t: 12345.678 + i * 8.3333333, tiltX: i % 3, tiltY: -(i % 2) } : {})),
        bx: 100.123456789, by: 200.987654321, bw: 40, bh: 10
      });
      const mkErased = () => ({
        type: "stroke", color: "#000", width: 2, opacity: 1, z: 2, pressureMode: false, effect: null,
        points: [{ x: 1.23456789, y: 2.3456789, p: 0.5 }, { x: 11.23456789, y: 12.3456789, p: 0.5 }],
        bx: 1.234, by: 2.345, bw: 10, bh: 10,
        eraseMask: [{ x: 5.123456789, y: 6.987654321, r: 4.55850229010147 }]
      });
      const objs = [mkStroke(200, true), mkStroke(40, false), mkErased(),
                    { type: "group", z: 3, children: [mkStroke(40, true)] }];
      const b = { id: "slim1", name: "瘦身", updated: 1, objs };

      /* ---- A 写出口径 ---- */
      const j = await boardToJsonAsync(b);
      const o = JSON.parse(j);
      const st = o.objs[0], st2 = o.objs[1], er = o.objs[2], gp = o.objs[3];
      const p0 = st.points[0];
      T.arr = Array.isArray(p0);
      T.plen = p0.length;
      T.p3 = p0[2];
      T.t = p0[3];
      T.tilt = [p0[4], p0[5]];
      T.dec = st.points.slice(0, 8).map(p => {
        const dx = String(p[0]).split(".")[1] || "", dy = String(p[1]).split(".")[1] || "";
        return Math.max(dx.length, dy.length);
      });
      T.noTLen = st2.points[0].length;
      T.emArr = Array.isArray(er.eraseMask[0]);
      T.emLen = er.eraseMask[0].length;
      T.emR = er.eraseMask[0][2];
      T.gpArr = Array.isArray(gp.children[0].points[0]);
      T.bx = st.bx;
      const oldLen = JSON.stringify(b, serBoardReplacer).length;
      T.oldLen = oldLen; T.newLen = j.length;

      /* ---- B 双读 ---- */
      const hb = JSON.parse(j); hydrateInkGeom(hb.objs);
      const hp = hb.objs[0].points[0];
      T.hObj = !Array.isArray(hp) && typeof hp.x === "number" && typeof hp.y === "number";
      T.hErr = Math.max(Math.abs(hp.x - p0[0]), Math.abs(hp.y - p0[1]));
      T.hP = hp.p; T.hT = hp.t; T.hTilt = [hp.tiltX, hp.tiltY];
      const hem = hb.objs[2].eraseMask[0];
      T.hEM = !Array.isArray(hem) && Math.abs(hem.r - 4.56) < 1e-9;
      T.hGroup = !Array.isArray(hb.objs[3].children[0].points[0]);
      const oldB = { id: "old", objs: [{ type: "stroke", points: [{ x: 1, y: 2, p: 0.5 }], bx: 1, by: 2, bw: 3, bh: 3 }] };
      hydrateInkGeom(oldB.objs);
      T.oldNoop = !Array.isArray(oldB.objs[0].points[0]) && oldB.objs[0].points[0].x === 1;

      /* ---- C 幂等 ---- */
      const j2 = await boardToJsonAsync(b);
      T.idem = (j === j2);
      const rb = JSON.parse(j); hydrateInkGeom(rb.objs);
      T.rt = ((await boardToJsonAsync(rb)) === j);

      /* ---- D 视觉：量化前后同一 canvas 绘制，逐像素比 ---- */
      const cv = document.createElement("canvas"); cv.width = 600; cv.height = 400;
      const g = cv.getContext("2d");
      const draw = pts => {
        g.clearRect(0, 0, 600, 400); g.strokeStyle = "#000"; g.lineWidth = 1.2;
        g.beginPath(); g.moveTo(pts[0].x, pts[0].y);
        for (const p of pts) g.lineTo(p.x, p.y);
        g.stroke();
        return g.getImageData(0, 0, 600, 400).data;
      };
      /* 取前 70 点：x≈100~316 / y≈200~387，正好落在 600×400 画布内 */
      const raw = objs[0].points.slice(0, 70).map(p => ({ x: p.x, y: p.y }));
      const qua = hb.objs[0].points.slice(0, 70).map(p => ({ x: p.x, y: p.y }));
      const d1 = draw(raw), d2 = draw(qua);
      let diff = 0;
      for (let i = 0; i < d1.length; i += 4) if (d1[i + 3] !== d2[i + 3] || d1[i] !== d2[i]) diff++;
      T.pxDiff = diff; T.pxTotal = 600 * 400;

      /* ---- E 迁移 ---- */
      S.boards = [{ id: "mig1", name: "迁移", updated: 2, objs: [mkStroke(50, true)] }];
      /* _boardSigCache 是 const（Object.create(null)）—— 只能逐键删，不能整体重新赋值 */
      for (const k in _boardSigCache) delete _boardSigCache[k];
      _sigAllDirty = false;
      await idbPutRec(IDB_META, { key: "fmt", v: 1 });
      _fmtMig = null;
      await initFmtMig();
      T.q0 = _fmtMig ? _fmtMig.size : 0;
      await persistBoardsIdb();                 /* 有脏板：先写内容，不抢迁移 */
      T.q1 = _fmtMig ? _fmtMig.size : 0;
      await persistBoardsIdb();                 /* 空闲：本会话已写过 → 直接出队 */
      T.q2 = _fmtMig ? _fmtMig.size : 0;
      const fm = await idbMetaGet("fmt");
      T.fmt = fm && fm.v;
      const rec = await new Promise((res, rej) => {
        const rq = indexedDB.open("zcl-whiteboard");
        rq.onsuccess = () => {
          const g2 = rq.result.transaction("boards", "readonly").objectStore("boards").get("mig1");
          g2.onsuccess = () => res(g2.result); g2.onerror = () => rej(g2.error);
        };
        rq.onerror = () => rej(rq.error);
      });
      T.diskArr = !!(rec && rec.json) && Array.isArray(JSON.parse(rec.json).objs[0].points[0]);
      return T;
    });

    console.log("--- A 写出口径 ---");
    ok(T.arr === true, "A① 落盘的点是数组形式（去掉 x/y/p 键名）", String(T.arr));
    ok(T.plen === 6 && T.t === 12346 && T.tilt[0] === 0 && T.tilt[1] === 0,
      "A② 带时序/倾斜的点写成 6 元素数组，t 取整毫秒、tilt 原样", `len=${T.plen} t=${T.t} tilt=${T.tilt}`);
    ok(T.dec.every(d => d <= 2), "A③ 坐标量化到 0.01px（小数位 ≤2）", "max=" + Math.max(...T.dec));
    ok(Math.abs(T.p3 - 0.55) < 1e-9, "A④ 压感保留（1/1000 量化后仍是 0.55）", String(T.p3));
    ok(T.noTLen === 3, "A⑤ 没有 t/tilt 的点只写 3 元素（不多付空字段）", String(T.noTLen));
    ok(T.emArr === true && T.emLen === 3 && Math.abs(T.emR - 4.56) < 1e-9,
      "A⑥ eraseMask 写成 [x,y,r] 且半径量化到 0.01", `len=${T.emLen} r=${T.emR}`);
    ok(T.gpArr === true, "A⑦ 组内子对象的点同样数组化（递归）", String(T.gpArr));
    ok(Math.abs(T.bx - 100.12) < 1e-9, "A⑧ 派生包围盒同步量化（与 points 同口径，不留 0.005px 裂缝）", String(T.bx));
    const drop = 1 - T.newLen / T.oldLen;
    ok(drop > 0.55, "A⑨ 同内容体积显著下降（实测基准 -67%，这里要求 >55%）",
      `${T.oldLen} → ${T.newLen} 字节（-${(drop * 100).toFixed(1)}%）`);

    console.log("--- B 双读 ---");
    ok(T.hObj === true, "B① hydrate 后点是 {x,y,...} 对象", String(T.hObj));
    ok(T.hErr <= 0.0051, "B② 还原坐标与落盘值一致（误差 ≤0.005px）", String(T.hErr));
    ok(Math.abs(T.hP - 0.55) < 1e-9 && T.hT === 12346 && T.hTilt[0] === 0 && T.hTilt[1] === 0,
      "B③ 压感/时序/倾斜全部还原（识别引擎与笔锋依赖它们）", `p=${T.hP} t=${T.hT}`);
    ok(T.hEM === true, "B④ eraseMask 还原成 {x,y,r}", String(T.hEM));
    ok(T.oldNoop === true, "B⑤ 老格式（对象点）走双读是无操作，值一点不改", String(T.oldNoop));
    ok(T.hGroup === true, "B⑥ 组内子对象的点也还原", String(T.hGroup));

    console.log("--- C 幂等 / 回环 ---");
    ok(T.idem === true, "C① 同一个对象连写两次，产出的 JSON 逐字节相同（量化不漂移）", String(T.idem));
    ok(T.rt === true, "C② 落盘→hydrate→再序列化，与第一次逐字节相同（往返稳定）", String(T.rt));

    console.log("--- D 视觉 ---");
    ok(T.pxDiff <= T.pxTotal * 0.0005, "D① 量化前后同笔迹像素差 ≈0（阈值 0.05%）",
      `${T.pxDiff}/${T.pxTotal} 像素`);

    console.log("--- E 存量迁移 ---");
    ok(T.q0 === 1, "E① meta.fmt 落后时登记现有板", String(T.q0));
    ok(T.q1 === 1, "E② 有脏板的轮次不抢跑迁移（书写优先）", String(T.q1));
    ok(T.q2 === 0, "E③ 本会话已写过的板直接出队，不重复写大板", String(T.q2));
    ok(T.fmt === 2, "E④ 全部迁完写 meta.fmt=2（中断后下次启动会重新排队）", String(T.fmt));
    ok(T.diskArr === true, "E⑤ 迁移后 IDB 里的板确实是新格式", String(T.diskArr));

  } catch (e) {
    console.log("  ERROR " + (e && e.stack || e));
    fail++;
  } finally {
    try { await browser?.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
  console.log(`\n合计 ${pass} PASS / ${fail} FAIL  (archiveslim)`);
  process.exit(fail ? 1 : 0);
})();
