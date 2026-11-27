/* wbsvg.js —— SVG 导入/渲染核心（2026-11-01 重写，版本 2）
   ============================================================================
   设计目标（用户红线）：
     1. 显示必须与 Edge / Chromium 原生渲染一致 —— 样式一律取浏览器计算值
        （getComputedStyle），不再自己猜 fill/stroke/继承/CSS 类；
     2. 颜色不得统一变黑 —— 计算值里 CSS 类、继承、currentColor 都已被浏览器解析；
     3. 每个图形必须是可独立命中的对象（套索能单独框选子元素）；
     4. 无法用「一条 path + 样式」忠实还原的东西（text / image / mask / clip-path /
        filter / pattern / use）交给浏览器自己栅格化——同一套光栅器，天然一致；
     5. 几何唯一权威 = 对象矩阵 m（元素局部 → SVG 用户坐标）+ 本地包围盒 gb，
        世界包围盒 x/y/w/h 恒由二者推导 —— 移动/缩放不再出现"框和图形错位"。

   坐标契约：本模块输出的一切坐标都在【SVG 用户坐标】（viewBox 坐标系），
   不含 viewBox 平移、不含导入缩放。放在画布哪、放多大由调用方决定。
   ========================================================================== */
const wbSvg=(function(){
  const XLINK="http://www.w3.org/1999/xlink";
  const VEC_TAGS={path:1,rect:1,circle:1,ellipse:1,line:1,polyline:1,polygon:1};
  /* 可单独还原为对象的叶子元素（其余标签只作为受限容器的内部内容出现） */
  const LEAF_TAGS={path:1,rect:1,circle:1,ellipse:1,line:1,polyline:1,polygon:1,text:1,image:1,use:1};
  /* 这些属性出现在【自身或祖先】上时，矢量还原不可靠 → 走整元素栅格化 */
  const RASTER_ATTRS=["mask","clip-path","filter","marker-start","marker-mid","marker-end"];
  /* 本软件导出 SVG 时写在笔画 <polyline> 上的私有载荷（墨迹可编辑回环用） */
  const INK_ATTR="data-wb-ink";

  /* ---------- 墨迹载荷（导出→导入回环） ----------
     载荷格式：v1|w=..|pm=..|pp=..|tp=..|op=..|c=..|fx=..|ar=..|ox=..|oy=..|pts=dx,dy,p;...
       w  = 基础笔宽（未乘高亮倍数，倍数由 opacity 推导）
       pm = 对象级 pressureMode（原始语义）
       pp = 导出当时【实际生效】的压力开关（压感是否参与宽度）
       tp = 导出当时【实际生效】的锥化开关
       op = 不透明度（<0.8 即高亮笔）
       c  = 颜色   fx = 特效(rainbow/galaxy)   ar = 墨迹箭头(single/double)
       ox/oy = 首点坐标；pts 里存的是相对首点的千分之一像素整数 + 压力千分比
     坐标存【元素局部坐标】（与 polyline 的 points 同一坐标系），
     导入时按 cumMatrix 变换即可与 polyline 完全一致。 */
  function parseInkPayload(raw){
    if(!raw)return null;
    try{
      const seg=String(raw).split("|");
      if(seg.shift()!=="v1")return null;
      const kv={};
      for(let i=0;i<seg.length;i++){
        const j=seg[i].indexOf("=");
        if(j>0)kv[seg[i].slice(0,j)]=seg[i].slice(j+1);
      }
      const ox=parseFloat(kv.ox),oy=parseFloat(kv.oy);
      if(!isFinite(ox)||!isFinite(oy))return null;
      const pts=[];
      const rawPts=kv.pts||"";
      if(rawPts){
        const items=rawPts.split(";");
        for(let i=0;i<items.length;i++){
          if(!items[i])continue;
          const a=items[i].split(",");
          if(a.length<3)continue;
          const dx=parseFloat(a[0]),dy=parseFloat(a[1]),dp=parseFloat(a[2]);
          if(!isFinite(dx)||!isFinite(dy))continue;
          pts.push({x:ox+dx/1000,y:oy+dy/1000,p:(isFinite(dp)?dp:500)/1000});
        }
      }
      if(pts.length<2)return null;
      const nv=(k,d)=>{const v=parseFloat(kv[k]);return isFinite(v)?v:d;};
      /* 半深擦除遮罩（绝对千分比坐标） */
      let eraseMask=null;
      if(kv.em){
        const list=[];
        const items=String(kv.em).split(";");
        for(let i=0;i<items.length;i++){
          if(!items[i])continue;
          const a=items[i].split(",");
          if(a.length<3)continue;
          const x=parseFloat(a[0])/1000,y=parseFloat(a[1])/1000,r=parseFloat(a[2])/1000;
          if(!isFinite(x)||!isFinite(y)||!(r>0))continue;
          list.push({x,y,r});
        }
        if(list.length)eraseMask=list;
      }
      return{
        width:Math.max(0.2,nv("w",3)),
        opacity:kv.op!=null?nv("op",1):1,
        color:kv.c||"#1f1f1f",
        pressureMode:kv.pm==="1",
        inkPressure:kv.pp==="1",
        inkTaper:kv.tp==="1",
        effect:kv.fx||null,
        arrow:kv.ar||null,
        eraseMask:eraseMask,
        points:pts
      };
    }catch(e){return null;}
  }

  /* ---------- 矩阵 ---------- */
  function mul(a,b){
    return[
      a[0]*b[0]+a[2]*b[1],      a[1]*b[0]+a[3]*b[1],
      a[0]*b[2]+a[2]*b[3],      a[1]*b[2]+a[3]*b[3],
      a[0]*b[4]+a[2]*b[5]+a[4], a[1]*b[4]+a[3]*b[5]+a[5]
    ];
  }
  const I=()=>[1,0,0,1,0,0];
  function pt(m,x,y){return{x:m[0]*x+m[2]*y+m[4],y:m[1]*x+m[3]*y+m[5]};}
  function box(m,b){
    const p1=pt(m,b.x,b.y),p2=pt(m,b.x+b.w,b.y),p3=pt(m,b.x,b.y+b.h),p4=pt(m,b.x+b.w,b.y+b.h);
    const x=Math.min(p1.x,p2.x,p3.x,p4.x),y=Math.min(p1.y,p2.y,p3.y,p4.y);
    return{x,y,w:Math.max(p1.x,p2.x,p3.x,p4.x)-x,h:Math.max(p1.y,p2.y,p3.y,p4.y)-y};
  }
  function scaleOf(m){return Math.sqrt(Math.max(1e-9,Math.abs(m[0]*m[3]-m[1]*m[2])));}

  function parseTransform(t){
    let m=I();
    if(!t)return m;
    const re=/([a-zA-Z]+)\s*\(([^)]*)\)/g;let mt;
    while((mt=re.exec(t))){
      const name=mt[1];
      const a=mt[2].trim().split(/[\s,]+/).map(parseFloat).filter(v=>!isNaN(v));
      if(name==="translate")m=mul(m,[1,0,0,1,a[0]||0,a.length>1?a[1]:0]);
      else if(name==="scale")m=mul(m,[a[0]||1,0,0,a.length>1?(a[1]===0?0:a[1]||a[0]):(a[0]||1),0,0]);
      else if(name==="rotate"){
        const r=(a[0]||0)*Math.PI/180,c=Math.cos(r),s=Math.sin(r);
        if(a.length>=3)m=mul(m,mul(mul([1,0,0,1,a[1],a[2]],[c,s,-s,c,0,0]),[1,0,0,1,-a[1],-a[2]]));
        else m=mul(m,[c,s,-s,c,0,0]);
      }
      else if(name==="matrix"&&a.length>=6)m=mul(m,a.slice(0,6));
      else if(name==="skewX")m=mul(m,[1,0,Math.tan((a[0]||0)*Math.PI/180),1,0,0]);
      else if(name==="skewY")m=mul(m,[1,Math.tan((a[0]||0)*Math.PI/180),0,1,0,0]);
    }
    return m;
  }
  function ownTransform(el){
    const t=el.getAttribute&&el.getAttribute("transform");
    return parseTransform(t);
  }
  /* 元素局部坐标 → SVG 用户坐标（含自身 transform） */
  function cumMatrix(el,root){
    const chain=[];let cur=el;
    while(cur&&cur!==root&&cur.nodeType===1){chain.unshift(cur);cur=cur.parentNode;}
    let m=I();
    for(const e of chain)m=mul(m,ownTransform(e));
    return m;
  }

  /* ---------- 样式 ---------- */
  function cs(el,prop){
    try{return getComputedStyle(el).getPropertyValue(prop)||"";}catch(e){return "";}
  }
  const isNone=v=>!v||v==="none"||v==="transparent";
  function num(v,d){const n=parseFloat(v);return isNaN(n)?d:n;}
  function paintOf(v,el){
    /* 返回 {color} 或 {url:id}；浏览器计算值已把 currentColor/继承/类解析完 */
    if(isNone(v))return null;
    const m=/^url\(\s*["']?#([^"')]+)["']?\s*\)/.exec(v);
    if(m)return{url:m[1]};
    return{color:v};
  }

  /* ---------- 元素 → path d ---------- */
  function len(el,prop){
    const o=el[prop];
    if(o&&o.baseVal!==undefined){
      if(typeof o.baseVal.value==="number")return o.baseVal.value;
    }
    return num(el.getAttribute(prop),0);
  }
  const f2=v=>Math.round(v*1000)/1000;
  function elToD(el){
    const tag=el.tagName.toLowerCase();
    if(tag==="path")return el.getAttribute("d")||null;
    if(tag==="rect"){
      const x=len(el,"x"),y=len(el,"y"),w=len(el,"width"),h=len(el,"height");
      if(!w||!h)return null;
      let rx=el.rx?len(el,"rx"):0,ry=el.ry?len(el,"ry"):0;
      if(!rx&&ry)rx=ry; if(!ry&&rx)ry=rx;
      rx=Math.min(rx,w/2);ry=Math.min(ry,h/2);
      if(rx>0&&ry>0){
        return `M${f2(x+rx)} ${f2(y)}H${f2(x+w-rx)}A${f2(rx)} ${f2(ry)} 0 0 1 ${f2(x+w)} ${f2(y+ry)}`+
               `V${f2(y+h-ry)}A${f2(rx)} ${f2(ry)} 0 0 1 ${f2(x+w-rx)} ${f2(y+h)}`+
               `H${f2(x+rx)}A${f2(rx)} ${f2(ry)} 0 0 1 ${f2(x)} ${f2(y+h-ry)}`+
               `V${f2(y+ry)}A${f2(rx)} ${f2(ry)} 0 0 1 ${f2(x+rx)} ${f2(y)}Z`;
      }
      return `M${f2(x)} ${f2(y)}H${f2(x+w)}V${f2(y+h)}H${f2(x)}Z`;
    }
    if(tag==="circle"){
      const cx=len(el,"cx"),cy=len(el,"cy"),r=len(el,"r");
      if(!r)return null;
      return `M${f2(cx-r)} ${f2(cy)}A${f2(r)} ${f2(r)} 0 1 0 ${f2(cx+r)} ${f2(cy)}A${f2(r)} ${f2(r)} 0 1 0 ${f2(cx-r)} ${f2(cy)}Z`;
    }
    if(tag==="ellipse"){
      const cx=len(el,"cx"),cy=len(el,"cy"),rx=len(el,"rx"),ry=len(el,"ry");
      if(!rx||!ry)return null;
      return `M${f2(cx-rx)} ${f2(cy)}A${f2(rx)} ${f2(ry)} 0 1 0 ${f2(cx+rx)} ${f2(cy)}A${f2(rx)} ${f2(ry)} 0 1 0 ${f2(cx-rx)} ${f2(cy)}Z`;
    }
    if(tag==="line"){
      return `M${f2(len(el,"x1"))} ${f2(len(el,"y1"))}L${f2(len(el,"x2"))} ${f2(len(el,"y2"))}`;
    }
    if(tag==="polyline"||tag==="polygon"){
      const pts=el.points;if(!pts||!pts.numberOfItems)return null;
      let d="";
      for(let i=0;i<pts.numberOfItems;i++){
        const p=pts.getItem(i);
        d+=(i?"L":"M")+f2(p.x)+" "+f2(p.y);
      }
      return tag==="polygon"?d+"Z":d;
    }
    return null;
  }

  /* ---------- 渐变 ---------- */
  function gradientOf(root,fillValue,el){
    const p=paintOf(fillValue,el);
    if(!p||!p.url)return null;
    let g=root.getElementById(p.url);
    if(!g)return null;
    const seen=new Set();
    while(g&&!/gradient$/i.test(g.tagName)&&!seen.has(g)&&seen.size<8){
      seen.add(g);
      const href=(g.getAttribute("href")||g.getAttributeNS(XLINK,"href")||"").replace(/^#/,"");
      if(!href)return null;
      g=root.getElementById(href);
    }
    if(!g||!/gradient$/i.test(g.tagName||""))return null;
    const stops=[];
    g.querySelectorAll("stop").forEach(st=>{
      const offRaw=st.getAttribute("offset")||"0";
      let off=num(offRaw,0);
      if(/%$/.test(offRaw))off/=100;
      const c=cs(st,"stop-color")||st.getAttribute("stop-color")||"#000000";
      const op=num(cs(st,"stop-opacity"),num(st.getAttribute("stop-opacity"),1));
      stops.push([Math.max(0,Math.min(1,off)),c,op]);
    });
    if(!stops.length)return null;
    stops.sort((a,b)=>a[0]-b[0]);
    const isRad=/radialgradient/i.test(g.tagName);
    const userSpace=(g.getAttribute("gradientUnits")||"objectBoundingBox")==="userSpaceOnUse";
    const gn=(n,d)=>{
      const v=g.getAttribute(n);
      if(v==null||v==="")return d;
      const t=parseFloat(v);
      if(isNaN(t))return d;
      /* 2026-11-01 修：objectBoundingBox（默认）下 "50%" 表示 0.5（相对包围盒），
         旧实现把 parseFloat 的 50 原样返回 → 渐变端点落到包围盒外 50 倍处，
         整个渐变退化成第一个色标的纯色（图标颜色"变单色"的元凶之一）。
         userSpaceOnUse 的百分比是相对 viewport 的，这里拿不到可靠基准，仍退回默认值。 */
      if(/%$/.test(v))return userSpace?d:t/100;
      return t;
    };
    const gt=g.getAttribute("gradientTransform");
    return{
      kind:isRad?"r":"l",userSpace,gm:gt?parseTransform(gt):null,stops,
      x1:gn("x1",0),y1:gn("y1",0),x2:gn("x2",1),y2:gn("y2",0),
      cx:gn("cx",0.5),cy:gn("cy",0.5),r:gn("r",0.5),fx:gn("fx",NaN),fy:gn("fy",NaN)
    };
  }

  /* SVG 内嵌图片解码缓存（href → HTMLImageElement） */
  const _imgCache=new Map();

  /* ---------- 栅格化（交给浏览器自己画） ---------- */
  function childIndexPath(el,root){
    const path=[];
    let cur=el;
    while(cur&&cur!==root){
      const p=cur.parentNode;
      if(!p)return null;
      path.unshift(Array.prototype.indexOf.call(p.children,cur));
      cur=p;
    }
    return cur===root?path:null;
  }
  function nodeAt(root,path){
    let cur=root;
    for(const i of path){
      if(!cur||!cur.children[i])return null;
      cur=cur.children[i];
    }
    return cur;
  }
  /* 把 el 连同"祖先链 + defs"克隆成独立 SVG，指定 viewBox → 交给 <img> 栅格化 */
  async function rasterize(el,root,box_,pxPerUnit,maxSide){
    const path=childIndexPath(el,root);
    if(!path)return null;
    const clone=root.cloneNode(true);
    const target=nodeAt(clone,path);
    if(!target)return null;
    /* 只保留：祖先链 + 目标 + defs/资源 */
    const keep=new Set();
    let cur=target;
    while(cur&&cur!==clone){keep.add(cur);cur=cur.parentNode;}
    const prune=(n)=>{
      const kids=[...n.children];
      for(const c of kids){
        /* 目标元素的【整个子树】必须保留：目标是 <g mask=...> 时，
           里面的内容才是真正要栅格化的画面（只留祖先链会把它剪成空组 → 整块变白）。
           旧实现只保留祖先链 + 目标本身 → 带 mask 的组一律栅格化成空白。 */
        if(c===target)continue;
        if(keep.has(c)){prune(c);continue;}
        const tag=(c.tagName||"").toLowerCase();
        if(tag==="defs"||tag==="mask"||tag==="clippath"||tag==="lineargradient"||tag==="radialgradient"||tag==="pattern"||tag==="filter"||tag==="symbol"||tag==="style"){continue;}
        n.removeChild(c);
      }
    };
    prune(clone);
    const pad=Math.max(0.5,Math.max(box_.w,box_.h)*0.002);
    const vb={x:box_.x-pad,y:box_.y-pad,w:Math.max(1e-3,box_.w+pad*2),h:Math.max(1e-3,box_.h+pad*2)};
    let k=pxPerUnit;
    if(maxSide){k=Math.min(k,maxSide/Math.max(vb.w,vb.h));}
    k=Math.max(0.05,k);
    const W0=Math.max(1,Math.round(vb.w*k)),H0=Math.max(1,Math.round(vb.h*k));
    /* 1.4.78：栅格画布必须有上限。Chrome 对 canvas 的限制是「单边 ≤65535 且总面积 ≤2^28」，
       超出时 canvas 会静默变成 0×0（或 toDataURL 返回 "data:,"）——不抛错、不报警，
       结果是那个图元整块变空白，用户只看到"导入的 SVG 少了一块"。
       一张 5 万单位的背景矩形按原生分辨率栅格化就是 5万×4万 = 20 亿像素，必然命中。
       这里按 8192 边长 + 32M 像素双向夹逼，等比缩小（视觉上只是这一块分辨率低一点）。 */
    const _MAXS=8192,_MAXA=33554432;
    let _f=1;
    if(W0>_MAXS||H0>_MAXS)_f=Math.min(_f,_MAXS/Math.max(W0,H0));
    if(W0*H0>_MAXA)_f=Math.min(_f,Math.sqrt(_MAXA/(W0*H0)));
    const W=_f<1?Math.max(1,Math.floor(W0*_f)):W0,H=_f<1?Math.max(1,Math.floor(H0*_f)):H0;
    clone.setAttribute("viewBox",`${vb.x} ${vb.y} ${vb.w} ${vb.h}`);
    clone.setAttribute("width",W);clone.setAttribute("height",H);
    clone.removeAttribute("style");
    const str=new XMLSerializer().serializeToString(clone);
    const url="data:image/svg+xml;charset=utf-8,"+encodeURIComponent(str);
    const img=new Image();
    await new Promise((res,rej)=>{img.onload=()=>res();img.onerror=()=>rej(new Error("raster fail"));img.src=url;});
    const cv=document.createElement("canvas");cv.width=W;cv.height=H;
    const cx=cv.getContext("2d");
    cx.drawImage(img,0,0,W,H);
    return{dataUrl:cv.toDataURL("image/png"),img:cv,box:vb};
  }

  /* ---------- 笔画包围盒 ----------
     与 Whiteboard.html 的 computeStrokeBounds 同一约定：边距取基础笔宽。
     笔画在本应用里没有 x/y/w/h（权威是 bx/by/bw/bh），但本模块的整体包围盒
     统计依赖 x/y/w/h，所以两套都写。 */
  function strokeBounds(o){
    const pts=o.points||[];
    if(!pts.length)return{x:0,y:0,w:2,h:2};
    let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
    for(let i=0;i<pts.length;i++){
      const q=pts[i];
      if(!q)continue;
      if(q.x<minX)minX=q.x;if(q.y<minY)minY=q.y;
      if(q.x>maxX)maxX=q.x;if(q.y>maxY)maxY=q.y;
    }
    if(!isFinite(minX))return{x:0,y:0,w:2,h:2};
    const m=Math.max(2,o.width||3);
    const bx=minX-m,by=minY-m,bw=(maxX-minX)+2*m,bh=(maxY-minY)+2*m;
    o.bx=bx;o.by=by;o.bw=bw;o.bh=bh;
    return{x:bx,y:by,w:bw,h:bh};
  }

  /* ---------- 主入口 ---------- */
  /* 返回 {objs, box}：objs 均在 SVG 用户坐标；box 为整体包围盒 */
  async function toObjects(text,opt){
    opt=opt||{};
    const out=[];
    const doc=new DOMParser().parseFromString(text,"image/svg+xml");
    if(doc.querySelector("parsererror"))throw new Error("SVG 解析失败");
    const root=doc.documentElement;
    if(!/^svg$/i.test(root.tagName||""))throw new Error("不是 SVG 文档");

    /* 挂到真实 DOM：getComputedStyle / getBBox 都需要布局上下文 */
    const host=document.createElement("div");
    host.style.cssText="position:absolute;left:-200000px;top:0;width:2000px;height:2000px;overflow:hidden;pointer-events:none;opacity:0;";
    document.body.appendChild(host);
    try{
      host.appendChild(document.adoptNode(root));
      const vb=root.viewBox&&root.viewBox.baseVal;
      const vbx=vb&&vb.width?{x:vb.x,y:vb.y,w:vb.width,h:vb.height}:{
        x:0,y:0,
        w:parseFloat(root.getAttribute("width"))||1000,
        h:parseFloat(root.getAttribute("height"))||1000
      };

      const hidden=(el)=>{
        let cur=el;
        while(cur&&cur.nodeType===1){
          const tag=(cur.tagName||"").toLowerCase();
          if(tag==="defs"||tag==="mask"||tag==="clippath"||tag==="pattern"||tag==="symbol"||tag==="marker"||tag==="filter")return true;
          if(cur.getAttribute&&(cur.getAttribute("display")==="none"||cur.getAttribute("visibility")==="hidden"))return true;
          cur=cur.parentNode;
        }
        return false;
      };
      const underStyle=el=>!!(el.closest&&el.closest("defs, mask, clipPath, pattern, symbol, marker, filter"));

      /* ---------- 受限容器（mask / clip-path / filter / marker） ----------
         2026-11-01 修复（用户反馈"svg 内部图片渲染有问题"）：
         旧实现只遍历叶子元素（path/rect/image/text…），于是
           <g mask="url(#0)"><image …/></g>
         里的 <image> 被【单独】栅格化 —— 遮罩根本没被应用，图片变成一整块硬边矩形，
         与浏览器原生渲染完全不同。
         正确做法：把"最外层的受限容器"当成一个整体单元交给浏览器栅格化，
         它内部的叶子元素【不再单独处理】（否则会重复且丢掉遮罩）。 */
      const allEls=[...root.querySelectorAll("*")];
      const restrictedSet=new Set();
      for(const e of allEls){
        if(underStyle(e)||hidden(e))continue;
        for(const a of RASTER_ATTRS){
          if(e.getAttribute&&e.getAttribute(a)){restrictedSet.add(e);break;}
        }
      }
      /* 最近的受限祖先（自己不算）：有则说明该元素会被祖先整体栅格化覆盖 */
      const restrictedAncestor=(e)=>{
        let cur=e.parentNode;
        while(cur&&cur!==root&&cur.nodeType===1){
          if(restrictedSet.has(cur))return cur;
          cur=cur.parentNode;
        }
        return null;
      };
      /* 处理单元（文档顺序）：kind="raster" = 整体交给浏览器栅格化；kind="leaf" = 矢量/图片等 */
      const units=[];
      for(const e of allEls){
        if(underStyle(e)||hidden(e))continue;
        const tag=(e.tagName||"").toLowerCase();
        if(restrictedSet.has(e)){
          /* 只有【最外层】受限容器才单独栅格化；被别的受限容器包住的由外层负责 */
          if(!restrictedAncestor(e))units.push({el:e,kind:"raster"});
          continue;
        }
        if(!LEAF_TAGS[tag])continue;
        if(restrictedAncestor(e))continue;   /* 已被受限祖先整体覆盖 */
        units.push({el:e,kind:"leaf"});
      }

      /* ---------- 栅格化分辨率基准 ----------
         pxPerUnit 的含义 = 【每个世界单位对应多少像素】。
         旧实现误用了"元素自身矩阵的缩放"（scaleOf(m)）——那是 SVG 内部把内容缩小多少倍，
         与"世界单位 → 屏幕像素"毫无关系。真实基准是画布缩放 × 设备像素比。
         后果：内部被缩到 0.34 的 SVG，图片只栅格化成 116×164 却要拉伸到 331×467 → 严重模糊。 */
      const pxPerUnit=(()=>{
        const p=Number(opt.pxPerUnit)>0?Number(opt.pxPerUnit):1;
        return Math.max(0.25,Math.min(4,p));
      })();

      /* ---------- 图片"零重采样"直用 ----------
         用户 2026-11-01 明确要求："原生多少就渲染多少"。
         旧实现无论原图多大，都按【世界尺寸 × 画布缩放】栅格化 ——
         本例图片世界尺寸 331×467，k≈1.1 → 只生成 364×514 像素，
         而内嵌 PNG 本身有几千像素宽，细节在导入那一刻就被丢掉了，放大必然糊。
         优化：<image> 若不带 mask/clip/filter（带的话已被 restrictedSet 收进 raster 单元，
         根本不会走到这里），且变换轴对齐、不透明、宽高比与目标矩形一致，
         就直接把原始 href 当对象用 —— 一次重采样都不做，画质 = 原图。
         其余情况（旋转/斜切/半透明/比例不符/超大图）才退回栅格化。 */
      const DIRECT_MAX=16384;   /* 单边上限：再大就降采样，避免一张图吃掉几百 MB 显存 */
      /* 同一个 href 会被 tryDirectImage / imageNativeScale / unitNativeScale 反复问 2~3 次；
         每次都 new Image 解码一张几 MB 的 base64 会让导入期内存峰值翻倍（实测大图很痛）。
         这里按 href 缓存解码结果（上限 24 张，LRU 淘汰，失败不缓存）。 */
      const loadImg=(src)=>{
        if(_imgCache.has(src)){
          const im=_imgCache.get(src);
          _imgCache.delete(src);_imgCache.set(src,im);   /* touch → 最近使用排到最后 */
          return Promise.resolve(im);
        }
        return new Promise(res=>{
          try{
            const im=new Image();
            im.onload=()=>{
              _imgCache.set(src,im);
              while(_imgCache.size>24)_imgCache.delete(_imgCache.keys().next().value);
              res(im);
            };
            im.onerror=()=>res(null);
            im.src=src;
          }catch(e){res(null);}
        });
      };
      const tryDirectImage=async(el,wb,m)=>{
        try{
          const href=el.getAttribute&&(el.getAttribute("href")||
            el.getAttributeNS("http://www.w3.org/1999/xlink","href"));
          if(!href||!/^data:image\//i.test(href))return null;      /* 外链/相对路径不可靠，交给栅格化 */
          if(Math.abs(m[1])>1e-6||Math.abs(m[2])>1e-6)return null; /* 有旋转/斜切 */
          if(!(m[0]>0)||!(m[3]>0))return null;                     /* 翻转：留给栅格化 */
          if(num(cs(el,"opacity"),1)<0.999)return null;            /* 半透明要烘焙进去 */
          const im=await loadImg(href);
          if(!im||!im.naturalWidth||!im.naturalHeight)return null;
          if(im.naturalWidth>DIRECT_MAX||im.naturalHeight>DIRECT_MAX)return null;
          /* preserveAspectRatio 不是 none 时，原生会等比居中；比例不符直接放会变形 */
          const par=String((el.getAttribute&&el.getAttribute("preserveAspectRatio"))||"").trim();
          if(par!=="none"){
            const a1=im.naturalWidth/im.naturalHeight,a2=wb.w/wb.h;
            if(!(a2>0)||Math.abs(a1/a2-1)>0.01)return null;
          }
          return {x:wb.x,y:wb.y,w:wb.w,h:wb.h,dataUrl:href,nw:im.naturalWidth,nh:im.naturalHeight};
        }catch(e){return null;}
      };
      /* 达到"原图原生分辨率"所需的 pxPerUnit = 原图像素 / 世界尺寸。
         栅格化退化路径用它兜底，保证不会比原图更模糊。上限 16 倍防止异常 SVG 撑爆画布。 */
      const imageNativeScale=async(el,wb)=>{
        try{
          if(!wb.w||!wb.h)return 1;
          const href=el.getAttribute&&(el.getAttribute("href")||
            el.getAttributeNS("http://www.w3.org/1999/xlink","href"));
          if(!href)return 1;
          const im=await loadImg(href);
          if(!im||!im.naturalWidth||!im.naturalHeight)return 1;
          const k=Math.max(im.naturalWidth/wb.w,im.naturalHeight/wb.h);
          return Number.isFinite(k)&&k>0?Math.min(k,16):1;
        }catch(e){return 1;}
      };
      /* 受限容器（<g mask>/clip-path/filter）里若嵌了位图，整体栅格化时必须按
         "容器内最大那张位图的原生像素 / 它自己的世界尺寸" 兜底 ——
         否则遮罩确实烘焙对了，但分辨率还是按世界尺寸给，图照样是糊的。
         本例 mask-image.svg：原图 1280×1810，容器世界尺寸 331×467，
         旧实现只栅格化成 364×514（28%），放大 4× 梯度能量只剩 15%。 */
      const unitNativeScale=async(el,wb)=>{
        try{
          if(!wb.w||!wb.h)return 1;
          const list=[...el.querySelectorAll("image")];
          if(!list.length)return 1;
          let k=1;
          for(const im of list){
            const href=im.getAttribute&&(im.getAttribute("href")||
              im.getAttributeNS("http://www.w3.org/1999/xlink","href"));
            if(!href)continue;
            const img=await loadImg(href);
            if(!img||!img.naturalWidth||!img.naturalHeight)continue;
            const b=im.getBBox?im.getBBox():null;
            if(!b||!b.width||!b.height)continue;
            const m=cumMatrix(im,root);
            const wbx=box(m,{x:b.x,y:b.y,w:b.width,h:b.height});
            if(!(wbx.w>0)||!(wbx.h>0))continue;
            k=Math.max(k,img.naturalWidth/wbx.w,img.naturalHeight/wbx.h);
          }
          return Number.isFinite(k)&&k>0?Math.min(k,16):1;
        }catch(e){return 1;}
      };

      /* z 必须是【整数】递增：base ~1.8e12 的 double 精度只有 ~4e-4，
         加 1e-6 会被完全吃掉 —— 之前所有 SVG 元素的 z 都相等，
         "置于顶层/底层"和"PNG 层级低于所有 path"这类判断全部失效。
         base 取 Date.now()+1：保证 SVG 元素整体排在同一毫秒创建的墨迹之上。 */
      const base=(opt.zBase||Date.now())+1;
      let zc=0;
      /* ---------- 整页纯白底矩形 → 认作"背景"，不生成对象 ----------
         SVG 导出器几乎都会在根下垫一个 <rect width=W height=H fill=white>。
         它是个纯障碍：z 比图片小、又铺满整页，会把 GPU 图片层（在 2D 之下）整块盖住
         —— 1.4.2 那次"GL 模式下照片一片空白"就是它干的。
         白板自己有背景色，所以纯白整页底丢掉视觉零差异。
         非白色底（米黄纸张之类）一律保留成对象，绝不擅自删内容。 */
      const pageFillTest=(el,tag)=>{
        if(tag!=="rect")return null;
        if(el.getAttribute&&(el.getAttribute("mask")||el.getAttribute("clip-path")||el.getAttribute("filter")))return null;
        if(num(cs(el,"opacity"),1)<0.99)return null;
        const st=cs(el,"stroke"),sw=num(cs(el,"stroke-width"),0);
        if(!isNone(st)&&sw>0)return null;
        const b=el.getBBox?el.getBBox():null;
        if(!b||!b.width||!b.height)return null;
        /* 自身变换可能带 translate/scale（本例 <g transform='matrix(0.4499,…)'> 里的
           rect 是 -242,-163,3333,2222，变换后正好铺满 0,0,1500,1000），
           所以必须用【世界矩形】和 viewBox 比，不能要求单位矩阵。 */
        const m=cumMatrix(el,root);
        if(Math.abs(m[1])>1e-6||Math.abs(m[2])>1e-6)return null;   /* 有旋转/斜切：不猜 */
        const wb=box(m,{x:b.x,y:b.y,w:b.width,h:b.height});
        const tol=Math.max(1,Math.max(vbx.w,vbx.h)*0.01);
        const fills=wb.x<=vbx.x+tol&&wb.y<=vbx.y+tol&&
                    wb.x+wb.w>=vbx.x+vbx.w-tol&&wb.y+wb.h>=vbx.y+vbx.h-tol;
        if(!fills)return null;
        const f=String(cs(el,"fill")||"");
        const mm=f.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i);
        let white=false;
        if(mm)white=(+mm[1])>=250&&(+mm[2])>=250&&(+mm[3])>=250;
        else white=/^#f{3,8}$/i.test(f.trim())||f.trim().toLowerCase()==="white";
        return {white,anchor:sw===0&&wb.w<=3&&wb.h<=3};
      };
      const isPageWhiteBg=(el,tag)=>{
        const t=pageFillTest(el,tag);
        if(!t)return false;
        if(t.white)return true;
        /* 顺带清掉绘图工具留下的"定位锚点"（class='anchor' 之类 1×1 的空矩形）：
           它们不可见，但 z 比图片小，会挡住 GPU 图片层的层级判定。 */
        return t.anchor;
      };
      /* 整页铺满的【非白】底色矩形（米黄纸张之类）：保留内容，但要标成 backdrop，
         让它排在图片【下面】。否则 1.4.9"图片默认沉底"会让这张底色把照片整块盖掉。 */
      const isPageBackdrop=(el,tag)=>{const t=pageFillTest(el,tag);return !!(t&&!t.white&&!t.anchor);};
      for(const u of units){
        const el=u.el;
        const tag=el.tagName.toLowerCase();
        try{
          /* ---- 0) 本软件导出的墨迹：还原成【可编辑笔画】 ----
             不能走矢量分支：矢量只有单一 stroke-width，压感会丢、
             导出时"视觉等效宽度"与原始基础宽度不同 → 导进来会变粗。
             这里用载荷里的原始点/压力/宽度 1:1 还原。 */
          if(el.getAttribute&&el.getAttribute("data-wb-bg")==="1")continue;   /* 导出时垫的底色：应用自己有背景，不导成对象 */
          if(isPageWhiteBg(el,tag))continue;                                   /* 第三方 SVG 垫的白色整页底：同上 */
          const inkRaw=el.getAttribute?el.getAttribute(INK_ATTR):null;
          if(inkRaw){
            const ink=parseInkPayload(inkRaw);
            if(ink){
              const m=cumMatrix(el,root);
              const sc=scaleOf(m);
              const pts=[];
              for(let i=0;i<ink.points.length;i++){
                const q=ink.points[i];
                pts.push({x:m[0]*q.x+m[2]*q.y+m[4],y:m[1]*q.x+m[3]*q.y+m[5],p:q.p});
              }
              const o={
                type:"stroke",points:pts,
                color:ink.color,
                width:ink.width*sc,
                opacity:ink.opacity,
                pressureMode:ink.pressureMode,
                inkPressure:ink.inkPressure,
                inkTaper:ink.inkTaper,
                effect:ink.effect,
                z:base+(zc++)
              };
              if(ink.arrow)o.arrow=ink.arrow;
              /* 半深擦除遮罩：与点同一坐标系，按 m 变换、半径按缩放 */
              if(ink.eraseMask&&ink.eraseMask.length){
                o.eraseMask=ink.eraseMask.map(d=>({
                  x:m[0]*d.x+m[2]*d.y+m[4],
                  y:m[1]*d.x+m[3]*d.y+m[5],
                  r:Math.max(0.1,d.r*sc)
                }));
              }
              const sb=strokeBounds(o);
              o.x=sb.x;o.y=sb.y;o.w=sb.w;o.h=sb.h;
              out.push(o);
              continue;
            }
          }
          /* ---- 1) 受限容器（<g mask=…> 等）：整个容器交给浏览器栅格化 ----
             遮罩/裁剪/滤镜只有在浏览器自己画的时候才会正确生效。 */
          if(u.kind==="raster"){
            const b=el.getBBox?el.getBBox():null;
            if(!b||(!b.width&&!b.height))continue;
            const m=cumMatrix(el,root);
            const wb=box(m,{x:b.x,y:b.y,w:b.width,h:b.height});
            /* 分辨率按【容器内位图的原生像素】兜底：遮罩要烘焙，但不能再把图压糊 */
            const need=await unitNativeScale(el,wb);
            const k=Math.max(pxPerUnit,need);
            const side=Math.max(opt.maxSide||2048,Math.ceil(Math.max(wb.w,wb.h)*need*1.02));
            const r=await rasterize(el,root,wb,k,side);
            if(!r)continue;
            out.push({
              type:"image",x:r.box.x,y:r.box.y,w:r.box.w,h:r.box.h,
              dataUrl:r.dataUrl,imgLoaded:false,protected:true,
              z:base+(zc++)
            });
            continue;
          }
          /* ---- 2) 图片：先试【零重采样直用原图】，不行再按原生分辨率栅格化 ---- */
          if(tag==="image"){
            const b=el.getBBox?el.getBBox():null;
            if(!b||(!b.width&&!b.height))continue;
            const m=cumMatrix(el,root);
            const wb=box(m,{x:b.x,y:b.y,w:b.width,h:b.height});
            if(!(wb.w>0)||!(wb.h>0))continue;
            const direct=await tryDirectImage(el,wb,m);
            if(direct){
              out.push({
                type:"image",x:direct.x,y:direct.y,w:direct.w,h:direct.h,
                dataUrl:direct.dataUrl,imgLoaded:false,protected:true,
                nativeW:direct.nw,nativeH:direct.nh,
                z:base+(zc++)
              });
              continue;
            }
            /* 退化路径：栅格化分辨率取【原图像素数】和【屏幕需求】的较大者 ——
               即"原生多少给多少"，而不是以前那样只看世界尺寸。 */
            const need=await imageNativeScale(el,wb);
            const k=Math.max(pxPerUnit,need);
            const side=Math.max(opt.maxSide||2048,Math.ceil(Math.max(wb.w,wb.h)*need*1.02));
            const r=await rasterize(el,root,wb,k,side);
            if(!r)continue;
            out.push({
              type:"image",x:r.box.x,y:r.box.y,w:r.box.w,h:r.box.h,
              dataUrl:r.dataUrl,imgLoaded:false,protected:true,
              z:base+(zc++)
            });
            continue;
          }
          /* ---- 3) 文本 / use：整体栅格化（字形轮廓、引用符号由浏览器自己处理） ---- */
          if(tag==="text"||tag==="use"){
            const b=el.getBBox?el.getBBox():null;
            if(!b||(!b.width&&!b.height))continue;
            const m=cumMatrix(el,root);
            const wb=box(m,{x:b.x,y:b.y,w:b.width,h:b.height});
            /* 描边会超出 bbox：按 stroke-width 放大一点 */
            const sw=num(cs(el,"stroke-width"),0)*scaleOf(m);
            const grown={x:wb.x-sw/2,y:wb.y-sw/2,w:wb.w+sw,h:wb.h+sw};
            const r=await rasterize(el,root,grown,pxPerUnit,opt.maxSide||2048);
            if(!r)continue;
            out.push({
              type:"image",x:r.box.x,y:r.box.y,w:r.box.w,h:r.box.h,
              dataUrl:r.dataUrl,imgLoaded:false,protected:true,
              z:base+(zc++)
            });
            continue;
          }
          /* ---- 3) 普通矢量图形 ---- */
          if(!VEC_TAGS[tag])continue;
          const d=elToD(el);
          if(!d)continue;
          const fillV=cs(el,"fill"),strokeV=cs(el,"stroke");
          const fillP=paintOf(fillV,el),strokeP=paintOf(strokeV,el);
          const sw=num(cs(el,"stroke-width"),1);
          const op=num(cs(el,"opacity"),1);
          const fo=num(cs(el,"fill-opacity"),1);
          const so=num(cs(el,"stroke-opacity"),1);
          let gb=null;
          try{const b=el.getBBox();gb={x:b.x,y:b.y,w:b.width,h:b.height};}catch(e){}
          if(!gb||(!gb.w&&!gb.h&&!sw))continue;
          const m=cumMatrix(el,root);
          const wb=box(m,gb);
          /* 兜底忽略：零面积且无描边的装饰点（导出器常塞 1×1 anchor） */
          if(gb.w*gb.h<1.2&&!strokeP)continue;
          const dashRaw=cs(el,"stroke-dasharray");
          let dash=null;
          if(dashRaw&&dashRaw!=="none"){
            const arr=dashRaw.split(/[\s,]+/).map(parseFloat).filter(v=>!isNaN(v)&&v>=0);
            if(arr.length&&arr.some(v=>v>0))dash=arr;
          }
          const o={
            type:"svgpath",d,m,gb,
            x:wb.x,y:wb.y,w:wb.w,h:wb.h,
            fill:fillP&&fillP.color?fillP.color:(fillP&&fillP.url?"#000000":"none"),
            stroke:strokeP&&strokeP.color?strokeP.color:null,
            sw:Math.max(0.01,sw),op,fo,so,
            fr:cs(el,"fill-rule")==="evenodd"?"evenodd":"nonzero",
            cap:cs(el,"stroke-linecap")||"butt",
            join:cs(el,"stroke-linejoin")||"miter",
            z:base+(zc++)
          };
          if(dash){o.dash=dash;o.dashOff=num(cs(el,"stroke-dashoffset"),0);}
          /* 整页底色 → 标记 backdrop：渲染时排在图片之下（图片本身已经沉到普通对象之下） */
          if(isPageBackdrop(el,tag))o.backdrop=true;
          if(fillP&&fillP.url){const g=gradientOf(root,fillV,el);if(g)o.grad=g;}
          if(!o.fill||o.fill==="none"){if(!o.stroke||o.sw<=0)continue;}
          out.push(o);
        }catch(e){/* 单个元素失败不影响整批 */}
      }
    }finally{
      try{host.remove();}catch(e){}
    }
    /* 整体包围盒 */
    let bx=Infinity,by=Infinity,bx2=-Infinity,by2=-Infinity;
    for(const o of out){
      if(!isFinite(o.x)||!isFinite(o.y))continue;
      bx=Math.min(bx,o.x);by=Math.min(by,o.y);
      bx2=Math.max(bx2,o.x+o.w);by2=Math.max(by2,o.y+o.h);
    }
    const box_=isFinite(bx)?{x:bx,y:by,w:Math.max(1,bx2-bx),h:Math.max(1,by2-by)}:null;
    return{objs:out,box:box_};
  }

  return{toObjects,mul,pt,box,parseTransform,cumMatrix,scaleOf,rasterize,
         parseInkPayload,strokeBounds,INK_ATTR};
})();
if(typeof module!=="undefined"&&module.exports)module.exports=wbSvg;
