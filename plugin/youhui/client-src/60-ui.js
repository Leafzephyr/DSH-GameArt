/* 60 · 共享 UI 件与主题变量（T / Btn / Tag / Sect / Empty）。 */
    /* ══════════════════════════════════════════════════════════
       工作室 —— 首页（项目）/ 画布 / 设置
       ══════════════════════════════════════════════════════════
       为什么全用内联 style 而不用 class：
       DSH 里多个插件用 `容器 button{...}` 这种高特异性选择器做按钮重置，
       写在 document.head 里的 `.my-btn{...}`（特异性 0,1,0）会被压掉，
       结果按钮显示成浏览器默认样子。内联 style 优先级最高，绕开这个坑。
       hover 用 onMouseEnter/Leave + state 实现。
    */

    /* 设计 token —— 改这里就能整体换风格 */
    const T = {
      fg: 'var(--dsw-alias-label-primary,#e8e9ec)',
      fg2: 'var(--dsw-alias-label-secondary,#8b8f96)',
      fg3: 'var(--dsw-alias-label-tertiary,#6b727b)',
      line: 'rgba(255,255,255,.09)',
      line2: 'rgba(255,255,255,.14)',
      card: 'rgba(255,255,255,.028)',
      cardHover: 'rgba(255,255,255,.055)',
      accent: '#4d9fff',
      accentSoft: 'rgba(77,159,255,.14)',
      accentBg: 'rgba(77,159,255,.5)',
      danger: '#f2545b',
      ok: '#3ddc97',
      warn: '#f5a524',
      r: 10,
      r2: 7,
    }

    /* 按钮：三种形态 */
    function Btn(props) {
      const [hover, setHover] = useState(false)
      const kind = props.kind || 'ghost'
      const size = props.size || 'md'
      const base = {
        font: 'inherit',
        fontSize: size === 'sm' ? 11 : 12,
        lineHeight: 1.5,
        cursor: props.disabled ? 'default' : 'pointer',
        borderRadius: T.r2,
        padding: size === 'sm' ? '3px 9px' : '5px 13px',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 5,
        whiteSpace: 'nowrap',
        opacity: props.disabled ? 0.45 : 1,
        transition: 'background .12s, border-color .12s, color .12s',
        flex: props.grow ? '1' : undefined,
        width: props.block ? '100%' : undefined,
      }
      const skin =
        kind === 'primary'
          ? {
              border: '1px solid ' + (hover && !props.disabled ? '#6fb0ff' : T.accent),
              background: hover && !props.disabled ? '#5aa8ff' : T.accent,
              color: '#fff',
              fontWeight: 500,
            }
          : kind === 'danger'
            ? {
                border: '1px solid ' + (hover ? 'rgba(242,84,91,.55)' : 'rgba(242,84,91,.32)'),
                background: hover ? 'rgba(242,84,91,.22)' : 'rgba(242,84,91,.1)',
                color: '#ff9ca1',
              }
            : kind === 'dashed'
              ? {
                  border: '1px dashed ' + (hover && !props.disabled ? '#6fb0ff' : 'rgba(109,176,255,.45)'),
                  background: hover && !props.disabled ? 'rgba(77,159,255,.18)' : 'rgba(77,159,255,.07)',
                  color: '#9cc8ff',
                }
              : {
                  border: '1px solid ' + (hover ? T.line2 : T.line),
                  background: hover ? T.cardHover : 'transparent',
                  color: hover ? T.fg : T.fg2,
                }
      return h('button', {
        type: 'button',
        title: props.title,
        disabled: props.disabled,
        onClick: props.disabled ? undefined : props.onClick,
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        style: { ...base, ...skin, ...(props.style || {}) },
      }, props.children)
    }

    /* 小标签 */
    function Tag({ children, tone, style }) {
      const tones = {
        accent: { bg: 'rgba(77,159,255,.16)', fg: '#9cc8ff' },
        ok: { bg: 'rgba(61,220,151,.14)', fg: '#6fe3b8' },
        warn: { bg: 'rgba(245,165,36,.15)', fg: '#f5c66a' },
        danger: { bg: 'rgba(242,84,91,.15)', fg: '#ff9ca1' },
        plain: { bg: 'rgba(255,255,255,.07)', fg: T.fg2 },
      }
      const t = tones[tone] || tones.plain
      return h('span', {
        style: {
          fontSize: 10, lineHeight: 1.6, padding: '1px 7px', borderRadius: 9,
          background: t.bg, color: t.fg, whiteSpace: 'nowrap', flex: '0 0 auto',
          ...(style || {}),
        },
      }, children)
    }

    /* 章节标题 */
    function Sect({ children, right }) {
      return h('div', {
        style: {
          display: 'flex', alignItems: 'center', gap: 8,
          margin: '16px 2px 8px', fontSize: 10.5, letterSpacing: '.06em',
          color: T.fg3, textTransform: 'uppercase',
        },
      }, h('span', null, children), h('span', { style: { flex: 1 } }), right || null)
    }

    /* 空状态 */
    function Empty({ title, hint, action }) {
      return h('div', {
        style: {
          padding: '34px 18px', textAlign: 'center', borderRadius: T.r,
          border: '1px dashed ' + T.line1_(), color: T.fg3,
        },
      },
        h('div', { style: { fontSize: 12.5, marginBottom: 5, color: T.fg2 } }, title),
        hint ? h('div', { style: { fontSize: 11, lineHeight: 1.8 } }, hint) : null,
        action ? h('div', { style: { marginTop: 12 } }, action) : null)
    }
    T.line1_ = () => T.line
