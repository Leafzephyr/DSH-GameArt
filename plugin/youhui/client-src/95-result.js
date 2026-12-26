/* 95 · 工具结果视图：生成完内联在对话里的那块。 */
    /* ---------- 工具结果：内联在对话里 ---------- */
    function ResultView(props) {
      ensureCss()
      const rpc = props.rpc
      const r = props.result || props.value || {}
      const files = r.files || []
      const [srcs, setSrcs] = useState({})
      const [zoom, setZoom] = useState(null)

      useEffect(() => {
        if (!rpc || !files.length) return
        let alive = true
        ;(async () => {
          const next = {}
          for (const f of files) {
            try {
              const v = await call(rpc, 'image', { path: f })
              if (!alive) return
              if (v?.dataBase64) {
                next[f] = `data:${v.mediaType || 'image/png'};base64,${v.dataBase64}`
              }
            } catch {}
          }
          if (alive) setSrcs(next)
        })()
        return () => { alive = false }
      }, [rpc, files.join('|')])

      if (!r.ok && r.error) {
        return h('div', { className: 'yh-wrap', style: { padding: 8 } },
          h('div', { className: 'yh-err' }, `生成失败：${esc(r.error)}`),
          r.hint ? h('div', { className: 'yh-err', style: { background: 'transparent', border: 'none', color: 'var(--dsw-alias-label-secondary,#8b8f96)' } }, esc(r.hint)) : null)
      }

      return h('div', { className: 'yh-inline' },
        h('div', { className: 'yh-bar', style: { borderBottom: 'none', padding: '4px 2px' } },
          h('span', { className: 'yh-tab on' }, esc(r.recipe || '—')),
          r.preset ? h('span', { className: 'yh-tab' }, esc(r.preset)) : null,
          r.size ? h('span', { className: 'yh-tab' }, esc(r.size)) : null,
          r.elapsedSec ? h('span', { className: 'yh-tab' }, `${r.elapsedSec}s`) : null,
          r.mock ? h('span', { className: 'yh-tab', style: { color: '#ff9ca1' } }, 'MOCK · 未花钱') : null),
        files.length
          ? h('div', { className: 'yh-grid', style: { padding: '4px 2px' } },
              files.map((f) => h('div', {
                key: f, className: 'yh-cell',
                onClick: () => srcs[f] && setZoom(srcs[f]),
              },
                r.mock ? h('span', { className: 'm' }, 'MOCK') : null,
                srcs[f] ? h('img', { src: srcs[f], alt: '' }) : null)))
          : h('div', { className: 'yh-empty' }, '这次没有出图'),
        r.prompt ? h('details', { style: { padding: '4px 2px' } },
          h('summary', { style: { cursor: 'pointer', fontSize: 11.5, color: 'var(--dsw-alias-label-secondary,#8b8f96)' } },
            `提示词 ${r.promptLength || r.prompt.length} 字符`),
          h('div', { style: { fontSize: 11, lineHeight: 1.7, marginTop: 5, color: 'var(--dsw-alias-label-secondary,#8b8f96)', wordBreak: 'break-word' } },
            esc(r.prompt))) : null,
        zoom ? h('div', { className: 'yh-zoom', onClick: () => setZoom(null) },
          h('img', { src: zoom })) : null)
    }

    // ------------------------------------------------------------------
