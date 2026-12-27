/* 70 · 首页：项目列表。 */
    /* ---------------- 工作室 ---------------- */
    function Studio(props) {
      ensureCss()
      const rpc = props.rpc
      const Canvas = props.Canvas
      try { if (props.sessionId) CURRENT_SESSION_ID = String(props.sessionId) } catch { /* 忽略 */ }

      const [view, setView] = useState('home')     // home | canvas | settings
      const [pid, setPid] = useState('')
      const [projects, setProjects] = useState(null)
      const [err, setErr] = useState('')
      const [busy, setBusy] = useState(false)
      const [reloadKey, setReloadKey] = useState(0)
      /* 新建项目 / 删除项目的确认框：不用 window.prompt() —— DSH 桌面壳里没有
         prompt，点了「新建项目」什么都不发生（实测 bug）。对话框是插件自己的弹层。 */
      const [askNew, setAskNew] = useState(null)   // null | { name, busy, error }
      const [askDel, setAskDel] = useState(null)   // null | { project, busy, error }

      const rootRef = useRef(null)
      const [inertBlocked, setInertBlocked] = useState(false)
      useEffect(() => {
        const el = rootRef.current
        if (!el || typeof el.closest !== 'function') return
        const check = () => setInertBlocked(!!el.closest('[inert]'))
        check()
        const t = setTimeout(check, 600)
        return () => clearTimeout(t)
      }, [])

      const loadProjects = useCallback(async () => {
        setErr('')
        try {
          const d = await call(rpc, 'projects', {})
          if (!d?.ok) throw new Error(d?.error || '读不到项目')
          setProjects(d.projects || [])
        } catch (e) {
          setErr(String(e?.message || e))
          setProjects([])
        }
      }, [rpc])

      useEffect(() => { loadProjects() }, [loadProjects])

      /* 记录"当前打开的项目"，供右键菜单「发送到游绘画布」使用。
         为什么只同步一个变量：右键菜单在 apply 层注册，
         拿不到 Studio 内部 state，用这个变量做桥。 */
      useEffect(() => { CURRENT_PID = pid }, [pid])

      /* 封面：必须走 RPC 读字节。
         相对路径在 DSH 页面里会解析到 DSH 自己的静态根，取不到项目里的图（404）。 */
      const [covers, setCovers] = useState({})
      useEffect(() => {
        if (!projects || !projects.length || !rpc) return
        let alive = true
        ;(async () => {
          const next = { ...covers }
          for (const p of projects) {
            for (const f of (p.covers || []).slice(0, 4)) {
              if (next[f]) continue
              try {
                const v = await call(rpc, 'image', { path: f })
                if (!alive) return
                if (v?.dataBase64) {
                  next[f] = `data:${v.mediaType || 'image/png'};base64,${v.dataBase64}`
                }
              } catch { /* 单张失败跳过 */ }
            }
          }
          if (alive) setCovers(next)
        })()
        return () => { alive = false }
      }, [projects])

      const newProject = () => {
        if (busy) return
        setErr('')
        setAskNew({ name: '新项目', busy: false, error: '' })
      }

      const createProject = async (rawName) => {
        const name = String(rawName || '').trim()
        if (!name) {
          setAskNew((k) => (k ? { ...k, error: '给项目起个名字' } : k))
          return
        }
        setAskNew((k) => (k ? { ...k, busy: true, error: '' } : k))
        setBusy(true)
        setErr('')
        try {
          const d = await call(rpc, 'projectNew', { name })
          if (!d?.ok) throw new Error(d?.error || '建不了')
          await loadProjects()
          setAskNew(null)
          setPid(d.project.id)
          setView('canvas')
        } catch (e) {
          setAskNew((k) => (k ? { ...k, busy: false, error: String(e?.message || e) } : k))
        }
        finally { setBusy(false) }
      }

      const delProject = (p) => {
        setErr('')
        setAskDel({ project: p, busy: false, error: '' })
      }

      const confirmDelProject = async () => {
        const d0 = askDel
        if (!d0) return
        const p = d0.project
        setAskDel((k) => (k ? { ...k, busy: true, error: '' } : k))
        try {
          await call(rpc, 'projectDelete', { pid: p.id })
          setAskDel(null)
          await loadProjects()
        } catch (e) {
          setAskDel((k) => (k ? { ...k, busy: false, error: String(e?.message || e) } : k))
        }
      }

      /* ---------- 画布 ---------- */
      if (view === 'canvas' && pid) {
        const cur = (projects || []).find((p) => p.id === pid)
        return h(Boundary, null,
          h('div', { className: 'yh-wrap', ref: rootRef },
            h('div', {
              style: {
                display: 'flex', alignItems: 'center', gap: 8, padding: '9px 11px',
                borderBottom: '1px solid ' + T.line, flex: '0 0 auto',
              },
            },
              h(Btn, { kind: 'ghost', size: 'sm', onClick: () => { setView('home'); loadProjects() } },
                '‹ 项目'),
              h('span', {
                style: { fontSize: 12, fontWeight: 600, color: T.fg,
                         whiteSpace: 'nowrap', overflow: 'hidden',
                         textOverflow: 'ellipsis', minWidth: 0 },
              }, esc(cur ? cur.name : '画布')),
              h('span', { style: { flex: 1 } }),
              h(Btn, {
                kind: 'ghost', size: 'sm', title: '素材库：所有素材，跨项目复用',
                onClick: () => setView('assets'),
              }, '▦'),
              h(Btn, {
                kind: 'ghost', size: 'sm', title: '重新读取这个项目',
                onClick: () => setReloadKey((k) => k + 1),
              }, '↻')),
            h('div', { className: 'yh-body nopad' },
              h(Canvas, {
                mode: 'panel', rpc, pid, reloadKey,
                onFullscreen: () => props.onOpenCanvas && props.onOpenCanvas(pid),
              }))))
      }

      /* ---------- 素材库 ---------- */
      if (view === 'assets') {
        return h(Boundary, null, h(AssetLibrary, {
          rpc, rootRef,
          pid,                                   // 有打开的项目才能「加入画布」
          onBack: () => { setView(pid ? 'canvas' : 'home'); loadProjects() },
        }))
      }

      /* ---------- 回收站 ---------- */
      if (view === 'trash') {
        return h(Boundary, null, h(TrashView, {
          rpc, rootRef,
          onBack: () => { setView('home'); loadProjects() },
          onRestored: () => loadProjects(),
        }))
      }

      /* ---------- 设置 ---------- */
      if (view === 'settings') {
        return h(Boundary, null,
          h(SettingsView, {
            rpc, rootRef, pickDir: props.pickDir,
            onBack: () => { setView('home'); loadProjects() },
          }))
      }

      /* ---------- 首页 ---------- */
      return h(Boundary, null,
        h('div', { className: 'yh-wrap', ref: rootRef },
          // 顶栏
          h('div', {
            style: {
              display: 'flex', alignItems: 'center', gap: 8, padding: '10px 11px 9px',
              borderBottom: '1px solid ' + T.line, flex: '0 0 auto',
            },
          },
            h('span', { style: { fontSize: 13, fontWeight: 600, color: T.fg } }, '工作室'),
            h(Tag, { tone: 'plain' },
              projects ? `${projects.length} 个项目` : '读取中'),
            h('span', { style: { flex: 1 } }),
            h(Btn, {
              kind: 'ghost', size: 'sm', title: '删掉的项目可以在这里找回',
              onClick: () => setView('trash'),
            }, '🗑'),
            h(Btn, {
              kind: 'ghost', size: 'sm', title: '所有素材：跨项目复用、改判定、删除',
              onClick: () => setView('assets'),
            }, '▦ 素材'),
            h(Btn, {
              kind: 'ghost', size: 'sm', title: '生图 API / 模型 / key',
              onClick: () => setView('settings'),
            }, '⚙ 设置')),

          inertBlocked ? h(InertNote) : null,
          err ? h('div', {
            style: {
              margin: '8px 11px 0', padding: '8px 11px', borderRadius: T.r2,
              fontSize: 11.5, lineHeight: 1.7, wordBreak: 'break-word',
              background: 'rgba(242,84,91,.1)',
              border: '1px solid rgba(242,84,91,.32)', color: '#ff9ca1',
            },
          }, err) : null,

          h('div', { style: { flex: 1, overflow: 'auto', padding: '11px' } },
            h(Btn, {
              kind: 'dashed', block: true, disabled: busy,
              onClick: newProject,
              style: { padding: '11px', fontSize: 12.5, marginBottom: 12 },
            }, busy ? '正在新建…' : '＋ 新建项目'),

            projects === null
              ? h('div', { style: { padding: 30, textAlign: 'center', fontSize: 12, color: T.fg3 } }, '读取中…')
              : projects.length === 0
                ? h(Empty, {
                    title: '还没有项目',
                    hint: '一个项目 = 一套画布 + 一组图\n点上面的「＋ 新建项目」开始',
                  })
                : projects.map((p) => h(ProjectCard, {
                    key: p.id, p, covers,
                    onOpen: () => { setPid(p.id); setView('canvas') },
                    onDelete: () => delProject(p),
                  }))),
          askNew ? h(AskDialog, {
            title: '新建项目',
            label: '项目叫什么？',
            initial: askNew.name,
            placeholder: '例如：示例角色',
            okText: '创建',
            busy: askNew.busy,
            error: askNew.error,
            onOk: createProject,
            onCancel: () => { if (!askNew.busy) setAskNew(null) },
          }) : null,
          askDel ? h(ConfirmDialog, {
            title: '移到回收站？',
            message: `把项目「${askDel.project.name}」移到回收站？\n（可以再找回；素材图不动）`,
            okText: '移到回收站',
            danger: true,
            busy: askDel.busy,
            error: askDel.error,
            onOk: confirmDelProject,
            onCancel: () => { if (!askDel.busy) setAskDel(null) },
          }) : null))
    }
