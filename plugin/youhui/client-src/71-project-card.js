/* 71 · 项目卡片（封面 / 打开 / 删除）。 */
    /* ---------------- 项目卡片 ---------------- */
    function ProjectCard({ p, covers, onOpen, onDelete }) {
      const [hover, setHover] = useState(false)
      const imgs = (p.covers || []).map((f) => covers[f]).filter(Boolean)
      const counts = p.counts || {}
      const total = Object.values(counts).reduce((a, b) => a + (b || 0), 0) || p.nodeCount || 0

      return h('div', {
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        style: {
          marginBottom: 10, borderRadius: T.r, overflow: 'hidden',
          border: '1px solid ' + (hover ? 'rgba(77,159,255,.42)' : T.line),
          background: hover ? T.cardHover : T.card,
          transition: 'border-color .14s, background .14s',
        },
      },
        // 封面
        h('div', {
          onClick: onOpen,
          style: {
            height: 76, display: 'flex', gap: 2, cursor: 'pointer',
            background: 'linear-gradient(135deg,#0e1013,#15181d)',
            overflow: 'hidden', position: 'relative',
          },
        },
          imgs.length
            ? imgs.slice(0, 4).map((src, i) => h('img', {
                key: i, src, alt: '',
                style: { flex: 1, minWidth: 0, height: '100%', objectFit: 'cover', display: 'block' },
              }))
            : h('div', {
                style: {
                  flex: 1, display: 'grid', placeItems: 'center',
                  fontSize: 11, color: '#3d434b',
                },
              }, '空画布'),
          // 张数角标
          h('span', {
            style: {
              position: 'absolute', right: 6, bottom: 5, fontSize: 9.5,
              padding: '1px 6px', borderRadius: 9, background: 'rgba(0,0,0,.62)',
              color: '#c9ced6', backdropFilter: 'blur(2px)',
            },
          }, `${total} 张`)),

        // 信息 + 操作
        h('div', { style: { padding: '8px 10px 9px' } },
          h('div', {
            style: {
              fontSize: 12.5, fontWeight: 600, color: T.fg,
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            },
          }, esc(p.name)),
          h('div', {
            style: {
              display: 'flex', alignItems: 'center', gap: 6, marginTop: 4,
              fontSize: 10.5, color: T.fg3,
            },
          },
            h('span', null, p.updated || ''),
            h('span', { style: { flex: 1 } }),
            ['draft', 'refine', 'done'].map((k) => counts[k]
              ? h(Tag, {
                  key: k,
                  tone: k === 'done' ? 'ok' : k === 'refine' ? 'accent' : 'warn',
                }, `${k === 'draft' ? '草图' : k === 'refine' ? '待优化' : '完成'} ${counts[k]}`)
              : null)),
          h('div', { style: { display: 'flex', gap: 6, marginTop: 8 } },
            h(Btn, { kind: 'primary', size: 'sm', grow: true, onClick: onOpen }, '打开'),
            h(Btn, {
              kind: 'danger', size: 'sm', title: '删除项目（不删素材图）',
              onClick: onDelete,
            }, '删除'))))
    }

