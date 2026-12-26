/* 80 · 素材库：跨项目看所有素材、改判定、删除。 */
    /* ---------------- 素材库 ----------------

       素材是**独立于项目**的东西：一份图 + 同名档案件，可以在多个项目里被引用。
       （`assetId` 是全局的，项目只存引用 —— 见 GLOSSARY「素材」。）

       所以它是和「项目」「设置」并列的一个面，不是画布的子页面：
       在这里整理、改判、删，画布那边只是引用它。

       两条边界：
         1. 案例图（thumb/*）只读 —— 那是别人的产出，没有档案件。
         2. 删一张还被画布用着的素材会被**拒绝**，并列出哪些画布在用。
            静默删掉会让那些节点变成空图，而用户以为自己只清空了素材库。 */
    function AssetLibrary(props) {
      ensureCss()
      const rpc = props.rpc
      const pid = props.pid || ''      // 有打开的项目时，才能「加入画布」

      const [data, setData] = useState(null)
      const [thumbs, setThumbs] = useState({})
      const [q, setQ] = useState('')
      const [cat, setCat] = useState('')
      const [state, setState] = useState('')
      const [sel, setSel] = useState('')
      const [err, setErr] = useState('')
      const [note, setNote] = useState('')     // 成功提示（绿色），几秒后自己消失
      const [busy, setBusy] = useState('')
      const [qDebounced, setQDebounced] = useState('')
      /* 改名 / 改分类 / 删除：不用 window.prompt()/confirm() —— DSH 桌面壳里
         prompt 不可用（点了没反应）。对话框是插件自己的弹层。 */
      const [ask, setAsk] = useState(null)         // null | { asset, kind, title, label, initial, okText }
      const [delAsk, setDelAsk] = useState(null)   // null | { asset, busy, error }

      // 搜索防抖：每敲一个字都往返一次太浪费
      useEffect(() => {
        const t = setTimeout(() => setQDebounced(q), 260)
        return () => clearTimeout(t)
      }, [q])

      const load = useCallback(async () => {
        setErr('')
        try {
          const d = await call(rpc, 'assets', {
            limit: 400, query: qDebounced, category: cat, state,
          })
          if (!d?.ok) throw new Error(d?.error || '读不到素材')
          setData(d)
        } catch (e) {
          setErr(String(e?.message || e))
          setData({ assets: [], categories: [], states: [], kinds: [] })
        }
      }, [rpc, qDebounced, cat, state])

      useEffect(() => { load() }, [load])

      /* 缩略图一次批量拿（pid 留空 = 全部素材）。
         逐张 image 会变成几百次往返，每张都是原图 —— 素材库只是看小图。 */
      useEffect(() => {
        if (!data || !rpc) return
        let alive = true
        ;(async () => {
          try {
            const d = await call(rpc, 'imageBatch', { pid: '', limit: 400 })
            if (!alive || !d?.ok) return
            const add = {}
            for (const [path, b64] of Object.entries(d.images || {})) {
              add[path] = 'data:image/jpeg;base64,' + b64
            }
            if (alive) setThumbs((cur) => ({ ...cur, ...add }))
          } catch { /* 拉不到就留空灰块 */ }
        })()
        return () => { alive = false }
      }, [data && (data.assets || []).length, rpc])

      const patch = async (a, body, label) => {
        setBusy(a.id)
        setErr('')
        try {
          const r = await call(rpc, 'assetUpdate', { assetId: a.id, patch: body })
          if (!r?.ok) throw new Error(r?.error || '改不了')
          await load()
        } catch (e) { setErr(`${label}失败：${String(e?.message || e)}`) }
        finally { setBusy('') }
      }

      const rename = (a) => {
        setAsk({
          asset: a, kind: 'name', title: '改名字', label: '新名字',
          initial: a.name || '', okText: '保存',
        })
      }

      const recategorize = (a) => {
        setAsk({
          asset: a, kind: 'category', title: '改分类',
          label: '分类（例如：角色单体 / 参考图 / 环境）',
          initial: a.category || '', okText: '保存',
        })
      }

      const submitAsk = (raw) => {
        const k = ask
        if (!k) return
        const v = String(raw ?? '').trim()
        const a = k.asset
        setAsk(null)
        if (k.kind === 'name') patch(a, { name: v || a.name }, '改名')
        else patch(a, { category: v || '未分类' }, '改分类')
      }

      const addToCanvas = async (a) => {
        if (!pid) { setErr('先回项目里打开一张画布，才能把素材放进去'); return }
        setBusy(a.id)
        setErr('')
        try {
          const r = await call(rpc, 'projectAddNode', { pid, asset_id: a.id, stage: 'draft' })
          if (!r?.ok) throw new Error(r?.error || '放不进去')
          setNote('已加入当前画布')
        } catch (e) { setErr('加入画布失败：' + String(e?.message || e)) }
        finally { setBusy('') }
      }

      const remove = (a) => {
        setErr('')
        setDelAsk({ asset: a, busy: false, error: '' })
      }

      const confirmRemove = async () => {
        const d0 = delAsk
        if (!d0) return
        const a = d0.asset
        setDelAsk((k) => (k ? { ...k, busy: true, error: '' } : k))
        setBusy(a.id)
        setErr('')
        try {
          const r = await call(rpc, 'assetDelete', { assetId: a.id })
          if (!r?.ok) {
            const used = (r?.usedBy || []).map((u) => u.project || u.pid).join('、')
            throw new Error((r?.error || '删不掉') + (used ? `（${used}）` : ''))
          }
          setDelAsk(null)
          if (sel === a.id) setSel('')
          await load()
        } catch (e) {
          setDelAsk((k) => (k ? { ...k, busy: false, error: String(e?.message || e) } : k))
        }
        finally { setBusy('') }
      }

      const assets = (data && data.assets) || []
      const cats = (data && data.categories) || []
      const states = (data && data.states) || []
      const cur = assets.find((a) => a.id === sel) || null

      const chip = (label, on, onClick, color) => h('button', {
        key: 'chip:' + label,
        type: 'button',
        onClick,
        style: {
          font: 'inherit', fontSize: 10.5, cursor: 'pointer', padding: '3px 8px',
          borderRadius: 20, whiteSpace: 'nowrap',
          border: '1px solid ' + (on ? 'rgba(77,159,255,.55)' : T.line),
          background: on ? 'rgba(77,159,255,.18)' : 'transparent',
          color: on ? '#9ccbff' : (color || T.fg2),
        },
      }, label)

      return h(Boundary, null,
        h('div', { className: 'yh-wrap', ref: props.rootRef },
          // 顶栏
          h('div', {
            style: {
              display: 'flex', alignItems: 'center', gap: 8, padding: '9px 11px',
              borderBottom: '1px solid ' + T.line, flex: '0 0 auto',
            },
          },
            h(Btn, { kind: 'ghost', size: 'sm', onClick: props.onBack }, '‹ 项目'),
            h('span', { style: { fontSize: 12, fontWeight: 600, color: T.fg } }, '素材库'),
            h(Tag, { tone: 'plain' }, data ? `${assets.length} 张` : '读取中'),
            h('span', { style: { flex: 1 } }),
            h(Btn, {
              kind: 'ghost', size: 'sm', title: '重新读取素材',
              onClick: () => load(),
            }, '↻')),

          h('div', { style: { padding: '9px 11px 0', flex: '0 0 auto' } },
            h('input', {
              value: q,
              placeholder: '搜名字 / 分类 / 提示词…',
              onMouseDown: (e) => e.stopPropagation(),
              onChange: (e) => setQ(e.target.value),
              style: {
                width: '100%', boxSizing: 'border-box', font: 'inherit', fontSize: 11.5,
                padding: '5px 9px', borderRadius: T.r2,
                border: '1px solid ' + T.line, background: 'rgba(255,255,255,.04)',
                color: T.fg, outline: 'none',
              },
            }),
            h('div', {
              style: { display: 'flex', gap: 5, flexWrap: 'wrap', marginTop: 7 },
            },
              chip('全部', !cat && !state, () => { setCat(''); setState('') }),
              states.map((s) => chip(s, state === s, () => setState(state === s ? '' : s))),
              cats.slice(0, 12).map((c) =>
                chip(c, cat === c, () => setCat(cat === c ? '' : c), T.fg3)))),

          err ? h('div', {
            style: {
              margin: '9px 11px 0', padding: '8px 11px', borderRadius: T.r2,
              fontSize: 11.5, lineHeight: 1.7, wordBreak: 'break-word',
              background: 'rgba(242,84,91,.1)',
              border: '1px solid rgba(242,84,91,.32)', color: '#ff9ca1',
            },
          }, err) : null,

          note ? h('div', {
            style: {
              margin: '9px 11px 0', padding: '7px 11px', borderRadius: T.r2,
              fontSize: 11.5, background: 'rgba(61,220,151,.1)',
              border: '1px solid rgba(61,220,151,.32)', color: '#7be0b0',
            },
          }, note) : null,

          // 网格
          h('div', { style: { flex: 1, overflow: 'auto', padding: 11 } },
            data === null
              ? h('div', { style: { padding: 30, textAlign: 'center', fontSize: 12, color: T.fg3 } }, '读取中…')
              : assets.length === 0
                ? h(Empty, {
                    title: '没有匹配的素材',
                    hint: q || cat || state
                      ? '换个筛选条件，或者清空搜索'
                      : '画布上生成 / 导入的图都会进这里',
                  })
                : h('div', {
                    style: {
                      display: 'grid', gap: 8,
                      gridTemplateColumns: 'repeat(auto-fill, minmax(112px, 1fr))',
                    },
                  }, assets.map((a) => {
                    const on = a.id === sel
                    const src = thumbs[a.file]
                    return h('div', {
                      key: a.id,
                      title: (a.name || a.id) + '\n' + [a.category, a.state]
                        .filter(Boolean).join(' · '),
                      onClick: () => setSel(on ? '' : a.id),
                      style: {
                        cursor: 'pointer', borderRadius: T.r2, overflow: 'hidden',
                        border: '1px solid ' + (on ? '#4d9fff' : T.line),
                        background: on ? 'rgba(77,159,255,.1)' : T.card,
                      },
                    },
                      h('div', {
                        style: {
                          height: 88, display: 'flex', alignItems: 'center',
                          justifyContent: 'center', overflow: 'hidden',
                          background: 'rgba(0,0,0,.2)',
                        },
                      },
                        src
                          ? h('img', {
                              src, alt: '',
                              style: { maxWidth: '100%', maxHeight: '100%', display: 'block' },
                            })
                          : h('span', { style: { fontSize: 10, color: T.fg3 } }, '…')),
                      h('div', {
                        style: {
                          padding: '4px 6px 5px', fontSize: 10.5, color: T.fg2,
                          whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                        },
                      }, esc(a.name || a.id.split('/').pop())),
                      h('div', {
                        style: {
                          display: 'flex', alignItems: 'center', gap: 4,
                          padding: '0 6px 5px', fontSize: 9.5, color: T.fg3,
                        },
                      },
                        a.state ? h('span', {
                          style: {
                            padding: '0 4px', borderRadius: 6,
                            background: a.state === '采用' ? 'rgba(61,220,151,.18)'
                              : a.state === '弃用' ? 'rgba(242,84,91,.16)'
                                : 'rgba(255,255,255,.07)',
                            color: a.state === '采用' ? '#7be0b0'
                              : a.state === '弃用' ? '#ff9ca1' : T.fg3,
                          },
                        }, a.state) : null,
                        a.editable ? null : h('span', { title: '案例图，只读' }, '只读')))
                  }))),

          // 选中后出现的操作条
          cur ? h('div', {
            style: {
              flex: '0 0 auto', borderTop: '1px solid ' + T.line,
              padding: '8px 11px', display: 'flex', flexWrap: 'wrap', gap: 6,
              alignItems: 'center', background: 'rgba(255,255,255,.02)',
            },
          },
            h('span', {
              style: {
                fontSize: 11, color: T.fg, maxWidth: '100%', overflow: 'hidden',
                textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              },
            }, esc(cur.name || cur.id)),
            h('span', { style: { flex: 1 } }),
            pid ? h(Btn, {
              kind: 'primary', size: 'sm', disabled: busy === cur.id,
              title: '放进当前打开的画布（不复制文件，只是多一份引用）',
              onClick: () => addToCanvas(cur),
            }, '加入画布') : h('span', {
              style: { fontSize: 10.5, color: T.fg3 },
            }, '打开一个项目后可加入画布'),
            cur.editable ? h(Btn, {
              kind: 'ghost', size: 'sm', title: '改名字',
              onClick: () => rename(cur),
            }, '改名') : null,
            cur.editable ? h(Btn, {
              kind: 'ghost', size: 'sm', title: '改分类',
              onClick: () => recategorize(cur),
            }, '分类') : null,
            cur.editable ? states.map((s) => h(Btn, {
              key: 'st:' + s,
              kind: cur.state === s ? 'primary' : 'ghost',
              size: 'sm',
              title: '把判定改成「' + s + '」',
              onClick: () => patch(cur, { state: s }, '改判定'),
            }, s)) : null,
            cur.editable ? h(Btn, {
              kind: 'danger', size: 'sm', title: '删掉图和档案件（不能撤销）',
              onClick: () => remove(cur),
            }, '删除') : null) : null
        ),
        ask ? h(AskDialog, {
          title: ask.title,
          label: ask.label,
          initial: ask.initial,
          okText: ask.okText,
          onOk: submitAsk,
          onCancel: () => setAsk(null),
        }) : null,
        delAsk ? h(ConfirmDialog, {
          title: '删掉素材？',
          message: `删掉素材「${delAsk.asset.name || delAsk.asset.id}」？\n图和它的档案件都会删，不能撤销。`,
          okText: '删除',
          danger: true,
          busy: delAsk.busy,
          error: delAsk.error,
          onOk: confirmRemove,
          onCancel: () => { if (!delAsk.busy) setDelAsk(null) },
        }) : null)
    }
