/* 10 · 面板样式表（yh-style）+ ensureCss + esc。
      「能不能用」的布局一律内联在组件里，这张表只管 hover / 焦点这类装饰。 */
    const CSS = `
.yh-wrap{font:13px/1.6 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  color:var(--dsw-alias-label-primary,#e8e9ec);display:flex;flex-direction:column;
  height:100%;min-height:0}
.yh-bar{display:flex;align-items:center;gap:6px;padding:8px 10px;flex-wrap:wrap;
  border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.09));flex:0 0 auto}
.yh-tab{font:inherit;font-size:11.5px;cursor:pointer;padding:4px 10px;border-radius:14px;
  border:1px solid transparent;background:transparent;
  color:var(--dsw-alias-label-secondary,#8b8f96)}
.yh-tab:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.07))}
.yh-tab.on{background:var(--dsw-alias-bg-module-platform,rgba(255,255,255,.09));
  color:var(--dsw-alias-label-primary,#e8e9ec);border-color:var(--dsw-alias-border-l1,rgba(255,255,255,.12))}
.yh-body{flex:1;overflow:auto;padding:10px;min-height:0;position:relative}
.yh-body.nopad{padding:0;overflow:hidden}
.yh-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:7px}
.yh-cell{position:relative;border-radius:7px;overflow:hidden;cursor:zoom-in;aspect-ratio:1;
  border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.1));background:#0d0e10}
.yh-cell img{width:100%;height:100%;object-fit:cover;display:block}
.yh-cell .m{position:absolute;left:3px;top:3px;font-size:8.5px;padding:1px 4px;border-radius:8px;
  background:rgba(242,84,91,.88);color:#fff;letter-spacing:.02em}
.yh-cell .n{position:absolute;left:0;right:0;bottom:0;padding:2px 5px;font-size:9.5px;
  background:linear-gradient(transparent,rgba(0,0,0,.86));color:#d6d9de;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.yh-rec{padding:7px 9px;border-radius:7px;margin-bottom:5px;cursor:default;
  border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08));
  background:var(--dsw-alias-bg-module-platform,rgba(255,255,255,.03))}
.yh-rec .t{font-size:12px;font-weight:600}
.yh-rec .d{font-size:10.5px;color:var(--dsw-alias-label-tertiary,#7d848e);margin-top:2px;
  line-height:1.5}
.yh-rec .p{font-size:10px;color:var(--dsw-alias-label-secondary,#8b8f96);margin-top:4px;
  display:flex;gap:4px;flex-wrap:wrap}
.yh-rec .p span{background:rgba(255,255,255,.06);padding:1px 6px;border-radius:9px}
.yh-empty{padding:30px 16px;text-align:center;font-size:11.5px;
  color:var(--dsw-alias-label-tertiary,#7d848e);line-height:1.9}
.yh-err{margin:8px;padding:9px 11px;border-radius:7px;font-size:11.5px;line-height:1.65;
  background:rgba(242,84,91,.1);border:1px solid rgba(242,84,91,.3);color:#ff9ca1;
  word-break:break-word}
.yh-zoom{position:fixed;inset:0;z-index:80;background:rgba(0,0,0,.92);
  display:grid;place-items:center;cursor:zoom-out}
.yh-zoom img{max-width:92vw;max-height:92vh;border-radius:8px}
.yh-sect{font-size:10.5px;color:var(--dsw-alias-label-tertiary,#7d848e);
  letter-spacing:.06em;margin:2px 2px 8px}
.yh-inline{border-radius:8px;padding:2px}

/* 新建项目按钮 */
.yh-new{width:100%;box-sizing:border-box;font:inherit;font-size:12.5px;cursor:pointer;
  padding:10px;border-radius:9px;margin-bottom:10px;
  border:1px dashed rgba(109,176,255,.45);background:rgba(77,159,255,.08);
  color:#9cc8ff;transition:.12s}
.yh-new:hover:not(:disabled){background:rgba(77,159,255,.16);border-color:#6fb0ff}
.yh-new:disabled{opacity:.5;cursor:default}

/* 项目卡片 */
.yh-proj{border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.09));
  border-radius:9px;overflow:hidden;margin-bottom:9px;
  background:var(--dsw-alias-bg-module-platform,rgba(255,255,255,.025))}
.yh-proj .cov{display:flex;height:68px;gap:2px;background:#0d0e10;overflow:hidden}
.yh-proj .cov img{flex:1;min-width:0;height:100%;object-fit:cover;display:block}
.yh-proj .cov .nocov{flex:1;display:grid;place-items:center;font-size:11px;color:#4a5058}
.yh-proj .meta{padding:8px 10px 6px}
.yh-proj .nm{font-size:12.5px;font-weight:600;white-space:nowrap;overflow:hidden;
  text-overflow:ellipsis}
.yh-proj .sub{font-size:10.5px;color:var(--dsw-alias-label-tertiary,#7d848e);margin-top:2px}
.yh-proj .acts{display:flex;gap:6px;padding:0 10px 9px}
.yh-btn{font:inherit;font-size:11px;cursor:pointer;padding:3px 10px;border-radius:6px;
  border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.14));
  background:transparent;color:var(--dsw-alias-label-secondary,#8b8f96)}
.yh-btn:hover{background:rgba(255,255,255,.08);color:var(--dsw-alias-label-primary,#e8e9ec)}
.yh-btn.primary{background:#4d9fff;border-color:#4d9fff;color:#fff;font-weight:500}
.yh-btn.primary:hover{background:#5aa8ff}

/* 设置 */
.yh-set-row{display:flex;align-items:center;gap:10px;padding:9px 11px;border-radius:8px;
  border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.09));margin-bottom:9px}
.yh-set-row .t{font-size:12px;font-weight:600}
.yh-set-row .d{font-size:10.5px;color:var(--dsw-alias-label-tertiary,#7d848e);margin-top:2px}
.yh-prov{border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.09));
  border-radius:9px;padding:9px 11px;margin-bottom:9px}
.yh-prov.on{border-color:rgba(77,159,255,.45);background:rgba(77,159,255,.05)}
.yh-prov .hd{display:flex;align-items:center;gap:7px;margin-bottom:7px}
.yh-prov .dot{width:7px;height:7px;border-radius:50%;background:#4a5058;flex:0 0 auto}
.yh-prov .dot.ok{background:#3ddc97}
.yh-prov .nm{font-size:11.5px;font-weight:600}
.yh-prov .badge{font-size:9.5px;padding:1px 6px;border-radius:9px;
  background:rgba(77,159,255,.2);color:#9cc8ff}
.yh-prov .ln{display:flex;align-items:center;gap:7px;padding:3px 0;
  border-bottom:1px solid rgba(255,255,255,.05)}
.yh-prov .ln label{font-size:10.5px;color:#7d848e;width:30px;flex:0 0 auto}
.yh-prov .ln input{flex:1;min-width:0;font:inherit;font-size:11px;padding:3px 7px;
  border-radius:5px;border:1px solid rgba(255,255,255,.1);
  background:rgba(0,0,0,.25);color:var(--dsw-alias-label-primary,#e8e9ec)}
.yh-prov .ln input:focus{outline:none;border-color:#4d9fff}
.yh-sect{font-size:10.5px;color:#7d848e;letter-spacing:.06em;
  margin:14px 2px 8px}

/* 模型清单弹层（设置页）—— 只剩"装饰"。

   布局（fixed / 撑满 / 滚动区 / 可见的底栏）**一律写内联**，理由：
   弹层能不能立起来是"功能"，不能押在一张样式表上。2026-12-24 连着踩两次：
   第一次样式写进了画布那张表（yc-style）等于没写；第二次热替换后
   <style> 内容是旧的、新类名一条不生效 —— 两次的表现都是"265 行全铺开、
   底部「完成」跑到屏幕外，看起来像没有保存按钮"。

   这张表只管 hover / 焦点这类不进内联的东西；
   改了这里的规则会随着 ensureCss 就地替换生效，不用硬刷新。 */
.yh-mpk *{box-sizing:border-box}
.yh-mpk .srch{flex:1;min-width:90px;font:inherit;font-size:11px;padding:3px 8px;
  border-radius:6px;border:1px solid rgba(255,255,255,.12);
  background:rgba(0,0,0,.32);color:#e8e9ec;outline:none}
.yh-mpk .srch:focus{border-color:#4d9fff}
.yh-mpk .row:hover{background:rgba(255,255,255,.055)}
`

    let cssDone = false
    /* 注入样式表。

       **不能只凭 cssDone / 元素已存在就跳过**：插件热替换（改代码不刷新页面）时
       <style> 会留在 DOM 里，但内容是上一版 —— 新写的类一条都不生效，
       而且一个字都不报错，表现为「这个元素根本没有样式」。
       2026-12-24 连续踩了两次（模型清单弹层摊成纯文本、点了没反馈）。
       所以：元素在、内容不一样 → 就地换掉。 */
    function ensureCss() {
      const old = document.getElementById('yh-style')
      if (old) {
        if (old.textContent !== CSS) old.textContent = CSS
        cssDone = true
        return
      }
      cssDone = true
      const el = document.createElement('style')
      el.id = 'yh-style'
      el.textContent = CSS
      document.head.appendChild(el)
    }

    const esc = (s) => String(s ?? '')

    /* rpc.call 返回 {ok, value} —— 业务数据在 value 里 */
    async function call(rpc, endpoint, payload) {
      const r = await rpc.call(RPC, endpoint, payload)
      if (!r || r.ok !== true) {
        throw new Error(r?.error?.message || r?.error || '调用失败')
      }
      return r.value
    }

