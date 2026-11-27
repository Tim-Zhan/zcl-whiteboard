/* =============================================================================
   wbgl.js —— GPU 信息探针（1.4.41 起）
   -----------------------------------------------------------------------------
   这里曾经是自研的 WebGL2 绘制层（1263 行：图片实例化、墨迹条带、svgpath
   stencil 填充、MSAA 羽化、帧级批缓存）。

   它在 1.4.5 就已经退出绘制（S.renderMode 固定 canvas2d，init 不再被调用）：
     · 收益为 0 —— 一张扫描件的 drawImage 不足 1ms，本来就在 Skia 的 GPU 路径上；
     · 代价是"单层 GL 表达不了交错 z 序"带来的一串问题：图片被裁切、被白底遮挡、
       平移时两层亚像素不同步导致画面抽动；
     · 更要命的是墨迹只能走 Canvas2D（GL 三角形除了 MSAA 没有边缘处理，放大全是
       锯齿），于是系统里长期存在两条绘制路径 —— 每条都要单独验证一遍。
   1.4.41 把这条死管线整段删掉，只保留"读显卡型号"这一件仍然有用的事
   （设置页的渲染徽标、gpu.log 验收需要它）。

   为什么保留同名对象与同名方法：18 套回归脚本和历史诊断脚本还在引用
   `wbGL.init/_capable/queue/gl/...`。全部返回"不接管"，脚本不用改一行，
   而任何"GL 又偷偷接管了绘制"的回归都会立刻在 `active()`/`gl` 上露馅
   （check-nogl.js 守这个）。
   ============================================================================= */
const wbGL={
  /* ---- 状态：永远是"不接管" ---- */
  mode:"canvas2d",        /* 唯一合法值；置 webgl2 也不会真的建上下文 */
  cv:null, gl:null, ok:false,
  maxTex:4096,
  _imgOn:false, _bgOn:false,
  _probe:null,

  /* ---- GPU 型号探测（唯一保留的能力）----
     用一个 1×1 的一次性上下文读 RENDERER，读完立刻 loseContext 释放。
     必须显式释放：Chromium 默认只给 16 个 WebGL 上下文配额，泄漏会让
     反复冷启动 / 多次探测之后再也拿不到上下文。 */
  probe(){
    if(this._probe)return this._probe;
    const out={renderer:"",vendor:"",version:"",maxTex:0,software:false};
    this._probe=out;
    let gl=null;
    try{
      const c=document.createElement("canvas");
      c.width=1;c.height=1;
      gl=c.getContext("webgl2")||c.getContext("webgl");
      if(gl){
        out.version=String(gl.getParameter(gl.VERSION)||"");
        out.maxTex=gl.getParameter(gl.MAX_TEXTURE_SIZE)||0;
        const dbg=gl.getExtension("WEBGL_debug_renderer_info");
        out.renderer=dbg?String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)||""):String(gl.getParameter(gl.RENDERER)||"");
        out.vendor=dbg?String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL)||""):"";
      }
    }catch(e){}
    finally{
      try{const ex=gl&&gl.getExtension("WEBGL_lose_context");if(ex)ex.loseContext();}catch(e){}
    }
    out.software=/swiftshader|softwarerasterizer|basic render|llvmpipe/i.test(out.renderer);
    return out;
  },
  /* 绘图用的上下文永远不存在 → 名字一律走 probe()（见 updateRenderBadge） */
  rendererName(){return this.gl?String(this.probe().renderer||""):"";},
  diag(){return "no-gl";},

  /* ---- 兼容面：全部"不接管" ---- */
  init(){return false;},
  active(){return false;},
  resize(){},
  invalidate(){},
  beginFrame(){},
  flush(){},
  queue(){return false;},
  _capable(){return false;},
  _eligible(){return false;},
  _pickImgTex(){return null;},

  /* ---- 历史诊断脚本会读的计数器：保留字段，恒为 0 ---- */
  _frameHash:0, _frameVerts:0, _lastSegs:0, _defer:false, _buildBudget:0, _meshGen:0,
  /* 几何构建器：老脚本会读 `.v.length` / `.subp[0].pts.length`，
     给空结构比抛错好（1.4.41 起绘制不经过它们）。 */
  _buildInk(){return {v:[],subp:[]};},
  _buildPath(){return {subp:[]};}
};
