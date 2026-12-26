/* 81 · 回收站 + 内嵌提示 + 相对路径工具。 */
    /* ---------------- 回收站 ---------------- */
    function TrashView(props) {
      ensureCss()
      const rpc = props.rpc
      const [items, setItems] = useState(null)
      const [err, setErr] = useState('')
      const [busy, setBusy] = useState('')
      const [keepDays, setKeepDays] = useState(30)
      const [purged, setPurged] = useState(0)

      const load = useCallback(async () => {
        setErr('')
        try {
          const d = await call(rpc, 'projectTrash', {})
          if (!d?.ok) throw new Error(d?.error || '读不到回收站')
          setItems(d.trash || [])
          setKeepDays(d.retentionDays || 30)
          setPurged(d.purged || 0)
        } catch (e) { setErr(String(e?.message || e)); setItems([]) }
      }, [rpc])

      useEffect(() => { load() }, [load])

      const restore = async (it) => {
        setBusy(it.name)
        setErr('')
        try {
          const d = await call(rpc, 'projectRestore', { name: it.name })
          if (!d?.ok) throw new Error(d?.error || '恢复失败')
          await load()
          props.onRestored && props.onRestored()
        } catch (e) { setErr(String(e?.message || e)) }
        finally { setBusy('') }
      }

      return h(Boundary, null,
        h('div', { className: 'yh-wrap', ref: props.rootRef },
          h('div', {
            style: {
              display: 'flex', alignItems: 'center', gap: 8, padding: '10px 11px 9px',
              borderBottom: '1px solid ' + T.line, flex: '0 0 auto',
            },
          },
            h(Btn, { kind: 'ghost', size: 'sm', onClick: props.onBack }, '‹ 项目'),
            h('span', { style: { fontSize: 13, fontWeight: 600, color: T.fg } }, '回收站'),
            h(Tag, { tone: 'plain' }, items ? `${items.length} 个` : '—'),
            h('span', { style: { flex: 1 } }),
            h(Btn, { kind: 'ghost', size: 'sm', onClick: load }, '↻')),

          err ? h('div', {
            style: {
              margin: '8px 11px 0', padding: '8px 11px', borderRadius: T.r2,
              fontSize: 11.5, background: 'rgba(242,84,91,.1)',
              border: '1px solid rgba(242,84,91,.32)', color: '#ff9ca1',
            },
          }, err) : null,

          h('div', { style: { flex: 1, overflow: 'auto', padding: '11px' } },
            h('div', {
              style: { fontSize: 10.5, color: T.fg3, lineHeight: 1.8, marginBottom: 10 },
            }, `删掉的项目会留在这里，只保留 ${keepDays} 天，过期自动清除。恢复后会回到项目列表。`),

            purged > 0 ? h('div', {
              style: {
                fontSize: 10.5, color: '#c98a2e', lineHeight: 1.8, marginBottom: 10,
                padding: '6px 9px', borderRadius: T.r2,
                background: 'rgba(245,165,36,.08)',
                border: '1px solid rgba(245,165,36,.3)',
              },
            }, `已自动清除 ${purged} 个超过 ${keepDays} 天的项目`) : null,

            items === null
              ? h('div', { style: { padding: 30, textAlign: 'center', fontSize: 12, color: T.fg3 } }, '读取中…')
              : items.length === 0
                ? h(Empty, { title: '回收站是空的', hint: '删掉的项目会出现在这里' })
                : items.map((it) => h('div', {
                    key: it.name,
                    style: {
                      display: 'flex', alignItems: 'center', gap: 9,
                      padding: '9px 11px', marginBottom: 8, borderRadius: T.r,
                      border: '1px solid ' + T.line, background: T.card,
                    },
                  },
                    h('div', { style: { flex: 1, minWidth: 0 } },
                      h('div', {
                        style: {
                          fontSize: 12, fontWeight: 600, color: T.fg,
                          whiteSpace: 'nowrap', overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        },
                      }, esc(it.projectName)),
                      h('div', {
                        style: { fontSize: 10.5, color: T.fg3, marginTop: 2 },
                      }, `${it.nodeCount} 个东西 · 删于 ${it.deletedAt}`
                        + (it.daysLeft !== undefined
                          ? ` · 还剩 ${it.daysLeft} 天` : ''))),
                    h(Btn, {
                      kind: 'primary', size: 'sm', disabled: busy === it.name,
                      onClick: () => restore(it),
                    }, busy === it.name ? '恢复中…' : '恢复'))))))
    }

    /* inert 提示 */
    function InertNote() {
      return h('div', {
        style: {
          margin: '8px 11px 0', padding: '9px 11px', borderRadius: T.r2,
          fontSize: 11.5, lineHeight: 1.7,
          background: 'rgba(245,165,36,.1)',
          border: '1px solid rgba(245,165,36,.32)', color: '#f5c66a',
        },
      },
        '面板现在点不动：窗口太窄，DSH 把右侧栏设成了不可交互。',
        h('br'),
        '把窗口拉宽到 768px 以上，或用输入框旁的「🎨 游绘」开全屏。')
    }

    /* 图片路径 → 相对 URL（画布内部由 RPC 读字节，这里只给 picker 兜底用） */
    function fileUrl(p) {
      if (!p) return ''
      return String(p).replace(/^\/+/, '')
    }
