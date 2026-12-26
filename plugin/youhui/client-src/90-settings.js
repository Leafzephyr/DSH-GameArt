/* 90 · 设置页：分类菜单 / 生图供应商 / 模型目录与价格 / 对话模型 / 高级。 */
    /* ---------------- 设置 ---------------- */
    /* ══════════════════════════════════════════════════════
       设置 —— 左侧分类菜单 + 右侧卡片
       ══════════════════════════════════════════════════════
       参考了别人做的模型站点管理界面：左边分类导航，右边卡片网格。
       容器窄（DSH 右侧栏 ~400px）时菜单变横向分类条，宽的时候才竖排。
    */
    function SettingsView(props) {
      ensureCss()
      const rpc = props.rpc

      const [c, setC] = useState(null)
      const [err, setErr] = useState('')
      const [saving, setSaving] = useState('')
      const [draft, setDraft] = useState({})
      const [models, setModels] = useState({})     // pid -> {list, source, error, loading}
      const [mock, setMock] = useState(true)
      const [cat, setCat] = useState('overview')    // overview|image|chat|advanced
      const [selPid, setSelPid] = useState('')      // 正在编辑的供应商
      const [wide, setWide] = useState(false)       // 容器够宽 → 左侧竖菜单
      /* 清 key 的确认框：不用 window.confirm（DSH 桌面壳里可能没有/被拦） */
      const [askClear, setAskClear] = useState(null)   // null | { pid, busy, error }
      /* 存储与迁移：
         st      = { loading, data, error } 存储位置 + 用量
         stDlg   = null | { mode:'change'|'import', path, copy, file, target, busy, error, progress }
         stBusy  = '' | 'export'
         stMsg   = 操作成功后的一句话
         stExport= null | { file, size, files, projects }
         stExportDir = '' = 默认 <存储位置>/exports；选了文件夹就是它 */
      const [st, setSt] = useState(null)
      const [stDlg, setStDlg] = useState(null)
      const [stBusy, setStBusy] = useState('')
      const [stMsg, setStMsg] = useState('')
      const [stExport, setStExport] = useState(null)
      const [stExportDir, setStExportDir] = useState('')
      /* 环境体检：{ loading, data, error }。null = 还没检过。
         放在 pk 前面（测试按"最后一个 null"找 pk 的草稿状态）。 */
      const [env, setEnv] = useState(null)
      /* 模型选择器：null = 关着。开着时是一份**草稿目录**，
         点「完成」才落盘 —— 勾到一半关掉窗口不该改配置。 */
      const [pk, setPk] = useState(null)

      const wrapRef = useRef(null)
      useEffect(() => {
        const el = wrapRef.current
        if (!el || typeof el.getBoundingClientRect !== 'function') return
        const measure = () => {
          try { setWide((el.getBoundingClientRect().width || 0) >= 500) } catch {}
        }
        measure()
        if (typeof ResizeObserver === 'function') {
          const ro = new ResizeObserver(measure)
          ro.observe(el)
          return () => ro.disconnect()
        }
        globalThis.addEventListener && globalThis.addEventListener('resize', measure)
        return () => {
          globalThis.removeEventListener && globalThis.removeEventListener('resize', measure)
        }
      }, [])

      const load = useCallback(async () => {
        setErr('')
        try {
          const d = await call(rpc, 'config', {})
          if (!d?.ok) throw new Error(d?.error || '读不到配置')
          setC(d.config)
          setMock(!!d.config.mock)
        } catch (e) { setErr(String(e?.message || e)) }
      }, [rpc])

      useEffect(() => { load() }, [load])

      /* 环境体检：只读，不装东西、不改配置、不联网。
         切到「高级」就自动跑一次；结果缓存着，想重看就点「重新检查」。 */
      const runEnv = useCallback(async () => {
        setEnv({ loading: true, data: null, error: '' })
        try {
          const d = await call(rpc, 'envCheck', {})
          if (!d?.ok) throw new Error(d?.error || '体检没跑成')
          setEnv({ loading: false, data: d, error: '' })
        } catch (e) {
          setEnv({ loading: false, data: null, error: String(e?.message || e) })
        }
      }, [rpc])

      useEffect(() => {
        if (cat !== 'advanced') return
        if (env) return                      // 已有结果 / 正在跑，不重复
        runEnv()
      }, [cat, env, runEnv])

      /* ══ 存储位置 / 备份迁移 ══
         位置在哪由 Node 半边算（指针文件 / 老位置 / 默认），用量由 Python 算。
         切位置是两个动作一件事：复制（可选）→ 写指针；失败了指针不动。 */
      const loadStorage = useCallback(async () => {
        setSt({ loading: true, data: null, error: '' })
        try {
          const d = await call(rpc, 'storageInfo', {})
          if (!d?.ok) throw new Error(d?.error || '读不到存储信息')
          setSt({ loading: false, data: d, error: '' })
        } catch (e) {
          setSt({ loading: false, data: null, error: String(e?.message || e) })
        }
      }, [rpc])

      useEffect(() => {
        if (cat !== 'storage') return
        if (st) return
        loadStorage()
      }, [cat, st, loadStorage])

      /* 切换/导入成功之后：c / env / models / draft 都是旧位置的东西，全部重来 */
      const afterStorageSwitch = async (info) => {
        setSt({ loading: false, data: info, error: '' })
        setStDlg(null)
        setModels({}); setDraft({}); setPk(null); setEnv(null); setSelPid('')
        try { await load() } catch { /* 读不到新位置的配置也先把位置显示对 */ }
      }

      /* 选文件夹：用 DSH 官方的系统文件夹选择器（props.pickDir 来自 apply 里的 remote）。
         选到就填进对话框 / 导出目录；取消什么都不做；没有选择器就提示手填。 */
      const pickFolder = async (where) => {
        const pick = props.pickDir
        if (typeof pick !== 'function') {
          const msg = '这个宿主没有文件夹选择器 —— 请直接填路径'
          setStDlg((k) => (k ? { ...k, error: msg } : k))
          setErr(msg)
          return
        }
        const r = await pick()
        if (!r || r.ok === false) {
          const msg = String((r && r.error) || '选择文件夹失败')
          setStDlg((k) => (k ? { ...k, error: msg } : k))
          setErr(msg)
          return
        }
        if (!r.path) return                                  // 取消
        if (where === 'export') { setStExportDir(r.path); return }
        setStDlg((k) => (k ? {
          ...k,
          ...(where === 'change' ? { path: r.path } : { target: r.path }),
          error: '',
        } : k))
      }

      const openFolder = async (path) => {
        try {
          const r = await call(rpc, 'openPath', { path })
          if (!r?.ok) throw new Error(r?.error || '打不开文件夹')
        } catch (e) { setErr(String(e?.message || e)) }
      }

      const fileToB64 = (blob) => new Promise((res, rej) => {
        const fr = new FileReader()
        fr.onload = () => {
          const s = String(fr.result || '')
          const i = s.indexOf(',')
          res(i >= 0 ? s.slice(i + 1) : '')
        }
        fr.onerror = () => rej(new Error('读取文件失败'))
        fr.readAsDataURL(blob)
      })

      /* 浏览器「选文件」拿到的是内容不是路径 —— 分片上传到 <root>/imports，
         后端校验 zip 后按原导入流程解压。分片 2MB，远小于桥的单行上限。 */
      const uploadBackup = async (file, onProgress) => {
        const uploadId = 'u' + Date.now().toString(36)
          + Math.random().toString(36).slice(2, 10)
        const CHUNK = 2 * 1024 * 1024
        if (!file.size) throw new Error('备份文件是空的')
        const total = Math.max(1, Math.ceil(file.size / CHUNK))
        for (let i = 0; i < total; i++) {
          const b64 = await fileToB64(file.slice(i * CHUNK, (i + 1) * CHUNK))
          const r = await call(rpc, 'backupUploadChunk', {
            uploadId, first: i === 0, dataBase64: b64,
          })
          if (!r?.ok) throw new Error(r?.error || '上传分片失败')
          if (onProgress) onProgress(Math.round(((i + 1) / total) * 100))
        }
        const fin = await call(rpc, 'backupUploadFinish', { uploadId })
        if (!fin?.ok) throw new Error(fin?.error || '上传失败')
        return fin
      }

      const doStorageChange = async (path, copy) => {
        const info = st && st.data
        const target = String(path || '').trim() || (info && info.defaultRoot) || ''
        setStDlg((k) => (k ? { ...k, busy: true, error: '' } : k))
        try {
          const r = await call(rpc, 'storageChange', { path: target, copy: !!copy })
          if (!r?.ok) {
            throw new Error(String(r?.error || '切换失败')
              + (r?.hint ? '。' + r.hint : ''))
          }
          await afterStorageSwitch(r)
          setStMsg(copy
            ? '已把当前数据复制到新位置并切过去（旧位置的文件还保留着，确认没问题后可自己删）'
            : '已切换到新位置（没有复制任何数据）')
        } catch (e) {
          setStDlg((k) => (k ? { ...k, busy: false, error: String(e?.message || e) } : k))
        }
      }

      const doStorageImport = async () => {
        const dlg = stDlg
        if (!dlg) return
        if (!dlg.file) {
          setStDlg((k) => (k ? { ...k, error: '先选一个备份文件（.zip）' } : k))
          return
        }
        if (!String(dlg.target || '').trim()) {
          setStDlg((k) => (k ? { ...k, error: '先选一个要导入到的空文件夹' } : k))
          return
        }
        setStDlg((k) => (k ? { ...k, busy: true, error: '', progress: 0 } : k))
        try {
          const up = await uploadBackup(dlg.file, (pct) =>
            setStDlg((k) => (k ? { ...k, progress: pct } : k)))
          const r = await call(rpc, 'backupImport', {
            zipPath: up.path, target: dlg.target,
          })
          if (!r?.ok) {
            throw new Error(String(r?.error || '导入失败')
              + (r?.hint ? '。' + r.hint : ''))
          }
          const imp = r.imported || {}
          await afterStorageSwitch(r)
          setStMsg(`已导入 ${imp.projects ?? 0} 个项目（${imp.files ?? 0} 个文件）`
            + ` 到 ${imp.target || r.root}，存储位置已切到这里`)
        } catch (e) {
          setStDlg((k) => (k ? { ...k, busy: false, error: String(e?.message || e) } : k))
        }
      }

      const doStorageExport = async () => {
        if (stBusy) return
        setStBusy('export'); setStMsg(''); setStExport(null); setErr('')
        try {
          const r = await call(rpc, 'backupExport', { dest: stExportDir || '' })
          if (!r?.ok) throw new Error(r?.error || '导出失败')
          setStExport(r)
        } catch (e) { setErr(String(e?.message || e)) }
        finally { setStBusy('') }
      }

      const setField = (pid, field, v) =>
        setDraft((d) => ({ ...d, [pid]: { ...(d[pid] || {}), [field]: v } }))

      const pick = async (pid) => {
        setErr('')
        try {
          const d = await call(rpc, 'configSave', { active: pid })
          if (!d?.ok) throw new Error(d?.error || '切换失败')
          setC(d.config)
        } catch (e) { setErr(String(e?.message || e)) }
      }

      const saveProvider = async (pid) => {
        const d0 = draft[pid] || {}
        const body = { provider: pid }
        if (d0.model !== undefined) body.model = d0.model
        if (d0.key) body.key = d0.key
        if (d0.base) body.base = d0.base
        if (!body.model && !body.key && !body.base) { setErr('没有要保存的改动'); return }
        setSaving(pid); setErr('')
        try {
          const d = await call(rpc, 'configSave', body)
          if (!d?.ok) throw new Error(d?.error || '保存失败')
          setC(d.config)
          setDraft((x) => ({ ...x, [pid]: {} }))
        } catch (e) { setErr(String(e?.message || e)) }
        finally { setSaving('') }
      }

      /* ---- 模型目录 ----
         一个供应商的「能用哪些模型」是一份目录：{id, kind, on}。
         kind = 图像/视频/音频/文本（可人工改，规则一定会猜错几个），
         on = 勾没勾。只有勾了的模型才会出现在生图卡片上。
         详见 ADR-0010。 */
      const KIND_LABEL = {
        image: '图像', video: '视频', audio: '音频', llm: '文本', unknown: '未分类',
      }
      const KIND_ORDER = ['image', 'video', 'audio', 'llm', 'unknown']

      const provCat = (pid) => {
        const p = (c?.providers || {})[pid] || {}
        const cat = p.catalog
        return (cat && cat.items)
          ? cat
          : { at: '', source: 'guessed', items: [], priceMeta: {} }
      }

      /* 价格怎么显示：站点价目是「按次」的（new-api 系给美元价，少数站按 ¥）。
         查不到就是「—」—— 没价不乱填。 */
      const priceText = (it, meta) => {
        const p = typeof it.price === 'number' ? it.price : null
        if (p === null) return '—'
        const cur = (meta && meta.currency === 'CNY') ? '¥' : '$'
        return cur + String(Number(p.toFixed(4))) + (it.priceFrom ? ' 起' : '')
      }

      /* 从已勾选里移除一只：这是明确的一次操作，立刻落盘，不用再点「完成」。 */
      const removePicked = async (pid, id) => {
        const cat = provCat(pid)
        const items = cat.items.map((it) => ({
          id: it.id, kind: it.kind, on: !!it.on && it.id !== id,
          ...(it.price !== undefined
            ? { price: it.price, priceFrom: !!it.priceFrom } : {}),
        }))
        setSaving('models'); setErr('')
        try {
          const d = await call(rpc, 'modelsSave', {
            pid, items,
            model: ((c?.providers || {})[pid] || {}).model || '',
            priceMeta: cat.priceMeta || {},
          })
          if (!d?.ok) throw new Error(d?.error || '移除失败')
          setC(d.config)
        } catch (e) { setErr(String(e?.message || e)) }
        finally { setSaving('') }
      }

      const openPicker = (pid) => {
        const cat = provCat(pid)
        setPk({
          pid,
          items: (cat.items || []).map((it) => ({ ...it })),
          model: ((c?.providers || {})[pid] || {}).model || '',
          tab: 'all',
          q: '',
        })
        setErr('')
      }

      /* 把刚拉到的一批并进弹层：保住这个弹层里已经勾的、改过的分类，
         只把新来的补进去 —— 重拉一次不该把人的选择清掉。 */
      const mergeIntoPicker = (pid, items) => {
        setPk((k) => {
          const mine = {}
          if (k && k.pid === pid) (k.items || []).forEach((it) => { mine[it.id] = it })
          const seen = {}
          const merged = items.map((it) => {
            seen[it.id] = true
            const old = mine[it.id]
            return old ? { ...it, kind: old.kind, on: old.on } : it
          })
          // 上一次清单里有、这次没回来的（内置清单里有而 API 没有的模型，
          // 或者网络只回了一半）：**不删**。删了等于把人的勾选悄悄弄丢。
          Object.keys(mine).forEach((id) => {
            if (!seen[id]) merged.push(mine[id])
          })
          return k && k.pid === pid ? { ...k, items: merged }
            : {
              pid, items: merged,
              model: ((c?.providers || {})[pid] || {}).model || '',
              tab: 'all', q: '',
            }
        })
      }

      /* 「拉取模型」= 打开清单 + 从 API 拿一遍，**一步**。
         用户要的是「拉出来给我勾」，不是「先拉、再点一次选择」：
         所以先把弹层打开（有上次的目录就立刻画出来，不让人盯空屏），
         拉取在背后进行，回来再并进去。
         拉不到也不报错 —— 后端会退回内置清单，source / error 说明情况。 */
      const pullModels = async (pid) => {
        openPicker(pid)
        setModels((m) => ({ ...m, [pid]: { ...(m[pid] || {}), loading: true } }))
        try {
          const d = await call(rpc, 'fetchModels', { pid })
          setModels((m) => ({
            ...m,
            [pid]: {
              list: (d && d.models) || [],
              source: (d && d.source) || 'none',
              error: (d && d.error) || '',
              fetchOk: !!(d && d.fetchOk),
              priceMeta: (d && d.catalog && d.catalog.priceMeta) || {},
              priceError: (d && d.priceError) || '',
              loading: false,
            },
          }))
          const items = (d && d.catalog && d.catalog.items) || []
          if (items.length) {
            if (d.error) setErr(`${d.error}（下面这份是内置清单）`)
            else setErr('')
            mergeIntoPicker(pid, items)
          } else {
            // 拿到响应却没有目录 = 后端还是旧代码（不知道 catalog 这个字段）
            setErr((d && d.error)
              || '没拿到模型清单：后端可能还在跑旧代码 —— 关掉插件再打开一次')
          }
        } catch (e) {
          setModels((m) => ({
            ...m, [pid]: { list: [], loading: false, error: String(e?.message || e) },
          }))
          setErr(String(e?.message || e))
        }
      }

      /* 选择器里的三个动作：勾选、改分类、设默认。都只改草稿。 */
      const pkToggle = (id) => setPk((k) => (!k ? k : {
        ...k, items: k.items.map((it) => (it.id === id ? { ...it, on: !it.on } : it)),
      }))
      const pkKind = (id, kind) => setPk((k) => (!k ? k : {
        ...k, items: k.items.map((it) => (it.id === id ? { ...it, kind } : it)),
      }))
      const pkDefault = (id) => setPk((k) => (!k ? k : { ...k, model: id }))

      /* 在弹层里重拉：保住刚才勾的、改过的分类，只把新来的并进去 */
      const pkPull = async () => {
        const pid = pk && pk.pid
        if (!pid) return
        setModels((m) => ({ ...m, [pid]: { ...(m[pid] || {}), loading: true } }))
        try {
          const d = await call(rpc, 'fetchModels', { pid })
          setModels((m) => ({
            ...m,
            [pid]: {
              list: (d && d.models) || [],
              source: (d && d.source) || 'none',
              error: (d && d.error) || '',
              fetchOk: !!(d && d.fetchOk),
              priceMeta: (d && d.catalog && d.catalog.priceMeta) || {},
              priceError: (d && d.priceError) || '',
              loading: false,
            },
          }))
          const items = (d && d.catalog && d.catalog.items) || []
          if (!items.length) {
            setErr((d && d.error)
              || '没拿到模型清单：后端可能还在跑旧代码 —— 关掉插件再打开一次')
            return
          }
          if (d.error) setErr(`${d.error}（下面这份是内置清单）`)
          else setErr('')
          mergeIntoPicker(pid, items)
        } catch (e) {
          setModels((m) => ({ ...m, [pid]: { ...(m[pid] || {}), loading: false } }))
          setErr(String(e?.message || e))
        }
      }

      const pkSave = async () => {
        if (!pk) return
        setSaving('models'); setErr('')
        try {
          const d = await call(rpc, 'modelsSave', {
            pid: pk.pid,
            items: (pk.items || []).map((it) => ({
              id: it.id, kind: it.kind, on: !!it.on,
              // 价格跟着目录一起存，回到设置页才看得见
              ...(it.price !== undefined
                ? { price: it.price, priceFrom: !!it.priceFrom } : {}),
            })),
            model: pk.model || '',
            priceMeta: (models[pk.pid] || {}).priceMeta
              || provCat(pk.pid).priceMeta || {},
          })
          if (!d?.ok) throw new Error(d?.error || '保存失败')
          setC(d.config)
          setPk(null)
        } catch (e) { setErr(String(e?.message || e)) }
        finally { setSaving('') }
      }

      const clearKey = (pid) => {
        setErr('')
        setAskClear({ pid, busy: false, error: '' })
      }

      const doClearKey = async () => {
        const d0 = askClear
        if (!d0) return
        const pid = d0.pid
        setAskClear((k) => (k ? { ...k, busy: true, error: '' } : k))
        try {
          const d = await call(rpc, 'configSave', { provider: pid, clear_key: true })
          if (!d?.ok) throw new Error(d?.error || '清不掉')
          setC(d.config)
          setAskClear(null)
        } catch (e) {
          setAskClear((k) => (k ? { ...k, busy: false, error: String(e?.message || e) } : k))
        }
      }

      const toggleMock = async () => {
        const next = !mock
        setMock(next); setErr('')
        try { await call(rpc, 'setMock', { on: next }) }
        catch (e) { setErr(String(e?.message || e)); setMock(!next) }
      }

      /* ---- 数据整理 ---- */
      const reg = (c && c.registry) || {}
      const provs = c ? Object.keys(c.providers || {}) : []
      const cfgd = provs.filter((p) => (c.providers[p] || {}).key_set).length
      const llmOn = !!(c && c.llm && c.llm.key_set)

      const MENU = [
        { id: 'overview', label: '概览' },
        { id: 'image', label: '生图供应商', n: provs.length },
        { id: 'chat', label: '对话模型', n: 1 },
        { id: 'storage', label: '存储与备份' },
        { id: 'advanced', label: '高级' },
      ]

      const goCat = (id) => { setCat(id); setErr(''); setStMsg('') }
      const openProvider = (pid) => { setCat('image'); setSelPid(pid); setErr('') }

      /* ---- 小部件 ---- */
      const dot = (on, extra) => h('span', {
        style: {
          width: 7, height: 7, borderRadius: '50%', flex: '0 0 auto',
          background: on ? T.ok : '#4a5058', ...(extra || {}),
        },
      })

      /* 可变参数 —— 之前只接一个 children，卡片里的「模型名」和「key 状态标签」
         两行被静默丢掉，卡片只剩标题。 */
      const card = (key, on, onClick, ...kids) => h('div', {
        key, onClick,
        style: {
          padding: '10px 11px', borderRadius: T.r, cursor: onClick ? 'pointer' : 'default',
          border: '1px solid ' + (on ? 'rgba(77,159,255,.5)' : T.line),
          background: on ? 'rgba(77,159,255,.07)' : T.card,
          transition: 'border-color .12s, background .12s',
        },
      }, ...kids)

      const field = (pid, f, p) => h('div', {
        key: f.k,
        style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 },
      },
        h('label', {
          style: { fontSize: 10.5, color: T.fg3, width: 32, flex: '0 0 auto' },
        }, f.label),
        h('input', {
          type: f.type,
          value: (draft[pid] || {})[f.k] !== undefined ? draft[pid][f.k] : (p[f.k] || ''),
          placeholder: f.ph,
          onChange: (e) => setField(pid, f.k, e.target.value),
          style: {
            flex: 1, minWidth: 0, font: 'inherit', fontSize: 11.5,
            padding: '5px 8px', borderRadius: 6,
            border: '1px solid ' + T.line2,
            background: 'rgba(0,0,0,.3)', color: T.fg, outline: 'none',
          },
        }))

      /* ---- 供应商卡片 ---- */
      const provCard = (pid) => {
        const p = (c.providers || {})[pid] || {}
        const r = reg[pid] || {}
        const active = c.active === pid
        return card('c-' + pid, active, () => openProvider(pid),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            dot(!!p.key_set),
            h('span', {
              style: {
                fontSize: 11.5, fontWeight: 600, color: T.fg, flex: 1, minWidth: 0,
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
              },
            }, esc(r.label || pid))),
          h('div', {
            title: p.model || '未选模型',
            style: {
              fontSize: 10, color: T.fg2, marginTop: 4, lineHeight: 1.5,
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            },
          }, p.model || '未选模型'),
          h('div', { style: { display: 'flex', gap: 4, marginTop: 6, flexWrap: 'wrap' } },
            active ? h(Tag, { tone: 'accent' }, '使用中') : null,
            p.key_set ? h(Tag, { tone: 'ok' }, '有 key') : h(Tag, { tone: 'warn' }, '缺 key')))
      }

      /* ---- 详情编辑 ---- */
      const detail = (pid) => {
        const p = (c.providers || {})[pid] || {}
        const r = reg[pid] || {}
        const active = c.active === pid
        const FIELDS = [
          { k: 'model', label: '默认', ph: '模型名，可手填', type: 'text' },
          { k: 'key', label: 'key', ph: p.key_set ? '已配置（留空不改）' : '还没配', type: 'password' },
          { k: 'base', label: '地址', ph: '留空用默认', type: 'text' },
        ]
        return h('div', {
          key: 'd-' + pid,
          style: {
            marginTop: 10, padding: '11px 12px', borderRadius: T.r,
            border: '1px solid rgba(77,159,255,.28)',
            background: 'rgba(77,159,255,.04)',
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 9 } },
            dot(!!p.key_set),
            h('span', { style: { fontSize: 12, fontWeight: 600, color: T.fg } },
              esc(r.label || pid)),
            active ? h(Tag, { tone: 'accent' }, '使用中') : null,
            h('span', { style: { flex: 1 } }),
            h(Btn, { kind: 'ghost', size: 'sm', onClick: () => setSelPid('') }, '收起')),

          r.note ? h('div', {
            style: { fontSize: 10.5, color: T.fg3, marginBottom: 9, lineHeight: 1.7 },
          }, r.note) : null,

          FIELDS.map((f) => field(pid, f, p)),

          // 模型目录：默认是哪个 + 勾了几个 + 一个入口。
          // 只有一个入口是刻意的 —— 「拉取模型」本身就弹出分类清单让人勾，
          // 不再多一步「选择模型」：那一步除了多一次点击什么也没解决。
          (() => {
            const m = models[pid] || {}
            const cat = provCat(pid)
            const on = cat.items.filter((it) => it.on)
            const cnt = {}
            on.forEach((it) => { cnt[it.kind] = (cnt[it.kind] || 0) + 1 })
            const summary = KIND_ORDER.filter((k) => cnt[k])
              .map((k) => KIND_LABEL[k] + ' ' + cnt[k]).join(' · ')
            return h('div', { style: { marginBottom: 8 } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                h('label', {
                  style: { fontSize: 10.5, color: T.fg3, width: 32, flex: '0 0 auto' },
                }, '模型'),
                on.length ? h(Tag, { tone: 'ok' }, '已勾选 ' + on.length)
                          : h(Tag, { tone: 'warn' }, '一个都没勾'),
                h('span', { style: { flex: 1 } }),
                m.source === 'live' ? h(Tag, { tone: 'ok' }, 'API')
                                    : m.source === 'known' ? h(Tag, { tone: 'warn' }, '内置')
                                      : null),
              summary ? h('div', {
                style: { fontSize: 10, color: '#5c626b', marginTop: 3, lineHeight: 1.7 },
              }, summary) : null,
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 6 } },
                h(Btn, {
                  kind: 'ghost', size: 'sm', disabled: !!m.loading,
                  title: '拉出这家能用的所有模型，按类分组给你勾',
                  onClick: () => pullModels(pid),
                }, m.loading ? '拉取中…' : '拉取模型'),
                h('span', {
                  style: { fontSize: 10, color: '#5c626b' },
                }, on.length ? '只列勾选过的图像模型在卡片上' : '拉出来后勾选要用的模型')),
              // 勾了哪些就地列出来，每行能移除 ——
              // 只在弹层里看得见的话，用户回到设置页就不知道现在"用到的是哪几只"。
              on.length ? h('div', {
                style: {
                  marginTop: 7, border: '1px solid ' + T.line, borderRadius: T.r2,
                  overflow: 'hidden',
                },
              }, on.map((it, i) => h('div', {
                key: it.id,
                style: {
                  display: 'flex', alignItems: 'center', gap: 6, padding: '4px 8px',
                  borderBottom: i === on.length - 1 ? 'none' : '1px solid ' + T.line,
                },
              },
                h('span', {
                  title: it.id,
                  style: {
                    flex: 1, minWidth: 0, fontSize: 11, color: T.fg,
                    whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                  },
                }, it.id),
                h('span', { style: { fontSize: 9.5, color: T.fg3, flex: '0 0 auto' } },
                  KIND_LABEL[it.kind] || it.kind),
                h('span', {
                  title: it.price === undefined
                    ? '这家没公开这个模型的价格'
                    : ((cat.priceMeta || {}).currency === 'CNY' ? '人民币' : '美元') + ' / 次',
                  style: {
                    fontSize: 9.5, flex: '0 0 auto', minWidth: 50, textAlign: 'right',
                    color: it.price === undefined ? '#5c626b' : T.fg2,
                  },
                }, priceText(it, cat.priceMeta)),
                h(Btn, {
                  kind: 'ghost', size: 'sm', disabled: saving === 'models',
                  title: '从可用模型里移除（不动素材、不动已生成的图）',
                  onClick: () => removePicked(pid, it.id),
                }, '移除')))) : null,
              m.error ? h('div', {
                style: { fontSize: 10, color: '#c98a2e', marginTop: 4, lineHeight: 1.7 },
              }, m.error) : null)
          })(),

          r.key_hint ? h('div', {
            style: { fontSize: 10, color: '#5c626b', marginTop: 4, lineHeight: 1.7 },
          }, r.key_hint) : null,

          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 10 } },
            p.key_set ? h(Btn, {
              kind: 'ghost', size: 'sm', title: '清掉已保存的 key',
              onClick: () => clearKey(pid),
            }, '清 key') : null,
            h('span', { style: { flex: 1 } }),
            active ? null : h(Btn, {
              kind: 'ghost', size: 'sm', title: '把这家设为当前使用',
              onClick: () => pick(pid),
            }, '用这家'),
            h(Btn, {
              kind: 'primary', size: 'sm', disabled: saving === pid,
              onClick: () => saveProvider(pid),
            }, saving === pid ? '保存中…' : '保存')))
      }

      /* ---- MOCK 开关 ---- */
      const mockBox = () => h('div', {
        style: {
          display: 'flex', alignItems: 'center', gap: 10,
          padding: '11px 12px', borderRadius: T.r,
          border: '1px solid ' + (mock ? 'rgba(242,84,91,.35)' : T.line),
          background: mock ? 'rgba(242,84,91,.07)' : T.card,
        },
      },
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', {
            style: { fontSize: 12, fontWeight: 600, color: mock ? '#ff9ca1' : T.fg },
          }, mock ? 'MOCK 已开 · 不花钱' : 'MOCK 已关 · 会真调用'),
          h('div', {
            style: { fontSize: 10.5, color: T.fg3, marginTop: 2, lineHeight: 1.6 },
          }, mock ? '只出本地占位图，不联网、不扣费'
                  : '调用真实 API，按次计费')),
        h(Btn, {
          kind: mock ? 'danger' : 'ghost', size: 'sm', onClick: toggleMock,
        }, mock ? '关掉' : '打开'))

      /* ---- 环境体检 ----
         一条一行：状态点 / 名称 / 现在是什么 / 该做什么。
         「不改东西」是刻意的：体检只负责把话说清楚，修不修由人决定。 */
      const envBox = () => {
        const ENV_LABEL = { ok: '通过', warn: '注意', fail: '不通' }
        const ENV_COLOR = { ok: '#3ddc97', warn: '#f2b954', fail: '#ff9ca1' }
        const head = (right) => h('div', {
          style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 },
        },
          h('span', { style: { fontSize: 12, fontWeight: 600, color: T.fg } }, '环境体检'),
          h('span', { style: { flex: 1 } }),
          right)

        if (!env) {
          return h('div', null,
            head(h(Btn, {
              kind: 'ghost', size: 'sm', onClick: runEnv,
            }, '开始检查')),
            h('div', {
              style: { fontSize: 10.5, color: T.fg3, lineHeight: 1.8 },
            }, '看看这台机器上缺什么（Python / Pillow / 目录能否写 / key / ffmpeg）。只读，不改任何东西。'))
        }

        if (env.loading) {
          return h('div', null, head(null),
            h('div', { style: { fontSize: 11, color: T.fg3, padding: '8px 0' } }, '检查中…'))
        }

        if (env.error) {
          return h('div', null,
            head(h(Btn, { kind: 'ghost', size: 'sm', onClick: runEnv }, '重新检查')),
            h('div', {
              style: { fontSize: 11, color: '#ff9ca1', lineHeight: 1.8 },
            }, '体检没跑成：' + env.error))
        }

        const d = env.data || {}
        const list = d.checks || []
        const nOk = list.filter((x) => x.state === 'ok').length
        const summary = nOk + '/' + list.length + ' 项通过'
          + (d.fail ? ' · ' + d.fail + ' 项不通' : '')
          + (d.warn ? ' · ' + d.warn + ' 项注意' : '')

        return h('div', null,
          head(h(Btn, { kind: 'ghost', size: 'sm', onClick: runEnv }, '重新检查')),
          h('div', {
            style: { fontSize: 10.5, color: d.fail ? '#ff9ca1' : T.fg3, marginBottom: 6 },
          }, summary),
          h('div', {
            style: {
              border: '1px solid ' + T.line, borderRadius: T.r, overflow: 'hidden',
              background: T.card,
            },
          },
            list.map((it, i) => h('div', {
              key: it.key || i,
              style: {
                display: 'flex', alignItems: 'flex-start', gap: 7, padding: '7px 10px',
                borderBottom: i === list.length - 1 ? 'none' : '1px solid ' + T.line,
              },
            },
              h('span', {
                title: ENV_LABEL[it.state] || it.state,
                style: {
                  width: 7, height: 7, borderRadius: '50%', flex: '0 0 auto', marginTop: 4,
                  background: ENV_COLOR[it.state] || '#4a5058',
                },
              }),
              h('div', { style: { flex: 1, minWidth: 0 } },
                h('div', {
                  style: { display: 'flex', alignItems: 'center', gap: 6 },
                },
                  h('span', { style: { fontSize: 11, fontWeight: 600, color: T.fg } },
                    it.label),
                  h('span', {
                    style: { fontSize: 9.5, color: ENV_COLOR[it.state] || T.fg3 },
                  }, ENV_LABEL[it.state] || it.state)),
                h('div', {
                  style: {
                    fontSize: 10.5, color: T.fg3, lineHeight: 1.7, marginTop: 1,
                    wordBreak: 'break-word',
                  },
                }, it.detail),
                it.hint ? h('div', {
                  style: { fontSize: 10.5, color: '#7d9cc8', lineHeight: 1.7, marginTop: 1 },
                }, '→ ' + it.hint) : null)))))
      }

      /* ══ 存储与备份 ══ */
      const fmtBytes = (n) => {
        const v = Number(n) || 0
        if (v >= 1073741824) return (v / 1073741824).toFixed(2) + ' GB'
        if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MB'
        if (v >= 1024) return Math.round(v / 1024) + ' KB'
        return v + ' B'
      }
      const ST_KIND = {
        default: '默认位置（独立目录）',
        pointer: '你选的位置',
        legacy: '旧位置（仓库目录）',
        config: '由插件配置 projectRoot 指定',
      }
      const stCard = {
        padding: '11px 12px', borderRadius: T.r, border: '1px solid ' + T.line,
        background: T.card, fontSize: 11, color: T.fg, lineHeight: 1.8,
      }

      /* ---- 存储位置 + 备份（设置页的一个分类） ---- */
      const storageView = () => {
        const loading = !st || st.loading
        if (loading) {
          return h('div', null,
            h(Sect, null, '存储位置'),
            h('div', { style: { padding: 18, textAlign: 'center', fontSize: 11.5, color: T.fg3 } },
              '读取存储信息…'))
        }
        if (st.error) {
          return h('div', null,
            h(Sect, null, '存储位置'),
            h('div', { style: { fontSize: 11.5, color: '#ff9ca1', lineHeight: 1.8 } },
              '读不到存储信息：' + st.error),
            h('div', { style: { marginTop: 8 } },
              h(Btn, { kind: 'ghost', size: 'sm', onClick: loadStorage }, '重试')))
        }
        const info = st.data || {}
        const stats = info.stats || null
        const canChange = info.kind !== 'config'
        return h('div', null,
          h(Sect, {
            right: h('span', { style: { fontSize: 10, color: T.fg3 } },
              ST_KIND[info.kind] || info.kind),
          }, '存储位置'),
          h('div', { style: stCard },
            h('div', { style: { fontSize: 10.5, color: T.fg3 } }, '画布与素材存在这里'),
            h('div', {
              style: {
                fontFamily: 'ui-monospace,monospace', fontSize: 11, color: T.fg,
                wordBreak: 'break-all', lineHeight: 1.7, marginTop: 2,
              },
            }, info.root),
            h('div', { style: { fontSize: 10, color: '#5c626b', marginTop: 6, lineHeight: 1.7 } },
              stats
                ? `${stats.projects} 个项目 · ${stats.files} 个文件 · ${fmtBytes(stats.bytes)}`
                : '用量还没读到'),

            info.kind === 'legacy' ? h('div', {
              style: {
                marginTop: 8, padding: '7px 9px', borderRadius: 7, fontSize: 10.5,
                lineHeight: 1.8, color: '#f2b954', background: 'rgba(242,185,84,.08)',
                border: '1px solid rgba(242,185,84,.3)', wordBreak: 'break-word',
              },
            }, '这是旧位置（仓库目录）。默认位置是独立目录：' + (info.defaultRoot || '')
              + '。数据不会丢；点「迁移到默认位置」把内容复制过去并切过去，旧文件会保留。') : null,
            info.kind === 'config' ? h('div', {
              style: {
                marginTop: 8, padding: '7px 9px', borderRadius: 7, fontSize: 10.5,
                lineHeight: 1.8, color: '#7d9cc8', background: 'rgba(77,159,255,.07)',
                border: '1px solid rgba(77,159,255,.25)',
              },
            }, '当前由 DSH 插件设置里的 projectRoot 指定，这里改不了。把 projectRoot 清空后，这里才能改。') : null,
            info.kind === 'default' ? h('div', {
              style: { fontSize: 10, color: '#5c626b', marginTop: 6, lineHeight: 1.7 },
            }, '独立目录，不跟仓库或别的文件混在一起。想换地方就选「更改位置…」。') : null,

            h('div', { style: { display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' } },
              canChange ? h(Btn, {
                kind: 'ghost', size: 'sm',
                onClick: () => {
                  setStMsg('')
                  setStDlg({ mode: 'change', path: '', copy: true, busy: false, error: '' })
                },
              }, '更改位置…') : null,
              (canChange && info.kind !== 'default') ? h(Btn, {
                kind: 'ghost', size: 'sm',
                onClick: () => {
                  setStMsg('')
                  setStDlg({
                    mode: 'change', path: info.defaultRoot || '', copy: true,
                    busy: false, error: '',
                  })
                },
              }, '迁移到默认位置') : null,
              h(Btn, { kind: 'ghost', size: 'sm', onClick: loadStorage }, '刷新用量'))),

          h(Sect, null, '备份与迁移'),
          h('div', { style: stCard },
            h('div', null, '导出会把 项目（data/）、素材（assets/）、风格码（recipes/）打成一个 zip。'),
            h('div', { style: { fontSize: 10.5, color: T.fg3, marginTop: 2 } },
              '不含 config/settings.json —— API key 不跟着备份走，新电脑上重新填。'),
            h('div', { style: { fontSize: 10.5, color: T.fg3, marginTop: 8 } }, '导出到'),
            h('div', {
              style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 3, flexWrap: 'wrap' },
            },
              h('span', {
                style: {
                  fontFamily: 'ui-monospace,monospace', fontSize: 10.5, color: T.fg,
                  wordBreak: 'break-all', flex: 1, minWidth: 120,
                },
              }, stExportDir || ((info.root || '') + '/exports')),
              h(Btn, { kind: 'ghost', size: 'sm', onClick: () => pickFolder('export') }, '选择文件夹…'),
              stExportDir ? h(Btn, {
                kind: 'ghost', size: 'sm', onClick: () => setStExportDir(''),
              }, '用默认') : null),
            h('div', { style: { display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' } },
              h(Btn, {
                kind: 'primary', size: 'sm', disabled: stBusy === 'export',
                onClick: doStorageExport,
              }, stBusy === 'export' ? '正在打包…' : '导出备份'),
              canChange ? h(Btn, {
                kind: 'ghost', size: 'sm',
                onClick: () => {
                  setStMsg('')
                  setStDlg({
                    mode: 'import', file: null, fileName: '', fileSize: 0,
                    target: '', busy: false, error: '', progress: 0,
                  })
                },
              }, '导入备份…') : null),
            stExport ? h('div', {
              style: {
                marginTop: 8, padding: '7px 9px', borderRadius: 7, fontSize: 10.5,
                lineHeight: 1.8, wordBreak: 'break-all',
                background: 'rgba(61,220,151,.08)',
                border: '1px solid rgba(61,220,151,.3)',
              },
            },
              h('div', null, `已导出 · ${stExport.files || 0} 个文件 · `
                + `${stExport.projects || 0} 个项目 · ${fmtBytes(stExport.size)}`),
              h('div', {
                style: { fontFamily: 'ui-monospace,monospace', color: T.fg, marginTop: 2 },
              }, stExport.file || ''),
              h('div', { style: { marginTop: 4 } },
                h(Btn, {
                  kind: 'ghost', size: 'sm', onClick: () => openFolder(stExport.file),
                }, '打开所在文件夹')),
              h('div', { style: { color: T.fg3, marginTop: 2 } },
                '把这个 zip 拷到新电脑 → 游绘 设置 → 存储与备份 → 导入备份…')) : null),

          stMsg ? h('div', {
            style: {
              marginTop: 10, padding: '7px 9px', borderRadius: 7, fontSize: 10.5,
              lineHeight: 1.8, color: '#3ddc97', background: 'rgba(61,220,151,.08)',
              border: '1px solid rgba(61,220,151,.3)', wordBreak: 'break-word',
            },
          }, stMsg) : null)
      }

      /* 存储/导入对话框：关键布局内联 + portal 到 body（跟模型选择器同一套路） */
      const storageDialog = () => {
        if (!stDlg) return null
        const info = (st && st.data) || {}
        const isChange = stDlg.mode === 'change'
        const setDlg = (patch) =>
          setStDlg((k) => (k ? { ...k, ...patch } : k))
        const inp = {
          width: '100%', boxSizing: 'border-box', font: 'inherit', fontSize: 11.5,
          padding: '6px 9px', borderRadius: 7, border: '1px solid rgba(255,255,255,.14)',
          background: 'rgba(0,0,0,.32)', color: '#e8e9ec', outline: 'none',
        }
        const btn = (primary) => ({
          font: 'inherit', fontSize: 11, padding: '3px 12px', borderRadius: 6,
          cursor: stDlg.busy ? 'default' : 'pointer',
          opacity: stDlg.busy ? 0.6 : 1,
          background: primary ? 'rgba(77,159,255,.9)' : 'transparent',
          color: primary ? '#fff' : '#8b9199',
          border: '1px solid ' + (primary ? 'rgba(77,159,255,.9)' : 'rgba(255,255,255,.14)'),
        })
        const node = h('div', {
          style: {
            position: 'fixed', inset: 0, zIndex: 65, background: 'rgba(0,0,0,.72)',
            display: 'grid', placeItems: 'center', padding: 20, boxSizing: 'border-box',
          },
          onClick: (e) => {
            if (e.target === e.currentTarget && !stDlg.busy) setStDlg(null)
          },
        },
          h('div', {
            style: {
              width: 'min(560px,94vw)', maxHeight: '86vh', display: 'flex',
              flexDirection: 'column', background: '#14161a',
              border: '1px solid rgba(255,255,255,.12)', borderRadius: 12,
              overflow: 'hidden', boxShadow: '0 20px 60px rgba(0,0,0,.7)',
            },
          },
            h('div', {
              style: {
                display: 'flex', alignItems: 'center', gap: 8, padding: '11px 13px',
                borderBottom: '1px solid rgba(255,255,255,.08)', flex: '0 0 auto',
              },
            },
              h('b', { style: { fontSize: 13, color: '#e8e9ec' } },
                isChange ? '更改存储位置' : '导入备份'),
              h('span', { style: { flex: 1 } }),
              h('button', {
                disabled: !!stDlg.busy, onClick: () => setStDlg(null),
                style: btn(false),
              }, '关闭')),

            h('div', {
              style: { flex: 1, overflow: 'auto', minHeight: 0, padding: '12px 13px' },
            },
              isChange ? h('div', null,
                h('div', { style: { fontSize: 11, color: '#cfd4da', lineHeight: 1.8 } },
                  '新位置是一个文件夹（放 data/ assets/ config/ recipes/）。留空就用默认位置：'),
                h('div', {
                  style: {
                    fontFamily: 'ui-monospace,monospace', fontSize: 10.5,
                    color: '#9aa0a8', marginTop: 2, wordBreak: 'break-all',
                  },
                }, info.defaultRoot || ''),
                h('input', {
                  value: stDlg.path || '',
                  placeholder: info.defaultRoot || 'D:\\YouhuiData',
                  onChange: (e) => setDlg({ path: e.target.value }),
                  style: { ...inp, marginTop: 8 },
                }),
                h('div', {
                  style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, flexWrap: 'wrap' },
                },
                  h('span', {
                    style: { fontSize: 10, color: T.fg3, flex: 1, minWidth: 100 },
                  }, '点右边直接选文件夹，不用复制路径'),
                  h(Btn, {
                    kind: 'ghost', size: 'sm', onClick: () => pickFolder('change'),
                  }, '选择文件夹…')),
                h('label', {
                  style: {
                    display: 'flex', alignItems: 'flex-start', gap: 6, marginTop: 10,
                    fontSize: 11, color: '#cfd4da', lineHeight: 1.7, cursor: 'pointer',
                  },
                },
                  h('input', {
                    type: 'checkbox', checked: stDlg.copy !== false,
                    onChange: (e) => setDlg({ copy: e.target.checked }),
                    style: { marginTop: 3 },
                  }),
                  h('span', null, '把当前数据复制过去（推荐）')),
                h('div', {
                  style: { fontSize: 10.5, color: T.fg3, lineHeight: 1.8, marginTop: 4 },
                }, '复制会带走 data/ assets/ config/ recipes/（含 key 配置）；旧位置的文件保留不动。'
                  + '不勾选就是只用这个位置：空文件夹 = 从头开始，已有游绘数据的位置 = 直接打开那里的内容。'))
              : h('div', null,
                h('div', { style: { fontSize: 11, color: '#cfd4da', lineHeight: 1.8 } },
                  '备份文件（导出时那个 .zip）'),
                h('div', {
                  style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 4, flexWrap: 'wrap' },
                },
                  h('label', {
                    style: {
                      ...inp, display: 'inline-flex', alignItems: 'center', width: 'auto',
                      cursor: 'pointer', background: 'rgba(77,159,255,.14)',
                      color: '#9cc8ff', border: '1px solid rgba(77,159,255,.4)',
                      flex: '0 0 auto',
                    },
                  },
                    '选择备份文件…',
                    h('input', {
                      type: 'file', accept: '.zip,application/zip',
                      style: { display: 'none' },
                      onChange: (e) => {
                        const f = (e.target.files && e.target.files[0]) || null
                        setDlg(f
                          ? { file: f, fileName: f.name, fileSize: f.size, error: '' }
                          : { file: null, fileName: '', fileSize: 0 })
                      },
                    })),
                  stDlg.file
                    ? h('span', {
                        style: { fontSize: 10.5, color: T.fg, wordBreak: 'break-all' },
                      }, stDlg.fileName + '（' + fmtBytes(stDlg.fileSize) + '）')
                    : h('span', { style: { fontSize: 10.5, color: T.fg3 } }, '还没选')),
                h('div', {
                  style: { fontSize: 11, color: '#cfd4da', lineHeight: 1.8, marginTop: 10 },
                }, '导入到（一个空文件夹，导完会切到这个位置）'),
                h('div', {
                  style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 4, flexWrap: 'wrap' },
                },
                  h('input', {
                    value: stDlg.target || '',
                    placeholder: '例如 D:\\YouhuiData-新',
                    onChange: (e) => setDlg({ target: e.target.value }),
                    style: { ...inp, flex: 1, minWidth: 140, width: 'auto' },
                  }),
                  h(Btn, {
                    kind: 'ghost', size: 'sm', onClick: () => pickFolder('import'),
                  }, '选择文件夹…')),
                h('div', {
                  style: { fontSize: 10.5, color: T.fg3, lineHeight: 1.8, marginTop: 8 },
                }, '备份里只有项目 / 素材 / 风格码，不含 API key。'
                  + '导入不会覆盖当前存储位置里的东西；成功后会切到新位置。')),
              stDlg.error ? h('div', {
                style: {
                  marginTop: 10, padding: '7px 9px', borderRadius: 7, fontSize: 11,
                  color: '#ff9ca1', background: 'rgba(242,84,91,.08)',
                  border: '1px solid rgba(242,84,91,.3)', lineHeight: 1.8,
                  wordBreak: 'break-word',
                },
              }, stDlg.error) : null),

            h('div', {
              style: {
                display: 'flex', alignItems: 'center', gap: 8, padding: '10px 13px',
                borderTop: '1px solid rgba(255,255,255,.08)', flex: '0 0 auto',
              },
            },
              h('span', { style: { fontSize: 10, color: '#5c626b' } },
                '失败不会改当前位置'),
              h('span', { style: { flex: 1 } }),
              h('button', {
                disabled: !!stDlg.busy, onClick: () => setStDlg(null),
                style: btn(false),
              }, '取消'),
              h('button', {
                disabled: !!stDlg.busy,
                onClick: () => {
                  if (stDlg.busy) return
                  if (isChange) doStorageChange(stDlg.path, stDlg.copy !== false)
                  else doStorageImport()
                },
                style: btn(true),
              }, stDlg.busy
                ? (stDlg.progress ? '处理中 ' + stDlg.progress + '%' : '处理中…')
                : (isChange ? '确定更改' : '导入并切换')))))

        return (createPortal && typeof document !== 'undefined' && document.body)
          ? createPortal(node, document.body)
          : node
      }

      /* ---- 各分类内容 ---- */
      const content = () => {
        if (cat === 'overview') {
          const cur = c.providers[c.active] || {}
          const curName = (reg[c.active] || {}).label || c.active
          return h('div', null,
            h(Sect, null, '当前状态'),
            h('div', {
              style: {
                padding: '11px 12px', borderRadius: T.r, marginBottom: 10,
                border: '1px solid ' + T.line, background: T.card,
              },
            },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                dot(!!cur.key_set),
                h('span', { style: { fontSize: 12, fontWeight: 600, color: T.fg } },
                  esc(curName)),
                cur.key_set ? h(Tag, { tone: 'ok' }, '就绪') : h(Tag, { tone: 'warn' }, '缺 key')),
              h('div', {
                style: { fontSize: 10.5, color: T.fg3, marginTop: 4, lineHeight: 1.7 },
              }, '模型 ' + (cur.model || '未选') + (cur.base ? '　·　' + cur.base : ''))),

            h(Sect, null, '快捷入口'),
            h('div', {
              style: {
                display: 'grid', gap: 8,
                gridTemplateColumns: wide ? 'repeat(2, minmax(0,1fr))' : 'repeat(2, minmax(0,1fr))',
              },
            },
              card('q1', false, () => goCat('image'),
                h('div', { style: { fontSize: 11.5, fontWeight: 600, color: T.fg } }, '生图供应商'),
                h('div', { style: { fontSize: 10, color: T.fg3, marginTop: 3 } },
                  provs.length + ' 家 · ' + cfgd + ' 家已配 key')),
              card('q2', false, () => goCat('chat'),
                h('div', { style: { fontSize: 11.5, fontWeight: 600, color: T.fg } }, '对话模型'),
                h('div', { style: { fontSize: 10, color: T.fg3, marginTop: 3 } },
                  llmOn ? '已就绪' : '缺 key')),
              card('q3', false, () => goCat('advanced'),
                h('div', { style: { fontSize: 11.5, fontWeight: 600, color: T.fg } }, '高级'),
                h('div', { style: { fontSize: 10, color: T.fg3, marginTop: 3 } },
                  mock ? 'MOCK 开' : 'MOCK 关')),
              card('q4', false, () => goCat('storage'),
                h('div', { style: { fontSize: 11.5, fontWeight: 600, color: T.fg } }, '存储与备份'),
                h('div', { style: { fontSize: 10, color: T.fg3, marginTop: 3 } },
                  '位置 · 导出 · 导入'))),

            h(Sect, null, '免花钱模式'),
            mockBox())
        }

        if (cat === 'image') {
          return h('div', null,
            h(Sect, { right: h('span', { style: { fontSize: 10, color: T.fg3 } },
              cfgd + '/' + provs.length + ' 已配') }, '生图供应商'),
            h('div', {
              style: {
                display: 'grid', gap: 8,
                gridTemplateColumns: 'repeat(auto-fill, minmax(' + (wide ? 152 : 132) + 'px, 1fr))',
              },
            }, provs.map(provCard)),
            selPid && provs.includes(selPid) ? detail(selPid) : h('div', {
              style: { fontSize: 10.5, color: '#5c626b', marginTop: 10, lineHeight: 1.8 },
            }, '点卡片编辑 key / 模型 / 地址。'))
        }

        if (cat === 'chat') {
          const L = c.llm || {}
          return h('div', null,
            h(Sect, null, '对话模型'),
            h('div', {
              style: {
                display: 'grid', gap: 8,
                gridTemplateColumns: 'repeat(auto-fill, minmax(' + (wide ? 152 : 132) + 'px, 1fr))',
              },
            },
              card('llm', true, null,
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                  dot(!!L.key_set),
                  h('span', { style: { fontSize: 11.5, fontWeight: 600, color: T.fg } },
                    L.model || 'DeepSeek')),
                h('div', { style: { fontSize: 10, color: T.fg3, marginTop: 4 } },
                  L.key_set ? 'key 已配置' : '还没配 key'),
                h('div', { style: { marginTop: 6 } },
                  L.key_set ? h(Tag, { tone: 'ok' }, '就绪')
                            : h(Tag, { tone: 'warn' }, '缺 key')))),
            h('div', {
              style: { fontSize: 10.5, color: '#5c626b', marginTop: 10, lineHeight: 1.8 },
            }, '对话模型（首页那句输入用的）在独立 app 的设置页里填，插件里暂时只读。'))
        }

        if (cat === 'storage') return storageView()

        /* advanced */
        return h('div', null,
          h(Sect, null, '免花钱模式'),
          mockBox(),
          h('div', { style: { marginTop: 12 } }, envBox()),
          h(Sect, null, '配置位置'),
          h('div', {
            style: {
              padding: '10px 12px', borderRadius: T.r,
              border: '1px solid ' + T.line, background: T.card,
              fontSize: 10.5, color: T.fg3, lineHeight: 1.9,
              fontFamily: 'ui-monospace,monospace', wordBreak: 'break-all',
            },
          }, 'config/settings.json'),
          h('div', {
            style: { fontSize: 10, color: '#5c626b', marginTop: 6, lineHeight: 1.8 },
          }, 'key 是明文存的，这个文件不在 git 里 —— 但别把整个文件夹发给别人。'))
      }

      /* ---- 模型选择器（弹层）----
         三个动作：勾选（这只模型能不能用）、改分类（它是图/视频/音频/文本）、
         设默认（不指定时用哪个）。点「完成」才落盘。 */
      const modelPicker = () => {
        if (!pk) return null
        const r = reg[pk.pid] || {}
        const m = models[pk.pid] || {}
        const items = pk.items || []
        const cnt = { all: items.length }
        KIND_ORDER.forEach((k) => { cnt[k] = items.filter((it) => it.kind === k).length })
        const tabs = [['all', '全部']].concat(KIND_ORDER.map((k) => [k, KIND_LABEL[k]]))
        const q = String(pk.q || '').trim().toLowerCase()
        const shown = items.filter((it) =>
          (pk.tab === 'all' || it.kind === pk.tab)
          && (!q || it.id.toLowerCase().indexOf(q) >= 0))
        const pickedN = items.filter((it) => it.on).length

        /* 关键布局写**内联**，样式表只管装饰。
           理由：弹层能不能立起来（fixed / 撑满 / 底部按钮可见）是「功能」，
           不该押在一张可能没注入成功的样式表上 —— 上一版就是这么丢的「完成」按钮：
           样式没生效 → 没有 max-height 和滚动区 → 265 行全铺开，底部按钮在屏幕外。 */
        const node = h('div', {
          className: 'yh-mpk',
          style: {
            position: 'fixed', inset: 0, zIndex: 60, background: 'rgba(0,0,0,.72)',
            display: 'grid', placeItems: 'center', padding: 20, boxSizing: 'border-box',
          },
          onClick: (e) => { if (e.target === e.currentTarget) setPk(null) },
        },
          h('div', {
            className: 'box',
            style: {
              width: 'min(720px,94vw)', maxHeight: '84vh', display: 'flex',
              flexDirection: 'column', background: '#14161a',
              border: '1px solid rgba(255,255,255,.12)', borderRadius: 12,
              overflow: 'hidden', boxShadow: '0 20px 60px rgba(0,0,0,.7)',
            },
          },
            h('div', {
              className: 'hd',
              style: {
                display: 'flex', alignItems: 'center', gap: 8, padding: '11px 13px',
                borderBottom: '1px solid rgba(255,255,255,.08)', flex: '0 0 auto',
              },
            },
              h('b', null, '选择模型'),
              h('span', { style: { fontSize: 10.5, color: T.fg3 } }, esc(r.label || pk.pid)),
              h('span', { style: { flex: 1 } }),
              h(Btn, {
                kind: 'ghost', size: 'sm', disabled: !!m.loading, onClick: pkPull,
              }, m.loading ? '拉取中…' : '重新拉取')),

            h('div', {
              className: 'tabs',
              style: {
                display: 'flex', alignItems: 'center', gap: 4, padding: '8px 13px',
                overflow: 'auto', borderBottom: '1px solid rgba(255,255,255,.07)',
                flex: '0 0 auto',
              },
            },
              tabs.map(([id, label]) => h('div', {
                key: id,
                className: 'tab' + (pk.tab === id ? ' on' : ''),
                style: {
                  padding: '3px 9px', borderRadius: 11, fontSize: 10.5,
                  whiteSpace: 'nowrap', cursor: 'pointer', flex: '0 0 auto',
                  background: pk.tab === id ? 'rgba(77,159,255,.2)' : 'rgba(255,255,255,.05)',
                  color: pk.tab === id ? '#9cc8ff' : '#8b9199',
                  fontWeight: pk.tab === id ? 600 : 400,
                },
                onClick: () => setPk((k) => (!k ? k : { ...k, tab: id })),
              }, label + (cnt[id] ? ' ' + cnt[id] : ''))),
              h('span', { style: { flex: 1 } }),
              h('input', {
                className: 'srch', placeholder: '搜索模型名…', value: pk.q || '',
                onChange: (e) => {
                  const v = e.target.value
                  setPk((k) => (!k ? k : { ...k, q: v }))
                },
              })),

            m.error ? h('div', {
              style: { padding: '4px 13px', fontSize: 10, color: '#c98a2e', lineHeight: 1.7 },
            }, m.error) : null,

            items.length
              ? h('div', {
                className: 'bd',
                style: { flex: 1, overflow: 'auto', minHeight: 0, padding: '5px 0' },
              },
                shown.length ? shown.map((it) => {
                  const isDef = pk.model === it.id
                  return h('div', {
                    key: it.id, className: 'row', title: it.id,
                    style: {
                      display: 'flex', alignItems: 'center', gap: 8,
                      padding: '3px 13px', cursor: 'pointer',
                    },
                    onClick: () => pkToggle(it.id),
                  },
                    h('input', {
                      type: 'checkbox', checked: !!it.on, readOnly: true,
                      style: { pointerEvents: 'none', margin: 0, flex: '0 0 auto' },
                    }),
                    h('span', {
                      className: 'nm',
                      style: {
                        flex: 1, minWidth: 0, fontSize: 11.5, color: '#cfd4da',
                        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                      },
                    }, it.id),
                    // 价格：站点公开价目里查到才有，查不到是「—」
                    h('span', {
                      title: it.price === undefined
                        ? '这家没公开这个模型的价格'
                        : ((m.priceMeta || {}).currency === 'CNY' ? '人民币' : '美元') + ' / 次',
                      style: {
                        fontSize: 9.5, flex: '0 0 auto', minWidth: 46,
                        textAlign: 'right',
                        color: it.price === undefined ? '#4a5058' : '#9aa0a8',
                      },
                    }, priceText(it, m.priceMeta)),
                    h('select', {
                      className: 'kp', value: it.kind,
                      title: '这只模型属于哪一类（猜错了就改这里）',
                      style: {
                        font: 'inherit', fontSize: 10, padding: '1px 3px',
                        borderRadius: 5, background: 'rgba(255,255,255,.07)',
                        color: '#a9b0b9', border: '1px solid rgba(255,255,255,.1)',
                        cursor: 'pointer', flex: '0 0 auto',
                      },
                      onClick: (e) => e.stopPropagation(),
                      onChange: (e) => pkKind(it.id, e.target.value),
                    }, KIND_ORDER.map((k) =>
                      h('option', { key: k, value: k }, KIND_LABEL[k]))),
                    (it.on && it.kind === 'image')
                      ? h('button', {
                        className: 'df' + (isDef ? ' on' : ''),
                        title: '设为默认模型（卡片不指定时用它）',
                        style: {
                          font: 'inherit', fontSize: 10, padding: '1px 7px',
                          borderRadius: 9, cursor: 'pointer', flex: '0 0 auto',
                          background: isDef ? 'rgba(242,185,84,.18)' : 'transparent',
                          color: isDef ? '#f2b954' : '#6f757d',
                          border: '1px solid ' + (isDef
                            ? 'rgba(242,185,84,.45)' : 'rgba(255,255,255,.12)'),
                        },
                        onClick: (e) => { e.stopPropagation(); pkDefault(it.id) },
                      }, isDef ? '默认' : '设为默认')
                      : h('span', { style: { width: 52, flex: '0 0 auto' } }))
                }) : h('div', { className: 'emp' }, '这个分类下没有模型'),
              )
              : h('div', {
                className: 'emp',
                style: {
                  flex: 1, display: 'grid', placeItems: 'center', padding: 26,
                  textAlign: 'center', fontSize: 11, color: '#5c626b', lineHeight: 1.9,
                },
              },
                m.loading ? '正在拉取…' : '还没拿到模型清单。',
                h('br'),
                m.loading ? '' : '点右上「重新拉取」再试一次；',
                h('br'),
                m.loading ? '' : '这家不开放列表接口时会退回内置清单。'),

            h('div', {
              className: 'ft',
              style: {
                display: 'flex', alignItems: 'center', gap: 8, padding: '10px 13px',
                borderTop: '1px solid rgba(255,255,255,.08)', flex: '0 0 auto',
              },
            },
              h('span', { style: { fontSize: 10.5, color: T.fg3 } },
                '已勾选 ' + pickedN + ' 个'),
              h('span', { style: { flex: 1 } }),
              h(Btn, {
                kind: 'ghost', size: 'sm',
                onClick: () => setPk(null),
              }, '取消'),
              h(Btn, {
                kind: 'primary', size: 'sm', disabled: saving === 'models',
                onClick: pkSave,
              }, saving === 'models' ? '保存中…' : '完成'))))

        /* 挂到 document.body：设置页在右侧栏里，容器有自己的定位/裁剪上下文，
           直接 fixed 会被它限制（画布那边踩过同样的坑，见文件头注释）。
           没有 portal 就退回原地渲染 —— 内联布局已经保证它是能用的弹层。 */
        return (createPortal && typeof document !== 'undefined' && document.body)
          ? createPortal(node, document.body)
          : node
      }

      /* ---- 布局 ---- */
      const menuItem = (m) => {
        const on = cat === m.id
        return h('div', {
          key: m.id, onClick: () => goCat(m.id),
          style: {
            display: 'flex', alignItems: 'center', gap: 6,
            padding: '6px 9px', borderRadius: 6, marginBottom: 2, cursor: 'pointer',
            background: on ? 'rgba(77,159,255,.14)' : 'transparent',
            color: on ? '#9cc8ff' : T.fg2,
            fontSize: 11.5, fontWeight: on ? 600 : 400,
            whiteSpace: 'nowrap', overflow: 'hidden',
          },
        },
          h('span', { style: { flex: 1, minWidth: 0 } }, m.label),
          m.n ? h('span', { style: { fontSize: 9.5, color: T.fg3 } }, m.n) : null)
      }

      const siteItem = (pid) => {
        const p = (c.providers || {})[pid] || {}
        const r = reg[pid] || {}
        const on = cat === 'image' && selPid === pid
        return h('div', {
          key: 's-' + pid, onClick: () => openProvider(pid),
          title: (r.label || pid) + (p.key_set ? '（已配 key）' : '（缺 key）'),
          style: {
            display: 'flex', alignItems: 'center', gap: 6,
            padding: '5px 9px', borderRadius: 6, marginBottom: 1, cursor: 'pointer',
            background: on ? 'rgba(255,255,255,.06)' : 'transparent',
            color: on ? T.fg : T.fg3, fontSize: 10.5,
            whiteSpace: 'nowrap', overflow: 'hidden',
          },
        },
          dot(!!p.key_set),
          h('span', {
            style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' },
          }, esc(r.label || pid)))
      }

      const clearKeyDialog = () => (askClear ? h(ConfirmDialog, {
        title: '清掉已保存的 key？',
        message: '清掉「' + askClear.pid + '」已保存的 key？',
        okText: '清掉',
        danger: true,
        busy: askClear.busy,
        error: askClear.error,
        onOk: doClearKey,
        onCancel: () => { if (!askClear.busy) setAskClear(null) },
      }) : null)

      const topBar = h('div', {
        style: {
          display: 'flex', alignItems: 'center', gap: 8, padding: '10px 11px 9px',
          borderBottom: '1px solid ' + T.line, flex: '0 0 auto',
        },
      },
        h(Btn, { kind: 'ghost', size: 'sm', onClick: props.onBack }, '‹ 项目'),
        h('span', { style: { fontSize: 13, fontWeight: 600, color: T.fg } }, '设置'),
        h('span', { style: { flex: 1 } }),
        h(Btn, { kind: 'ghost', size: 'sm', title: '重新读取', onClick: load }, '↻'))

      /* 注意：接可变参数。之前只接一个 inner，窄屏分支传了 chips + content 两块，
         第二块被静默丢掉 —— 页面只剩分类条，内容区空白。 */
      const bodyWrap = (...parts) => h('div', { className: 'yh-wrap', ref: wrapRef },
        topBar,
        err ? h('div', {
          style: {
            margin: '8px 11px 0', padding: '8px 11px', borderRadius: T.r2,
            fontSize: 11.5, lineHeight: 1.7, wordBreak: 'break-word',
            background: 'rgba(242,84,91,.1)',
            border: '1px solid rgba(242,84,91,.32)', color: '#ff9ca1',
          },
        }, err) : null,
        ...parts)

      if (!c) return h(Boundary, null, bodyWrap(
        h('div', { style: { padding: 30, textAlign: 'center', fontSize: 12, color: T.fg3 } },
          '读取中…')))

      /* 宽：左菜单 + 右内容；窄：顶部分类条 + 内容 */
      if (wide) {
        const label = (txt) => h('div', {
          style: { fontSize: 9.5, color: '#5c626b', letterSpacing: '.08em',
                   padding: '2px 9px 6px' },
        }, txt)

        const leftMenu = h('div', {
          style: {
            width: 118, flex: '0 0 auto', padding: '9px 8px',
            borderRight: '1px solid ' + T.line, overflow: 'auto',
          },
        },
          label('分类'),
          MENU.map(menuItem),
          h('div', { style: { height: 1, background: T.line, margin: '9px 9px 8px' } }),
          label('站点'),
          provs.map(siteItem))

        const rightPane = h('div', {
          style: { flex: 1, minWidth: 0, overflow: 'auto', padding: '10px 11px' },
        }, content())

        const row = h('div', {
          style: { flex: 1, display: 'flex', minHeight: 0 },
        }, leftMenu, rightPane)

        return h(Boundary, null, bodyWrap(row, modelPicker(), storageDialog(), clearKeyDialog()))
      }

      return h(Boundary, null, bodyWrap(
        h('div', {
          style: {
            display: 'flex', gap: 4, padding: '8px 10px', overflow: 'auto',
            borderBottom: '1px solid ' + T.line, flex: '0 0 auto',
          },
        },
          MENU.map((m) => {
            const on = cat === m.id
            return h('div', {
              key: m.id, onClick: () => goCat(m.id),
              style: {
                padding: '4px 9px', borderRadius: 12, cursor: 'pointer', whiteSpace: 'nowrap',
                fontSize: 11, flex: '0 0 auto',
                background: on ? 'rgba(77,159,255,.18)' : 'rgba(255,255,255,.05)',
                color: on ? '#9cc8ff' : T.fg2,
                fontWeight: on ? 600 : 400,
              },
            }, m.label + (m.n ? ' ' + m.n : ''))
          })),
        h('div', { style: { flex: 1, overflow: 'auto', padding: '10px 11px' } }, content()),
        modelPicker(), storageDialog(), clearKeyDialog()))
    }
