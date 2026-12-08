/* =============================================================================
   wbglx.js —— GPU 墨迹/图片层（1.4.47 引入，1.4.50 起几何重写）
   -----------------------------------------------------------------------------
   要解决的问题：Canvas2D 画一遍整帧要 300~800ms（真实板 2953 笔实测 363ms），
   所以缩放期间画布必然有 0.1~0.4 秒是"糊的"（旧位图被拉伸）。
   做法：在 2D 画布之上盖一层 GPU 渲染，**过渡期与书写期**由它出图；
   停手且 2D 精确图就绪后撤掉，稳态画质一个像素都不变。

   ── 1.4.50：为什么墨迹几何要重写 ──────────────────────────────────────────
   1.4.47~1.4.49 的静态墨迹是【每个采样点一个退化段（= 圆盘）】。它有两个
   结构性缺陷，且都与缩放无关，所以在任何倍率下都在：
     ① 点距 > 2r 时圆盘之间留缝 → 笔画是一串小点（细笔最明显）；
     ② 点距 < r 时相邻圆盘覆盖率用 over 叠加（0.5 over 0.5 = 0.75），
        边缘一路饱和到接近不透明 → 没有过渡、硬边 → 锯齿。
   1.4.49 把这层在【整个书写期】都留在场上，于是用户直接盯着这两个缺陷看：
   写字/缩放时"整屏发糊、已有的字变成一串锯齿小点，抬笔才恢复"。

   现在改成【无重叠三角带（ribbon）】：
     · 每条笔迹的中线与半宽来自 wbInk.rows()——与 2D 出图同一个 profile()，
       同一份高斯平滑、同一份宽度剖面（含压感、中值、梯度限幅、末端渐细）、
       同一份曲率限幅。所以两者的"形状"是同一个东西，只差采样密度。
     · 相邻行连成三角带，片段里用【到真边界的带符号距离】算覆盖率：
       横向参数 cx∈{0,0.5,1}（左护栏/中线/右护栏）+ 该行半宽 hw，
       vD = mid*hw-(1-mid)*pad（护栏处 = -pad，中线处 = hw）。
       覆盖率取 1 像素盒式滤波的【面积积分】：把 [v-h,v+h] 与 [-0.5,0.5] 求交，
       长度就是这一像素被覆盖的比例。写成 clamp(vD/pad+0.5)（"距离夹一下"）时，
       比 1 像素还细的笔峰值仍顶到 1、两侧各散半像素 —— 缩小后整片发虚
       （实测 0.6 倍下该处边缘能量只有 2D 的 1/3）。
       几何整体外扩 pad（=1 设备像素）让这条 1px 过渡带完整落在光栅化范围内。
     · 三角带没有重叠 → 覆盖率不会叠加 → 边缘是真正的 AA，而不是饱和硬边；
       半透明笔（荧光笔）也不会出现相邻段叠深的接缝。
     · 端点圆头用 3 行退化的行（半宽 = hw·cosφ）铺出来，误差 ≤0.2px。

   ── 1.4.50 一并修掉的三个"只在过渡期才看得见"的缺陷 ──────────────────────
   ① 遮罩 uniform 用了【另一个程序】的 location：`um.pan/um.half/um.k` 全部
      取自 pInk，切到 pMask 后设置等于 INVALID_OPERATION 且完全不生效 →
      uHalf/uPan = 0 → 顶点 0/0 = NaN → 遮罩胶囊一个片元都没光栅化 →
      stencil 恒 0 → NOTEQUAL 全放行 → 被橡皮擦空的笔迹在过渡层【全部复活】。
   ② 遮罩胶囊的分段规则与 2D 不一致：2D 的 emPaths() 在"半径不同"或
      "间距 > r×2.2"处断开，这里却无条件把相邻圆盘连成胶囊。橡皮一次划过
      整条笔迹时采样间距很大，于是 GL 在两个圆盘之间架了根粗胶囊，
      把本该留着的中段整段挖掉（4 点笔迹 + 91 盘：2D 还剩细线，GL 全空）。
   ③ scissor 用了【洞的 bbox】：带擦除遮罩的笔迹被裁进那个小方框，
      屏幕上表现为"笔画碎成一串小段"。必须用"笔迹盒 ∪ 洞盒"再按笔宽外扩。
   另有一处：视口剔除框只在"倍率变化 + 平移"同时超限时才重建，
   缩小 0.6 倍且不平移时永远不重建 → 缩小后新进入视口的那圈内容整块缺失
   （实测缺 14671 段）。改成"当前要画的框是否被建几何时的框包含"，
   但重建（88~208ms）只许发生在空闲时段，过渡帧里宁可先少画一圈。

   刻意不做（都有明确理由，别当遗漏）：
     · 渐变笔（rainbow/galaxy）：用主色近似，且 canUse() 直接放弃（见下）。
     · 荧光笔 multiply：按普通 alpha 叠。白底上视觉差极小，但压在深色内容上会偏亮。
     · 网格：不画（过渡期短暂，且网格被内容覆盖比例高）。

   可用性（宁可糊也不缺内容）：场景里只要出现本层画不出的对象类型
   （text/shape/note/table/sticker/connector/timer/group），canUse() 返回 false，
   整层不出现 —— 缺字的画面比糊的画面更糟。

   诊断：wbglx.diag() / wbglx.diagLive()
   ============================================================================= */
