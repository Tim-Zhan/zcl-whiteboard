/* wblink.js —— 墨迹几何
   ============================================================================
   坐标契约：全部输出【世界坐标】（不含 pan/zoom）。缩放由调用方变换。
   API：outline(points,opt) / cached(o) / clean / densify / resolveFlags / strokeProfile

   ---- 2026-11-02（1.4.19）重写：为什么要"平滑" ----
   旧管线 = 抽稀 → Catmull-Rom 插值 → 沿法向左右偏移 → 闭合轮廓填充。
   Catmull-Rom 是【插值】曲线：它精确穿过每一个原始采样点。数位板每个采样点
   有 0.3~0.5 世界px 的空间抖动、压力有 ±0.05 的噪声，这些全被原样画进轮廓：
     · 中心线的抖动 → 边缘是一串 1~2px 的小鼓包（用户说的"毛糙"）；
     · 压力的抖动 → 笔宽一节粗一节细（扇贝边）；
     · 放大查看时这些鼓包被同步放大，看上去就是"阶梯/锯齿"。
   修法（全部在世界坐标、按弧长做，与缩放无关 —— 同一份几何在任何 zoom 下
   都成立，所以放大后只会更清楚，不会出现新的台阶）：
     ① 按弧长【均匀重采样】（间距 ds≈0.16·笔宽，0.18~0.5px），消除采样疏密不均；
     ② 中心线【高斯平滑】，σ 由原始采样间距自适应（σ≈1.0×间距，0.55~2.4px）：
        抖动波长≈2×间距，该 σ 把它衰减到 <1%；而 ≥10px 的真实笔画特征只衰减 ~4%。
        端点用【镜像填充】并重新钉回原值 —— 落笔/收笔点必须仍在笔尖上，否则
        实时书写会"粘手"（写完笔画末端滞后于光标）。
     ③ 宽度先做【5 点中值】（专门打掉数位板的压力尖刺/丢点）再高斯平滑
        （σ≈2.2×间距），最后限制沿弧长的变化率 —— 彻底消除扇贝边。
     ④ 【曲率限幅】：内弯侧的偏移量不得超过 0.92×局部曲率半径。否则偏移曲线在
        急弯处自交，nonzero 填充会出现折角/凹口（旧版"写字拐角处有个疙瘩"）。
   顶点数上限 6000（超长笔画自动放大 ds）：轮廓点最终以三次贝塞尔相连
   （向心 Catmull-Rom → 三次贝塞尔；端帽是解析圆弧），任意缩放都是解析光滑曲线。
   ---- 2026-11-15（1.4.79）「笔画两头的毛刺」 ----
   用户：官方笔画几乎没毛刺，我们的两头/边缘毛糙。根因两处（都在本文件）：
     ① 端帽原来是"铺 9 个采样点交给均匀 CR + 反向扫掠"：细笔渐细末端帽子点只隔 0.1px，
        均匀 CR 按索引差分给出 5~10 倍弦长的控制杆 → 端点长出 1~2px 疙瘩/小钩；
     ② 压力→宽度增益 1.55（动态范围 5.4 倍）把压力噪声直接放大成边缘扇贝。
   改：端帽走解析圆弧（方向与环同向）+ 全环向心 CR + 两端 smoothstep 渐细 + 增益收到 1.34。
   ========================================================================== */
