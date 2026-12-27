/* 97 · 注册：侧栏座位 / 右键菜单 / 工具结果视图。 */
    /* remote.directoryPicker：设置页「选择文件夹…」要用（和「添加工作区」同一个
       DSH 官方选择器）。Cordis 要求用了的嵌套服务必须先声明 inject，
       否则访问 ctx.remote.directoryPicker 会抛
       "cannot get property remote.directoryPicker without inject"（实际踩到）。 */
    const inject = ['slots', 'sidebarRightTabs', 'sidebarRight', 'connection',
      'remote', 'remote.directoryPicker']

    function apply(ctx) {
      ensureCss()

      const connection = ctx.get('connection')
      const rpc = connection?.rpc || null
      if (!rpc) return

      /* 选文件夹：DSH 官方的 directoryPicker Remote（跟「添加工作区」同一个原生对话框）。
         返回 { ok, path }；path 为空串 = 用户取消；宿主不支持时 ok:false（调用方退回手填）。
         为什么不在浏览器用 showDirectoryPicker：它拿不到磁盘绝对路径。 */
      const pickDir = async () => {
        try {
          let dp = null
          try { dp = ctx.remote && ctx.remote.directoryPicker } catch { dp = null }
          if (!dp || typeof dp.pick !== 'function') {
            try { const rem = ctx.get('remote'); dp = rem && rem.directoryPicker } catch { dp = null }
          }
          if (!dp || typeof dp.pick !== 'function') {
            try { dp = ctx.get('remote.directoryPicker') } catch { dp = null }
          }
          if (!dp || typeof dp.pick !== 'function') {
            return { ok: false, error: '这个宿主没有文件夹选择器' }
          }
          const r = await dp.pick()
          if (!r) return { ok: false, error: '文件夹选择没有返回结果' }
          if (!r.ok) return { ok: false, error: String((r.error && r.error.message) || '选择文件夹失败') }
          return { ok: true, path: r.value || '' }
        } catch (e) {
          return { ok: false, error: String(e?.message || e) }
        }
      }

      // ---- 无限画布：注册到 shell.overlay（占满整屏）----
      // overlay 组件一直挂着，用内部 state 控制显不显示。
      // 外部通过 openCanvasFn 打开。
      const Canvas = makeCanvas(React, rpc, call)
      let openCanvasFn = null

      function CanvasHost() {
        const [open, setOpen] = useState(false)
        const [pid, setPid] = useState('')
        useEffect(() => {
          openCanvasFn = (p) => { setPid(p || ''); setOpen(true) }
          return () => { openCanvasFn = null }
        }, [])
        if (!open || !pid) return null
        const node = h(Canvas, { pid, sessionId: CURRENT_SESSION_ID, onClose: () => setOpen(false) })
        // 挂到 body 才算真全屏：不受侧栏/主区/overlayLayer 任何容器限制
        return createPortal ? createPortal(node, document.body) : node
      }

      try {
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: 'youhui-canvas' }, CanvasHost))
      } catch { /* 没有 overlay 插槽就算了 */ }

      // 快捷键 + 命令面板入口：右侧栏标签页被叉掉后，这是最稳的回退
      // （用户不一定找得到右下角的小按钮）
      const shortcuts = (() => { try { return ctx.get('shortcuts') } catch { return null } })()
      if (shortcuts && typeof shortcuts.register === 'function') {
        try {
          const key = {
            code: 'KeyY',
            modifiers: ['primary', 'shift'],
          }
          // 直接 register，返回的 disposer 交给 ctx.effect 管理
          // （不要再套一层 ctx.effect(() => shortcuts.register(...))，
          //   register 本身可能已经用了 effect，双层会让命令被立刻释放）
          const disposeCmd = shortcuts.register({
            id: 'youhui.open',
            label: () => '游绘：打开画布',
            aliases: ['youhui', '游绘', 'canvas', '画布'],
            defaults: {
              'desktop:macos': key, 'desktop:windows': key, 'desktop:linux': key,
              'web:macos': key, 'web:windows': key, 'web:linux': key,
            },
            regions: ['page', 'editable'],
            resolve: () => ({
              status: 'handled',
              run: () => { if (openCanvasFn) openCanvasFn() },
            }),
          })
          if (typeof disposeCmd === 'function') {
            ctx.effect(() => disposeCmd, 'youhui: canvas command')
          }
        } catch { /* 老版本没有 shortcuts 服务 */ }
      }

      // ---- 侧栏开关 ----
      const tabs = (() => { try { return ctx.get('sidebarRightTabs') } catch { return null } })()

      /* ══ 对话图片 → 游绘图  ══

         用 DSH 官方的右键菜单扩展点，**不动它的界面**：
           ctx.contextMenus.register({ id, target: 'image', resolve })
         resolve 拿到的是 {(url, name, mediaType)}，返回一个带 run 的菜单项。
         菜单项的失败提示由 DSH 自己弹（通过 failureLabel）。

         为什么不做成"图片旁边的小按钮"：
           图片是 conversation.images.content 这个 Factory 在渲染，
           在旁边塞东西要么替换掉整个渲染器（要自己重写 gallery + 大图查看），
           要么往它 DOM 里插节点改它样式 —— 前者太重，后者就是你不想的那种做法。
         右键菜单是唯一"插件正规、不碰别人地盘"的位置。 */
      const ctxMenus = (() => { try { return ctx.get('contextMenus') } catch { return null } })()
      if (ctxMenus && typeof ctxMenus.register === 'function') {
        try {
          const off = ctxMenus.register({
            id: 'youhui.imageToCanvas',
            target: 'image',
            order: 60,
            resolve: (value) => {
              const url = value && value.url
              if (!url) return []
              return [{
                id: 'youhui.sendImage',
                label: '发送到游绘画布',
                failureLabel: '发送失败（先在游绘里打开一个项目）',
                run: async () => {
                  if (!CURRENT_PID) throw new Error('no project')
                  const resp = await fetch(url)
                  if (!resp.ok) throw new Error('fetch ' + resp.status)
                  const blob = await resp.blob()
                  if (!blob.size) throw new Error('empty')
                  const dataUrl = await new Promise((res, rej) => {
                    const fr = new FileReader()
                    fr.onload = () => res(String(fr.result || ''))
                    fr.onerror = () => rej(new Error('read'))
                    fr.readAsDataURL(blob)
                  })
                  const r1 = await call(rpc, 'assetImport', {
                    name: (value.name || '对话图') + '-' + Date.now() + '.png',
                    dataBase64: dataUrl,
                  })
                  if (!r1?.ok) throw new Error(r1?.error || 'import')
                  const r2 = await call(rpc, 'projectAddNode', {
                    pid: CURRENT_PID, asset_id: r1.assetId, stage: 'draft',
                  })
                  if (!r2?.ok) throw new Error(r2?.error || 'add')
                  if (typeof ctxMenus.notify === 'function') {
                    ctxMenus.notify('已放进游绘画布 · ' + (r1.size || ''), true)
                  }
                },
              }]
            },
          })
          if (typeof off === 'function') {
            ctx.effect(() => off, 'youhui: image context action')
          }
        } catch (e) {
          ctx.logger?.warn?.('[游绘] 注册右键菜单失败: ' + (e?.message || e))
        }
      }
      const right = (() => { try { return ctx.get('sidebarRight') } catch { return null } })()
      const hasSidebar = !!(tabs && typeof tabs.register === 'function'
                            && right && typeof right.openTab === 'function')

      if (hasSidebar) {
        // ① 类型：右侧栏靠它知道有这个标签页
        try {
          ctx.sidebarRightTabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            title: () => '游绘',
            /* guide 的 title/description 也是 **thunk**（`() => string`），
               不是字符串。传字符串会让宿主 `title()` 抛
               「entry title is not a function」，整个侧栏标签页崩掉 ——
               刷新页面后才暴露，因为旧代码一直没重载。 */
            guide: [{
              id: 'canvas',
              order: 10,
              title: () => '游绘 · 画布',
              description: () => '项目、画布与已生成的图',
            }],
          })
        } catch { /* 忽略 */ }

        // ② 主体
        try {
          ctx.slots.inject('sidebar.right.pane.tab', () =>
            ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID },
              (p) => h(Studio, { ...p, rpc, Canvas, pickDir,
                onOpenCanvas: (pid) => openCanvasFn && openCanvasFn(pid) })))
        } catch { /* 忽略 */ }

        // ③ 开一次 —— 不开的话类型注册了也不会出现，用户看不到任何东西
        let opened = false
        const openTab = () => {
          try { ctx.sidebarRight.openTab(TAB_KIND) } catch { /* 忽略 */ }
        }
        /* 入口按钮是开关：当前正显示游绘 → 收起来；否则打开（把它叫出来）。
           用 hide(tabId) 而不是 close(tabId)：停靠时它收起整列、浮窗时关掉浮窗
           （见 DSH sidebar-right 的 public API：hide 关闭浮动或收起停靠列）。
           "正显示游绘" = 侧栏展开 且 活动标签就是我们的 kind；
           活动是别人的标签时不关别人的，按打开处理（把游绘切到前面）。 */
        const toggleTab = () => {
          try {
            const sb = ctx.get('sidebarRight')
            if (sb && typeof sb.isExpanded === 'function'
              && typeof sb.active === 'function' && typeof sb.hide === 'function') {
              const a = sb.active()
              if (sb.isExpanded() && a && a.kind === TAB_KIND) {
                sb.hide(a.id)
                return
              }
            }
          } catch { /* 老宿主没有这些方法 → 退回只打开 */ }
          openTab()
        }
        const openOnce = () => {
          if (opened) return
          opened = true
          openTab()
        }
        try {
          ctx.effect(() => {
            const t = setTimeout(openOnce, 900)
            return () => clearTimeout(t)
          }, 'youhui: open sidebar tab once')
        } catch { setTimeout(openOnce, 900) }

        // ④ 常驻入口：输入框旁的小按钮，随时能重新打开
        //    （用户叉掉标签页后，没有这个就再也找不回来了）
        try {
          ctx.slots.inject('conversation.composer.dock', () =>
            ctx.slots.register({
              name: 'conversation.composer.dock',
              id: 'youhui-dock',
              order: 5,
            }, () => h(DockButton, { onOpen: toggleTab, onCanvas: () => openCanvasFn && openCanvasFn() })))
        } catch { /* 没有这个插槽就算了 */ }
      } else {
        // 旧宿主没有右侧栏 API —— 退回对话区页签（仍然可见）
        try {
          ctx.slots.inject('conversation.view', () =>
            ctx.slots.register({ name: 'conversation.view', key: TAB_ID,
                                 title: '游绘', order: 60 },
              (p) => h(Panel, { ...p, rpc })))
        } catch { /* 忽略 */ }
      }

      // 工具结果视图（跟侧栏无关，总是注册）
      try {
        ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
          name: 'tool.call.toolview',
          key: 'youhui_generate',
          inject: () => ({ rpc }),
        }, ResultView))
      } catch { /* 忽略 */ }
    }
