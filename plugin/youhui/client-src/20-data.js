/* 20 · RPC 封装与数据 hook（call / useYouhui / useThumbs）。 */
    /* ---------- 数据 ---------- */
    function useYouhui(rpc) {
      const [recipes, setRecipes] = useState(null)
      const [files, setFiles] = useState(null)
      const [err, setErr] = useState('')

      const load = useCallback(async () => {
        if (!rpc) return
        setErr('')
        try {
          const [r, g] = await Promise.all([
            call(rpc, 'recipes', {}),
            call(rpc, 'generated', {}),
          ])
          setRecipes(r?.recipes || [])
          setFiles(g?.files || [])
        } catch (e) {
          setErr(String(e?.message || e))
        }
      }, [rpc])

      useEffect(() => { load() }, [load])

      // 成功提示自己消失，不用记着点掉
      useEffect(() => {
        if (!note) return
        const t = setTimeout(() => setNote(''), 2600)
        return () => clearTimeout(t)
      }, [note])
      return { recipes, files, err, reload: load }
    }

    /* 图片走 RPC 读字节，避免猜静态路由 */
    function useThumbs(rpc, files) {
      const [srcs, setSrcs] = useState({})
      useEffect(() => {
        if (!rpc || !files || !files.length) return
        let alive = true
        ;(async () => {
          const next = {}
          for (const f of files.slice(0, 80)) {
            try {
              const v = await call(rpc, 'image', { path: f.path })
              if (!alive) return
              if (v?.dataBase64) {
                next[f.path] = `data:${v.mediaType || 'image/png'};base64,${v.dataBase64}`
              }
            } catch { /* 单张失败不影响其他 */ }
          }
          if (alive) setSrcs(next)
        })()
        return () => { alive = false }
      }, [rpc, files && files.map(f => f.path).join('|')])
      return srcs
    }