const wbInk=(function(){

  const CLAMP=(v,a,b)=>v<a?a:(v>b?b:v);

  /* 相邻过近的点会让法向变得不稳定（真实手绘数据 1076 点里有 146 个零长段），
     先按距离抽稀，再插值。抽稀时把压力一并保留。 */
  function clean(pts,minD){
    const out=[];
    let last=null;
    for(let i=0;i<pts.length;i++){
      const q=pts[i];
      if(!q||!isFinite(q.x)||!isFinite(q.y))continue;
      if(last){
        const dx=q.x-last.x,dy=q.y-last.y;
        if(dx*dx+dy*dy<minD*minD){
          /* 太近：不新增点，但把压力更新为后一个（保留采样信息） */
          last.p=q.p;
          continue;
        }
      }
      const c={x:q.x,y:q.y,p:q.p==null?0.5:q.p};
      out.push(c);last=c;
    }
    return out;
  }

  /* 按弧长均匀重采样（压力线性插值）。均匀间距是后面"等权平滑"的前提：
     采样密的地方平滑得轻、疏的地方平滑得重，会留下可见的疏密过渡。 */
  function resample(pts,ds){
    const n=pts.length;
    const out=[{x:pts[0].x,y:pts[0].y,p:pts[0].p==null?0.5:pts[0].p}];
    if(n<2)return out;
    let carry=0;
    for(let i=1;i<n;i++){
      const a=pts[i-1],b=pts[i];
      const L=Math.hypot(b.x-a.x,b.y-a.y);
      if(!(L>1e-9))continue;
      const ap=a.p==null?0.5:a.p,bp=b.p==null?0.5:b.p,dp=bp-ap;
      let s=ds-carry;
      while(s<=L){
        const t=s/L;
        out.push({x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t,p:ap+dp*t});
        s+=ds;
      }
      carry=(carry+L)%ds;
    }
    const e=pts[n-1],le=out[out.length-1];
    if(Math.hypot(e.x-le.x,e.y-le.y)>ds*0.35)out.push({x:e.x,y:e.y,p:e.p==null?0.5:e.p});
    else{le.x=e.x;le.y=e.y;le.p=e.p==null?0.5:e.p;}
    return out;
  }

  /* 5 点中值（端点 clamp）—— 压力尖刺/丢点专用：中值不产生新的中间值，
     所以既打掉了单点毛刺，又不会像均值那样把台阶抹成斜坡。 */
  function median5(a){
    const n=a.length;
    if(n<5)return Array.prototype.slice.call(a);
    const out=new Array(n),b=[0,0,0,0,0];
    for(let i=0;i<n;i++){
      for(let k=-2;k<=2;k++)b[k+2]=a[CLAMP(i+k,0,n-1)];
      b.sort((x,y)=>x-y);
      out[i]=b[2];
    }
    return out;
  }

  /* 一维高斯（沿弧长，"镜像填充"避免端点被向内拉）。
     isPts=true 时对 {x,y,p} 三元组同时滤波（中心线）；否则对数值数组（宽度）。 */
  function gauss1d(a,sigma,isPts){
    const n=a.length;
    if(n<3||!(sigma>0.05)){
      return isPts?a.map(q=>({x:q.x,y:q.y,p:q.p})):Array.prototype.slice.call(a);
    }
    const R=Math.max(1,Math.min(n-1,Math.ceil(sigma*3)));
    const w=new Float64Array(2*R+1);let sw=0;
    for(let k=-R;k<=R;k++){const v=Math.exp(-(k*k)/(2*sigma*sigma));w[k+R]=v;sw+=v;}
    const out=new Array(n);
    let sx,sy,sp,s;
    for(let i=0;i<n;i++){
      sx=0;sy=0;sp=0;s=0;
      for(let k=-R;k<=R;k++){
        let j=i+k;
        if(j<0)j=-j;
        else if(j>n-1)j=2*(n-1)-j;
        if(j<0)j=0;else if(j>n-1)j=n-1;
        const wt=w[k+R];
        if(isPts){const q=a[j];sx+=q.x*wt;sy+=q.y*wt;sp+=(q.p==null?0.5:q.p)*wt;}
        else sx+=a[j]*wt;
        s+=wt;
      }
      out[i]=isPts?{x:sx/s,y:sy/s,p:sp/s}:sx/s;
    }
    if(isPts){
      /* 端点钉回原值：落笔/收笔位置必须与笔尖一致（镜像填充已把偏移压到亚像素，
         这里再钉一次，保证"写到哪里笔迹就到哪里"） */
      out[0].x=a[0].x;out[0].y=a[0].y;
      out[n-1].x=a[n-1].x;out[n-1].y=a[n-1].y;
    }
    return out;
  }

  /* Catmull-Rom → 三次贝塞尔等价的平滑插值，按弧长步长 step 细分。
     （保留给 strokeProfile 等兼容调用：新版 outline 已改为"先重采样再平滑"，
       不再依赖插值曲线穿点，因此这里只用于导出剖面之类的粗算。） */
  function densify(pts,step){
    const n=pts.length;
    if(n<2)return pts.slice();
    if(n===2){
      const a=pts[0],b=pts[1];
      const d=Math.hypot(b.x-a.x,b.y-a.y);
      const k=Math.max(1,Math.min(200,Math.ceil(d/step)));
      const out=[];
      for(let i=0;i<=k;i++){
        const t=i/k;
        out.push({x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t,p:(a.p==null?0.5:a.p)+(((b.p==null?0.5:b.p)-(a.p==null?0.5:a.p))*t)});
      }
      return out;
    }
    const out=[];
    const P=i=>pts[Math.max(0,Math.min(n-1,i))];
    for(let i=0;i<n-1;i++){
      const p0=P(i-1),p1=P(i),p2=P(i+1),p3=P(i+2);
      const d=Math.hypot(p2.x-p1.x,p2.y-p1.y);
      const k=Math.max(1,Math.min(64,Math.ceil(d/step)));
      for(let j=0;j<k;j++){
        const t=j/k,t2=t*t,t3=t2*t;
        const x=0.5*((2*p1.x)+(-p0.x+p2.x)*t+(2*p0.x-5*p1.x+4*p2.x-p3.x)*t2+(-p0.x+3*p1.x-3*p2.x+p3.x)*t3);
        const y=0.5*((2*p1.y)+(-p0.y+p2.y)*t+(2*p0.y-5*p1.y+4*p2.y-p3.y)*t2+(-p0.y+3*p1.y-3*p2.y+p3.y)*t3);
        out.push({x,y,p:(p1.p==null?0.5:p1.p)+(((p2.p==null?0.5:p2.p)-(p1.p==null?0.5:p1.p))*t)});
      }
    }
    const e=pts[n-1];
    out.push({x:e.x,y:e.y,p:e.p==null?0.5:e.p});
    return out;
  }

  /* ===== 1.4.83：压力→宽度改"实际书写压力对齐"的幂曲线 =====
     旧式 base*(1.125+1.34*(p-0.5)) 的中点在 p=0.5，而真实手写压力根本到不了 0.5 ——
     实测用户这块板（5421 条笔迹）：平均压力中位 0.342、p90 只有 0.466、最大压力中位 0.464。
     于是整条曲线只用到左半边：平均宽度 0.91×base（比设定笔宽细 9%），
     起笔（p≈0.01）掉到 0.466×base —— 0.9px 的笔在屏幕上就是 0.42px，
     抗锯齿后一截发灰一截实，观感正是"字写出来不均匀"。
     新式 w = base*(P_LO + (P_HI-P_LO)·p^P_EXP)：
       · 中心（w=1.0）落在 p≈0.34，正是实测的书写压力中位；
       · 动态范围 0.62~1.42（1.84 倍）。旧式在 0~0.6 的真实压力区间里是 0.47~1.26（2.7 倍），
         斜率大 46% —— 压力抖动同样幅度，宽度起伏也更明显；
       · p^0.8 让轻压段仍然敏感（起笔有笔锋），重压段收敛（不会越写越粗）。
     TP_* = 两端渐细（长度取 min(总长×FRAC, max(base×W, MIN))，末端保留 END 倍宽度）。 */
  const P_LO=0.46,P_HI=1.68,P_EXP=0.8;
  const TP_FRAC=0.10,TP_W=1.1,TP_MIN=3.5,TP_END=0.55;
  /* 中线/宽度平滑核（× 原始采样间距）。宽度收敛到 5.6px 已足够，再大就把笔锋抹圆。 */
  const SG_C=1.15,SG_W=2.6;

  /* ===== 笔迹手感覆盖（1.4.86，只给取证对照用，不进 UI）=====
       window.__RINK_PRESS = [LO, HI, EXP]   压感→宽度映射
       window.__RINK_SG    = [C, W]          中线/宽度平滑系数（× 采样间距）
     为什么需要：真实数位板的压力区间往往只有窄窄一段（实测 p10~p90 = 0.335~0.476），
     此时"放大映射"放大的其实是噪声 ⇒ 同一笔内宽度忽粗忽细。收窄还是放开，
     只能在 1:1 图上比（_audit/inkstyle.js），不能靠推理。 */
  function _ov(name,def){
    let a=null;
    try{ if(typeof window!=="undefined"&&Array.isArray(window[name]))a=window[name]; }catch(e){}
    if(!a||a.length<def.length)return def;
    const o=def.slice();
    for(let i=0;i<def.length;i++){const v=+a[i];if(isFinite(v))o[i]=v;}
    return o;
  }
  const pressOv=()=>_ov("__RINK_PRESS",[P_LO,P_HI,P_EXP]);
  const sgOv=()=>_ov("__RINK_SG",[SG_C,SG_W]);
  /* 覆盖参数必须进几何缓存键：否则改了 __RINK_PRESS/__RINK_SG 之后
     cached() 会从 _LRU 命中【旧参数算出来的轮廓】，界面看起来"设置没反应"。
     真机上的同类问题：换笔宽映射/平滑档位后笔画形状不变。 */
  function ovKey(){
    try{
      if(typeof window==="undefined")return "";
      const a=window.__RINK_PRESS,b=window.__RINK_SG;
      return (a?String(a):"-")+"/"+(b?String(b):"-");
    }catch(e){return "";}
  }

  /* ===== 1.4.88：平滑尺度只许看【领头窗口】，不许看整条 =====
     症状：写字时"已经写好的字形一直在变"，写快/连笔时最明显。
     病根：spacing 原本是【整条点列的平均间隔】，而活笔每帧/每前进一档都会把
       前缀（pts.slice(0,k)）重新交给 outline() —— 同一个前缀，k 从 96 变 192 时
       平均间隔跟着变 ⇒ σ 跟着变 ⇒ 早段几何被重新平滑一次。
       实测（_audit/prefixgeo.js，同一串点）：
         · 等间距输入：早 40 段最大偏移 0.0003 世界px（纯浮点噪声，看不见）
         · 变速输入（0.35→0.8→2.2）：0.176 px；前缀 192→320 时 0.55 px
       0.55 世界px 在 4x 下是 2.2 CSS px —— 一帧之内整条前置笔画歪一下，正是用户说的
       "字形一直在变"。
     修法：把 σ 的输入改成【领头 48 个非零间隔的中位数】—— 它只由点列开头决定，
       前缀切片与整条算出来的值【完全一致】⇒ 前缀真正冻结，抬笔时也不会再跳一次。
     为什么敢这么改（真实板 1597 条 ≥80 点的笔迹实测）：
       领头窗口中位 / 整条平均 的比值 p50=0.94、p10=0.85、p90=0.98，97.7% 落在 ±25% 内
       ⇒ 对真实笔迹的 σ 只动 6% 量级（亚像素），不会把墨迹变粗糙也不会变模糊。 */
  const SIG_LEAD=48;
  function leadSpacing(c){
    const n=c.length;
    if(n<2)return 1;
    const a=[];
    for(let i=1;i<n&&a.length<SIG_LEAD;i++){
      const d=Math.hypot(c[i].x-c[i-1].x,c[i].y-c[i-1].y);
      if(d>1e-6)a.push(d);
    }
    if(!a.length)return 1;
    a.sort((x,y)=>x-y);
    return a[a.length>>1];
  }

  /* 宽度剖面：base 世界宽度；压力→粗细映射见 P_LO/P_GAIN。
     平滑顺序：中值（去尖刺）→ 高斯（去扇贝）→ 梯度限幅（残余台阶清零）→ 两端渐细。 */
  function widthsOf(samples,base,opt,sigmaPts){
    const n=samples.length;
    /* ===== 1.4.85：设备像素下限改成【逐点】约束 =====
       1.4.84 把下限加在 base 上（渲染时用 max(base,2/dpr)），低倍确实均匀了，
       但那是【所有倍率】一起按 2/dpr 画：用户 4x 写字时 1.2 世界px 的笔本该在
       屏幕上占 1.2×4×1.1 = 5.3 设备px，却被抬到 1.82×4×1.1 = 8.0 设备px
       —— 粗 51%、笔画互相粘连、锥化又被 kT(base) 判成"细笔"抹平，于是整幅字
       像记号笔写的。正确口径是这个下限只保证【任何一点】不薄于 2 设备px：
         w_world × zoom × dpr ≥ 2  ⇔  w_world ≥ 2/(zoom·dpr)
       高倍下这个阈值远小于笔宽 ⇒ 一条都不触发（wmin=0，见 resolveFlags），
       几何与"没有下限"逐字节一致；低倍下才抬，而且抬的是"最细的那一段"，
       不是整条 base —— 低倍的均匀度反而比 1.4.84 更好。
       作用顺序：先钳住压力宽度（笔身），再做中值/高斯/梯度限幅/锥化 ——
       两端渐细仍然作用在钳过的宽度上（末端略低于下限是"笔锋"，不是缺陷）。 */
    const wmin=(opt&&opt.wmin>0)?opt.wmin:0;
    const _pr=pressOv();
    let w=new Array(n);
    for(let i=0;i<n;i++){
      const p=samples[i].p==null?0.5:samples[i].p;
      let v=base*(opt.pressure===false?1:(_pr[0]+(_pr[1]-_pr[0])*Math.pow(CLAMP(p,0,1),_pr[2])));
      if(wmin&&v<wmin)v=wmin;
      w[i]=v;
    }
    w=median5(w);
    if(sigmaPts>0.05)w=gauss1d(w,sigmaPts,false);
    /* 限制沿弧长的变化率：每个采样点最多变 8% 基准宽度。
       高斯之后的残余台阶（多来自压力量化）再被这条硬约束压平，边缘不会有"疙瘩"。 */
    if(n>2){
      const maxStep=Math.max(0.01,base*0.08);
      for(let i=1;i<n;i++){
        const d=w[i]-w[i-1];
        if(d>maxStep)w[i]=w[i-1]+maxStep;
        else if(d<-maxStep)w[i]=w[i-1]-maxStep;
      }
      for(let i=n-2;i>=0;i--){
        const d=w[i]-w[i+1];
        if(d>maxStep)w[i]=w[i+1]+maxStep;
        else if(d<-maxStep)w[i]=w[i+1]-maxStep;
      }
    }
    /* 起收笔渐细：1.4.79 起【两端都做】（官方两端口都是细尖），且用 smoothstep：
       旧式 pow(t,0.65) 在 t→0 处导数为无穷 → 收笔最后 1px 突然收窄，看着像根刺。
       闭合笔画（首末点重合，如画圆）跳过 —— 否则合拢处会被捏出一个细腰。 */
    if(opt.taper!==false){
      const L=[0];
      for(let i=1;i<n;i++)L.push(L[i-1]+Math.hypot(samples[i].x-samples[i-1].x,samples[i].y-samples[i-1].y));
      const total=L[n-1]||1;
      const closed=Math.hypot(samples[0].x-samples[n-1].x,samples[0].y-samples[n-1].y)<Math.max(2.5,base*1.2);
      /* ===== 1.4.83：锥化深度/长度随笔宽自适应 =====
         实测真实板 4844 条压感笔迹（base p50=p90=1.2 设备px，dpr 1.1，89% 短于 60px）：
           · 笔身中段宽度 CV = 0.042  —— 压感映射本身已经很匀
           · 整条宽度 CV = 0.193，最细处只剩中位的 0.355，13.2% 弧长低于 0.72×中位
           · 把锥化关掉 → CV 0.11
         ⇒ 用户说的"字不均匀"不是压感起伏，是【起收笔】。1.2px 的笔画被压感(0.62)与
           锥化(0.55)叠乘到 0.34×，在屏幕上不是"变细"而是"变淡/发虚" —— 细笔的宽度
           变化直接表现为墨色变化，而 89% 的笔画都短于 60px，等于整幅字都在发虚。
        固定 TP_END=0.55 只适合粗笔（那才看得出两头收尖）。所以：
           深度 kT：1.0px 及以下 0.93（几乎不收），3.0px 以上仍 0.55（原样）；
           长度同比例收：细笔的锥化段从 3.5px 缩到 ~1.4px —— 1.2px 宽的线拖 3.5px
           的锥化是 3:1 的针尖，那正是"每一笔两端都是虚的"的来源。
         粗笔（>=3px）行为与 1.4.82 逐字节一致。
         ===== 1.4.85：判据从"base 多粗"改成"屏幕上有没有像素去表现笔锋" =====
         1.4.83 用 base 的绝对值当判据（1.2px → 几乎不锥化），前提是"细笔的宽度
         变化只会变成墨色变化"。这个前提只在【设备像素真的不够】时成立。
         用户是【放很大写字】：同一条 1.2 世界px 的笔在 4x 下占 5.3 设备px，
         宽度变化看得清清楚楚，却被 1.4.83 判成"细笔"抹平成一根等宽管子
         —— 这正是"字形丑"的主要来源（起收笔没有笔锋、笔画没有顿挫）。
         新判据 = wmin 是否触发（wmin>0 ⇔ 笔身已被"2 设备px"下限抬过 ⇔
         视觉上就是一条 2px 细线，锥化确实只能表现为发虚）：
           · 触发（低倍细笔）→ 沿用 1.4.83 的收敛（kT 小、长度短）
           · 不触发（高倍 / 粗笔）→ 恢复 1.4.82 的完整锥化（末端 0.55、长度 ≥3.5px） */
      let kT;
      if(typeof window!=="undefined"&&window.__TPLEGACY)kT=1;
      else{
        kT=CLAMP((base-1.0)/2.0,0,1);
        if(opt.tip===1)kT=Math.max(kT,0.9);   /* 宽度够（tip=1）→ 恢复真实笔锋 */
      }
      const tpEnd=TP_END+(1-TP_END)*0.85*(1-kT);
      const tail=Math.min(total*TP_FRAC,Math.max(base*TP_W,TP_MIN*(0.35+0.65*kT)));
      /* 1.4.88：活笔要把一段笔画拆成【前缀 + 尾部】两次渲染，而这两块的"两端"里
         只有一头是真正的笔锋。给一个显式开关，别让拼接处也渐细：
           · 前缀（0..k）用 taperTail:false —— 起笔那头照常锥化（否则它和稳态
             渲染出来的头部不是一个形状：实测在 320 点处整条切到前缀路径时，
             头部形状一帧内变了 29 个像素），到拼接口那头不锥化；
           · 尾部（k-48..n）用 taperLead:false —— 拼接口那头不锥化（那块已经被
             前缀盖住，锥化只会让并集变窄、接缝处出现一道亮线），末端照常收锋。 */
      const leadOn=(opt.taperLead!==false), tailOn=(opt.taperTail!==false);
      if(tail>0.05&&(leadOn||tailOn)){
        for(let i=0;i<n;i++){
          const d=closed?tail:(leadOn?(tailOn?Math.min(L[i],total-L[i]):L[i]):(total-L[i]));
          if(d<tail){
            const t=d/tail;                  /* 0=端点 1=正常 */
            w[i]*=tpEnd+(1-tpEnd)*(t*t*(3-2*t));
          }
        }
      }
    }
    return w;
  }

  /* 点列 → 三次贝塞尔的段序列（不含 M）。
     1.4.79 改用【向心 Catmull-Rom】(chord^0.5 参数化)：
       旧版按索引做差分（c1 = q[i] + (q[i+1]-q[i-1])/6），等价于假设"所有点等间距"。
       而轮廓环上的点距天然不均（体部 0.5~1px、端帽 0.1~0.7px），均匀版会给端帽点
       换算出 5~10 倍弦长的控制杆 → 端点冒出 1~2px 的疙瘩/钩子。
       向心参数化下控制杆长度 ∝ 弦长，点距突变时不会过冲，也不会产生尖点(cusp)。
     （用户红线：必须用贝塞尔，不能把采样点直接连直线；CR→贝塞尔是允许做法。） */
  function polySegs(pts,out){
    const n=pts.length;
    if(n<2)return;
    const t=new Float64Array(n);
    for(let i=1;i<n;i++)t[i]=t[i-1]+Math.pow(Math.max(1e-6,Math.hypot(pts[i].x-pts[i-1].x,pts[i].y-pts[i-1].y)),0.5);
    for(let i=0;i<n-1;i++){
      const p0=pts[i>0?i-1:i],p1=pts[i],p2=pts[i+1],p3=pts[i<n-2?i+2:n-1];
      const d=Math.max(1e-9,t[i+1]-t[i]);
      const a=Math.max(1e-9,t[i+1]-t[i-1]),b=Math.max(1e-9,t[i+2]-t[i]);
      /* Hermite：c1 = p1 + (Δ/3)·dp/dt；端点用单侧差分（等价 (p2-p1)/3） */
      const c1x=(i===0)?(p2.x-p1.x)/3:(p2.x-p0.x)/a*d/3;
      const c1y=(i===0)?(p2.y-p1.y)/3:(p2.y-p0.y)/a*d/3;
      const c2x=(i===n-2)?(p2.x-p1.x)/3:(p3.x-p1.x)/b*d/3;
      const c2y=(i===n-2)?(p2.y-p1.y)/3:(p3.y-p1.y)/b*d/3;
      out.push(["C",p1.x+c1x,p1.y+c1y,p2.x-c2x,p2.y-c2y,p2.x,p2.y]);
    }
  }

  /* 半圆端帽（解析圆弧 → 两段三次贝塞尔，k=4/3·tan(Δ/4)）。
     a0→a1 的扫掠方向必须与"环的前进方向"一致，否则多边形在端点自交、
     nonzero 填充会多出一块"瓣"——旧版端帽就是反向扫掠 + 均匀 CR，双重放大成疙瘩。 */
  function arcSegs(cx,cy,r,a0,a1,out){
    if(!(r>1e-6))return;
    const nSeg=2,dA=(a1-a0)/nSeg;
    const k=4/3*Math.tan(dA/4);
    let a=a0;
    for(let i=0;i<nSeg;i++){
      const b=a+dA;
      const c1x=cx+r*Math.cos(a)-k*r*Math.sin(a), c1y=cy+r*Math.sin(a)+k*r*Math.cos(a);
      const c2x=cx+r*Math.cos(b)+k*r*Math.sin(b), c2y=cy+r*Math.sin(b)-k*r*Math.cos(b);
      out.push(["C",c1x,c1y,c2x,c2y,cx+r*Math.cos(b),cy+r*Math.sin(b)]);
      a=b;
    }
  }

  /* 中线剖面（宽度 + 法向 + 曲率限幅）。
     两个调用方共用这一份：
       · outline()：先重采样到 ds（0.18~0.5px）再调它 → 贝塞尔环（2D 出图）
       · rows()：直接在原始采样点上调它 → 三角带的行（GPU 出图）
     sigWpts = 宽度平滑的 σ（单位：采样点个数）；kK = 曲率三点圆的跨距（同上）。
     ⚠ 这两个参数在两条路径上的换算方式不同（样点间距不同），
     但它们描述的都是「世界单位的σ ≈ sigC」，所以两边形状一致。 */
  function profile(c,base,opt,sigWpts,kK){
    const w=widthsOf(c,base,opt,sigWpts);
    const n=c.length;
    /* flatOut：直接写进调用方的 Float32Array（stride 5，N.x→+2 / N.y→+3 / HW→+4）。
       GPU 层每笔都要这份剖面，按对象分配 {x,y} 的话 10 万行就是 20 万个对象 ——
       实测占 rows() 的九成时间。2D 轮廓走默认分支（它本来就要 N/HW 两个数组）。 */
    const flat=opt&&opt.flatOut?opt.flatOut:null;
    const N=flat?null:new Array(n),HW=flat?null:new Array(n);
    const hwMin=Math.max(0.06,base*0.03);
    /* 曲率必须用【宽跨距】三点圆 + 中值滤波：
       相邻两点只隔 0.35px 时，二阶差分对 0.001px 级数值抖动就会算出 R≈3 的
       假急弯（实测把半边宽度裁掉 1.4px —— 其结果反而比不平滑更毛糙）。
       跨 1.2px 三点圆 + ±4 采样中值后，只有"真的比笔还弯"的尖角才会触发限幅。 */
    const Rs=new Float64Array(n),Rsm=new Float64Array(n);
    for(let i=0;i<n;i++){
      Rs[i]=Infinity;
      const i0=i-kK,i2=i+kK;
      if(i0>=0&&i2<n){
        const p0=c[i0],p1=c[i],p2=c[i2];
        const ax=p1.x-p0.x,ay=p1.y-p0.y,bx=p2.x-p1.x,by=p2.y-p1.y;
        const cxx=p2.x-p0.x,cyy=p2.y-p0.y;
        const L0=Math.sqrt(ax*ax+ay*ay),L1=Math.sqrt(bx*bx+by*by),L2=Math.sqrt(cxx*cxx+cyy*cyy);
        const cr=Math.abs(ax*by-ay*bx);
        if(cr>1e-9&&L0>1e-9&&L1>1e-9&&L2>1e-9)Rs[i]=L0*L1*L2/(2*cr);
      }
    }
    /* ±4 窗口中值：原地插入排序 9 个数，不分配、不调 Array.sort（带比较器的 sort
       在这条路径上被调 10.6 万次，占 rows() 一半以上）。
       窗口在两端只有 1~9 个元素，取"可用个数的中位"——与旧实现的 win[win.length>>1] 等价。 */
    const win=new Float64Array(9);
    for(let i=0;i<n;i++){
      let k=0;
      for(let j=-4;j<=4;j++){
        const idx=i+j;
        if(idx<0||idx>=n)continue;
        const v=Rs[idx];
        let t=k++;
        while(t>0&&win[t-1]>v){win[t]=win[t-1];t--;}
        win[t]=v;
      }
      Rsm[i]=win[k>>1];
    }
    /* ===== 1.4.80：曲率限幅必须【连续】，不能是个开关 =====
       用户报「荧光笔画的线条和鱼骨一样一凹一凸」。
       病根就是这里：旧写法逐点判 `R<hw*0.6` 就【直接赋值】 `hw=R*0.8`。
       手写抖动让相邻点的曲率半径在阈值两侧来回跳 —— 过阈值的那一点半边宽被
       一步砍到 0.8R，下一个点又跳回来，于是同一条笔画上出现一串"收一下、放一下"
       的凹口，视觉上就是一根根鱼刺（实测 hlWidth=3、抖动 3px：半宽从 10.67
       一步掉到 4.10，等于荧光笔中间夹了细笔）。
       细笔为什么不显：hw 只有 0.6~3px，触发要 R<1.8px（等于笔尖打尖角），基本碰
       不上；荧光笔 `base=width*6`（见 resolveFlags），hw 9px，R<5.4px 就触发 ——
       所以只有荧光笔花，钢笔不花。
       修法两条：
         ① 改成【连续过渡】：R 从 0.6hw 掉到 0.2hw 的过程中，半宽从 hw 线性收到
            0.5hw。阈值附近两侧的值几乎相等 ⇒ 逐点抖动不再产生凹口。
         ② 【最多收一半】：再怎么尖也不该把荧光笔收成细笔。轮廓真折进去没关系 ——
            整条环走 nonzero 填充（见 drawStroke），自交只会填实，不会留洞或飞刺。 */
    for(let i=0;i<n;i++){
      const a=c[i>0?i-1:i],b=c[i<n-1?i+1:i];
      let tx=b.x-a.x,ty=b.y-a.y,len=Math.sqrt(tx*tx+ty*ty);
      if(len<1e-9){tx=1;ty=0;len=1;}
      let hw=w[i]/2;
      const R=Rsm[i];
      if(isFinite(R)&&R<hw*0.6){
        const t=Math.min(1,Math.max(0,(hw*0.6-R)/(hw*0.4)));
        hw=hw*(1-0.5*t);
      }
      if(!(hw>hwMin))hw=hwMin;
      if(flat){
        const o=i*5;
        flat[o+2]=-ty/len;flat[o+3]=tx/len;flat[o+4]=hw;
      }else{
        N[i]={x:-ty/len,y:tx/len};
        HW[i]=hw;
      }
    }
    return {w:w,N:N,HW:HW,flat:!!flat};
  }

  /* 生成闭合轮廓（世界坐标），返回三次贝塞尔段序列。
     返回 {segs:[["C",c1x,c1y,c2x,c2y,x,y]...], hw0, hw1}
     —— 全部是 bezierCurveTo，不再有直线段，放大后边缘是解析光滑曲线。 */
  function outline(points,opt){
    opt=opt||{};
    const base=Math.max(0.2,opt.width||3);
    /* ① 抽稀：只去掉零长/重复点（阈值远小于笔宽，不损失笔形） */
    const clean1=clean(points,Math.min(0.13,base*0.1));
    if(clean1.length<2)return null;
    /* ② 采样间距 ds：0.16×笔宽（0.18~0.5px）
       1.4.22：把「平滑网格」和「输出网格」分开。
       环点数 = 2×采样点数，直接决定 fill 的边表规模与建路径成本 —— 实测 1500 点
       笔画每帧要处理上万个环点，单帧 26.8ms（超过一只 vsync）→ 越写越黏。
       但轮廓精度只需弦高 ≤ 0.1px（AA 本身就有 1px 模糊）：dsOut=1.0 时 R=3px 的
       急弯弦高才 0.04px。所以平滑仍在小 ds 上做（保持 1.4.19 的平滑质量），
       平滑完成后再用一次线性重采样把顶点降下来。 */
    let ds=CLAMP(base*0.16,0.18,0.5);
    /* 顶点上限 6000：超长笔画按总长放大 ds（保持 O(n) 有界） */
    let total=0;
    for(let i=1;i<clean1.length;i++)total+=Math.hypot(clean1[i].x-clean1[i-1].x,clean1[i].y-clean1[i-1].y);
    if(total/ds>6000)ds=total/6000;
    /* ===== 不要再加"由调用方指定 ds"的入口（1.4.83 试过，已回退）=====
       曾加过 opt.ds，本意是让活笔尾部沿用前缀的网格。实测是伪优化：
       ① 前缀长度恒小于整条，粗化门槛 total>1200 几乎永不触发 → 传下来还是 0.18，
          与尾部默认值相同，空操作；
       ② 一旦触发（超长笔画），ds 变 0.5~1.0，而平滑核是 sigCP=max(1.6,sigC/ds)，
          粗网格上 sigma 只剩 0.8px —— 笔尖反而更抖。
       所以要动笔尖平滑，只能动 sigCP 的换算，不能动 ds。 */
    const s0=resample(clean1,ds);
    if(s0.length<2)return null;
    /* ③ 平滑核：由【领头窗口】的采样间距决定（1.4.88：不再用整条平均，见 leadSpacing） */
    const spacing=(opt&&opt.spacing>0)?opt.spacing:leadSpacing(clean1);
    /* 1.4.85：绝对下限 0.6/1.2 只在"1x 书写、间距≈2px"时是保护，在【高倍书写】
       时变成过度平滑的枷锁：4x 下慢写的采样间距只有 0.3~0.5 世界px，
       按比例该给 σ≈0.4，却被夹到 0.6 —— 平滑量翻倍，转折被抹圆、钩子变钝
       （= 用户说的"放很大写字字形丑"）。抖动波长本身跟着间距一起缩，
       按比例平滑才是自洽的，所以下限降到 0.30/0.80（≈ 采样间距的一半）。 */
    const _sg=sgOv();
    let sigC=CLAMP(spacing*_sg[0],0.30,2.6);
    let sigW=CLAMP(spacing*_sg[1],0.80,5.6);
    /* 平滑核不能超过笔画自身的尺度（很短的笔画不能被抹平） */
    const limit=total*0.12;
    if(sigC>limit)sigC=limit;
    if(sigW>limit*1.6)sigW=limit*1.6;
    /* 平滑核换算成"采样点"单位；下限 1.6 点是硬约束：
       ds 由笔宽决定（0.18~0.5px），而抖动的空间波长与笔宽无关 —— 只按
       sigC/ds 算，细笔（ds=0.18）会得到 3~13 点的强平滑，粗笔/长笔画
       （ds=0.5，被顶点上限放大过）却只剩 1.1 点，Nyquist 噪声漏掉 15%，
       于是"同一个人、同一支笔，写大字毛糙写小字反而干净"。 */
    const sigCP=Math.max(1.6,sigC/ds);
    const c0=sigC>0.05?gauss1d(s0,sigCP,true):s0;
    /* ③ 输出前降顶点（1.4.22）：平滑已完成，这里只把"同一条光滑曲线"用更少的点描述。
       粗化后的点是重新线性插值得到的，位置不会偏离细网格超过 dsOut²/(8R) ≤ 0.04px。
       宽度在粗网格上算（平滑核按新间距换算，下限 2.4 点保证不因粗网格而变钝）。 */
    let c=c0;
    const dsOut=Math.max(ds,CLAMP(base*0.4,0.5,1.0));
    /* 只对【长笔画】粗化（弧长 > 1200 世界 px，约等于写了 20 个字）：短笔画顶点本来
       就不多，粗化省不下什么，反而会让"环点二阶差分"这类按点密度量的平滑指标变差。
       长笔画才是"每帧重画整条"的成本来源（实测 3300px、上万环点 → 单帧 26.8ms）。 */
    if(dsOut>ds*1.2&&total>1200){
      c=resample(c0,dsOut);
      ds=dsOut;
    }
    const n=c.length;
    if(n<2)return null;
    /* ④ 宽度（在中值+高斯+梯度限幅之后再做末端渐细） */
    /* ④⑤ 宽度剖面 + 法向 + 曲率限幅：全部走 profile()。
       GPU 层要用「同一份中线 + 同一份宽度」去生成无重叠的三角带，
       两侧必须是同一个函数（一度写了两份口径 → 84ms 事故）。 */
    const pf=profile(c,base,opt,Math.max(2.4,sigW/ds),Math.max(1,Math.min(10,Math.round(1.2/ds))));
    const w=pf.w,N=pf.N,HW=pf.HW;
    /* 轮廓环 = 左边界（正向）→ 尾半圆帽 → 右边界（反向）→ 头半圆帽。
       1.4.79：端帽改成解析圆弧，并且【扫掠方向与环的前进方向一致】。
       旧实现是"铺 9 个采样点 + 反向扫掠，交给均匀 Catmull-Rom"：
         · 反向扫掠让端点在多边形里自交，nonzero 填充多出一块瓣；
         · 细笔/渐细末端的 9 个帽子点只隔 0.1px，而体部点距 0.5~1px，
           均匀 CR 按索引差分会给出 5~10 倍弦长的控制杆。
       两者叠加就是用户截图里笔画两头那些"疙瘩 / 小钩 / 细刺"。
       法向 N = (-ty,tx)（切线 +90°）；端点处左边界在 ang+90°、右边界在 ang-90°，
       所以尾帽从 ang+90° 扫到 ang-90°（经 ang，即正前方），头帽从 ang-90° 扫到
       ang-270°（经 ang+180°，即正后方）—— 两段都是 -180°，与边界同向。 */
    const Lft=new Array(n),Rgt=new Array(n);
    for(let i=0;i<n;i++){
      Lft[i]={x:c[i].x+N[i].x*HW[i],y:c[i].y+N[i].y*HW[i]};
      Rgt[i]={x:c[i].x-N[i].x*HW[i],y:c[i].y-N[i].y*HW[i]};
    }
    const segs=[["M",Lft[0].x,Lft[0].y]];
    polySegs(Lft,segs);
    { const p0=c[n-1],p1=c[n-2]||c[n-1],ang=Math.atan2(p0.y-p1.y,p0.x-p1.x);
      arcSegs(p0.x,p0.y,HW[n-1],ang+Math.PI/2,ang-Math.PI/2,segs); }
    polySegs(Rgt.reverse(),segs);
    { const p0=c[0],p1=c[1]||c[0],ang=Math.atan2(p0.y-p1.y,p0.x-p1.x);
      arcSegs(p0.x,p0.y,HW[0],ang-Math.PI/2,ang-Math.PI*1.5,segs); }
    return {segs:segs,hw0:w[0],hw1:w[n-1]};
  }

  /* 行几何（GPU 层用）：中线点 + 单位法向 + 半宽，stride=5。
     ------------------------------------------------------------------
     为什么要它：GPU 之前用【每个采样点一个圆盘】近似墨迹，两个致命问题
       ① 点距 > 2r 时圆盘之间留缝 → 笔画变成"一串小点"（细笔尤其明显）；
       ② 点距 < r 时相邻圆盘覆盖率叠加（0.5 over 0.5 = 0.75）→ 边缘饱和成
          硬过渡 → 锯齿。且这两个问题都随点距变化，任何缩放倍率下都在。
     正解是把相邻点连成**没有重叠的三角带（ribbon）**，覆盖率由"到真边界的
     距离"解析算出。三角带的行就是这个函数返回的东西。

     为什么不复用 outline()：它会把点重采样到 ds=0.18~0.5px，点数膨胀 3~6 倍，
     再用贝塞尔段建上千个小数组 —— 真实板（2953 笔 / 15.7 万点）实测
     730.3ms、92 万个环点。稳态每笔都要重建，根本用不起。
     这里只在**原始采样点**上做同一套剖面：37.7ms / 10.6 万行（同一台机器）。
     形状与 outline 的差别只剩"采样密度"（曲线本身就是同一条），实测亚像素。 */
  function rows(points,opt){
    opt=opt||{};
    const base=Math.max(0.2,opt.width||3);
    const cl=clean(points,Math.min(0.13,base*0.1));
    if(cl.length<2)return null;
    let total=0;
    for(let i=1;i<cl.length;i++)total+=Math.hypot(cl[i].x-cl[i-1].x,cl[i].y-cl[i-1].y);
    /* 1.4.88：与 outline 同口径 —— 只看领头窗口，不看整条（否则活笔每帧都在改形）。 */
    const spacing=(opt&&opt.spacing>0)?opt.spacing:leadSpacing(cl);
    /* 1.4.85：绝对下限 0.6/1.2 只在"1x 书写、间距≈2px"时是保护，在【高倍书写】
       时变成过度平滑的枷锁：4x 下慢写的采样间距只有 0.3~0.5 世界px，
       按比例该给 σ≈0.4，却被夹到 0.6 —— 平滑量翻倍，转折被抹圆、钩子变钝
       （= 用户说的"放很大写字字形丑"）。抖动波长本身跟着间距一起缩，
       按比例平滑才是自洽的，所以下限降到 0.30/0.80（≈ 采样间距的一半）。 */
    const _sg=sgOv();
    let sigC=CLAMP(spacing*_sg[0],0.30,2.6);
    let sigW=CLAMP(spacing*_sg[1],0.80,5.6);
    const limit=total*0.12;
    if(sigC>limit)sigC=limit;
    if(sigW>limit*1.6)sigW=limit*1.6;
    /* σ 换成"采样点个数"：outline 的网格是 ds（0.18~0.5px），这里网格是原始
       间距（约 2px）。同一个 sigC 换算出来差 4 倍左右，所以两条路径的 σ 必须
       各自按自己的网格算 —— 只把 ds 换成 spacing 就行。
       ⚠ 下限不能沿用 outline 的 1.6 点：原始间距下 1.6 点 = 3px 的 σ，
       会把笔画明显抹圆（实测笔锋消失）。这里下限 0.8 点。 */
    let sp=sigC/spacing;
    if(sp<0.8)sp=0.8;
    const c=sigC>0.05?gauss1d(cl,sp,true):cl;
    const n=c.length;
    if(n<2)return null;
    const kK=Math.max(1,Math.min(10,Math.round(1.2/spacing)));
    /* 宽度平滑同样换算（outline 用 max(2.4, sigW/ds)） */
    let swp=sigW/spacing;
    if(swp<1.0)swp=1.0;
    /* 直接生成"行"数组：profile 把法向与半宽写进 m 的第 2/3/4 列，
       省掉每个点一组 {x,y} 对象（10 万行 = 20 万个对象，占九成耗时）。 */
    const m=new Float32Array(n*5);
    for(let i=0;i<n;i++){const o=i*5;m[o]=c[i].x;m[o+1]=c[i].y;}
    const pf=profile(c,base,{width:opt.width,pressure:opt.pressure,taper:opt.taper,wmin:opt.wmin,tip:opt.tip,flatOut:m},swp,kK);
    void pf;
    return {m:m,n:n,base:base};
  }

  /* 渲染标志解析（2026-11-01）：
     压力 / 锥化 / 高亮倍数 —— 决定一条笔画的实际几何。
     对象级覆盖 inkPressure / inkTaper 用于「导出 SVG → 再导入」回环：
     导入端必须复现【导出端当时】的实际渲染参数，不能受导入方全局开关
     （S.pressureOn / S.taperOn）影响，否则会出现"导进来就变粗 / 压感丢了"。 */
  /* ===== 1.4.84：墨迹的光栅化宽度下限（只影响渲染，不改笔宽数据）=====
     屏幕 DPI 只有 1~1.1 时，最细的笔（1.2 世界px）落到设备上只有 ~1.3px。
     这个尺寸下 Canvas 的解析 AA 会让【同一条笔画】在不同位置呈现两种截然不同的样子：
       中心落在像素正中 → 1 行 100% 覆盖（很黑、看着 1px 粗）
       中心落在像素交界 → 2 行各 ~55%（很淡、看着 2px 粗）
     笔迹的总墨量不变（所以 strokeProfile 量出来的宽度 CV 只有 0.042），
     但"峰值墨度"在 55%~100% 之间来回跳 —— 肉眼读到的就是"有的地方虚、有的地方深"，
     也就是用户说的「字不均匀 / 丑」。实测真实板 1:1 导出：一条几乎笔直的横笔，
     列墨量 297 恒定、峰值墨度却在 250 / 130+130 之间跳，肉眼就是"一段实一段虚"。
     数学上：宽度 w<2 设备px 时，最坏相位的峰值 = w/2；只有 w>=2 峰值才恒为 1。
     官方 Whiteboard 的最细笔在 100% DPI 下正是 2 设备px。
     ⇒ 渲染宽度下限 = 2 设备px。粗笔（>=2 设备px）完全不受影响。
     回滚：window.__RINK_MIN_DEV=0。 */
  /* ===== 1.4.85：下限从"整条 base"改成"逐点宽度"，并且按 zoom 折算 =====
     1.4.84 的写法是 rbase = max(base, 2/dpr) 然后整条乘压力倍率 ——
     它用 dpr 而不是 dpr×zoom，等于假设 zoom 恒为 1。用户实际【放很大写字】，
     4x 下笔画被无谓加粗 51%（8.0 vs 5.3 设备px），笔画粘连、笔锋被抹平。
     现在下限的值 = 2/(dpr×zoom)，交给 widthsOf 逐点钳（见那里的长注释）；
     笔身最细处本来就够 2 设备px 时直接置 0，几何与无下限逐字节一致。
     zoom 量化到 √2 档：放大路径上 wmin 恒为 0（不重算），只有缩到 <1.5x
     的区间才会随缩放换档，且每档只影响 wmin 真正生效的那些细笔。 */
  /* ===== 1.4.94：下限改成【连续值】，并且 100% 以下钉住 =====
     1.4.85~1.4.93 是 wmin = 2/(dpr×zoomQ)，zoomQ 量化到 √2 档。用户报
     「缩放时笔迹一会粗一会细，且卡顿明显，不像之前很丝滑」。两个都是这个量化造成的：
       · 粗细跳：√2 档内 wmin 不变，而画面是按 zoom 等比放大的 → 细笔的设备宽度在
         档内从 1.4px 长到 2.0px，跨档瞬间掉回 1.4px。连续缩放就是一路"长粗→跳细"。
       · 卡：跨档时 wmin 变了 ⇒ cached() 的几何键变了 ⇒ 整屏细笔重算轮廓
         （实测 2800 笔的板，一次缩放收尾 461ms，其中 246 次轮廓重建约 250ms）。
     现在：
       ① zoom ≤ 1 时 wmin 恒为 2/dpr（= 100% 时的值）→ 这一整段【几何与 zoom 无关】：
          缩小时画面就是 100% 的等比缩略（正确的手感），既不跳粗细也不重算几何。
          代价：缩到 50% 时细笔只剩 1 设备px，会比 1.4.93 看着细一点 —— 这是
          "等比缩小"本来的样子，而 1.4.93 那个"越缩越粗"才是错的。
       ② zoom > 1 时 wmin = 2/(dpr×zoom) 连续取值，不再量化：细笔的设备宽度恒为
          2px，跨任何倍率都不跳；高倍（4x）下阈值远小于笔宽 ⇒ 一条都不触发，
          与"无下限"逐字节一致（1.4.85 的结论不变）。
       ③ 几何键用 15% 的对数网格（见 cached），让 ±7% 的 wmin 变化复用同一份轮廓。
     回滚：window.__RINK_MIN_DEV=0；window.__RINK_ZOOMQ=1 退回 1.4.93 的 √2 档。 */
  /* ===== 1.4.102：下限目标从 2 设备px 收到 1 设备px =====
     用户报「缩放倍率 200 多的时候和 150 左右的时候，显示的线条粗细都不一样，
     我偏爱 200 多倍率时的粗细，粗细都要一样」。
     实测（`_audit/_probe-linewidth.js`，六种笔宽 × 九个倍率，按覆盖率积分量亚像素厚度，
     再除以 zoom 得"归一化粗细"，它本应恒等于笔宽）：
       笔宽 5 / 3 / 2 / 1.5 → 归一化 4.98~5.02 / 2.92~3.08 / 1.95~2.08 / 1.48~1.54（一致）
       笔宽 1.0            → zoom1.2:1.66  1.5:1.33  1.8:1.11  2.0+:1.00  ← 不一致
       笔宽 0.8            → zoom1.2:1.66  1.5:1.33  1.8:1.11  2.0+:0.81  ← 不一致
     根因就是这条下限：wmin=2/(dpr·zoom) 在 zoom<2 时把细笔抬到恒 2 设备px（相对内容变粗
     11%~67%），而 zoom≥2 时 base·1>=wmin 使 wmin 归 0、恢复真实笔宽 ⇒ 用户看到的
     「200 多的粗细」才是对的，150 的粗细是被抬出来的。
     改成 1.25 设备px（不是 1.0，见下）：设备宽 ≥1.25px 时**完全不介入**，
     严格按 base·zoom 等比 —— 归一化粗细跨倍率恒等于笔宽；只有真的会丢像素的
     极细笔（<1.25 设备px）才兜到 1.25。
     为什么不取 1.0：数学上 w<2 时最坏相位的峰值墨度 = w/2，1.0px 的线最差只有 0.5
     ⇒ 93 那条「一段实一段虚」会在极细笔上原样复现（实测 check-inkmin ② 从 0.93 掉到 0.50）。
     取 1.25 时最差 0.625，配合"正文笔宽根本不触发"已经够用；再往上抬就会重新破坏等比。
     代价（如实记录）：base<1.25 的极细笔在低倍率仍有轻微浓淡起伏 —— 这是
     「1.3px 的线不可能既保持 1.3px 又保证峰值 1.0」的物理限制，官方 Whiteboard 的做法是
     干脆把最细笔设计成 2 设备px（所以它没有这个问题）。
     回滚：window.__RINK_MIN_DEV=2。 */
  /* ===== 1.4.104：下限目标回到 2 设备px（推翻 1.4.102 的 1.25）=====
     1.4.102 为了"150% 与 220% 归一化一致"把它收到了 1.25，用户随后报
     「这个太细了，比之前说的粗细并不一致」—— 如实记录这一轮做错的地方：
     归一化一致是【数学】上的正确，但用户看的是【屏幕上的视觉重量】，
     1.25px 的 AA 线在低倍率下会明显发虚/发淡，主观上就是"变细了"。
     实测（`_audit/_probe-thick-md.js`，dpr1.5，笔宽 1.5/3）：
       md 1.25 与 md 2.0 在 zoom≥1 且 base≥1.33 时【完全同值】（wmin 不介入）；
       只有 base·dpr·zoom < md 的细笔才被区别对待 —— 而用户用的正是这一档。
     ⇒ 回到 2.0：这是 1.4.101 的观感，也是用户说"之前那个粗细"的那一版。
     代价（保留 1.4.94 的成果）：zoom<2 时细笔会被抬粗，归一化不再恒等于笔宽；
     这是"细笔在低倍率下必须够黑"的取舍，不再追求 150%/220% 的数值相等。
     回滚：window.__RINK_MIN_DEV=1.25。 */
  const RINK_MIN_DEV=2.0;
  /* ===== 1.4.107：100% 以下的下限必须随倍率【更快】衰减 =====
     用户报：「小倍率下看高倍率下画的线条显示异常粗。」
     实测（`build/verify/_probe-lowzoomthick.js`，五条线 width=1/1.5/2.6/5/8，
     dpr=1，读屏幕主画布的覆盖率积分；norm = 设备厚/zoom，本应恒等于 width）：
       z=0.20：w=1 → dev 0.5（应 0.20，norm 2.49）  w=1.5 → 0.5（应 0.30）  w=2.6 → 0.5 ✓
       z=0.35：w=1 → dev 0.75（应 0.35，norm 2.14） w=1.5 → 0.5（应 0.53）  w=2.6 → 1.0 ✓
       z=0.50：w=1 → dev 1.0（应 0.50，norm 2.00）
     根因是 1.4.94 那条 `zoomRef = max(1,z)`：zoom<1 时 wmin 恒为 2/dpr（世界单位），
     于是**细笔的世界宽度被永久抬到 2**（width=1 的笔在小倍率下变成"2 世界宽"的笔），
     屏幕上就是 2 倍粗。粗笔（base≥wmin）不受影响 —— 所以只有细笔失真，
     一块板上"细线突然和粗线一样粗"，用户读成"异常粗"。
     1.4.94 的动机是"zoom≤1 整段几何与 zoom 无关 ⇒ 缩小不重算轮廓"。这条优化保留不住了：
     要让细笔在小倍率下按比例变细，wmin 就必须随 z 变。
     新口径：**设备下限 = md·min(1,z)³** ⇒ wmin = md·z²/dpr（z<1），
     几何键的 15% 对数网格（见 cached）会把重算摊到每 15% 一档，不是每帧。
       z=0.50 → 下限 0.13 设备px（w=1 应 0.50 ⇒ 不抬）
       z=0.20 → 下限 0.02 设备px（完全不抬）
       z=0.75 → 下限 0.84 设备px（w=1 应 0.75 ⇒ 抬 12%）
       z=0.90 → 下限 1.46 设备px（w=1 应 0.90 ⇒ 抬 62%，两者都 <1.5px，肉眼分不出）
     z≥1 完全不变（仍是 md/(dpr·z)，设备恒 2px —— 1.4.104 定下、用户认可的那一档）。
     回滚：window.__RINK_MIN_DEV=1.25（= 1.4.102 的归一化口径）；
           或 window.__RINK_ZOOMQ=1（退回 1.4.93 的 √2 档量化）。
     为什么不用"直接置 0"：z 在 0.75~0.95 这一段（用户会当作"略微缩小"来看）如果完全
     没有下限，最细笔会掉到 0.75~0.9 设备px、峰值墨度只有 0.4~0.45，读起来是"发灰"；
     三次方衰减刚好在这一段留一点兜底，又不会把它抬到 1.5px 以上。 */
  function zoomRef(){
    /* 1.4.108 起【已不参与屏幕渲染】—— 只在 `__RINK_ZOOMWMIN=1` 回滚开关里用到。
       保留它是因为 check-inkmin / check-lowzoomwidth 拿它做对照，能证明"随 zoom 变"
       这条口径确实会跳粗细。 */
    let z=1;
    try{ if(typeof S!=="undefined"&&S&&S.zoom>0)z=S.zoom; }catch(e){}
    /* 对照/回滚开关：`window.__RINK_LOWREF=1` 恢复 1.4.106 的旧口径（zoom<1 一律按 100% 算）。
       `check-lowzoomwidth` 拿它证明"小倍率变粗"这个判据测得到东西。 */
    if(typeof window!=="undefined"&&window.__RINK_LOWREF)return Math.max(1,z);
    if(typeof window!=="undefined"&&window.__RINK_ZOOMQ)
      return Math.pow(2,Math.round(Math.log2(z)*2)/2);
    return z>=1?z:1/(z*z);
  }
  /* ===== 1.4.108：屏幕下限必须【与 zoom 无关】=====
     用户 1.4.107 报「虽然不会突然跳了，但线条粗细老是突然变，缩放/拖拽/橡皮擦时都会」。
     逐档实测（`build/verify/_probe-widthsteady.js`，dpr1.5，连续缩放 1.00→2.60）：
       width=1.2 的归一化厚度（应恒 1.2）：1.333 / 1.212 / 1.251 / 1.154 / 1.191 / 1.112
       / 1.252 / 1.178 / 1.113 / 1.230 / 1.169 / 1.270 …… —— 在 ±13% 之间来回跳
       几何键只有 3 种取值（w2t0 / w1t0 / w0t1），跳变全部发生在"跨格"与"下限退出"那一点
       （z=1.0~1.15 段宽度被钉成恒 2 设备px，跨过阈值后突然开始跟随倍率）。
     这不是"某个倍率的取值不对"，是**下限本身是 zoom 的函数**：任何时刻只要
     "当前 zoom" ≠ "画缓存时的 zoom"（拖拽中、擦除局部重绘、分带细化、GL 层重建），
     同一屏幕就会并存两种粗细。量化网格只是把它变成台阶，取消量化也只会变成连续漂移。
     ⇒ 唯一严格解：wmin 与 zoom 解耦，取固定世界值。
     取值 = `md/(2·dpr)`，正好等于 `expWmin(2)`（导出口径）——
       ① 这就是 200% 屏幕上"用户认可的那一档"：z=2 时设备厚度 md=2px；
       ② 全世界坐标固定 ⇒ 几何与 zoom 完全无关：缩放不再重建任何轮廓（顺带更快），
          拖拽/擦除/分带/GL 层永远拿到同一份几何 ⇒ **物理上不可能不一致**；
       ③ 设备厚度严∝ zoom（含被抬的最细笔），所以缩放全程等比，没有折点；
       ④ 屏幕与导出（PNG/PDF）天然逐字节同几何，"导出的和 200% 看到的一样"自动成立。
     代价：z=1 时最细笔从 2 设备px 变成 1 设备px（dpr1.5 下 1.8px），略淡一点 ——
     这是"等比"的必然，也是 1.4.102 想追、1.4.104 又推翻的那个方向；这次它不再有跳变。
     回滚：`window.__RINK_ZOOMWMIN=1`（恢复 1.4.107 的随倍率口径）。
     ⚠ 不要再引入任何"wmin 依赖 zoom"的写法（含量化档）——判据 `check-widthsteady`。 */
  function resolveFlags(o){
    const isHl=(o.opacity!=null&&o.opacity<0.8);
    const pressure=(o.inkPressure!=null)?!!o.inkPressure:(!!o.pressureMode&&S.pressureOn!==false);
    const taper=(o.inkTaper!=null)?!!o.inkTaper:(o.taperOn===false?false:(S.taperOn!==false));
    const base=Math.max(0.2,(o.width||3)*(isHl?6:1));
    const md=(typeof window!=="undefined"&&window.__RINK_MIN_DEV!=null)?+window.__RINK_MIN_DEV:RINK_MIN_DEV;
    const dpr=(typeof window!=="undefined"&&window.devicePixelRatio)||1;
    const expW=(typeof window!=="undefined"&&window._inkExpWmin>0)?+window._inkExpWmin:0;
    let wmin=0;
    if(expW>0)wmin=expW;                 /* 导出/打印：md/(dpr·2)，与屏幕同值（见上） */
    else if(md>0&&typeof window!=="undefined"&&window.__RINK_ZOOMWMIN)
      wmin=md/(dpr*zoomRef());           /* 回滚口径（1.4.107）：随倍率变，会跳粗细 */
    else if(md>0)wmin=md/(2*dpr);        /* 1.4.108：与 zoom 无关，见上面的长注释 */
    /* 导出/打印期间（_inkRaw）一律用真实笔宽 —— 只给 SVG：矢量图由查看器自己缩放，
       写死像素下限反而会让同一块板"1x 导出比 4x 导出细"。PNG/PDF 走 _inkExpWmin，
       因为位图是给"看"的，笔迹必须与屏幕上看到的一致（用户 1.4.94 报"导出很细很淡"）。 */
    if(typeof window!=="undefined"&&window._inkRaw)wmin=0;
    /* 笔身最细处已经够下限 → 这条笔画完全不触发。
       必须置 0（而不是留一个极小值）：几何要与"没有下限"逐字节一致，
       缓存键里也就不该出现 zoom —— 否则缩放会把整板墨迹缓存打穿。 */
    if(wmin>0&&base*(pressure?P_LO:1)>=wmin)wmin=0;
    /* rbase 只留给兼容读法（= 这条笔画渲染时的"基准宽度"）
       hw  = 这条笔画【最宽能到多少】的半宽（世界单位），擦除口径统一用它：
             上界 = max(base·P_HI, wmin)/2（锥化/曲率限幅只会更窄，取上界是保守的）。
       tip = 1 表示"最细的那一段也有 ≥2 设备px 去表现形状"⇒ 锥化可以按真实笔锋画；
             0 表示只是 2px 的细线，锥化只会表现为发虚（沿用 1.4.83 的收敛）。
             等价于 wmin 是否触发，但单测里可以显式指定（不传 = 1.4.83 旧口径）。
             1.4.94：导出时下限虽然生效，但输出图的像素足够表现笔锋（下限≥2 图像px）
             ⇒ tip 仍为 1，导出的墨迹不会因为下限而丢笔锋。 */
    const wTop=Math.max(base*(pressure?P_HI:1),wmin);
    const tip=(wmin>0&&expW>0)?1:(wmin>0?0:1);
    return{isHl,pressure,taper:taper&&!isHl,base,wmin,hw:wTop/2,tip,rbase:Math.max(base,wmin)};
  }

  /* 带缓存：世界坐标几何只跟采样点/宽度/锥化有关，与缩放无关。
     1.4.36：除对象自身缓存外再加一层【全局 LRU】。
     原因：撤销/重做、从存档/历史快照回来的对象没有 _inkOl（快照会剥 _ 前缀字段），
     几何明明一模一样却要整板重算轮廓 —— 实测 1500 笔时 undo 777ms、导出 PNG 526ms，
     其中 outline+gauss1d+贝塞尔段 占 250ms 以上。几何只取决于 key，
     所以按 key 跨对象复用，撤销/导出直接命中。上限 1500 条，避免无限吃内存。 */
  const _LRU = new Map(), _LRU_MAX = 1500;
  /* ===== 1.4.193：导出口径与屏幕口径【分池】=====
     导出（_inkRaw / _inkExpWmin）与屏幕的 wmin 不同 ⇒ cached() 的几何键不同 ⇒
     同一批笔画在缓存里要存两份。两个后果：
      ① 3000 笔导出会往 1500 条的池子里灌 3000 条【导出几何】，把屏幕几何整批挤掉
         —— 导出完回屏 = 整板重算轮廓（实测导出后第一帧 1.2s）；
      ② 导出命中/新建时会把 o._inkOl/_inkKey 改写成导出几何，而屏幕下一帧的键对不上，
         会拿"导出宽度下限"的几何先画一帧（宽度略细），再被重算覆盖。
     现在：导出侧单独一池、且一律不回写对象缓存（对象缓存只代表屏幕口径）。
     两池上限分开算，互不驱逐；导出池稍大（导出是一次性批处理，留在池里最值钱）。 */
  const _LRUX = new Map(), _LRUX_MAX = 1200;
  function _isExpCtx(){
    return (typeof window !== "undefined") &&
           (window._inkRaw || (window._inkExpWmin > 0));
  }
  function cached(o){
    /* 缩放预览：拖手柄期间新坐标挂在 o.newPts 上（松手才写回 points，见 applyResize/pointerup）。
       旧实现只读 o.points → 拖动中墨迹原地不动，只有蓝框和遮罩在变，松手瞬间整条跳变。
       缓存键本来就带点数与首末点坐标，预览坐标不会和稳态缓存串。 */
    const src=(o.newPts&&o.newPts.length)?o.newPts:o.points;
    const pts=o.pred?src.concat(o.pred):src;
    if(!pts||pts.length<2)return null;
    const f=resolveFlags(o);
    /* 1.4.84：键里带渲染宽度口径 —— 它随 dpr / zoom档 / __RINK_MIN_DEV 变，
       不带就会在切换/换显示器/缩放换档后复用旧几何（= 宽度下限不生效）。
       1.4.85：下限不再是"整条 base"，而是逐点的 wmin；wmin=0（高倍/粗笔）时
       键里写固定的 "m0"，所以缩放不会让缓存失效。
       1.4.94：下限改成连续值后，如果把 wmin 原样写进键，缩放每变一点就整屏重算
       （用户报的"缩放卡"）。改为写【15% 的对数网格下标】w：同一格里 wmin 最多差 7.5%，
       折到设备上 ≤0.15px，肉眼不可见；跨格才重建（一次收尾只跨几格）。
       tip 也必须进键：导出时"下限生效但保留笔锋"（tip=1）与屏幕（tip=0）是两份几何。 */
    const wq=f.wmin>0?Math.round(Math.log(f.wmin)/Math.log(1.15)):0;
    const key=pts.length+"|"+(o.width||0)+"|"+(o.opacity==null?1:o.opacity)+"|"+
              (f.taper?1:0)+"|"+(o.pred?o.pred.length:0)+"|"+
              (pts[0].x.toFixed(2))+","+(pts[0].y.toFixed(2))+","+
              (pts[pts.length-1].x.toFixed(2))+","+(pts[pts.length-1].y.toFixed(2))+"|"+
              (f.pressure?1:0)+"|w"+wq+"t"+f.tip+"|o"+ovKey();
    if(o._inkOl&&o._inkKey===key)return o._inkOl;
    /* 导出上下文只查导出池；屏幕上下文只查屏幕池（键本身已含口径，不会串） */
    const exp=_isExpCtx();
    const pool=exp?_LRUX:_LRU;
    const other=exp?_LRU:_LRUX;
    const pmax=exp?_LRUX_MAX:_LRU_MAX;
    /* 键里已经编码了口径（wmin 网格 + tip），所以另一个池里同键的几何必然相同：
       允许【读穿】，但不往对面池写、也不动对面的 LRU 次序。
       典型收益：SVG 导出（_inkRaw ⇒ wmin=0, tip=1）与高倍屏（wmin=0, tip=1）同键，
       两边互相复用，不必各算一遍。 */
    let hit=pool.get(key);
    if(hit){
      if(!exp){o._inkOl=hit;o._inkKey=key;}
      pool.delete(key);pool.set(key,hit);
      return hit;
    }
    hit=other.get(key);
    if(hit){
      if(!exp){o._inkOl=hit;o._inkKey=key;}
      pool.set(key,hit);
      if(pool.size>pmax){const oldK=pool.keys().next().value;pool.delete(oldK);}
      return hit;
    }
    const ol=outline(pts,{
      width:f.base,             /* 真实笔宽（世界单位），不是渲染下限 —— 见 resolveFlags 注释 */
      wmin:f.wmin,              /* 设备像素下限（2/(dpr·zoom)），逐点钳在宽度剖面上 */
      tip:f.tip,                /* 宽度够不够表现笔锋（决定锥化深度） */
      pressure:f.pressure,
      taper:f.taper,
      cap:"round"
    });
    if(!exp){o._inkOl=ol;o._inkKey=key;}
    pool.set(key,ol);
    if(pool.size>pmax){const oldK=pool.keys().next().value;pool.delete(oldK);}
    return ol;
  }

  /* 导出用：一条笔画的【实际宽度剖面】（世界单位）。
     SVG 只能用单一 stroke-width 表达一条笔画，取中位数最接近"用户看到的粗细"，
     且不受末端锥化（只影响最后 18%）和压力抖动干扰。 */
  function strokeProfile(o){
    const pts=o.pred?o.points.concat(o.pred):o.points;
    if(!pts||pts.length<2)return null;
    const f=resolveFlags(o);
    const step=Math.max(0.35,f.base*0.45);
    const clean1=clean(pts,Math.min(step*0.6,0.6));
    if(clean1.length<2)return null;
    const s=densify(clean1,step);
    const w=widthsOf(s,f.base,{pressure:f.pressure,taper:f.taper},0);
    const arr=Array.prototype.slice.call(w).sort(function(a,b){return a-b;});
    const med=arr.length?arr[Math.floor(arr.length/2)]:f.base;
    let sum=0;for(let i=0;i<w.length;i++)sum+=w[i];
    return{w:w,med:med,avg:sum/Math.max(1,w.length),n:s.length,
           base:f.base,pressure:f.pressure,taper:f.taper,isHl:f.isHl};
  }

  /* 1.4.88：活笔要拿到与稳态【同一个】平滑尺度，才能真的冻结前缀。
     只扫开头一段（默认 240 点足以凑够 SIG_LEAD 个非零间隔），O(1) 与总点数无关。 */
  function spacingOf(points,width){
    if(!points||points.length<2)return 1;
    const base=Math.max(0.2,width||3);
    const head=points.length>241?points.slice(0,241):points;
    return leadSpacing(clean(head,Math.min(0.13,base*0.1)));
  }

  /* ===== 1.4.103：导出的宽度下限 = 【屏幕 200% 口径】=====
     用户报「导出的图片/SVG 是 150% 左右那种粗体字，不是我想要的 200% 左右显示的较细字体」。
     1.4.94 把导出下限定成 `max(2/dpr, 2/s)`（≈2 设备 px）—— 那是"100% 屏幕"口径，
     而屏幕上 zoom<2 时下限本来就会把细笔抬粗（用户偏爱的 200% 反而是【没有下限】的真实笔宽）。
     实测（`_audit/_probe-expcal.js`，笔宽 1.2 / dpr1.5 / PMAX0.878）：
       屏幕 100% 世界宽 1.333（设备 2.0px）   ← 上限生效，被抬粗
       屏幕 200% 世界宽 1.17 （设备 3.51px）  ← 真实笔宽
       PNG  s=1  世界宽 2.00                  ← 比 200% 粗 70%
       PNG  s=2  世界宽 1.00~1.33
     现在导出直接用「屏幕在 zoom=z 时的同一个表达式」：md/(dpr·max(1,z))。
     取 z=2 ⇒ 对正文笔宽 wmin 归 0（与 200% 屏幕逐字节同几何），
     极细笔仍按 200% 屏幕那样兜底 —— 导出与眼睛看到的【完全一致】。
     ⚠ 不要再乘"至少 2 图像 px"：那条会让低倍率导出整体变粗，正是用户这次报的现象。 */
  function expWmin(z){
    const md=(typeof window!=="undefined"&&window.__RINK_MIN_DEV!=null)?+window.__RINK_MIN_DEV:RINK_MIN_DEV;
    const dpr=(typeof window!=="undefined"&&window.devicePixelRatio)||1;
    if(!(md>0))return 0;
    return md/(dpr*Math.max(1,+z||2));
  }

  return {outline,rows,cached,clean,densify,resample,gauss1d,median5,resolveFlags,strokeProfile,spacingOf,leadSpacing,expWmin};
})();
if(typeof module!=="undefined"&&module.exports)module.exports=wbInk;
