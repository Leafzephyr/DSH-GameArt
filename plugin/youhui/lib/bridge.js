/**
 * Python 后端桥
 *
 * 接口只有两条 —— 调用方只说「做什么」，不说「哪个脚本」：
 *
 *   call(op, payload, opts)   短操作（几十毫秒）。走常驻进程，约 5ms 一次。
 *   generate(payload, opts)   长操作（几十秒到几分钟）。独立进程，不堵短操作。
 *
 * 藏在里面的实现细节：
 *   · 常驻 worker 的启动、握手、按 id 匹配响应、超时、崩溃后重建
 *   · op 白名单来自 worker 自报（studio.py 的 OPS 是唯一真相），
 *     这里不再手抄一份清单 —— 抄两份必然分叉
 *   · 断行协议：一行一个 JSON（JSON 不含裸换行，base64 也没有）
 *
 * 刻意不做的事：
 *   · 崩溃后不自动重试已发出的请求。addGenCard / projectAddNode 不是幂等的，
 *     重试会多出节点 —— 那是用户看得见的破坏，比报错严重。
 *   · 长任务不和短操作共用一个进程。否则一个两分钟的生图会把画布所有操作堵死。
 */
import { spawn } from 'node:child_process'
import { join } from 'node:path'

const DEFAULT_TIMEOUT = 120000
const MAX_LINE = 64 * 1024 * 1024   // 单行上限，防协议错位导致内存涨爆

export function makeBridge({ dir, python, log }) {
  const py = () => (typeof python === 'function' ? python() : python) || 'python'
  const warn = (m) => { try { log && log(m) } catch { /* 忽略 */ } }

  /** 常驻 worker 的状态。null = 没起或已死。 */
  let warm = null
  let readyPromise = null
  let seq = 0
  let disposed = false

  const pending = new Map()   // id -> {resolve, reject, timer}

  function failAll(reason) {
    for (const [, p] of pending) {
      clearTimeout(p.timer)
      p.reject(new Error(reason))
    }
    pending.clear()
  }

  function startWarm() {
    const child = spawn(py(), [join(dir, 'worker.py')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
    })
    const st = { child, ops: new Set(), buf: '', alive: true }
    warm = st

    let stderr = ''
    child.stderr.on('data', (b) => {
      stderr = (stderr + b.toString('utf-8')).slice(-2000)
    })

    child.stdout.on('data', (b) => {
      st.buf += b.toString('utf-8')
      if (st.buf.length > MAX_LINE) {
        st.buf = ''
        failAll('worker 响应超长，已断开')
        try { child.kill() } catch { /* 忽略 */ }
        return
      }
      let i
      while ((i = st.buf.indexOf('\n')) >= 0) {
        const line = st.buf.slice(0, i)
        st.buf = st.buf.slice(i + 1)
        if (!line.trim()) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.ready) {
          st.ops = new Set(msg.ops || [])
          continue
        }
        const p = pending.get(msg._id)
        if (!p) continue          // 没有对应请求（例如超时后迟到的响应）
        pending.delete(msg._id)
        clearTimeout(p.timer)
        p.resolve(msg)
      }
    })

    child.on('error', (e) => {
      st.alive = false
      if (warm === st) warm = null
      failAll('worker 启动失败：' + e.message)
    })

    child.on('exit', (code) => {
      st.alive = false
      if (warm === st) warm = null
      // 进程没了，在途请求不可能再有结果 —— 直接失败，不重试
      failAll('worker 已退出（code=' + code + '）'
        + (stderr ? '\n' + stderr.slice(-500) : ''))
    })

    st.waitReady = new Promise((resolve, reject) => {
      const t = setInterval(() => {
        if (!st.alive) { clearInterval(t); reject(new Error('worker 未就绪')) }
        else if (st.ops.size) { clearInterval(t); resolve() }
      }, 10)
      setTimeout(() => { clearInterval(t); reject(new Error('worker 就绪超时')) }, 15000)
    })

    return st
  }

  async function ensureWarm() {
    if (disposed) throw new Error('bridge 已释放')
    if (warm && warm.alive) {
      if (warm.ops.size) return warm
      await warm.waitReady
      return warm
    }
    if (!readyPromise) {
      const st = startWarm()
      readyPromise = st.waitReady
        .catch((e) => { readyPromise = null; throw e })
        .then(() => { readyPromise = null })
    }
    await readyPromise
    return warm
  }

  /** 短操作。op 必须是 worker 自报的操作之一。 */
  async function call(op, payload = {}, opts = {}) {
    const st = await ensureWarm()
    if (!st.ops.has(op)) {
      return { ok: false, error: `不认识 op=${op}`, available: [...st.ops].sort() }
    }
    const id = 'r' + (++seq)
    const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT
    const body = JSON.stringify({ ...payload, _id: id, op }) + '\n'

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        // 超时不杀进程：可能是这个请求太大，杀进程会连累其他在途请求
        resolve({ ok: false, error: `超时（${timeoutMs}ms）：${op}` })
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      try {
        st.child.stdin.write(body)
      } catch (e) {
        pending.delete(id)
        clearTimeout(timer)
        resolve({ ok: false, error: '写入 worker 失败：' + (e?.message || e) })
      }
    })
  }

  /**
   * 长操作：生图。独立进程，跑完就退。
   *
   * 为什么不复用常驻 worker：生图要几十秒到几分钟。
   * 如果在同一个进程里跑，期间画布的每次读图、每次保存都会排在它后面 ——
   * 用户会看到"点生成之后整个画布冻住"。
   */
  function generate(payload = {}, opts = {}) {
    return new Promise((resolve) => {
      // 长任务脚本默认是生图 generate_once.py；其它长任务（例如 idle_once.py）可指定
      const child = spawn(py(), [join(dir, opts.script || 'generate_once.py')], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      })
      let out = ''
      let err = ''
      let done = false
      const timeoutMs = opts.timeoutMs || 900000

      const finish = (v) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(v)
      }

      const timer = setTimeout(() => {
        try { child.kill() } catch { /* 忽略 */ }
        finish({ ok: false, error: `生成超时（${timeoutMs}ms）` })
      }, timeoutMs)

      child.stdout.on('data', (b) => { out += b.toString('utf-8') })
      child.stderr.on('data', (b) => { err = (err + b.toString('utf-8')).slice(-4000) })
      child.on('error', (e) => finish({
        ok: false, error: '启动 Python 失败：' + e.message,
        hint: '确认 python 在 PATH 里，或在插件配置里填 pythonPath',
      }))
      child.on('close', (code) => {
        const line = out.trim().split('\n').filter(Boolean).pop() || ''
        if (!line) {
          finish({ ok: false, error: `Python 没有输出（退出码 ${code}）`,
                   stderr: err.slice(-1200) })
          return
        }
        try { finish(JSON.parse(line)) }
        catch {
          finish({ ok: false, error: 'Python 输出不是 JSON',
                   stdout: line.slice(0, 800), stderr: err.slice(-400) })
        }
      })
      try { child.stdin.end(JSON.stringify(payload), 'utf-8') }
      catch (e) { finish({ ok: false, error: '写入 stdin 失败：' + e.message }) }
    })
  }

  function dispose() {
    disposed = true
    failAll('bridge 已释放')
    if (warm && warm.child) {
      try { warm.child.kill() } catch { /* 忽略 */ }
    }
    warm = null
  }

  return { call, generate, dispose, _state: () => ({ warm: !!warm, ops: warm ? [...warm.ops] : [] }) }
}
