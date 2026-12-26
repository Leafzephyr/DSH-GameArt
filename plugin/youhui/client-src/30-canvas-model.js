/* 30 · 画布的数据模型：判定表 / 档案面板 / 适应画面算法 / 分组归属判定。 */
    /* ══ 无限画布（从 canvas.js 内联）══ */
    /* 档案里的判定状态 —— 跟 src/archive.py 的 JUDGE_STATES 一致。
       颜色语义：绿=可用、蓝=在看、灰=候选、红=弃 */
    const JUDGE = [
      { id: '候选', color: '#8b8f96' },
      { id: '试稿', color: '#4d9fff' },
      { id: '采用', color: '#3ddc97' },
      { id: '弃',   color: '#f2545b' },
    ]
    const JUDGE_BY = Object.fromEntries(JUDGE.map(j => [j.id, j]))

    /* ---------- 档案面板 ----------
       一张图的身份证：出生 / 判定 / 关系 / 去处。
       只读为主 —— 判定可以在这里改，别的段先只看（改的地方多了容易出错）。 */
    function ArchivePanel({ node, loading, err, onClose, onJudge }) {
      const arc = (node && node.archive) || {}
      const b = arc.birth || {}
      const j = arc.judge || {}
      const r = arc.rel || {}
      const d = arc.dest || {}

      const row = (label, value, mono) => h('div', {
        style: { display: 'flex', gap: 10, padding: '4px 0', alignItems: 'flex-start' },
      },
        h('span', {
          style: { fontSize: 10.5, color: T.fg3, width: 54, flex: '0 0 auto',
                   paddingTop: 1 },
        }, label),
        h('span', {
          style: { flex: 1, minWidth: 0, fontSize: 11.5, color: T.fg,
                   wordBreak: 'break-word',
                   fontFamily: mono ? 'ui-monospace,monospace' : 'inherit' },
        }, value))

      const sect = (title, children) => h('div', { style: { marginBottom: 14 } },
        h('div', {
          style: { fontSize: 10.5, color: T.fg3, letterSpacing: '.06em',
                   marginBottom: 6, paddingBottom: 4,
                   borderBottom: '1px solid ' + T.line },
        }, title),
        children)

      const hasBirth = b.recipe || b.preset || b.model || (b.prompt && b.prompt.length)

      return h('div', {
        className: 'yc-archive',
        onMouseDown: (e) => e.stopPropagation(),
      },
        h('div', { className: 'hd' },
          h('b', null, '档案'),
          h('span', { style: { fontSize: 10.5, color: T.fg3 } },
            node ? String(node.assetId || node.id).split('/').pop() : ''),
          h('span', { style: { flex: 1 } }),
          h('button', { className: 'yc-btn', onClick: onClose }, '关闭')),

        h('div', { className: 'bd' },
          loading ? h('div', { style: { padding: 20, textAlign: 'center', fontSize: 11.5, color: T.fg3 } }, '读取中…') : null,
          err ? h('div', { style: { color: '#ff9ca1', fontSize: 11.5, marginBottom: 10 } }, err) : null,

          !loading && !hasBirth ? h('div', {
            style: { fontSize: 11, color: T.fg3, lineHeight: 1.9, marginBottom: 12 },
          }, '这张图没有出生记录 —— 它是老数据，或者从素材库手动加进来的。',
             h('br'), '下一次生成会自动记。') : null,

          hasBirth ? sect('出生', h('div', null,
            row('配方', b.recipe || '—'),
            row('预设', b.preset || '—'),
            row('模型', b.model || '—'),
            row('尺寸', b.size || '—'),
            Object.keys(b.slots || {}).length
              ? row('改过槽位', Object.entries(b.slots).map(([k, v]) => `${k} = ${v}`).join('\n'), true)
              : row('改过槽位', '（全部沿用预设）'),
            (b.refs || []).length ? row('参考图', b.refs.join('\n'), true) : null,
            b.batch ? row('批次', b.batch, true) : null,
            b.at ? row('生成于', b.at) : null,
            (b.prompt && b.prompt.length) ? h('details', { style: { marginTop: 6 } },
              h('summary', {
                style: { fontSize: 10.5, color: T.fg2, cursor: 'pointer' },
              }, `提示词全文（${b.prompt.length} 字符）`),
              h('div', {
                style: { fontSize: 10.5, lineHeight: 1.8, color: T.fg2, marginTop: 6,
                         whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                         fontFamily: 'ui-monospace,monospace',
                         background: 'rgba(0,0,0,.25)', padding: 8, borderRadius: 6 },
              }, b.prompt)) : null)) : null,

          sect('判定', h('div', null,
            h('div', { style: { display: 'flex', gap: 5, marginBottom: 8, flexWrap: 'wrap' } },
              JUDGE.map(x => h('button', {
                key: x.id,
                className: 'yc-btn' + (j.state === x.id ? ' primary' : ''),
                style: j.state === x.id
                  ? { background: x.color + ' !important', borderColor: x.color + ' !important' }
                  : { borderColor: x.color + '66', color: x.color },
                onClick: () => onJudge(x.id),
              }, x.id))),
            j.by ? row('谁判的', j.by) : null,
            j.why ? row('理由', j.why) : null,
            j.at ? row('判定于', j.at) : null)),

          sect('关系', h('div', null,
            row('父', r.parent || '（无）'),
            row('子', (r.children || []).length ? r.children.join('\n') : '（无）'))),

          sect('去处', h('div', null,
            row('目标', d.target || '（未定）'),
            row('路径', d.path || '（未定）'),
            d.note ? row('备注', d.note) : null)))
      )
    }


    /* 把一组节点缩放到"一屏"里要用的视角。

       为什么抽成纯函数：这是「适应」按钮的全部算法，但它以前从没被测过 ——
       所以两个 bug 藏了很久（按钮把 React 事件当节点数组传进来 / 用窗口尺寸
       而不是画布容器尺寸算）。纯函数才能直接喂矩形断言。

       box: {width, height} —— **画布容器**的尺寸，不是 window。
       返回 {x, y, z}，就是 setView 要的那个形状。 */
    function computeFit(list, hidden, box) {
      const vis = (list || []).filter((n) => !(hidden || []).includes(n.stage))
      if (!vis.length) return { x: 60, y: 90, z: 1 }

      const x0 = Math.min(...vis.map((n) => n.x))
      const y0 = Math.min(...vis.map((n) => n.y))
      const x1 = Math.max(...vis.map((n) => n.x + n.w))
      const y1 = Math.max(...vis.map((n) => n.y + n.h))

      const W = Math.max(120, Number((box && box.width) || 0) || 800)
      const H = Math.max(120, Number((box && box.height) || 0) || 600)
      // 留白按容器大小成比例：小面板里别都是边距，大窗口里别贴着边
      const PADX = Math.max(16, Math.min(60, W * 0.06))
      const PADT = Math.max(16, Math.min(40, H * 0.05))
      const PADB = Math.max(44, Math.min(140, H * 0.18))
      const availW = Math.max(80, W - PADX * 2)
      const availH = Math.max(80, H - PADT - PADB)

      const raw = Math.min(availW / (x1 - x0 || 1), availH / (y1 - y0 || 1))
      // 下限 20%（再小就点不准），上限 100%；取 1/20 的台阶让比例好读
      const z = Math.max(0.2, Math.min(1, Math.floor(raw * 20) / 20))

      const vx = W / 2 - ((x0 + x1) / 2) * z
      const contentH = (y1 - y0) * z
      // 放得下就居中；放不下从顶部开始（居中的话第一行会被切掉）
      const vy = contentH <= availH
        ? PADT + availH / 2 - ((y0 + y1) / 2) * z
        : PADT - y0 * z + 6
      return { x: vx, y: vy, z }
    }

    /* ══ 分组容器的归属判定 ══

       判据用**几何**（节点中心是否落在分组矩形里），不往每个节点上写 groupId。
       为什么：
         · 直觉对 —— 把图拖进框里它就属于这组，拖出去就不属于，不用再做"加入/移出"；
         · 不动旧数据 —— 老项目一行都不用改；
         · 不会失配 —— 写 groupId 的话，删分组、撤销、粘贴都可能留下指向空气的引用。

       代价：两张分组框叠在一起时，同一张图会同时算在两组里。
       这不是错误 —— 拖动其中一组时它跟着走，符合"看得见就在这组里"的直觉。 */
    function boxHolds(box, n) {
      if (!box || !n) return false
      const cx = n.x + (n.w || 0) / 2
      const cy = n.y + (n.h || 0) / 2
      return cx >= box.x && cx <= box.x + (box.w || 0)
        && cy >= box.y && cy <= box.y + (box.h || 0)
    }

    /* 一个分组里装着哪些节点。分组不套分组（嵌套先不做）。 */
    function nodesInGroup(group, nodes) {
      if (!group) return []
      return (nodes || []).filter((n) => n && n.id !== group.id
        && (n.type || 'asset') !== 'group'
        && boxHolds(group, n))
    }

    /* 一组节点的包围盒（给 Ctrl+G 打组用）。返回 {x, y, w, h}，已含留白。

       留白不对称是刻意的：分组标题画在框**外**的上方（top:-19px），
       所以顶上多留，否则标题会压到最上面那张图。其余三边小一点，
       够看出边界就行 —— 留太多分组会显得空。 */
    function unionBox(nodes, pad) {
      const list = nodes || []
      if (!list.length) return null
      const p = pad || {}
      const side = p.side === undefined ? 28 : p.side
      const top = p.top === undefined ? 44 : p.top
      const bottom = p.bottom === undefined ? 28 : p.bottom
      const x0 = Math.min(...list.map((n) => n.x)) - side
      const y0 = Math.min(...list.map((n) => n.y)) - top
      const x1 = Math.max(...list.map((n) => n.x + (n.w || 0))) + side
      const y1 = Math.max(...list.map((n) => n.y + (n.h || 0))) + bottom
      return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
    }