const wbglx=(function(){
  const st={ok:false,init:false,why:"",segs:0,items:0,holed:0,imgs:0,frames:0,ms:0,lackImg:0,builds:0,dbgW:0,dbgCvW:0,dbgWv:0,dbgH:0,dbgCvH:0,rzMs:0,tDisp:0,tVis:0,viewZ:0,viewPan:""};
  let gl=null,cvs=null,W=0,H=0,DPR=1;
  let pInk=null,pMask=null,pImg=null,A={},U={},UM={},U2={};
  /* ===== 1.4.97：背景网格 =====
     这一层是全屏不透明的（`clearColor(S.bg)` + 藏掉主画布），以前**只画纯色**。
     用户报「缩小时纸面不连续」「拖动画布内容变了一点」—— 取证（`_audit/_probe-glxswap.js`）
     背景灰阶统计：这一层出图 0.10% 近灰（只剩笔迹 AA），2D 出图 7.54%（网格）。
     也就是缩放/过渡期间网格整块消失、一切回 2D 又整块出现。
     做法：一个全屏四边形，采样 `getGridPattern()` 的那张单元画布，`REPEAT` 平铺，
     相位与 `renderBg()` 完全同一套公式（`ox=mod(pan,u)`）—— 换层时接缝处一格都不会错。 */
  let pGrid=null,UG={},bufGrid=null,gridTex=null,gridSrc=null,gridErr=0,gridW=0,gridH=0;
  /* 几何拆三块：
       bufPlain —— 无擦除遮罩的笔迹（三角带，一次 draw 画完）
       bufHoled —— 有擦除遮罩的笔迹（三角带，逐条 stencil）
       bufMask  —— 遮罩胶囊（只写 stencil，不写颜色）
     拆开是为了"写一笔"只往尾部追加，已上传的字节一个都不动（1.4.48 的增量）。 */
  let bufCorner=null,bufPlain=null,bufHoled=null,bufMask=null,bufImg=null;
  /* 活笔槽：书写中的那一笔每帧都在变，不放进静态几何 */
  let bufLive=null,liveN=0,liveCap=0,liveOn=false;
  let geo=null,geoRev=-1,texList=null,texSig="",texUpSig="",texErr=0;
  let geoRefs=null,geoFp=0;
  let fbMS=null,rbC=null,rbS=null,msOK=false;
  let shown=false;
  let msW=0,msH=0,msOff=false;
  let geoView=null;              /* build 时的视图（视口剔除的依据） */
  let geoBuilt=null;             /* build 时实际覆盖的世界矩形（含余量）—— 包含性判据 */
  /* 1.4.53：1.8 → 2.8。一次 0.5× 缩放是 8 步 × ~1.08，【累计】1.9 倍；
     过渡期按铁律不许重建几何，于是超过 1.8 倍余量的那一圈（每边约 50px）
     笔画根本没进几何 → 屏幕边缘露一条背景色竖条（用户报的"缩小后左边缘竖条"）。
     2.8 倍余量把单次 1.9 倍缩放罩住还剩 47% 富余，同时把重建尺寸从
     "1.8 倍视口"放到"2.8 倍视口"只多收边缘那圈笔画 —— 实测
     （`_dbg-geomargin.js`，真实板 2957 对象 / 667 条遮罩 / dpr1.5）：
       1.8：1× segs 106123 / build 106ms；0.5× segs 120794 / build 117ms
       2.8：见 NOTES-DETAIL 1.4.53 节。 */
  const GLX_MARGIN=2.8;          /* 视口余量：单次缩放跨度不重建几何 */
  const GLX_CAP=1.6;             /* buffer 预分配系数（留给增量追加） */
  const SPAN=12;                 /* 每个三角带实例 12 float：c0(2)+c1(2)+o0(2)+o1(2)+色(4) */
  const SPAN_B=SPAN*4;           /* 48 字节 */
  const MASK=10;                 /* 遮罩胶囊 10 float：p0(2)+p1(2)+r0,r1+色(4) */
  const MASK_B=MASK*4;
  let tried=false;
  /* 允许因视口扩张而重建几何的时刻：只有空闲预热（prewarm/warm）才置位。
     过渡帧里重建 = 88~208ms 同步卡顿，宁可先少画一圈。 */
  let idleNow=false;
  let maskCache=null;            /* 遮罩胶囊的 CPU 副本（只给 dbgMask 取证用） */
/* ===== 1.4.187：丢笔画自检（用户报「大板丢笔画」） =====
   —— 为什么要有这一层 ——
   稳态实测（600 笔大板，0.32× / 1.0×，_tmp-inkloss.js）：2D 主画布 0 条丢，
   GL 层 0 条「整条不见」（另有 8 条是亚像素笔宽，邻域最大暗度也只有 30 上下）。
   也就是说常规路径下这两层都对；但只要哪次真的漏了，用户看到的就是「少了一条线」，
   而且过一会儿又可能被某次重建补回来 —— 这正是他形容的「丢笔画，GL 层切换之类」。
   所以不再只靠成因排查，加一道直接看结果的哨兵：
     · build/append 时给每条笔迹留一个「必然被墨覆盖」的采样点（点列 38%/62% 处，
       已在视口内、颜色与底色差 >60、无擦除遮罩）；
     · 只在「空闲预热」或「真的静止」的那一次 render 里读回这些点（运动中不读，
       readPixels 是同步点）；
     · 读数与底色几乎一致 ⇒ 这一层把该笔漏了 ⇒ show() 立刻回滚，主画布顶上
       （主画布是精确、完整的；宁可换一次层，也不许少内容）。
   冷却 1.6s：失败后不每帧重试（那会每帧一次 render + 一次 readPixels）。 */
let inkChk=null, inkMiss=0, inkMissAt=0, inkZero=0;
  /* ===== 1.4.188：自检的"三不"（用户问：会不会更卡、会不会一会糊一会糊）=====
     · 不占可见帧：读数从 `render()` 里搬出来，改成延迟 140ms 的空闲任务
       （readPixels 是 GPU→CPU 同步点，64 点最坏 14ms，绝不能压在上屏那一帧上）；
     · 不冤枉这一层：GL 读到「没墨」之后回头问一次主画布 —— 只有【2D 画得出、
       GL 画不出】才是这一层漏了。被白色填充形状盖住、被擦除洞吃掉、两边都没画
       的，一律不算（旧版只跟底色比，会把"盖住"当成"漏画"，白闪一下）；
     · 不同一份几何反复上屏：证伪过的 geoRev 记下来，重建之前不许再 show。
       否则一处真缺陷会变成「每 1.6s 闪一次」；同一问题累计 3 次 ⇒ 整场让位。 */
  let inkChkT=0, inkMissRev=-1, inkBadHit=0, inkYieldUntil=0, inkYieldN=0, inkChkRuns=0, inkBoth=0;
  let inkMissObjs=[], inkBadCnt=new WeakMap();

  /* ---------- 小工具 ---------- */
  function hex(c){
    c=String(c||"#1f1f1f").replace("#","");
    if(c.length===3)c=c[0]+c[0]+c[1]+c[1]+c[2]+c[2];
    const n=parseInt(c.slice(0,6),16);
    if(!isFinite(n))return [0.12,0.12,0.12];
    return [((n>>16)&255)/255,((n>>8)&255)/255,(n&255)/255];
  }
  /* 初始化失败 = 永久降级（st.init=false）；"现在能不能用"（canUse）只记 why，
     **绝不**再把 st.init 置 false —— 1.4.47 里两者共用一个 ok，
     板子出现过一次文本就把整层永久废掉（has-text 之后再也不会预热/出现）。 */
  /* `retry=true` 只给"上下文丢失"用：那条路必须允许下次再试（restored 之后要能起来），
     其它初始化失败仍然永久降级（no-webgl2 之类的重试一万次也没用）。 */
  function failInit(w,retry){st.init=false;st.ok=false;st.why=w;
    if(retry){gl=null;tried=false;}return false;}
  function note(w){st.why=w;st.ok=false;return false;}

  /* ===== 1.4.171：WebGL 上下文丢失 =====
     安卓上很常见的场景（切后台久、低内存回收 GPU 资源、分屏、部分机型省电模式）。
     丢失之后 `gl` 对象**还在**、所有 GL 调用变成 no-op 且**不抛错**，于是：
       init() 看见 gl 非空 → return true
       render() 全程执行完、返回 true
       show() → 主画布 visibility:hidden，这一层是空的
     ⇒ 整块白板全白，而且没有任何自愈路径（只能重启 App）。
     桌面 GPU 上下文几乎不丢，这条链一直埋着没被触发过。 */
  let ctxLost=false,evHook=false;
  function onCtxLost(){
    if(ctxLost)return;
    ctxLost=true;
    gl=null;tried=false;
    st.init=false;st.ok=false;st.why="ctx-lost";
    W=0;H=0;                     /* 让重连后的第一帧强制走 resize()，重设 fbMS/msOK */
    msOK=false;
    try{invalidate();}catch(e){}
    /* 纹理/缓冲随上下文一起作废：必须重新上传，不能靠 texSig 命中旧缓存 */
    texList=null;texSig="";texUpSig="";texErr=0;
    /* 主画布立刻恢复可见（2D 那条路永远是精确的） */
    try{hide(true);}catch(e){}
    try{window.dispatchEvent(new CustomEvent("wbglx-ctxlost"));}catch(e){}
  }

  /* ---------- 可用性：任何一条不满足都不用，绝不"尽力渲染" ---------- */
  /* 本层只画 stroke / image。其它类型（文本/形状/便签/表格/贴纸/连线/计时器/
     组合）一律整层放弃 —— 以前只拦 text，于是板子上的矩形、便签在过渡期会
     "消失"，比糊严重得多。 */
  const TYPE_OK={stroke:1,image:1};
  /* 1.4.65：还不能画的图片（本体还没解码完）有几张。
     ⚠ 这不是性能问题，是【整幅画面正确性】问题：这一层是不透明的（背景+图片+墨迹），
     而且会把主画布 `visibility:hidden` 藏掉。只要它少画一张图，那块区域就是纯背景色 ——
     用户看到"右键原位置有蓝色选中框，但看不见图片"（选中框是 DOM，按 o.x/o.y 画，位置没错）。
     缺图只在图片还没解码完时发生：重开板子时 `dataUrl` 已被剥掉（只留 idbKey），
     本体在 IndexedDB 里异步回填，`paint2D` 里的 `ensureImg` 补完之前 `o.img` 是空的。
     `imgError` 的不算（那种图主画布也不画，两边一致，不算"这一层藏了东西"）。 */
  function lackCount(){
    const os=(typeof S==="object"&&S&&S.objs)||[];
    let n=0;
    for(let i=0;i<os.length;i++){
      const o=os[i];
      if(!o||o.type!=="image"||o.imgError)continue;
      if(!o.img||!o.img.width||!o.img.complete)n++;
    }
    return n;
  }
  function canUse(){
    if(typeof S!=="object"||!S)return note("no-S");
    /* 上下文丢了：这一层一律不接管（init 里已经 hide 过，主画布是可见的）。
       没有这一句，`tried&&!st.init` 那个永久降级判据会在 restored 之后把人挡在门外。 */
    if(ctxLost)return note("ctx-lost");
    if(gl&&gl.isContextLost&&gl.isContextLost()){onCtxLost();return note("ctx-lost");}
    if(!cv||!cv.width)return note("no-canvas");
    if(S.glx===false||S.glxOff)return note("user-off");
    /* 1.4.187：上一次自检发现「这一层漏了笔」→ 冷却期内一律让位（不每帧重试）。
       inkZero（段生成失败）不是视图相关的，直接一直让位到几何重建。 */
    if(inkZero>0)return note("ink-zero");
    if(performance.now()<inkYieldUntil)return note("ink-yield");  /* 同一问题反复出现：先歇 60s，再犯就整场让位 */
    if(inkMiss>0&&performance.now()-inkMissAt<1600)return note("ink-miss");
    /* 1.4.188：这份几何已经被证明会漏笔（且没有重建）→ 不许再上屏。
       少了这一句，一处补不好的缺陷会变成"每 1.6s 硬切一次"的闪烁。 */
    if(inkMissRev>=0&&geoRev>=0&&inkMissRev===geoRev)return note("ink-bad-geo");
    const os=S.objs||[];
    for(let i=0;i<os.length;i++){
      const o=os[i];
      if(!o)continue;
      const t=o.type;
      if(!t||!TYPE_OK[t])return note("type:"+(t||"?"));
    }
    /* 缺图 → 整层让位（主画布走真实 2D 管线，图片到货后 reqDraw 会再来一帧，
       那时 lackCount() 归零、这一层自然重新接管）。 */
    if(lackCount()>0)return note("lack-img");
    st.ok=true;
    return true;
  }

  /* ---------- 初始化（懒，失败就永久降级；上下文丢失例外，可以重试） ---------- */
  function init(){
    if(gl){
      /* 事件可能还没派发到，但上下文已经死了：不能拿它当"可用" */
      if(!gl.isContextLost||!gl.isContextLost())return true;
      onCtxLost();
    }
    if(ctxLost)return failInit("ctx-lost",true);
    if(tried&&!st.init)return false;
    tried=true;
    cvs=document.getElementById("wbglx");
    if(!cvs)return failInit("no-element");
    try{
      /* preserveDrawingBuffer 必须 false：置 true 时合成器每帧都要留一份整块拷贝，
         实测这是"开 GL 反而更卡"的主要来源之一（p50 16.7→50ms）。 */
      gl=cvs.getContext("webgl2",{alpha:true,antialias:false,depth:false,stencil:true,preserveDrawingBuffer:false});
    }catch(e){gl=null;}
    if(!gl)return failInit("no-webgl2");
    if(gl.isContextLost&&gl.isContextLost())return failInit("ctx-lost",true);
    /* 丢失/恢复只在这一个元素上挂钩，全生命周期挂一次。
       ⚠ 丢失事件里必须 preventDefault()，否则浏览器不会再发 restored —— 这一层永久报废。 */
    if(!evHook){
      evHook=true;
      try{
        cvs.addEventListener("webglcontextlost",function(ev){
          if(ev&&ev.preventDefault)ev.preventDefault();
          onCtxLost();
        },false);
        cvs.addEventListener("webglcontextrestored",function(){
          ctxLost=false;gl=null;tried=false;W=0;H=0;
          st.why="ctx-restored";
        },false);
      }catch(e){}
    }
    try{
      /* ---- 三角带：一个实例 = 相邻两行之间的一小段带子 ----
         6 个角点组成 TRIANGLE_STRIP，横向 3 列（左护栏 / 中线 / 右护栏）。
         cx∈{0,0.5,1}、cy∈{0,1}；片段里 d 由 (cx,hw) 解析算出。 */
      const VS=`#version 300 es
      in vec2 aCorner; in vec4 aP; in vec4 aO; in vec4 aC;
      uniform vec2 uPan,uHalf; uniform float uZoomD;
      out float vD; out float vHW; out vec4 vC;
      void main(){
        float cx=aCorner.x*0.5+0.5;     /* 0 / 0.5 / 1 */
        float cy=aCorner.y*0.5+0.5;     /* 0 / 1 */
        vec2 cc=mix(aP.xy,aP.zw,cy);
        vec2 oo=mix(aO.xy,aO.zw,cy);
        float hw=length(oo);
        float pad=1.0/max(uZoomD,1.0e-6);          /* 1 设备像素 = 多少世界单位 */
        /* 外扩 pad：让"边界±半个像素"这条过渡带完整落在光栅化范围内。
           没有它，覆盖率只能从护栏处的 0.5 起算 → 笔画整体细半个像素、边缘偏硬。 */
        float e=(hw>1.0e-6)?min(pad/hw,2.0):0.0;
        float s=(cx-0.5)*2.0;                       /* -1 / 0 / +1 */
        vec2 w=cc+oo*s*(1.0+e);
        /* 到真边界的带符号距离：护栏 = -pad，中线 = hw（横向线性插值即精确） */
        float mid=1.0-abs(s);
        vD=mid*hw-(1.0-mid)*pad;
        vHW=hw;
        vC=aC;
        vec2 sc=w*uZoomD+uPan;
        gl_Position=vec4(sc.x/uHalf.x-1.0,1.0-sc.y/uHalf.y,0.0,1.0);
      }`;
      const FS=`#version 300 es
      precision highp float;
      in float vD; in float vHW; in vec4 vC; uniform float uZoomD; out vec4 o;
      void main(){
        float pad=1.0/max(uZoomD,1.0e-6);
        /* 覆盖率 = 【1 像素盒式滤波的面积积分】，不是"距离夹一下"。
           写成 clamp(vD/pad+0.5) 时，比 1 像素还细的笔（缩小时很常见）峰值仍然顶到 1，
           两侧却各散出半像素 → 笔画比 2D 更胖更灰（实测 0.6 倍下该处边缘能量只有 2D 的 1/3，
           用户看到的就是"缩小以后整片发虚"）。面积积分对任意线宽都成立：
           把 [v-h, v+h] 与 [-0.5, 0.5] 求交，交出来的长度就是这一像素被覆盖的比例。
             线宽 1.08px → 峰值 1.0；线宽 0.40px → 峰值 0.4（与 Skia 同口径） */
        float hdev=vHW/pad;                 /* 半宽（设备像素） */
        float v=(vHW-vD)/pad;               /* 到中线的距离（设备像素） */
        float cov=clamp(min(v+hdev,0.5)-max(v-hdev,-0.5),0.0,1.0);
        float al=cov*vC.a;
        o=vec4(vC.rgb*al,al);                       /* 预乘 over */
      }`;
      /* 遮罩（橡皮洞）：只写 stencil，用旧的胶囊距离场。
         片段里 cov<0.5 直接 discard —— 让洞的边界落在 50% 覆盖等值线上，
         而不是"整个实例包围盒"（否则洞比实际橡皮范围大一圈）。 */
      const VSM=`#version 300 es
      in vec2 aCorner; in vec4 aP; in vec2 aR;
      uniform vec2 uPan,uHalf; uniform float uZoomD;
      out vec2 vW; out vec4 vP; out vec2 vR;
      void main(){
        vec2 p0=aP.xy,p1=aP.zw;
        vec2 lo=min(p0-aR.x,p1-aR.y),hi=max(p0+aR.x,p1+aR.y);
        vec2 w=mix(lo,hi,aCorner*0.5+0.5);
        vW=w;vP=aP;vR=aR;
        vec2 s=w*uZoomD+uPan;
        gl_Position=vec4(s.x/uHalf.x-1.0,1.0-s.y/uHalf.y,0.0,1.0);
      }`;
      const FSM=`#version 300 es
      precision highp float;
      in vec2 vW; in vec4 vP; in vec2 vR;
      uniform float uZoomD; out vec4 o;
      void main(){
        vec2 a=vP.xy,b=vP.zw,ab=b-a;
        float t=clamp(dot(vW-a,ab)/max(dot(ab,ab),1.0e-9),0.0,1.0);
        float d=length(vW-(a+ab*t));
        float r=mix(vR.x,vR.y,t);
        float px=1.0/max(uZoomD,1.0e-6);
        float cov=clamp((r-d)/px+0.5,0.0,1.0);
        if(cov<0.5)discard;
        o=vec4(1.0);
      }`;
      const VS2=`#version 300 es
      in vec2 aPos; in vec2 aUV;
      uniform vec2 uPan,uHalf; uniform float uZoomD;
      out vec2 vUV;
      void main(){ vUV=aUV; vec2 s=aPos*uZoomD+uPan;
        gl_Position=vec4(s.x/uHalf.x-1.0,1.0-s.y/uHalf.y,0.0,1.0); }`;
      const FS2=`#version 300 es
      precision highp float;
      in vec2 vUV; uniform sampler2D uTex; uniform float uAlpha; out vec4 o;
      void main(){ vec4 c=texture(uTex,vUV); o=vec4(c.rgb*c.a*uAlpha,c.a*uAlpha); }`;
      /* ===== 1.4.97：背景网格 quad =====
         aPos 是【设备像素】屏幕坐标（0..W / 0..H），与 pInk 同一套 NDC 映射；
         片元里按 `(devPx - offDev) / uDev` 取 pattern 单元，`REPEAT` 平铺。
         与 2D 的 `renderBg()` 逐像素同相位：2D 把 pattern 原点放在 CSS `mod(pan,u)`，
         这里把它换算成设备像素，取到的是同一个纹素（片元中心的 devX 正好 = i+0.5）。
         ⚠ blendFunc 是预乘（ONE, ONE_MINUS_SRC_ALPHA），输出必须乘 alpha。 */
      const VS3=`#version 300 es
      in highp vec2 aPos; uniform highp vec2 uHalf; out highp vec2 vScr;
      void main(){ vScr=aPos;
        gl_Position=vec4(aPos.x/uHalf.x-1.0,1.0-aPos.y/uHalf.y,0.0,1.0); }`;
      const FS3=`#version 300 es
      precision highp float;
      in highp vec2 vScr; uniform highp vec2 uOff,uU; uniform sampler2D uTex; out vec4 o;
      void main(){ vec4 c=texture(uTex,(vScr-uOff)/uU);
        o=vec4(c.rgb*c.a,c.a); }`;
      const mk=(t,src)=>{const s=gl.createShader(t);gl.shaderSource(s,src);gl.compileShader(s);
        if(!gl.getShaderParameter(s,gl.COMPILE_STATUS))throw new Error(gl.getShaderInfoLog(s));return s;};
      const link=(vs,fs,binds)=>{
        const p=gl.createProgram();
        gl.attachShader(p,mk(gl.VERTEX_SHADER,vs));
        gl.attachShader(p,mk(gl.FRAGMENT_SHADER,fs));
        for(const nm in (binds||{}))gl.bindAttribLocation(p,binds[nm],nm);
        gl.linkProgram(p);
        if(!gl.getProgramParameter(p,gl.LINK_STATUS))throw new Error(gl.getProgramInfoLog(p));
        return p;
      };
      pInk=link(VS,FS,{aCorner:0,aP:1,aO:2,aC:3});
      pMask=link(VSM,FSM,{aCorner:0,aP:1,aR:2});
      pImg=link(VS2,FS2,{aPos:0,aUV:1});
      /* 网格编译失败【不许】拖垮整层：降级成"没有网格的纯色背景"，
         也就是 1.4.96 的行为（比整层不可用强得多）。 */
      try{ pGrid=link(VS3,FS3,{aPos:0}); }catch(e){ pGrid=null; gridErr=1; }
      A.corner=gl.getAttribLocation(pInk,"aCorner");
      A.p=gl.getAttribLocation(pInk,"aP");
      A.o=gl.getAttribLocation(pInk,"aO");
      A.c=gl.getAttribLocation(pInk,"aC");
      A.mp=gl.getAttribLocation(pMask,"aP");
      A.mr=gl.getAttribLocation(pMask,"aR");
      A.pos=gl.getAttribLocation(pImg,"aPos");
      A.uv=gl.getAttribLocation(pImg,"aUV");
      U.pan=gl.getUniformLocation(pInk,"uPan");U.half=gl.getUniformLocation(pInk,"uHalf");
      U.k=gl.getUniformLocation(pInk,"uZoomD");
      /* ⚠ uniform location 是【程序私有】的。拿 pInk 的 location 去设置 pMask 的
         uniform，WebGL 判 INVALID_OPERATION 且一个都不生效 —— uHalf/uPan 保持 0，
         顶点算出来是 0/0=NaN，整个遮罩胶囊被丢弃、stencil 恒为 0，
         于是 NOTEQUAL 全放行：被橡皮完全擦掉的笔迹在过渡层里【全部复活】。
         （1.4.47 重写时把这三个 uniform 跟着抄了过来，一直没有察觉：
          因为擦除洞只在"过渡期 + 带遮罩笔迹"同时出现时才看得出来。） */
      UM.pan=gl.getUniformLocation(pMask,"uPan");UM.half=gl.getUniformLocation(pMask,"uHalf");
      UM.k=gl.getUniformLocation(pMask,"uZoomD");
      U2.pan=gl.getUniformLocation(pImg,"uPan");U2.half=gl.getUniformLocation(pImg,"uHalf");
      U2.k=gl.getUniformLocation(pImg,"uZoomD");U2.tex=gl.getUniformLocation(pImg,"uTex");
      U2.alpha=gl.getUniformLocation(pImg,"uAlpha");
      if(pGrid){
        UG.pos=gl.getAttribLocation(pGrid,"aPos");
        UG.half=gl.getUniformLocation(pGrid,"uHalf");
        UG.off=gl.getUniformLocation(pGrid,"uOff");
        UG.u=gl.getUniformLocation(pGrid,"uU");
        UG.tex=gl.getUniformLocation(pGrid,"uTex");
      }

      bufCorner=gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER,bufCorner);
      /* 3 列 × 2 行 = 两块相邻的四边形，用一条 TRIANGLE_STRIP 铺满（6 顶点 4 三角） */
      gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([
        -1,-1, -1,1, 0,-1, 0,1, 1,-1, 1,1
      ]),gl.STATIC_DRAW);
      bufPlain=gl.createBuffer();
      bufHoled=gl.createBuffer();
      bufMask=gl.createBuffer();
      bufImg=gl.createBuffer();
      bufLive=gl.createBuffer();
      bufGrid=gl.createBuffer();

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE,gl.ONE_MINUS_SRC_ALPHA);   /* 预乘 over */
      st.init=true;st.ok=true;st.why="";
      return true;
    }catch(e){
      return failInit("init:"+String(e&&e.message||e).slice(0,60));
    }
  }

  /* ---------- 尺寸 / MSAA ---------- */
  function resize(){
    const _tr=performance.now();
    const SC=(typeof window!=="undefined"&&window.__GLX_SCALE)||1;
    W=Math.max(1,Math.round((cv.width|0)*SC));H=Math.max(1,Math.round((cv.height|0)*SC));
    /* MSAA 默认【关】：片元着色器本来就是距离场解析 AA，实测开/关整屏差异都是
       2.651%、单帧 1.1 vs 1.4ms。且 4× 多重采样帧缓冲在 ANGLE 上必须按真实尺寸
       分配，第一次缩放一定会撞上。只有 __GLX_MSAA=1 才开。 */
    msOff=(typeof window!=="undefined"&&window.__GLX_MSAA!==1);
    DPR=window.devicePixelRatio||1;
    let _ta=performance.now();
    if(cvs.width!==W||cvs.height!==H){cvs.width=W;cvs.height=H;}
    let _tb=performance.now();
    /* CSS 尺寸必须跟主画布一致：canvas.width 是设备像素，不写 CSS 尺寸时浏览器
       把 1905 当 CSS 像素宽 → dpr1.5 下整层被放大 1.5 倍、整体错位。 */
    const sw=cv.style.width,sh=cv.style.height;
    if(sw&&cvs.style.width!==sw)cvs.style.width=sw;
    if(sh&&cvs.style.height!==sh)cvs.style.height=sh;
    let _tc=performance.now();
    st.rzA=+(_tb-_ta).toFixed(1); st.rzB=+(_tc-_tb).toFixed(1);
    if(msOff){msOK=false;gl.bindFramebuffer(gl.FRAMEBUFFER,null);st.rzMs=+(performance.now()-_tr).toFixed(1);return true;}
    if(msOK&&rbC&&W===msW&&H===msH){st.rzMs=+(performance.now()-_tr).toFixed(1);return true;}
    msW=W;msH=H;
    try{
      if(fbMS)gl.deleteFramebuffer(fbMS);
      if(rbC)gl.deleteRenderbuffer(rbC);
      if(rbS)gl.deleteRenderbuffer(rbS);
      fbMS=gl.createFramebuffer();rbC=gl.createRenderbuffer();rbS=gl.createRenderbuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER,fbMS);
      gl.bindRenderbuffer(gl.RENDERBUFFER,rbC);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER,4,gl.RGBA8,W,H);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.RENDERBUFFER,rbC);
      gl.bindRenderbuffer(gl.RENDERBUFFER,rbS);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER,4,gl.DEPTH24_STENCIL8,W,H);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER,gl.DEPTH_STENCIL_ATTACHMENT,gl.RENDERBUFFER,rbS);
      msOK=(gl.checkFramebufferStatus(gl.FRAMEBUFFER)===gl.FRAMEBUFFER_COMPLETE);
      gl.bindFramebuffer(gl.FRAMEBUFFER,null);
    }catch(e){msOK=false;}
    st.rzMs=+(performance.now()-_tr).toFixed(1);
    return true;
  }

  /* ---------- 图片签名 ----------
     ⚠ 只许有【一处】定义。1.4.47 在 ensureGeo 里写 `id:是否complete`、在 build 里写
     `id:naturalWidth`，两串永远不相等 → 每帧重建几何 + 每帧重传纹理 = 单帧 84ms。 */
  /* ===== 1.4.69：对象身份必须进签名 =====
     `texList` 存的是 `{tex, o}` —— o 是【对象引用】，`drawImgs` 每帧从它读位置。
     而旧签名只有「下标 + o.id + 解码尺寸」：只要图片对象被【换成另一个对象】而 id 与
     像素尺寸不变（撤销/重做恢复快照、图片水合 `hydrateBoardImages`、任何 deep-clone
     路径都是这样），签名就完全相等 → 纹理不重建、引用不刷新 → 这一层继续按【旧对象】
     的 x/y 画。主画布与 DOM 蓝框都按新对象算，于是用户看到
     「蓝框在原地、图片错位」，直到某次让位（拖动画布/橡皮/拖对象）露出 2D 层才对上。
     实测（`_dbg-imgobjswap.js` ④）：clone 后数据 x=510，这一层仍画在 x=360 的位置，
     偏 190px；拖一下画布立刻回到 0.3px。
     用 WeakMap 而不是往对象上挂 `_glid`：不新增可序列化字段（不必进 SER_RUNTIME /
     SNAP_SKIP），对象回收后条目自动消失。
     ⚠ 依旧不许把 x/y/w/h/opacity 放进签名：拖动图片只改 x/y，那会让每一帧都重传
     全部纹理（用户报过的掉帧）。位置由 `drawImgs` 实时读。 */
  const _glid=new WeakMap();let _glidSeq=0;
  function glid(o){let v=_glid.get(o);if(v==null){v=++_glidSeq;_glid.set(o,v);}return v;}
  function imgSig(){
    const os=S.objs||[];
    let s="";
    for(let i=0;i<os.length;i++){
      const o=os[i];
      if(!o||o.type!=="image")continue;
      const im=o.img;
      /* 这个签名回答两个问题：纹理要不要重新上传 + `texList` 里的引用还对不对。
         所以它含「集合成员（下标 + id）+ 对象身份 + 解码状态」。 */
      s+=i+":"+(o.id||"")+":"+glid(o)+":"+((im&&im.width&&im.complete)?(im.naturalWidth||im.width):0)+"|";
    }
    return s;
  }

  /* ---------- 几何 ---------- */

  /* 视口剔除框。build() 与增量追加必须用【同一个口径】。 */
  function viewBox(){
    const z=S.zoom||1;
    const halfW=(cvW/z)*GLX_MARGIN*0.5, halfH=(cvH/z)*GLX_MARGIN*0.5;
    const ccx=(-S.pan.x+cvW/2)/z, ccy=(-S.pan.y+cvH/2)/z;
    return {x0:ccx-halfW,y0:ccy-halfH,x1:ccx+halfW,y1:ccy+halfH};
  }

  /* 一条笔迹 → 三角带实例（每条 12 float）。
     中线/半宽/法向全部来自 wbInk.rows()（与 2D 同一个 profile()）。
     端点圆头额外铺 3 行：沿切线回退 hw·sinφ、半宽 hw·cosφ（φ=30/60/90），
     这样带子的轮廓就是那个半圆，覆盖率仍由同一个距离场算。 */
  /* 变长 float 写入器。为什么不用普通数组：
     emitSpans 是 build 的热路径（真实板 12 万段），旧写法每行都 push 一个
     [x,y,ox,oy] 数组、再按段 push 12 个参数 —— 实测 1201 笔 / 5.4 万段要 96ms，
     而整段几何本来只要 20ms 量级。改成预分配 Float32Array + 游标后没有分配、
     没有元数检查，也不再触发数组扩容。 */
  function mkW(cap){
    return {a:new Float32Array(cap||4096),n:0};
  }
  function wGrow(w,need){
    if(w.n+need<=w.a.length)return;
    let cap=w.a.length*2||4096;
    while(cap<w.n+need)cap*=2;
    const b=new Float32Array(cap);
    b.set(w.a.subarray(0,w.n));
    w.a=b;
  }

  function emitSpans(o,w){
    let r=null;
    try{
      const f=wbInk.resolveFlags(o);
      /* 1.4.88：必须把 wmin / tip 一起传给 rows()，否则 GL 那一层：
           · 丢掉"2 设备px 下限"（低倍下比 2D 细）；
           · tip 缺省 ⇒ 走 1.4.83 的收敛锥化（几乎不收笔锋）⇒ 两端比 2D 钝。
         同一块板在"GL 过渡层盖着"与"主画布精确"两种状态下就会长得不一样 ——
         用户看到的"字形一直在变"里，这是第二处来源。两边必须同一份宽度口径。 */
      r=wbInk.rows(o.points,{width:f.base,pressure:f.pressure,taper:f.taper,wmin:f.wmin,tip:f.tip});
    }catch(e){r=null;}
    if(!r||!r.n||r.n<2)return 0;
    const m=r.m,n=r.n,mx=o.moveX||0,my=o.moveY||0;
    const col=hex(o.color||"#1f1f1f");
    const al=(o.opacity==null?1:o.opacity);
    const cr=col[0],cg=col[1],cb=col[2];
    const at=i=>{const b=i*5;return m[b]+mx;};
    const aty=i=>{const b=i*5;return m[b+1]+my;};
    /* 两端切线 */
    let tx1=at(1)-at(0),ty1=aty(1)-aty(0),L1=Math.hypot(tx1,ty1);
    if(L1<1e-9){tx1=1;ty1=0;L1=1;} tx1/=L1;ty1/=L1;
    let tx2=at(n-1)-at(n-2),ty2=aty(n-1)-aty(n-2),L2=Math.hypot(tx2,ty2);
    if(L2<1e-9){tx2=1;ty2=0;L2=1;} tx2/=L2;ty2/=L2;
    const hw0=m[4],hw1=m[(n-1)*5+4];
    const nx0=m[2],ny0=m[3],nx1=m[(n-1)*5+2],ny1=m[(n-1)*5+3];
    /* 行 = n 个中线行 + 两端各 3 行圆头；段 = 行数-1。直接流式写，不建中间行表。 */
    const cnt=n+5;
    wGrow(w,cnt*SPAN);
    const A=w.a;
    let p=w.n,row=0;
    let qx=0,qy=0,qox=0,qoy=0;
    const put=(x,y,ax,ay)=>{
      if(row>0){
        A[p]=qx;A[p+1]=qy;A[p+2]=x;A[p+3]=y;
        A[p+4]=qox;A[p+5]=qoy;A[p+6]=ax;A[p+7]=ay;
        A[p+8]=cr;A[p+9]=cg;A[p+10]=cb;A[p+11]=al;
        p+=SPAN;
      }
      qx=x;qy=y;qox=ax;qoy=ay;row++;
    };
    const CS=[-1,-0.866,-0.5,0];   /* cos(90/60/30/0) → 从笔尖往笔身走 */
    const SS=[1,0.866,0.5,0];
    for(let k=0;k<3;k++){          /* 起点：φ = 90,60,30 */
      const s=SS[k],c=CS[k];
      put(at(0)-tx1*hw0*s,aty(0)-ty1*hw0*s,nx0*hw0*c,ny0*hw0*c);
    }
    for(let i=0;i<n;i++){
      const b=i*5,hw=m[b+4];
      put(m[b]+mx,m[b+1]+my,m[b+2]*hw,m[b+3]*hw);
    }
    for(let k=2;k>=0;k--){         /* 终点：φ = 30,60,90 */
      const s=SS[k],c=CS[k];
      put(at(n-1)+tx2*hw1*s,aty(n-1)+ty2*hw1*s,nx1*hw1*c,ny1*hw1*c);
    }
    w.n=p;
    /* 理论段数 = 行数-1 = n+5，与实际写入段数一致 */
    return cnt;
  }

  /* 擦除遮罩 → 胶囊段（10 float）。必须与 2D 的 emPaths() 【同一条分段规则】：
     只有"半径相等 + 间距 ≤ r×2.2"的相邻圆盘才连成一段，否则各自成圆。
     以前这里无条件把相邻圆盘连成胶囊 —— 橡皮一次划过整条笔迹时采样间距会很大，
     于是 GL 在这两个圆盘之间【架了一根粗胶囊】，把本来该留着的中段全部挖掉
     （实测：4 点笔迹 + 91 个遮罩盘，2D 还剩一条细线，GL 全空）。
     半径不同也是一个断点：2D 分段按半径分组，跨半径连起来会把细盘那一侧放大。 */
  function emitMask(o,out){
    const em=o.eraseMask;
    if(!(em&&em.length))return {n:0,bx:null};
    const mx=o.moveX||0,my=o.moveY||0;
    let x0=1e9,y0=1e9,x1=-1e9,y1=-1e9,count=0;
    const one=(px,py,r)=>{
      out.push(px,py,px,py,r,r,1,1,1,1);count++;
      if(px-r<x0)x0=px-r; if(py-r<y0)y0=py-r;
      if(px+r>x1)x1=px+r; if(py+r>y1)y1=py+r;
    };
    for(let i=0;i<em.length;){
      const a=em[i];
      if(!(a.r>0)){i++;continue;}
      let j=i;
      while(j+1<em.length){
        const b=em[j+1];
        if(!(b.r>0))break;
        if(Math.abs(b.r-a.r)>1e-6)break;
        if(Math.hypot(b.x-a.x,b.y-a.y)>a.r*2.2)break;
        j++;
      }
      if(j===i){ one(a.x+mx,a.y+my,a.r); }
      else{
        for(let k=i;k<j;k++){
          const p=em[k],q=em[k+1];
          const ax=p.x+mx,ay=p.y+my,bx2=q.x+mx,by2=q.y+my;
          out.push(ax,ay,bx2,by2,p.r,q.r,1,1,1,1);count++;
          if(ax-p.r<x0)x0=ax-p.r; if(ay-p.r<y0)y0=ay-p.r;
          if(ax+p.r>x1)x1=ax+p.r; if(ay+p.r>y1)y1=ay+p.r;
          if(bx2-q.r<x0)x0=bx2-q.r; if(by2-q.r<y0)y0=by2-q.r;
          if(bx2+q.r>x1)x1=bx2+q.r; if(by2+q.r>y1)y1=by2+q.r;
        }
      }
      i=j+1;
    }
    return {n:count,bx:(x1>x0)?[x0,y0,x1,y1]:null};
  }

  /* 笔迹点集包围盒（比计算几何便宜，用于视口剔除） */
  function ptsBox(o){
    const pts=o.points;
    if(!pts||!pts.length)return null;
    const mx=o.moveX||0,my=o.moveY||0;
    let x0=1e9,y0=1e9,x1=-1e9,y1=-1e9;
    for(let k=0;k<pts.length;k++){
      const q=pts[k],qx=q.x+mx,qy=q.y+my;
      if(qx<x0)x0=qx; if(qy<y0)y0=qy;
      if(qx>x1)x1=qx; if(qy>y1)y1=qy;
    }
    return [x0,y0,x1,y1];
  }

  /* 2D 能不能画出这一条（判据与 drawStroke 同源：points>=2 且 wbInk.cached 有段） */
  function canDraw2D(o){
    try{
      if(!o||!o.points||o.points.length<2)return false;
      const ol=wbInk.cached(o);
      return !!(ol&&ol.segs&&ol.segs.length);
    }catch(e){return false;}
  }
  /* 真的静止 —— 与主画布 glxStill() 的口径一致：没有书写、没有拖动、
     没有缩放过渡、没有分带、没有合成器位移。只有这时读回像素才有意义。 */
  function stillNow(){
    try{
      if(typeof S!=="object"||!S)return false;
      if(S.drawing)return false;
      if(typeof dragMode!=="undefined"&&dragMode)return false;
      if(typeof _zoomPending!=="undefined"&&_zoomPending)return false;
      if(typeof _band!=="undefined"&&_band)return false;
      if(typeof _zPrev!=="undefined"&&_zPrev)return false;
      return true;
    }catch(e){return false;}
  }
  /* 采样点：每条笔迹一个，最多 64 条（均匀抽样）。点必须落在视口内，
     否则 readPixels 读到边框外，会把「在屏外」误判成「漏画」。 */
  function collectChecks(){
    inkChk=null;
    const os=(typeof S==="object"&&S&&S.objs)||[];
    const bg=hex(S.bg||"#ffffff");
    const dpr=DPR||1, k=(S.zoom||1)*dpr;
    const Wg=W||(cv?cv.width:0), Hg=H||(cv?cv.height:0);
    if(!Wg||!Hg)return;
    const cand=[];
    for(let i=0;i<os.length;i++){
      const o=os[i];
      if(!o||o.type!=="stroke")continue;
      /* 带擦除遮罩：采样点可能正落在洞里 —— 那是「该没墨」，不是漏画 */
      if(o.eraseMask&&o.eraseMask.length)continue;
      const pts=o.points;
      if(!pts||pts.length<2)continue;
      if(o.opacity!=null&&o.opacity<0.35)continue;     /* 几乎透明的笔，看不见是正常的 */
      const col=hex(o.color||"#1f1f1f");
      const dc=Math.max(Math.abs(col[0]-bg[0]),Math.abs(col[1]-bg[1]),Math.abs(col[2]-bg[2]));
      if(dc<0.235)continue;                           /* 与底色差 <60/255：看不见是正常的 */
      cand.push(o);
    }
    if(!cand.length)return;
    /* ⚠ 1.4.188：先挑「此刻真的在屏上」的，再均匀抽样。
       旧写法是"每 step 条挑一条"，大板上 step 会很大（3000 条 → step=63），
       挑中的绝大多数在屏外，最后只剩 1~2 个采样点 —— 最该被检的大板反而几乎没覆盖。 */
    const vis=[];
    for(let i=0;i<cand.length&&vis.length<800;i++){
      const o=cand[i];
      const pts=o.points,n=pts.length;
      const mx=o.moveX||0,my=o.moveY||0;
      /* 先试 38% 处，出视口就试 62% 处（两端都在屏外就放弃这一条） */
      for(const t of [0.38,0.62]){
        const q=pts[Math.min(n-1,Math.max(0,Math.floor(n*t)))];
        const wx=q.x+mx, wy=q.y+my;
        const sx=wx*k+S.pan.x*dpr, sy=wy*k+S.pan.y*dpr;
        if(sx<6||sy<6||sx>Wg-6||sy>Hg-6)continue;
        /* ⚠ 存【世界坐标】：视图变了（zoom/pan）几何不一定重建（视口还在余量框内），
           采样点却必须按新视图换算 —— 存屏幕坐标会读到过期位置（实测 0.34× 建的点
           在 1.0× 下 23/23 全判「缺」，全是假阳性）。 */
        vis.push({wx:wx,wy:wy,o:o});
        break;
      }
    }
    if(!vis.length)return;
    const out=[];
    const step2=Math.max(1,Math.ceil(vis.length/64));
    for(let i=0;i<vis.length&&out.length<64;i+=step2)out.push(vis[i]);
    if(out.length)inkChk=out;
  }
  /* 读回采样点：与底色差 <8/255 视为「这一层这一点没有墨」。
     ⚠ 1.4.188：「这一层没墨」≠「漏画」—— 再问一次主画布：
       2D 那里有墨（5×5 里 ≥3 个像素与底色差 ≥60）才算这一层漏了；
       两边都没有 ⇒ 不是换层能修的（被白色形状盖住 / 被擦除洞吃掉 / 真的两边都没画），
       交给主画布自检去补，绝不在这里瞎切层。 */
  function inkAt2D(sx,sy){
    try{
      if(typeof ctx==="undefined"||!ctx||!ctx.getImageData)return -1;
      const x0=Math.max(0,Math.min(sx-2,W-5)), y0=Math.max(0,Math.min(sy-2,H-5));
      const d=ctx.getImageData(x0,y0,5,5).data;
      const bg=hex(S.bg||"#ffffff");
      const br=bg[0]*255,bgG=bg[1]*255,bb=bg[2]*255;
      let n=0;
      for(let i=0;i<d.length;i+=4){
        const dc=Math.max(Math.abs(d[i]-br),Math.abs(d[i+1]-bgG),Math.abs(d[i+2]-bb));
        if(dc>=60)n++;                 /* 60/255 = collectChecks 的"看得见"门槛；1px 网格线（~23）过不了这关 */
      }
      return n>=3?1:0;
    }catch(e){return -1;}
  }
  function checkInk(){
    if(!inkChk||!inkChk.length)return -1;
    const bg=hex(S.bg||"#ffffff");
    const br=bg[0]*255,bgG=bg[1]*255,bb=bg[2]*255;
    const px=new Uint8Array(4);
    const dpr=DPR||1, k=(S.zoom||1)*dpr;
    let miss=0, both=0;
    inkMissObjs.length=0;
    for(let i=0;i<inkChk.length;i++){
      const q=inkChk[i];
      const sx=(q.wx*k+S.pan.x*dpr)|0, sy=(q.wy*k+S.pan.y*dpr)|0;
      if(sx<1||sy<1||sx>=W-1||sy>=H-1)continue;   /* 出视口的点不计（本来就不该有墨） */
      try{gl.readPixels(sx,H-1-sy,1,1,gl.RGBA,gl.UNSIGNED_BYTE,px);}catch(e){return -1;}
      const dc=Math.max(Math.abs(px[0]-br),Math.abs(px[1]-bgG),Math.abs(px[2]-bb));
      if(dc>=8)continue;                          /* 有墨：这一层是好的 */
      const c2=inkAt2D(sx,sy);
      if(c2===1){miss++;if(q.o)inkMissObjs.push(q.o);}   /* 2D 画得出、GL 画不出 ⇒ 这一层漏了 */
      else if(c2===0)both++;                      /* 两边都没墨 ⇒ 不是切层能修的 */
    }
    inkMiss=miss; inkBoth=both;
    return miss;
  }
  /* 主画布这一刻是不是「当前视图的精确画面」—— 只有是，撤掉这一层才不会给用户看糊
     （规则 23 的窗口：`_zoomPending || _band || _cacheZoom!==S.zoom` 时必须由矢量层顶着）。 */
  function zoomExact2D(){
    try{
      if(typeof _cacheZoom==="undefined")return false;
      if(typeof _zoomPending!=="undefined"&&_zoomPending)return false;
      if(typeof _band!=="undefined"&&_band)return false;
      if(typeof _zPrev!=="undefined"&&_zPrev)return false;
      return Math.abs((+_cacheZoom||0)-(S.zoom||1))<1e-6;
    }catch(e){return false;}
  }
  /* 1.4.188：读数搬出 render 的可见帧 —— readPixels 是 GPU→CPU 同步点（64 点最坏 14ms），
     压在上屏那一帧上就是"抬笔/停手时掉一帧"。这里延到 140ms 后的空闲任务里做，
     一次自检只发生一次，写完就 hide()。 */
  /* 自检的执行体（产品路径与 recheck 共用）。返回：>=0 = 缺失点数；-1 = 没有采样集/
     读失败；-2 = 这一刻不该检（在写/在拖/主画布不是精确画面）—— 后者是【保护】，
     撤层会让用户看到糊。 */
  function inkSelfCheck(){
    if(!inkChk||!inkChk.length)return -1;
    if(!stillNow())return -2;
    if(!zoomExact2D())return -2;
    inkChkRuns++;
    return checkInk();
  }
  function scheduleInkCheck(){
    if(inkChkT||!shown||!inkChk||!inkChk.length)return;
    inkChkT=setTimeout(()=>{
      inkChkT=0;
      if(!shown||!st.init||ctxLost)return;
      let m=-1;
      const _ta=performance.now();
      try{m=inkSelfCheck();}catch(e){m=-1;}
      st.missMs=+(performance.now()-_ta).toFixed(2);
      if(m<=0)return;
      /* 证伪这一份几何：canUse 之后不许它再上屏（否则每 1.6s 闪一次）；
         撤层用软淡出（主画布底下是完整画面，用户看到的是"笔迹回来"，不是"画面跳一下"）。 */
      inkMissRev=geoRev;
      inkMissAt=performance.now();
      /* 同一个对象被证明两次 → 不是偶发漏画，是这一层根本画不对它 ⇒ 整场让位（2D 出图），
         这样绝不会出现"每写一笔就淡出一次"。只出现一次的对象按偶发处理，不牵连全板。 */
      let persist=false;
      try{
        for(const bad of inkMissObjs){
          const c=(inkBadCnt.get(bad)||0)+1;
          inkBadCnt.set(bad,c);
          if(c>=2)persist=true;
        }
      }catch(e){}
      if(persist){
        inkBadHit++;
        inkYieldN++;
        /* 第一次「同一对象被抓两次」先歇 60s（可能是重建前后各一次偶发），
           第二轮再犯才整场让位：宁可退化成纯 2D，也不许反复闪。 */
        inkYieldUntil = inkYieldN>=2 ? Infinity : (performance.now()+60000);
      }
      try{hide(true);}catch(e){}
    },140);
  }

  function build(){
    const _tb=performance.now();
    inkZero=0;
    const z=S.zoom||1;
    const halfW=(cvW/z)*GLX_MARGIN*0.5, halfH=(cvH/z)*GLX_MARGIN*0.5;
    const ccx=(-S.pan.x+cvW/2)/z, ccy=(-S.pan.y+cvH/2)/z;
    const box={x0:ccx-halfW,y0:ccy-halfH,x1:ccx+halfW,y1:ccy+halfH};
    geoView={zoom:z,pan:{x:S.pan.x,y:S.pan.y}};
    geoBuilt=box;
    const plain=mkW(1<<16),holed=mkW(4096),mask=[],items=[];
    let lackImg=0,_tSpan=0,_tMask=0,_tUp=0;
    const objs=S.objs||[];
    const imgs=[];
    for(let i=0;i<objs.length;i++){
      const o=objs[i];
      if(!o||o.type!=="image")continue;
      if(!o.img||!o.img.width||!o.img.complete){lackImg++;continue;}
      imgs.push(o);
    }
    for(let i=0;i<objs.length;i++){
      const o=objs[i];
      if(!o||o.type!=="stroke")continue;
      const bb=ptsBox(o);
      if(!bb)continue;
      const pad=(o.width||3)*1.2+8;
      if(bb[2]+pad<box.x0||bb[3]+pad<box.y0||bb[0]-pad>box.x1||bb[1]-pad>box.y1)continue;
      const hasEm=!!(o.eraseMask&&o.eraseMask.length);
      if(!hasEm){
        const _ts=performance.now();
        const _c0=emitSpans(o,plain);
        _tSpan+=performance.now()-_ts;
        /* 1.4.187：GL 段生成失败（NaN 点/极端压感…）但 2D 能画 ⇒ 这一层会少一条线，
           记账让 show() 回滚。2D 也画不出来的不算（那是数据本身的问题）。 */
        if(!_c0&&canDraw2D(o))inkZero++;
        continue;
      }
      const v0=holed.n/SPAN;
      const c=emitSpans(o,holed);
      if(!c){holed.n=v0*SPAN;if(canDraw2D(o))inkZero++;continue;}
      const mk=emitMask(o,mask);
      /* scissor 必须覆盖【整条笔迹】，不能只用洞的 bbox ——
         1.4.47~1.4.49 就是把 scissor 留在洞的 bbox 上直接画笔迹，
         结果整条笔迹被裁进那个小方框里，屏幕上表现为"笔画碎成一串小段"。
         这里取"笔迹包围盒 ∪ 洞包围盒"，再按笔宽外扩。 */
      const padW=(o.width||3)*1.6+3;
      let wx0=bb[0]-padW,wy0=bb[1]-padW,wx1=bb[2]+padW,wy1=bb[3]+padW;
      if(mk.bx){
        wx0=Math.min(wx0,mk.bx[0]-1);wy0=Math.min(wy0,mk.bx[1]-1);
        wx1=Math.max(wx1,mk.bx[2]+1);wy1=Math.max(wy1,mk.bx[3]+1);
      }
      items.push({s:v0,c:c,ms:mask.length/MASK-mk.n,mc:mk.n,bx:mk.bx,wb:[wx0,wy0,wx1,wy1]});
    }
    const _tu0=performance.now();
    const plainN=plain.n/SPAN,holedN=holed.n/SPAN,maskN=mask.length/MASK;
    const capOf=n=>Math.max(64,Math.ceil(n*GLX_CAP));
    const pc=capOf(plainN),hc=capOf(holedN),mc=capOf(maskN);
    gl.bindBuffer(gl.ARRAY_BUFFER,bufPlain);
    gl.bufferData(gl.ARRAY_BUFFER,pc*SPAN_B,gl.DYNAMIC_DRAW);
    if(plainN)gl.bufferSubData(gl.ARRAY_BUFFER,0,plain.a.subarray(0,plain.n));
    gl.bindBuffer(gl.ARRAY_BUFFER,bufHoled);
    gl.bufferData(gl.ARRAY_BUFFER,hc*SPAN_B,gl.DYNAMIC_DRAW);
    if(holedN)gl.bufferSubData(gl.ARRAY_BUFFER,0,holed.a.subarray(0,holed.n));
    gl.bindBuffer(gl.ARRAY_BUFFER,bufMask);
    gl.bufferData(gl.ARRAY_BUFFER,mc*MASK_B,gl.DYNAMIC_DRAW);
    if(maskN)gl.bufferSubData(gl.ARRAY_BUFFER,0,new Float32Array(mask));
    maskCache=new Float32Array(mask);
    _tUp=performance.now()-_tu0;
    geo={plainN:plainN,holedN:holedN,maskN:maskN,items:items,plainCap:pc,holedCap:hc,maskCap:mc,
         n:plainN+holedN};
    geoRefs=objs.slice();
    geoFp=fpAll(objs);
    st.segs=geo.n;st.items=plainN>0?1:0;st.holed=items.length;
    st.tSpan=+_tSpan.toFixed(1);st.tUp=+_tUp.toFixed(1);st.tTotal=+(performance.now()-_tb).toFixed(1);
    st.lackImg=lackImg;

    /* 纹理：只在图片集合变化时重新上传 */
    const imgS=imgSig();
    texSig=imgS;
    const _tt=performance.now();
    if(!(texList&&imgS===texUpSig)){
      if(texList)for(const t of texList){try{gl.deleteTexture(t.tex);}catch(e){}}
      texList=[];texErr=0;
      for(const o of imgs){
        const tex=gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D,tex);
        /* ⚠ UNPACK_FLIP_Y_WEBGL 必须 false：下面 UV 是"世界 y0（上边）配 v=0"，
           置 true 会把图片在显存里翻一次 → 整张图上下翻转（笔迹正常，所以
           只看笔迹的像素对比抓不到）。 */
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,false);
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
        try{gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,o.img);}
        catch(e){try{gl.deleteTexture(tex);}catch(e2){}lackImg++;texErr++;continue;}
        /* 只存"纹理 + 对象引用"。位置/尺寸/透明度【不许】存快照 ——
           拖动图片只改 o.x/o.y，imgSig 不变、这里不会重建，快照就永远停在旧值。 */
        texList.push({tex:tex,o:o});
      }
      texUpSig=imgS;
    }
    st.imgs=texList.length;
    st.texMs=+(performance.now()-_tt).toFixed(1);
    st.buildMs=+(performance.now()-_tb).toFixed(1);
    collectChecks();          /* 1.4.187：几何变了，采样点必须跟着重建 */
    return true;
  }

  /* 单对象内容指纹（增量追加的判据之一）。引用相同还不够 —— 拖动提交只改
     moveX/moveY、擦除只改 eraseMask，对象引用一直不变。 */
  function fp1(o){
    return ((o.points&&o.points.length)||0)+((o.moveX||0)*7)+((o.moveY||0)*13)
      +(((o.eraseMask&&o.eraseMask.length)||0)*3);
  }
  function fpAll(os){
    let s=0;
    for(let i=0;i<os.length;i++){const o=os[i];if(o)s+=fp1(o);}
    return s;
  }

  /* 增量追加：写一笔只往三块 buffer 尾部写，已上传的字节不动。
     判据写得死：视图没变、已有对象的引用与内容都没变、新增全是无遮罩笔迹、
     容量够。任何一条不满足就返回 false（走全量重建）——宁可慢一次，不许画错。 */
  function tryAppend(){
    if(!geo||!geoRefs||!geoView)return false;
    if(Math.abs(S.zoom-geoView.zoom)>1e-9)return false;
    if(Math.abs(S.pan.x-geoView.pan.x)>0.001||Math.abs(S.pan.y-geoView.pan.y)>0.001)return false;
    let sig="";
    try{sig=imgSig();}catch(e){return false;}
    if(sig!==texSig)return false;
    const os=S.objs||[];
    const n0=geoRefs.length;
    if(os.length<=n0)return false;
    let sum=0;
    for(let i=0;i<n0;i++){
      const o=os[i];
      if(o!==geoRefs[i])return false;
      sum+=fp1(o);
    }
    if(sum!==geoFp)return false;
    const box=viewBox();
    const addP=mkW(4096),addH=[],addM=[],addI=[];
    for(let i=n0;i<os.length;i++){
      const o=os[i];
      if(!o)return false;
      if(o.type!=="stroke")return false;
      /* 带遮罩的新笔走全量：洞要配 mask 段与 bbox，混合追加容易错位。
         写一笔的正常路径不会带遮罩（橡皮是另一次操作）。 */
      if(o.eraseMask&&o.eraseMask.length)return false;
      const bb=ptsBox(o);
      if(!bb)continue;
      const pad=(o.width||3)*1.2+8;
      if(bb[2]+pad<box.x0||bb[3]+pad<box.y0||bb[0]-pad>box.x1||bb[1]-pad>box.y1)continue;
      /* 1.4.187：新笔段生成不出来就退回全量重建（全量里会记 inkZero），
         不许「追加成功了但这一笔没进去」。 */
      if(!emitSpans(o,addP))return false;
    }
    const np=addP.n/SPAN;
    if(!np)return false;
    if(geo.plainN+np>geo.plainCap)return false;
    /* ⚠ SPAN_B 是【字节】步长，bufferSubData 的 offset 也是字节。
       写成 plainN*SPAN*4 会写到 4 倍位置（超出容量被静默丢弃），
       而段数计数照常增加 —— "追加成功了但新笔不见了"（1.4.48 踩过）。 */
    gl.bindBuffer(gl.ARRAY_BUFFER,bufPlain);
    gl.bufferSubData(gl.ARRAY_BUFFER,geo.plainN*SPAN_B,addP.a.subarray(0,addP.n));
    geo.plainN+=np;
    geo.n=geo.plainN+geo.holedN;
    st.segs=geo.n;
    st.appends=(st.appends||0)+1;
    geoRefs=os.slice();
    geoFp=fpAll(os);
    collectChecks();          /* 1.4.187：新增笔迹也要进采样集 */
    return true;
  }

  function ensureGeo(){
    let rev;
    try{
      const s=(typeof sceneSig==="function")?sceneSig():null;
      rev=s&&s.all!=null?("s:"+s.all):("r:"+((typeof _objsRev==="number")?_objsRev:-1));
    }catch(e){rev="r:"+((typeof _objsRev==="number")?_objsRev:-1);}
    /* 视图跑出"建几何时那个余量框"就要重建：否则视口边缘会缺内容。
       ⚠ 旧判据是"倍率变化 > 1.32 倍 **并且** 平移超过 0.9 屏"—— 缩小 0.6 倍时平移
       往往一点没动，于是永远不重建，而缩小后**新进入视口的那圈内容根本没进几何**：
       屏幕上表现为"缩小以后边缘整块内容不见了"（实测 0.6 倍缺 14671 段）。
       正确判据只有一个：当前要画的框（含余量）是否被建几何时的框包含。
       ⚠ 但重建是 88~208ms 的同步开销，绝不能落在过渡帧里（check-bandzoom ② 当场抓到
       90.7ms）。所以只有【空闲时段】（prewarm/warm）才允许因视口扩张而重建；
       过渡期先把旧几何画完（边缘可能暂时空一条），精细整帧随后就补齐。 */
    if(geo&&geoBuilt){
      /* ===== 1.4.147：判据必须是【纯视口】，不能用 viewBox() =====
         `viewBox()` 是"视口 × GLX_MARGIN"，而 `geoBuilt` 也是按同一比例缩放的 ——
         两边比值恒等于 `z_build/z_now`，**与余量大小完全无关**。后果是：
           · 只要缩小一点点就判"跑出余量框"；平移到任何位置也一样；
           · 过渡期按铁律不重建（busy 分支）→ 一直用旧几何画；
           · 同时 `staleView` 恒为 1 → `scheduleGlxPrewarm` 反复触发全量重建（88~208ms）。
         用户看到的就是"层没切过来 / 乱跳 + 边缘笔画缺失，过一会儿又回来"。
         `geoBehind()`（见文件末尾 1.4.53 那段注释）早就改成纯视口并实测过
         "margin 从 1.8 加到 2.8 完全没用，behind 依旧 8/8" —— 这里漏改，同一判据两处不一致。
         现在两处统一：需求 = 视口本身，提供 = 视口_build × GLX_MARGIN，
         于是"缩小 ≤ GLX_MARGIN 倍"不再误判，只有当视口真的跑出建几何时的框才重建。 */
      const _vz=S.zoom||1;
      const _vx0=(-S.pan.x)/_vz,_vy0=(-S.pan.y)/_vz;
      const vb={x0:_vx0,y0:_vy0,x1:_vx0+cvW/_vz,y1:_vy0+cvH/_vz};
      if(vb.x0<geoBuilt.x0||vb.y0<geoBuilt.y0||vb.x1>geoBuilt.x1||vb.y1>geoBuilt.y1){
        /* 只挡"过渡期"。稳态/装配期照旧立刻重建，否则这笔钱会从
           "用户看不见的时刻"挪到"第一次缩放那一帧"。
           ⚠ 1.4.51：`_zPrev` **必须**算进 busy。合成器过渡（`zoomPreviewApply`）
           根本不设 `_zoomPending` —— 它只改 CSS transform + 调 show()。
           于是"busy=false → 立刻重建"这条在连续滚轮里变成【每一步都全量重建】：
           真实板实测 preview 阶段连续 4 帧 124~135ms（`_dbg-zoomfps` REAL=1，0.5 倍），
           而关掉 GL 层做对照时 preview 全是 17ms。这也解释了 1.4.50 交付后
           "缩放反而更卡"的观感。 */
        let busy=false;
        try{busy=!!((typeof _zoomPending!=="undefined"&&_zoomPending)||
                    (typeof _band!=="undefined"&&_band)||
                    (typeof _zPrev!=="undefined"&&_zPrev));}catch(e){}
        /* ===== 1.4.107：平移期间同样绝不许重建几何 =====
           平移不改变任何一个世界坐标（顶点数据一个字节都不用动），唯一要更新的是
           "视口有没有跑出建几何时那个框"。这件事由上层 `glxBusy()` 判：
           跑出就让位给 2D（宁可露出栅格化画面，也不能边缘缺内容），跑不出就继续
           用旧几何画 —— 每帧只花一次 render（2~3ms）。
           ⚠ 不加这条的后果：视图精确时的平移（`_zPrev` 已撤 → busy=false）会走
           `geoRev=-1` → 每一帧都 `build()` 88~208ms —— 这正是 1.4.53 实测
           "这一层在场平移 p95 60.3ms / builds 4→83" 的根因，
           也是 1.4.53 干脆让平移让位的真正原因。把这条补上，"平移时这一层在场"
           才第一次变得可行（用户 1.4.107 报「缩放后拖拽整个画面闪一下」的根治就在于此）。 */
        try{if(!busy&&typeof dragMode!=="undefined"&&dragMode==="pan")busy=true;}catch(e){}
        if(idleNow||!busy)geoRev=-1;
        else{
          st.staleView=1;
          /* ===== 1.4.147：几何真的装不下当前视口时，必须【让位】，不许硬撑 =====
             过渡期按铁律不许重建（88~208ms 同步开销），原来的做法是"继续拿旧几何画"。
             但旧几何里根本没有视口外圈那些对象 —— 屏幕上就是【边缘一整圈笔画缺失】，
             等手停、`scheduleGlxPrewarm` 在 idle 里重建之后才补回来。
             这正是用户报的"笔画缺漏，过一会儿又回来了"。
             让位回 2D 只是糊：规则 14 保证分带中间态不上屏，主画布上永远是
             【完整的旧位图拉伸】，一个对象都不缺。缺内容比糊严重得多 ——
             与 `canUse()` 里"宁可糊也不缺内容"是同一条原则。
             `viewStale` 已经记下，300ms 的 prewarm 会在 idle 时把几何补齐，
             下一次缩放又是清楚的矢量帧。 */
          return false;
        }
      }
    }
    const sig=imgSig();
    if(geo&&geoRev===rev&&sig===texSig)return true;
    if(geo&&geoRev!==rev){
      const _ta=performance.now();
      const ap=tryAppend();
      st.appendMs=+(performance.now()-_ta).toFixed(2);
      if(ap){geoRev=rev;st.staleView=0;return true;}
    }
    geoRev=rev;
    st.builds++;
    const _rb=build();
    if(_rb)st.staleView=0;      /* 重建就是用当前视图重算 geoBuilt，落后记号随之作废 */
    return _rb;
  }

  /* ---------- 绘制 ---------- */
  function bindSpan(buf,i){
    gl.bindBuffer(gl.ARRAY_BUFFER,bufCorner);
    gl.vertexAttribPointer(A.corner,2,gl.FLOAT,false,0,0);
    gl.enableVertexAttribArray(A.corner);
    gl.vertexAttribDivisor(A.corner,0);
    gl.bindBuffer(gl.ARRAY_BUFFER,buf);
    const off=i*SPAN_B;
    gl.vertexAttribPointer(A.p,4,gl.FLOAT,false,SPAN_B,off);
    gl.vertexAttribPointer(A.o,4,gl.FLOAT,false,SPAN_B,off+16);
    gl.vertexAttribPointer(A.c,4,gl.FLOAT,false,SPAN_B,off+32);
    gl.enableVertexAttribArray(A.p);
    gl.enableVertexAttribArray(A.o);
    gl.enableVertexAttribArray(A.c);
    gl.vertexAttribDivisor(A.p,1);
    gl.vertexAttribDivisor(A.o,1);
    gl.vertexAttribDivisor(A.c,1);
  }
  function bindMask(buf,i){
    gl.bindBuffer(gl.ARRAY_BUFFER,bufCorner);
    gl.vertexAttribPointer(A.corner,2,gl.FLOAT,false,0,0);
    gl.enableVertexAttribArray(A.corner);
    gl.vertexAttribDivisor(A.corner,0);
    gl.bindBuffer(gl.ARRAY_BUFFER,buf);
    const off=i*MASK_B;
    gl.vertexAttribPointer(A.mp,4,gl.FLOAT,false,MASK_B,off);
    gl.vertexAttribPointer(A.mr,2,gl.FLOAT,false,MASK_B,off+16);
    gl.enableVertexAttribArray(A.mp);
    gl.enableVertexAttribArray(A.mr);
    gl.vertexAttribDivisor(A.mp,1);
    gl.vertexAttribDivisor(A.mr,1);
    /* pMask 不用 slot 3（aC），但它此刻是 pInk 留下的 divisor=1 数组属性，
       ANGLE 下参与 drawArrays 会读越界数据 */
    gl.disableVertexAttribArray(A.c);
  }
  function useInk(){
    gl.useProgram(pInk);
    const k=S.zoom*DPR;
    gl.uniform2f(U.half,W/2,H/2);
    gl.uniform1f(U.k,k);
    gl.uniform2f(U.pan,S.pan.x*DPR,S.pan.y*DPR);
  }
  function drawInk(){
    if(!geo||!geo.n)return;
    useInk();
    if(geo.plainN>0){
      bindSpan(bufPlain,0);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,6,geo.plainN);
    }
    if(typeof window!=="undefined"&&window.__GLX_NOHOLE)return;
    const NS=(typeof window!=="undefined"&&window.__GLX_NOSTENCIL);
    const items=geo.items;
    for(let n=0;n<items.length;n++){
      const g=items[n];
      if(NS||!g.mc||!g.wb){
        bindSpan(bufHoled,g.s);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,6,g.c);
        continue;
      }
      /* 带洞：scissor 到洞的屏幕 bbox（只清这一小片 stencil），
         先把洞写成 1，再画笔迹时 NOTEQUAL 剔除。 */
      const k=S.zoom*DPR;
      /* scissor = 笔迹 ∪ 洞 的世界包围盒 → 屏幕；外扩 2 设备像素吃掉 AA 边 */
      let x0=(g.wb[0]*k+S.pan.x*DPR-2)|0,y0=(g.wb[1]*k+S.pan.y*DPR-2)|0;
      let x1=Math.ceil(g.wb[2]*k+S.pan.x*DPR+2),y1=Math.ceil(g.wb[3]*k+S.pan.y*DPR+2);
      x0=Math.max(0,Math.min(W,x0));y0=Math.max(0,Math.min(H,y0));
      x1=Math.max(0,Math.min(W,x1));y1=Math.max(0,Math.min(H,y1));
      if(x1<=x0||y1<=y0)continue;
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(x0,H-y1,x1-x0,y1-y0);
      gl.clearStencil(0);
      gl.clear(gl.STENCIL_BUFFER_BIT);
      gl.enable(gl.STENCIL_TEST);
      gl.stencilMask(0xff);
      gl.colorMask(false,false,false,false);
      gl.stencilFunc(gl.ALWAYS,1,0xff);
      gl.stencilOp(gl.KEEP,gl.KEEP,gl.REPLACE);
      gl.useProgram(pMask);
      gl.uniform2f(UM.half,W/2,H/2);
      gl.uniform1f(UM.k,k);
      gl.uniform2f(UM.pan,S.pan.x*DPR,S.pan.y*DPR);
      bindMask(bufMask,g.ms);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,6,g.mc);
      gl.colorMask(true,true,true,true);
      gl.stencilFunc(gl.NOTEQUAL,1,0xff);
      gl.stencilOp(gl.KEEP,gl.KEEP,gl.KEEP);
      useInk();
      bindSpan(bufHoled,g.s);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,6,g.c);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.SCISSOR_TEST);
    }
  }
  /* ---------- 活笔（书写中的那一笔） ----------
     与静态层【同一个 emitSpans】，所以"写的时候"和"抬笔之后"是同一份几何。 */
  function canLive(o){
    if(!o||o.type!=="stroke")return false;
    if(!o.points||o.points.length<2)return false;
    if(o.eraseMask&&o.eraseMask.length)return false;
    /* 荧光笔 / 特效笔：GL 用预乘 over，2D 用 multiply 与渐变 —— 颜色一定不同，
       接管了就是"写的时候一个色、抬笔后另一个色"。这两类一律让位。 */
    if(o.opacity!=null&&o.opacity<0.8)return false;
    if(o.effect)return false;
    return true;
  }
  let liveW=null;               /* 活笔几何的复用写入器（每帧都写，不重新分配） */
  function liveSet(o){
    liveOn=false;liveN=0;
    if(!gl||!o)return false;
    const t0=performance.now();
    const src=(o.pred&&o.pred.length)
      ?{points:o.points.concat(o.pred),color:o.color,width:o.width,opacity:o.opacity,
        pressureMode:o.pressureMode,moveX:o.moveX,moveY:o.moveY,
        inkPressure:o.inkPressure,inkTaper:o.inkTaper,taperOn:o.taperOn}
      :o;
    if(!liveW)liveW=mkW(1<<14);
    const w=liveW; w.n=0;
    const c=emitSpans(src,w);
    if(!c)return false;
    if(!bufLive)return false;
    gl.bindBuffer(gl.ARRAY_BUFFER,bufLive);
    if(c>liveCap){
      liveCap=Math.max(c,1024);
      gl.bufferData(gl.ARRAY_BUFFER,liveCap*SPAN_B,gl.DYNAMIC_DRAW);
    }
    gl.bufferSubData(gl.ARRAY_BUFFER,0,w.a.subarray(0,w.n));
    liveN=c;liveOn=true;
    st.liveMs=+(performance.now()-t0).toFixed(2);
    st.liveN=c;
    return true;
  }
  function liveClear(){
    if(!liveOn&&!liveN)return;
    liveOn=false;liveN=0;st.liveN=0;
  }
  /* ---------- 背景网格（1.4.97）----------
     只做一件事：把 `getGridPattern()` 的那张单元画布按 REPEAT 铺满全屏，
     相位公式与 `renderBg()` 逐字相同（`mod(pan,u)`）。稳态由 2D 出图时这段不跑。 */
  function drawGrid(){
    if(!pGrid)return;
    let gp=null;
    try{gp=(typeof window!=="undefined"&&typeof window.getGridPattern==="function")?window.getGridPattern():null;}catch(e){gp=null;}
    if(!gp||!gp.canvas||!(gp.u>0))return;          /* 「无网格」背景：只留底色 */
    const u=gp.u;
    if(gridSrc!==gp.canvas){
      if(!gridTex)gridTex=gl.createTexture();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D,gridTex);
      /* 红线 15：上传一律不翻 Y。周期图案翻 Y "看起来一样"，但单元里的线画在 0 边缘
         （见 getGridPattern 的 square 分支），翻过来会整整错开一格。 */
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,false);
      try{
        gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,gp.canvas);
      }catch(e){gridSrc=null;return;}
      /* 非 2 次幂 + REPEAT 在 WebGL2 合法；单元只有 2~140px，纹理常驻不回收 */
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
      gridSrc=gp.canvas;gridW=gp.canvas.width;gridH=gp.canvas.height;
    }else{
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D,gridTex);
    }
    /* CSS→设备像素比例。不能直接用 DPR：`__GLX_SCALE` 调试档会把 W 放大成
       几倍，那时 DPR 与真实比例不一致，网格会整体偏移且线宽发粗。 */
    const sc=W/Math.max(1,cv.width|0);
    const ox=((S.pan.x%u)+u)%u,oy=((S.pan.y%u)+u)%u;
    /* 上一帧墨迹留下的是 divisor=1 的实例化属性；留着参与 drawArrays 会越界读
       （ANGLE 下表现为随机内容/黑块）—— 与 drawImgs 开头同一条规矩。 */
    gl.disableVertexAttribArray(A.p);
    gl.disableVertexAttribArray(A.o);
    gl.disableVertexAttribArray(A.c);
    gl.useProgram(pGrid);
    gl.bindBuffer(gl.ARRAY_BUFFER,bufGrid);
    gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([
      0,0, W,0, 0,H,
      0,H, W,0, W,H
    ]),gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(UG.pos);
    gl.vertexAttribPointer(UG.pos,2,gl.FLOAT,false,8,0);
    gl.vertexAttribDivisor(UG.pos,0);
    gl.uniform2f(UG.half,W/2,H/2);
    gl.uniform2f(UG.off,ox*sc,oy*sc);
    gl.uniform2f(UG.u,u*sc,u*sc);
    gl.uniform1i(UG.tex,0);
    gl.drawArrays(gl.TRIANGLES,0,6);
    st.gridU=u;st.gridSc=+sc.toFixed(3);st.gridOff=+ox.toFixed(1)+","+oy.toFixed(1);
  }
  function drawLive(){
    if(!liveOn||!liveN)return;
    useInk();
    bindSpan(bufLive,0);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,6,liveN);
  }
  /* 图片四边形顶点缓冲：24 个 float（6 顶点 × pos2+uv2），模块级复用，避免每帧每图分配 */
  const _quadBuf=new Float32Array(24);
  function drawImgs(){
    if(!texList||!texList.length)return;
    /* 墨迹试的 slot 1/2/3 都是 divisor=1 的实例化属性；图片走 slot 0/1 的普通顶点
       数组，slot 2/3 必须显式关掉 —— 留着 divisor=1 的数组属性参与 drawArrays，
       ANGLE 下会读越界数据。 */
    gl.disableVertexAttribArray(A.o);
    gl.disableVertexAttribArray(A.c);
    gl.useProgram(pImg);
    const k=S.zoom*DPR;
    gl.uniform2f(U2.half,W/2,H/2);
    gl.uniform1f(U2.k,k);
    gl.uniform2f(U2.pan,S.pan.x*DPR,S.pan.y*DPR);
    gl.uniform1i(U2.tex,0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindBuffer(gl.ARRAY_BUFFER,bufImg);
    for(const im of texList){
      const o=im.o;
      if(!o||!o.img)continue;
      /* 位置 / 尺寸 / 透明度【每帧从对象实时读】（1.4.59）。
         旧实现在 build 时快照进 texList，而图片位置变化不会让 imgSig 变 →
         纹理不重传、快照不刷新 → 用户手动排好图片、一缩放（这层被唤起）图片就
         跳回拖动前的位置；主画布和 DOM 选中框都是对的，只有这层错。
         拖动预览的位移字段：image 用 o.mx/o.my（paint2D 统一施加），stroke 用 moveX。 */
      const ox=(o.mx||o.moveX||0),oy=(o.my||o.moveY||0);
      const x0=o.x+ox,y0=o.y+oy;
      /* 1.4.66：尺寸必须和白板那边 `imgBox()` 同源。GL 层自己写 `o.w||o.img.width`
         曾经和 `objBounds` 在"h 缺失"时取到不同的值 —— 蓝框按一套、这一层按另一套，
         偏差还会随 zoom 放大。统一取同一函数，取不到就按对象自身字段兜底。 */
      let iw=0,ih=0;
      try{
        const b=(typeof window!=="undefined"&&window.imgBox)?window.imgBox(o):null;
        if(b){iw=b.w;ih=b.h;}
      }catch(e){}
      if(!iw)iw=o.w||(o.img?o.img.width:0);
      if(!ih)ih=o.h||(o.img?o.img.height:0);
      const x1=x0+iw,y1=y0+ih;
      /* 顶点数组复用：每帧每张图 new Float32Array 是纯 GC 垃圾（图片多的板在过渡期持续抖动）。
         属性指针与 divisor 对所有图元完全相同，留在循环外设置一次即可。 */
      const v=_quadBuf;
      /* ===== 1.4.141：图片旋转必须在这里同样施加 =====
         用户报：「把图片导入画布，旋转 90°，再缩放画布，明明已经转好的角度又回到转前」。
         根因：2D 的旋转只有 `drawObj()` 一处（绕 objBounds 中心 `ctx.rotate`），而这一层
         过去只写【轴对齐】矩形 —— 缩放期间它盖在主画布上，于是图以 0° 的身份出现；
         缩放一结束这一层撤走，主画布又是对的，所以只在"缩放/过渡"这段时间看得到。
         修法：同一个中心（bbox 中心，与 drawObj 完全同源）、同一个角，把四个角点转过去。
         这一层的四边形本来就是任意四边形，shader 只做 pos→uv 线性映射，UV 不变即正确，
         也不需要新增 uniform/矩阵（旋转在 CPU 端 4 个角上做，代价可忽略）。
         ⚠ 不许把 rotation 塞进 `imgSig()`：那会让"转一下"重传全部纹理。
           几何每帧实时读本来就是这条链路的规矩（见上面 1.4.59 / 1.4.66 注释）。 */
      const rot=o.rotation||0;
      if(rot){
        const cx=(x0+x1)*0.5,cy=(y0+y1)*0.5,co=Math.cos(rot),si=Math.sin(rot);
        const ax=x0-cx,ay=y0-cy,bx=x1-cx,by=y1-cy;
        const p0x=cx+ax*co-ay*si,p0y=cy+ax*si+ay*co;
        const p1x=cx+bx*co-ay*si,p1y=cy+bx*si+ay*co;
        const p2x=cx+ax*co-by*si,p2y=cy+ax*si+by*co;
        const p3x=cx+bx*co-by*si,p3y=cy+bx*si+by*co;
        v[0]=p0x;v[1]=p0y;v[2]=0;v[3]=0;
        v[4]=p1x;v[5]=p1y;v[6]=1;v[7]=0;
        v[8]=p2x;v[9]=p2y;v[10]=0;v[11]=1;
        v[12]=p2x;v[13]=p2y;v[14]=0;v[15]=1;
        v[16]=p1x;v[17]=p1y;v[18]=1;v[19]=0;
        v[20]=p3x;v[21]=p3y;v[22]=1;v[23]=1;
      }else{
        v[0]=x0;v[1]=y0;v[2]=0;v[3]=0;
        v[4]=x1;v[5]=y0;v[6]=1;v[7]=0;
        v[8]=x0;v[9]=y1;v[10]=0;v[11]=1;
        v[12]=x0;v[13]=y1;v[14]=0;v[15]=1;
        v[16]=x1;v[17]=y0;v[18]=1;v[19]=0;
        v[20]=x1;v[21]=y1;v[22]=1;v[23]=1;
      }
      gl.bufferData(gl.ARRAY_BUFFER,v,gl.DYNAMIC_DRAW);
      /* 属性指针必须每次设回来：上面的墨迹绘制会改 ARRAY_BUFFER 绑定与指针 */
      gl.enableVertexAttribArray(A.pos);
      gl.vertexAttribPointer(A.pos,2,gl.FLOAT,false,16,0);
      gl.enableVertexAttribArray(A.uv);
      gl.vertexAttribPointer(A.uv,2,gl.FLOAT,false,16,8);
      gl.vertexAttribDivisor(A.pos,0);
      gl.vertexAttribDivisor(A.uv,0);
      gl.bindTexture(gl.TEXTURE_2D,im.tex);
      gl.uniform1f(U2.alpha,o.opacity==null?1:o.opacity);
      gl.drawArrays(gl.TRIANGLES,0,6);
    }
  }

  /* ---------- 对外：渲染一帧 ---------- */
  function render(){
    if(!st.init){if(!init())return false;}
    if(!canUse())return false;
    st.dbgW=cvs.width; st.dbgCvW=cv.width; st.dbgWv=W; st.dbgH=cvs.height; st.dbgCvH=cv.height;
    let _p0=performance.now();
    if(!ensureGeo())return false;
    /* 1.4.65：几何/纹理阶段发现有图没画进去（解码没完成、或 texImage2D 失败）
       → 这一帧绝不上屏。理由同 canUse 里的 lackCount：这层不透明、还藏了主画布，
       少一张图就是"那里什么都没有"。show() 拿到 false 会 hide() 回滚主画布可见性。
       ⚠ 必须用【当帧现算】的 lackCount()：st.lackImg 只在重建几何时才更新，
       几何被复用时会一直停在旧值上 —— 图片解码完成后就永远起不来了。 */
    if(lackCount()>0||texErr>0)return false;
    let _p1=performance.now();
    if(cvs.width!==cv.width||cvs.height!==cv.height||!W)resize();
    let _p2=performance.now();
    st.pGeo=+(_p1-_p0).toFixed(1);st.pRz=+(_p2-_p1).toFixed(1);
    const t0=performance.now();
    try{
      gl.bindFramebuffer(gl.FRAMEBUFFER,msOK?fbMS:null);
      gl.viewport(0,0,W,H);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.STENCIL_TEST);
      const bg=hex(S.bg||"#ffffff");
      gl.clearColor(bg[0],bg[1],bg[2],1);
      gl.clearStencil(0);
      gl.clear(gl.COLOR_BUFFER_BIT|gl.STENCIL_BUFFER_BIT);
      /* 1.4.99 回退：1.4.97 曾在这里铺网格（配合"稳态一律 2D"的口径）。用户对比后
         认为量化收益不如观感代价，整套缩放改动已撤回 1.4.95 —— 这一层回到 1.4.95 的
         行为（纯底色 + 几何 + 墨迹）。drawGrid()/pGrid/VS3/FS3 保留成死代码不删，
         重做实验时把这一行放回来即可。 */
      /* drawGrid(); */
      drawImgs();
      drawInk();
      /* 活笔永远在最上层（静态层里也不含它） */
      drawLive();
      if(msOK){
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER,fbMS);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,null);
        gl.blitFramebuffer(0,0,W,H,0,0,W,H,gl.COLOR_BUFFER_BIT,gl.NEAREST);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER,null);
      if(typeof window!=="undefined"&&window.__GLX_SYNC)gl.finish();
      /* 1.4.188：自检只在【这一帧之后】排一次空闲任务（见 scheduleInkCheck 注释）。
         ⚠ 绝不能在这里读：readPixels 是同步点，压在上屏那一帧上就是掉一帧。 */
      if(inkChk&&inkChk.length&&(idleNow||stillNow()))scheduleInkCheck();
    }catch(e){return failInit("render:"+String(e&&e.message||e).slice(0,50));}
    st.ms=+(performance.now()-t0).toFixed(2);
    st.viewZ=S.zoom;st.viewPan=S.pan.x+","+S.pan.y;
    st.frames++;
    return true;
  }

  /* ---------- 对外：显隐 ----------
     ===== 1.4.101：换层必须能"淡"过去 =====
     用户报「画布偶尔会整体闪一下」。实测（`_audit/_probe-flash.js`，400 笔 / 网格开）：
       同一视图下把这一层撤掉退回 2D，逐像素差 **1.999%**（max 224）——
       差异全部是每条笔迹边缘 1px 的灰阶（GL 面积积分 vs Skia 路径 AA，见 `diffBE-crop.png`）。
       也就是说：换层那一刻，【整块画面上所有线条】同时变一格深浅 —— 用户看到的就是"整体闪一下"。
       两个光栅化器永远不可能逐像素相同，能做的是【别让它是一瞬间的跳变】：
       手停住的时候（静止画面）用 ~90ms 交叉淡化换层，运动中的换层保持不变（本来就看不清）。
       · 淡入：先**不**藏主画布，让这一层从 opacity 0 淡到 1；淡完再藏主画布
         （藏掉的那一步在合成器里被不透明层完全盖住，看不见）。代价是 110ms 内两层同时合成。
       · 淡出：先把主画布恢复可见（底下是刚画好的精确画面），这一层再淡到 0。
       `soft=false` 时走原来的硬切（运动中 / 预热 / 渲染失败回滚都必须用硬切，
       否则会看到上一帧的残影被淡出来）。 */
  let fadeT=0;
  const FADE_MS=90;
  function fadeReset(){
    if(fadeT){clearTimeout(fadeT);fadeT=0;}
    try{cvs.style.transition="";cvs.style.opacity="";cvs.style.willChange="";}catch(e){}
  }
  function show(soft){
    if(!st.init){if(!init())return false;}
    if(!canUse())return false;
    /* ===== 1.4.147：几何落后且当前不是可重建的空闲时刻 → 直接让位 =====
       不能拖到下面 `render()` 才发现：那时 GL 画布已经 visibility:visible、
       主画布已经被藏掉，再 `hide()` 回滚等于【每帧切一次 visibility】，肉眼可见地闪。
       这里提前挡掉，画面就一直留在主画布上（完整、只是糊），直到 prewarm 把几何补齐。 */
    if(st.staleView&&!idleNow)return false;
    if(!shown){
      shown=true;
      fadeReset();
      let _t=performance.now();
      if(!window.__GLX_NODISP){try{cvs.style.visibility="visible";}catch(e){}
        try{if(cvs.style.display==="none")cvs.style.display="block";}catch(e){}}
      st.tDisp=+(performance.now()-_t).toFixed(1);
      /* 主画布在这一层底下，两个全屏层同时参与合成时 GL 每次重画都会触发一次
         全屏合成（实测 p50 16.7→50ms）。这一层完全不透明（背景 + 图片 + 墨迹），
         把下面那张藏掉不损失任何画面。 */
      _t=performance.now();
      if(!window.__GLX_NOVIS){
        if(soft){
          /* 淡入：主画布先留着，动画结束再藏（见函数头注释）。
             ⚠ 0 → 1 这一步必须落到【下一帧】：同一帧里写 "transition + opacity:0 + opacity:1"
             时 Chromium 会把两个声明合并成"没有变化"，实测过渡根本不跑
             （check-flash ⑦：18 次采样全是 1.00）。 */
          try{cvs.style.transition="none";cvs.style.opacity="0";}catch(e){}
          requestAnimationFrame(()=>{
            if(!shown)return;
            try{cvs.style.transition="opacity "+FADE_MS+"ms linear";cvs.style.opacity="1";}catch(e){}
          });
          fadeT=setTimeout(()=>{
            fadeT=0;
            if(!shown)return;
            try{cvs.style.transition="";cvs.style.opacity="";}catch(e){}
            try{if(cv)cv.style.visibility="hidden";}catch(e){}
          },FADE_MS+20);
        }else{
          try{if(cv)cv.style.visibility="hidden";}catch(e){}
        }
      }
      st.tVis=+(performance.now()-_t).toFixed(1);
    }
    /* ⚠ 渲染失败必须【回滚】：上面刚把主画布藏掉了，直接 return false 就是白屏。 */
    if(!render()){hide(false);return false;}
    /* 1.4.187：自检说这一层漏了笔（或段生成失败却 2D 画得出）→ 回滚到主画布。
       主画布这一刻是「上一次画完的完整画面」，少内容比 AA 差严重得多。
       1.4.188：像素读取已搬到 scheduleInkCheck() 的空闲任务里 —— 这里只挡「已知画不出」
       的 inkZero（几何阶段就能确定，不用等读数）；读数判定的漏画由那次任务负责 hide()。 */
    if(inkZero>0){inkMissAt=performance.now();hide(false);return false;}
    return true;
  }
  /* ⚠ 撤层只许改 visibility，不许改 display：display:none 会让浏览器丢掉这块
     画布的绘制缓冲，再显示时要重新分配（实测 ~400ms，正好把要消灭的停顿还回来）。 */
  function hide(soft){
    const wasShown=shown;
    shown=false;
    if(inkChkT){clearTimeout(inkChkT);inkChkT=0;}   /* 1.4.188：层撤了就别再读像素 */
    /* 主画布立刻恢复可见 —— 它底下必须是已经画好的精确画面（调用点都在 draw() 之后
       或让位期间，2D 缓存/主画布都是当前视图）。 */
    try{if(cv)cv.style.visibility="";}catch(e){}
    if(soft&&(wasShown||fadeT)){
      if(fadeT){clearTimeout(fadeT);fadeT=0;}
      try{cvs.style.transition="opacity "+FADE_MS+"ms linear";cvs.style.opacity="0";}catch(e){}
      fadeT=setTimeout(()=>{
        fadeT=0;
        try{cvs.style.visibility="hidden";}catch(e){}
        try{cvs.style.transition="";cvs.style.opacity="";}catch(e){}
      },FADE_MS+20);
      return;
    }
    /* 硬切必须能把正在跑的淡出【打断】：否则 90ms 内这一层的残影会盖在新画面上
       （运动开始/预热/失败回滚都走这里）。 */
    fadeReset();
    try{cvs.style.visibility="hidden";}catch(e){}
  }
  function invalidate(){geo=null;geoRev=-1;geoRefs=null;geoBuilt=null;}

  /* ---------- 尺寸对齐：只能挑"队列还空"的时刻做 ----------
     首次 show() 的那 ~400ms，99% 落在 resize() 里 `cvs.width=W` 这一句上。
     它不是"分配绘制缓冲贵"，而是【跨上下文同步点】—— 同一句代码，刚画完
     1200 笔后 200ms 执行是 285.2ms，等 2.5 秒只有 3.6ms（_dbg-glxwarm2.js）。
     所以要挂在主画布 resize() 之后（那一屏还没开始画，≈3.4ms）。 */
  function sizefit(){
    if(typeof S!=="object"||!S)return false;
    if(S.glx===false||S.glxOff)return false;
    if(!cv||!cv.width||!cv.height)return false;
    if(!st.init){if(!init())return true;}          /* 初始化失败：永久降级 */
    try{resize();}catch(e){return true;}
    return true;
  }

  function warm(){
    if(typeof S!=="object"||!S)return true;
    if(S.glx===false||S.glxOff)return true;
    if(!sizefit())return false;
    if(!cv||!cv.width||!cv.height)return false;
    if(cv.width<200||cv.height<120)return false;
    if(typeof cvW==="number"&&cvW>0){
      const dpr=window.devicePixelRatio||1;
      if(Math.abs(cv.width-Math.round(cvW*dpr))>1)return false;
    }
    if(!st.init)return true;
    /* 在 idle 里真的 show 一帧再 hide：第一次把这层显示出来还有一笔与首帧呈现
       相关的一次性开销（着色器首次编译等）。同一个任务里 show+hide，合成器看不到
       中间态（不会闪），但这笔钱就在用户滚轮之前付掉了。 */
    idleNow=true;
    try{if(canUse()){if(show(false))hide(false);}}catch(e){}finally{idleNow=false;}
    return true;
  }
  /* 预建几何：把 build() 挪到空闲时段（真实板实测约 60ms，落在"第一次缩放"那帧
     就是一个停顿）。场景每改一次就变，所以要允许反复预热；由产品侧在"手停了
     1.2 秒且不在过渡期"时才调。 */
  function prewarm(){
    if(!st.init)return false;
    if(!cv||!cv.width||!cv.height)return false;
    if(!canUse())return false;
    idleNow=true;
    try{return ensureGeo();}catch(e){return false;}finally{idleNow=false;}
  }

  return {
    get ok(){return st.ok;},
    get initOK(){return st.init;},
    diag(){return {ok:st.ok,init:st.init,why:st.why,ctxLost:ctxLost,segs:st.segs,plain:st.items,holed:st.holed,
                   drawcalls:st.items+st.holed*2,imgs:st.imgs,frames:st.frames,ms:st.ms,
                   lackImg:st.lackImg,shown:shown,msaa:!!msOK,builds:st.builds,appends:st.appends||0,appendMs:st.appendMs||0,buildMs:st.buildMs||0,tSpan:st.tSpan||0,tUp:st.tUp||0,tTotal:st.tTotal||0,texMs:st.texMs||0,pGeo:st.pGeo||0,pRz:st.pRz||0,dbgW:st.dbgW,dbgCvW:st.dbgCvW,dbgWv:st.dbgWv,dbgH:st.dbgH,dbgCvH:st.dbgCvH,rzMs:st.rzMs||0,rzA:st.rzA||0,rzB:st.rzB||0,tDisp:st.tDisp||0,tVis:st.tVis||0,
                   viewZ:st.viewZ,viewPan:st.viewPan,
                   /* 1.4.187/188：丢笔画自检 */
                   checks:inkChk?inkChk.length:0,miss:inkMiss,zero:inkZero,missMs:st.missMs||0,
                   runs:inkChkRuns,both:inkBoth,yield:performance.now()<inkYieldUntil,yieldN:inkYieldN,badHit:inkBadHit,
                   pt:(function(){try{
                     const d=DPR||1,k=(S.zoom||1)*d;
                     for(let i=0;i<(inkChk?inkChk.length:0);i++){
                       const q=inkChk[i];
                       const sx=(q.wx*k+S.pan.x*d)|0, sy=(q.wy*k+S.pan.y*d)|0;
                       /* 采样点存的是世界坐标，视图变了可能出屏（checkInk 会跳过）——
                          这里同样只报「当前屏幕上真的会被检查」的那个点 */
                       if(sx<1||sy<1||sx>=W-1||sy>=H-1)continue;
                       return [sx,sy];
                     }
                     return null;
                   }catch(e){return null;}})()};},
    canUse:canUse,show:show,hide:hide,render:render,invalidate:invalidate,warm:warm,prewarm:prewarm,sizefit:sizefit,
    /* 1.4.171：上下文丢失态的只读出口（探针要断言"丢了以后主画布可见、恢复后能再接管"） */
    ctxLost:function(){return ctxLost;},
    /* 1.4.51：几何是否"因为视图扩张而落后于视口"。
       过渡期（合成器预览/分带）不许重建（那是 84~208ms 的同步开销），
       只能先记一笔；手停下来之后由 `scheduleGlxPrewarm` 在 idle 里补。
       没有这个 getter，那个记号就是个黑洞 —— 缩小后边缘会一直少画一圈。 */
    viewStale(){return !!st.staleView;},
    /* ===== 1.4.53：几何的剔除框是否落后于当前视图 =====
       `viewStale()` 只有在 `ensureGeo()` 被调用过之后才有记号，而"这一层不显示"时
       根本不会走到那里（平移/橡皮会让位）——于是"落后"这个事实没人知道，
       下一次缩放就现付 88~208ms 的全量重建（实测 `pMax=113ms`，只在"开板后立刻缩放"出现）。
       这里主动比较一次：当前要画的框（`viewBox()`，含余量）是否还被建几何时的框包含。
       成本 = 一次 `viewBox()`，只在空闲预建的定时器里调用。 */
    geoBehind(){
      try{
        if(!geo||!geoBuilt)return true;
        /* ===== 1.4.53：判据必须是【视口】，不能是 viewBox() =====
           第一版这里直接拿 `viewBox()` 去比 `geoBuilt`，而 `viewBox()` 本身就是
           "视口 × 余量"——两个都按同一比例随倍率缩放，于是【只要一缩小就永远落后】，
           与余量大小无关（margin 从 1.8 加到 2.8 完全没用，实测 behind 依旧 8/8）。
           用户看得见的那条边缘竖条只取决于"视口本身有没有跑出建几何时的框"，
           因为 build 的剔除用的是带余量的框、且对象只要【相交】就收进来。
           所以这里换成不带余量的视口。 */
        const z=S.zoom||1;
        const x0=(-S.pan.x)/z,y0=(-S.pan.y)/z,x1=x0+cvW/z,y1=y0+cvH/z;
        return x0<geoBuilt.x0||y0<geoBuilt.y0||x1>geoBuilt.x1||y1>geoBuilt.y1;
      }catch(e){return false;}
    },
    /* 1.4.187：立刻跑一次丢笔自检（判据/取证用；必须在 render 之后同一任务里调）。 */
    /* 自检一次（判据专用；产品路径走 scheduleInkCheck 的 140ms 空闲任务）。 */
    recheck(){try{return inkSelfCheck();}catch(e){return -1;}},
    canLive:canLive,liveSet:liveSet,liveClear:liveClear,
    diagLive(){return {on:liveOn,n:liveN,ms:st.liveMs||0};},
    /* 取证入口（只在调试脚本里用）：stencil 能力 + 每条带洞笔迹的索引/包围盒。
       遮罩口径是"每条笔迹只挖自己的洞"，索引错一位就会挖到别人身上 —— 
       这类问题看数字比看截图快。 */
    dbgStencil(){
      if(!gl)return {no:true};
      return {bits:gl.getParameter(gl.STENCIL_BITS),
              attr:gl.getContextAttributes(),
              mask:gl.getParameter(gl.STENCIL_WRITEMASK)};
    },
    dbgItems(){return (geo&&geo.items)?geo.items.slice(0,80):[];},
    dbgMask(i){
      if(!geo||!geo.items||!geo.items[i]||!maskCache)return null;
      const g=geo.items[i];
      return Array.from(maskCache.slice(g.ms*MASK,(g.ms+g.mc)*MASK));
    },
    isShown(){return shown;}
    /* 1.4.101：淡出进行中（`shown` 已经是 false，但这块画布还挂在最上面淡出）。
       产品侧要靠它判断"这一层还在场上"—— 否则淡出期间再判 `isShown()` 为假，
       会漏掉该打断的硬切。 */
    ,isFading(){return !!fadeT;}
  };
})();
