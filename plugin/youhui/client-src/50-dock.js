/* 50 · 常驻入口按钮 + 错误边界。 */
    /* ---------- 常驻入口按钮（输入框旁） ---------- */
    // 右侧栏标签页被关掉后，用户就找不回来了。这个按钮永远在，点一下开/关：
    // 已显示着游绘时点它 = 收起右边栏；没显示时点它 = 打开并切到游绘。
    function DockButton(props) {
      ensureCss()
      const [hover, setHover] = useState(false)
      return h('button', {
        type: 'button',
        title: '打开 / 关闭游绘：画布 / 风格码',
        onClick: () => props.onOpen(),
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        style: {
          font: 'inherit',
          fontSize: 12,
          fontWeight: 500,
          cursor: 'pointer',
          padding: '5px 12px',
          borderRadius: 9,
          border: '1px solid ' + (hover ? '#6fb0ff' : 'rgba(109,176,255,.45)'),
          background: hover ? 'rgba(77,159,255,.28)' : 'rgba(77,159,255,.14)',
          color: hover ? '#cfe4ff' : '#9cc8ff',
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          lineHeight: 1.4,
          transition: 'background .12s, border-color .12s, color .12s',
          whiteSpace: 'nowrap',
        },
      }, h('span', { style: { fontSize: 13 } }, '🎨'), '游绘')
    }

    /* ---------- 错误边界 ----------
       教训：Canvas 引用了一个作用域外变量，React 抛错，整个面板变空白，
       用户只看到"没有显示任何东西"。有边界至少能看见错误。 */
    class Boundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { err: null }
      }
      static getDerivedStateFromError(err) {
        return { err: err }
      }
      componentDidCatch(err) {
        try { console.error('[游绘]', err) } catch {}
      }
      render() {
        if (this.state.err) {
          return h('div', {
            style: {
              padding: '14px 16px', margin: 8, borderRadius: 8, fontSize: 11.5,
              lineHeight: 1.7, wordBreak: 'break-word',
              background: 'rgba(242,84,91,.1)',
              border: '1px solid rgba(242,84,91,.32)',
              color: '#ff9ca1', fontFamily: 'ui-monospace,monospace',
            },
          },
            h('div', { style: { fontWeight: 600, marginBottom: 6, fontFamily: 'inherit' } },
              '游绘渲染出错'),
            h('div', null, String(this.state.err && this.state.err.message || this.state.err)),
            h('div', { style: { marginTop: 10, display: 'flex', gap: 8, alignItems: 'center' } },
              h('button', {
                type: 'button',
                onClick: () => { try { globalThis.location.reload() } catch {} },
                style: {
                  font: 'inherit', fontFamily: 'inherit', fontSize: 11.5, cursor: 'pointer',
                  padding: '4px 11px', borderRadius: 7,
                  border: '1px solid rgba(242,84,91,.45)',
                  background: 'rgba(242,84,91,.16)', color: '#ffb3b7',
                },
              }, '重新加载页面'),
              h('span', { style: { opacity: .7, fontFamily: 'inherit' } },
                '或者按 Ctrl+R')))
        }
        return this.props.children
      }
    }
