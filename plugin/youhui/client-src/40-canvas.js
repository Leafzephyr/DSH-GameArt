/* 40 · 无限画布本体：画布样式表（yc-style）+ Canvas 组件。
      这是最大的一块；再拆要连「拖动不经过 React」那条路径一起想。 */
    const makeCanvas = function (React, rpc, call) {
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React

    const STAGES = [
      { id: 'draft', name: '草图区', color: '#f5a524' },
      { id: 'refine', name: '待优化', color: '#4d9fff' },
      { id: 'done', name: '完成区', color: '#3ddc97' },
    ]
    const STAGE_BY = Object.fromEntries(STAGES.map(s => [s.id, s]))

    const CSS = `
.yc-root{position:fixed;inset:0;z-index:90;background:#0a0b0d;overflow:hidden;
  font:13px/1.6 -apple-system,"Segoe UI","PingFang SC",sans-serif;
  color:var(--dsw-alias-label-primary,#e8e9ec)}
.yc-root.drag{cursor:grabbing}
/* 内嵌模式：不占全屏，填满父容器 */
.yc-root.emb{position:absolute;inset:0;z-index:auto;background:transparent;border-radius:8px}
.yc-root.emb .yc-foot{bottom:10px;padding:6px 9px;gap:5px;
  background:rgba(20,22,26,.92);border-radius:9px}
.yc-root.emb .yc-tip{display:none}
.yc-root.emb .yc-btn{padding:3px 8px !important;font-size:11px !important}
.yc-root.emb .yc-chip{font-size:10px;padding:2px 7px}
.yc-root.emb .yc-zoom{font-size:10.5px;min-width:36px}
.yc-canvas{position:absolute;inset:0;cursor:grab;
  background-image:radial-gradient(circle at 1px 1px,rgba(255,255,255,.06) 1px,transparent 0);
  background-size:24px 24px}
.yc-stage{position:absolute;left:0;top:0;transform-origin:0 0}
/* overflow 必须 visible：分组点/判定点/名字都放在卡片外，
   设成 hidden 会把它们裁掉。图片自己裁（.yc-node img 有 border-radius 继承）。 */
.yc-node{position:absolute;border-radius:8px;overflow:visible;cursor:move;
  border:1.5px solid rgba(255,255,255,.1);background:transparent;
  user-select:none;
  /* 提前告诉浏览器"这个元素会位移"：拖动时它就会被提升到独立图层，
     不用每帧重新布局。不加也能跑，但节点一多差别很明显。 */
  will-change:transform}
/* 分组 = 边框颜色（border-color 由 JS 按 stage 内联给）。
   零额外元素：边框本来就有，只是换了颜色。
   选中态加一圈外环，跟分组色并存 —— 不能只改 border-color，
   否则选中时分组色就看不见了。 */
.yc-node.sel{box-shadow:0 0 0 2px rgba(77,159,255,.85)}
.yc-node img{width:100%;height:100%;object-fit:contain;display:block;
  background:transparent;border-radius:7px;
  /* 默认拖动 = 移动图片。只有按住 Alt 拖动才会变成"把图发给对话框" ——
    日常调整布局是高频操作，不能被"拖出去"误伤。 */
  pointer-events:auto;-webkit-user-drag:none;cursor:move}
/* ══ 结果叠（一次出多张：MJ 一次 4 张）══
  主图后面是**底下几张的真实画面**，整齐地一层层往右下错开（不转、不动、没有动画）：
  像把一摞相片码齐了，被上面那张压住只露出右下一条边 —— 比单张图多出这几道
  错开的边，一眼能认出来是「一叠」。
   右上角角标写张数。点角标在画布里展开看全部；点一张设为首图 —— 首图就是
   叠在最上面露出来的那张（node.assetId 就是它，连线/当参考图都用它）。 */
.yc-stack-peek{position:absolute;inset:0;border-radius:8px;overflow:hidden;
  pointer-events:none}
.yc-stack-peek img{width:100%;height:100%;object-fit:contain;display:block;
  pointer-events:none;border-radius:7px;filter:brightness(.7) saturate(.85)}
.yc-stack-peek.d1{transform:translate(5px,5px)}
.yc-stack-peek.d2{transform:translate(10px,10px)}
.yc-stack-peek.d2 img{filter:brightness(.6) saturate(.8)}
.yc-stack-peek.d3{transform:translate(15px,15px)}
.yc-stack-peek.d3 img{filter:brightness(.5) saturate(.75)}
.yc-stack-badge{position:absolute;top:5px;right:5px;z-index:3;display:flex;align-items:center;
  gap:4px;font:inherit;font-size:10.5px;line-height:1.5;padding:2px 7px 2px 6px;border-radius:11px;
  cursor:pointer;background:rgba(14,16,20,.86);color:#e8e9ec;
  border:1px solid rgba(255,255,255,.32);box-shadow:0 2px 8px rgba(0,0,0,.45)}
.yc-stack-badge:hover{background:rgba(30,34,42,.96);border-color:rgba(255,255,255,.6)}
.yc-stack-badge .ic{font-size:9px;letter-spacing:-1px;opacity:.85}
.yc-stack-badge.on{border-color:#f2b954;color:#f2b954}
/* 展开态：直接铺在画布坐标系里（在 .yc-stage 内）——不是弹窗，跟着画布平移/缩放，
   滚轮放大照样能看细节。2 列网格，在主卡的右边。 */
.yc-stack-tile{position:absolute;border-radius:8px;overflow:hidden;cursor:pointer;
  background:#14161a;border:1.5px solid rgba(255,255,255,.14);box-sizing:border-box;
  box-shadow:0 6px 18px rgba(0,0,0,.45)}
.yc-stack-tile:hover{border-color:rgba(255,255,255,.55)}
.yc-stack-tile.on{border-color:#f2b954;box-shadow:0 0 0 1px rgba(242,185,84,.6)}
.yc-stack-tile img{width:100%;height:100%;object-fit:contain;display:block;pointer-events:none}
.yc-stack-tile .tag{position:absolute;left:6px;top:6px;font-size:10px;line-height:1.6;
  padding:0 6px;border-radius:7px;background:rgba(242,185,84,.92);color:#1a1408;font-weight:600}
.yc-stack-tile .idx{position:absolute;right:6px;bottom:5px;font-size:9.5px;line-height:1.6;
  padding:0 5px;border-radius:6px;background:rgba(10,11,13,.6);color:#9aa3ad}
.yc-stack-cap{position:absolute;font-size:11px;line-height:1.6;color:#9aa3ad;
  white-space:nowrap;pointer-events:none;text-shadow:0 1px 2px rgba(0,0,0,.8)}
/* ══ 风格（Styles）卡片 + 悬停预览 ══ */
.yc-style-chip{display:flex;flex-direction:column;align-items:stretch;gap:0;padding:0;
  width:152px;flex:0 0 auto;border-radius:8px;overflow:hidden;cursor:pointer;
  background:#191c21;border:1.5px solid rgba(255,255,255,.12);
  font:inherit;color:#cfd4da;text-align:left;box-sizing:border-box}
.yc-style-chip img{width:100%;height:74px;object-fit:cover;display:block;pointer-events:none}
.yc-style-chip .nm{padding:4px 7px 5px;font-size:10.5px;line-height:1.5;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.yc-style-chip:hover{border-color:rgba(255,255,255,.5)}
.yc-style-chip.on{border-color:#f2b954;box-shadow:0 0 0 1px rgba(242,185,84,.55)}
.yc-style-chip.on .nm{color:#f2b954}
.yc-style-pop{background:#14161a;border:1px solid rgba(255,255,255,.16);border-radius:12px;
  box-shadow:0 20px 60px rgba(0,0,0,.72);overflow:hidden;pointer-events:auto;
  display:flex;flex-direction:column;box-sizing:border-box}
.yc-style-pop .hd{display:flex;align-items:center;gap:8px;padding:8px 11px;
  border-bottom:1px solid rgba(255,255,255,.08);font-size:11.5px;color:#e8e9ec}
.yc-style-pop .hd b{font-weight:600}
.yc-style-pop .hd .tag{font-size:9px;padding:0 6px;border-radius:7px;
  background:rgba(242,185,84,.16);color:#f2b954}
.yc-style-pop .ref{display:block;width:100%;max-height:240px;object-fit:contain;background:#0d0e10}
.yc-style-pop .meta{padding:7px 11px 0;font-size:10px;color:#9aa3ad;line-height:1.6}
.yc-style-pop .meta code{font-family:Consolas,Menlo,monospace;font-size:10px;color:#cfd4da}
.yc-style-pop .meta.prow{display:flex;align-items:center;gap:6px;padding-bottom:2px}
.yc-style-copy{font:inherit;font-size:10px;line-height:1.6;padding:1px 9px;border-radius:6px;
  cursor:pointer;background:rgba(255,255,255,.06);color:#cfd4da;
  border:1px solid rgba(255,255,255,.18)}
.yc-style-copy:hover{background:rgba(255,255,255,.12);border-color:rgba(255,255,255,.4)}
.yc-style-copy.on{color:#f2b954;border-color:rgba(242,185,84,.6);background:rgba(242,185,84,.12)}
.yc-style-pop .hint{padding:5px 11px 9px;font-size:9.5px;color:#5f666f}
/* 风格编辑：✎ 小按钮（悬停显形）+ 新建按钮 + 编辑框 + 素材库选图 */
.yc-style-chip{position:relative}
.yc-style-edit{position:absolute;right:3px;top:3px;display:none;align-items:center;justify-content:center;
  width:18px;height:18px;padding:0;border-radius:5px;cursor:pointer;font-size:10px;line-height:1;
  background:rgba(14,16,20,.86);color:#cfd4da;border:1px solid rgba(255,255,255,.25);z-index:2}
.yc-style-chip:hover .yc-style-edit{display:flex}
.yc-style-edit:hover{color:#fff;border-color:rgba(255,255,255,.6)}
.yc-style-new{font:inherit;font-size:9.5px;line-height:1.6;padding:0 6px;border-radius:6px;
  cursor:pointer;background:rgba(77,159,255,.14);color:#9cc8ff;border:1px solid rgba(77,159,255,.4);
  white-space:nowrap;flex:0 0 auto}
.yc-style-new:hover{background:rgba(77,159,255,.26)}
.yc-style-modal{position:fixed;inset:0;z-index:86;background:rgba(0,0,0,.72);
  display:grid;place-items:center;padding:20px;box-sizing:border-box}
.yc-style-picker{z-index:88}
.yc-style-dialog{width:min(520px,94vw);max-height:86vh;background:#14161a;border:1px solid rgba(255,255,255,.14);
  border-radius:12px;box-shadow:0 24px 80px rgba(0,0,0,.7);display:flex;flex-direction:column;overflow:hidden}
.yc-style-dialog .hd{display:flex;align-items:center;gap:8px;padding:10px 13px;
  border-bottom:1px solid rgba(255,255,255,.08);flex:0 0 auto}
.yc-style-dialog .hd b{font-size:12.5px;color:#e8e9ec}
.yc-style-dialog .hd .n{font-size:10px;color:#7d848e}
.yc-style-dialog .hd button{font:inherit;font-size:10.5px;padding:2px 9px;border-radius:6px;
  cursor:pointer;background:transparent;color:#8b9199;border:1px solid rgba(255,255,255,.14)}
.yc-style-dialog .bd{flex:1;min-height:0;overflow:auto;padding:4px 13px 10px}
.yc-style-dialog .bd .err{margin-top:8px;padding:6px 9px;border-radius:7px;font-size:10.5px;color:#ff9ca1;
  background:rgba(242,84,91,.08);border:1px solid rgba(242,84,91,.3);line-height:1.7}
.yc-style-dialog .bd .refs{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.yc-style-dialog .bd .refbox{position:relative;width:96px;height:60px;border-radius:6px;overflow:hidden;
  border:1px solid rgba(255,255,255,.14);background:#0d0e10}
.yc-style-dialog .bd .refbox img{width:100%;height:100%;object-fit:cover;display:block}
.yc-style-dialog .bd .refbox .rm{position:absolute;right:2px;top:2px;width:18px;height:18px;padding:0;
  border-radius:5px;cursor:pointer;font-size:11px;line-height:1;color:#fff;
  background:rgba(14,16,20,.8);border:1px solid rgba(255,255,255,.3)}
.yc-style-dialog .bd .refbox .rm:hover{background:rgba(242,84,91,.85);border-color:transparent}
.yc-style-dialog .bd .add{font:inherit;font-size:10.5px;padding:5px 10px;border-radius:6px;cursor:pointer;
  background:rgba(77,159,255,.14);color:#9cc8ff;border:1px dashed rgba(77,159,255,.45);white-space:nowrap}
.yc-style-dialog .ft{display:flex;align-items:center;gap:8px;padding:9px 13px;
  border-top:1px solid rgba(255,255,255,.08);flex:0 0 auto}
/* 功能插件面板：每个插件一张卡片；右上角是滑动开关 */
.yc-cap-cards{display:flex;flex-direction:column;gap:8px;padding:8px 0 2px}
.yc-cap-card{border:1px solid rgba(255,255,255,.09);border-radius:10px;background:rgba(255,255,255,.035);
  padding:10px 11px 11px;transition:border-color .15s,background .15s}
.yc-cap-card.on{border-color:rgba(77,159,255,.28);background:rgba(77,159,255,.055)}
.yc-cap-top{display:flex;align-items:center;gap:9px}
.yc-cap-ic{flex:0 0 auto;width:30px;height:30px;display:grid;place-items:center;border-radius:8px;
  background:rgba(255,255,255,.06);font-size:16px;line-height:1}
.yc-cap-card.off .yc-cap-ic{opacity:.55;filter:grayscale(.5)}
.yc-cap-tt{flex:1;min-width:0;display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.yc-cap-name{font-size:12.5px;font-weight:600;color:#e8e9ec}
.yc-cap-card.off .yc-cap-name{color:#9aa3ad}
.yc-cap-st{flex:0 0 auto;font-size:10px}
.yc-cap-st.on{color:#9cc8ff}
.yc-cap-st.off{color:#7d848e}
.yc-cap-desc{font-size:10.5px;color:#8b9199;line-height:1.65;margin-top:6px}
.yc-cap-card .capset{flex:0 0 auto;font:inherit;font-size:10.5px;padding:3px 9px;border-radius:12px;
  cursor:pointer;background:transparent;color:#9cc8ff;border:1px solid rgba(77,159,255,.4)}
.yc-cap-card .capset:hover{background:rgba(77,159,255,.14)}
/* 插件面板分页：功能插件 / 插件商店（第三方软件） */
.yc-cap-tabs{display:flex;gap:6px;padding:8px 13px 2px;flex:0 0 auto}
.yc-cap-tabs button{font:inherit;font-size:10.5px;padding:4px 11px;border-radius:999px;cursor:pointer;
  background:rgba(255,255,255,.05);color:#9aa3ad;border:1px solid rgba(255,255,255,.1)}
.yc-cap-tabs button:hover{color:#dfe3e8;border-color:rgba(255,255,255,.3)}
.yc-cap-tabs button.on{background:rgba(77,159,255,.16);color:#9cc8ff;border-color:rgba(77,159,255,.4)}
/* 插件商店卡片：第三方工具（作者 / 许可证 / 安装 / 更新 / 启动关闭） */
.yc-cap-st.warn{color:#ffd479}
.yc-tool-meta{font-size:10px;color:#5f666f;line-height:1.6;margin-top:6px;display:flex;flex-wrap:wrap;
  gap:2px 8px;align-items:center}
.yc-tool-meta a{color:#8fbfff;text-decoration:none}
.yc-tool-meta a:hover{text-decoration:underline}
.yc-tool-actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:8px}
.yc-tool-actions button{font:inherit;font-size:10px;padding:3px 9px;border-radius:7px;cursor:pointer;
  border:1px solid rgba(255,255,255,.16);background:transparent;color:#cfd4da}
.yc-tool-actions button:hover:not(:disabled){border-color:rgba(255,255,255,.4);color:#fff}
.yc-tool-actions button.primary{background:#3b82f6;border-color:#4d9fff;color:#fff}
.yc-tool-actions button.primary:hover:not(:disabled){background:#4d9fff}
.yc-tool-actions button:disabled{opacity:.5;cursor:default}
.yc-tool-msg{font-size:10px;color:#9aa3ad;line-height:1.55;margin-top:6px;overflow-wrap:anywhere}
.yc-tool-progress{margin-top:8px}
.yc-tool-prog{height:6px;border-radius:999px;background:rgba(255,255,255,.08);overflow:hidden}
.yc-tool-prog i{display:block;height:100%;background:#4d9fff;border-radius:999px;transition:width .2s}
.yc-tool-jobline{display:flex;justify-content:space-between;gap:8px;font-size:10px;color:#9aa3ad;margin-top:5px}
.yc-tool-info{display:flex;flex-direction:column;gap:4px;margin:2px 0 4px}
.yc-tool-inforow{display:flex;gap:8px;font-size:10.5px;line-height:1.6;align-items:baseline}
.yc-tool-inforow .k{flex:0 0 64px;color:#7d848e}
.yc-tool-inforow .v{flex:1;min-width:0;color:#cfd4da;overflow-wrap:anywhere}
.yc-tool-inforow .v a{color:#8fbfff;text-decoration:none}
.yc-tool-inforow .v a:hover{text-decoration:underline}
.yc-tool-inforow .v code{font-size:9.5px;color:#aeb6c0;word-break:break-all}
.yc-tool-config{margin-top:10px;padding:9px 10px;border:1px solid rgba(255,255,255,.08);border-radius:9px;
  background:rgba(255,255,255,.025)}
.yc-tool-cfgrow{display:flex;align-items:center;gap:8px;font-size:10.5px;color:#cfd4da;min-height:24px}
.yc-tool-cfgrow select{font:inherit;font-size:10.5px;padding:2px 6px;border-radius:6px;background:#1b1e23;
  color:#cfd4da;border:1px solid rgba(255,255,255,.16);outline:none}
.yc-style-dialog .capswitch{position:relative;flex:0 0 auto;box-sizing:border-box;width:36px;height:20px;
  padding:0;border-radius:999px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.07);
  cursor:pointer;transition:background .16s,border-color .16s;-webkit-tap-highlight-color:transparent}
.yc-style-dialog .capswitch::after{content:'';position:absolute;top:2px;left:2px;width:14px;height:14px;
  border-radius:50%;background:#aeb6c0;box-shadow:0 1px 2px rgba(0,0,0,.4);
  transition:transform .16s,background .16s}
.yc-style-dialog .capswitch:hover{border-color:rgba(255,255,255,.38)}
.yc-style-dialog .capswitch.on{background:#4d9fff;border-color:#4d9fff}
.yc-style-dialog .capswitch.on::after{transform:translateX(16px);background:#fff}
.yc-style-dialog .capswitch:focus-visible{outline:2px solid rgba(77,159,255,.7);outline-offset:2px}
.yc-style-picker .yc-style-dialog{width:min(680px,94vw);height:min(76vh,640px)}
.yc-style-picker .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:6px;margin-top:8px}
.yc-style-picker .cell{position:relative;padding:0;border-radius:6px;overflow:hidden;cursor:pointer;
  border:1px solid rgba(255,255,255,.12);background:#0d0e10;display:flex;flex-direction:column;text-align:left}
.yc-style-picker .cell:hover{border-color:rgba(77,159,255,.8)}
.yc-style-picker .cell img{width:100%;height:78px;object-fit:cover;display:block;pointer-events:none}
.yc-style-picker .cell .nm{font-size:9.5px;color:#9aa3ad;padding:2px 5px 3px;white-space:nowrap;
  overflow:hidden;text-overflow:ellipsis;max-width:100%}

/* 视频 / 音频 / 文件的占位卡：没有缩略图，就画一张能认出"这是什么"的卡。
   为什么不直接挂 <video>：一张卡一个解码器，十几张视频同时挂着会吃满内存。 */
.yc-node .yc-media{width:100%;height:100%;border-radius:7px;
  display:flex;flex-direction:column;align-items:center;justify-content:center;
  gap:2px;padding:6px;box-sizing:border-box;overflow:hidden;
  background:rgba(255,255,255,.045)}
.yc-node .yc-media .ic{font-size:20px;line-height:1;color:#8fa8c8}
.yc-node .yc-media.video .ic{color:#9ccbff}
.yc-node .yc-media.audio .ic{color:#7be0b0}
.yc-node .yc-media.file .ic{color:#c8b48f}
.yc-node .yc-media .nm2{font-size:10px;color:#b8bfc8;max-width:100%;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.yc-node .yc-media .ext{font-size:9px;color:#6c737c;letter-spacing:.06em}
.yc-node .yc-media .tip2{font-size:9px;color:#5c626b;margin-top:2px}
/* 卡片上的播放按钮 */
.yc-node .yc-media .playbtn{font:inherit;font-size:10.5px;cursor:pointer;
  margin-top:4px;padding:3px 10px;border-radius:6px;
  border:1px solid rgba(77,159,255,.5);background:rgba(77,159,255,.18);
  color:#9ccbff}
.yc-node .yc-media .playbtn:hover{background:rgba(77,159,255,.3)}
.yc-node .yc-media .playbtn:disabled{opacity:.5;cursor:default}
.yc-node .yc-media .tip2.err{color:#ff9ca1}
/* PSD 文件卡片上的小按钮：PhotoCraft 编辑 / 用这张 PSD 重做待机（不花 API 钱） */
.yc-psd-actions{position:absolute;left:4px;right:4px;bottom:4px;display:flex;gap:4px;flex-wrap:wrap;z-index:6;justify-content:flex-end}
.yc-psd-actions button{font:inherit;font-size:9.5px;line-height:1.5;padding:1px 7px;border-radius:6px;cursor:pointer;
  color:#dfe3e8;background:rgba(18,20,24,.82);border:1px solid rgba(255,255,255,.25)}
.yc-psd-actions button:hover{background:rgba(50,56,68,.95);border-color:rgba(255,255,255,.5)}
.yc-psd-actions button:disabled{opacity:.55;cursor:default}
.yc-psd-actions button.is-launching{cursor:progress}
.yc-psd-actions .tip{position:absolute;left:0;right:0;bottom:100%;font-size:9px;color:#cfd4da;background:rgba(14,16,20,.9);
  padding:2px 5px;border-radius:4px;line-height:1.5;overflow-wrap:anywhere}
/* 视频卡片底部按钮：🎬 Concat 剪辑 + 状态提示（给右下角播放键留位置） */
.yc-video-actions{position:absolute;left:4px;right:34px;bottom:4px;z-index:6;display:flex;
  flex-direction:column;align-items:flex-start;gap:3px}
.yc-video-actions button{font:inherit;font-size:9.5px;line-height:1.5;padding:1px 7px;border-radius:6px;cursor:pointer;
  color:#dfe3e8;background:rgba(18,20,24,.82);border:1px solid rgba(255,255,255,.25)}
.yc-video-actions button:hover{background:rgba(50,56,68,.95);border-color:rgba(255,255,255,.5)}
.yc-video-actions button:disabled{opacity:.55;cursor:default}
.yc-video-actions button.is-launching{cursor:progress}
.yc-video-actions .tip{font-size:9px;color:#cfd4da;background:rgba(14,16,20,.9);
  padding:2px 5px;border-radius:4px;line-height:1.5;overflow-wrap:anywhere;max-width:100%}
.yc-video-actions .tip.err{color:#ff9ca1}
/* 播放中：视频铺满整张卡，**四边不留黑**。
   以前是"顶部一条拖动条 + 下面 contain 视频"，结果是：
     · 拖动条占掉一条高度，视频被压小；
     · contain 遇上 1px 的取整误差就露黑边。
   现在：视频绝对定位铺满、object-fit:cover（比例已经按视频真实宽高纠正，
   cover 最多裁掉取整的那 1px，看不出来）；拖动条改成悬浮在顶上，
   平时透明，悬停才显形。 */
.yc-node .yc-media.playing{padding:0;gap:0;position:relative;
  background:transparent;overflow:hidden;border-radius:7px}
.yc-node .yc-media.playing video{position:absolute;inset:0;
  width:100%;height:100%;object-fit:cover;display:block;
  background:transparent;border-radius:7px}
.yc-node .yc-media.playing audio{width:100%;margin:auto 0;pointer-events:auto}
.yc-node .yc-media.playing .hd2{position:absolute;left:0;right:0;top:0;z-index:2;
  display:flex;align-items:center;gap:6px;padding:3px 6px;cursor:move;
  font-size:9.5px;color:#c3cad3;white-space:nowrap;overflow:hidden;
  background:linear-gradient(rgba(0,0,0,.55),transparent);
  opacity:0;transition:opacity .12s}
.yc-node:hover .yc-media.playing .hd2,
.yc-node .yc-media.playing .hd2:hover{opacity:1}
.yc-node .yc-media.playing .hd2 .nm2{overflow:hidden;text-overflow:ellipsis;
  flex:1;min-width:0}
/* 原生全屏时铺满屏幕：这时候应该 contain + 黑底，
   而不是像卡片里那样裁边（全屏就是要看全画面）。 */
.yc-node video:fullscreen{object-fit:contain !important;
  background:#000 !important;width:100vw !important;height:100vh !important}
/* 视频封面：铺满卡片，播放按钮浮在上面 */
.yc-node .yc-media.hasposter{position:relative;overflow:hidden;padding:0;
  background:transparent}
.yc-node .yc-media.hasposter .poster{position:absolute;inset:0;width:100%;
  height:100%;object-fit:cover;border-radius:7px}
.yc-node .yc-media.hasposter .ic,
.yc-node .yc-media.hasposter .playbtn{position:relative;z-index:2}
.yc-node .yc-media.hasposter .ic{opacity:0}
/* 有封面：**只留右下角一个圆键**。
   文件名压在图上看不清，也没人靠它认卡片 —— 节点名在角标/档案里另有地方看。 */
.yc-node .yc-media.hasposter .playbtn{
  position:absolute;right:7px;bottom:7px;z-index:3;margin:0;
  width:30px;height:30px;padding:0;border-radius:50%;
  display:flex;align-items:center;justify-content:center;
  font-size:11px;line-height:1;background:rgba(12,14,18,.72);color:#fff;
  border:1px solid rgba(255,255,255,.55);
  box-shadow:0 2px 8px rgba(0,0,0,.55)}
.yc-node .yc-media.hasposter .playbtn:hover{background:rgba(77,159,255,.9);
  border-color:#fff;color:#fff}
.yc-node .yc-media.hasposter .playbtn:disabled{opacity:.55}
.yc-node .yc-media.hasposter{background:linear-gradient(transparent 40%,
  rgba(0,0,0,.55))}
/* 按住 Alt：所有图亮起蓝框 = 现在拖动是"复制一份"（Photoshop 的习惯）。
   没有这个反馈，修饰键就等于没做。 */
.yc-root.altmode .yc-node img{cursor:copy;outline:2px solid #4d9fff;
  outline-offset:-2px}
.yc-root.altmode .yc-node:hover img{outline-color:#7bc0ff}

/* 发到对话框：图左下角一个小按钮，点一下就进对话框附件栏。
   为什么用点击而不是拖拽：拖拽和"移动图片"抢同一个手势，误触代价高。 */
.yc-node .yc-send{position:absolute;left:-9px;bottom:-9px;width:19px;height:19px;
  border-radius:50%;z-index:6;display:grid;place-items:center;
  font-size:10px;line-height:1;color:#8b9196;cursor:pointer;user-select:none;
  background:#15181c;border:2px solid #4a505a;opacity:0;transition:.12s}
.yc-node:hover .yc-send{opacity:1}
.yc-node .yc-send:hover{border-color:#4d9fff;color:#4d9fff;background:#1d2530}
.yc-node .yc-send.busy{opacity:1;color:#f5a524;border-color:#f5a524}

/* 操作反馈（右下角浮一条，2.5 秒自动消失） */
.yc-toast{position:fixed;left:50%;bottom:96px;transform:translateX(-50%);z-index:40;
  font-size:12px;padding:7px 16px;border-radius:16px;
  background:rgba(24,27,32,.97);border:1px solid rgba(255,255,255,.14);
  color:#dfe3e8;box-shadow:0 8px 26px rgba(0,0,0,.55);pointer-events:none;
  white-space:nowrap}
.yc-toast.bad{color:#ff9ca1;border-color:rgba(242,84,91,.5)}

/* 判定：右上角外一个 7px 小点。分组靠边框色，这里只表示判定。 */
.yc-node .yc-judge{position:absolute;right:-5px;top:-5px;width:7px;height:7px;
  border-radius:50%;z-index:4;border:1.5px solid #0a0b0d}

/* 改大小手柄：不要蓝色方块了。改成右下角一个看不见的抓取区 ——
   功能还在（拖右下角能改大小），但视觉上不出现任何色块。 */
.yc-node .yc-resize{position:absolute;right:0;bottom:0;width:16px;height:16px;
  cursor:nwse-resize;background:transparent;border:none;z-index:2}
/* .yc-node .nm 已删 —— 它是盖在图底部的那条深色渐变。
   素材选择弹窗里的 .yc-pick .it .nm 是另一个规则，不受影响。 */

/* 卡片名：左上角、卡片外。没名字时显示一个很淡的「+ 命名」，点一下就能编辑。
   放在卡片外是因为：图片区域一点都不能挡。 */
/* 页签没了，名字只让出右上角判定点（约 14px）的位置 */
.yc-node .yc-name{position:absolute;left:-2px;top:-19px;max-width:calc(100% - 14px);
  font-size:10.5px;line-height:16px;padding:0 5px;border-radius:4px;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
  cursor:text;z-index:4;user-select:none;
  color:#c9ced6;background:rgba(30,33,38,.92);border:1px solid rgba(255,255,255,.1)}
.yc-node .yc-name:hover{background:rgba(48,52,60,.95);border-color:rgba(255,255,255,.2)}
.yc-node .yc-name.empty{color:#5c626b;background:transparent;border-color:transparent;
  opacity:0}
/* 空名字：鼠标移到节点上才露出来，平时不干扰 */
.yc-node:hover .yc-name.empty{opacity:.75}
.yc-node .yc-name input{font:inherit;color:#e8e9ec;background:transparent;border:none;
  outline:none;width:100px;padding:0}
.yc-node .mock{position:absolute;left:4px;top:5px;font-size:9px;padding:1px 5px;
  border-radius:8px;background:rgba(242,84,91,.88);color:#fff}

/* ── 连线端口 ──
   图片右侧一个"出"，生图卡片左侧一个"进"。
   平时很淡，鼠标移到节点上才亮 —— 不然每张图边上挂个圆点，画面全是点。 */
.yc-port{position:absolute;top:50%;width:12px;height:12px;margin-top:-6px;
  border-radius:50%;z-index:6;cursor:crosshair;
  background:#15181c;border:2px solid #4a505a;
  opacity:0;transition:opacity .12s, border-color .12s}
.yc-node:hover .yc-port{opacity:1}
.yc-port.out{right:-7px}
.yc-port.in{left:-7px}
.yc-port:hover{border-color:#4d9fff;background:#4d9fff;opacity:1}
.yc-port.on{border-color:#4d9fff;background:#4d9fff;opacity:1}

.yc-node .yc-name{cursor:grab}
.yc-node.sel .yc-name{cursor:move}

/* ── 生图卡片 ──
   它不是图，是一张"配方表"：提示词 + 模型 + 连进来的参考图 + 生成按钮。
   故意不做成漂亮的图标卡片 —— 提示词要能直接读、直接改。 */
.yc-node.gen{background:#14161a;border-radius:9px;overflow:visible}
.yc-gen{position:absolute;inset:0;display:flex;flex-direction:column;
  border-radius:8px;overflow:hidden;background:#14161a}
.yc-gen .hd{display:flex;align-items:center;gap:6px;padding:6px 9px;
  border-bottom:1px solid rgba(255,255,255,.08);font-size:11px;color:#8b9199;
  background:rgba(255,255,255,.03)}
.yc-gen .hd b{color:#e8e9ec;font-size:11.5px;font-weight:600}
.yc-gen .hd .sp{flex:1}
.yc-gen textarea{flex:1;min-height:0;resize:none;border:none;outline:none;
  background:transparent;color:#dfe3e8;font:11.5px/1.55 inherit;padding:8px 9px;
  cursor:text}
.yc-gen .ft{display:flex;align-items:center;gap:6px;padding:6px 8px;
  border-top:1px solid rgba(255,255,255,.08);font-size:10.5px;color:#7b828b}
.yc-gen .ft .sp{flex:1}
.yc-gen .ft button{font:inherit;font-size:11px !important;padding:3px 10px !important;
  border-radius:6px !important;cursor:pointer;white-space:nowrap;flex:0 0 auto;
  border:1px solid rgba(77,159,255,.5) !important;
  background:rgba(77,159,255,.18) !important;color:#9ccbff !important}
.yc-gen .ft button:hover{background:rgba(77,159,255,.3) !important}
.yc-gen .ft button:disabled{opacity:.5;cursor:default}
.yc-gen .ft select{font:inherit;font-size:10.5px;padding:1px 4px;border-radius:5px;
  border:1px solid rgba(255,255,255,.16);background:#1b1e23;color:#cfd4da;
  cursor:pointer;outline:none;max-width:74px;flex:0 0 auto}
.yc-gen .ft select:hover{border-color:rgba(255,255,255,.3)}
.yc-gen .st{padding:4px 9px;font-size:10.5px;color:#f5a524;
  border-top:1px solid rgba(255,255,255,.06);white-space:nowrap;overflow:hidden;
  text-overflow:ellipsis}
.yc-gen .st.err{color:#ff9ca1}
/* 提示词框：右下/右上角的小按钮 —— 打开全屏编辑（精确改长提示词） */
.yc-gen .prompt-wrap{position:relative;flex:1;min-height:0;display:flex}
.yc-gen .prompt-wrap textarea{flex:1;min-height:0;width:100%;overflow:auto;padding-right:26px}
.yc-prompt-expand{position:absolute;right:5px;top:5px;z-index:2;width:20px;height:20px;
  display:flex;align-items:center;justify-content:center;padding:0;cursor:pointer;
  border-radius:5px;border:1px solid rgba(255,255,255,.16);background:rgba(20,22,26,.72);
  color:#9aa3ad;font:inherit;font-size:11px;line-height:1;opacity:.75}
.yc-gen .prompt-wrap:hover .yc-prompt-expand{opacity:1}
.yc-prompt-expand:hover{color:#e8e9ec;border-color:rgba(255,255,255,.45);background:rgba(40,44,52,.9)}
/* 全屏提示词编辑弹层 */
.yc-prompt-modal{position:fixed;inset:0;z-index:88;background:rgba(0,0,0,.72);
  display:grid;place-items:center;padding:24px;box-sizing:border-box}
.yc-prompt-dialog{width:min(860px,94vw);height:min(78vh,720px);background:#14161a;
  border:1px solid rgba(255,255,255,.14);border-radius:12px;box-shadow:0 24px 80px rgba(0,0,0,.7);
  display:flex;flex-direction:column;overflow:hidden}
.yc-prompt-dialog .hd{display:flex;align-items:center;gap:8px;padding:10px 13px;
  border-bottom:1px solid rgba(255,255,255,.08);flex:0 0 auto}
.yc-prompt-dialog .hd b{font-size:12.5px;color:#e8e9ec}
.yc-prompt-dialog .hd .n{font-size:10px;color:#7d848e}
.yc-prompt-dialog .hd button{font:inherit;font-size:10.5px;padding:2px 9px;border-radius:6px;
  cursor:pointer;background:transparent;color:#8b9199;border:1px solid rgba(255,255,255,.14)}
.yc-prompt-dialog textarea{flex:1;min-height:0;width:100%;box-sizing:border-box;resize:none;
  border:none;outline:none;background:transparent;color:#dfe3e8;
  font:12.5px/1.7 inherit;padding:12px 14px;overflow:auto;white-space:pre-wrap}
.yc-prompt-dialog .ft{display:flex;align-items:center;gap:8px;padding:8px 13px;
  border-top:1px solid rgba(255,255,255,.08);font-size:10px;color:#5f666f;flex:0 0 auto}

/* ── 工作台卡片 ──
   卡片是"把手"：只说这是干什么的、连了什么、一个运行按钮。
   真正的参数很少（现在只有拆图），所以不做全屏面板，直接放卡片里。 */
.yc-node.wb{background:#14161a;border-radius:9px;overflow:visible}
.yc-wb{position:absolute;inset:0;display:flex;flex-direction:column;
  border-radius:8px;overflow:hidden;background:#14161a}
.yc-wb .hd{display:flex;align-items:center;gap:6px;padding:6px 9px;
  border-bottom:1px solid rgba(255,255,255,.08);font-size:11px;color:#8b9199;
  background:rgba(255,255,255,.03)}
.yc-wb .hd b{color:#e8e9ec;font-size:11.5px;font-weight:600}
.yc-wb .hd .sp{flex:1}
.yc-wb .bd{flex:1;min-height:0;padding:8px 9px;font:11.5px/1.55 inherit;
  color:#9aa1a9;overflow:auto;display:flex;flex-direction:column;gap:6px}
.yc-wb .bd .row{display:flex;align-items:center;gap:5px;flex-wrap:wrap;
  font-size:10.5px;color:#7b828b}
.yc-wb .bd input{font:inherit;font-size:10.5px;padding:2px 5px;border-radius:5px;
  border:1px solid rgba(255,255,255,.16);background:#1b1e23;color:#cfd4da;
  outline:none;min-width:0}
.yc-wb .bd input[type=number]{width:48px}
.yc-wb .bd input.txt{flex:1}
.yc-wb .bd input:hover,.yc-wb .bd input:focus{border-color:rgba(77,159,255,.55)}
.yc-wb .bd select{font:inherit;font-size:10.5px;padding:1px 4px;border-radius:5px;
  border:1px solid rgba(255,255,255,.16);background:#1b1e23;color:#cfd4da;
  cursor:pointer;outline:none}
.yc-wb .ft{display:flex;align-items:center;gap:6px;padding:6px 8px;
  border-top:1px solid rgba(255,255,255,.08);font-size:10.5px;color:#7b828b}
.yc-wb .ft .sp{flex:1}
.yc-wb .ft button{font:inherit;font-size:11px !important;padding:3px 10px !important;
  border-radius:6px !important;cursor:pointer;
  border:1px solid rgba(77,159,255,.5) !important;
  background:rgba(77,159,255,.18) !important;color:#9ccbff !important}
.yc-wb .ft button:hover{background:rgba(77,159,255,.3) !important}
.yc-wb .ft button:disabled{opacity:.45;cursor:default}
.yc-wb .st{padding:4px 9px;font-size:10.5px;color:#f5a524;
  border-top:1px solid rgba(255,255,255,.06);white-space:nowrap;overflow:hidden;
  text-overflow:ellipsis}
.yc-wb .st.err{color:#ff9ca1}
.yc-wb .st.run{color:#8fc1ff;animation:ycPulse 1.4s ease-in-out infinite}
@keyframes ycPulse{0%,100%{opacity:1}50%{opacity:.5}}

.yc-add{position:absolute;z-index:20;background:#1a1d22;border:1px solid rgba(255,255,255,.1);
  border-radius:9px;padding:5px;min-width:132px;box-shadow:0 10px 26px rgba(0,0,0,.5)}
.yc-add .hd2{font-size:10px;color:#5c626b;padding:3px 8px 5px}
.yc-add .it{padding:5px 9px;border-radius:6px;font-size:11.5px;color:#cfd4da;
  cursor:pointer;white-space:nowrap}
.yc-add .it:hover{background:rgba(77,159,255,.18);color:#9ccbff}
.yc-add .sub{font-size:10px;color:#6c737c;padding:2px 9px 4px}

/* ── 分组容器 ──
   它不是"框住并裁剪"，只是**标出范围**：半透明底 + 虚线边，画在所有内容之后。
   拖它 = 连里面的图一起走。 */
.yc-node.grp{background:rgba(140,180,255,.05);border-style:dashed;
  border-radius:10px}
.yc-node.grp.sel{background:rgba(77,159,255,.08)}
.yc-name.grpname{top:-19px;font-size:11px;font-weight:600;color:#9fb6d4;
  text-shadow:0 1px 2px rgba(0,0,0,.85)}
.yc-name.grpname.empty{color:#6c737c}

/* 连线本身 */
.yc-links{position:absolute;left:0;top:0;overflow:visible;pointer-events:none}
.yc-links path{pointer-events:stroke;cursor:pointer}

.yc-root .yc-chip{font-size:11px;padding:3px 9px;border-radius:20px;cursor:pointer;
  background:rgba(255,255,255,.05);color:#8b8f96;border:1px solid transparent;
  user-select:none;transition:.12s}
.yc-root .yc-chip:hover{background:rgba(255,255,255,.1);color:#e8e9ec}
.yc-root .yc-chip.off{opacity:.35}
/* 用 !important 兜底：DSH 里别的插件会用「容器 button{...}」重置按钮，
   特异性 (0,1,1) 压过 .yc-btn (0,1,0)，画布按钮会变默认样子。 */
.yc-root .yc-btn{font:inherit !important;font-size:12px !important;cursor:pointer;
  padding:5px 12px !important;border-radius:7px !important;
  border:1px solid rgba(255,255,255,.16) !important;
  background:rgba(255,255,255,.07) !important;color:#e8e9ec !important;
  line-height:1.5 !important}
.yc-root .yc-btn:hover{background:rgba(255,255,255,.13) !important}
.yc-root .yc-btn.primary{background:#4d9fff !important;border-color:#4d9fff !important;color:#fff !important}
.yc-root .yc-btn.close{background:rgba(242,84,91,.14) !important;
  border-color:rgba(242,84,91,.4) !important;color:#ff9ca1 !important}
.yc-root .yc-btn.close:hover{background:rgba(242,84,91,.26) !important}
.yc-spacer{flex:1}
.yc-foot{position:absolute;left:50%;transform:translateX(-50%);bottom:16px;z-index:5;
  display:flex;gap:7px;align-items:center;padding:9px 13px;border-radius:12px;
  background:rgba(20,22,26,.97);border:1px solid rgba(255,255,255,.12);
  box-shadow:0 10px 34px rgba(0,0,0,.6);max-width:calc(100vw - 32px);
  flex-wrap:wrap;justify-content:center}
.yc-grp{display:flex;gap:5px;align-items:center;padding-right:7px;
  border-right:1px solid rgba(255,255,255,.12)}
.yc-sep{width:1px;height:18px;background:rgba(255,255,255,.12)}
.yc-tip{position:absolute;left:50%;transform:translateX(-50%);bottom:74px;z-index:5;
  font-size:11.5px;color:#6b727b;text-align:center;pointer-events:none;line-height:1.8}
.yc-zoom{font-size:11.5px;color:#8b8f96;min-width:44px;text-align:center}
.yc-menu{position:fixed;z-index:20;background:rgba(26,28,33,.98);border-radius:9px;
  border:1px solid rgba(255,255,255,.12);padding:5px;min-width:160px;
  box-shadow:0 12px 32px rgba(0,0,0,.6)}
.yc-menu .it{display:flex;align-items:center;gap:8px;padding:7px 11px;border-radius:6px;
  font-size:12.5px;cursor:pointer;white-space:nowrap}
.yc-menu .it:hover{background:rgba(255,255,255,.08)}
.yc-menu .it .d{width:7px;height:7px;border-radius:50%}
.yc-menu .sep{height:1px;background:rgba(255,255,255,.1);margin:4px 6px}
.yc-menu .it.danger:hover{background:rgba(242,84,91,.2);color:#ff9ca1}
.yc-hint{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);
  text-align:center;color:#4a5058;font-size:12.5px;line-height:2.1;pointer-events:none}
.yc-zoomimg{position:fixed;inset:0;z-index:30;background:rgba(0,0,0,.93);
  display:grid;place-items:center;cursor:zoom-out;overflow:hidden}
.yc-zoomimg img{max-width:92vw;max-height:88vh;border-radius:8px;
  transition:transform .06s linear;cursor:zoom-in;will-change:transform}
   .yc-zoomimg .hint{position:absolute;left:50%;bottom:22px;transform:translateX(-50%);
     font-size:11.5px;color:#9aa0a8;background:rgba(20,22,26,.9);
     padding:5px 12px;border-radius:14px;border:1px solid rgba(255,255,255,.1);
     pointer-events:none;white-space:nowrap}
   /* 结果叠的大图：左右翻页箭头（点图本身 = 下一张） */
   .yc-zoomimg .yc-zoom-nav{position:absolute;top:50%;transform:translateY(-50%);
     width:46px;height:76px;display:flex;align-items:center;justify-content:center;
     font:400 34px/1 inherit;cursor:pointer;color:#e8e9ec;
     background:rgba(20,22,26,.78);border:1px solid rgba(255,255,255,.16);border-radius:10px;
     padding:0;z-index:2}
   .yc-zoomimg .yc-zoom-nav:hover{background:rgba(44,48,56,.96)}
   .yc-zoomimg .yc-zoom-nav.prev{left:18px}
   .yc-zoomimg .yc-zoom-nav.next{right:18px}
.yc-load{padding:40px;text-align:center;color:#6b727b;font-size:12.5px}
.yc-archive{position:fixed;right:16px;top:56px;bottom:76px;width:min(340px,38vw);
  z-index:36;display:flex;flex-direction:column;
  background:rgba(20,22,26,.98);border:1px solid rgba(255,255,255,.13);
  border-radius:11px;box-shadow:0 16px 48px rgba(0,0,0,.72);overflow:hidden}
.yc-archive .hd{display:flex;align-items:center;gap:8px;padding:10px 12px;
  border-bottom:1px solid rgba(255,255,255,.09);flex:0 0 auto}
.yc-archive .hd b{font-size:12.5px}
.yc-archive .bd{flex:1;overflow:auto;padding:12px;min-height:0}
.yc-pick{position:fixed;inset:0;z-index:35;background:rgba(0,0,0,.72);
  display:grid;place-items:center;padding:24px}
.yc-pick .box{width:min(760px,92vw);max-height:82vh;display:flex;flex-direction:column;
  background:#14161a;border:1px solid rgba(255,255,255,.12);border-radius:12px;
  overflow:hidden;box-shadow:0 20px 60px rgba(0,0,0,.7)}
.yc-pick .hd{display:flex;align-items:center;gap:9px;padding:12px 14px;
  border-bottom:1px solid rgba(255,255,255,.08)}
.yc-pick .hd b{font-size:13px}
.yc-pick .bd{flex:1;overflow:auto;padding:12px;
  display:grid;grid-template-columns:repeat(auto-fill,minmax(104px,1fr));gap:8px}
.yc-pick .it{position:relative;border-radius:7px;overflow:hidden;cursor:pointer;
  aspect-ratio:1;border:1px solid rgba(255,255,255,.1);background:#0d0e10}
.yc-pick .it:hover{border-color:#4d9fff}
.yc-pick .it img{width:100%;height:100%;object-fit:cover;display:block}
.yc-pick .it .nm{position:absolute;left:0;right:0;bottom:0;padding:2px 5px;font-size:9.5px;
  background:linear-gradient(transparent,rgba(0,0,0,.86));color:#d6d9de;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
`

    let cssDone = false
    /* 同 yh-style：元素在但内容是旧的，就就地换掉（热替换时不会跳过注入） */
    function ensureCss() {
      const old = document.getElementById('yc-style')
      if (old) {
        if (old.textContent !== CSS) old.textContent = CSS
        cssDone = true
        return
      }
      cssDone = true
      const el = document.createElement('style')
      el.id = 'yc-style'
      el.textContent = CSS
      document.head.appendChild(el)
    }

    const NODE_W = 180

    function Canvas(props) {
      const onClose = (props && props.onClose) || null
      // 画布属于一个项目：pid 决定看哪些节点
      const pid = props.pid || ''
      const externalReloadKey = props.reloadKey || 0
      const [reloadKeyLocal, setReloadKeyLocal] = useState(0)
      // 外部按钮 + 内部自动刷新，任一变化都重拉
      const reloadKey = externalReloadKey + reloadKeyLocal
      const onBack = props.onBack || null
      // mode='full' 全屏浮层 / 'panel' 嵌在侧栏里
      const mode = (props && props.mode) || 'full'
      const emb = mode === 'panel'
      ensureCss()

      const [view, setView] = useState({ x: 60, y: 90, z: 1 })
      const [nodes, setNodes] = useState(null)      // 画布节点
      const [srcs, setSrcs] = useState({})          // path -> dataURL
      const [sel, setSel] = useState([])   // 选中的 nodeId 数组
      const [menu, setMenu] = useState(null)
      const [err, setErr] = useState('')
      const [hidden, setHidden] = useState([])
      const [dirty, setDirty] = useState(false)
      /* 双击看大图：{ src, z }。z 由滚轮控制 ——
         细节图（五官、材质）不放大根本看不清，这是看图的基本需求。 */
      const [zoom, setZoom] = useState(null)

      /* 看大图：先拿缩略图立刻显示，再后台换原图。
         这样点下去是"瞬间有反应"，而不是等 2MB 的原图传完才出现。 */
      const openZoom = useCallback((n, preload) => {
        if (!n || !n.path) return
        /* 视频/音频不拉缩略图，直接把文件取回来自播。
           用 blob: URL 而不是 data: —— 几十 MB 的 dataURL 存进 state
           会被反复拷贝，内存和卡顿都吃不消。 */
        const media = (preload && preload.media) || n.media || 'image'
        if (media === 'video' || media === 'audio') {
          /* 卡片上已经在播的那份 blob 直接复用 —— 同一个文件取第二遍
             既慢又占内存。只有没预载（比如双击）才去拉。 */
          if (preload && preload.src) {
            setZoom({ src: preload.src, z: 1, path: n.path, full: true,
                      media, objUrl: null })
            return
          }
          setZoom({ src: null, z: 1, path: n.path, full: false, media, loading: true })
          ;(async () => {
            try {
              const v = await call(rpc, 'media', { path: n.path })
              if (!v?.ok || !v.dataBase64) throw new Error(v?.error || '读不到文件')
              const bin = atob(v.dataBase64)
              const buf = new Uint8Array(bin.length)
              for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i)
              const url = URL.createObjectURL(
                new Blob([buf], { type: v.mediaType || 'application/octet-stream' }))
              setZoom((cur) => {
                if (!cur || cur.path !== n.path) { URL.revokeObjectURL(url); return cur }
                if (cur.objUrl) URL.revokeObjectURL(cur.objUrl)
                return { ...cur, src: url, objUrl: url, loading: false }
              })
            } catch (err) {
              setZoom((cur) => (cur && cur.path === n.path)
                ? { ...cur, loading: false, err: String(err?.message || err) } : cur)
            }
          })()
          return
        }
        const thumb = srcs[n.path]
        /* 结果叠：大图里可以点一下看这叠里的下一张（滚轮缩放照旧） */
        const stk = (n.params && Array.isArray(n.params.stack) && n.params.stack.length > 1)
          ? { files: (n.stackFiles || []).slice(), index: Math.max(0, Number((n.params || {}).active || 0)) }
          : null
        setZoom({ src: thumb || null, z: 1, path: n.path, full: false,
                  stack: stk, stackIndex: stk ? stk.index : 0 })
        ;(async () => {
          try {
            const v = await call(rpc, 'image', { path: n.path })
            if (!v?.dataBase64) return
            const full = `data:${v.mediaType || 'image/png'};base64,${v.dataBase64}`
            setZoom((cur) => (cur && cur.path === n.path)
              ? { ...cur, src: full, full: true } : cur)
          } catch { /* 原图拉不到就继续看缩略图 */ }
        })()
      }, [srcs, rpc])

      /* 是否按住 Alt。按住时所有图片亮蓝框，表示"现在拖出去=发文件"。
         没有视觉反馈，修饰键就等于没做。 */
      const [altDown, setAltDown] = useState(false)
      /* 操作反馈：一条自动消失的短提示。 */
      const [toast, setToast] = useState(null)   // { text, bad }
      const toastTimer = useRef(null)
      const say = useCallback((text, bad) => {
        setToast({ text, bad: !!bad })
        clearTimeout(toastTimer.current)
        toastTimer.current = setTimeout(() => setToast(null), 2600)
      }, [])
      useEffect(() => {
        const dn = (e) => { if (e.key === 'Alt' || e.altKey) setAltDown(true) }
        const up = (e) => { if (e.key === 'Alt' || !e.altKey) setAltDown(false) }
        const blur = () => setAltDown(false)   // Alt+Tab 切走再回来，别卡在亮着
        window.addEventListener('keydown', dn)
        window.addEventListener('keyup', up)
        window.addEventListener('blur', blur)
        return () => {
          window.removeEventListener('keydown', dn)
          window.removeEventListener('keyup', up)
          window.removeEventListener('blur', blur)
        }
      }, [])
      const [projectName, setProjectName] = useState('')
      const [pickerOpen, setPickerOpen] = useState(false)
      const [pickerAssets, setPickerAssets] = useState(null)

      /* 连线 + 生图卡片 */
      const [edges, setEdges] = useState([])
      /* 拖动时要读"当前有哪些连线"，但拖动不经过 React，
         读不到最新的 edges state —— 用 ref 保持一份同步。 */
      useEffect(() => { linksRef.current = edges || [] }, [edges])
      const [linkTo, setLinkTo] = useState(null)   // 拉线时的线尾（世界坐标）
      const [genBusy, setGenBusy] = useState({})   // nodeId -> 状态文字
      /* Agent 制作进度轮询：有卡片处于「生成中」时每 1.2s 问一次 agentActivity，
         把阶段文字写到卡片底部状态条；done → 刷新项目（新结果/分组出现）；error → 显示失败。 */
      const agentBusyKey = Object.keys(genBusy || {})
        .filter((k) => String(genBusy[k] || '').indexOf('生成中') === 0)
        .sort().join(',')
      useEffect(() => {
        if (!rpc || !agentBusyKey) return
        let alive = true
        const ids = agentBusyKey.split(',')
        const timer = setInterval(async () => {
          try {
            const r = await call(rpc, 'agentActivity', {})
            if (!alive || !r?.ok) return
            const a = r.activity || {}
            const stage = String(a.stage || '')
            if (a.state === 'done') {
              setGenBusy((b) => {
                const nb = { ...b }
                for (const id of ids) if (String(nb[id] || '').indexOf('生成中') === 0) nb[id] = '完成 · ' + (stage || '已挂回画布')
                return nb
              })
              setReloadKeyLocal((k) => k + 1)
              clearInterval(timer)
            } else if (a.state === 'error') {
              setGenBusy((b) => {
                const nb = { ...b }
                for (const id of ids) if (String(nb[id] || '').indexOf('生成中') === 0) nb[id] = '失败：' + (stage || '制作出错')
                return nb
              })
              clearInterval(timer)
            } else if (stage) {
              setGenBusy((b) => {
                const nb = { ...b }
                for (const id of ids) if (String(nb[id] || '').indexOf('生成中') === 0) nb[id] = '生成中 · ' + stage
                return nb
              })
            }
          } catch { /* 轮询失败下次再试 */ }
        }, 1200)
        return () => { alive = false; clearInterval(timer) }
      }, [rpc, agentBusyKey])
      /* 发请求前的预览：{ nodeId, loading, data, error }。
         内容全由后端算（genPrep → preview），因为参考图位次和价格都在后端。 */
      const [prev, setPrev] = useState(null)
      /* 结果叠：哪一叠展开了（nodeId）。展开 = 在画布里铺开看全部，
         点其中一张设为首图（叠在最上面那张）。 */
      const [stackOpen, setStackOpen] = useState('')
      /* 全屏提示词编辑：nodeId（空 = 没开）。点提示词框右上角小按钮打开。 */
      const [promptEdit, setPromptEdit] = useState('')
      /* 卡片上直接播放：nodeId → { loading, src, err }
         只有点了播放的视频/音频才会取字节，没点的一张都不下载。 */
      const [mediaPlay, setMediaPlay] = useState({})
      /* 已经建过的 blob: URL，卸载/换片时统一释放，不然内存一直涨 */
      const blobUrls = useRef({})
      /* 正在截封面的节点（防止重复截） */
      const posterBusyRef = useRef({})
      /* 加节点菜单：类型清单从后端读（studio.nodeTypes），
         前端不写死 —— 否则菜单和 src/nodetypes.py 必然分叉。 */
      const [addOpen, setAddOpen] = useState(false)
      const [addPos, setAddPos] = useState({ x: 20, y: 200 })
      /* 双击位置的世界坐标：新节点就落在那儿（不是落在画布默认空位） */
      const [addWorld, setAddWorld] = useState(null)
      /* 类型声明也可以由外面预加载（宿主一次性取回后传给画布）；
         没给就自己拉。测试里就是靠这条把声明喂进来，
         免得为了测试在渲染代码里再写一份假文案。 */
      const [nodeTypes, setNodeTypes] = useState(props.nodeTypes || null)

      /* 类型声明要在**页面一打开**就拿到，不能等用户点加节点菜单 ——
         否则已有工作台节点会画成"读不到类型"的空卡片。 */
      useEffect(() => {
        if (!rpc) return
        let alive = true
        ;(async () => {
          try {
            const r = await call(rpc, 'nodeTypes', {})
            if (alive && r?.ok) setNodeTypes(r.types || [])
          } catch { /* 读不到就退化成"未知工作台"，不弹错 */ }
        })()
        return () => { alive = false }
      }, [rpc])

      /* ══ 能力插件（画布上的功能插件卡片，可开可关）══
         capList 返回 [{id, op, title, hint, icon, enabled}]；null = 还没读到。
         关掉的插件：加节点菜单里不列；画布上已有的卡片显示「已关闭」不能运行；
         后端也会拒绝（不只靠界面）。 */
      const [caps, setCaps] = useState(props.caps || null)
      const [capOpen, setCapOpen] = useState(false)
      /* 插件面板的子页：'' = 插件列表；插件 id = 这个插件自己的设置页（2026-12-27 用户：各插件要分开） */
      const [capPane, setCapPane] = useState('')
      /* PSD 编辑插件：每张 PSD 卡片的操作反馈（空 = 空闲） */
      const [psdBusy, setPsdBusy] = useState({})
      /* 正在启动 PhotoCraft 的卡片（防连点；state 还没刷新时也能挡住第二次点击） */
      const psdLaunchingRef = useRef({})
      /* ══ 插件商店（第三方软件：PhotoCraft / Concat）══
         只收录 + 从官方源安装 / 更新 / 启动 / 关闭；软件本体不打包进插件。
         安装 / 检查更新在后端后台线程跑，这里轮询 toolJob。 */
      const [capTab, setCapTab] = useState('caps')        // caps = 功能插件 | store = 插件商店
      const [storeTools, setStoreTools] = useState(null)
      const [storeNotice, setStoreNotice] = useState('')
      const [storeCheckOpts, setStoreCheckOpts] = useState([6, 12, 24, 72, 168])
      const [storeMsg, setStoreMsg] = useState('')
      const [toolJobs, setToolJobs] = useState({})
      const [toolMsg, setToolMsg] = useState({})
      const [toolLaunching, setToolLaunching] = useState({})
      const [toolSettingsMsg, setToolSettingsMsg] = useState('')
      const toolLaunchRef = useRef({})
      const toolPollRef = useRef({})
      const toolAutoRef = useRef({})
      /* 单击双击画布卡片时的快捷启动：没装 → 弹安装提示；视频 → 后台建 Concat 工程再打开 */
      const [toolPrompt, setToolPrompt] = useState(null)
      const [editBusy, setEditBusy] = useState({})
      const [videoBusy, setVideoBusy] = useState({})
      const videoJobsRef = useRef({})
      const VIDEO_EXTS = ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'flv', 'wmv', 'mpg', 'mpeg', 'ts', 'mts', 'm2ts', '3gp']
      const isVideoPath = (p) => VIDEO_EXTS.indexOf(String(p || '').split('.').pop().toLowerCase()) >= 0
      const isCapEnabled = (id) => {
        const c = (caps || []).find((x) => x.id === id)
        return !c || c.enabled !== false
      }
      const toolHoursLabel = (hrs) => {
        const n = Number(hrs)
        if (n === 6) return '每 6 小时'
        if (n === 12) return '每 12 小时'
        if (n === 24) return '每天'
        if (n === 72) return '每 3 天'
        if (n === 168) return '每周'
        return '每 ' + n + ' 小时'
      }
      const activeInstallJob = (tid) => {
        const t = (storeTools || []).find((x) => x.id === tid)
        if (t && t.job && t.job.state === 'running') return t.job
        return Object.values(toolJobs).find((j) => j && j.state === 'running'
          && j.kind !== 'check' && j.tool === tid) || null
      }
      const isCheckingTool = (tid) => Object.values(toolJobs).some((j) => j && j.state === 'running'
        && j.kind === 'check' && (j.tools || []).indexOf(tid) >= 0)
      const finishToolJob = (j) => {
        if (!j) return
        if (j.kind === 'check') {
          if (j.state === 'error') setStoreMsg('检查更新失败：' + String(j.error || j.message || '未知'))
          else setStoreMsg(String(j.message || '检查完成'))
        } else {
          const tid = j.tool || ''
          setToolMsg((m) => ({ ...m, [tid]: j.state === 'done'
            ? String(j.message || '完成')
            : ('失败：' + String(j.error || j.message || '未知')) }))
        }
        loadStoreTools()
      }
      const pollToolJob = (jid, tid) => {
        if (!jid || toolPollRef.current[jid]) return
        toolPollRef.current[jid] = true
        const tick = async () => {
          try {
            const r = await call(rpc, 'toolJob', { id: jid })
            const j = r?.job
            if (!j) { delete toolPollRef.current[jid]; return }
            setToolJobs((m) => ({ ...m, [jid]: j }))
            if (j.state === 'running') {
              setTimeout(tick, 650)
            } else {
              delete toolPollRef.current[jid]
              finishToolJob(j)
            }
          } catch (e) {
            delete toolPollRef.current[jid]
            setStoreMsg('任务状态读取失败：' + String(e?.message || e))
          }
        }
        setTimeout(tick, 250)
      }
      const acceptToolJob = (j, tid) => {
        if (!j) return
        setToolJobs((m) => ({ ...m, [j.id]: j }))
        if (j.state === 'running') {
          setStoreMsg(j.kind === 'check' ? '正在检查更新…' : '')
          pollToolJob(j.id, tid)
        } else {
          finishToolJob(j)
        }
      }
      const loadStoreTools = async () => {
        try {
          const r = await call(rpc, 'toolList', {})
          if (!r?.ok) { setStoreMsg('读取插件商店失败：' + String(r?.error || '未知')); return }
          const ts = r.tools || []
          setStoreTools(ts)
          setStoreNotice(String(r.notice || ''))
          if (Array.isArray(r.check_hours_options) && r.check_hours_options.length) {
            setStoreCheckOpts(r.check_hours_options)
          }
          ts.forEach((t) => {
            const j = t.job
            if (j && j.state === 'running') {
              setToolJobs((m) => ({ ...m, [j.id]: j }))
              pollToolJob(j.id, t.id)
            }
          })
          const due = ts.filter((t) => t.auto_check && t.check_due
            && !toolAutoRef.current['auto:' + t.id]
            && !(t.job && t.job.state === 'running'))
          if (due.length) {
            due.forEach((t) => { toolAutoRef.current['auto:' + t.id] = true })
            checkToolUpdates(due.map((t) => t.id), true)
          }
        } catch (e) { setStoreMsg('读取插件商店失败：' + String(e?.message || e)) }
      }
      const checkToolUpdates = async (ids, silent) => {
        if (!ids || !ids.length) return
        if (!silent) setStoreMsg('正在检查更新…')
        try {
          const r = await call(rpc, 'toolCheck', { ids })
          if (!r?.ok) { setStoreMsg('检查更新失败：' + String(r?.error || '未知')); return }
          acceptToolJob(r.job, '')
        } catch (e) { setStoreMsg('检查更新失败：' + String(e?.message || e)) }
      }
      const startToolInstall = async (t) => {
        if (!t) return
        if (activeInstallJob(t.id)) return
        if (t.installed && t.running) {
          setToolMsg((m) => ({ ...m, [t.id]: '先点「关闭」，再更新 ' + t.title }))
          return
        }
        setToolMsg((m) => ({ ...m, [t.id]: t.installed ? ('开始更新 ' + t.title + '…') : ('开始下载安装 ' + t.title + '…') }))
        try {
          const r = await call(rpc, 'toolInstall', { id: t.id })
          if (!r?.ok) {
            setToolMsg((m) => ({ ...m, [t.id]: '失败：' + String(r?.error || '未知') + (r?.hint ? ' — ' + r.hint : '') }))
            return
          }
          acceptToolJob(r.job, t.id)
        } catch (e) { setToolMsg((m) => ({ ...m, [t.id]: '失败：' + String(e?.message || e) })) }
      }
      const saveToolConfig = async (tid, patch) => {
        setToolSettingsMsg('保存中…')
        try {
          const r = await call(rpc, 'toolConfigSave', { id: tid, ...patch })
          if (!r?.ok) { setToolSettingsMsg('保存失败：' + String(r?.error || '未知')); return }
          if (Array.isArray(r.tools)) setStoreTools(r.tools)
          if (Array.isArray(r.check_hours_options) && r.check_hours_options.length) {
            setStoreCheckOpts(r.check_hours_options)
          }
          setToolSettingsMsg('已保存')
        } catch (e) { setToolSettingsMsg('保存失败：' + String(e?.message || e)) }
      }
      const launchTool = async (t) => {
        if (!t || toolLaunchRef.current[t.id]) return
        toolLaunchRef.current[t.id] = true
        setToolLaunching((m) => ({ ...m, [t.id]: true }))
        setToolMsg((m) => ({ ...m, [t.id]: '正在启动 ' + t.title + '…' }))
        const t0 = Date.now()
        try {
          const r = await call(rpc, 'toolLaunch', { id: t.id })
          const wait = Math.max(0, 900 - (Date.now() - t0))
          if (wait) await new Promise((resolve) => setTimeout(resolve, wait))
          if (r?.ok) {
            setToolMsg((m) => ({ ...m, [t.id]: r.already
              ? (t.title + ' 已经在运行 · 请在任务栏切换窗口')
              : (t.title + ' 已启动 · 窗口稍后出现') }))
          } else setToolMsg((m) => ({ ...m, [t.id]: '打不开：' + String(r?.error || '未知') }))
        } catch (e) {
          setToolMsg((m) => ({ ...m, [t.id]: '打开失败：' + String(e?.message || e) }))
        } finally {
          toolLaunchRef.current[t.id] = false
          setToolLaunching((m) => ({ ...m, [t.id]: false }))
          loadStoreTools()
        }
      }
      const closeTool = async (t) => {
        if (!t) return
        setToolMsg((m) => ({ ...m, [t.id]: '正在关闭 ' + t.title + '…' }))
        try {
          const r = await call(rpc, 'toolClose', { id: t.id })
          if (r?.ok) setToolMsg((m) => ({ ...m, [t.id]: String(r.message || ('已关闭 ' + t.title)) }))
          else setToolMsg((m) => ({ ...m, [t.id]: '关不掉：' + String(r?.error || '未知') }))
        } catch (e) { setToolMsg((m) => ({ ...m, [t.id]: '关闭失败：' + String(e?.message || e) })) }
        loadStoreTools()
      }
      const openToolDir = async (tid) => {
        try {
          const r = await call(rpc, 'toolOpenDir', { id: tid })
          setToolSettingsMsg(r?.ok ? ('已打开：' + String(r.dir || '')) : ('打不开：' + String(r?.error || '未知')))
        } catch (e) { setToolSettingsMsg('打不开：' + String(e?.message || e)) }
      }
      useEffect(() => {
        if (!rpc) return
        let alive = true
        ;(async () => {
          try {
            const r = await call(rpc, 'capList', {})
            if (alive && r?.ok) setCaps(r.caps || [])
          } catch { /* 读不到就当作没有插件概念，菜单照旧 */ }
        })()
        return () => { alive = false }
      }, [rpc])
      /* ══ 识图模型（视觉模型，角色待机「AI 识图规划」用）══
         visionInfo = {providers:[{id,label,base,models}], config:{provider,base,model,hasKey,configured}}；
         不回显 key。visionForm 是面板里正在编辑的表单（api_key 只在本地 state，提交后清空）。 */
      const [visionInfo, setVisionInfo] = useState(props.visionInfo || null)
      const [visionForm, setVisionForm] = useState(props.visionInfo ? { base: props.visionInfo.config?.base || '', model: props.visionInfo.config?.model || '', api_key: '' } : null)
      const [visionMsg, setVisionMsg] = useState('')
      /* 拆层 Skill（PSD 前期可替换；动画后期内置）。只读列表 + 打开用户 Skill 目录 */
      const [skills, setSkills] = useState(props.skills || null)
      const [skillDirUser, setSkillDirUser] = useState('')
      const [skillMsg, setSkillMsg] = useState('')
      const loadSkills = async () => {
        try {
          const r = await call(rpc, 'skillList', {})
          if (r?.ok) { setSkills(r.skills || []); setSkillDirUser(r.dir_user || '') }
        } catch { /* 读不到就当作没有 */ }
      }
      useEffect(() => {
        if (!rpc) return
        if (capOpen && capPane === 'idle') loadSkills()
      }, [rpc, capOpen, capPane])
      const openSkillDir = async () => {
        try {
          const r = await call(rpc, 'skillOpenDir', {})
          if (r?.ok) setSkillMsg('已打开：' + String(r.dir || ''))
          else setSkillMsg('打不开：' + String(r?.error || '未知') + (r?.dir ? '（路径：' + r.dir + '）' : ''))
        } catch (e) { setSkillMsg('打不开：' + String(e?.message || e)) }
      }
      useEffect(() => {
        if (!rpc) return
        let alive = true
        ;(async () => {
          try {
            const r = await call(rpc, 'visionConfigGet', {})
            if (alive && r?.ok) {
              setVisionInfo(r)
              setVisionForm({ base: r.config?.base || '', model: r.config?.model || '', api_key: '' })
            }
          } catch { /* 读不到就当作没配置 */ }
        })()
        return () => { alive = false }
      }, [rpc])
      const saveVision = async () => {
        const f = visionForm || { base: '', model: '', api_key: '' }
        setVisionMsg('保存中…')
        try {
          const r = await call(rpc, 'visionConfigSave', {
            provider: 'deepseek', base: f.base || '', model: f.model || '',
            api_key: f.api_key || '',
          })
          if (!r?.ok) { setVisionMsg('失败：' + String(r?.error || '未知')); return }
          setVisionInfo(r)
          setVisionForm({ base: r.config?.base || '', model: r.config?.model || '', api_key: '' })
          setVisionMsg(r.config?.hasKey ? '已保存（Key 只存在本机）' : '还没填 Key')
        } catch (e) { setVisionMsg('失败：' + String(e?.message || e)) }
      }
      const clearVisionKey = async () => {
        setVisionMsg('正在清除…')
        try {
          const r = await call(rpc, 'visionConfigSave', { clear_key: true })
          if (!r?.ok) { setVisionMsg('失败：' + String(r?.error || '未知')); return }
          setVisionInfo(r)
          setVisionForm({ base: r.config?.base || '', model: r.config?.model || '', api_key: '' })
          setVisionMsg('Key 已清除')
        } catch (e) { setVisionMsg('失败：' + String(e?.message || e)) }
      }
      /* 让识图模型看原画 → 给分层方案 → 填进卡片的「分层」（不调图像模型、不花钱） */
      /* 这张卡片连入的原画 assetId（第一条连入边）—— 用来判断「当前分层/描述是不是针对这张图规划的」 */
      const sourceAssetIdOf = (nodeId) => {
        const e = (edges || []).find((x) => x.to === nodeId)
        if (!e) return ''
        const s = (nodes || []).find((x) => x.id === e.from)
        return (s && s.assetId) || ''
      }
      const planLayersByVision = async (n) => {
        const cur = String(genBusy[n.id] || '')
        if (cur.indexOf('运行中') === 0 || cur.indexOf('识图规划中') === 0) return
        setGenBusy((b) => ({ ...b, [n.id]: '识图规划中…' }))
        try {
          const r = await call(rpc, 'idlePlan', { pid, nodeId: n.id })
          if (!r?.ok) { setGenBusy((b) => ({ ...b, [n.id]: '失败：识图规划 · ' + String(r?.error || '未知') })); return }
          const names = r.layers || []
          /* layers 给抠补/规划用；planNotes（每层的描述，来自视觉模型、针对这张图）随卡片保存，
             开始制作时传给逐层抠补提示词 —— 之前没传 → 用的是写死的旧角色描述 → 换图抠错。 */
          updateWb(n.id, { layers: names.join(','), planNotes: JSON.stringify(r.notes || {}), planOrderNote: r.order_note || '',
            planSkill: (r.skill && r.skill.id) || ((n.params && n.params.skill) || 'builtin-per-layer'),
            planInput: sourceAssetIdOf(n.id) })
          setGenBusy((b) => ({ ...b, [n.id]: `识图规划好了 · ${names.length} 层，已填进「分层」· 确认后点「开始制作」` }))
        } catch (e) { setGenBusy((b) => ({ ...b, [n.id]: '失败：识图规划 · ' + String(e?.message || e) })) }
      }
      const capOfOp = (opId) => (caps || []).find((c) => c.op === opId) || null
      const capEnabled = (opId) => { const c = capOfOp(opId); return !c || c.enabled !== false }
      const toggleCap = async (id, enabled) => {
        try {
          const r = await call(rpc, 'capSetEnabled', { id, enabled: !!enabled })
          if (r?.ok) setCaps(r.caps || [])
          else setErr('插件开关失败：' + String(r?.error || '未知错误'))
        } catch (e) { setErr('插件开关失败：' + String(e?.message || e)) }
      }
      const setPsdStat = (id, msg) => setPsdBusy((b) => ({ ...b, [id]: msg }))
      /* PSD 编辑（能力插件 psd_edit）：用本机 PhotoCraft 打开这张 PSD —— 只是启动它，不常驻 */
      const psdEditOn = (() => {
        const c = (caps || []).find((x) => x.id === 'psd_edit')
        return !!c && c.enabled !== false
      })()
      /* 双击视频卡片：后台为这个视频准备 Concat 工程（已有则复用），保存后启动 Concat 窗口。 */
      const finishVideoJob = (j, nodeId) => {
        delete videoJobsRef.current[nodeId]
        setVideoBusy((b) => ({ ...b, [nodeId]: false }))
        if (!j) return
        if (j.state === 'done') {
          setEditBusy((b) => ({ ...b, [nodeId]: String(j.message || '已在 Concat 打开') }))
        } else if (j.not_installed) {
          setEditBusy((b) => ({ ...b, [nodeId]: '' }))
          setToolPrompt({ tool: j.tool || 'concat', title: 'Concat', what: '视频剪辑插件' })
        } else {
          setEditBusy((b) => ({ ...b, [nodeId]: '打不开剪辑：' + String(j.error || j.message || '未知') }))
        }
      }
      const handleVideoJob = (j, nodeId) => {
        if (!j) return
        if (j.state !== 'running') { finishVideoJob(j, nodeId); return }
        setEditBusy((b) => ({ ...b, [nodeId]: String(j.stage || '正在启动 Concat 剪辑…') }))
        setTimeout(async () => {
          try {
            const r = await call(rpc, 'toolJob', { id: j.id })
            const jj = r?.job
            if (!jj) {
              delete videoJobsRef.current[nodeId]
              setVideoBusy((b) => ({ ...b, [nodeId]: false }))
              setEditBusy((b) => ({ ...b, [nodeId]: '任务状态丢了（worker 可能重启），请再点一次「🎬 Concat 剪辑」' }))
              return
            }
            handleVideoJob(jj, nodeId)
          } catch (e) {
            delete videoJobsRef.current[nodeId]
            setVideoBusy((b) => ({ ...b, [nodeId]: false }))
            setEditBusy((b) => ({ ...b, [nodeId]: '读取 Concat 任务失败：' + String(e?.message || e) }))
          }
        }, 500)
      }
      const editVideoInConcat = async (n) => {
        if (!n || videoJobsRef.current[n.id]) return
        const nodeId = n.id
        videoJobsRef.current[nodeId] = 'starting'
        setVideoBusy((b) => ({ ...b, [nodeId]: true }))
        setEditBusy((b) => ({ ...b, [nodeId]: '正在启动 Concat 剪辑…' }))
        try {
          const r = await call(rpc, 'videoEdit', { path: n.path || '', nodeId })
          if (!r?.ok) {
            delete videoJobsRef.current[nodeId]
            setVideoBusy((b) => ({ ...b, [nodeId]: false }))
            if (r?.not_installed) {
              setEditBusy((b) => ({ ...b, [nodeId]: '' }))
              setToolPrompt({ tool: r.tool || 'concat', title: 'Concat', what: '视频剪辑插件' })
            } else {
              setEditBusy((b) => ({ ...b, [nodeId]: '打不开剪辑：' + String(r?.error || '未知')
                + (r?.hint ? ' — ' + r.hint : '') }))
            }
            return
          }
          if (!r.job) {
            delete videoJobsRef.current[nodeId]
            setVideoBusy((b) => ({ ...b, [nodeId]: false }))
            return
          }
          videoJobsRef.current[nodeId] = r.job.id
          handleVideoJob(r.job, nodeId)
        } catch (e) {
          delete videoJobsRef.current[nodeId]
          setVideoBusy((b) => ({ ...b, [nodeId]: false }))
          setEditBusy((b) => ({ ...b, [nodeId]: '打开失败：' + String(e?.message || e) }))
        }
      }
      /* 没装插件时的提示：点「去插件商店安装」→ 打开商店并进到该工具的安装页 */
      const goInstallTool = async (tp) => {
        if (!tp) return
        setToolPrompt(null)
        setCapTab('store'); setCapPane(''); setStoreMsg('')
        setCapOpen(true)
        try {
          await loadStoreTools()
          setCapPane('tool:' + tp.tool)
        } catch { /* loadStoreTools 自己会显示错误 */ }
      }
      const renderToolPrompt = () => {
        if (!toolPrompt) return null
        const tp = toolPrompt
        return h('div', {
          className: 'yc-style-modal',
          onMouseDown: (e) => { if (e.target === e.currentTarget) setToolPrompt(null) },
        }, h('div', {
          className: 'yc-style-dialog', style: { width: 'min(420px, 94vw)' },
          onMouseDown: (e) => e.stopPropagation(),
        },
          h('div', { className: 'hd' },
            h('b', null, '需要安装 ' + tp.title),
            h('span', { className: 'n' }, tp.what),
            h('span', { style: { flex: 1 } }),
            h('button', { type: 'button', onClick: () => setToolPrompt(null) }, '关闭')),
          h('div', { className: 'bd' },
            h('div', { style: { fontSize: 11, color: '#cfd4da', lineHeight: 1.75, margin: '6px 0' } },
              tp.what + '是外部软件「' + tp.title + '」，这台电脑上还没安装。'),
            h('div', { style: { fontSize: 10.5, color: '#8b9199', lineHeight: 1.7 } },
              '到「插件商店」从官方 GitHub Releases 一键下载安装（免费，不随本插件打包）。装好后再点卡片上的按钮就能直接用。')),
          h('div', { className: 'ft' },
            h('span', { style: { fontSize: 10, color: '#5f666f' } }, '第三方软件 · 归原作者所有'),
            h('span', { style: { flex: 1 } }),
            h('button', {
              type: 'button', className: 'yc-prompt-later',
              style: { font: 'inherit', fontSize: 10.5, padding: '3px 10px', borderRadius: 6, cursor: 'pointer',
                       background: 'transparent', color: '#8b9199', border: '1px solid rgba(255,255,255,.16)' },
              onClick: () => setToolPrompt(null),
            }, '暂不安装'),
            h('button', {
              type: 'button', className: 'yc-prompt-install',
              style: { font: 'inherit', fontSize: 10.5, padding: '3px 10px', borderRadius: 6, cursor: 'pointer',
                       background: 'rgba(77,159,255,.9)', color: '#fff', border: '1px solid transparent' },
              onClick: () => goInstallTool(tp),
            }, '去插件商店安装'))))
      }
      const openPsdInEditor = async (n) => {
        if (psdLaunchingRef.current[n.id]) return
        psdLaunchingRef.current[n.id] = true
        const t0 = Date.now()
        try {
          setPsdStat(n.id, '正在启动 PhotoCraft…（第一次打开可能要等几秒）')
          const r = await call(rpc, 'psdOpen', { path: n.path || '' })
          if (!r?.ok && r?.not_installed) {
            setPsdStat(n.id, '')
            setToolPrompt({ tool: r.tool || 'photocraft', title: 'PhotoCraft', what: 'PSD 编辑插件' })
            return
          }
          // 后端 Popen 很快返回；让「正在启动…」至少显示 2 秒，慢机器上用户才看得到
          const wait = Math.max(0, 2000 - (Date.now() - t0))
          if (wait) await new Promise((resolve) => setTimeout(resolve, wait))
          if (r?.ok) {
            if (r.already) setPsdStat(n.id, 'PhotoCraft 已经在启动 · 窗口可能还在加载，请再等几秒（不要连续点）')
            else setPsdStat(n.id, 'PhotoCraft 已发出启动 · 窗口稍后出现；改完保存回同一个 PSD，再点「重做待机」')
          } else setPsdStat(n.id, '打不开：' + String(r?.error || '未知') + (r?.hint ? ' — ' + r.hint : ''))
        } catch (e) {
          setPsdStat(n.id, '打开失败：' + String(e?.message || e))
        } finally {
          psdLaunchingRef.current[n.id] = false
        }
      }
      /* 用这张 PSD 的图层重新生成待机（不调模型、不花钱） */
      const rebuildIdleFromPsd = async (n) => {
        if (String(psdBusy[n.id] || '').indexOf('重建中') === 0) return
        setPsdStat(n.id, '重建中…（不调模型、不花钱）')
        try {
          const r = await call(rpc, 'idleFromPsd', { pid, nodeId: n.id })
          if (!r?.ok) { setPsdStat(n.id, '失败：' + String(r?.error || '未知')); return }
          setPsdStat(n.id, `好了 · ${r.foreground ?? r.layer_count ?? 0} 层 · 已生成 Godot / 预览`)
          setReloadKeyLocal((k) => k + 1)
        } catch (e) { setPsdStat(n.id, '失败：' + String(e?.message || e)) }
      }

      /* 卡片上能选的模型 = 设置页勾选过的图像模型（按供应商）。
         一次性取回来，不按卡片去问 —— 画布上开十张卡片不该发十次请求。
         外面预加载了就先用（宿主/测试可以喂，省一次往返）。 */
      const GEN_KINDS = [['image', '图片'], ['video', '视频'], ['audio', '音频']]
      const GEN_KIND_LABEL = { image: '生图', video: '生视频', audio: '生音频' }
      const [modelChoices, setModelChoices] = useState(props.modelChoices || [])
      useEffect(() => {
        if (!rpc) return
        let alive = true
        ;(async () => {
          try {
            const d = await call(rpc, 'config', {})
            const cf = d && d.config
            if (!alive || !cf) return
            const list = []
            const reg2 = cf.registry || {}
            Object.keys(cf.providers || {}).forEach((pid) => {
              const p = cf.providers[pid] || {}
              const cat = p.catalog || { items: [] }
              const label = (reg2[pid] || {}).label || pid
              ;(cat.items || []).forEach((it) => {
                // 三类都收：卡片上切到「视频」时要用视频模型。
                // unknown 归到图片那类 —— 判不出来的多半是生图模型，
                // 而"没得选"比"选错了再报错"更让人困惑。
                if (it.on) {
                  // 价格一起带上：卡片上要显示"这一下大概多少钱"。
                  const meta = cat.priceMeta || {}
                  list.push({ pid, id: it.id, label,
                              kind: it.kind === 'unknown' ? 'image' : it.kind,
                              price: typeof it.price === 'number' ? it.price : null,
                              priceFrom: !!it.priceFrom,
                              mj: !!it.mj,
                              currency: meta.currency || 'USD' })
                }
              })
            })
            setModelChoices(list)
            setCfgFollow({
              active: cf.active || '',
              model: ((cf.providers || {})[cf.active] || {}).model || '',
            })
          } catch { /* 读不到就只显示"跟随设置"，不生图以外的错 */ }
        })()
        return () => { alive = false }
      }, [rpc])

      /* ══ MJ 生图卡片的专属参数 ══
         参数表在后端 src/mjparams.py（mjSpec 端点）—— 前端只按声明画控件；
         哪些参数当前版本能用、范围多少、为什么灰掉，都从那里来，不在这里抄第二份。 */
      const [mjSpec, setMjSpec] = useState(props.mjSpec || null)
      const [mjOpen, setMjOpen] = useState('')
      const [mjAnchor, setMjAnchor] = useState({ left: 12, top: 120, above: 0, below: 0 })
      /* 叠图（Image Prompt）：MJ 卡片有连线进来的参考图时，footer 上「MJ 参数」旁
         多一个「叠图」按钮 —— 显示张数 / iw 权重，点开调权重（就是 MJ 的 --iw）。 */
      const [imgOpen, setImgOpen] = useState('')
      const [imgAnchor, setImgAnchor] = useState({ left: 12, top: 120, above: 0, below: 0 })
      const [cfgFollow, setCfgFollow] = useState(props.cfgFollow || null)
      /* 风格库（可视化选风格）：data/styles.json → 名字 + P 值（personalize code）+ 参考图。
         第一次打开「MJ 参数」面板时才取（参考图缩略图几百 KB，不必每次进画布都拉）。 */
      const [mjStyles, setMjStyles] = useState(props.mjStyles || null)
      const [styleHover, setStyleHover] = useState(null)   // { id, left, top } | null
      const [styleCopied, setStyleCopied] = useState('')   // 刚复制成功的 P 值（按钮上短暂显示「已复制」）
      /* 风格库编辑（2026-12-27 用户：情绪板可以无限创建，风格要能自己加 / 改 / 删）：
         styleEdit = 正在编辑的那一条（null = 没开编辑框）
         stylePick = 正在从素材库里选图（target: 'refs' 参考图 | 'cover' 封面） */
      const [styleEdit, setStyleEdit] = useState(null)
      const [stylePick, setStylePick] = useState(null)
      const styleHoverTimer = useRef(null)
      /* 预览浮层是可以点「复制」的 —— 鼠标从卡片移到浮层上不能算「离开」：
         卡片 mouseleave 延迟 220ms 再关，浮层 mouseenter 时取消这个定时。 */
      const keepStyleHover = () => { clearTimeout(styleHoverTimer.current) }
      const dropStyleHoverSoon = () => {
        clearTimeout(styleHoverTimer.current)
        styleHoverTimer.current = setTimeout(() => setStyleHover(null), 220)
      }
      const copyStyleCode = async (code) => {
        let ok = false
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard
              && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(code)
            ok = true
          }
        } catch { ok = false }
        if (!ok) {
          /* 剪贴板 API 不可用（没焦点 / 非安全上下文）→ 退回老办法 */
          try {
            const ta = document.createElement('textarea')
            ta.value = code
            ta.style.position = 'fixed'
            ta.style.opacity = '0'
            document.body.appendChild(ta)
            ta.select()
            ok = document.execCommand('copy')
            document.body.removeChild(ta)
          } catch { ok = false }
        }
        setStyleCopied(ok ? code : '')
        if (ok) {
          setTimeout(() => setStyleCopied((c) => (c === code ? '' : c)), 1600)
        }
      }
      /* ══ 风格库编辑（新建 / 修改 / 复制 / 删除 / 选图）══
         情绪板可以无限创建 —— 每一条风格 = 名字 + P 值（personalize code）+ 参考图 + 封面。
         存在 <数据根>/data/styles.json，走 mjStyleSave / mjStyleDelete。 */
      const openStyleEditor = (st, mode) => {
        setStyleHover(null)
        if (st) {
          setStyleEdit({
            id: mode === 'copy' ? '' : (st.id || ''),
            name: mode === 'copy' ? (st.name + ' 副本') : (st.name || ''),
            code: st.code || '',
            note: st.note || '',
            cover: st.coverPath || '',
            coverThumb: st.cover || '',
            refs: (st.refs || []).map((r) => ({ path: r.path, thumb: r.thumb })),
            busy: false, error: '', confirmDel: false,
          })
        } else {
          setStyleEdit({ id: '', name: '', code: '', note: '', cover: '', coverThumb: '',
                        refs: [], busy: false, error: '', confirmDel: false })
        }
      }
      const styleEditSet = (patch) => setStyleEdit((cur) => (cur ? { ...cur, ...patch } : cur))
      const saveStyleEdit = async () => {
        const e = styleEdit
        if (!e || e.busy) return
        const name = String(e.name || '').trim()
        const code = String(e.code || '').trim()
        if (!name) { styleEditSet({ error: '给风格起个名字' }); return }
        if (!code) { styleEditSet({ error: '填上 P 值（MJ 情绪板 / 个性化 code）' }); return }
        styleEditSet({ busy: true, error: '', confirmDel: false })
        try {
          const r = await call(rpc, 'mjStyleSave', { style: {
            id: e.id || undefined, name, code, note: e.note || '',
            cover: e.cover || '', refs: (e.refs || []).map((x) => x.path),
          } })
          if (!r?.ok) throw new Error(r?.error || '保存失败')
          setMjStyles(r.styles || [])
          setStyleEdit(null)
        } catch (err) {
          setStyleEdit((cur) => (cur ? { ...cur, busy: false, error: String(err?.message || err) } : cur))
        }
      }
      const deleteStyleEdit = async () => {
        const e = styleEdit
        if (!e || !e.id || e.busy) return
        if (!e.confirmDel) { styleEditSet({ confirmDel: true, error: '' }); return }
        styleEditSet({ busy: true, error: '' })
        try {
          const r = await call(rpc, 'mjStyleDelete', { id: e.id })
          if (!r?.ok) throw new Error(r?.error || '删除失败')
          setMjStyles(r.styles || [])
          setStyleEdit(null)
        } catch (err) {
          setStyleEdit((cur) => (cur ? { ...cur, busy: false, error: String(err?.message || err) } : cur))
        }
      }
      const openStylePicker = async (target) => {
        setStylePick({ target, loading: true, assets: [], thumbs: {}, error: '', q: '' })
        try {
          const d = await call(rpc, 'assets', { limit: 300 })
          const assets = (d?.assets || []).filter((a) => a && a.file)
          let thumbs = {}
          try {
            const ib = await call(rpc, 'imageBatch', { pid: '', limit: 300 })
            for (const [path, b64] of Object.entries(ib?.images || {})) {
              thumbs[path] = 'data:image/jpeg;base64,' + b64
            }
          } catch { /* 没缩略图也能选（显示名字） */ }
          setStylePick({ target, loading: false, assets, thumbs, error: '', q: '' })
        } catch (err) {
          setStylePick({ target, loading: false, assets: [], thumbs: {}, error: String(err?.message || err), q: '' })
        }
      }
      const pickStyleImage = (a) => {
        const sp = stylePick || {}
        const th = (sp.thumbs || {})[a.file] || ''
        setStyleEdit((cur) => {
          if (!cur) return cur
          if (sp.target === 'cover') return { ...cur, cover: a.file, coverThumb: th }
          if ((cur.refs || []).some((r) => r.path === a.file)) return cur
          return { ...cur, refs: [...(cur.refs || []), { path: a.file, thumb: th }] }
        })
        setStylePick(null)
      }
      useEffect(() => {
        if (!rpc || mjSpec) return
        let alive = true
        ;(async () => {
          try {
            const r = await call(rpc, 'mjSpec', {})
            if (alive && r && r.ok) setMjSpec(r)
          } catch { /* 读不到就退化成没有 MJ 面板 */ }
        })()
        return () => { alive = false }
      }, [rpc])
      useEffect(() => {
        /* 一进画布就取一次（约 55KB）：卡片摘要要立刻能显示「风格 示例风格」，
           不能等打开 MJ 参数面板才认识这个 P 值（否则摘要先显示一串 code）。 */
        if (!rpc || mjStyles) return
        let alive = true
        ;(async () => {
          try {
            const r = await call(rpc, 'mjStyles', {})
            if (alive) setMjStyles((r && r.styles) || [])
          } catch {
            /* 取不到就留 null —— 下次打开面板再试。
               别写成 []：那样「没有风格库」和「这次没取到」就分不清，再也不重试了。 */
          }
        })()
        return () => { alive = false }
      }, [rpc])
      const styleForCode = (code) => {
        const c = String(code || '').trim()
        if (!c) return null
        return (mjStyles || []).find((s) => s && s.code === c) || null
      }

      /* 模型名是不是 MJ 系：后端目录里带了 mj 标记就用它；没有（老配置/测试）按名字兜底 */
      const isMjModelName = (id) => {
        const s = String(id || '').toLowerCase()
        return s === 'mj' || s.indexOf('midjourney') >= 0 || s.indexOf('niji') >= 0
          || s.indexOf('-mj') >= 0 || s.indexOf('mj-') >= 0 || s.indexOf('mj_') >= 0
      }
      const isMjChoice = (pid, id) => {
        const e = modelChoices.find((o) => o.pid === pid && o.id === id)
        if (e && e.mj !== undefined) return !!e.mj
        return isMjModelName(id)
      }
      const followChoice = () => {
        if (!cfgFollow) return null
        const pid = cfgFollow.active
        if (cfgFollow.model) return { pid, id: cfgFollow.model }
        const f = modelChoices.find((o) => o.pid === pid && (o.kind || 'image') === 'image')
        return f ? { pid, id: f.id } : null
      }
      const mjActive = (c, kind) => {
        if (kind !== 'image') return false
        const m = c.model ? { pid: c.provider || '', id: c.model } : followChoice()
        return !!(m && isMjChoice(m.pid, m.id))
      }
      const mjParamSpec = (key) => {
        const list = (mjSpec && mjSpec.params) || []
        return list.find((p) => p.key === key) || null
      }
      /* ══ 提示词里的 MJ 原生参数（--v 7 --s 250 --no cats …）══
         和后端 src/mjparams.py 的 parse_flags 同一套别名。解析出来是为了：
         ① 面板能显示并高亮「提示词里写的 = 生效的」；
         ② 改面板时能把对应的 flag 改回提示词（提示词仍是来源，不会两边打架）。
         认不出的 flag（--oref / --ow / --thinking …）留在提示词里，照常发给接口。 */
      const MJ_FLAG_ALIAS = {
        ar: 'ar', aspect: 'ar', v: 'version', version: 'version', niji: 'version',
        s: 'stylize', stylize: 'stylize', c: 'chaos', chaos: 'chaos',
        w: 'weird', weird: 'weird', q: 'quality', quality: 'quality',
        seed: 'seed', no: 'no', sref: 'sref', sw: 'sw', cref: 'cref', cw: 'cw',
        dref: 'dref', dw: 'dw', r: 'repeat', repeat: 'repeat', stop: 'stop',
        iw: 'iw', p: 'personalize', personalize: 'personalize', profile: 'personalize',
      }
      const MJ_FLAG_BOOL = { raw: 'raw', hd: 'hd', draft: 'draft', tile: 'tile' }
      const MJ_FLAG_SPEED = { fast: 'fast', relax: 'relax', turbo: 'turbo' }
      const MJ_FLAG_CANON = {
        ar: 'ar', version: 'v', stylize: 's', chaos: 'c', weird: 'w', quality: 'q',
        seed: 'seed', no: 'no', sref: 'sref', sw: 'sw', cref: 'cref', cw: 'cw',
        dref: 'dref', dw: 'dw', repeat: 'r', stop: 'stop', iw: 'iw',
        personalize: 'p', raw: 'raw', hd: 'hd', draft: 'draft', tile: 'tile',
      }
      const isFlagTok = (t) => /^--[A-Za-z]/.test(t)
      const mjFlagKeyOf = (name) => {
        if (MJ_FLAG_SPEED[name]) return 'speed'
        if (MJ_FLAG_BOOL[name]) return MJ_FLAG_BOOL[name]
        if (name === 'style') return 'raw'
        return MJ_FLAG_ALIAS[name] || ''
      }
      const mjParseFlags = (text) => {
        const toks = String(text || '').split(/\s+/).filter(Boolean)
        const flags = {}
        const unknown = []
        const kept = []
        let i = 0
        while (i < toks.length) {
          const tok = toks[i]
          if (!isFlagTok(tok)) { kept.push(tok); i++; continue }
          const name = tok.slice(2).toLowerCase()
          let j = i + 1
          const vals = []
          while (j < toks.length && !isFlagTok(toks[j])) { vals.push(toks[j]); j++ }
          const val = vals.join(' ').trim()
          const raw = toks.slice(i, j)
          i = j
          if (MJ_FLAG_SPEED[name]) { flags.speed = MJ_FLAG_SPEED[name]; continue }
          if (MJ_FLAG_BOOL[name]) {
            if (name === 'tile' && val) unknown.push(...raw)
            else flags[MJ_FLAG_BOOL[name]] = true
            continue
          }
          if (name === 'style') {
            if (val.toLowerCase() === 'raw') flags.raw = true
            else unknown.push(...raw)
            continue
          }
          const key = MJ_FLAG_ALIAS[name]
          if (!key) { unknown.push(...raw); continue }
          if (key === 'version') {
            if (name === 'niji') {
              flags.version = 'niji ' + (val.replace(/^v/i, '').trim() || '7')
            } else {
              const v = val.replace(/^v/i, '').trim()
              if (v) flags.version = v
              else unknown.push(...raw)
            }
            continue
          }
          if (key === 'ar') {
            if (/^\d+:\d+$/.test(val)) flags.ar = val
            else unknown.push(...raw)
            continue
          }
          if (!val && key !== 'no') { unknown.push(...raw); continue }
          flags[key] = val
        }
        return { clean: kept.join(' '), flags, unknown }
      }
      const mjPromptFlags = (c) => mjParseFlags((c && c.prompt) || '').flags
      const mjFromPrompt = (c, key) => (key in mjPromptFlags(c))
      /* 把提示词里 key 对应的 flag 改成 value（没有这个 flag 就原样返回）。
         value 为空 / false → 去掉这个 flag；重复写的只留一个。 */
      const mjRewriteFlag = (text, key, value) => {
        const toks = String(text || '').split(/\s+/).filter(Boolean)
        const out = []
        let done = false
        let i = 0
        while (i < toks.length) {
          const tok = toks[i]
          if (!isFlagTok(tok)) { out.push(tok); i++; continue }
          const name = tok.slice(2).toLowerCase()
          let j = i + 1
          while (j < toks.length && !isFlagTok(toks[j])) j++
          const raw = toks.slice(i, j)
          i = j
          if (mjFlagKeyOf(name) !== key) { out.push(...raw); continue }
          if (done) continue
          done = true
          const isBool = key === 'raw' || key === 'hd' || key === 'draft' || key === 'tile'
          if (isBool) {
            const on = value === true || value === '1' || value === 'true' || value === 'on'
            if (on) out.push('--' + key)
            continue
          }
          if (value === '' || value === false || value === null || value === undefined) continue
          if (key === 'speed') out.push('--' + String(value))
          else if (key === 'version') {
            const v = String(value)
            if (v.indexOf('niji') === 0) out.push('--niji', v.slice(5).trim() || '7')
            else out.push('--v', v)
          } else if (key === 'ar') out.push('--ar', String(value))
          else out.push('--' + (MJ_FLAG_CANON[key] || key), String(value))
        }
        return out.join(' ')
      }
      const mjFlagText = (key, value) => {
        if (key === 'version') {
          const v = String(value || '')
          if (!v) return ''
          return v.indexOf('niji') === 0 ? '--niji ' + v.slice(5).trim() : '--v ' + v
        }
        if (key === 'raw' || key === 'hd' || key === 'draft' || key === 'tile') {
          return value ? '--' + key : ''
        }
        if (key === 'speed') return value ? '--' + value : ''
        if (value === '' || value === undefined || value === null) return ''
        return '--' + (MJ_FLAG_CANON[key] || key) + ' ' + value
      }
      /* 生效值：提示词里的 flag 优先 → 卡片上存的（version 存空串 = 不指定，也是有效选择）→ 默认 */
      const mjVal = (c, key) => {
        const p = c.params || {}
        const sp = mjParamSpec(key)
        const pf = mjPromptFlags(c)
        let raw
        let has = false
        if (key in pf) { raw = pf[key]; has = true }
        else if (key in p) { raw = p[key]; has = true }
        if (!has) return sp ? sp.default : ''
        if (sp && sp.type === 'toggle') {
          return raw === true || raw === '1' || raw === 'true' || raw === 'on'
        }
        if (sp && (sp.type === 'range' || sp.type === 'number')) {
          const x = Number(raw)
          return Number.isFinite(x) ? x : sp.default
        }
        return raw === undefined || raw === null ? '' : String(raw)
      }
      const mjSupports = (c, key) => {
        if (!mjSpec) return true
        const v = String(mjVal(c, 'version') || '')
        const sup = (mjSpec.support || {})[v]
        if (!sup) return true
        return sup[key] !== false
      }
      const mjWhyNot = (c, key) => {
        const v = String(mjVal(c, 'version') || '')
        const t = (mjSpec && mjSpec.whyNot) || {}
        return (t[v] && t[v][key]) || '当前版本不支持'
      }
      const mjSet = (n, key, value) => {
        const prompt = (n.cfg || {}).prompt || ''
        const pf = mjPromptFlags(n.cfg || {})
        if (key in pf) {
          // 这个参数是提示词里写的 → 改提示词本身（提示词仍是来源，不会两边打架）
          updateGen(n.id, { prompt: mjRewriteFlag(prompt, key, value) })
          return
        }
        const next = { ...((n.cfg || {}).params || {}) }
        /* 取消一个选择（空串）→ 从 params 里删掉，不留空字段。
           version 例外：空串 = 「不指定（接口默认）」，本身就是一个有效选择。 */
        if (value === '' && key !== 'version') delete next[key]
        else next[key] = value
        updateGen(n.id, { params: next })
      }
      const mjReset = (n) => {
        const prompt = (n.cfg || {}).prompt || ''
        const toks = prompt.split(/\s+/).filter(Boolean)
        const out = []
        let i = 0
        while (i < toks.length) {
          if (!isFlagTok(toks[i])) { out.push(toks[i]); i++; continue }
          let j = i + 1
          while (j < toks.length && !isFlagTok(toks[j])) j++
          if (!mjFlagKeyOf(toks[i].slice(2).toLowerCase())) out.push(...toks.slice(i, j))
          i = j
        }
        updateGen(n.id, { prompt: out.join(' '), params: {} })
      }
      const mjBadge = (c) => {
        if (!mjSpec) return 0
        let k = 0
        for (const sp of (mjSpec.params || [])) {
          if (sp.key === 'version') continue
          if (!mjSupports(c, sp.key)) continue
          const v = mjVal(c, sp.key)
          if (sp.type === 'toggle') { if (v) k++ } else if (String(v) !== String(sp.default)) k++
        }
        return k
      }
      const mjShort = (sp) => String(sp.label || sp.key).split(' ')[0]
      const mjSummary = (c) => {
        if (!mjSpec) return ''
        const parts = []
        const v = String(mjVal(c, 'version') || '')
        parts.push(v ? (v.indexOf('niji') === 0 ? 'Niji ' + v.slice(5) : 'V' + v) : '接口默认版本')
        for (const sp of (mjSpec.params || [])) {
          if (sp.key === 'version') continue
          if (!mjSupports(c, sp.key)) continue
          const val = mjVal(c, sp.key)
          if (sp.type === 'toggle') { if (val) parts.push(mjShort(sp)); continue }
          if (val === '' || String(val) === String(sp.default)) continue
          /* personalize 是风格库里的某个 P 值 → 摘要写风格名（示例风格），不写一串 code */
          if (sp.key === 'personalize') {
            const st = styleForCode(val)
            if (st) { parts.push('风格 ' + st.name); continue }
          }
          parts.push(mjShort(sp) + ' ' + val)
        }
        const pfc = mjPromptFlags(c)
        const pn = Object.keys(pfc).filter((k) => k !== 'ar').length
        if (pn > 0) parts.push('提示词 ' + pn + ' 项')
        return parts.join(' · ')
      }
      const openMjPanel = (n, ev) => {
        if (mjOpen === n.id) { setMjOpen(''); return }
        if (imgOpen) setImgOpen('')           // 两个面板不同时开
        let a = { left: 12, top: 120, above: 0, below: 0 }
        try {
          const el = ev && ev.currentTarget
          const r = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null
          const vw = (typeof window !== 'undefined' && window.innerWidth) || 1200
          const vh = (typeof window !== 'undefined' && window.innerHeight) || 800
          if (r) {
            a = {
              left: Math.max(8, Math.min(r.left, vw - 380)), top: r.top,
              above: vh - r.top + 6, below: r.bottom + 6,
            }
          }
        } catch { /* 没有 DOM 就落默认位置 */ }
        setMjAnchor(a)
        setMjOpen(n.id)
      }
      /* 叠图（Image Prompt）：MJ 卡片连进来的参考图 → 垫图 image_urls + 权重 iw。
         footer 上的「叠图」按钮显示张数与当前 iw，点开调权重（和 MJ 的 --iw 是同一个）。 */
      const fmtIw = (v) => {
        const x = Number(v)
        return Number.isFinite(x) ? String(Math.round(x * 10) / 10) : '1'
      }
      const openImgPanel = (n, ev) => {
        if (imgOpen === n.id) { setImgOpen(''); return }
        if (mjOpen) setMjOpen('')
        let a = { left: 12, top: 120, above: 0, below: 0 }
        try {
          const el = ev && ev.currentTarget
          const r = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null
          const vw = (typeof window !== 'undefined' && window.innerWidth) || 1200
          const vh = (typeof window !== 'undefined' && window.innerHeight) || 800
          if (r) {
            a = {
              left: Math.max(8, Math.min(r.left, vw - 340)), top: r.top,
              above: vh - r.top + 6, below: r.bottom + 6,
            }
          }
        } catch { /* 没有 DOM 就落默认位置 */ }
        setImgAnchor(a)
        setImgOpen(n.id)
      }
      /* 按 mjSpec 画一个 MJ 参数控件；当前版本不支持 → 灰掉 + 写明原因 */
      const mjControl = (n, sp) => {
        const c = n.cfg || {}
        const dis = !mjSupports(c, sp.key)
        const val = mjVal(c, sp.key)
        const why = dis ? mjWhyNot(c, sp.key) : (sp.hint || '')
        /* 提示词里写了这个参数（--s 250 …）→ 高亮 + 标「提示词」，改它会同步改提示词 */
        const fromP = mjFromPrompt(c, sp.key)
        const flagTxt = fromP ? mjFlagText(sp.key, val) : ''
        const hintLine = (fromP && flagTxt ? '提示词里写的 ' + flagTxt + ' · ' : '')
          + (why || '')
        const common = {
          onMouseDown: (e) => e.stopPropagation(),
          disabled: dis,
          title: why,
        }
        const inputStyle = {
          font: 'inherit', fontSize: 10.5, padding: '3px 6px', borderRadius: 6,
          border: '1px solid ' + (fromP ? 'rgba(242,185,84,.7)' : 'rgba(255,255,255,.14)'),
          background: fromP ? 'rgba(242,185,84,.08)' : 'rgba(0,0,0,.3)',
          color: dis ? '#5c626b' : '#dfe3e8', outline: 'none', boxSizing: 'border-box',
          opacity: dis ? 0.55 : 1,
        }
        let ctl = null
        if (sp.type === 'select') {
          ctl = h('select', {
            ...common, value: String(val), style: { ...inputStyle, flex: 1, minWidth: 0 },
            onChange: (e) => mjSet(n, sp.key, e.target.value),
          }, (sp.options || []).map((o) => h('option', { key: o.value, value: o.value }, o.label)))
        } else if (sp.type === 'toggle') {
          ctl = h('input', {
            ...common, type: 'checkbox', checked: !!val,
            onChange: (e) => mjSet(n, sp.key, e.target.checked ? '1' : '0'),
          })
        } else if (sp.type === 'range') {
          ctl = h('span', {
            style: { display: 'flex', gap: 6, flex: 1, minWidth: 0, alignItems: 'center' },
          },
            h('input', {
              ...common, type: 'range', min: sp.min, max: sp.max, step: sp.step || 1,
              value: String(val), style: { flex: 1, minWidth: 0, accentColor: '#4d9fff' },
              onChange: (e) => mjSet(n, sp.key, e.target.value),
            }),
            h('input', {
              ...common, type: 'number', min: sp.min, max: sp.max, step: sp.step || 1,
              value: String(val), style: { ...inputStyle, width: 58 },
              onChange: (e) => mjSet(n, sp.key, e.target.value),
            }))
        } else if (sp.type === 'number') {
          ctl = h('input', {
            ...common, type: 'number', min: sp.min, max: sp.max, step: sp.step || 1,
            value: val === '' || val === undefined || val === null ? '' : String(val),
            placeholder: sp.placeholder || '',
            style: { ...inputStyle, flex: 1, minWidth: 0 },
            onChange: (e) => mjSet(n, sp.key, e.target.value),
          })
        } else {
          ctl = h('input', {
            ...common, type: 'text', value: String(val || ''),
            placeholder: sp.placeholder || '', spellCheck: false,
            style: { ...inputStyle, flex: 1, minWidth: 0 },
            onChange: (e) => mjSet(n, sp.key, e.target.value),
          })
        }
        return h('div', {
          key: 'mj:' + sp.key,
          className: fromP ? 'mj-from-prompt' : '',
          style: {
            padding: fromP ? '4px 4px 4px 6px' : '4px 0',
            background: fromP ? 'rgba(242,185,84,.06)' : 'transparent',
            borderLeft: fromP ? '2px solid #f2b954' : '2px solid transparent',
            borderRadius: 4,
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h('span', {
              style: {
                width: 104, flex: '0 0 auto', fontSize: 10.5,
                color: dis ? '#5c626b' : '#cfd4da',
              },
            }, sp.label),
            ctl,
            fromP ? h('span', {
              title: '这个值来自提示词里的 ' + flagTxt + '；在这里改会同步改提示词',
              style: {
                flex: '0 0 auto', fontSize: 9, lineHeight: 1.6, padding: '0 5px',
                borderRadius: 6, background: 'rgba(242,185,84,.18)', color: '#f2b954',
                border: '1px solid rgba(242,185,84,.45)',
              },
            }, '提示词') : null),
          hintLine ? h('div', {
            style: {
              marginLeft: 112, marginTop: 2, fontSize: 9.5, lineHeight: 1.6,
              color: dis ? '#c98a2e' : (fromP ? '#b9954f' : '#5f666f'),
            },
          }, hintLine) : null)
      }
      /* ══ 风格（Styles）—— 可视化选风格 ══
         风格库在 <数据根>/data/styles.json：名字 + P 值（personalize code）+ 参考图 + 效果示例。
         卡片 = 封面缩略图 + 名字；鼠标放上去弹出预览（情绪板参考图、套用后的效果示例、P 值）；
         点一下套用（personalize = code，跟着「最后一次选择」记住），再点一下取消。
         没有风格库就不显示这一段，不打扰。 */
      const styleChip = (n, st) => {
        const c = n.cfg || {}
        const on = String(mjVal(c, 'personalize') || '').trim() === st.code
        const showHover = (e) => {
          keepStyleHover()
          let left = 12
          let top = 120
          try {
            const r = e.currentTarget.getBoundingClientRect()
            const vw = (typeof window !== 'undefined' && window.innerWidth) || 1200
            const vh = (typeof window !== 'undefined' && window.innerHeight) || 800
            left = Math.max(8, Math.min(r.left, vw - 336))
            top = r.bottom + 8
            if (top + 420 > vh) top = Math.max(8, r.top - 428)
          } catch { /* 没 DOM 就落默认位置 */ }
          setStyleHover({ id: st.id, left, top })
        }
        return h('div', {
          key: 'style:' + st.id,
          role: 'button',
          tabIndex: 0,
          className: 'yc-style-chip' + (on ? ' on' : ''),
          title: st.name + ' · P ' + st.code + ' · 悬停看参考，点击套用',
          onMouseDown: (e) => e.stopPropagation(),
          onMouseEnter: showHover,
          onMouseLeave: dropStyleHoverSoon,
          onClick: (e) => {
            e.stopPropagation()
            mjSet(n, 'personalize', on ? '' : st.code)
          },
        },
          st.cover ? h('img', { src: st.cover, alt: '', draggable: false }) : null,
          h('span', { className: 'nm' }, (on ? '✓ ' : '') + st.name),
          /* 编辑这个小按钮（悬停才显形）：改名字 / P 值 / 参考图 / 封面 */
          h('button', {
            type: 'button', className: 'yc-style-edit', title: '编辑这个风格',
            onMouseDown: (e) => e.stopPropagation(),
            onClick: (e) => { e.stopPropagation(); openStyleEditor(st) },
          }, '✎'))
      }
      const renderStyleSection = (n) => {
        const list = mjStyles || []
        if (mjStyles === null) return null
        return h('div', { key: 'styles', style: { marginTop: 4 } },
          h('div', {
            style: {
              fontSize: 10, color: '#7d848e', letterSpacing: '.04em', margin: '10px 0 4px',
              display: 'flex', alignItems: 'center', gap: 6,
            },
          }, '风格 Styles',
            h('button', {
              type: 'button', className: 'yc-style-new',
              title: '新建一个风格：名字 + P 值（情绪板 / 个性化 code）+ 参考图',
              onMouseDown: (e) => e.stopPropagation(),
              onClick: (e) => { e.stopPropagation(); openStyleEditor(null, 'new') },
            }, '＋ 新建'),
            h('span', { style: { flex: 1 } }),
            h('span', { style: { color: '#5f666f', fontSize: 9.5 } }, '悬停看参考 · 点击套用 · ✎ 编辑')),
          list.length
            ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                list.map((st) => styleChip(n, st)))
            : h('div', {
                style: { fontSize: 10, color: '#5f666f', lineHeight: 1.7, padding: '2px 0 4px' },
              }, '还没有风格 —— 点「＋ 新建」加一个你的情绪板 / 个性化 P 值'))
      }
      /* 悬停预览：fixed 浮层。能停住鼠标（要点 P 值旁的「复制」）；
         鼠标离开卡片 + 浮层后 220ms 才收起。 */
      const renderStyleHover = () => {
        if (!mjOpen || !styleHover || !mjStyles) return null
        const st = (mjStyles || []).find((x) => x.id === styleHover.id)
        if (!st) return null
        const refs = st.refs || []
        const copied = styleCopied === st.code
        const box = h('div', {
          className: 'yc-style-pop',
          style: { position: 'fixed', left: styleHover.left, top: styleHover.top,
                   width: 320, zIndex: 82 },
          onMouseEnter: keepStyleHover,
          onMouseLeave: dropStyleHoverSoon,
          onMouseDown: (e) => e.stopPropagation(),
          onClick: (e) => e.stopPropagation(),
        },
          h('div', { className: 'hd' },
            h('b', null, st.name),
            h('span', { className: 'tag' }, '风格'),
            h('span', { style: { flex: 1 } }),
            h('span', { style: { fontSize: 9.5, color: '#7d848e' } }, '情绪板 / 个性化')),
          refs.map((r, i) => h('img', {
            key: 'ref' + i, className: 'ref', src: r.thumb, alt: '', draggable: false,
          })),
          h('div', { className: 'meta prow' },
            h('span', { style: { flex: '0 0 auto', color: '#7d848e' } }, 'P'),
            h('code', null, st.code),
            h('span', { style: { flex: 1 } }),
            h('button', {
              type: 'button',
              className: 'yc-style-copy' + (copied ? ' on' : ''),
              title: '复制这个 P 值（personalize code）',
              onMouseDown: (e) => e.stopPropagation(),
              onClick: (e) => { e.stopPropagation(); copyStyleCode(st.code) },
            }, copied ? '✓ 已复制' : '复制')),
          st.note ? h('div', { className: 'meta' }, st.note) : null,
          h('div', { className: 'hint' }, '点一下套用这个风格（写入 personalize / --p）；再点一下取消'))
        return (createPortal && typeof document !== 'undefined' && document.body)
          ? createPortal(box, document.body) : box
      }
      /* 风格编辑框（modal）：名字 / P 值 / 备注 / 参考图 / 封面。 */
      const renderStyleEditor = () => {
        const e = styleEdit
        if (!e) return null
        const isNew = !e.id
        const inp = {
          font: 'inherit', fontSize: 11.5, padding: '5px 8px', borderRadius: 6,
          border: '1px solid rgba(255,255,255,.16)', background: 'rgba(0,0,0,.3)',
          color: '#e8e9ec', outline: 'none', boxSizing: 'border-box', width: '100%',
        }
        const lab = { fontSize: 10.5, color: '#9aa3ad', margin: '9px 0 3px' }
        const btn = (on, danger) => ({
          font: 'inherit', fontSize: 10.5, padding: '3px 11px', borderRadius: 6,
          cursor: e.busy ? 'default' : 'pointer', opacity: e.busy ? 0.6 : 1,
          background: on ? (danger ? 'rgba(242,84,91,.9)' : 'rgba(77,159,255,.9)') : 'transparent',
          color: on ? '#fff' : (danger ? '#ff9ca1' : '#9aa3ad'),
          border: '1px solid ' + (on ? 'transparent' : (danger ? 'rgba(242,84,91,.45)' : 'rgba(255,255,255,.16)')),
        })
        const box = h('div', {
          className: 'yc-style-modal',
          onMouseDown: (ev) => { if (ev.target === ev.currentTarget && !e.busy) setStyleEdit(null) },
        },
          h('div', {
            className: 'yc-style-dialog', onMouseDown: (ev) => ev.stopPropagation(),
          },
            h('div', { className: 'hd' },
              h('b', null, isNew ? '新建风格' : '编辑风格'),
              h('span', { className: 'n' }, '情绪板 / 个性化 P 值'),
              h('span', { style: { flex: 1 } }),
              h('button', {
                type: 'button', disabled: e.busy,
                onClick: () => { if (!e.busy) setStyleEdit(null) },
              }, '关闭')),
            h('div', { className: 'bd' },
              h('div', { style: lab }, '名字'),
              h('input', {
                type: 'text', value: e.name || '', placeholder: '例如：示例风格',
                spellCheck: false, autoFocus: true,
                onChange: (ev) => styleEditSet({ name: ev.target.value, error: '', confirmDel: false }),
                style: inp,
              }),
              h('div', { style: lab }, 'P 值（personalize code）'),
              h('input', {
                type: 'text', value: e.code || '', placeholder: 'm…（MJ 情绪板 ID）或 --p 的 code',
                spellCheck: false,
                onChange: (ev) => styleEditSet({ code: ev.target.value, error: '', confirmDel: false }),
                style: inp,
              }),
              h('div', { style: { fontSize: 9.5, color: '#5f666f', lineHeight: 1.6, marginTop: 3 } },
                '在 MJ 官网 → Moodboards / Personalize 页复制 ID（形如 m…）或之前用过的 --p code；'
                + '它会写进卡片的 personalize 字段。'),
              h('div', { style: lab }, '备注（可选）'),
              h('input', {
                type: 'text', value: e.note || '', placeholder: '例如：示例风格-六人组 · 情绪板',
                spellCheck: false,
                onChange: (ev) => styleEditSet({ note: ev.target.value, error: '', confirmDel: false }),
                style: inp,
              }),
              h('div', { style: lab }, '参考图（悬停时显示的大图）'),
              h('div', { className: 'refs' },
                (e.refs || []).map((r, i) => h('div', { key: 'sr:' + r.path + ':' + i, className: 'refbox' },
                  (r.thumb || srcs[r.path]) ? h('img', { src: r.thumb || srcs[r.path], alt: '', draggable: false }) : null,
                  h('button', {
                    type: 'button', className: 'rm', title: '移除这张参考图',
                    onClick: () => styleEditSet({ refs: (e.refs || []).filter((_, k) => k !== i), error: '', confirmDel: false }),
                  }, '×'))),
                h('button', {
                  type: 'button', className: 'add',
                  onClick: () => openStylePicker('refs'),
                }, '＋ 从素材库选图')),
              h('div', { style: lab }, '封面（卡片上的小图；不选就用第一张参考图）'),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                e.coverThumb ? h('img', {
                  src: e.coverThumb, alt: '', draggable: false,
                  style: { width: 84, height: 42, objectFit: 'cover', borderRadius: 5, display: 'block' },
                }) : h('span', { style: { fontSize: 10, color: '#5f666f' } }, '未选封面'),
                h('button', {
                  type: 'button', className: 'yc-style-copy',
                  onClick: () => openStylePicker('cover'),
                }, '选封面'),
                e.cover ? h('button', {
                  type: 'button', className: 'yc-style-copy',
                  onClick: () => styleEditSet({ cover: '', coverThumb: '', confirmDel: false }),
                }, '清除') : null),
              e.error ? h('div', { className: 'err' }, e.error) : null),
            h('div', { className: 'ft' },
              isNew ? null : h('button', {
                type: 'button', style: btn(false, true), disabled: e.busy,
                onClick: () => deleteStyleEdit(),
              }, e.confirmDel ? '确认删除？' : '删除'),
              isNew ? null : h('button', {
                type: 'button', style: btn(false, false), disabled: e.busy,
                onClick: () => {
                  const st = (mjStyles || []).find((x) => x.id === e.id)
                  if (st) openStyleEditor(st, 'copy')
                },
              }, '复制一份'),
              h('span', { style: { flex: 1 } }),
              h('button', {
                type: 'button', style: btn(false, false), disabled: e.busy,
                onClick: () => { if (!e.busy) setStyleEdit(null) },
              }, '取消'),
              h('button', {
                type: 'button', style: btn(true, false), disabled: e.busy,
                onClick: () => saveStyleEdit(),
              }, e.busy ? '保存中…' : '保存'))))
        return (createPortal && typeof document !== 'undefined' && document.body)
          ? createPortal(box, document.body) : box
      }
      /* 从素材库选图（给风格的参考图 / 封面用）：缩略图 + 名字，点一下选中。 */
      const renderStylePicker = () => {
        const sp = stylePick
        if (!sp) return null
        const q = String(sp.q || '').trim().toLowerCase()
        const list = (sp.assets || []).filter((a) => !q
          || String(a.name || '').toLowerCase().includes(q)
          || String(a.file || '').toLowerCase().includes(q))
        const box = h('div', {
          className: 'yc-style-modal yc-style-picker',
          onMouseDown: (ev) => { if (ev.target === ev.currentTarget) setStylePick(null) },
        },
          h('div', { className: 'yc-style-dialog', onMouseDown: (ev) => ev.stopPropagation() },
            h('div', { className: 'hd' },
              h('b', null, sp.target === 'cover' ? '选封面' : '选参考图'),
              h('span', { className: 'n' }, sp.loading ? '读取中…' : list.length + ' 张'),
              h('span', { style: { flex: 1 } }),
              h('button', { type: 'button', onClick: () => setStylePick(null) }, '关闭')),
            h('div', { className: 'bd' },
              h('input', {
                type: 'text', value: sp.q || '', placeholder: '搜名字…',
                onChange: (ev) => setStylePick({ ...sp, q: ev.target.value }),
                style: {
                  font: 'inherit', fontSize: 11, padding: '4px 8px', borderRadius: 6,
                  border: '1px solid rgba(255,255,255,.16)', background: 'rgba(0,0,0,.3)',
                  color: '#e8e9ec', outline: 'none', width: '100%', boxSizing: 'border-box',
                },
              }),
              sp.error ? h('div', { style: { color: '#ff9ca1', fontSize: 11, marginTop: 6 } }, sp.error) : null,
              sp.loading
                ? h('div', { style: { padding: 20, textAlign: 'center', fontSize: 11, color: '#7d848e' } }, '读取中…')
                : h('div', { className: 'grid' },
                    list.map((a) => h('button', {
                      key: a.file, type: 'button', className: 'cell', title: a.name || a.file,
                      onClick: () => pickStyleImage(a),
                    },
                      (sp.thumbs || {})[a.file]
                        ? h('img', { src: (sp.thumbs || {})[a.file], alt: '', draggable: false })
                        : null,
                      h('span', { className: 'nm' }, a.name || String(a.file).split('/').pop())))))))
        return (createPortal && typeof document !== 'undefined' && document.body)
          ? createPortal(box, document.body) : box
      }
      /* 功能插件面板（modal）：插件列表；每个插件有自己的「设置 ›」子页。 */
      const renderCapPanel = () => {
        if (!capOpen) return null
        const list = caps || []
        const close = () => {
          setCapOpen(false); setCapPane(''); setToolSettingsMsg(''); setStoreMsg('')
          toolAutoRef.current = {}
        }
        const toolCur = capPane && capPane.indexOf('tool:') === 0
          ? (storeTools || []).find((t) => t.id === capPane.slice(5)) || null
          : null
        const cur = capPane && !toolCur ? list.find((c) => c.id === capPane) : null
        const VS = {
          lab: { fontSize: 10, color: '#7d848e', width: 52, flex: '0 0 auto' },
          inp: { font: 'inherit', fontSize: 10.5, padding: '2px 6px', borderRadius: 5, flex: 1, minWidth: 0,
                 border: '1px solid rgba(255,255,255,.16)', background: '#1b1e23', color: '#cfd4da', outline: 'none' },
          btn: { font: 'inherit', fontSize: 10.5, padding: '3px 10px', borderRadius: 6, cursor: 'pointer',
                 background: 'rgba(77,159,255,.9)', color: '#fff', border: '1px solid transparent' },
          btn2: { font: 'inherit', fontSize: 10.5, padding: '3px 10px', borderRadius: 6, cursor: 'pointer',
                  background: 'transparent', color: '#8b9199', border: '1px solid rgba(255,255,255,.16)' },
        }
        /* 角色待机自己的设置：识图模型（DeepSeek） */
        const visionBlock = () => h('div', null,
          h('div', { style: { fontSize: 10.5, color: '#7d848e', lineHeight: 1.6, margin: '2px 0 8px' } },
            '用视觉模型看连入的原画，给出一份从底到顶的分层方案并填进卡片的「分层」。'
            + 'Key 只存本机（config/vision.json），不回显、不进仓库。当前接入：DeepSeek（默认 deepseek-flash）。'),
          !visionForm ? h('div', { style: { fontSize: 10.5, color: '#7d848e' } }, '读取中…') :
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
              h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                h('span', { style: VS.lab }, '接口地址'),
                h('input', { type: 'text', value: visionForm.base || '', placeholder: 'https://api.deepseek.com',
                  onChange: (e) => setVisionForm({ ...visionForm, base: e.target.value }), style: VS.inp })),
              h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                h('span', { style: VS.lab }, '模型'),
                h('input', { type: 'text', value: visionForm.model || '', placeholder: 'deepseek-flash',
                  onChange: (e) => setVisionForm({ ...visionForm, model: e.target.value }), style: VS.inp })),
              h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                h('span', { style: VS.lab }, 'API Key'),
                h('input', { type: 'password', value: visionForm.api_key || '', autoComplete: 'off', spellCheck: false,
                  placeholder: (visionInfo?.config?.hasKey ? '已保存（留空不改）' : '填 DeepSeek API Key'),
                  onChange: (e) => setVisionForm({ ...visionForm, api_key: e.target.value }), style: VS.inp })),
              h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                h('button', { type: 'button', onClick: () => saveVision(), style: VS.btn }, '保存识图设置'),
                visionInfo?.config?.hasKey ? h('button', { type: 'button', onClick: () => clearVisionKey(), style: VS.btn2 }, '清除 Key') : null,
                h('span', { style: { fontSize: 10, color: '#7d848e' } }, visionMsg ||
                  (visionInfo?.config?.configured ? ('已配置：' + (visionInfo.config.model || '')) : '未配置（只能回对话里找我规划）')))),
          /* 拆层 Skill（PSD 前期）：分层 / 遮挡判断 / 抠层提示词可换；动画打包内置 */
          h('div', { style: { marginTop: 14, paddingTop: 10, borderTop: '1px solid rgba(255,255,255,.08)' } },
            h('div', { style: { fontSize: 11, color: '#9aa3ad', marginBottom: 4 } }, '拆层方案（Skill）· PSD 前期'),
            h('div', { style: { fontSize: 10.5, color: '#7d848e', lineHeight: 1.6, marginBottom: 6 } },
              '决定 PSD 前期怎么分层、怎么辨别遮挡关系、每层怎么写抠补提示词。'
              + '动画后期（PSD 打包 / Godot 骨骼 / 预览 MP4）始终内置，不受 Skill 影响。'
              + '在卡片上的「拆层方案」下拉里选。'),
            (skills || []).length
              ? (skills || []).map((s) => h('div', {
                  key: 'sk:' + s.id,
                  style: { display: 'flex', alignItems: 'baseline', gap: 6, padding: '3px 0', flexWrap: 'wrap' },
                },
                  h('b', { style: { fontSize: 10.5, color: '#dfe3e8', flex: '0 0 auto' } }, s.name),
                  h('span', { style: { fontSize: 9.5, color: '#5f666f', flex: '0 0 auto' } },
                    (s.builtin ? '内置' : '自定义') + ' · ' + (s.method === 'decompose' ? '整图拆层' : '逐层抠补')),
                  h('span', { style: { fontSize: 10, color: '#7d848e', minWidth: 0 } }, s.description || '')))
              : h('div', { style: { fontSize: 10.5, color: '#7d848e' } }, skills ? '没有可选 Skill' : '读取中…'),
            h('div', { style: { fontSize: 10, color: '#7d848e', lineHeight: 1.6, marginTop: 8 } },
              '想试别的 Skill：把文件夹放到 ', h('code', { style: { color: '#aeb6c0' } }, skillDirUser || '<数据根>/skills/psd/'),
              ' 下面的 ', h('code', { style: { color: '#aeb6c0' } }, '<id>/'), '（skill.json + plan.md / layer.md），'
              + '然后刷新页面即可出现在卡片的「拆层方案」下拉里。'),
            h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 6, flexWrap: 'wrap' } },
              h('button', { type: 'button', onClick: () => openSkillDir(), style: VS.btn2 }, '打开 Skill 文件夹'),
              h('button', { type: 'button', onClick: () => loadSkills(), style: VS.btn2 }, '刷新列表'),
              h('span', { style: { fontSize: 10, color: '#7d848e' } }, skillMsg))))
        const detail = () => h('div', { className: 'yc-style-dialog', onMouseDown: (e) => e.stopPropagation() },
          h('div', { className: 'hd' },
            h('button', { type: 'button', onClick: () => setCapPane('') }, '‹ 返回'),
            h('b', null, (cur.icon || '🧩') + ' ' + cur.title),
            h('span', { className: 'n' }, cur.enabled ? '已开启' : '已关闭'),
            h('span', { style: { flex: 1 } }),
            h('button', { type: 'button', onClick: close }, '关闭')),
          h('div', { className: 'bd' },
            h('div', { style: { fontSize: 11, color: '#9aa3ad', lineHeight: 1.7, marginBottom: 8 } }, cur.hint),
            cur.id === 'idle'
              ? h('div', { style: { fontSize: 10.5, color: '#7d848e', lineHeight: 1.7 } },
                  h('div', { style: { fontSize: 11, color: '#9aa3ad', marginBottom: 6 } }, '角色待机 · 由 DSH Agent 按 GameArt 规则制作'),
                  '卡片上的「开始制作」只是把这张原画交给当前对话的 Agent（相当于替你输入一遍 GameArt 的制作提示词），'
                  + '不再调用单独的识图 API。Agent 会先用 skill 工具加载 gameart-spine-split 与 gameart-godot-idle 规则：'
                  + '先看图给拆层计划（谁挡谁、要补什么、预计 Banana 3 调用次数），你确认后才逐层调用 Banana 3 抠补并验收、'
                  + '打分层 PSD；再按 gameart-godot-idle 规划骨骼、建 Godot 4.5.1 工程并实机验证、录预览 MP4，最后把成果挂回画布。',
                  h('div', { style: { marginTop: 8, color: '#5f666f' } },
                    'Banana 3 通道：游绘设置里已配置的图像模型（卡片「模型」可选）；技能文件在 ',
                    h('code', { style: { color: '#aeb6c0' } }, '数据根\\skills\\agent\\gameart-spine-split 与 gameart-godot-idle'),
                    '。'))
              : cur.id === 'psd_edit'
                ? h('div', { style: { fontSize: 10.5, color: '#7d848e', lineHeight: 1.7 } },
                    'PhotoCraft 是本机的外部 PSD 编辑器（开源，MIT OR Apache-2.0），平时不启动、不占资源；'
                    + '点画布上 PSD 卡片的「🎨 PhotoCraft 编辑」才会打开它。'
                    + '插件本身不需要填任何 Key；装好 PhotoCraft（或设环境变量 YOUHUI_PHOTOCRAFT）后即可用。')
                : cur.id === 'split'
                  ? h('div', { style: { fontSize: 10.5, color: '#7d848e', lineHeight: 1.7 } },
                      '拆图是纯几何操作，没有需要配置的选项。')
                  : null),
          h('div', { className: 'ft' },
            h('span', { style: { fontSize: 10, color: '#5f666f' } }, '插件设置'),
            h('span', { style: { flex: 1 } }),
            h('button', {
              type: 'button', style: { ...VS.btn2, color: cur.enabled ? '#8b9199' : '#9cc8ff' },
              onClick: () => toggleCap(cur.id, !cur.enabled),
            }, cur.enabled ? '关闭这个插件' : '打开这个插件'),
            h('button', { type: 'button', style: VS.btn, onClick: close }, '完成')))
        /* 插件商店卡片：第三方工具（作者 / 许可证 / 来源 / 安装更新 / 启动关闭） */
        const renderToolCard = (t) => {
          const msg = String(toolMsg[t.id] || '')
          const aj = activeInstallJob(t.id)
          const checking = isCheckingTool(t.id)
          const launching = !!toolLaunching[t.id]
          const busy = !!aj
          const canUpdate = !!(t.installed && t.update_available)
          const launchLabel = t.running ? '关闭' : (launching ? '启动中…' : '启动')
          const installLabel = canUpdate
            ? ('更新到 v' + t.latest_version)
            : (!t.installed ? ('下载并安装' + (t.latest_version ? ' v' + t.latest_version : '')) : '')
          return h('div', {
            key: 'tool:' + t.id,
            className: 'yc-cap-card store ' + (t.installed ? 'on' : 'off'),
          },
            h('div', { className: 'yc-cap-top' },
              h('span', { className: 'yc-cap-ic' }, t.icon || '🧩'),
              h('span', { className: 'yc-cap-tt' },
                h('span', { className: 'yc-cap-name' }, t.title),
                h('span', { className: 'yc-cap-st ' + (t.installed ? 'on' : 'off') },
                  t.installed ? ('已安装' + (t.installed_version ? ' v' + t.installed_version : '（版本未知）')) : '未安装'),
                t.running ? h('span', { className: 'yc-cap-st on' }, '运行中') : null,
                canUpdate ? h('span', { className: 'yc-cap-st warn' }, '可更新 v' + t.latest_version) : null),
              h('button', {
                type: 'button', className: 'capset', title: t.title + ' · 设置 / 检查更新',
                onClick: () => { setCapPane('tool:' + t.id); setToolSettingsMsg(''); setStoreMsg('') },
              }, '设置 ›')),
            h('div', { className: 'yc-cap-desc' }, t.hint),
            h('div', { className: 'yc-tool-meta' },
              h('span', null, '作者：' + (t.author || '原作者')),
              h('a', { href: t.license_url || t.repo_url, target: '_blank', rel: 'noreferrer',
                title: '查看许可证原文' }, '许可证：' + (t.license || '未注明')),
              h('a', { href: t.repo_url, target: '_blank', rel: 'noreferrer',
                title: '打开官方仓库' }, 'GitHub 来源 ↗')),
            busy ? h('div', { className: 'yc-tool-progress' },
              h('div', { className: 'yc-tool-prog' },
                h('i', { style: { width: Math.max(0, Math.min(100, Number(aj.percent) || 0)) + '%' } })),
              h('div', { className: 'yc-tool-jobline' },
                h('span', null, String(aj.stage || '处理中…') + (aj.message ? ' · ' + aj.message : '')),
                h('span', null, Math.round(Number(aj.percent) || 0) + '%'))) : null,
            h('div', { className: 'yc-tool-actions' },
              t.installed
                ? h('button', {
                    type: 'button', className: t.running ? undefined : 'primary',
                    disabled: launching || busy || checking,
                    title: t.running ? (t.title + ' 正在运行 · 点这里礼貌关闭（不会强杀）') : ('启动 ' + t.title),
                    onClick: () => (t.running ? closeTool(t) : launchTool(t)),
                  }, launchLabel)
                : null,
              installLabel
                ? h('button', {
                    type: 'button', className: 'primary',
                    disabled: busy || t.running,
                    title: t.running ? '先关闭 ' + t.title + '，再更新' : (t.installed ? '从官方源下载并更新到最新版' : '从官方源下载并安装'),
                    onClick: () => startToolInstall(t),
                  }, installLabel)
                : null,
              h('button', {
                type: 'button', disabled: checking || busy,
                title: '到官方 GitHub 发布页查最新版本',
                onClick: () => checkToolUpdates([t.id], false),
              }, checking ? '检查中…' : '检查更新')),
            msg ? h('div', { className: 'yc-tool-msg' }, msg) : null)
        }

        /* 第三方工具自己的设置页：作者 / 许可证 / 安装位置 / 自动检查更新 / 间隔 */
        const toolDetail = () => {
          const t = toolCur
          const aj = activeInstallJob(t.id)
          const checking = isCheckingTool(t.id)
          const infoRow = (k, v) => h('div', { className: 'yc-tool-inforow' },
            h('span', { className: 'k' }, k), h('span', { className: 'v' }, v))
          return h('div', { className: 'yc-style-dialog', onMouseDown: (e) => e.stopPropagation() },
            h('div', { className: 'hd' },
              h('button', { type: 'button', onClick: () => { setCapPane(''); setToolSettingsMsg('') } }, '‹ 返回'),
              h('b', null, (t.icon || '🧩') + ' ' + t.title + ' · 设置'),
              h('span', { className: 'n' }, t.installed ? ('已安装' + (t.installed_version ? ' v' + t.installed_version : '（版本未知）')) : '未安装'),
              h('span', { style: { flex: 1 } }),
              h('button', { type: 'button', onClick: close }, '关闭')),
            h('div', { className: 'bd' },
              h('div', { style: { fontSize: 10.5, color: '#8b9199', lineHeight: 1.65, margin: '4px 0 10px' } }, t.hint),
              h('div', { className: 'yc-tool-info' },
                infoRow('作者', t.author || '原作者'),
                infoRow('许可证', h('a', { href: t.license_url || t.repo_url, target: '_blank', rel: 'noreferrer' },
                  (t.license || '未注明') + ' ↗')),
                infoRow('来源', h('a', { href: t.repo_url, target: '_blank', rel: 'noreferrer' }, t.repo || t.repo_url)),
                infoRow('安装位置', h('code', null, t.install_dir || '')),
                infoRow('当前版本', t.installed ? (t.installed_version ? ('v' + t.installed_version) : '已安装（版本未知）') : '未安装'),
                infoRow('最新版本', t.latest_version
                  ? ('v' + t.latest_version + (t.update_available ? '（可更新）' : ''))
                  : '还没检查'),
                infoRow('上次检查', t.latest_checked_at
                  ? new Date(Number(t.latest_checked_at) * 1000).toLocaleString()
                  : '还没检查过')),
              t.check_error ? h('div', { style: { fontSize: 10, color: '#ff9ca1', lineHeight: 1.6, marginTop: 4 } },
                '上次检查失败：' + t.check_error) : null,
              h('div', { className: 'yc-tool-config' },
                h('div', { className: 'yc-tool-cfgrow' },
                  h('span', null, '自动检查更新'),
                  h('span', { style: { flex: 1 } }),
                  h('button', {
                    type: 'button', role: 'switch', 'aria-checked': !!t.auto_check,
                    'aria-label': (t.auto_check ? '关闭' : '开启') + '自动检查更新',
                    className: 'capswitch tool-autoswitch' + (t.auto_check ? ' on' : ''),
                    title: t.auto_check ? '点一下关掉自动检查' : '点一下打开自动检查',
                    onClick: () => saveToolConfig(t.id, { auto_check: !t.auto_check, check_hours: t.check_hours || 24 }),
                  })),
                h('div', { className: 'yc-tool-cfgrow' },
                  h('span', null, '检查间隔'),
                  h('span', { style: { flex: 1 } }),
                  h('select', {
                    value: String(t.check_hours || 24),
                    title: '自动检查更新的间隔',
                    onChange: (e) => saveToolConfig(t.id, { auto_check: t.auto_check, check_hours: Number(e.target.value) }),
                  }, (storeCheckOpts || [6, 12, 24, 72, 168]).map((hrs) =>
                    h('option', { key: 'th:' + hrs, value: String(hrs) }, toolHoursLabel(hrs))))),
                h('div', { style: { fontSize: 10, color: '#7d848e', lineHeight: 1.6, marginTop: 4 } },
                  '开启后：每次打开插件商店时，若距上次检查超过所选间隔，就自动查一次官方发布页；平时不轮询、不常驻。'
                  + '检查只读 GitHub Releases，不会上传任何东西。')),
              h('div', { className: 'yc-tool-actions', style: { marginTop: 10 } },
                h('button', {
                  type: 'button', className: 'primary', disabled: checking || !!aj,
                  onClick: () => checkToolUpdates([t.id], false),
                }, checking ? '检查中…' : '立即检查更新'),
                t.installed && t.update_available
                  ? h('button', {
                      type: 'button', className: 'primary', disabled: t.running || !!aj || checking,
                      title: t.running ? '先关闭 ' + t.title + '，再更新' : '',
                      onClick: () => startToolInstall(t),
                    }, '更新到 v' + t.latest_version)
                  : null,
                !t.installed
                  ? h('button', {
                      type: 'button', className: 'primary', disabled: !!aj || checking,
                      onClick: () => startToolInstall(t),
                    }, '下载并安装')
                  : null,
                h('button', { type: 'button', onClick: () => openToolDir(t.id) }, '打开安装文件夹')),
              h('div', { className: 'yc-tool-msg' }, toolSettingsMsg || toolMsg[t.id] || storeMsg),
              h('div', { style: { fontSize: 9.5, color: '#5f666f', lineHeight: 1.6, marginTop: 8 } },
                '本软件由原作者发布并拥有版权；本插件商店只收录名称、来源与许可证，并从官方 GitHub Releases 下载 / 校验，不打包、不修改软件本体。')),
            h('div', { className: 'ft' },
              h('span', { style: { fontSize: 10, color: '#5f666f' } }, '第三方软件 · 归原作者所有'),
              h('span', { style: { flex: 1 } }),
              h('button', { type: 'button', style: VS.btn, onClick: close }, '完成')))
        }

        const tabBtn = (id, label) => h('button', {
          type: 'button', className: 'yc-cap-tab' + (capTab === id ? ' on' : ''),
          'aria-pressed': capTab === id,
          onClick: () => {
            setCapTab(id); setCapPane(''); setStoreMsg('')
            if (id === 'store') loadStoreTools()
          },
        }, label)

        const rows = () => h('div', { className: 'yc-style-dialog', onMouseDown: (e) => e.stopPropagation() },
          h('div', { className: 'hd' },
            h('b', null, capTab === 'store' ? '🧩 插件商店' : '🧩 功能插件'),
            h('span', { className: 'n' }, capTab === 'store'
              ? '收录第三方软件 · 官方源安装 / 更新'
              : '按需打开 · 关掉省资源'),
            h('span', { style: { flex: 1 } }),
            h('button', { type: 'button', onClick: close }, '关闭')),
          h('div', { className: 'yc-cap-tabs' },
            tabBtn('caps', '功能插件'),
            tabBtn('store', '插件商店')),
          h('div', { className: 'bd' },
            capTab === 'store'
              ? h('div', null,
                  !storeTools
                    ? h('div', { style: { fontSize: 11, color: '#7d848e', padding: '10px 0' } }, '读取插件商店…')
                    : (storeTools.length
                        ? h('div', { className: 'yc-cap-cards' }, storeTools.map((t) => renderToolCard(t)))
                        : h('div', { style: { fontSize: 11, color: '#7d848e', padding: '10px 0' } }, '商店里还没有工具')),
                  storeMsg ? h('div', { className: 'yc-tool-msg' }, storeMsg) : null,
                  storeNotice ? h('div', { style: { fontSize: 10, color: '#5f666f', lineHeight: 1.7, marginTop: 10 } },
                    storeNotice) : null)
              : h('div', null,
                  list.length
                    ? h('div', { className: 'yc-cap-cards' },
                        list.map((c) => h('div', {
                          key: 'cap:' + c.id,
                          className: 'yc-cap-card ' + (c.enabled ? 'on' : 'off'),
                        },
                          h('div', { className: 'yc-cap-top' },
                            h('span', { className: 'yc-cap-ic' }, c.icon || '🧩'),
                            h('span', { className: 'yc-cap-tt' },
                              h('span', { className: 'yc-cap-name' }, c.title),
                              h('span', { className: 'yc-cap-st ' + (c.enabled ? 'on' : 'off') },
                                c.enabled ? '已开启' : '已关闭')),
                            h('button', {
                              type: 'button', className: 'capset', title: c.title + ' · 这个插件自己的设置',
                              onClick: () => { setCapPane(c.id); setVisionMsg('') },
                            }, '设置 ›'),
                            h('button', {
                              type: 'button',
                              role: 'switch',
                              'aria-checked': !!c.enabled,
                              'aria-label': (c.enabled ? '关闭' : '开启') + '「' + c.title + '」插件',
                              className: 'capswitch' + (c.enabled ? ' on' : ''),
                              title: c.enabled ? '点一下关掉' : '点一下打开',
                              onClick: () => toggleCap(c.id, !c.enabled),
                            })),
                          h('div', { className: 'yc-cap-desc' }, c.hint))))
                    : h('div', { style: { fontSize: 11, color: '#7d848e', padding: '10px 0' } },
                        caps === null ? '读取中…' : '还没有功能插件'),
                  h('div', { style: { fontSize: 10, color: '#5f666f', lineHeight: 1.7, marginTop: 10 } },
                    '关掉的插件：加节点菜单里不列、画布上已有的卡片变成「已关闭」、不能运行。需要时再打开。'
                    + '每个插件的设置都在自己的「设置 ›」里。'))),
          h('div', { className: 'ft' },
            h('span', { style: { fontSize: 10, color: '#5f666f' } },
              capTab === 'store'
                ? '第三方软件归原作者 · 本商店只收录并调用官方发布页'
                : '社区自建插件上架以后再做'),
            h('span', { style: { flex: 1 } }),
            h('button', { type: 'button', style: VS.btn, onClick: close }, '完成')))
        const box = h('div', {
          className: 'yc-style-modal',
          onMouseDown: (e) => { if (e.target === e.currentTarget) close() },
        }, toolCur ? toolDetail() : (cur ? detail() : rows()))
        return (createPortal && typeof document !== 'undefined' && document.body)
          ? createPortal(box, document.body) : box
      }

      const renderMjPanel = () => {
        if (!mjOpen) return null
        const n = (nodes || []).find((x) => x.id === mjOpen)
        if (!n || !mjSpec) return null
        const groups = mjSpec.groups || []
        const params = mjSpec.params || []
        const a = mjAnchor || {}
        const vh = (typeof window !== 'undefined' && window.innerHeight) || 800
        const useAbove = (a.above || 0) > 320
        const pos = {
          position: 'fixed', left: a.left || 12, zIndex: 76, width: 372,
          maxHeight: useAbove ? Math.max(220, (a.above || 320) - 12)
            : Math.max(220, vh - (a.below || 60) - 12),
          display: 'flex', flexDirection: 'column', background: '#14161a',
          border: '1px solid rgba(255,255,255,.14)', borderRadius: 10,
          boxShadow: '0 16px 48px rgba(0,0,0,.65)', overflow: 'hidden', boxSizing: 'border-box',
        }
        if (useAbove) pos.bottom = a.above
        else pos.top = a.below
        const box = h('div', {
          className: 'yh-mjpanel', style: pos, onMouseDown: (e) => e.stopPropagation(),
        },
          h('div', {
            style: {
              display: 'flex', alignItems: 'center', gap: 8, padding: '9px 11px',
              borderBottom: '1px solid rgba(255,255,255,.08)', flex: '0 0 auto',
            },
          },
            h('b', { style: { fontSize: 12, color: '#e8e9ec' } }, 'MJ 参数'),
            h('span', { style: { fontSize: 10, color: '#7d848e' } }, 'Midjourney'),
            h('span', { style: { flex: 1 } }),
            h('button', {
              type: 'button', onClick: () => setMjOpen(''),
              style: {
                font: 'inherit', fontSize: 10.5, padding: '2px 9px', borderRadius: 6,
                cursor: 'pointer', background: 'transparent', color: '#8b9199',
                border: '1px solid rgba(255,255,255,.14)',
              },
            }, '收起')),
          h('div', { style: { flex: 1, minHeight: 0, overflow: 'auto', padding: '2px 11px 8px' } },
            renderStyleSection(n),
            groups.map((g) => h('div', { key: g.id },
              h('div', {
                style: {
                  fontSize: 10, color: '#7d848e', letterSpacing: '.04em',
                  margin: '10px 0 2px',
                },
              }, g.label),
              params.filter((p) => p.group === g.id).map((sp) => mjControl(n, sp))))),
          h('div', {
            style: {
              display: 'flex', alignItems: 'center', gap: 8, padding: '8px 11px',
              borderTop: '1px solid rgba(255,255,255,.08)', flex: '0 0 auto',
            },
          },
            h('span', { style: { fontSize: 9.5, color: '#5f666f', flex: 1, lineHeight: 1.6 } },
              '带「提示词」的是提示词里写的，改它会同步改提示词；其余改了就记住，下次新卡片从这里开始'),
            h('button', {
              type: 'button', onClick: () => mjReset(n),
              style: {
                font: 'inherit', fontSize: 10.5, padding: '2px 9px', borderRadius: 6,
                cursor: 'pointer', background: 'transparent', color: '#8b9199',
                border: '1px solid rgba(255,255,255,.14)',
              },
            }, '重置为默认')))
        const wrap = h('div', { key: 'mjwrap' },
          h('div', {
            style: { position: 'fixed', inset: 0, zIndex: 75 },
            onMouseDown: (e) => { e.stopPropagation(); setMjOpen('') },
          }),
          box)
        return (createPortal && typeof document !== 'undefined' && document.body)
          ? createPortal(wrap, document.body)
          : wrap
      }
      /* 叠图面板：连进来的参考图（按连线顺序）+ 权重 iw（就是 MJ 的 --iw）。 */
      const renderImgPanel = () => {
        if (!imgOpen) return null
        const n = (nodes || []).find((x) => x.id === imgOpen)
        if (!n) return null
        const c = n.cfg || {}
        const refEdges = (edges || []).filter((e) => e.to === n.id)
        if (!refEdges.length) return null
        const iwRaw = Number(mjVal(c, 'iw'))
        const iwNow = Number.isFinite(iwRaw) ? iwRaw : 1
        const iwMax = String(mjVal(c, 'version') || '').toLowerCase().indexOf('niji') === 0 ? 2 : 3
        const a = imgAnchor || {}
        const vh = (typeof window !== 'undefined' && window.innerHeight) || 800
        const useAbove = (a.above || 0) > 260
        const pos = {
          position: 'fixed', left: a.left || 12, zIndex: 76, width: 330,
          maxHeight: useAbove ? Math.max(200, (a.above || 260) - 12)
            : Math.max(200, vh - (a.below || 60) - 12),
          display: 'flex', flexDirection: 'column', background: '#14161a',
          border: '1px solid rgba(255,255,255,.14)', borderRadius: 10,
          boxShadow: '0 16px 48px rgba(0,0,0,.65)', overflow: 'hidden', boxSizing: 'border-box',
        }
        if (useAbove) pos.bottom = a.above
        else pos.top = a.below
        const refsList = refEdges.map((e, i) => {
          const rn = (nodes || []).find((x) => x.id === e.from) || {}
          const nm = rn.name || String(rn.assetId || rn.id || '').split('/').pop() || ('图' + (i + 1))
          return h('div', {
            key: 'ir:' + e.id,
            style: { display: 'flex', alignItems: 'center', gap: 7, padding: '3px 0' },
          },
            (rn.path && srcs[rn.path]) ? h('img', {
              src: srcs[rn.path], alt: '', draggable: false,
              style: { width: 34, height: 34, objectFit: 'cover', borderRadius: 5, flex: '0 0 auto' },
            }) : null,
            h('span', {
              style: {
                fontSize: 10.5, color: '#cfd4da', flex: 1, minWidth: 0,
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
              },
            }, '图片' + (i + 1) + ' · ' + nm))
        })
        const box = h('div', {
          className: 'yh-imgpanel', style: pos, onMouseDown: (e) => e.stopPropagation(),
        },
          h('div', {
            style: {
              display: 'flex', alignItems: 'center', gap: 8, padding: '9px 11px',
              borderBottom: '1px solid rgba(255,255,255,.08)', flex: '0 0 auto',
            },
          },
            h('b', { style: { fontSize: 12, color: '#e8e9ec' } }, '叠图'),
            h('span', { style: { fontSize: 10, color: '#7d848e' } }, 'Image Prompt'),
            h('span', { style: { flex: 1 } }),
            h('button', {
              type: 'button', onClick: () => setImgOpen(''),
              style: {
                font: 'inherit', fontSize: 10.5, padding: '2px 9px', borderRadius: 6,
                cursor: 'pointer', background: 'transparent', color: '#8b9199',
                border: '1px solid rgba(255,255,255,.14)',
              },
            }, '收起')),
          h('div', { style: { flex: 1, minHeight: 0, overflow: 'auto', padding: '8px 11px 10px' } },
            h('div', {
              style: { fontSize: 10.5, color: '#9aa3ad', lineHeight: 1.7, marginBottom: 6 },
            }, '连进这张卡片的 ' + refEdges.length + ' 张参考图，会按连线顺序当作垫图'
              + '（image prompt）一起发给 MJ。'),
            refsList,
            h('div', {
              style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 10 },
            },
              h('span', {
                style: { width: 56, flex: '0 0 auto', fontSize: 10.5, color: '#cfd4da' },
              }, '权重 iw'),
              h('input', {
                type: 'range', min: 0, max: iwMax, step: 0.1, value: String(iwNow),
                'aria-label': '叠图权重 iw',
                onMouseDown: (e) => e.stopPropagation(),
                onChange: (e) => mjSet(n, 'iw', e.target.value),
                style: { flex: 1, minWidth: 0, accentColor: '#4d9fff' },
              }),
              h('span', {
                style: { width: 34, textAlign: 'right', fontSize: 11, color: '#e8e9ec' },
              }, fmtIw(iwNow))),
            h('div', {
              style: { fontSize: 9.5, color: '#5f666f', lineHeight: 1.6, marginTop: 2 },
            }, '0 = 基本不参考 · 默认 1 · 当前上限 ' + iwMax + '（Niji 系列上限 2）。'
              + '越大越贴近参考图的构图与内容'),
            h('div', {
              style: { fontSize: 9.5, color: '#5f666f', lineHeight: 1.6, marginTop: 4 },
            }, '顺序 = 连线顺序（先连进去的在前）；不想叠图就把连线断开。')))
        const wrap = h('div', { key: 'imgwrap' },
          h('div', {
            style: { position: 'fixed', inset: 0, zIndex: 75 },
            onMouseDown: (e) => { e.stopPropagation(); setImgOpen('') },
          }),
          box)
        return (createPortal && typeof document !== 'undefined' && document.body)
          ? createPortal(wrap, document.body) : wrap
      }
      /* 全屏提示词编辑：一个大文本框（modal）。改的是同一份 prompt（updateGen 防抖落盘），
         卡片里的提示词、MJ 参数里的 --flag 都跟着同步。 */
      const renderPromptEditor = () => {
        if (!promptEdit) return null
        const n = (nodes || []).find((x) => x.id === promptEdit)
        if (!n) return null
        const val = (n.cfg || {}).prompt || ''
        const close = () => setPromptEdit('')
        const box = h('div', {
          className: 'yc-prompt-modal',
          onMouseDown: (e) => { if (e.target === e.currentTarget) close() },
        },
          h('div', {
            className: 'yc-prompt-dialog', onMouseDown: (e) => e.stopPropagation(),
          },
            h('div', { className: 'hd' },
              h('b', null, '编辑提示词'),
              h('span', { className: 'n' }, val.length + ' 字'),
              h('span', { style: { flex: 1 } }),
              h('button', { type: 'button', onClick: close }, '关闭')),
            h('textarea', {
              value: val,
              placeholder: '在这里精确编辑提示词…',
              spellCheck: false,
              autoFocus: true,
              onChange: (e) => updateGen(n.id, { prompt: e.target.value }),
              onKeyDown: (e) => {
                e.stopPropagation()
                if (e.key === 'Escape') close()
              },
            }),
            h('div', { className: 'ft' },
              '和卡片里的提示词是同一份（改了立刻同步）· Esc 或点空白处关闭')))
        return (createPortal && typeof document !== 'undefined' && document.body)
          ? createPortal(box, document.body) : box
      }
      /* ══ 结果叠（一次出多张，比如 MJ 一次 4 张）══
         一个节点 = 一组结果：assetId 是首图（叠在最上面露出来的那张），
         params.stack 是整组 assetId。角标写张数；点角标展开看全部；
         点其中一张调 stackSet 设为首图。首图同时决定「连进生图卡片时发哪张」。 */
      const isStackNode = (n) => !!(n && n.params && Array.isArray(n.params.stack)
        && n.params.stack.length > 1)
      const openStack = (n) => {
        /* 在**画布里**展开（不是弹窗）：铺在叠卡右边的 2 列网格，跟着画布一起
           平移/缩放 —— 滚轮缩放照样能放大查看。再点一次角标收起。 */
        if (stackOpen === n.id) { setStackOpen(''); return }
        setStackOpen(n.id)
        /* 展开后把视角移到「叠卡 + 展开的整组」都在画面里 —— 原来只加 tiles
           不挪视角：叠卡要是在屏幕右边，展开的图全在屏幕外，点了角标看着像
           没反应（2026-12-26 用户反馈）。 */
        try {
          const tw = Math.max(140, Number(n.w) || 220)
          const th = Math.max(90, Number(n.h) || 330)
          const gap = 14
          const count = (n.params && Array.isArray(n.params.stack))
            ? n.params.stack.length : 0
          const rows = Math.max(1, Math.ceil(count / 2))
          const all = [
            { stage: n.stage, x: n.x, y: n.y, w: n.w, h: n.h },
            { stage: n.stage, x: (Number(n.x) || 0) + tw + 26, y: n.y,
              w: 2 * tw + gap, h: rows * th + (rows - 1) * gap },
          ]
          const el = canvasRef.current
          const rect = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null
          setView(computeFit(all, [], {
            width: (rect && rect.width) || window.innerWidth,
            height: (rect && rect.height) || window.innerHeight,
          }))
        } catch { /* 算不了就不动视角 */ }
      }
      /* 叠卡的几层「底片」：主图下面错开 1~3 张（用真实画面，不是色块），
         越往下越暗、偏得越多；悬停时通过 CSS 再散开一点。 */
      const stackPeekLayers = (n) => {
        const files = n.stackFiles || []
        const ids = n.params.stack || []
        const active = Number((n.params || {}).active || 0)
        const others = []
        for (let k = 1; k < ids.length && others.length < 3; k++) {
          others.push((active + k) % ids.length)
        }
        const layers = []
        // 远的先画（DOM 在前 → 被后面的盖住）：others[2] 最远
        for (let d = Math.min(3, others.length); d >= 1; d--) {
          const mi = others[d - 1]
          const url = files[mi] || ''
          if (!url || !srcs[url]) continue
          layers.push(h('div', {
            key: 'peek:' + d,
            className: 'yc-stack-peek d' + d,
            'aria-hidden': 'true',
            style: { zIndex: 1 },
          }, h('img', { src: srcs[url], alt: '', draggable: false })))
        }
        return layers
      }
      const setStackCover = async (n, idx) => {
        try {
          const r = await call(rpc, 'stackSet', { pid, nodeId: n.id, index: idx })
          if (!r?.ok) throw new Error(r?.error || '设不了首图')
          const url = (n.stackFiles || [])[idx] || n.path
          setNodes((ns) => (ns || []).map((x) => (x.id === n.id
            ? { ...x, assetId: r.node.assetId, path: url } : x)))
          setStackOpen('')
          setReloadKeyLocal((k) => k + 1)
        } catch (e) { setErr('设首图失败：' + String(e?.message || e)) }
      }
      /* 展开态：在画布坐标系里（.yc-stage 内）摆出这一组全部图。
         不是 fixed 弹窗，所以滚轮缩放 / 平移 / 看大图都照旧。 */
      const renderStackExpand = () => {
        if (!stackOpen) return null
        const n = (nodes || []).find((x) => x.id === stackOpen)
        if (!n || !isStackNode(n)) return null
        const files = n.stackFiles || []
        const ids = n.params.stack || []
        const active = Number((n.params || {}).active || 0)
        const tw = Math.max(140, Number(n.w) || 220)
        const th = Math.max(90, Number(n.h) || 330)
        const gap = 14
        const x0 = Math.round((Number(n.x) || 0) + tw + 26)
        const y0 = Math.round(Number(n.y) || 0)
        const tiles = ids.map((aid, i) => {
          const col = i % 2
          const row = Math.floor(i / 2)
          const url = files[i] || ''
          return h('div', {
            key: 'stt:' + aid,
            className: 'yc-stack-tile' + (i === active ? ' on' : ''),
            style: {
              left: x0 + col * (tw + gap), top: y0 + row * (th + gap),
              width: tw, height: th,
            },
            title: i === active ? '当前首图' : '点一下设为首图（叠回画布时露在最上面的就是它）',
            onMouseDown: (e) => e.stopPropagation(),
            onClick: (e) => { e.stopPropagation(); if (i !== active) setStackCover(n, i) },
          },
            (url && srcs[url])
              ? h('img', { src: srcs[url], alt: '' })
              : h('div', {
                  style: {
                    width: '100%', height: '100%', display: 'flex',
                    alignItems: 'center', justifyContent: 'center',
                    fontSize: 11, color: '#5c626b',
                  },
                }, '…'),
            i === active ? h('span', { className: 'tag' }, '首图') : null,
            h('span', { className: 'idx' }, (i + 1) + ' / ' + ids.length))
        })
        return h('div', {
          key: 'stackexpand',
          style: { position: 'absolute', left: 0, top: 0, zIndex: 8 },
        },
          h('div', {
            className: 'yc-stack-cap', style: { left: x0, top: y0 - 24 },
          }, '这一组 ' + ids.length + ' 张 · 点一张设为首图 · 再点角标收起'),
          tiles)
      }

      const linkRef = useRef(null)                 // 正在从哪个节点拉线
      const genTimers = useRef({})                 // nodeId -> 保存防抖 timer

      const drag = useRef(null)
      const pan = useRef(null)
      /* 拖动合帧用：最新鼠标位置 + 已排队的 rAF id */
      const dragPoint = useRef(null)
      const rafRef = useRef(0)
      const flushDragRef = useRef(null)
      /* 节点 DOM 句柄：拖动时直接改 style，不经过 React */
      const nodeEls = useRef({})
      /* 连线 SVG 与当前连线表：拖动时要直接改 path，读到的是最新一份 */
      const svgRef = useRef(null)
      const linksRef = useRef([])
      /* 参考线的两个 DOM（一竖一横）：拖动时直接改，不走 state */
      const guideEls = useRef({ v: null, h: null })
      const paintGuidesRef = useRef(null)
      /* 最后一次鼠标按下是不是发生在画布里。
         全局快捷键（Delete / Ctrl+Z 这类会改画布状态的键）只在"用户刚点过画布"时响应，
         否则在对话框打字按退格会把画布上的节点删掉 —— 真的发生过。 */
      const canvasHadPointer = useRef(false)
      /* 吸附参考线开关。存 localStorage 属于「可丢失的 UI 偏好」，
         ADR-0001 允许 —— 项目数据仍然只在 Python 侧。 */
      const [snapOn, setSnapOn] = useState(() => {
        try {
          const v = globalThis.localStorage
            ? globalThis.localStorage.getItem('youhui.snap')
            : null
          return v === null ? true : v === '1'
        } catch { return true }
      })
      const snapRef = useRef(snapOn)
      useEffect(() => {
        snapRef.current = snapOn
        try {
          if (globalThis.localStorage) {
            globalThis.localStorage.setItem('youhui.snap', snapOn ? '1' : '0')
          }
        } catch { /* 隐私模式写不进去，忽略 */ }
      }, [snapOn])
      const fitRef = useRef(null)
      const viewRef = useRef(view)
      viewRef.current = view

      /* ---- 载入：这个项目的节点 ---- */
      /* 视口只在「第一次打开这个项目」时用存档里的值。
         为什么：这个 effect 会因为 reloadKey 变化（自动轮询发现文件被改、
         生成完刷新）反复执行。如果每次都 setView(存档)，用户正在缩放/平移的
         视角就被拽回去 —— 表现出来的就是"画面跳来跳去"。 */
      const viewLoadedFor = useRef('')
      useEffect(() => {
        if (!pid) return
        let alive = true
        ;(async () => {
          try {
            const d = await call(rpc, 'projectOpen', { pid })
            if (!alive) return
            if (!d?.ok) { setErr(d?.error || '打不开项目'); setNodes([]); return }
            const proj = d.project || {}
            const v = proj.view
            const first = viewLoadedFor.current !== pid
            if (first && v && typeof v.x === 'number') {
              setView(v)
              viewLoadedFor.current = pid
            }
            const list = (proj.nodes || []).map((n) => ({
              id: n.id,
              path: n.file,
              assetId: n.assetId,
              // 节点类型（后端 src/nodetypes.py 是唯一真相）。
              // 老数据没有 type：按 kind 推，推不出来就是图片。
              type: n.type || (n.kind === 'gen' ? 'gen' : 'asset'),
              // 素材种类：图片 / 视频 / 音频 / 文件（后端判定）
              media: n.media || 'image',
              kind: n.kind,
              label: n.assetId ? String(n.assetId).split('/').pop() : '',
              stage: n.stage || 'draft',
              x: n.x, y: n.y, w: n.w, h: n.h,
              aspect: n.aspect || null,     // 原图宽高比，拖大小时锁它
              archive: n.archive || null,   // 档案（出生/判定/关系/去处）
              name: n.name || '',           // 用户起的名字
              cfg: n.cfg || null,           // 生图卡片的提示词/模型/尺寸
              params: n.params || null,     // 工作台自己的参数（拆图的 skip 等）
              // 结果叠：整叠的图 url（展开面板看全部用；首图就是 path）
              stackFiles: n.stackFiles || null,
            }))
            setNodes(list)
            setEdges(proj.edges || [])
            setProjectName(proj.name || '')
            if (first && !v) {
              setTimeout(() => {
                if (alive) fitRef.current && fitRef.current(list, hidden)
              }, 60)
            }
          } catch (e) {
            if (alive) { setErr(String(e?.message || e)); setNodes([]) }
          }
        })()
        return () => { alive = false }
      }, [pid, reloadKey])

      /* ---- 自动刷新：项目文件变了就重拉 ----
         生成工具在 Node 侧跑完会把节点写进项目 JSON，
         画布不知道，所以这里轻量轮询 mtime（RPC 里只是 fs.stat，不 spawn Python）。
         只在「没在拖东西」的时候拉，避免打断操作。 */
      const lastMtime = useRef(0)
      /* 自己刚保存完的两秒内，别把"自己写的文件"当成外部改动去重载 ——
         否则每拖一下都会触发一次重载，撤销历史被清空、视角还可能抖。 */
      const quietUntil = useRef(0)
      useEffect(() => {
        if (!pid || !rpc) return
        let alive = true
        let busy = false

        const check = async () => {
          if (!alive || busy) return
          if (Date.now() < quietUntil.current) return
          busy = true
          try {
            const d = await call(rpc, 'projectStat', { pid })
            if (!alive || !d?.ok) return
            const mt = d.mtime || 0
            if (mt && lastMtime.current && mt !== lastMtime.current) {
              // 拖拽/改大小进行中就别刷，等它结束
              if (!drag.current && !resize.current && !pan.current) {
                lastMtime.current = mt
                /* 项目文件被别人改了（生成工具写进了新节点 / agent 改了画布）
                   → 撤销栈作废。
                   为什么：撤销是拿"旧快照"跟"当前"比，把不在快照里的节点
                   当成"用户刚加的"删掉。外部改动之后，那些节点不是用户加的，
                   按一下 Ctrl+Z 就会把它们连人带线一起删掉 —— 真的发生过，
                   用户的第一版结果节点就是这样没的。 */
                undoStack.current = []
                redoStack.current = []
                setCanUndo(false)
                setCanRedo(false)
                setReloadKeyLocal((k) => k + 1)
              }
            } else if (mt && !lastMtime.current) {
              lastMtime.current = mt
            }
          } catch { /* 网络抖动忽略 */ }
          finally { busy = false }
        }

        const timer = setInterval(check, 2500)
        return () => { alive = false; clearInterval(timer) }
      }, [pid, rpc])

      /* ---- 缩略图 ---- */
      useEffect(() => {
        if (!nodes || !nodes.length || !pid) return
        let alive = true
        ;(async () => {
          /* 一次拿回整个项目的**缩略图**（720px JPEG）。
             以前是每张图一次 RPC、每张传原图 base64 —— 17 张就是
             17 次往返 + 25MB 字符串 + 210MB GPU 纹理。现在一次调用约 2MB。
             画布上卡片只有 200 多像素宽，用原图纯属浪费，还会掉帧。
             原图只在"双击看大图"时才拉（见 openZoom）。 */
          try {
            const d = await call(rpc, 'imageBatch', { pid })
            if (!alive || !d?.ok) return
            const add = {}
            for (const [path, b64] of Object.entries(d.images || {})) {
              add[path] = 'data:image/jpeg;base64,' + b64
            }
            if (alive && Object.keys(add).length) {
              setSrcs((cur) => ({ ...cur, ...add }))
            }
          } catch { /* 拉不到就保持空白，下次刷新再试 */ }
        })()
        return () => { alive = false }
      }, [nodes && nodes.length, pid])

      const lastMouse = useRef({ x: 0, y: 0 })
      const removeRef = useRef(null)

      /* ══ 交互核心 ══
         ┌ 左键拖空白 → 框选
         ├ 中键拖 / 空格+左键拖 → 平移
         ├ 拖节点 → 移动（智能参考线优先，其次网格吸附；按 Alt 关掉吸附）
         └ 选中后拖右下角手柄 → 改大小
      */

      const GRID = 20                       // 网格吸附单位
      const SNAP_DIST = 6                   // 参考线吸附阈值（屏幕像素）
      const MIN_SIZE = 60

      const nodesRef = useRef(null)
      nodesRef.current = nodes

      /* ---- 撤销 / 重做 ----
         用 ref 存历史：setState 是异步的，靠 state 存历史会丢快照。
         只在「一次操作结束」时压栈（松手 / 加删 / 换组 / 改大小）。 */
      const undoStack = useRef([])
      const redoStack = useRef([])
      /* 哪些节点是「用户可撤销的动作」加进来的（加卡片 / 加工作台 / 导入 / 加分组…）。
         撤销只允许删掉这些 —— 生成出来的结果、拆图结果、复制出来的节点都不是
         快照的一部分，旧实现把「不在快照里」的节点全删，结果按一次撤销就把刚
         生成的四张图从后端删了（2026-12-26 一张卡，真发生了）。
         现在：不在这个集合里的节点，撤销永远不删。 */
      const undoAdded = useRef(new Set())
      const [canUndo, setCanUndo] = useState(false)
      const [canRedo, setCanRedo] = useState(false)

      const snapOf = (ns) => (ns || []).map((n) => ({
        id: n.id, assetId: n.assetId, path: n.path, kind: n.kind,
        x: Math.round(n.x), y: Math.round(n.y),
        w: Math.round(n.w), h: Math.round(n.h), stage: n.stage,
      }))

      /* 恢复快照。除了改位置/大小/分组，还能把「被删掉的节点」加回来 ——
         所以撤销删除也能用（新节点会重新分配 id，但位置和分组还原）。 */
      const restore = useCallback(async (s) => {
        const cur = nodesRef.current || []
        const curIds = new Set(cur.map((n) => n.id))
        const targetIds = new Set(s.map((x) => x.id))
        const missing = s.filter((x) => !curIds.has(x.id))
        const extra = cur.filter((n) => !targetIds.has(n.id) && undoAdded.current.has(n.id))

        // 缺的 → 重新加回后端
        const added = []
        for (const m of missing) {
          if (!m.assetId) continue
          try {
            const r = await call(rpc, 'projectAddNode',
              { pid, asset_id: m.assetId, stage: m.stage })
            if (r?.ok && r.node) {
              undoAdded.current.add(r.node.id)
              added.push({
                id: r.node.id, path: r.node.file, assetId: r.node.assetId,
                kind: r.node.kind, stage: r.node.stage,
                x: m.x, y: m.y, w: m.w, h: m.h,
              })
            }
          } catch { /* 单张失败跳过 */ }
        }

        // 多出来的（撤销一次"加图"）→ 从后端移除
        for (const x of extra) {
          try { await call(rpc, 'projectRemoveNode', { pid, nodeId: x.id }) } catch {}
          undoAdded.current.delete(x.id)
        }

        const base = cur.filter((n) => targetIds.has(n.id))
        /* 快照之后才出现的节点里，不是「用户可撤销动作」加的那些（生成结果 / 拆图
           结果 / 复制出来的）要原样留着 —— 它们不该被一次撤销抹掉，也不能从
           本地状态里漏掉（漏了画布上就看不见了，后端还在）。 */
        const kept = cur.filter((n) => !targetIds.has(n.id) && !undoAdded.current.has(n.id))
        const merged = [...base.map((n) => {
          const h = s.find((x) => x.id === n.id)
          return h ? { ...n, x: h.x, y: h.y, w: h.w, h: h.h, stage: h.stage } : n
        }), ...kept, ...added]

        // 新增的节点要同步位置到后端
        if (added.length) {
          const moves = merged.map((n) => ({
            nodeId: n.id, x: Math.round(n.x), y: Math.round(n.y), stage: n.stage,
          }))
          try { await call(rpc, 'projectMove', { pid, moves }) } catch {}
        }

        setNodes(merged)
        setSel([])
        setDirty(true)
      }, [rpc, pid])

      const pushHistory = useCallback(() => {
        const s = snapOf(nodesRef.current)
        const last = undoStack.current[undoStack.current.length - 1]
        if (last && JSON.stringify(last) === JSON.stringify(s)) return
        undoStack.current.push(s)
        if (undoStack.current.length > 80) undoStack.current.shift()
        redoStack.current = []
        setCanUndo(true)
        setCanRedo(false)
      }, [])

      const undo = useCallback(async () => {
        if (!undoStack.current.length) return
        redoStack.current.push(snapOf(nodesRef.current))
        await restore(undoStack.current.pop())
        setCanUndo(undoStack.current.length > 0)
        setCanRedo(true)
      }, [restore])

      const redo = useCallback(async () => {
        if (!redoStack.current.length) return
        undoStack.current.push(snapOf(nodesRef.current))
        await restore(redoStack.current.pop())
        setCanRedo(redoStack.current.length > 0)
        setCanUndo(true)
      }, [restore])

      /* ---- 智能参考线 ---- */
      /* 参考线不再走 state —— 拖动时由 paintGuides 直接改两条固定 div 的 style。
         （曾经每帧 setGuides，等于每帧渲染整棵画布，是"开着参考线就卡"的元凶。）
         这个 ref 只用来记住当前值，供别的逻辑查询。 */
      const guidesRef = useRef([])

      /* 算被拖动组的吸附偏移 + 参考线。
         参考线优先于网格：对齐到别的图比对齐到网格更符合直觉。 */
      const calcSnap = useCallback((moving, all, useGrid) => {
        if (!moving.length) return { dx: 0, dy: 0, guides: [] }

        const bx0 = Math.min(...moving.map((n) => n.x))
        const bx1 = Math.max(...moving.map((n) => n.x + n.w))
        const by0 = Math.min(...moving.map((n) => n.y))
        const by1 = Math.max(...moving.map((n) => n.y + n.h))

        const movingIds = new Set(moving.map((n) => n.id))
        const others = all.filter((n) => !movingIds.has(n.id))

        const thr = SNAP_DIST / (viewRef.current.z || 1)

        const vLines = [], hLines = []
        for (const o of others) {
          vLines.push(o.x, o.x + o.w / 2, o.x + o.w)
          hLines.push(o.y, o.y + o.h / 2, o.y + o.h)
        }
        const myV = [bx0, (bx0 + bx1) / 2, bx1]
        const myH = [by0, (by0 + by1) / 2, by1]

        let bestV = null, bestH = null
        for (const m of myV) {
          for (const t of vLines) {
            const d = t - m
            if (Math.abs(d) <= thr && (!bestV || Math.abs(d) < Math.abs(bestV.d))) {
              bestV = { d, pos: t }
            }
          }
        }
        for (const m of myH) {
          for (const t of hLines) {
            const d = t - m
            if (Math.abs(d) <= thr && (!bestH || Math.abs(d) < Math.abs(bestH.d))) {
              bestH = { d, pos: t }
            }
          }
        }

        const gl = []
        let dx = 0, dy = 0
        if (bestV) { dx = bestV.d; gl.push({ v: true, pos: bestV.pos }) }
        else if (useGrid) { dx = Math.round(bx0 / GRID) * GRID - bx0 }

        if (bestH) { dy = bestH.d; gl.push({ v: false, pos: bestH.pos }) }
        else if (useGrid) { dy = Math.round(by0 / GRID) * GRID - by0 }

        return { dx, dy, guides: gl }
      }, [])

      /* ---- 框选 ---- */
      const [box, setBox] = useState(null)        // 屏幕坐标 {x0,y0,x1,y1}
      const boxSel = useRef(null)
      const boxBase = useRef([])                  // 加选时保留的原有选择

      /* ---- 空格 = 平移模式 ---- */
      const spaceRef = useRef(false)
      const [spaceMode, setSpaceMode] = useState(false)
      useEffect(() => {
        const dn = (e) => {
          if (e.code === 'Space' && !e.repeat) {
            // 空格在输入框里是打字，别抢
            const t = e.target
            if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return
            spaceRef.current = true
            setSpaceMode(true)
          }
        }
        const up = (e) => {
          if (e.code === 'Space') { spaceRef.current = false; setSpaceMode(false) }
        }
        window.addEventListener('keydown', dn)
        window.addEventListener('keyup', up)
        return () => {
          window.removeEventListener('keydown', dn)
          window.removeEventListener('keyup', up)
        }
      }, [])

      /* ---- 改大小 ---- */
      const resize = useRef(null)

      const onDown = (e) => {
        if (e.target.closest('.yc-node') || e.target.closest('.yc-foot')
            || e.target.closest('.yc-menu') || e.target.closest('.yc-tip')
            || e.target.closest('.yc-pick') || e.target.closest('.yc-add')) return
        if (addOpen) setAddOpen(false)
        hideMenu()

        const el = canvasRef.current
        const rect = el ? el.getBoundingClientRect() : { left: 0, top: 0 }

        // 中键 或 空格+左键 → 平移
        if (e.button === 1 || (e.button === 0 && spaceRef.current)) {
          e.preventDefault()
          pan.current = { sx: e.clientX, sy: e.clientY, ox: view.x, oy: view.y }
          return
        }
        if (e.button !== 0) return

        // 左键拖空白 → 框选
        const x = e.clientX - rect.left
        const y = e.clientY - rect.top
        const additive = e.shiftKey || e.ctrlKey || e.metaKey
        boxBase.current = additive ? sel : []
        boxSel.current = { sx: e.clientX, sy: e.clientY, ox: x, oy: y }
        setBox({ x0: x, y0: y, x1: x, y1: y })
        if (!additive) setSel([])
      }

      /* ---- 滚轮缩放（以光标为中心） ----
         必须手动 addEventListener 并指定 {passive:false}。
         React 的 onWheel 走的是被动监听器，里面调 preventDefault() 会报
         "Unable to preventDefault inside passive event listener invocation"，
         而且拦不住页面滚动 —— 缩放时整个面板跟着滚。 */
      const canvasRef = useRef(null)
      useEffect(() => {
        const el = canvasRef.current
        if (!el || typeof el.addEventListener !== 'function') return
        const onWheel = (e) => {
          /* 滚轮落在能滚的东西上（提示词输入框、下拉框）就别缩放画布 ——
             让它自己滚（**不能先 preventDefault**：以前先拦了默认再 return，
             结果提示词长了滚轮滚不动 —— 2026-12-27 用户反馈）。 */
          const t = e.target
          if (t && t.closest && t.closest('textarea, select, input')) return
          e.preventDefault()

          // 触控板的横向滑动（deltaX）不该缩放；deltaY 为 0 也一样
          if (!e.deltaY) return

          // 正在拖东西的时候不缩放：手感会飘
          if (drag.current || pan.current || resize.current) return

          const rect = el.getBoundingClientRect()
          const mx = e.clientX - rect.left, my = e.clientY - rect.top

          /* 必须用函数式更新。
             原来读 viewRef.current：它是 render 时写入的，快速连续滚动时
             两次事件之间还没 render，读到的还是旧值 —— 基点算错，
             画面就会一顿一顿地跳。 */
          setView((v) => {
            const bx = (mx - v.x) / v.z
            const by = (my - v.y) / v.z
            // 触控板一次能发上百个事件，按 deltaY 大小调整步长更跟手
            const step = Math.min(1.6, Math.max(0.4, Math.abs(e.deltaY) / 100))
            const k = e.deltaY > 0 ? 1 / (1 + 0.1 * step) : (1 + 0.1 * step)
            const nz = Math.min(4, Math.max(0.08, v.z * k))
            return { x: mx - bx * nz, y: my - by * nz, z: nz }
          })
        }
        el.addEventListener('wheel', onWheel, { passive: false })
        return () => el.removeEventListener('wheel', onWheel)
      }, [])


      useEffect(() => {
        const track = (e) => { lastMouse.current = { x: e.clientX, y: e.clientY } }

        /* ══ 拖动：直接改 DOM，不经过 React ══

           为什么必须这样：哪怕只拖一张图，React 也要重新构建整棵画布的
           虚拟树（几十个节点、连线、参考线）再 diff 一遍。一帧一次，
           60 帧就是 60 遍 —— 这就是"拖一张也不流畅"的真因：
           它是固定的每帧开销，跟拖几张无关。

           现在：拖动过程中只写 DOM（节点 transform、连线 path），
           松手时才 setNodes 提交一次，React 全程不参与。

           安全性：松手时 setNodes 到**和 DOM 一致**的位置，
           虚拟树与真实 DOM 重新对齐，之后正常渲染不会跳。
           拖动中间若有别的 state 变化触发渲染，React 只会按旧 vdom
           写没变的部分，不会把我们的 transform 覆盖回去。 */
        const applyDrag = () => {
          const d = drag.current
          const pt = dragPoint.current
          if (!d || !pt) return
          const z = viewRef.current.z || 1
          const rawDx = (pt.cx - d.sx) / z
          const rawDy = (pt.cy - d.sy) / z

          // 原始位置（吸附前）
          const moving = []
          for (const [id, s0] of Object.entries(d.starts)) {
            const node = d.byId[id]
            if (node) moving.push({ ...node, x: s0.x + rawDx, y: s0.y + rawDy })
          }
          if (!moving.length) return

          // 关掉开关或按住 Alt 就不吸附
          let dx = 0, dy = 0, gl = []
          if (!pt.alt && snapRef.current) {
            const r = calcSnap(moving, nodesRef.current || [], true)
            dx = r.dx; dy = r.dy; gl = r.guides
          }

          // 最终位置，存进影子表（松手时据此提交）
          const live = {}
          for (const m of moving) live[m.id] = { x: m.x + dx, y: m.y + dy }
          d.live = live

          // ① 节点：只改 transform（不碰 left/top，不触发 layout）
          for (const [id, p] of Object.entries(live)) {
            const el = nodeEls.current[id]
            if (el) el.style.transform = `translate3d(${p.x}px, ${p.y}px, 0)`
          }

          // ② 连线：涉及移动节点的线要重算，否则会留在原地像被拉长
          const svg = svgRef.current
          if (svg && linksRef.current.length) {
            for (const e of linksRef.current) {
              if (!live[e.from] && !live[e.to]) continue
              const a = live[e.from] || d.byId[e.from]
              const b = live[e.to] || d.byId[e.to]
              if (!a || !b) continue
              const path = svg.querySelector(`path[data-e="${e.id}"]`)
              if (path) path.setAttribute('d', linkPath(a, b))
            }
          }

          /* ③ 参考线：**也直接写 DOM**。

             这一条是掉帧的最后一块拼图：参考线的位置在拖动中每帧都在变，
             只要它走 state，就还是会每帧触发一次整树渲染 ——
             用户实测"开着参考线就卡"，正是这个。

             只有两条线（一竖一横），固定两个 div，改 left/top 比让 React
             重建整棵画布便宜几个数量级。 */
          paintGuides(gl)
        }

        const scheduleDrag = () => {
          if (rafRef.current) return
          const raf = globalThis.requestAnimationFrame
          if (typeof raf !== 'function') { applyDrag(); return }
          rafRef.current = raf(() => {
            rafRef.current = 0
            applyDrag()
          })
        }

        /* 松手/取消时把最后一帧补上，并取消还没跑的那一帧 */
        const flushDrag = () => {
          const caf = globalThis.cancelAnimationFrame
          if (rafRef.current) {
            if (typeof caf === 'function') caf(rafRef.current)
            rafRef.current = 0
          }
          applyDrag()
        }
        flushDragRef.current = flushDrag

        /* 画/收参考线：只动两个 DOM，不惊动 React。
           gl 里的 pos 是世界坐标，这里换算成屏幕坐标。 */
        const paintGuides = (gl) => {
          const vEl = guideEls.current.v
          const hEl = guideEls.current.h
          const v = viewRef.current
          const z = v.z || 1
          const gv = (gl || []).find((g) => g.v)
          const gh = (gl || []).find((g) => !g.v)

          if (vEl) {
            if (gv && snapRef.current) {
              vEl.style.display = 'block'
              vEl.style.left = (gv.pos * z + v.x) + 'px'
            } else {
              vEl.style.display = 'none'
            }
          }
          if (hEl) {
            if (gh && snapRef.current) {
              hEl.style.display = 'block'
              hEl.style.top = (gh.pos * z + v.y) + 'px'
            } else {
              hEl.style.display = 'none'
            }
          }
        }
        paintGuidesRef.current = paintGuides

        const move = (e) => {
          const z = viewRef.current.z || 1

          /* ---- 拉线 ---- */
          if (linkRef.current) {
            setLinkTo(worldOf(e.clientX, e.clientY))
            return
          }

          /* ---- 平移 ---- */
          if (pan.current) {
            const p = pan.current
            setView((v) => ({ ...v, x: p.ox + (e.clientX - p.sx),
                                     y: p.oy + (e.clientY - p.sy) }))
            return
          }

          /* ---- 框选 ---- */
          if (boxSel.current) {
            const b = boxSel.current
            setBox({
              x0: Math.min(b.ox, b.ox + (e.clientX - b.sx)),
              y0: Math.min(b.oy, b.oy + (e.clientY - b.sy)),
              x1: Math.max(b.ox, b.ox + (e.clientX - b.sx)),
              y1: Math.max(b.oy, b.oy + (e.clientY - b.sy)),
            })
            return
          }

          /* ---- 改大小 ---- */
          if (resize.current) {
            const r = resize.current
            const dx = (e.clientX - r.sx) / z
            const dy = (e.clientY - r.sy) / z

            setNodes((ns) => ns.map((n) => {
              if (n.id !== r.id) return n

              /* 分组不锁比例 —— 它是框，用户想拉多宽就多宽 */
              if (r.free) {
                let fw = Math.max(MIN_SIZE, r.w0 + dx)
                let fh = Math.max(MIN_SIZE, r.h0 + dy)
                if (!e.altKey) {
                  fw = Math.round(fw / GRID) * GRID
                  fh = Math.round(fh / GRID) * GRID
                }
                return { ...n, w: Math.round(fw * 10) / 10, h: Math.round(fh * 10) / 10 }
              }

              /* 锁原图比例：图片不能被拉变形。
                 取"主导方向"：水平拖得多就按宽算，垂直拖得多就按高算，
                 另一个维度按比例推出来。这样两个方向拖都跟手。 */
              const asp = r.aspect || (r.w0 / r.h0) || 1
              const horiz = Math.abs(dx) >= Math.abs(dy)

              let w, hh
              if (horiz) {
                w = Math.max(MIN_SIZE, r.w0 + dx)
                if (!e.altKey) w = Math.round(w / GRID) * GRID
                hh = w / asp
              } else {
                hh = Math.max(MIN_SIZE, r.h0 + dy)
                if (!e.altKey) hh = Math.round(hh / GRID) * GRID
                w = hh * asp
              }

              // 保护：比例极端时也别小到看不见
              if (w < MIN_SIZE) { w = MIN_SIZE; hh = w / asp }
              if (hh < MIN_SIZE) { hh = MIN_SIZE; w = hh * asp }

              return { ...n, w: Math.round(w * 10) / 10, h: Math.round(hh * 10) / 10 }
            }))
            return
          }

          /* ---- 拖节点 ---- */
          if (drag.current) {
            /* 鼠标事件可能上百 Hz（触摸板/高刷新率鼠标），而屏幕只刷 60~144 次。
               每个事件都 setNodes 等于一帧里做几遍全量渲染 —— 这就是卡顿的来源。
               所以这里只**记下最新坐标**，真正算位置放到下一帧做一次。 */
            dragPoint.current = { cx: e.clientX, cy: e.clientY, alt: e.altKey }
            scheduleDrag()
          }
        }

        const up = () => {
          /* 拉线结束 → 落在谁身上就连给谁 */
          if (linkRef.current) {
            dropLink(lastMouse.current.x, lastMouse.current.y)
            return
          }

          /* 平移结束 */
          if (pan.current) { pan.current = null; setDirty(true) }

          /* 框选结束 → 选中框内节点 */
          if (boxSel.current) {
            const b = boxSel.current
            boxSel.current = null
            const bx0 = b.ox, by0 = b.oy
            const bx1 = b.ox + (lastMouse.current.x - b.sx)
            const by1 = b.oy + (lastMouse.current.y - b.sy)
            const x0 = Math.min(bx0, bx1), x1 = Math.max(bx0, bx1)
            const y0 = Math.min(by0, by1), y1 = Math.max(by0, by1)
            const v = viewRef.current
            const hit = (nodesRef.current || []).filter((n) => {
              const sx = n.x * v.z + v.x
              const sy = n.y * v.z + v.y
              const sw = n.w * v.z
              const sh = n.h * v.z
              // 相交即选中（Figma 风格）
              return sx < x1 && sx + sw > x0 && sy < y1 && sy + sh > y0
            }).map((n) => n.id)
            setSel([...new Set([...(boxBase.current || []), ...hit])])
            setBox(null)
          }

          /* 改大小结束 */
          if (resize.current) { resize.current = null; pushHistory(); setDirty(true) }

          /* 拖节点结束 */
          if (drag.current) {
            // 先把最后一帧位移落地（rAF 里可能还有一帧没跑）
            flushDragRef.current && flushDragRef.current()
            const d = drag.current
            drag.current = null
            // 松手立刻收掉参考线（直接改 DOM，不用等 React）
            paintGuidesRef.current && paintGuidesRef.current([])

            /* 拖动期间没走 React（只改了 DOM），这里一次性提交位置。
               不提交的话画布数据还是旧位置：刷新就回到原处、保存也存错。 */
            if (d.live) {
              const live = d.live
              const committed = (nodesRef.current || []).map((n) => {
                const p = live[n.id]
                return p ? { ...n, x: p.x, y: p.y } : n
              })
              nodesRef.current = committed
              setNodes(committed)
            }

            if (d.altCopy && d.ids.length === 1) {
              /* Alt 拖 = 复制：拖走的是"原节点"，原地留一份副本 ——
                 和 Photoshop 的 Alt 拖一致（拖出来的那份跟着鼠标，原位留原件）。
                 后端 clone 默认把副本放在右下 60px，这里再把它挪回起点。 */
              const id = d.ids[0]
              const s = d.starts[id] || { x: 0, y: 0 }
              const cur = (nodesRef.current || []).find((x) => x.id === id)
              call(rpc, 'nodeClone', { pid, nodeId: id }).then(async (r) => {
                if (r?.ok && r.node) {
                  try {
                    await call(rpc, 'projectMove', { pid, moves: [{
                      nodeId: r.node.id,
                      x: Math.round(s.x), y: Math.round(s.y),
                      stage: (cur && cur.stage) || 'draft',
                    }] })
                  } catch { /* 位置没写回也能用 */ }
                  setReloadKeyLocal((k) => k + 1)
                  say('已复制一份')
                } else if (r?.error) {
                  say(r.error, true)
                }
              })
            } else {
              pushHistory()
            }
            setDirty(true)
          }
        }

        window.addEventListener('mousemove', move)
        window.addEventListener('mousemove', track)
        window.addEventListener('mouseup', up)
        return () => {
          window.removeEventListener('mousemove', move)
          window.removeEventListener('mousemove', track)
          window.removeEventListener('mouseup', up)
        }
      }, [calcSnap, pushHistory, removeRef])

      /* ══ 把选中的东西打成一个分组（Ctrl+G）══

         包围盒 = 选中节点的整体范围 + 四周留白。留白不是随手给的：
           · 上方多留一点，因为分组标题画在框外（top:-19px），否则会压到最上面那张图；
           · 其余三边小一点，够看出边界就行，留太多会让分组显得空。

         分组本身也在选中的集合里时要排除掉 —— 否则"分组套分组"。
         现在不嵌套，所以选中里如果已经有分组，那几个分组不参与算包围盒，
         但还是会被新框包住（几何上），先这样，嵌套等真需要再说。 */
      const groupSelected = useCallback(async (ids) => {
        const list = (nodesRef.current || [])
          .filter((n) => (ids || []).includes(n.id))
          .filter((n) => (n.type || 'asset') !== 'group')
        if (!list.length) return

        const box = unionBox(list)
        if (!box) return

        pushHistory()
        try {
          const r = await call(rpc, 'nodeAdd', {
            pid, type: 'group',
            x: Math.round(box.x), y: Math.round(box.y),
            w: Math.round(box.w), h: Math.round(box.h),
          })
          if (!r?.ok) throw new Error(r?.error || '打组失败')
          const n = r.node
          undoAdded.current.add(n.id)
          setNodes((ns) => [...(ns || []), {
            id: n.id, path: '', assetId: '', kind: n.kind, type: 'group',
            label: '', stage: n.stage, x: n.x, y: n.y, w: n.w, h: n.h,
            aspect: null, archive: null, name: n.name || '分组',
            cfg: null, params: n.params || null,
          }])
          // 打完组把选择让给新分组，接着就能拖它
          setSel([n.id])
          say(`已把 ${list.length} 个打成一组`)
        } catch (err) {
          setErr('打组失败：' + String(err?.message || err))
        }
      }, [pid, rpc, pushHistory])

      /* ---- 快捷键：撤销 / 重做 / 全选 / 删除 ---- */
      useEffect(() => {
        /* 记录"这一下鼠标是不是点在画布里"。用捕获阶段，先于任何 stopPropagation。 */
        const onDocDown = (ev) => {
          const el = canvasRef.current
          const inside = !!(el && ev.target && el.contains(ev.target))
          canvasHadPointer.current = inside
        }
        document.addEventListener('mousedown', onDocDown, true)

        const onKey = (e) => {
          const t = e.target

          /* ══ 别人在打字时，一个键都不许拦 ══

             这里曾经只判断 INPUT / TEXTAREA，结果 DSH 的对话输入框是
             contenteditable —— 用户在对话框里按退格删字，
             画布的 Delete 分支照样命中，**把刚导入的节点删掉了**。
             丢用户的东西是不能接受的，所以判断要宽：
               · 焦点在任何可编辑元素里 → 直接返回
               · 事件落在可编辑容器内 → 直接返回
               · 焦点在别的输入控件（select、button 不算，但 checkbox/radio 算输入区）
             另外：只有"鼠标最后停在画布上"时才响应删除键，
             否则用户在别处按 Delete 也可能误删。 */
          const editHost = (el) => {
            if (!el || typeof el !== 'object') return false
            const tag = String(el.tagName || '').toUpperCase()
            if (tag === 'INPUT' || tag === 'TEXTAREA') return true
            if (el.isContentEditable === true) return true
            if (typeof el.closest === 'function'
              && el.closest('[contenteditable=""],[contenteditable="true"],'
                + '[role="textbox"],[role="combobox"],[data-slate-editor]')) {
              return true
            }
            return false
          }
          if (editHost(t)) return
          const active = document.activeElement
          if (editHost(active)) return
          /* 画布没收过焦点时，不抢全局快捷键 —— 那些键属于宿主（比如对话）。 */
          if (!canvasHadPointer.current) return

          const mod = e.ctrlKey || e.metaKey
          /* Ctrl+G = 把选中的打成一组。和 PS / Figma 的「编组」同一个键。 */
          if (mod && e.code === 'KeyG') {
            e.preventDefault()
            if (sel.length) groupSelected(sel)
            return
          }
          if (mod && e.code === 'KeyZ') {
            e.preventDefault()
            if (e.shiftKey) redo(); else undo()
            return
          }
          if (mod && e.code === 'KeyY') { e.preventDefault(); redo(); return }
          if (mod && e.code === 'KeyA') {
            e.preventDefault()
            setSel((nodesRef.current || []).map((n) => n.id))
            return
          }
          if ((e.key === 'Delete' || e.key === 'Backspace') && sel.length) {
            e.preventDefault()
            removeRef.current && removeRef.current(sel)
            return
          }
          if (e.key === 'Escape') {
            if (menu) hideMenu()
            else if (zoom) {
              // 视频/音频用的是 blob: URL，关掉时要释放，否则内存一直挂着
              if (zoom.objUrl) URL.revokeObjectURL(zoom.objUrl)
              setZoom(null)
            }
            else if (stackOpen) setStackOpen('')
            else if (sel.length) setSel([])
            else if (onClose) onClose()
          }
        }
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('keydown', onKey)
          document.removeEventListener('mousedown', onDocDown, true)
        }
      }, [menu, zoom, sel, onClose, undo, redo, groupSelected, stackOpen])


      const startDrag = (e, n) => {
        if (e.button !== 0) return
        e.stopPropagation()

        // shift / ctrl 点 = 加入或移出选择
        let group
        if (e.shiftKey || e.ctrlKey || e.metaKey) {
          group = sel.includes(n.id)
            ? sel.filter((x) => x !== n.id)
            : [...sel, n.id]
          setSel(group)
          if (!group.includes(n.id)) return   // 刚被取消，不拖
        } else {
          group = sel.includes(n.id) ? sel : [n.id]
          setSel(group)
        }

        // 记录整组起点，拖动时整组一起动
        const starts = {}
        for (const node of nodes || []) {
          if (group.includes(node.id)) starts[node.id] = { x: node.x, y: node.y }
        }

        /* 拖分组 = 连框里装的东西一起走。
           它们不进 sel（选中态仍是那个分组），只是跟着位移。 */
        const me = (nodes || []).find((x) => x.id === n.id)
        if (me && (me.type || 'asset') === 'group') {
          for (const kid of nodesInGroup(me, nodes || [])) {
            if (!starts[kid.id]) starts[kid.id] = { x: kid.x, y: kid.y }
          }
        }

        // Alt = 复制拖（PS 的习惯）：拖动照常，松手时原地留一份副本
        /* byId：拖动中要用到 w/h 算吸附和连线，每次遍历 nodes 太慢，
           开始时建一份映射。 */
        const byId = {}
        for (const node of nodes || []) byId[node.id] = node
        drag.current = { ids: group, starts, byId, live: null,
                         sx: e.clientX, sy: e.clientY,
                         altCopy: !!e.altKey }
        /* 起点同时写进 dragPoint：万一还没收到 mousemove 就松手，
           flush 也有值可用，不会拿上一次拖动的残留坐标去算。 */
        dragPoint.current = { cx: e.clientX, cy: e.clientY, alt: !!e.altKey }
      }

      /* ══ 连线 · 生图卡片 ══ */

      /* 屏幕坐标 → 世界坐标（画布内位移 + 缩放都要还原） */
      const worldOf = (clientX, clientY) => {
        const el = canvasRef.current
        const r = el ? el.getBoundingClientRect() : { left: 0, top: 0 }
        const v = viewRef.current
        return { x: (clientX - r.left - v.x) / v.z, y: (clientY - r.top - v.y) / v.z }
      }

      /* 屏幕坐标落在哪个节点上（后画的盖住先画的，所以倒序找） */
      const hitNode = (clientX, clientY) => {
        const p = worldOf(clientX, clientY)
        const list = nodesRef.current || []
        for (let i = list.length - 1; i >= 0; i--) {
          const n = list[i]
          if (p.x >= n.x && p.x <= n.x + n.w && p.y >= n.y && p.y <= n.y + n.h) return n
        }
        return null
      }

      /* 从节点右侧拉一根线。松手落在哪个节点上就连到哪个。 */
      const startLink = (e, n) => {
        e.stopPropagation()
        e.preventDefault()
        linkRef.current = { from: n.id }
        setLinkTo(worldOf(e.clientX, e.clientY))
      }

      const dropLink = async (clientX, clientY) => {
        const src = linkRef.current
        linkRef.current = null
        setLinkTo(null)
        if (!src) return
        const target = hitNode(clientX, clientY)
        if (!target || target.id === src.from) return
        // 先本地画上，失败再回滚 —— 等一个来回再画线手感很差
        const tmp = { id: 'tmp' + Date.now(), from: src.from, to: target.id }
        setEdges((es) => [...es, tmp])
        try {
          const r = await call(rpc, 'edgeAdd', { pid, from: src.from, to: target.id })
          if (r?.ok && r.edge) {
            setEdges((es) => es.map((x) => (x.id === tmp.id ? r.edge : x)))
          } else {
            setEdges((es) => es.filter((x) => x.id !== tmp.id))
            if (r?.error) setErr(r.error)
          }
        } catch (e) {
          setEdges((es) => es.filter((x) => x.id !== tmp.id))
          setErr('连线失败：' + String(e?.message || e))
        }
      }

      const dropEdge = async (edge) => {
        if (!edge || String(edge.id).startsWith('tmp')) return
        setEdges((es) => es.filter((x) => x.id !== edge.id))
        try { await call(rpc, 'edgeRemove', { pid, edgeId: edge.id }) } catch {}
      }

      /* 生图卡片改配置：本地立即生效，800ms 后写盘 */
      const updateGen = (id, patch, persist = true) => {
        setNodes((ns) => ns.map((n) => (n.id === id
          ? { ...n, cfg: { ...(n.cfg || {}), ...patch } } : n)))
        if (!persist) return
        clearTimeout(genTimers.current[id])
        genTimers.current[id] = setTimeout(async () => {
          try { await call(rpc, 'genUpdate', { pid, nodeId: id, cfg: patch }) } catch {}
        }, 800)
      }

      /* 跑一张。故意不并发：一次只跑一张，用户要一张一张看。 */
      /* ══ 卡片上直接播放视频/音频 ══

         以前要双击才弹大图预览。现在卡片上点一下就播，双击仍可开大图。

         只在点了之后才取字节：一个项目里可能有几十个视频，
         全部预取等于把几个 GB 搬进内存。

         用 blob: URL 不用 data:（几十 MB 的 base64 在 state 里会被反复拷贝）。
         blob 存在 ref 里，节点删掉/换片时释放。 */
      const playMedia = async (n) => {
        if (!n || !n.id || !n.path) return
        if (mediaPlay[n.id] && mediaPlay[n.id].src) return    // 已经在播
        setMediaPlay((m) => ({ ...m, [n.id]: { loading: true } }))
        try {
          const v = await call(rpc, 'media', { path: n.path })
          if (!v?.ok || !v.dataBase64) throw new Error(v?.error || '读不到文件')
          const bin = atob(v.dataBase64)
          const buf = new Uint8Array(bin.length)
          for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i)
          const url = URL.createObjectURL(
            new Blob([buf], { type: v.mediaType || 'application/octet-stream' }))
          if (blobUrls.current[n.id]) {
            try { URL.revokeObjectURL(blobUrls.current[n.id]) } catch { /* 忽略 */ }
          }
          blobUrls.current[n.id] = url
          setMediaPlay((m) => ({ ...m, [n.id]: { src: url } }))
        } catch (e) {
          setMediaPlay((m) => ({ ...m, [n.id]: { err: String(e?.message || e) } }))
        }
      }

      /* ══ 截视频首帧当封面 ══

         为什么在前端截：浏览器为了播放已经解码过那一帧，画到 canvas 上就是现成的；
         后端要抽帧得装 ffmpeg（不是必装件）。

         截到的 jpg 交给后端存 thumbs/v_<stem>.jpg（只做一次），
         下次打开项目由 imageBatch 一起带回来 —— 卡上直接就是画面，不用再解码。

         为什么限制数量：一个项目几十个视频全截一遍等于把几百 MB 全下载。
         只补前 6 个没封面的；其余的等你点播放时顺手截（那时字节已经在手里）。 */
      const posterBusy = posterBusyRef.current
      const capturePoster = async (n, knownUrl) => {
        if (!n || !n.path || n.media !== 'video') return
        if (posterBusy[n.id]) return
        posterBusy[n.id] = true
        let url = knownUrl || ''
        let ownUrl = false
        try {
          if (!url) {
            const v = await call(rpc, 'media', { path: n.path })
            if (!v?.ok || !v.dataBase64) return
            const bin = atob(v.dataBase64)
            const buf = new Uint8Array(bin.length)
            for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i)
            url = URL.createObjectURL(
              new Blob([buf], { type: v.mediaType || 'video/mp4' }))
            ownUrl = true
          }

          const jpg = await new Promise((resolve) => {
            const el = document.createElement('video')
            el.muted = true
            el.playsInline = true
            el.preload = 'auto'
            el.src = url
            let done = false
            const finish = (val) => { if (!done) { done = true; resolve(val) } }
            let grabbed = false
            const grab = () => {
              if (grabbed) return
              grabbed = true
              try {
                const c = document.createElement('canvas')
                c.width = el.videoWidth || 640
                c.height = el.videoHeight || 360
                const ctx = c.getContext('2d')
                ctx.drawImage(el, 0, 0, c.width, c.height)
                finish(c.toDataURL('image/jpeg', 0.82))
              } catch { finish('') }
            }
            el.onloadeddata = () => {
              // 0s 那一帧常是黑场，往后挪一点
              try { el.currentTime = Math.min(0.1, (el.duration || 1) * 0.1) } catch { grab() }
            }
            el.onseeked = grab
            el.onerror = () => finish('')
            // 有些容器 seek 不触发：兜底直接抓第一帧
            setTimeout(() => { if (!grabbed) grab() }, 2500)
            setTimeout(() => finish(''), 8000)
          })
          if (!jpg) return
          setSrcs((cur) => ({ ...cur, [n.path]: jpg }))
          try {
            await call(rpc, 'videoPoster', {
              path: n.path, dataBase64: String(jpg).split(',')[1] || '',
            })
          } catch { /* 存不上也不影响这次显示 */ }
        } finally {
          if (ownUrl) { try { URL.revokeObjectURL(url) } catch { /* 忽略 */ } }
          posterBusy[n.id] = false
        }
      }

      /* 打开项目后补封面：**串行**做，最多 6 个。
         串行是因为同时解码几个视频会跟画布抢解码器，反而卡。 */
      useEffect(() => {
        const list = (nodes || []).filter((n) => n.media === 'video'
          && n.path && !srcs[n.path] && !posterBusyRef.current[n.id])
        if (!list.length) return
        let alive = true
        ;(async () => {
          for (const n of list.slice(0, 6)) {
            if (!alive) return
            await capturePoster(n)
          }
        })()
        return () => { alive = false }
      }, [nodes && nodes.length, reloadKey])

      /* 拿到真实宽高后把卡片改成同比例。
         视频容器头读不出尺寸时（webm 等），这里是唯一的纠正机会。 */
      const fixMediaAspect = async (n, vw, vh) => {
        if (!n || !vw || !vh) return
        const asp = vw / vh
        const cur = n.w / n.h
        if (Math.abs(cur - asp) / asp < 0.02) return      // 已经对了，不打扰后端
        const w = Math.round(n.w)
        const h = Math.round(w / asp)
        setNodes((ns) => (ns || []).map((x) => (x.id === n.id
          ? { ...x, h, aspect: asp } : x)))
        const el = nodeEls.current[n.id]
        if (el) el.style.height = h + 'px'
        try {
          await call(rpc, 'projectMove', {
            pid, moves: [{ nodeId: n.id, w, h, aspect: asp }],
          })
        } catch { /* 存不上也不影响当前显示 */ }
      }

      const runGen = async (n) => {
        if (!n || !n.id) return
        if (genBusy[n.id] && genBusy[n.id].indexOf('生成中') === 0) return
        setGenBusy((b) => ({ ...b, [n.id]: '生成中…（等几十秒）' }))
        try {
          const r = await call(rpc, 'genRun', { pid, nodeId: n.id })
          if (!r?.ok) {
            setGenBusy((b) => ({ ...b, [n.id]: '失败：' + String(r?.error || '未知') }))
            return
          }
          const k = (r.files || []).length
          setGenBusy((b) => ({ ...b, [n.id]: `好了 · ${k} 张`
            + (r.refs ? ` · 参考图 ${r.refs}` : ' · 无参考图')
            + (r.mock ? ' · MOCK' : '') }))
          setReloadKeyLocal((x) => x + 1)
        } catch (e) {
          setGenBusy((b) => ({ ...b, [n.id]: '失败：' + String(e?.message || e) }))
        }
      }

      /* ══ 发请求前的预览 ══

         为什么要有：按次计费，点下去就花钱；而"这次到底发什么"（参考图位次、
         最终提示词、模型、参数）在点之前是看不见的。今天误花过一笔，就是
         "不知道代价就发了"。

         内容全部由后端算（genPrep 现在顺带回一份 preview）：参考图顺序和价格
         都在后端，前端拼出来必然分叉。 */
      const openPreview = async (n) => {
        if (!n || !n.id) return
        setPrev({ nodeId: n.id, loading: true, data: null, error: '' })
        try {
          const r = await call(rpc, 'genPrep', { pid, nodeId: n.id })
          // genPrep 在"没连参考图"时回 ok:false + noRefs —— 那不是错误，能预览
          if (r && (r.ok || r.noRefs) && r.preview) {
            setPrev({ nodeId: n.id, loading: false, data: r.preview, error: '' })
          } else {
            setPrev({
              nodeId: n.id, loading: false, data: null,
              error: String((r && r.error) || '算不出这次要发什么'),
            })
          }
        } catch (e) {
          setPrev({ nodeId: n.id, loading: false, data: null,
                    error: String(e?.message || e) })
        }
      }

      /* 这一下大概多少钱：单价 × 张数。没价就如实说"未公开"，不估算。 */
      const costText = (c, kind) => {
        const ofKind = modelChoices.filter((o) => (o.kind || 'image') === kind)
        const pick = c.model
          ? modelChoices.find((o) => o.pid === (c.provider || '') && o.id === c.model)
          : ofKind[0]
        if (!pick || typeof pick.price !== 'number') return ''
        const n = Math.max(1, Number(c.n) || 1)
        const cur = pick.currency === 'CNY' ? '¥' : '$'
        const per = Number(pick.price.toFixed(4))
        const total = Number((pick.price * n).toFixed(4))
        return n > 1
          ? `≈ ${cur}${total}（${cur}${per} × ${n}${pick.priceFrom ? ' 起' : ''}）`
          : `≈ ${cur}${per}${pick.priceFrom ? ' 起' : ''}`
      }

      /* ══ 批量导入本地图片 ══

         为什么不靠拖拽：DSH 在 document 上装了全页拖放（显示"文件或图片拖动到
         此处即可添加"那个遮罩）。画布再拦 drop，它的遮罩收不到结束事件，会永远
         卡在屏幕上 —— ADR-0003 记过这次事故。
         全屏画布也一样：它是 createPortal 到 document.body，仍在同一个 document 里，
         所以"全屏也拖不进去"是同一个原因，不是全屏坏了。

         改用文件选择器：完全绕开拖放事件，不和 DSH 抢任何东西，
         多选、Ctrl+A 全选都行，全屏下同样可用。 */
      const fileInputRef = useRef(null)

      const importFiles = async (files, anchorWorld) => {
        /* 不再只收图片：视频、音频、PSD 和其它文件也能当素材。
           种类由后端按扩展名判定（src/store.py 的 MEDIA_BY_EXT），前端不重复一份表。 */
        const ALLOWED = /\.(png|jpe?g|webp|gif|bmp|tiff?|avif|psd|mp4|webm|mov|mkv|avi|mp3|wav|ogg|flac|m4a|aac|pdf|zip|txt|md|json|docx|xlsx|pptx|ai|eps|blend|fbx|obj)$/i
        const list = Array.from(files || [])
          .filter((f) => (f.type || '').startsWith('image/')
            || (f.type || '').startsWith('video/')
            || (f.type || '').startsWith('audio/')
            || ALLOWED.test(f.name || ''))
        if (!list.length) { say('没有可导入的文件', true); return }

        /* 按文件名自然排序：MJ 下载的 _0 _1 _2 … _10 必须保序。
           普通字符串排序会把 _10 排到 _2 前面。 */
        list.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))

        const start = anchorWorld
          || worldOf(window.innerWidth / 2, window.innerHeight / 2)
        const COLS = 4, GAP = 24, SIZE = 220
        let ok = 0
        let failed = 0

        say(`导入中 0/${list.length}…`)
        for (let i = 0; i < list.length; i++) {
          try {
            const dataUrl = await new Promise((res, rej) => {
              const fr = new FileReader()
              fr.onload = () => res(String(fr.result || ''))
              fr.onerror = () => rej(new Error('读取失败'))
              fr.readAsDataURL(list[i])
            })
            const r = await call(rpc, 'assetImport',
              { name: list[i].name, dataBase64: dataUrl })
            if (!r?.ok) { failed++; continue }

            const x = start.x + (i % COLS) * (SIZE + GAP)
            const y = start.y + Math.floor(i / COLS) * (SIZE + GAP)
            const a = await call(rpc, 'projectAddNode', {
              pid, asset_id: r.assetId,
              x: Math.round(x), y: Math.round(y), stage: 'draft',
            })
            if (a?.ok) { ok++; if (a.node && a.node.id) undoAdded.current.add(a.node.id) }
            else failed++
          } catch { failed++ }
          if (i % 3 === 2) say(`导入中 ${i + 1}/${list.length}…`)
        }
        setReloadKeyLocal((k) => k + 1)
        say(failed ? `导入完成：成功 ${ok}，失败 ${failed}` : `已导入 ${ok} 张`,
            failed > 0)
      }

      /* ══ 把外部图片拉进画布（粘进来 / 单张）══

         为什么要先落盘：拖进来的 File、粘贴的截图，本身只活在浏览器内存里，
         刷新就没了。所以要存成和生成图一样的素材（assets/library 里
         一张图 + 一个同名档案件），画布引用的是素材 id，不是内存里的 blob。

         粘 → 只有剪贴板里真的是图片才接管；粘文字照常给对话框 */
      const importFile = async (file, world) => {
        if (!file) return
        if (!/^image\//.test(file.type || '')) {
          say('只能放图片进来（' + (file.type || '未知类型') + '）', true)
          return
        }
        say('正在导入…')
        try {
          /* 用 FileReader 而不是自己 for 循环拼 base64。
             自己拼是同步的：一张 5MB 的图会把主线程卡住好几百毫秒，
             表现就是"粘一下整个界面顿住"。FileReader 是浏览器原生异步。 */
          const dataUrl = await new Promise((res, rej) => {
            const fr = new FileReader()
            fr.onload = () => res(String(fr.result || ''))
            fr.onerror = () => rej(new Error('读取文件失败'))
            fr.readAsDataURL(file)
          })
          if (!dataUrl) throw new Error('读不出图片内容')

          const r = await call(rpc, 'assetImport', {
            name: file.name || ('粘贴的图-' + Date.now() + '.png'),
            dataBase64: dataUrl,
          })
          if (!r?.ok) { say(r?.error || '导入失败', true); return }

          const pos = world || worldOf(window.innerWidth / 2, window.innerHeight / 2)
          const a = await call(rpc, 'projectAddNode', {
            pid, asset_id: r.assetId,
            x: Math.round(pos.x - 110), y: Math.round(pos.y - 110),
            stage: 'draft',
          })
          if (!a?.ok) { say(a?.error || '放进画布失败', true); return }
          if (a.node && a.node.id) undoAdded.current.add(a.node.id)
          setReloadKeyLocal((k) => k + 1)
          say(r.reused
            ? '这张库里已有，直接复用（没多占空间）'
            : '已放进画布 · ' + (r.size || ''))
        } catch (e) {
          say('导入失败：' + String(e?.message || e), true)
        }
      }

      /* 粘贴：只在鼠标位于画布内、且剪贴板里确实是图片时才接管。
         必须用 capture 阶段 —— 对话框的粘贴监听跑在后面，不抢先就被它吃了。 */
      useEffect(() => {
        if (!pid) return
        const onPaste = (e) => {
          const cd = e.clipboardData
          if (!cd) return

          let file = null
          for (const f of cd.files || []) {
            if ((f.type || '').indexOf('image/') === 0) { file = f; break }
          }
          if (!file) {
            for (const it of cd.items || []) {
              if (it.kind === 'file' && (it.type || '').indexOf('image/') === 0) {
                file = it.getAsFile()
                if (file) break
              }
            }
          }
          if (!file) return          // 纯文字 → 放行，交给对话框

          const el = canvasRef.current
          if (!el) return
          const rect = el.getBoundingClientRect()
          const m = lastMouse.current
          const mx = m && m.x ? m.x : rect.left + rect.width / 2
          const my = m && m.y ? m.y : rect.top + rect.height / 2
          const inside = mx >= rect.left && mx <= rect.right
            && my >= rect.top && my <= rect.bottom
          if (!inside) return        // 鼠标不在画布上 → 还是交给对话框

          e.preventDefault()
          e.stopPropagation()
          importFile(file, worldOf(mx, my))
        }
        document.addEventListener('paste', onPaste, true)
        return () => document.removeEventListener('paste', onPaste, true)
      }, [pid])

      /* ══ 发到对话框 ══
      
         用户要的是「点一下就出现在对话框附件栏」，不是拖拽 —— 拖拽和移动图片
         抢同一个手势，误触代价太高。
         
         走 DSH 自己的通道，不自己造轮子：
           ① 页面里有 file input 就直接塞给它（最标准，DSH 的附件读取器走这个）
           ② 没有就模拟一次 drop —— DSH 在 document 上装了拖放监听，
              构造 DataTransfer + File 派发 drop，它会当成用户拖进来处理
         两条都用真实的 File 对象，所以上传、缩略图、进度都是 DSH 自己的。 */
      const sendToChat = async (n) => {
        const src = srcs[n.path]
        if (!src) { say('这张图还没加载出来', true); return }
        setGenBusy((b) => ({ ...b, [n.id]: '发送中…' }))
        try {
          const m = /^data:([^;]+);base64,(.*)$/.exec(src)
          if (!m) throw new Error('图片格式看不懂')
          const bin = atob(m[2])
          const buf = new Uint8Array(bin.length)
          for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i)
          const fname = (n.name || n.label || 'youhui') + '.png'
          const file = new File([buf], fname, { type: m[1] || 'image/png' })

          /* ① 走 DSH 自己的文件输入。
             已核实：聊天输入框里有个隐藏的 <input type=file multiple accept="image/*">，
             onChange 会把 File 变成草稿附件（草稿栏里那个缩略图）。
             挑"多个 + 收图片 + 没禁用"的那个 —— 页面上不止一个 file input。 */
          /* 必须排除画布自己的导入框（它是 multiple + accept=image/*，
             条件完全一样，不排除就会被错认，变成"发到自己的导入框里"）。 */
          const all = Array.from(document.querySelectorAll('input[type="file"]'))
            .filter((el) => !el.hasAttribute('data-youhui'))
          const byImage = all.find((el) => !el.disabled && el.multiple
            && String(el.accept || '').indexOf('image') >= 0)
          const byMultiple = all.find((el) => !el.disabled && el.multiple)
          const input = byImage || byMultiple

          if (input) {
            const dt = new DataTransfer()
            dt.items.add(file)
            input.files = dt.files
            input.dispatchEvent(new Event('change', { bubbles: true }))
            // DSH 处理完会清空 value —— 拿它当"确实收到了"的凭据
            const handled = input.value === ''
            say(handled
              ? '已放进对话框附件栏，可以按发送了'
              : '已交给对话框，但没收到确认（没反应就再点一次）',
              !handled)
            return
          }

          // 输入框现在不收附件（agent 正在跑，或会话不可用）
          if (all.length) {
            say('对话框现在不接收附件（等这一轮回复结束再发）', true)
            return
          }

          // ② 模拟 drop
          const ta = document.querySelector('textarea')
          const target = (ta && (ta.closest('form') || ta.parentElement)) || document.body
          const dt = new DataTransfer()
          dt.items.add(file)
          for (const type of ['dragenter', 'dragover', 'drop']) {
            target.dispatchEvent(new DragEvent(type, {
              dataTransfer: dt, bubbles: true, cancelable: true,
            }))
          }
          say('已放到对话框，可以直接发送')
        } catch (e) {
          say('发送失败：' + String(e?.message || e), true)
        } finally {
          setGenBusy((b) => {
            const c = { ...b }
            delete c[n.id]
            return c
          })
        }
      }

      /* 复制节点。卡片 = 连参考图一起复制 —— 这就是「再生成一版」的正确姿势：
         复制出来只改提示词，上一版原封不动留在画布上。 */
      const cloneNodeAt = async (n) => {
        hideMenu()
        if (!n || !n.id) return
        try {
          const r = await call(rpc, 'nodeClone', { pid, nodeId: n.id })
          if (!r?.ok) { setErr(r?.error || '复制失败'); return }
          setReloadKeyLocal((k) => k + 1)
        } catch (e) { setErr('复制失败：' + String(e?.message || e)) }
      }

      const addGenCard = async (at) => {        pushHistory()
        try {
          const r = await call(rpc, 'genAdd', {
            pid,
            // 双击的位置就是新卡片的落点；没给就让后端找空位
            ...(at ? { x: Math.round(at.x), y: Math.round(at.y) } : {}),
          })
          if (!r?.ok) throw new Error(r?.error || '加不进去')
          const n = r.node
          undoAdded.current.add(n.id)
          setNodes((ns) => [...(ns || []), {
            id: n.id, path: '', assetId: '', kind: n.kind,
            type: 'gen',
            label: '生图', stage: n.stage, x: n.x, y: n.y, w: n.w, h: n.h,
            aspect: null, archive: null, name: n.name || '', cfg: n.cfg || {},
            params: null,
          }])
        } catch (e) { setErr('加生图卡片失败：' + String(e?.message || e)) }
      }

      /* ---- 加节点菜单 ----
         入口只有一个：**双击画布空白处**，菜单出现在鼠标位置，
         新节点也落在那个位置 —— 比从底栏按钮加再拖到目标位置少一步。

         底栏不放这个按钮：底栏是"对整张画布的操作"（缩放/适应/保存），
         加节点是"在这一处放一个东西"，位置本身就是参数，归鼠标归。

         代价：双击空白原来的"适应画面"没了。底栏仍有「适应」按钮，
         这个功能不丢，只是不再占那个手势。 */
      const openAddAt = async (clientX, clientY) => {
        const el = canvasRef.current
        const rb = el && el.closest ? el.closest('.yc-root').getBoundingClientRect()
          : (el ? el.getBoundingClientRect() : { left: 0, top: 0 })
        // 菜单尺寸是估的（宽度固定、高度随项数）；只要别贴着边缘翻出去就行
        const MW = 150, MH = 120
        const x = Math.min(Math.max(6, clientX - rb.left + 4), Math.max(6, rb.width - MW))
        const y = Math.min(Math.max(6, clientY - rb.top + 4), Math.max(6, rb.height - MH))
        setAddPos({ x, y })
        setAddWorld(worldOf(clientX, clientY))
        setAddOpen(true)
        if (nodeTypes) return
        try {
          const r = await call(rpc, 'nodeTypes', {})
          if (r?.ok) setNodeTypes(r.types || [])
        } catch { /* 读不到就只留生图卡片，不弹错 */ }
      }

      const addNode = async (type, params) => {
        setAddOpen(false)
        pushHistory()
        try {
          const r = await call(rpc, 'nodeAdd', {
            pid, type, params: params || {},
            ...(addWorld ? { x: Math.round(addWorld.x), y: Math.round(addWorld.y) } : {}),
          })
          if (!r?.ok) throw new Error(r?.error || '加不进去')
          const n = r.node
          undoAdded.current.add(n.id)
          setNodes((ns) => [...(ns || []), {
            id: n.id, path: '', assetId: n.assetId || '', kind: n.kind,
            type: n.type, label: '', stage: n.stage,
            x: n.x, y: n.y, w: n.w, h: n.h,
            aspect: null, archive: n.archive || null,
            name: n.name || '', cfg: n.cfg || null, params: n.params || null,
          }])
        } catch (e) { setErr('加节点失败：' + String(e?.message || e)) }
      }

      /* 工作台改参数：本地立即生效，800ms 后写盘（和生图卡片同一套节奏） */
      const updateWb = (id, patch) => {
        setNodes((ns) => ns.map((n) => (n.id === id
          ? { ...n, params: { ...(n.params || {}), ...patch } } : n)))
        clearTimeout(genTimers.current[id])
        genTimers.current[id] = setTimeout(async () => {
          try { await call(rpc, 'nodeParams', { pid, nodeId: id, params: patch }) } catch {}
        }, 800)
      }

      /* 跑一个工作台。拆图是纯几何、不花钱 —— 不需要 MOCK，也不会扣费。 */
      const runWorkbench = async (n) => {
        if (!n || !n.id) return
        if (genBusy[n.id] && (genBusy[n.id].indexOf('运行中') === 0
                              || genBusy[n.id].indexOf('生成中') === 0
                              || genBusy[n.id].indexOf('识图规划中') === 0)) return
        /* 角色待机：不再用单独的识图 API —— 直接把任务发给当前对话的 DSH Agent
           （等于替用户输入那句 GameArt 制作提示词）。Agent 会先给拆层计划，等用户确认后再调用 Banana 3。 */
        if (((n.params || {}).op || '') === 'idle') {
          const p = n.params || {}
          const sessionId = String((props && props.sessionId) || CURRENT_SESSION_ID || '')
          if (!sessionId) {
            setGenBusy((b) => ({ ...b, [n.id]: '失败：拿不到当前对话会话 —— 请从右侧栏的「游绘」打开画布再点' }))
            return
          }
          setGenBusy((b) => ({ ...b, [n.id]: '运行中… 正在把任务交给 Agent' }))
          try {
            const r = await call(rpc, 'idleAgentRun', {
              pid, nodeId: n.id, sessionId,
              model: p.model || '', preset: p.preset || 'gameart-full',
            })
            if (!r?.ok || r.accepted === false) { setGenBusy((b) => ({ ...b, [n.id]: '失败：' + String(r?.error || 'Agent 没有接受任务') })); return }
            setGenBusy((b) => ({ ...b, [n.id]: '生成中 · 已交给 Agent，等待拆层计划…' }))
          } catch (e) {
            setGenBusy((b) => ({ ...b, [n.id]: '失败：' + String(e?.message || e) }))
          }
          return
        }
        setGenBusy((b) => ({ ...b, [n.id]: '运行中…' }))
        try {
          const r = await call(rpc, 'workbenchRun', { pid, nodeId: n.id })
          if (!r?.ok) {
            setGenBusy((b) => ({ ...b, [n.id]: '失败：' + String(r?.error || '未知') }))
            return
          }
          setGenBusy((b) => ({ ...b, [n.id]: (r && typeof r.foreground === 'number')
            ? `好了 · 拆出 ${r.foreground} 层` + (r.psd ? ' · PSD / Godot 已生成' : '')
            : `好了 · 拆出 ${r?.count ?? 0} 张` }))
          setReloadKeyLocal((k) => k + 1)
        } catch (e) {
          setGenBusy((b) => ({ ...b, [n.id]: '失败：' + String(e?.message || e) }))
        }
      }

      /* ---- 保存 ---- */
      const save = useCallback(async () => {
        if (!nodes || !pid) return
        const moves = nodes.map((n) => ({
          nodeId: n.id,
          x: Math.round(n.x),
          y: Math.round(n.y),
          stage: n.stage,
        }))
        /* 用 viewRef 而不是闭包里的 view。
           闭包里的 view 是 save 被创建那一刻的值 —— 拖完 800ms 才保存，
           这期间用户滚了滚轮，存进去的就是**旧视角**；下次重载把它读回来，
           画面"跳回"到 800ms 前。这是跳动最隐蔽的一个来源。 */
        const vv = viewRef.current
        const v = { x: Math.round(vv.x), y: Math.round(vv.y),
                    z: Number(vv.z.toFixed(3)) }
        try {
          const r = await call(rpc, 'projectMove', { pid, moves, view: v })
          if (!r?.ok) throw new Error(r?.error || '保存失败')
          setDirty(false)
          quietUntil.current = Date.now() + 2500   // 这 2.5 秒内别重载
        } catch (e) { setErr('保存失败：' + String(e?.message || e)) }
      }, [nodes, pid])

      // 拖完 800ms 自动存
      useEffect(() => {
        if (!pickerOpen || pickerAssets) return
        let alive = true
        ;(async () => {
          try {
            const d = await call(rpc, 'assets', { limit: 200 })
            if (alive) setPickerAssets(d?.assets || [])
          } catch (e) { if (alive) setErr(String(e?.message || e)) }
        })()
        return () => { alive = false }
      }, [pickerOpen, pickerAssets])

      useEffect(() => {
        if (!dirty) return
        const t = setTimeout(() => save(), 800)
        return () => clearTimeout(t)
      }, [dirty, save])

      const hideMenu = () => setMenu(null)

      const showMenu = (e, n) => {
        e.preventDefault(); e.stopPropagation()
        setMenu({ x: e.clientX, y: e.clientY, node: n })
      }

      /* 卡片改名。名字存在 archive.dest.note 之外的地方不合适 ——
         它是「这张图叫什么」，属于用户标注，放 archive.name 新开一个顶层字段。
         走 archiveUpdate 的 birth.preset？不行，那是生成信息。
         这里直接用 projectUpdateName（studio.py 新增）。 */
      const [editing, setEditing] = useState(null)   // 正在编辑名字的 nodeId
      const renameNode = async (id, name) => {
        const v = String(name || '').trim().slice(0, 60)
        setEditing(null)
        const cur = (nodes || []).find((x) => x.id === id)
        if (!cur || (cur.name || '') === v) return
        setNodes((ns) => ns.map((n) => n.id === id ? { ...n, name: v } : n))
        try {
          await call(rpc, 'projectRename', { pid, nodeId: id, name: v })
        } catch (e) { setErr('改名失败：' + String(e?.message || e)) }
      }

      /* 改判定状态。批量：选中多个就一起改。 */
      const setJudge = async (ids, state, why) => {
        hideMenu()
        if (!ids.length) return
        try {
          for (const id of ids) {
            await call(rpc, 'archiveUpdate', {
              pid, nodeId: id,
              patch: { judge: { state, why: why || '' } },
            })
          }
          setNodes((ns) => ns.map((n) => ids.includes(n.id) ? {
            ...n,
            archive: {
              ...(n.archive || {}),
              judge: { ...((n.archive || {}).judge || {}), state, why: why || '' },
            },
          } : n))
        } catch (e) { setErr('改判定失败：' + String(e?.message || e)) }
      }

      /* 拉最新档案（右键"看档案"时用，避免显示旧数据） */
      const [detail, setDetail] = useState(null)   // {node, loading}
      const openArchive = async (n) => {
        hideMenu()
        setDetail({ node: n, loading: true })
        try {
          const r = await call(rpc, 'projectOpen', { pid })
          const fresh = (r?.project?.nodes || []).find((x) => x.id === n.id)
          setDetail({ node: fresh || n, loading: false })
        } catch (e) {
          setDetail({ node: n, loading: false, err: String(e?.message || e) })
        }
      }

      const setStage = (n, stage) => {
        pushHistory()
        setNodes((ns) => ns.map(x => x.id === n.id ? { ...x, stage } : x))
        setDirty(true)
        hideMenu()
      }

      /* 从画布移除（只出项目，素材图不删）
         注意：删除是不可撤销的 —— 节点已经从项目 JSON 里删掉了，
         撤销栈只记位置/大小/分组，恢复不了已删的节点。
         所以这里不压历史（否则用户按 Ctrl+Z 会以为能救回来）。 */
      const removeNodes = async (ids) => {
        hideMenu()
        if (!ids.length) return
        pushHistory()          // 可以撤销：restore() 用 assetId 把节点加回来
        try {
          for (const id of ids) await call(rpc, 'projectRemoveNode', { pid, nodeId: id })
          setNodes((ns) => ns.filter((n) => !ids.includes(n.id)))
          setSel([])
        } catch (e) { setErr('移除失败：' + String(e?.message || e)) }
      }

      // removeNodes 定义在后面，keydown 里通过 ref 调
      removeRef.current = removeNodes

      /* 从素材库加进来 */
      const addAsset = async (a) => {
        pushHistory()
        try {
          const r = await call(rpc, 'projectAddNode',
            { pid, asset_id: a.id, stage: 'draft' })
          if (!r?.ok) throw new Error(r?.error || '加不进去')
          const n = r.node
          undoAdded.current.add(n.id)
          setNodes((ns) => [...(ns || []), {
            id: n.id, path: n.file, assetId: n.assetId, kind: n.kind,
            label: String(n.assetId || '').split('/').pop(),
            stage: n.stage, x: n.x, y: n.y, w: n.w, h: n.h,
            aspect: n.aspect || null,
            archive: n.archive || null,
            name: n.name || '',
          }])
          setPickerOpen(false)
        } catch (e) { setErr('添加失败：' + String(e?.message || e)) }
      }

      const fit = (useNodes, useHidden) => {
        /* 两个参数只有在"载入后自动适配"那条路上才会给（fitRef.current(list, hidden)）。
           从按钮直接 `onClick: fit` 调用时，React 会把事件对象当第一个参数塞进来 ——
           `event || nodes` 得到的是事件，接着 list.filter 抛 TypeError，
           表现就是**点了「适应」毫无反应**（错误被 ErrorBoundary 吞掉）。
           所以这里只认数组，其余一律回退到当前 state。 */
        const list = Array.isArray(useNodes) ? useNodes : (nodes || [])
        const hid = Array.isArray(useHidden) ? useHidden : hidden
        /* 可用区域按**画布容器**算，不是窗口：
           内嵌模式下画布只是右侧栏的一小块（约 400px 宽），
           用 window.innerWidth 算出来的位移会把内容推到画布外面 ——
           又一种"点了没反应"。全屏模式下容器就是整个窗口，两者一致。 */
        const el = canvasRef.current
        const rect = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null
        setView(computeFit(list, hid, {
          width: (rect && rect.width) || window.innerWidth,
          height: (rect && rect.height) || window.innerHeight,
        }))
      }

      fitRef.current = fit

      const toggleStage = (id) => {
        setHidden((h) => h.includes(id) ? h.filter(x => x !== id) : [...h, id])
        setDirty(true)
      }

      useEffect(() => {
        const onKey = (e) => {
          if (e.key !== 'Escape') return
          if (menu) hideMenu()
          else if (zoom) {
            if (zoom.objUrl) URL.revokeObjectURL(zoom.objUrl)
            setZoom(null)
          }
          else if (onClose) onClose()   // 内嵌模式没有关闭动作
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [menu, zoom, onClose])

      const vis = (nodes || []).filter(n => !hidden.includes(n.stage))
      const byId = {}
      ;(nodes || []).forEach(n => { byId[n.id] = n })
      const countBy = {}
      ;(nodes || []).forEach(n => { countBy[n.stage] = (countBy[n.stage] || 0) + 1 })

      /* 一条连线的样子：从 a 的右边出去，进 b 的左边。
         dx 取水平距离的一半（最少 40），近的时候也能看出弯，远的时候不抖。 */
      const linkPath = (a, b) => {
        const x1 = a.x + a.w, y1 = a.y + a.h / 2
        const x2 = b.x, y2 = b.y + b.h / 2
        const dx = Math.max(40, Math.abs(x2 - x1) * 0.45)
        return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
      }

      /* 生图卡片的内容：标题 / 提示词 / 参数 / 生成按钮 / 状态 */
      const renderGen = (n) => {
        const c = n.cfg || {}
        /* 这张卡片这次要出什么。**是数据不是类型**（ADR-0009）：
           同一张「生图卡片」，kind 一改就变成视频卡 / 音频卡 ——
           不新增节点类型，画布只多一排小标签。 */
        const kind = c.kind || 'image'
        const refs = (edges || []).filter(e => e.to === n.id).length
        const st = genBusy[n.id] || ''
        const busy = st.indexOf('生成中') === 0
        /* 卡片上那只模型是不是**别的类型**的（老卡片从图片切过来、或改过分类）。
           是的话：标题里不冒它的名字、下拉里也不列它 —— 只给一个「类型不符」让人一键清掉。 */
        const curEntry = c.model
          ? modelChoices.find((o) => o.pid === (c.provider || '') && o.id === c.model)
          : null
        const wrongKind = !!(curEntry && (curEntry.kind || 'image') !== kind)
        /* 这张卡片这次走不走 MJ 通道：图片 + 模型是 MJ 系（含「跟随设置」） */
        const mjOn = kind === 'image' && mjActive(c, kind)
        const mjRatios = (mjSpec && mjSpec.ratios) || ['1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16']
        /* 提示词里写了 --ar → 以它为准（并高亮比例下拉） */
        const promptAr = mjOn ? String(mjPromptFlags(c).ar || '') : ''
        return h('div', { className: 'yc-gen' },
          h('div', { className: 'hd', style: { cursor: 'move' } },
            h('b', null, GEN_KIND_LABEL[kind] || '生图'),
            h('span', { title: wrongKind ? '卡片上原来是 ' + c.model + '，不属于这一类' : '' },
              wrongKind ? '类型不符' : (c.model || '跟随设置')),
            h('span', { className: 'sp' }),
            h('span', { title: '连进来的参考图张数' }, refs + ' 参考')),
          // 类型：图片 / 视频 / 音频。改它会换掉下面能选的模型和参数。
          h('div', {
            className: 'tabs',
            style: {
              display: 'flex', gap: 3, padding: '4px 6px 0',
              flex: '0 0 auto',
            },
            onMouseDown: (e) => e.stopPropagation(),
          }, GEN_KINDS.map(([k, label]) => h('div', {
            key: k,
            title: '这次要出' + label,
            onClick: (e) => {
              e.stopPropagation()
              if (k === kind) return
              /* 换类型时不清空用户的选择（2026-12-27 用户反馈：「切换模式的时候
                 底下的参数会还原，我需要保留用户最后一次的操作」）。
                 每一类各自记一份 cfg.kindMem[kind] = {model, provider, size,
                 resolution, duration}；切走时把当前这类的值存进去，切回来时
                 原样恢复。没有记录过（第一次切到这一类）才用这一类的默认值。 */
              const mem = { ...((c.kindMem && typeof c.kindMem === 'object') ? c.kindMem : {}) }
              mem[kind] = {
                model: c.model || '', provider: c.provider || '',
                size: c.size || '', resolution: c.resolution || '',
                duration: c.duration || '',
              }
              const back = mem[k] || {}
              const defRes = k === 'video' ? '720p' : (k === 'image' ? '2K' : '')
              const defSize = k === 'video' ? 'adaptive' : (k === 'image' ? 'auto' : '')
              updateGen(n.id, {
                kind: k,
                kindMem: mem,
                model: back.model || '',
                provider: back.provider || '',
                resolution: back.resolution || defRes,
                size: back.size || defSize,
                duration: back.duration || '',
              })
            },
            style: {
              padding: '2px 8px', borderRadius: 9, fontSize: 10, cursor: 'pointer',
              background: k === kind ? 'rgba(77,159,255,.22)' : 'rgba(255,255,255,.05)',
              color: k === kind ? '#9cc8ff' : '#8b9199',
              fontWeight: k === kind ? 600 : 400,
            },
          }, label))),
          h('div', { className: 'prompt-wrap' },
            h('textarea', {
              value: c.prompt || '',
              placeholder: mjOn
                ? '写提示词。MJ 参数可直接写：--v 7 --s 250 --no 模糊 --raw …\n（写进提示词的会自动同步到「MJ 参数」）'
                : '写提示词。\n左边连进来的图会当参考图一起发。',
              spellCheck: false,
              onMouseDown: (e) => e.stopPropagation(),
              onChange: (e) => updateGen(n.id, { prompt: e.target.value }),
            }),
            /* 小按钮：全屏编辑提示词（长提示词精确改） */
            h('button', {
              type: 'button', className: 'yc-prompt-expand',
              title: '全屏编辑提示词（精确改长提示词）',
              onMouseDown: (e) => e.stopPropagation(),
              onClick: (e) => { e.stopPropagation(); setPromptEdit(n.id) },
            }, '⤢')),
          /* 发请求前的一行：看一眼 + 这一下多少钱。
             钱放在这里而不是"生成"按钮上，是因为按钮太窄；而且按次计费的东西，
             代价应该和参数在同一行被读到。 */
          h('div', {
            style: {
              display: 'flex', alignItems: 'center', gap: 6, padding: '0 6px 4px',
              flex: '0 0 auto', fontSize: 9.5,
            },
            onMouseDown: (e) => e.stopPropagation(),
          },
            h('button', {
              title: '发请求前看一眼：参考图位次 / 最终提示词 / 参数 / 这次大概花多少',
              onMouseDown: (e) => e.stopPropagation(),
              onClick: (e) => { e.stopPropagation(); openPreview(n) },
              style: {
                font: 'inherit', fontSize: 9.5, padding: '1px 7px', borderRadius: 8,
                cursor: 'pointer', flex: '0 0 auto',
                background: 'rgba(77,159,255,.14)', color: '#9cc8ff',
                border: '1px solid rgba(77,159,255,.4)',
              },
            }, '预览'),
            h('span', {
              title: costText(c, kind)
                ? '按站内价目估的（按次计费），实际以账单为准'
                : '这家没公开这只模型的单价 —— 不是 0，是不知道',
              style: {
                color: costText(c, kind) ? '#8b9199' : '#5c626b',
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
              },
            }, costText(c, kind) || '单价未公开')),
          h('div', { className: 'ft', onMouseDown: (e) => e.stopPropagation() },
            // 模型：只列设置页勾选过的、**这一类**的模型。
            // 「跟随设置」= 用当前供应商的默认模型 —— 老行为，一个字段都不改。
            (() => {
              const ofKind = modelChoices.filter((o) => (o.kind || 'image') === kind)
              if (!ofKind.length) {
                return h('span', {
                  style: { fontSize: 10, color: '#c98a2e' },
                  title: '去设置 → 生图供应商 → 拉取模型，把这类模型勾上',
                }, '没勾选' + (GEN_KIND_LABEL[kind] || '') + '模型')
              }
              const curPid = c.provider || ''
              const cur = c.model ? curPid + '|' + c.model : ''
              const known = ofKind.some((o) => o.pid === curPid && o.id === c.model)
              // 同类、但已经被取消勾选了：仍然如实显示（否则像没选过，那是骗人）
              // 跨类型的那只由外层 wrongKind 处理，**不进这个下拉**。
              const extra = (cur && !known && !wrongKind)
                ? [h('option', { key: cur, value: cur }, c.model + '（已不在勾选里）')]
                : []
              const pick = h('select', {
                key: 'm',
                // 类型不符时**显示「跟随设置」**，不让那只错类的模型出现在下拉里
                value: wrongKind ? '' : cur,
                title: '模型（只列设置里勾选的' + (GEN_KIND_LABEL[kind] || '') + '模型）',
                onMouseDown: (e) => e.stopPropagation(),
                onChange: (e) => {
                  const v = e.target.value
                  if (!v) { updateGen(n.id, { model: '', provider: '' }); return }
                  const k = v.split('|')
                  // 模型名里可能带 | —— 只把第一段当供应商
                  updateGen(n.id, { provider: k[0], model: k.slice(1).join('|') })
                },
              }, [h('option', { key: '', value: '' }, '跟随设置')].concat(extra,
                ofKind.map((o) => h('option', {
                  key: o.pid + '|' + o.id, value: o.pid + '|' + o.id,
                }, ofKind.length > 1 ? o.label + ' · ' + o.id : o.id))))
              if (!wrongKind) return pick
              return h('span', {
                key: 'm2',
                style: { display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 },
              },
                pick,
                h('button', {
                  title: `卡片上原来是「${c.model}」，它不属于${GEN_KIND_LABEL[kind] || '这一类'}。`
                    + '点一下清掉，回到「跟随设置」。',
                  onMouseDown: (e) => e.stopPropagation(),
                  onClick: (e) => {
                    e.stopPropagation()
                    updateGen(n.id, { model: '', provider: '' })
                  },
                  style: {
                    font: 'inherit', fontSize: 9.5, padding: '1px 6px',
                    borderRadius: 8, cursor: 'pointer', flex: '0 0 auto',
                    background: 'rgba(242,185,84,.16)', color: '#f2b954',
                    border: '1px solid rgba(242,185,84,.45)',
                  },
                }, '类型不符'))
            })(),
            // 比例：图片和视频都要。视频这家的 'adaptive' 就是"让模型按内容定"。
            // MJ 模式只列 MJ 认的比例；卡片里存的 auto 按 1:1 显示（后端就是这么算的）。
            kind === 'audio' ? null : h('select', {
              value: mjOn
                ? (mjRatios.indexOf(promptAr) >= 0 ? promptAr
                  : (mjRatios.indexOf(c.size) >= 0 ? c.size : '1:1'))
                : (c.size || (kind === 'video' ? 'adaptive' : 'auto')),
              title: promptAr
                ? '输出比例（来自提示词里的 --ar ' + promptAr + '；改这里会同步改提示词）'
                : '输出比例',
              style: promptAr ? { borderColor: 'rgba(242,185,84,.7)' } : undefined,
              onMouseDown: (e) => e.stopPropagation(),
              onChange: (e) => {
                if (mjOn && promptAr) {
                  // 提示词里写了 --ar → 改提示词里的那个 flag（提示词仍是来源）
                  updateGen(n.id, { prompt: mjRewriteFlag(c.prompt || '', 'ar', e.target.value) })
                } else {
                  updateGen(n.id, { size: e.target.value })
                }
              },
            }, (mjOn
              ? (mjRatios.indexOf(promptAr) >= 0 || !promptAr ? mjRatios : [promptAr].concat(mjRatios))
              : (kind === 'video'
              ? ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16']
              : ['auto', '21:9', '16:9', '3:2', '4:3', '5:4', '1:1',
                 '4:5', '3:4', '2:3', '9:16']
              )
            ).map((r) => h('option', { key: r, value: r },
              r === 'auto' ? '自动' : r === 'adaptive' ? '自适应' : r))),
            // 分辨率档位：图片大写（1K/2K/4K），视频小写（480p…4k）。两套不能混。
            // MJ 没有这一档：它用 质量 / HD / Draft（在「MJ 参数」里）
            (kind === 'audio' || mjOn) ? null : h('select', {
              value: c.resolution || (kind === 'video' ? '720p' : '2K'),
              title: '分辨率档位（越高越清楚也越贵）',
              onMouseDown: (e) => e.stopPropagation(),
              onChange: (e) => updateGen(n.id, { resolution: e.target.value }),
            }, (kind === 'video'
              ? ['480p', '720p', '1080p', '4k']
              : ['1K', '2K', '4K']
            ).map((r) => h('option', { key: r, value: r }, r))),
            // 视频/音频要时长：-1 = 让模型自己定（这家的写法）
            (kind === 'image') ? null : h('select', {
              value: String(c.duration || '-1'),
              title: '时长（自动 = 由模型决定）',
              onMouseDown: (e) => e.stopPropagation(),
              onChange: (e) => updateGen(n.id, { duration: e.target.value }),
            }, ['-1', '4', '5', '6', '8', '10', '12', '15', '20', '30'].map((r) =>
                h('option', { key: r, value: r }, r === '-1' ? '自动' : r + 's'))),
            c.n > 1 ? h('span', null, `×${c.n}`) : null,
            h('span', { className: 'sp' }),
            /* 叠图（Image Prompt）：只有 MJ 卡片、且连着参考图时才出现 ——
               和「MJ 参数」并排，显示张数与 iw 权重，点开调权重。 */
            (mjOn && refs > 0) ? h('button', {
              key: 'imgbtn',
              className: 'imgbtn' + (imgOpen === n.id ? ' on' : ''),
              title: '叠图（Image Prompt）：连进卡片的 ' + refs + ' 张参考图当垫图一起发给 MJ'
                + ' · 当前权重 iw ' + fmtIw(mjVal(c, 'iw')) + ' · 点开调权重',
              onMouseDown: (e) => e.stopPropagation(),
              onClick: (e) => { e.stopPropagation(); openImgPanel(n, e) },
              style: imgOpen === n.id ? { borderColor: 'rgba(242,185,84,.7)', color: '#f2b954' } : undefined,
            }, '叠图') : null,
            mjOn ? h('button', {
              key: 'mjbtn',
              title: 'MJ 专属参数：质量 / 速度 / 风格化 / 参考 / 种子 …',
              onMouseDown: (e) => e.stopPropagation(),
              onClick: (e) => { e.stopPropagation(); openMjPanel(n, e) },
            }, 'MJ 参数' + (mjBadge(c) ? ' ' + mjBadge(c) : '')) : null,
            h('button', {
              disabled: busy,
              onMouseDown: (e) => e.stopPropagation(),
              onClick: (e) => { e.stopPropagation(); runGen(n) },
            }, busy ? '生成中…' : '生成')),
          mjOn ? h('div', {
            className: 'mjsum',
            title: mjSummary(c),
            style: {
              padding: '0 8px 6px', fontSize: 9.5, color: '#7d848e', flex: '0 0 auto',
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            },
          }, mjSummary(c)) : null,
          st ? h('div', {
            className: 'st' + (st.indexOf('失败') === 0 ? ' err' : ''),
            title: st,
          }, st) : null
        )
      }

      /* ══ 预览面板（发请求前）══
         内容全来自后端 genPrep 的 preview：这一块不自己算，免得和后端分叉。 */
      const renderPreview = () => {
        if (!prev) return null
        const d = prev.data || {}
        const kindLabel = (GEN_KINDS.find((k) => k[0] === d.kind) || [])[1] || d.kind
        const cur = d.estimate && d.estimate.currency === 'CNY' ? '¥' : '$'
        const money = d.estimate
          ? `${cur}${d.estimate.total}`
            + (d.estimate.n > 1 || (d.estimate.repeat || 1) > 1
              ? `（${cur}${d.estimate.perCall} × ${d.estimate.n || 1}`
                + ((d.estimate.repeat || 1) > 1 ? ` × ${d.estimate.repeat}` : '') + '）'
              : '')
            + (d.estimate.from ? ' · 取变体最低价' : '')
            + ` / ${d.estimate.unit}`
          : '这家没公开这只模型的单价（不是 0，是不知道）'

        const line = (label, value) => h('div', {
          key: label,
          style: { display: 'flex', gap: 8, padding: '2px 0', fontSize: 11 },
        },
          h('span', { style: { color: '#7d848e', width: 62, flex: '0 0 auto' } }, label),
          h('span', {
            style: { color: '#d6d9de', flex: 1, minWidth: 0, wordBreak: 'break-all' },
          }, value))

        const params = d.mj
          ? ((d.mj.flags || []).join(' ') || '（全是默认参数）')
          : [d.size ? d.size : '比例随模型',
              d.resolution || '', d.duration && d.duration !== '-1'
                ? d.duration + 's' : (d.duration ? '时长自动' : ''),
              '×' + (d.n || 1)].filter(Boolean).join(' · ')
        const warnBox = {
          marginTop: 6, padding: '6px 9px', borderRadius: 7,
          background: 'rgba(242,185,84,.1)', color: '#f2b954',
          border: '1px solid rgba(242,185,84,.35)',
          fontSize: 10.5, lineHeight: 1.8,
        }

        const node = h('div', {
          style: {
            position: 'fixed', inset: 0, zIndex: 70, background: 'rgba(0,0,0,.72)',
            display: 'grid', placeItems: 'center', padding: 20, boxSizing: 'border-box',
          },
          onClick: (e) => { if (e.target === e.currentTarget) setPrev(null) },
        },
          h('div', {
            style: {
              width: 'min(620px,94vw)', maxHeight: '86vh', display: 'flex',
              flexDirection: 'column', background: '#14161a',
              border: '1px solid rgba(255,255,255,.12)', borderRadius: 12,
              overflow: 'hidden', boxShadow: '0 20px 60px rgba(0,0,0,.7)',
            },
          },
            h('div', {
              style: {
                display: 'flex', alignItems: 'center', gap: 8, padding: '10px 13px',
                borderBottom: '1px solid rgba(255,255,255,.08)', flex: '0 0 auto',
              },
            },
              h('b', { style: { fontSize: 13, color: '#e8e9ec' } }, '这次要发什么'),
              h('span', { style: { fontSize: 10.5, color: '#7d848e' } }, '发出去之前先看一眼'),
              h('span', { style: { flex: 1 } }),
              h('button', {
                onClick: () => setPrev(null),
                style: {
                  font: 'inherit', fontSize: 11, padding: '2px 10px', borderRadius: 6,
                  cursor: 'pointer', background: 'transparent', color: '#8b9199',
                  border: '1px solid rgba(255,255,255,.14)',
                },
              }, '关闭')),

            h('div', {
              style: { flex: 1, overflow: 'auto', minHeight: 0, padding: '10px 13px' },
            },
              prev.loading
                ? h('div', {
                  style: { padding: 20, textAlign: 'center', fontSize: 11.5, color: '#7d848e' },
                }, '算一下…')
                : prev.error
                  ? h('div', {
                    style: { padding: 12, fontSize: 11.5, color: '#ff9ca1', lineHeight: 1.8 },
                  }, prev.error)
                  : h('div', null,
                    line('类型', kindLabel),
                    line('模型', d.model || '（跟随设置，但没勾同类模型）'),
                    line('供应商', d.provider || ''),
                    line('参数', params),
                    line('参考图', (d.refs || []).length
                      ? (d.refs || []).map((r) => `图片${r.order} = ${r.name}`).join('\n')
                      : '无（纯文生图）'),
                    line('花费', money),
                    d.mj && (d.mj.dropped || []).length ? h('div', { style: warnBox },
                      '这些参数当前版本不支持，这次会被忽略：\n'
                      + d.mj.dropped.map((x) => x.key + '（' + x.why + '）').join('\n')) : null,
                    d.mj && (d.mj.notes || []).length ? h('div', { style: warnBox },
                      d.mj.notes.join('\n')) : null,
                    d.note ? h('div', {
                      style: {
                        marginTop: 6, padding: '6px 9px', borderRadius: 7,
                        background: 'rgba(242,185,84,.1)', color: '#f2b954',
                        border: '1px solid rgba(242,185,84,.35)',
                        fontSize: 10.5, lineHeight: 1.8,
                      },
                    }, d.note) : null,

                    h('div', {
                      style: {
                        marginTop: 10, fontSize: 10.5, color: '#7d848e',
                      },
                    }, `提示词全文（${d.promptLength || 0} 字）`),
                    h('pre', {
                      style: {
                        margin: '4px 0 0', padding: '8px 10px', borderRadius: 8,
                        background: 'rgba(0,0,0,.35)',
                        border: '1px solid rgba(255,255,255,.08)',
                        color: '#cfd4da', fontSize: 11, lineHeight: 1.7,
                        whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                        maxHeight: '38vh', overflow: 'auto',
                      },
                    }, d.prompt || ''))),

            h('div', {
              style: {
                display: 'flex', alignItems: 'center', gap: 8, padding: '10px 13px',
                borderTop: '1px solid rgba(255,255,255,.08)', flex: '0 0 auto',
              },
            },
              h('span', { style: { fontSize: 10, color: '#5c626b' } },
                d.mock ? '当前是 MOCK：不会真花钱' : '真跑：会按上面那个价格扣费'),
              h('span', { style: { flex: 1 } }),
              h('button', {
                onClick: () => setPrev(null),
                style: {
                  font: 'inherit', fontSize: 11, padding: '3px 12px', borderRadius: 6,
                  cursor: 'pointer', background: 'transparent', color: '#8b9199',
                  border: '1px solid rgba(255,255,255,.14)',
                },
              }, '取消'),
              h('button', {
                onClick: () => {
                  const node2 = (nodes || []).find((x) => x.id === prev.nodeId)
                  setPrev(null)
                  if (node2) runGen(node2)
                },
                style: {
                  font: 'inherit', fontSize: 11, padding: '3px 12px', borderRadius: 6,
                  cursor: 'pointer', background: 'rgba(77,159,255,.9)', color: '#fff',
                  border: '1px solid rgba(77,159,255,.9)',
                },
              }, '就按这个生成'))))

        return (createPortal && typeof document !== 'undefined' && document.body)
          ? createPortal(node, document.body)
          : node
      }

      /* 工作台卡片：只说三件事 —— 这是干什么的、连进来没有、运行按钮。
         参数很少，就放在卡片里，不另开面板。

         **界面全部由后端的参数声明画出来**（src/nodetypes.py 的 WORKBENCH_OPS）：
         标题、说明、需要连几张、有哪些输入框、按钮文字，这里一个都不写死 ——
         加一种工作台只需要写 Python。以前这里写死了 split 的三处文案，
         等于每加一种活就要改一遍 JS，正是 ADR-0009 想消掉的"改三处"。 */
      const wbSpec = (opId) => {
        for (const t of (nodeTypes || [])) {
          for (const o of (t.ops || [])) {
            if (o.id === opId) return o
          }
        }
        return null
      }

      /* 按声明画一个参数控件（number / text / bool / select） */
      const wbControl = (n, spec) => {
        const p = n.params || {}
        const val = p[spec.key] === undefined ? spec.default : p[spec.key]
        const set = (v) => updateWb(n.id, { [spec.key]: v })
        const common = {
          title: spec.hint || '',
          onMouseDown: (e) => e.stopPropagation(),
        }

        if (spec.type === 'select') {
          return h('div', { className: 'row', key: spec.key },
            h('span', { key: 'l' }, spec.label),
            h('select', {
              ...common,
              key: 'i',
              value: String(val),
              onChange: (e) => set(e.target.value),
            }, (spec.options || []).map((o) =>
                h('option', { key: o.value, value: o.value }, o.label))))
        }
        if (spec.type === 'bool') {
          return h('div', { className: 'row', key: spec.key },
            h('span', { key: 'l' }, spec.label),
            h('input', {
              ...common, key: 'i', type: 'checkbox',
              checked: val === true || val === 'true',
              onChange: (e) => set(e.target.checked),
            }))
        }
        if (spec.type === 'number') {
          return h('div', { className: 'row', key: spec.key },
            h('span', { key: 'l' }, spec.label),
            h('input', {
              ...common, key: 'i', type: 'number',
              min: spec.min, max: spec.max, step: spec.step || 1,
              value: String(val === undefined || val === null ? 0 : val),
              onChange: (e) => set(Number(e.target.value) || 0),
            }),
            spec.suffix ? h('span', { key: 's' }, spec.suffix) : null)
        }
        // text
        return h('div', { className: 'row', key: spec.key },
          h('span', { key: 'l' }, spec.label),
          h('input', {
            ...common, key: 'i', type: 'text', className: 'txt',
            maxLength: spec.maxLength || 200,
            value: String(val === undefined || val === null ? '' : val),
            placeholder: spec.placeholder || '',
            onChange: (e) => set(e.target.value),
          }))
      }

      /* ══ 视频 / 音频 / 文件卡片 ══

         视频和音频：卡片上点一下就播，不用双击。
         播放器放进来以后，卡片**只剩顶部一条能拖**（视频自己会吃掉鼠标事件，
         不然点播放器就变成拖卡片了）。那条拖动条上写着文件名，正好当标题。

         文件（pdf/zip/psd 坏文件等）：只显示名字和扩展名，双击走大图/预览也没意义。 */
      const renderMediaCard = (n) => {
        const media = n.media || 'file'
        const name = n.name || (n.path || '').split('/').pop() || ''
        const ext = ((n.path || '').split('.').pop() || '').toUpperCase()
        const play = mediaPlay[n.id] || {}

        if (media === 'video' || media === 'audio') {
          if (play.src) {
            return h('div', { className: 'yc-media playing' },
              // 拖动条：视频元素会吃掉鼠标事件，所以单独留一条能拖的
              h('div', {
                className: 'hd2',
                title: '拖这里移动卡片',
                onMouseDown: (e) => e.stopPropagation(),
              },
                h('span', { className: 'nm2' }, esc(name)),
                h('span', { className: 'ext' }, ext)),
              media === 'video'
                ? h('video', {
                    src: play.src, controls: true, autoPlay: true, playsInline: true,
                    onMouseDown: (e) => e.stopPropagation(),
                    onLoadedMetadata: (e) => {
                      const el = e.currentTarget
                      fixMediaAspect(n, el.videoWidth, el.videoHeight)
                    },
                  })
                : h('audio', {
                    src: play.src, controls: true, autoPlay: true,
                    onMouseDown: (e) => e.stopPropagation(),
                  }))
          }
          /* 还没播：视频用**首帧封面**当卡片画面（截过一次就存盘，下次直接有）。
             没有封面就先给占位 + 播放按钮。

             有封面时**不画文件名**：字压在画面上看不清，也没人靠它认卡片
             （节点名在角标里）。剩下的就是右下角一个圆键 —— 唯一要点的东西。 */
          const poster = media === 'video' ? srcs[n.path] : null
          return h('div', { className: 'yc-media ' + media + (poster ? ' hasposter' : '') },
            poster ? h('img', { className: 'poster', src: poster, alt: '' }) : null,
            poster ? null : h('div', { className: 'ic' }, media === 'video' ? '▶' : '♪'),
            poster ? null : h('div', { className: 'nm2' }, esc(name)),
            poster ? null : h('div', { className: 'ext' }, ext),
            play.err
              ? h('div', { className: 'tip2 err', title: play.err }, '打不开')
              : h('button', {
                  className: 'playbtn',
                  disabled: play.loading,
                  title: '在这里直接播放',
                  onMouseDown: (e) => e.stopPropagation(),
                  onClick: (e) => { e.stopPropagation(); playMedia(n) },
                }, play.loading ? '…'
                  : poster ? '▶'
                    : (media === 'video' ? '▶ 播放' : '♪ 播放')))
        }

        // 普通文件
        return h('div', { className: 'yc-media file' },
          h('div', { className: 'ic' }, '⤓'),
          h('div', { className: 'nm2' }, esc(name)),
          h('div', { className: 'ext' }, ext))
      }

      const renderWorkbench = (n) => {
        const p = n.params || {}
        const opId = p.op || ''
        const spec = wbSpec(opId)
        const st = genBusy[n.id] || ''
        const busy = st.indexOf('运行中') === 0 || st.indexOf('生成中') === 0
        const planRunning = st.indexOf('识图规划中') === 0
        const visionReady = !!(visionInfo && visionInfo.config && visionInfo.config.configured)
        const cap = capOfOp(opId)
        const capOff = !!cap && cap.enabled === false

        /* 这个能力插件被关掉了：只画一张「已关闭」的卡片（不画参数和运行按钮），
           给一个一键打开的按钮。重活都不加载。 */
        if (capOff) {
          return h('div', { className: 'yc-wb' },
            h('div', { className: 'hd', style: { cursor: 'move' } },
              h('b', null, (cap.title || (spec && spec.title) || '功能插件') + ' · 已关闭'),
              h('span', null, cap.icon || '🧩'),
              h('span', { className: 'sp' })),
            h('div', { className: 'bd', onMouseDown: (e) => e.stopPropagation() },
              h('div', null, '这个功能插件现在关着 —— 打开它才能运行。')),
            h('div', { className: 'ft', onMouseDown: (e) => e.stopPropagation() },
              h('span', null, '开关在底栏「🧩 插件」里'),
              h('span', { className: 'sp' }),
              h('button', {
                title: '打开「' + (cap.title || '') + '」功能插件',
                onMouseDown: (e) => e.stopPropagation(),
                onClick: (e) => { e.stopPropagation(); toggleCap(cap.id, true) },
              }, '启用')))
        }

        // 连入的节点，按连线顺序（顺序就是"第几张"）
        const ins = (edges || [])
          .filter((e) => e.to === n.id)
          .map((e) => ({ edge: e, node: (nodes || []).find((x) => x.id === e.from) }))
          .filter((x) => x.node)

        const title = spec ? spec.title : '工作台'
        const hint = spec ? spec.hint : '读不到这个工作台的类型，刷新页面试试'
        const need = spec ? (spec.needs || 0) : 0
        const canRun = !!spec && ins.length >= need

        return h('div', { className: 'yc-wb' },
          h('div', { className: 'hd', style: { cursor: 'move' } },
            h('b', null, title),
            h('span', null, ins.length ? `连入 ${ins.length} 张` : '未连入'),
            h('span', { className: 'sp' })),
          h('div', { className: 'bd', onMouseDown: (e) => e.stopPropagation() },
            hint ? h('div', null, hint) : null,
            spec ? (spec.params || []).map((s) => wbControl(n, s)) : null,
            /* 旧「AI 识图规划」按钮已停用：角色待机改交 DSH Agent 按 gameart-spine-split 规则看图规划 */
            false && opId === 'idle' ? h('div', { className: 'row', style: { marginTop: 2, alignItems: 'center' } },
              h('button', {
                type: 'button', disabled: planRunning || !ins.length,
                title: '让识图模型看连入的原画，给出从底到顶的分层方案并填进上面的「分层」（只调一次视觉模型，不抠图）',
                onMouseDown: (e) => e.stopPropagation(),
                onClick: (e) => { e.stopPropagation(); planLayersByVision(n) },
                style: {
                  font: 'inherit', fontSize: 10.5, padding: '2px 9px', borderRadius: 6, cursor: 'pointer',
                  background: 'rgba(160,120,255,.16)', color: '#cdb8ff', border: '1px solid rgba(160,120,255,.45)',
                  whiteSpace: 'nowrap',
                },
              }, planRunning ? '识图规划中…' : '✨ AI 识图规划'),
              h('span', { style: { fontSize: 9.5, color: '#5f666f', lineHeight: 1.5 } },
                visionReady ? ('识图：' + (visionInfo?.config?.model || 'DeepSeek'))
                  : '未配置识图模型 → 🧩 插件；或直接问我')) : null),
          h('div', { className: 'ft', onMouseDown: (e) => e.stopPropagation() },
            h('span', null, canRun ? '' : `先连入 ${need} 张`),
            h('span', { className: 'sp' }),
            h('button', {
              disabled: busy || !canRun,
              title: canRun ? (spec.runHint || '') : `还没有连够 ${need} 张图`,
              onMouseDown: (e) => e.stopPropagation(),
              onClick: (e) => { e.stopPropagation(); runWorkbench(n) },
            }, busy ? (st.indexOf('生成中') === 0 ? '生成中…' : '运行中…') : ((spec && spec.run) || '运行'))),
          st ? h('div', {
            className: 'st' + (st.indexOf('失败') === 0 ? ' err' : '') + (st.indexOf('生成中') === 0 ? ' run' : ''),
            title: st,
          }, st) : null
        )
      }

      /* 大图里翻结果叠：点图 = 下一张（循环）；左右箭头可以前后翻。
         只改「看哪张」，不改画布上的首图（首图在展开态里点一张才改）。 */
      const zoomStackStep = (dir) => {
        const cur = zoom
        if (!cur || !cur.stack || !cur.stack.files || cur.stack.files.length < 2) return
        const total = cur.stack.files.length
        const i = ((Number(cur.stackIndex || 0) + dir) % total + total) % total
        const path = cur.stack.files[i]
        if (!path) return
        setZoom({ ...cur, src: srcs[path] || null, z: cur.z, path, full: false,
                  loading: true, stackIndex: i, err: null })
        ;(async () => {
          try {
            const v = await call(rpc, 'image', { path })
            if (!v?.dataBase64) return
            const full = `data:${v.mediaType || 'image/png'};base64,${v.dataBase64}`
            setZoom((c) => (c && c.path === path)
              ? { ...c, src: full, full: true, loading: false } : c)
          } catch { /* 原图拉不到就继续看缩略图 */ }
        })()
      }
      const zoomStackN = (zoom && zoom.stack && Array.isArray(zoom.stack.files))
        ? zoom.stack.files.length : 0

      return h('div', {
        className: 'yc-root' + (emb ? ' emb' : '') + (altDown ? ' altmode' : ''),
        onMouseDown: onDown,
      },
        h('div', {
          className: 'yc-canvas', ref: canvasRef,
          style: { cursor: spaceMode ? 'grab' : 'default' },
          onDoubleClick: (e) => {
            /* 双击空白 = 在这一处加节点（菜单出现在鼠标位置）。
               双击节点由节点自己处理（图片看大图 / 卡片编辑）。
               适应画面改按底栏「适应」按钮，不再占这个手势。 */
            if (e.target.closest('.yc-node')) return
            if (e.target.closest('.yc-add')) return
            openAddAt(e.clientX, e.clientY)
          },
          onContextMenu: (e) => { e.preventDefault(); e.stopPropagation() },

          /* 刻意**不接** drop。
             原因：DSH 自己在 document 上装了全页拖放。我一旦 preventDefault
             并 stopPropagation，它的"文件或图片拖动到此处即可添加"遮罩就
             收不到 drop/dragleave，会一直卡在屏幕上不消失（真的卡住过）。
             拖拽这条路口本来就窄，改用「对话图片上的按钮」和「Ctrl+V」两个入口。 */
        },
          h('div', {
            className: 'yc-stage',
            style: { transform: `translate(${view.x}px,${view.y}px) scale(${view.z})` },
          },
            // 连线画在节点下面。pointer-events 只在描边上有，圈选不会被线挡住。
            h('svg', { className: 'yc-links', width: 1, height: 1, key: 'links',
              ref: svgRef },
              (edges || []).map((e) => {
                const a = byId[e.from], b = byId[e.to]
                if (!a || !b) return null
                const hot = sel.includes(e.from) || sel.includes(e.to)
                return h('path', {
                  key: e.id,
                  'data-e': e.id,
                  d: linkPath(a, b),
                  fill: 'none',
                  stroke: hot ? '#4d9fff' : '#4a505a',
                  strokeWidth: hot ? 2.2 : 1.6,
                  strokeLinecap: 'round',
                  onContextMenu: (ev) => {
                    ev.preventDefault(); ev.stopPropagation(); dropEdge(e)
                  },
                }, h('title', null, '右键断开这条线'))
              }),
              // 正在拉的那根
              linkRef.current && byId[linkRef.current.from] && linkTo
                ? h('path', {
                    key: 'linking',
                    d: linkPath(byId[linkRef.current.from], {
                      x: linkTo.x, y: linkTo.y, w: 0, h: 0,
                    }),
                    fill: 'none', stroke: '#4d9fff', strokeWidth: 2,
                    strokeDasharray: '5 4',
                  })
                : null
            ),
            /* 分组画在所有内容**之前**（它们有半透明底，画在上面会盖住图）。
               Array.sort 是稳定排序，同类型的相对顺序不变。 */
            [...vis]
              .sort((a, b) => ((a.type || '') === 'group' ? 0 : 1)
                - ((b.type || '') === 'group' ? 0 : 1))
              .map((n) => {
              const isSel = sel.includes(n.id)
              const st = STAGE_BY[n.stage] || { name: n.stage, color: '#666' }
              const nt = n.type || (n.kind === 'gen' ? 'gen' : 'asset')
              const isGen = nt === 'gen'
              const isWb = nt === 'workbench'
              const isGroup = nt === 'group'
              /* 结果叠：params.stack 是一组多张（MJ 一次 4 张）—— 叠成一张卡 */
              const isStack = !isGen && !isWb && !isGroup && isStackNode(n)
              const isVid = !isGen && !isWb && !isGroup && !isStack && isVideoPath(n.path)
              const isPsdCard = !isGen && !isWb && !isGroup && !isStack
                && String(n.path || '').split('.').pop().toLowerCase() === 'psd'
              const editTip = editBusy[n.id] || ''
              // 有"进"端口的类型：生图卡片、工作台
              const hasIn = isGen || isWb
              return h('div', {
                key: n.id,
                /* 拿到 DOM 句柄：拖动时直接改 transform，不触发 React 渲染。
                   卸载时清掉，避免引用已删除的节点。 */
                ref: (el) => {
                  if (el) nodeEls.current[n.id] = el
                  else delete nodeEls.current[n.id]
                },
                className: 'yc-node' + (isSel ? ' sel' : '') + (isGen ? ' gen' : '')
                  + (isWb ? ' wb' : '') + (isGroup ? ' grp' : '')
                  + (isStack ? ' stack' : ''),
                title: isGen ? '生图卡片（拖标题栏移动）'
                  : isWb ? '工作台（拖标题栏移动）'
                    : isGroup ? '分组：拖动它会连里面的图一起走'
                      : isStack ? '结果叠：这一组 ' + n.params.stack.length
                        + ' 张（点右上角角标展开；双击看首图大图）'
                        : isVid ? '视频：点底部「🎬 Concat 剪辑」 · 拖动移动'
                          : isPsdCard ? 'PSD：双击用 PhotoCraft 编辑 · 拖动移动'
                            : '阶段：' + st.name,
                style: {
                  /* 位置用 transform 而不是 left/top：
                     改 left/top 每帧都要重新布局（layout），改 transform 只走合成器，
                     拖动时的掉帧主要就来自这里。左上角锚在 (0,0)，
                     实际位置由 translate3d 给。 */
                  left: 0, top: 0,
                  transform: `translate3d(${n.x}px, ${n.y}px, 0)`,
                  width: n.w, height: n.h,
                  cursor: spaceMode ? 'grab' : 'move',
                  // 分组 = 边框颜色。零额外元素，不挡图不占空间。
                  borderColor: st.color,
                },
                onMouseDown: (e) => startDrag(e, n),
                onContextMenu: (e) => showMenu(e, n),
                onDoubleClick: () => {
                  // 分组双击 = 改名字；PSD 双击 = PhotoCraft 编辑；图片/视频双击 = 看大图
                  if (isGroup) { setEditing(n.id); return }
                  if (isGen || isWb) return
                  if (isPsdCard) {
                    if (isCapEnabled('psd_edit')) openPsdInEditor(n)
                    else openZoom(n)
                    return
                  }
                  openZoom(n)
                },
              },
                // 生图卡片：整张就是界面，没有图片
                isGen ? renderGen(n) : null,
                // 工作台：整张就是界面，没有图片
                isWb ? renderWorkbench(n) : null,
                // 卡片名（左上角、卡片外）。点一下就地编辑。分组用它当标题。
                (isGen || isWb) ? null : h('div', {
                  className: 'yc-name' + (isGroup ? ' grpname' : '')
                    + (n.name ? '' : ' empty'),
                  title: n.name ? ('双击改名：' + n.name)
                    : (isGroup ? '双击给这个分组起名' : '双击给这张图起个名字'),
                  onMouseDown: (e) => e.stopPropagation(),
                  onDoubleClick: (e) => {
                    e.stopPropagation()
                    setEditing(n.id)
                  },
                },
                  editing === n.id
                    ? h('input', {
                        autoFocus: true,
                        defaultValue: n.name || '',
                        placeholder: '名字…',
                        maxLength: 60,
                        onMouseDown: (e) => e.stopPropagation(),
                        onKeyDown: (e) => {
                          e.stopPropagation()
                          if (e.key === 'Enter') renameNode(n.id, e.target.value)
                          else if (e.key === 'Escape') setEditing(null)
                        },
                        onBlur: (e) => renameNode(n.id, e.target.value),
                      })
                    : (n.name || (isGroup ? '分组' : '+ 命名'))),

                // 判定点（卡片外右上角）。分组已经靠边框色了，这里只管判定。
                (() => {
                  const js = (n.archive && n.archive.judge && n.archive.judge.state) || ''
                  if (!js || js === '候选') return null
                  const jm = JUDGE_BY[js] || {}
                  return h('div', {
                    className: 'yc-judge',
                    title: '判定：' + js
                      + (n.archive.judge.why ? '（' + n.archive.judge.why + '）' : ''),
                    style: { background: jm.color || '#888' },
                  })
                })(),
                n.mock ? h('span', { className: 'mock' }, 'MOCK') : null,
                /* 按素材种类画：图 → <img>；视频/音频/文件 → 占位卡。
                   视频和音频没有缩略图（视频要 ffmpeg 抽帧，音频没画面），
                   所以这里画一张"能认出来是什么"的卡，双击再放。
                   占位卡不做成 <video>：一张卡片就挂一个解码器，
                   十几张视频同时挂着会直接吃掉内存。 */
                /* 结果叠：主图后面错开露出几张「底下那张」的真实画面 ——
                   像手里捏着一摞相片；悬停时它们再往外散一点（视差感）。
                   这是叠卡和单张图最直观的区别。 */
                isStack ? stackPeekLayers(n) : null,
                (n.media || 'image') === 'image'
                  ? (srcs[n.path] ? h('img', {
                      src: srcs[n.path],
                      alt: '',
                      title: '拖动 = 移动 · 左下角圆圈 = 发送到对话框',
                      style: isStack ? { position: 'relative', zIndex: 2 } : undefined,
                    }) : null)
                  : renderMediaCard(n),
                /* 视频卡片底部按钮：Concat 剪辑（和 PSD 卡片的 PhotoCraft 编辑按钮一致；
                   没装 Concat 时点它会弹「需要安装」→ 去插件商店安装） */
                isVid ? h('div', {
                  className: 'yc-video-actions',
                  onMouseDown: (e) => e.stopPropagation(),
                  onDoubleClick: (e) => e.stopPropagation(),
                },
                  editTip ? h('div', {
                    className: 'tip' + (/失败|打不开|丢失/.test(editTip) ? ' err' : ''),
                    title: editTip,
                  }, editTip) : null,
                  h('button', {
                    type: 'button', disabled: !!videoBusy[n.id],
                    className: videoBusy[n.id] ? 'is-launching' : undefined,
                    title: videoBusy[n.id]
                      ? '正在启动 Concat，请稍候…'
                      : '用 Concat 为这个视频新建/打开剪辑工程并导入（用的时候才启动，不常驻）',
                    onClick: (e) => { e.stopPropagation(); if (!videoBusy[n.id]) editVideoInConcat(n) },
                  }, videoBusy[n.id] ? '⏳ 正在启动…' : '🎬 Concat 剪辑')) : null,
                /* PSD 文件卡片：PhotoCraft 编辑（能力插件 psd_edit） / 用这张 PSD 重做待机（不调模型） */
                (() => {
                  if (isGen || isWb || isGroup || isStack) return null
                  const ext = String(n.path || '').split('.').pop().toLowerCase()
                  if (ext !== 'psd') return null
                  const b = psdBusy[n.id] || ''
                  const busy = b.indexOf('重建中') === 0
                  const launching = b.indexOf('正在启动 PhotoCraft') === 0
                  return h('div', {
                    className: 'yc-psd-actions',
                    onMouseDown: (e) => e.stopPropagation(),
                    onDoubleClick: (e) => e.stopPropagation(),
                  },
                    psdEditOn ? h('button', {
                      type: 'button', disabled: launching,
                      className: launching ? 'is-launching' : undefined,
                      title: launching ? '正在启动 PhotoCraft，请稍候…'
                        : '用开源 PSD 编辑器 PhotoCraft 打开这张 PSD（只在点的时候启动，不常驻）',
                      onClick: (e) => { e.stopPropagation(); if (!launching) openPsdInEditor(n) },
                    }, launching ? '⏳ 正在启动…' : '🎨 PhotoCraft 编辑') : null,
                    h('button', {
                      type: 'button', disabled: busy,
                      title: '用这张 PSD 的图层重新生成 Godot 骨骼待机 + 预览（不调模型、不花钱）',
                      onClick: (e) => { e.stopPropagation(); rebuildIdleFromPsd(n) },
                    }, busy ? '重建中…' : '↻ 重做待机'),
                    b && !busy ? h('div', { className: 'tip' }, b) : null)
                })(),
                /* 结果叠的角标：写这一组一共几张，点开看全部 */
                isStack ? h('button', {
                  type: 'button',
                  className: 'yc-stack-badge' + (stackOpen === n.id ? ' on' : ''),
                  title: '这一组 ' + n.params.stack.length + ' 张 · '
                    + (stackOpen === n.id ? '再点角标收起' : '点角标在画布里展开看全部'),
                  onMouseDown: (e) => e.stopPropagation(),
                  onDoubleClick: (e) => e.stopPropagation(),
                  onClick: (e) => { e.stopPropagation(); openStack(n) },
                }, h('span', { className: 'ic' }, '▤'), String(n.params.stack.length)) : null,
                // 底部预设名渐变条已去掉（会盖住图片底部，像一条深色阴影）。
                // 预设名改由卡片左上角的 name 承担；没命名时悬停也能看到 title。
                // 选中时右下角出改大小手柄
                isSel ? h('div', {
                  className: 'yc-resize',
                  title: isGroup
                    ? '拖动改分组大小（Alt 关网格吸附）'
                    : '拖动改大小（保持原图比例；Alt 关网格吸附）',
                  onMouseDown: (e) => {
                    e.stopPropagation()
                    e.preventDefault()
                    resize.current = {
                      id: n.id, sx: e.clientX, sy: e.clientY,
                      w0: n.w, h0: n.h,
                      // 分组是框，不锁比例；图片锁原图比例（拿不到就用当前比例）
                      free: isGroup,
                      aspect: n.aspect || (n.w / n.h) || 1,
                    }
                  },
                }) : null,

                // 端口：图片右边一个"出"，卡片左边一个"进"。
                // 拖出去松手落在谁身上就连给谁 —— 这是「指着这张画那批」的入口。
                // 分组没有端口（它只装东西，不传数据）。
                isGroup ? null
                  : hasIn
                  ? h('div', {
                      className: 'yc-port in',
                      title: isWb
                        ? '把图片拖到这张卡片上，工作台就用它当输入'
                        : '参考图从这里进（拖图片的圆点到这张卡片上）',
                      onMouseDown: (e) => e.stopPropagation(),
                    })
                  : h('div', {
                      className: 'yc-port out',
                      title: '拖这个圆点到生图卡片 / 工作台上，它就会成为输入',
                      onMouseDown: (e) => startLink(e, n),
                    }),

                // 发送到对话框：点一下，图片就进附件栏。
                !isGroup && !hasIn && srcs[n.path] ? h('div', {
                  className: 'yc-send' + (genBusy[n.id] ? ' busy' : ''),
                  title: '发送到对话框（点了就出现在下面的附件栏，再自己按发送）',
                  onMouseDown: (e) => e.stopPropagation(),
                  onClick: (e) => { e.stopPropagation(); sendToChat(n) },
                }, genBusy[n.id] ? '…' : '⤴') : null
              )
            })
            ,
            /* 结果叠展开态：在**画布坐标系里**铺开这一组全部图（跟着缩放 / 平移）。
               必须放在 .yc-stage 的 children 里 —— 放到外面（.yc-canvas 直下）
               就不吃 stage 的 translate/scale，世界坐标直接当屏幕坐标用，
               4 张都画到屏幕外几千像素去了（2026-12-26 真踩了这个坑：
               角标点了、状态变了、DOM 里也有 4 个 tile，但一个都看不见）。 */
            renderStackExpand(),
          ),

          /* 智能参考线：固定两个 div，由拖动逻辑直接改 style（见 paintGuides）。
             不走 state 是因为它的位置在拖动中每帧都变 —— 走 state 就等于
             每帧渲染一次整棵画布，那正是"开着参考线就卡"的原因。 */
          h('div', {
            ref: (el) => { guideEls.current.v = el },
            style: {
              position: 'absolute', background: '#ff5fa2', pointerEvents: 'none',
              zIndex: 6, display: 'none', top: 0, width: 1, height: '100%',
            },
          }),
          h('div', {
            ref: (el) => { guideEls.current.h = el },
            style: {
              position: 'absolute', background: '#ff5fa2', pointerEvents: 'none',
              zIndex: 6, display: 'none', left: 0, height: 1, width: '100%',
            },
          }),

          // 框选矩形
          box ? h('div', {
            style: {
              position: 'absolute', pointerEvents: 'none', zIndex: 7,
              left: box.x0, top: box.y0,
              width: Math.abs(box.x1 - box.x0),
              height: Math.abs(box.y1 - box.y0),
              border: '1px solid #4d9fff',
              background: 'rgba(77,159,255,.12)',
            },
          }) : null,
          nodes === null && !err
            ? h('div', { className: 'yc-hint' }, '载入中…',
                h('br'),
                emb ? null : h('span', { style: { fontSize: 11.5, opacity: .8 } },
                  '（底部「✕ 返回对话」或按 Esc 可以退出）'))
            : nodes && nodes.length === 0
              ? h('div', { className: 'yc-hint' },
                  '画布是空的', h('br'),
                  h('span', { style: { fontSize: 11.5 } }, '先去生成几张图'),
                  h('br'),
                  emb ? null : h('span', { style: { fontSize: 11.5, opacity: .8 } },
                    '（底部「✕ 返回对话」或按 Esc 可以退出）'))
              : null
        ),

        // 控制条全部放在底部 —— 顶部被窗口标题栏占着，放上面会被挡住
        h('div', { className: 'yc-tip' },
          '拖空白框选 · 空格/中键平移 · 滚轮缩放 · 拖图移动 · Alt+拖复制'
          + ' · ＋导入批量放图 / Ctrl+V 粘一张 · 图左下角 ⤴ = 发到对话框'
          + ' · 双击看大图'),

        toast ? h('div', { className: 'yc-toast' + (toast.bad ? ' bad' : '') },
          toast.text) : null,

        h('div', { className: 'yc-foot' },
          h('div', { className: 'yc-grp' },
            STAGES.map(s => h('span', {
              key: s.id,
              className: 'yc-chip' + (hidden.includes(s.id) ? ' off' : ''),
              onClick: () => toggleStage(s.id),
              title: hidden.includes(s.id)
                ? `「${s.name}」已隐藏，点一下显示`
                : `点一下隐藏「${s.name}」`,
              style: hidden.includes(s.id) ? {} : {
                background: s.color + '22', color: s.color, borderColor: s.color + '44',
              },
            }, `${s.name} ${countBy[s.id] || 0}`))),

          h('button', {
            className: 'yc-btn', title: '缩小（滚轮也行）',
            onClick: () => setView(v => ({ ...v, z: Math.max(0.08, v.z / 1.2) })),
          }, '−'),
          h('span', { className: 'yc-zoom', title: '当前缩放' }, Math.round(view.z * 100) + '%'),
          h('button', {
            className: 'yc-btn', title: '放大（滚轮也行）',
            onClick: () => setView(v => ({ ...v, z: Math.min(4, v.z * 1.2) })),
          }, '＋'),

          /* 吸附参考线开关：不喜欢粉色线的用户可以直接关掉。
             关掉只影响拖动时的对齐提示，不影响网格吸附本身。 */
          h('button', {
            className: 'yc-btn' + (snapOn ? '' : ' off'),
            title: snapOn
              ? '对齐参考线：开（拖动时会吸附并显示粉色线）。点一下关掉'
              : '对齐参考线：关。点一下打开',
            onClick: () => setSnapOn((v) => !v),
            style: { opacity: snapOn ? 1 : 0.45 },
          }, snapOn ? '⊹ 参考线' : '⊹ 参考线关'),

          h('button', {
            className: 'yc-btn', disabled: !canUndo,
            title: '撤销 (Ctrl+Z)',
            style: canUndo ? {} : { opacity: .35, cursor: 'default' },
            onClick: () => canUndo && undo(),
          }, '↶'),
          h('button', {
            className: 'yc-btn', disabled: !canRedo,
            title: '重做 (Ctrl+Shift+Z)',
            style: canRedo ? {} : { opacity: .35, cursor: 'default' },
            onClick: () => canRedo && redo(),
          }, '↷'),

          h('button', {
            className: 'yc-btn', title: '从素材库加图到画布',
            onClick: () => setPickerOpen(true),
          }, '＋ 素材'),

          /* 能力插件：画布上的功能插件卡片（拆图 / 角色待机 / 以后更多）的开关面板 */
          h('button', {
            className: 'yc-btn', title: '插件面板：功能插件开关 / 插件商店（第三方软件安装、更新、启动）',
            onClick: () => {
              const opening = !capOpen
              setCapPane('')
              setCapOpen((v) => !v)
              if (opening && capTab === 'store') loadStoreTools()
            },
          }, '🧩 插件'),

          /* 批量导入本地图片。
             这条路故意不走拖拽 —— 见 importFiles 上面那段注释。 */
          h('button', {
            className: 'yc-btn',
            title: '从本地导入：图片 / PSD / 视频 / 音频 / 其它文件（可多选、可 Ctrl+A 全选）',
            onClick: () => fileInputRef.current && fileInputRef.current.click(),
          }, '⤒ 导入'),

          h('input', {
            type: 'file',
            multiple: true,
            /* 不限 accept：给了具体列表反而会把 .psd/.blend 这类挡在外面
                （各系统的 MIME 映射不一致）。收什么由上面的扩展名白名单判定。 */
            ref: fileInputRef,
            /* data-youhui 这个标记很重要：DSH 的「发送到对话框」是靠在页面里
               找 input[type=file] 实现的，不排除掉会把我们的导入框认错。 */
            'data-youhui': 'import',
            style: { display: 'none' },
            onChange: (e) => {
              const fs = e.target.files
              importFiles(fs)
              e.target.value = ''    // 清空，允许再次选同一批
            },
          }),

          sel.length
            ? h('button', {
                className: 'yc-btn close',
                title: `从画布移除选中的 ${sel.length} 个（不删素材图）`,
                onClick: () => removeNodes(sel),
              }, `✕ ${sel.length}`)
            : null,

          h('button', {
            className: 'yc-btn', title: '把所有图缩放到一屏内',
            // 包一层：直接 onClick: fit 会把事件当第一个参数传进去
            onClick: () => fit(),
          }, '适应'),
          h('button', {
            className: 'yc-btn', title: '回到 100% 原始大小',
            onClick: () => setView({ x: 60, y: 90, z: 1 }),
          }, '100%'),

          h('div', { className: 'yc-sep' }),

          h('button', {
            className: 'yc-btn',
            title: dirty ? '有改动还没存，点一下立刻保存' : '已保存到 data/canvas.json',
            onClick: () => save(),
          }, dirty ? '保存*' : '已保存'),

          emb
            ? h('button', {
                className: 'yc-btn primary',
                title: '全屏打开画布（占满整个窗口）',
                onClick: () => props.onFullscreen && props.onFullscreen(),
              }, '⛶ 全屏')
            : h('button', {
                className: 'yc-btn close',
                title: '回到对话界面（按 Esc 也行）',
                onClick: onClose || (() => {}),
              }, '✕ 返回对话')
        ),

        addOpen ? h('div', {
          className: 'yc-add',
          // 从双击点往右下弹（不是往上 —— 这里不在底栏）
          style: { left: addPos.x, top: addPos.y },
          onMouseDown: (e) => e.stopPropagation(),
        },
          h('div', { className: 'hd2' }, '在这里加'),
          h('div', {
            className: 'it',
            title: '写提示词，把参考图连进来，然后生成',
            onClick: () => { setAddOpen(false); addGenCard(addWorld) },
          }, '生图卡片'),
          (nodeTypes || []).filter((t) => t.id === 'workbench').map((t) =>
            (t.ops || []).filter((op) => op.enabled !== false && capEnabled(op.id)).map((op) => h('div', {
              key: t.id + ':' + op.id,
              className: 'it',
              title: op.hint,
              onClick: () => addNode(t.id, { op: op.id }),
            }, (op.icon ? op.icon + ' ' : '') + op.title))),
          /* 分组：不需要选"哪种活"，直接加 */
          (nodeTypes || []).filter((t) => t.id === 'group').map((t) =>
            h('div', {
              key: 'add:' + t.id,
              className: 'it',
              title: t.hint,
              onClick: () => addNode(t.id, {}),
            }, t.title)),
          !nodeTypes ? h('div', { className: 'sub' }, '正在读类型表…') : null,
          h('div', { className: 'sub', style: { opacity: .7 } }, '更多功能插件 → 底栏「🧩 插件」')
        ) : null,

        err ? h('div', { style: {
          position: 'fixed', left: '50%', top: 70, transform: 'translateX(-50%)',
          background: 'rgba(242,84,91,.12)', border: '1px solid rgba(242,84,91,.35)',
          color: '#ff9ca1', padding: '9px 14px', borderRadius: 8, fontSize: 12, zIndex: 8,
          maxWidth: '70vw',
        } }, err) : null,

        menu ? h('div', {
          className: 'yc-menu',
          style: {
            left: Math.min(menu.x, window.innerWidth - 180),
            top: Math.min(menu.y, window.innerHeight - 220),
          },
        },
          h('div', { style: { fontSize: 10.5, color: '#5c626b', padding: '4px 11px 6px' } },
            '移到哪一组？'),
          STAGES.map(s => h('div', {
            key: s.id,
            className: 'it',
            onClick: () => setStage(menu.node, s.id),
          },
            h('span', { className: 'd', style: { background: s.color } }),
            h('span', null, s.name),
            menu.node.stage === s.id
              ? h('span', { style: { marginLeft: 'auto', fontSize: 10.5, color: '#5c626b' } }, '当前')
              : null)),
          h('div', { className: 'sep' }),
          // 判定：选中多个就整批改
          h('div', { style: { fontSize: 10.5, color: '#5c626b', padding: '4px 11px 6px' } },
            sel.length > 1 ? `判定这 ${sel.length} 个` : '判定'),
          JUDGE.map(j => h('div', {
            key: j.id, className: 'it',
            onClick: () => setJudge(sel.length > 1 ? sel : [menu.node.id], j.id),
          },
            h('span', { className: 'd', style: { background: j.color } }),
            h('span', null, j.id),
            (menu.node.archive || {}).judge
              && (menu.node.archive || {}).judge.state === j.id
              ? h('span', { style: { marginLeft: 'auto', fontSize: 10.5, color: '#5c626b' } }, '当前')
              : null)),
          h('div', { className: 'sep' }),
          /* 分组没有档案也没有图 —— 这两项对它没意义，不显示 */
          (menu.node.type || 'asset') === 'group' ? null : h('div', {
            className: 'it',
            onClick: () => openArchive(menu.node),
          }, h('span', null, '看档案')),
          (menu.node.type || 'asset') === 'group' ? null : h('div', {
            className: 'it',
            onClick: () => {
              hideMenu()
              openZoom(menu.node)
            },
          }, h('span', null, '看大图')),
          h('div', {
            className: 'it',
            title: '复制一份放旁边。卡片会把连进来的参考图一起复制 —— 「再生成一版」用这个，别改原件',
            onClick: () => cloneNodeAt(menu.node),
          }, h('span', null, menu.node && menu.node.kind === 'gen'
              ? '复制这张卡片（再开一版）' : '复制一份')),
          /* 打组：选中多个时才出现（单个打组没意义） */
          sel.length > 1 ? h('div', {
            className: 'it',
            title: '把选中的这些框成一组，之后拖分组会连它们一起走（Ctrl+G）',
            onClick: () => { hideMenu(); groupSelected(sel) },
          }, h('span', null, `打成一组（${sel.length} 个）`)) : null,
          h('div', {
            className: 'it danger',
            title: '从画布移除，素材图不会被删',
            onClick: () => removeNodes(sel.length > 1 ? sel : [menu.node.id]),
          }, h('span', null, sel.length > 1 ? `移除这 ${sel.length} 个` : '从画布移除'))
        ) : null,

        detail ? h(ArchivePanel, {
          node: detail.node,
          loading: detail.loading,
          err: detail.err,
          onClose: () => setDetail(null),
          onJudge: (state) => {
            setJudge([detail.node.id], state)
            setDetail((d) => d ? {
              ...d,
              node: { ...d.node, archive: {
                ...(d.node.archive || {}),
                judge: { ...((d.node.archive || {}).judge || {}), state, by: 'user' },
              } },
            } : d)
          },
        }) : null,

        /* 发请求前的预览（fixed 弹层，自己算不着后端的数据） */
        renderPreview(),

        /* MJ 参数面板（fixed 弹层，锚在卡片的「MJ 参数」按钮旁） */
        renderMjPanel(),
        /* 叠图面板（fixed 弹层，锚在卡片的「叠图」按钮旁） */
        renderImgPanel(),
        /* 全屏提示词编辑（modal，点提示词框右上角的小按钮打开） */
        renderPromptEditor(),
        /* 功能插件面板（modal）：能力插件开关 */
        renderCapPanel(),
        /* 没装 PhotoCraft / Concat 时的安装提示 */
        renderToolPrompt(),
        /* 风格卡片悬停预览（fixed 浮层，不接鼠标事件） */
        renderStyleHover(),
        /* 风格编辑框 + 素材库选图（modal） */
        renderStyleEditor(),
        renderStylePicker(),

        pickerOpen ? h('div', { className: 'yc-pick' },
          h('div', { className: 'box' },
            h('div', { className: 'hd' },
              h('b', null, '从素材库加图'),
              h('span', { style: { fontSize: 11, color: '#6b727b' } },
                pickerAssets ? `${pickerAssets.length} 张` : '读取中…'),
              h('span', { style: { flex: 1 } }),
              h('button', {
                className: 'yc-btn', onClick: () => setPickerOpen(false),
              }, '关闭')),
            h('div', { className: 'bd' },
              pickerAssets === null
                ? h('div', { className: 'yc-load' }, '读取中…')
                : pickerAssets.map((a) => h('div', {
                    key: a.id, className: 'it', title: a.name || a.id,
                    onClick: () => addAsset(a),
                  },
                    h('img', { src: fileUrl(a.file), alt: '', loading: 'lazy' }),
                    h('div', { className: 'nm' }, esc(a.name || a.id))))))) : null,

        zoom ? h('div', {
          className: 'yc-zoomimg',
          onClick: () => {
            if (zoom.objUrl) URL.revokeObjectURL(zoom.objUrl)
            setZoom(null)
          },
          // 滚轮缩放：必须手动挂 passive:false，React 的 onWheel 拦不住默认行为
          ref: (el) => {
            if (!el || el.__wheelBound) return
            el.__wheelBound = true
            el.addEventListener('wheel', (e) => {
              e.preventDefault()
              const step = e.deltaY > 0 ? 0.88 : 1.12
              setZoom((cur) => cur
                ? { ...cur, z: Math.min(12, Math.max(0.3, cur.z * step)) }
                : cur)
            }, { passive: false })
          },
        },
          /* 媒体（视频/音频）用原生播放器；图片还是缩放看大图。 */
          (zoom.media === 'video' || zoom.media === 'audio')
            ? h('div', {
                style: {
                  display: 'flex', flexDirection: 'column', alignItems: 'center',
                  gap: 12, maxWidth: '86vw',
                },
                // 点播放器本身不要关掉预览
                onClick: (e) => e.stopPropagation(),
              },
                zoom.loading ? h('div', { style: { color: '#8b9199', fontSize: 13 } },
                  '读取中…') : null,
                zoom.err ? h('div', { style: { color: '#ff9ca1', fontSize: 13 } },
                  zoom.err) : null,
                zoom.src
                  ? (zoom.media === 'video'
                      ? h('video', {
                          src: zoom.src, controls: true, autoPlay: true,
                          style: { maxWidth: '86vw', maxHeight: '78vh', borderRadius: 8 },
                        })
                      : h('audio', {
                          src: zoom.src, controls: true, autoPlay: true,
                          style: { width: '60vw', maxWidth: 560 },
                        }))
                  : null,
                h('div', { className: 'hint' }, '点空白关闭 · Esc 退出'))
            : h('img', {
                src: zoom.src,
                style: { transform: `scale(${zoom.z})` },
                title: zoomStackN > 1 ? '点一下看这一组的下一张' : undefined,
                // 点图片本身不关闭（放大后想细看，误点一下别给我关掉）
                // 结果叠：点图 = 看这叠里的下一张（循环）
                onClick: (e) => {
                  e.stopPropagation()
                  if (zoomStackN > 1) zoomStackStep(1)
                },
              }),
          zoomStackN > 1 ? h('button', {
            type: 'button', className: 'yc-zoom-nav prev', title: '上一张',
            onClick: (e) => { e.stopPropagation(); zoomStackStep(-1) },
          }, '‹') : null,
          zoomStackN > 1 ? h('button', {
            type: 'button', className: 'yc-zoom-nav next', title: '下一张',
            onClick: (e) => { e.stopPropagation(); zoomStackStep(1) },
          }, '›') : null,
          (zoom.media === 'video' || zoom.media === 'audio') ? null
            : h('div', { className: 'hint' },
                zoomStackN > 1
                  ? `${(zoom.stackIndex || 0) + 1} / ${zoomStackN}　点图看下一张 · 滚轮缩放 · 点空白关闭 · Esc 退出`
                  : `${Math.round(zoom.z * 100)}%　滚轮缩放 · 点空白关闭 · Esc 退出`)
        ) : null
      )
    }

    return Canvas
    }
