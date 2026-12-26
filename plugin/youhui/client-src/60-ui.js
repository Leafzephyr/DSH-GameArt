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

    /* ══ 输入 / 确认对话框 ══

       为什么不用 window.prompt() / window.confirm()：
       DSH 的桌面壳里 prompt 不可用（点了「新建项目」什么都不发生 —— 实测）。
       对话框做成插件自己的弹层，跟模型选择器同一套路：关键布局内联 + portal 到 body。 */
    function dlgBtn(primary, danger, disabled) {
      const bg = primary ? (danger ? 'rgba(242,84,91,.9)' : 'rgba(77,159,255,.9)') : 'transparent'
      const fg = primary ? '#fff' : '#8b9199'
      const bd = primary ? bg : 'rgba(255,255,255,.14)'
      return {
        font: 'inherit', fontSize: 11, padding: '3px 12px', borderRadius: 6,
        cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.6 : 1,
        background: bg, color: fg, border: '1px solid ' + bd,
      }
    }

    function DialogShell(props) {
      const node = h('div', {
        className: 'yh-dlg',
        style: {
          position: 'fixed', inset: 0, zIndex: 80, background: 'rgba(0,0,0,.72)',
          display: 'grid', placeItems: 'center', padding: 20, boxSizing: 'border-box',
        },
        onClick: (e) => {
          if (e.target === e.currentTarget && props.onBackdrop) props.onBackdrop()
        },
      },
        h('div', {
          style: {
            width: 'min(420px,94vw)', maxHeight: '86vh', display: 'flex',
            flexDirection: 'column', background: '#14161a',
            border: '1px solid rgba(255,255,255,.12)', borderRadius: 12,
            overflow: 'hidden', boxShadow: '0 20px 60px rgba(0,0,0,.7)',
          },
        },
          h('div', {
            style: {
              padding: '11px 13px', borderBottom: '1px solid rgba(255,255,255,.08)',
              flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: 8,
            },
          }, h('b', { style: { fontSize: 13, color: '#e8e9ec' } }, props.title)),
          h('div', {
            style: { padding: '12px 13px', overflow: 'auto', minHeight: 0, flex: 1 },
          }, props.children),
          h('div', {
            style: {
              display: 'flex', alignItems: 'center', gap: 8, padding: '10px 13px',
              borderTop: '1px solid rgba(255,255,255,.08)', flex: '0 0 auto',
            },
          }, props.footer)))
      return (createPortal && typeof document !== 'undefined' && document.body)
        ? createPortal(node, document.body)
        : node
    }

    /* 文本输入：新建项目 / 改名 / 改分类 */
    function AskDialog(props) {
      const [val, setVal] = useState(
        props.initial === undefined || props.initial === null ? '' : String(props.initial))
      const busy = !!props.busy
      const cancel = () => { if (!busy && props.onCancel) props.onCancel() }
      const submit = () => { if (!busy && props.onOk) props.onOk(val) }
      return h(DialogShell, {
        title: props.title, onBackdrop: cancel,
        footer: [
          h('span', { key: 'hint', style: { flex: 1, fontSize: 10, color: '#5c626b' } },
            props.hint || ''),
          h('button', {
            key: 'cancel', type: 'button', disabled: busy, onClick: cancel,
            style: dlgBtn(false, false, busy),
          }, props.cancelText || '取消'),
          h('button', {
            key: 'ok', type: 'button', disabled: busy, onClick: submit,
            style: dlgBtn(true, false, busy),
          }, busy ? (props.busyText || '处理中…') : (props.okText || '确定')),
        ],
      },
        props.label ? h('div', {
          style: { fontSize: 11, color: '#cfd4da', marginBottom: 5, lineHeight: 1.7 },
        }, props.label) : null,
        h('input', {
          autoFocus: true, value: val, placeholder: props.placeholder || '',
          onChange: (e) => setVal(e.target.value),
          onKeyDown: (e) => {
            if (e.key === 'Enter') { if (e.preventDefault) e.preventDefault(); submit() }
            else if (e.key === 'Escape') cancel()
          },
          style: {
            width: '100%', boxSizing: 'border-box', font: 'inherit', fontSize: 11.5,
            padding: '6px 9px', borderRadius: 7,
            border: '1px solid rgba(255,255,255,.14)',
            background: 'rgba(0,0,0,.32)', color: '#e8e9ec', outline: 'none',
          },
        }),
        props.error ? h('div', {
          style: {
            marginTop: 8, padding: '6px 9px', borderRadius: 7, fontSize: 11,
            color: '#ff9ca1', background: 'rgba(242,84,91,.08)',
            border: '1px solid rgba(242,84,91,.3)', lineHeight: 1.8, wordBreak: 'break-word',
          },
        }, props.error) : null)
    }

    /* 确认：删项目 / 删素材 / 清 key */
    function ConfirmDialog(props) {
      const busy = !!props.busy
      const cancel = () => { if (!busy && props.onCancel) props.onCancel() }
      return h(DialogShell, {
        title: props.title, onBackdrop: cancel,
        footer: [
          h('span', { key: 'hint', style: { flex: 1, fontSize: 10, color: '#5c626b' } },
            props.hint || ''),
          h('button', {
            key: 'cancel', type: 'button', disabled: busy, onClick: cancel,
            style: dlgBtn(false, false, busy),
          }, props.cancelText || '取消'),
          h('button', {
            key: 'ok', type: 'button', disabled: busy,
            onClick: () => { if (!busy && props.onOk) props.onOk() },
            style: dlgBtn(true, !!props.danger, busy),
          }, busy ? (props.busyText || '处理中…') : (props.okText || '确定')),
        ],
      },
        h('div', {
          style: {
            fontSize: 11.5, color: '#cfd4da', lineHeight: 1.9,
            whiteSpace: 'pre-wrap', wordBreak: 'break-word',
          },
        }, props.message),
        props.error ? h('div', {
          style: {
            marginTop: 8, padding: '6px 9px', borderRadius: 7, fontSize: 11,
            color: '#ff9ca1', background: 'rgba(242,84,91,.08)',
            border: '1px solid rgba(242,84,91,.3)', lineHeight: 1.8, wordBreak: 'break-word',
          },
        }, props.error) : null)
    }
