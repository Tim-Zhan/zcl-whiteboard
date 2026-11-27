/* wbsvgpath.js —— SVG path 几何层（批4：svgpath GL 化的 CPU 几何部分）
   ============================================================================
   职责单一：把 path 的 d 字符串解析成【折线子路径】（含 A 弧线/贝塞尔），
   并给出包围盒。不含任何渲染逻辑 → Canvas2D / WebGL2 / WebGPU 三后端共用同一套几何。

   坐标契约：输出点是 path 自身坐标系（未经 o.m 矩阵变换、不含 zoom/pan）。
   调用方负责：world = m * p，screen = pan + zoom * (world + drag)。

   容差：flatten(d, tol) 的 tol 是【path 自身坐标系】下的最大弦高误差。
   若矩阵含缩放 s（svgCumScale），调用方应传 tol/s 才能保证设备像素误差 ≤ tol。

   已知边界：A 弧线的 flags 支持紧凑写法（"a1 1 0 011 1"，flag 不空格分隔）。
   ========================================================================== */
const wbSvgPath=(function(){
  /* 粘滞（sticky）正则：只匹配 lastIndex 处，不复制剩余串。
     旧写法 `numRe.exec(d.slice(i))` 每读一个数字就复制一次剩余字符串，
     一条 5 万字符的复杂图标路径 = 2.5e9 次字符拷贝，导入直接卡死。 */
  const numRe=/[+-]?(?:\d*\.\d+|\d+\.?)(?:[eE][+-]?\d+)?/y;

  /* 词法：命令字母 → {c}，数字 → {n:"原串"}（保留原串以便 A 弧线 flags 拆位） */
  function lex(d){
    const out=[];let i=0;const n=d.length;
    while(i<n){
      const ch=d[i];
      if(/[A-Za-z]/.test(ch)){out.push({c:ch});i++;}
      else if(ch===" "||ch===","||ch==="\t"||ch==="\r"||ch==="\n"||ch==="\f"){i++;}
      else{
        numRe.lastIndex=i;
        const m=numRe.exec(d);
        if(!m||!m[0]){i++;continue;}
        out.push({n:m[0]});i+=m[0].length;
      }
    }
    return out;
  }

  /* 三次贝塞尔：弦高判定 + de Casteljau 递归细分 */
  function flat3(x0,y0,x1,y1,x2,y2,x3,y3,tol){
    const dx=x3-x0,dy=y3-y0;
    const d1=Math.abs((x1-x3)*dy-(y1-y3)*dx);
    const d2=Math.abs((x2-x3)*dy-(y2-y3)*dx);
    const s=d1+d2;
    return s*s<=tol*tol*(dx*dx+dy*dy)||(dx===0&&dy===0&&s*s<=tol*tol);
  }
  function cubic(x0,y0,x1,y1,x2,y2,x3,y3,tol,out,depth){
    depth=depth||0;
    if(depth>16||flat3(x0,y0,x1,y1,x2,y2,x3,y3,tol)){out.push({x:x3,y:y3});return;}
    const ax=(x0+x1)/2,ay=(y0+y1)/2,bx=(x1+x2)/2,by=(y1+y2)/2,cx2=(x2+x3)/2,cy2=(y2+y3)/2;
    const abx=(ax+bx)/2,aby=(ay+by)/2,bcx=(bx+cx2)/2,bcy=(by+cy2)/2;
    const mx=(abx+bcx)/2,my=(aby+bcy)/2;
    cubic(x0,y0,ax,ay,abx,aby,mx,my,tol,out,depth+1);
    cubic(mx,my,bcx,bcy,cx2,cy2,x3,y3,tol,out,depth+1);
  }
  function quad(x0,y0,x1,y1,x2,y2,tol,out){
    /* 二次升阶为三次（几何完全等价），复用同一套细分 */
    cubic(x0,y0,x0+2/3*(x1-x0),y0+2/3*(y1-y0),x2+2/3*(x1-x2),y2+2/3*(y1-y2),x2,y2,tol,out);
  }

  /* A 弧线：endpoint 参数 → 圆心参数 → 按弦高误差定步长采样 */
  function arcTo(x0,y0,rx,ry,phiDeg,fa,fs,x1,y1,tol,out){
    if(!rx||!ry){out.push({x:x1,y:y1});return;}
    /* 起终点重合 = 退化圆弧。SVG 规范要求直接忽略这一段；
       旧实现继续算会把 den 算成 0 → co=Infinity → 输出 NaN 点，
       NaN 顺着包围盒/顶点上传，整个对象（甚至整屏）都会画坏。 */
    if(Math.abs(x0-x1)<1e-12&&Math.abs(y0-y1)<1e-12)return;
    rx=Math.abs(rx);ry=Math.abs(ry);
    const phi=phiDeg*Math.PI/180,cosP=Math.cos(phi),sinP=Math.sin(phi);
    const dx2=(x0-x1)/2,dy2=(y0-y1)/2;
    const xp=cosP*dx2+sinP*dy2,yp=-sinP*dx2+cosP*dy2;
    const lam=(xp*xp)/(rx*rx)+(yp*yp)/(ry*ry);
    if(lam>1){const s=Math.sqrt(lam);rx*=s;ry*=s;}
    const den=rx*rx*yp*yp+ry*ry*xp*xp;
    const num=rx*rx*ry*ry-rx*rx*yp*yp-ry*ry*xp*xp;
    if(!(den>0)){out.push({x:x1,y:y1});return;}   /* 兜底：极端退化时退化成直线段 */
    const co=((fa===fs)?-1:1)*Math.sqrt(Math.max(0,num/den));
    const cxp=co*(rx*yp/ry),cyp=co*(-ry*xp/rx);
    const cx=cosP*cxp-sinP*cyp+(x0+x1)/2,cy=sinP*cxp+cosP*cyp+(y0+y1)/2;
    const ang=(ux,uy,vx,vy)=>{
      const d=(ux*vx+uy*vy)/((Math.hypot(ux,uy)||1e-9)*(Math.hypot(vx,vy)||1e-9));
      const a=Math.acos(Math.max(-1,Math.min(1,d)));
      return (ux*vy-uy*vx<0)?-a:a;
    };
    const u1=(xp-cxp)/rx,v1=(yp-cyp)/ry,u2=(-xp-cxp)/rx,v2=(-yp-cyp)/ry;
    const th1=ang(1,0,u1,v1);
    let dth=ang(u1,v1,u2,v2);
    if(!fs&&dth>0)dth-=2*Math.PI;
    else if(fs&&dth<0)dth+=2*Math.PI;
    const r=Math.max(rx,ry);
    const step=2*Math.acos(Math.max(-1,Math.min(1,1-tol/r)));
    const steps=Math.max(1,Math.min(512,Math.ceil(Math.abs(dth)/Math.max(1e-6,step))));
    for(let i=1;i<=steps;i++){
      const t=th1+dth*i/steps;
      out.push({x:cosP*rx*Math.cos(t)-sinP*ry*Math.sin(t)+cx,
                y:sinP*rx*Math.cos(t)+cosP*ry*Math.sin(t)+cy});
    }
  }

  /* 主解析：d → [{pts:[{x,y}...], closed:bool}] */
  function flatten(d,tol){
    tol=tol>0?tol:0.25;
    const T=lex(d),subs=[];
    let k=0,cmd=null,cur=null;
    let cx=0,cy=0,sx=0,sy=0;      /* 当前点 / 子路径起点 */
    let pC=null,pQ=null;          /* 上一段控制点（S/T 反射用）*/
    const isNum=t=>t&&t.n!==undefined;
    const num=()=>{if(!isNum(T[k]))return NaN;const v=parseFloat(T[k].n);k++;return v;};
    /* A 弧线 flag：单字符读。紧凑写法 "011" 时不能消费整个 token，
       未读尽则把剩余串写回当前位置、k 不前进（否则第二个 flag 会读到下一个数字）*/
    const flag=()=>{
      if(!isNum(T[k]))return 0;
      const s=T[k].n;
      const f=s[0]==="1"?1:0;
      const rest=s.slice(1);
      if(rest)T[k]={n:rest};
      else k++;
      return f;
    };
    const push=p=>{if(cur)cur.pts.push(p);};
    /* 取当前子路径的点数组；没有就新建【并入 subs】。
       旧写法 `cur?cur.pts:(cur={pts:[...]})` 新建了子路径却不 push 到 subs ——
       "Z 之后直接跟 C/S/Q/T/A"（合法 SVG 写法）时整段几何凭空消失，
       包围盒也跟着错。统一走 ensureCur 保证"建了就登记"。 */
    const ensureCur=()=>{if(!cur){cur={pts:[{x:cx,y:cy}],closed:false};subs.push(cur);}return cur.pts;};

    while(k<T.length){
      if(T[k].c!==undefined){cmd=T[k].c;k++;}
      else if(cmd===null){k++;continue;}
      else if(cmd==="Z"||cmd==="z"){k++;continue;} /* Z 后面直接跟数字：非法，跳过 */
      const up=cmd.toUpperCase();
      const rel=cmd!==up;
      switch(up){
        case "M":{
          let x=num(),y=num();if(isNaN(x)||isNaN(y))return subs;
          if(rel){x+=cx;y+=cy;}
          cx=x;cy=y;sx=x;sy=y;
          cur={pts:[{x,y}],closed:false};subs.push(cur);
          pC=pQ=null;
          cmd=rel?"l":"L"; /* M 后续坐标对 = 隐式 lineto */
          break;
        }
        /* L/H/V 也必须走 ensureCur：Z 会把 cur 置 null，
           "M0 0 L10 0 Z L0 10"（合法 SVG）里 Z 之后那段直线原来会被 push 静默丢掉
           —— 整段几何消失，包围盒也跟着偏小（选中框/擦除范围全错）。 */
        case "L":{
          let x=num(),y=num();if(isNaN(x)||isNaN(y))return subs;
          if(rel){x+=cx;y+=cy;}
          cx=x;cy=y;ensureCur().push({x,y});pC=pQ=null;break;
        }
        case "H":{
          let x=num();if(isNaN(x))return subs;
          if(rel)x+=cx;
          cx=x;ensureCur().push({x,y:cy});pC=pQ=null;break;
        }
        case "V":{
          let y=num();if(isNaN(y))return subs;
          if(rel)y+=cy;
          cy=y;ensureCur().push({x:cx,y});pC=pQ=null;break;
        }
        case "C":{
          let x1=num(),y1=num(),x2=num(),y2=num(),x=num(),y=num();
          if([x1,y1,x2,y2,x,y].some(isNaN))return subs;
          if(rel){x1+=cx;y1+=cy;x2+=cx;y2+=cy;x+=cx;y+=cy;}
          cubic(cx,cy,x1,y1,x2,y2,x,y,tol,ensureCur());
          pC={x:x2,y:y2};pQ=null;cx=x;cy=y;break;
        }
        case "S":{
          let x2=num(),y2=num(),x=num(),y=num();
          if([x2,y2,x,y].some(isNaN))return subs;
          if(rel){x2+=cx;y2+=cy;x+=cx;y+=cy;}
          const x1=pC?2*cx-pC.x:cx,y1=pC?2*cy-pC.y:cy;
          cubic(cx,cy,x1,y1,x2,y2,x,y,tol,ensureCur());
          pC={x:x2,y:y2};pQ=null;cx=x;cy=y;break;
        }
        case "Q":{
          let x1=num(),y1=num(),x=num(),y=num();
          if([x1,y1,x,y].some(isNaN))return subs;
          if(rel){x1+=cx;y1+=cy;x+=cx;y+=cy;}
          quad(cx,cy,x1,y1,x,y,tol,ensureCur());
          pQ={x:x1,y:y1};pC=null;cx=x;cy=y;break;
        }
        case "T":{
          let x=num(),y=num();if(isNaN(x)||isNaN(y))return subs;
          if(rel){x+=cx;y+=cy;}
          const x1=pQ?2*cx-pQ.x:cx,y1=pQ?2*cy-pQ.y:cy;
          quad(cx,cy,x1,y1,x,y,tol,ensureCur());
          pQ={x:x1,y:y1};pC=null;cx=x;cy=y;break;
        }
        case "A":{
          const rx=num(),ry=num(),rot=num();if(isNaN(rx)||isNaN(ry)||isNaN(rot))return subs;
          const fa=flag(),fs=flag();
          let x=num(),y=num();if(isNaN(x)||isNaN(y))return subs;
          if(rel){x+=cx;y+=cy;}
          arcTo(cx,cy,rx,ry,rot,fa,fs,x,y,tol,ensureCur());
          pC=pQ=null;cx=x;cy=y;break;
        }
        case "Z":{
          if(cur){cur.closed=true;cur.pts.push({x:sx,y:sy});}
          cx=sx;cy=sy;cur=null;pC=pQ=null;break;
        }
        default:k++;
      }
    }
    /* 去掉退化子路径（<2 点且非闭合）*/
    return subs.filter(s=>s.pts.length>1);
  }

  /* 包围盒（path 自身坐标系）*/
  function bounds(subs){
    let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
    for(const s of subs)for(const p of s.pts){
      if(p.x<minX)minX=p.x;if(p.x>maxX)maxX=p.x;
      if(p.y<minY)minY=p.y;if(p.y>maxY)maxY=p.y;
    }
    if(!isFinite(minX))return null;
    return {x:minX,y:minY,w:maxX-minX,h:maxY-minY};
  }

  return {flatten,bounds,lex};
})();
if(typeof module!=="undefined"&&module.exports)module.exports=wbSvgPath;
