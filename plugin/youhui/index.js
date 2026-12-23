/**
 * 游绘 · 游戏美术工作台（DSH 插件版）· 宿主半边
 *
 * 设计：不在 Node 里重写配方/生图逻辑，而是 spawn Python 复用 src/ 里
 * 已经跑通、对过账的代码。插件这一层只做三件事：
 *   1. 把能力注册成 DSH 工具（模型能调）
 *   2. 提供 RPC（前端画布能读数据）
 *   3. 管好子进程和错误
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { existsSync, mkdirSync } from 'node:fs'

export const name = 'dsh-youhui'

export const inject = ['tools']

/**
 * 配置 schema —— 声明了它，插件详情页才会出现可填的表单。
 * 标签/说明写在各字段的 .description() 上，那是 DSH 真正读的地方。
 */
export const Config = z.object({
  projectRoot: z.string().default('')
    .description('项目目录（放 data/、assets/、config/）。留空则自动选：'
      + '从仓库目录装的用仓库根，从 npm 装的用 ~/.dsh/youhui。'),
  pythonPath: z.string().default('')
    .description('Python 解释器。留空用 PATH 里的 python；提示启动失败时填绝对路径。'),
  defaultMock: z.boolean().default(false)
    .description('默认走 MOCK：只出本地占位图，不联网、不花钱。调试用。'),
})

const HERE = dirname(fileURLToPath(import.meta.url))
const RPC_CHANNEL = '/youhui'

/** output.render 必须返回内容块数组，不能直接返回字符串。
    （返回字符串会报 content.some is not a function） */
function textContent(text) {
  return [{ type: 'text', text: String(text) }]
}

/**
 * 扩展名 → MIME。
 *
 * 只用于把本地文件发给浏览器播放/预览，不做内容嗅探 ——
 * 这些文件都是用户自己导入到 assets/ 的，扩展名就是他给的。
 */
const MIME_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
  '.tif': 'image/tiff', '.tiff': 'image/tiff', '.avif': 'image/avif',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.pdf': 'application/pdf', '.zip': 'application/zip',
  '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json',
}

function mimeOf(path) {
  const p = String(path || '').toLowerCase()
  const ext = p.slice(p.lastIndexOf('.'))
  return MIME_BY_EXT[ext] || 'application/octet-stream'
}

/* 后端桥：调用方只说「做什么」，不说「哪个脚本」。
   路由、常驻进程、协议、崩溃恢复都在 lib/bridge.js 里。
   op 清单由 worker 自报（studio.py 的 OPS 是唯一真相），这里不再手抄。 */
import { makeBridge } from './lib/bridge.js'

/**
 * 默认项目目录。
 *
 * 两种安装方式，数据该放的地方不一样：
 *   ① 从仓库目录装（`link:<repo>/plugin/youhui`）—— 往上两级就是仓库根，
 *      src/、assets/ 都在那儿，用户就是想让数据待在仓库里。
 *   ② 从 npm 装（`node_modules/dsh-youhui`）—— **不能**往上两级，
 *      那是 node_modules，写进去等于往别人的依赖树里扔数据，升级时还会没。
 *      这时候放 `~/.dsh/youhui`，干净、可备份、升级不丢。
 *
 * 判据用"这一层像不像一个项目根"，而不是"插件从哪装的" ——
 * 后者要看包管理器，前者只要看目录里有什么。
 */
function defaultRoot() {
  const up2 = resolve(HERE, '..', '..')
  if (existsSync(join(up2, 'src')) || existsSync(join(up2, 'assets'))) return up2

  const home = process.env.USERPROFILE || process.env.HOME || up2
  return join(home, '.dsh', 'youhui')
}

/** 数据目录第一次用的时候要存在，不然每个 op 都会报"目录不存在" */
function ensureRoot(dir) {
  for (const d of ['data/projects', 'assets/generated', 'assets/library',
                   'assets/thumbs', 'config']) {
    try { mkdirSync(join(dir, ...d.split('/')), { recursive: true }) } catch { /* 只读环境就算了 */ }
  }
  return dir
}

/** 读一个配置字段，兼容 schemastery 的 .get() 形态和普通值 */
function cfgValue(config, key, fallback) {
  const v = config?.[key]
  if (v && typeof v === 'object' && typeof v.get === 'function') {
    try { return v.get() ?? fallback } catch { return fallback }
  }
  return v === undefined ? fallback : v
}

function resolveRoot(config) {
  const raw = String(cfgValue(config, 'projectRoot', '') || '').trim()
  if (raw) return ensureRoot(isAbsolute(raw) ? raw : resolve(raw))
  return ensureRoot(defaultRoot())
}

function resolvePython(config) {
  const p = String(cfgValue(config, 'pythonPath', '') || '').trim()
  return p || process.env.YOUHUI_PYTHON || 'python'
}

// ----------------------------------------------------------------------

function makeRecipesTool(ctx, getRoot, bridge) {
  return defineTool({
    name: 'youhui_recipes',
    description:
      '列出游绘里的「风格码」（配方）。每个风格码 = 一组生成参数 + 一套提示词模板，'
      + '下面挂着若干预设（具体形象）。生成前先用它确认 recipe / preset 的真实名字。',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => {
        if (!value?.ok) return textContent(`读取失败：${value?.error || '未知错误'}`)
        const rows = value.recipes || []
        const lines = rows.map((r) =>
          `${r.id}  ${r.name}${r.presets?.length ? `  预设: ${r.presets.join(', ')}` : ''}`)
        return textContent(`游绘：${rows.length} 个风格码\n${lines.join('\n')}`)
      },
    },
    async execute() {
      const r = await bridge.call('recipes', { project_root: getRoot() })
      if (!r.ok) return { ok: false, error: r.error, hint: r.hint, recipes: [] }
      return { ok: true, recipes: r.recipes }
    },
  })
}

function makeProjectsTool(ctx, getRoot, bridge) {
  return defineTool({
    name: 'youhui_projects',
    description:
      '列出游绘里有哪些项目。生成图之前用它确认 project 的真实 id —— '
      + 'youhui_generate 的 project 参数要用这里的 id，不是项目名。',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => {
        if (!value?.ok) return textContent(`读取失败：${value?.error || '未知错误'}`)
        const rows = value.projects || []
        const lines = rows.map((p) =>
          `${p.id}  ${p.name}  ${p.nodeCount} 个东西${p.updated ? `  ${p.updated}` : ''}`)
        return textContent(`游绘：${rows.length} 个项目\n${lines.join('\n')}`)
      },
    },
    async execute() {
      const r = await bridge.call('projects', { project_root: getRoot() })
      if (!r.ok) return { ok: false, error: r.error, projects: [] }
      return {
        ok: true,
        projects: (r.projects || []).map((p) => ({
          id: p.id, name: p.name, nodeCount: p.nodeCount, updated: p.updated,
        })),
      }
    },
  })
}

function makeGenerateTool(ctx, getRoot, bridge, mockDefault) {
  return defineTool({
    name: 'youhui_generate',
    description:
      '用游绘的风格码生成图，并放进指定项目的画布。'
      + '选一个 recipe（风格码）+ preset（画谁），可用 slots 覆盖提示词里的个别槽位、'
      + '用 params 覆盖生成参数（如 ar）。'
      + 'project 决定图进哪个项目；不传就只生成不进画布。'
      + 'mock 为 true 时不联网、不花钱，只出占位图（用于测试链路）。',
    parameters: {
      recipe: {
        type: 'string',
        description: '风格码 id，先用 youhui_recipes 查',
      },
      project: {
        type: 'string',
        description: '项目 id —— 生成的图会放进这个项目的画布。'
          + '用 youhui_projects 查有哪些项目。不传则只出图不进画布',
      },
      stage: {
        type: 'string',
        description: '放进哪个分组：draft（草图区）/ refine（待优化）/ done（完成区）。'
          + '默认 draft',
        enum: ['draft', 'refine', 'done'],
      },
      preset: {
        type: 'string',
        description: '预设名（画谁）。省略则用该风格码的第一个预设',
      },
      slots: {
        type: 'object',
        description: '要覆盖的槽位，例如 {"face":"frost-covered skin"}。'
          + '只写要改的，其余沿用预设',
        additionalProperties: true,
      },
      params: {
        type: 'object',
        description: '要覆盖的生成参数，例如 {"ar":"16:9"}',
        additionalProperties: true,
      },
      mock: {
        type: 'boolean',
        description: 'true = 本地占位图，不联网不花钱。改代码后自测用这个',
        default: false,
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => {
        if (!value?.ok) {
          return textContent(`生成失败：${value?.error || '未知错误'}`
            + (value?.hint ? `\n${value.hint}` : '')
            + (value?.available?.length ? `\n可用风格码: ${value.available.join(', ')}` : ''))
        }
        const n = value.files?.length ?? 0
        const added = value.nodes?.length ?? 0
        const head = `游绘 · ${value.recipe} / ${value.preset} · ${n} 张 · ${value.size}`
          + (value.mock ? ' · MOCK（没花真钱）' : '')
          + (added ? `\n已放进画布 ${added} 个（${value.stage || 'draft'}）` : '\n（没指定 project，只出图没进画布）')
        const paths = (value.files || []).map((f) => `- ${f}`).join('\n')
        return textContent(`${head}\n${paths}`)
      },
    },
    async execute(args) {
      const payload = {
        project_root: getRoot(),
        recipe: args.recipe,
        preset: args.preset || '',
        slots: args.slots || {},
        params: args.params || {},
        project: args.project || '',
        stage: args.stage || 'draft',
      }
      // 不带 mock = 跟随设置页开关；明确 true/false 才覆盖。
      if (args.mock === true || (args.mock === undefined && mockDefault())) {
        payload.mock = true
      } else if (args.mock === false) {
        payload.mock = false
      }
      const r = await bridge.generate(payload, { timeoutMs: 600000 })

      if (!r.ok) {
        return { ok: false, error: r.error, hint: r.hint,
                 available: r.available, stderr: r.stderr, files: [] }
      }
      return {
        ok: true,
        files: r.files,
        project: r.project || null,
        stage: args.stage || 'draft',
        nodes: r.nodes || [],
        prompt: r.prompt,
        promptLength: r.promptLength,
        size: r.size,
        recipe: r.recipe,
        preset: r.preset,
        model: r.model,
        elapsedSec: r.elapsed,
        mock: r.mock,
        slots: r.slots,
      }
    },
  })
}

// ----------------------------------------------------------------------

const LOG = join(HERE, 'debug.log')
async function log(msg) {
  try {
    const { appendFile } = await import('node:fs/promises')
    await appendFile(LOG, `${new Date().toISOString()} ${msg}\n`)
  } catch {}
}

function registerRpc(ctx, getRoot, bridge) {
  // 不用 connection.rpc.handle —— 它在当前 DSH 版本会抛
  // "cannot get property webServer without inject"（它取的是 connection 自己的 ctx，
  // 那个 ctx 没声明 webServer）。改为直接在 webServer 上挂路由，自己实现 RPC 协议。
  ctx.inject(['webServer'], (scoped) => {
    const server = scoped.get('webServer')
    if (!server || typeof server.register !== 'function') {
      return
    }

    const readBody = (req) => new Promise((ok, fail) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        try { ok(JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}')) }
        catch (e) { fail(e) }
      })
      req.on('error', fail)
    })

    const handleOne = async (endpoint, payload) => {
      try {
        if (endpoint === 'image') {
          const raw = payload?.path
          if (typeof raw !== 'string' || !raw) {
            return { ok: false, error: 'payload.path 必须是非空字符串' }
          }
          const root = getRoot()
          const abs = isAbsolute(raw) ? raw : resolve(root, raw)
          // 画布要显示三类图：生成的、导入的（参考图通常在这）、案例缩略图。
          // 只放 generated 的话，参考图节点永远是一片空白 —— 用户会以为图丢了。
          const allowed = ['generated', 'library', 'thumbs'].map((d) =>
            resolve(root, 'assets', d) + sep)
          const target = resolve(abs)
          if (!allowed.some((d) => target.startsWith(d) || target === d.slice(0, -1))) {
            return { ok: false, error: '只能读 assets/{generated,library,thumbs} 下的图' }
          }
          const { readFile } = await import('node:fs/promises')
          const data = await readFile(abs)
          return { ok: true, mediaType: mimeOf(abs), dataBase64: data.toString('base64') }
        }

        /* 视频 / 音频 / 其它文件也要能取字节（双击预览用）。

           为什么不复用上面那个 image 分支：它的 MIME 只认三种图片，
           视频会以 image/png 发出去 —— 浏览器直接不认。
           也不做 GET 流式端点：那要处理 Range、缓存、前缀，
           而本地 loopback 传一次 base64 已经够快（几十 MB 是零点几秒）。 */
        if (endpoint === 'media') {
          const raw = payload?.path
          if (typeof raw !== 'string' || !raw) {
            return { ok: false, error: 'payload.path 必须是非空字符串' }
          }
          const root = getRoot()
          const abs = isAbsolute(raw) ? raw : resolve(root, raw)
          const allowed = ['generated', 'library', 'thumbs'].map((d) =>
            resolve(root, 'assets', d) + sep)
          const target = resolve(abs)
          if (!allowed.some((d) => target.startsWith(d) || target === d.slice(0, -1))) {
            return { ok: false, error: '只能读 assets/{generated,library,thumbs} 下的文件' }
          }
          const { stat, readFile } = await import('node:fs/promises')
          const st = await stat(abs)
          // 上限 400MB：再大就不该走"读进内存转 base64"这条路了
          if (st.size > 400 * 1024 * 1024) {
            return { ok: false, error: `文件太大（${Math.round(st.size / 1048576)}MB），上限 400MB` }
          }
          const data = await readFile(abs)
          return { ok: true, mediaType: mimeOf(abs), bytes: st.size,
                   dataBase64: data.toString('base64') }
        }

        // 画布轮询用：只读文件 mtime + 节点数，不 spawn Python（~1ms）
        if (endpoint === 'projectStat') {
          const pid = String(payload?.pid || '')
          if (!/^[\w-]+$/.test(pid)) {
            return { ok: false, error: 'pid 不合法' }
          }
          const { stat, readFile } = await import('node:fs/promises')
          const file = join(getRoot(), 'data', 'projects', `${pid}.json`)
          try {
            const st = await stat(file)
            let nodeCount = 0
            try {
              const d = JSON.parse(await readFile(file, 'utf-8'))
              nodeCount = (d.nodes || []).length
            } catch {}
            return { ok: true, mtime: st.mtimeMs, nodeCount }
          } catch {
            return { ok: true, mtime: 0, nodeCount: 0, missing: true }
          }
        }

        // 画布上点「生成」：先把卡片 + 连进来的图摊成参数，再真跑一次。
        // 两步分开是因为参考图的顺序只存在后端（边的插入顺序）。
        if (endpoint === 'genRun') {
          const pid = String(payload?.pid || '')
          const nodeId = String(payload?.nodeId || '')
          if (!pid || !nodeId) {
            return { ok: false, error: 'genRun 需要 pid 和 nodeId' }
          }
          const prep = await bridge.call('genPrep', {
            project_root: getRoot(),
            pid, node_id: nodeId, mock: payload?.mock === true,
          })

          // 没连参考图 = 纯文生图。genPrep 会回 ok:false + noRefs，
          // 那不是错误，是「可以跑，只是没有参考图」。
          if (!prep?.ok && !prep?.noRefs) {
            return prep || { ok: false, error: '准备失败' }
          }
          const genPayload = {
            project_root: getRoot(),
            prompt: prep.prompt,
            refs: prep.refs || [],
            project: prep.project,
            genNode: prep.genNode,
            stage: prep.stage || 'draft',
            model: prep.model || '',
            provider: prep.provider || '',
            size: prep.size || '',
            resolution: prep.resolution || '',
            n: prep.n || 1,
          }
          // 只有明确要求时才带 mock —— 不带 = 跟随设置页那个开关。
          if (typeof payload?.mock === 'boolean') genPayload.mock = payload.mock
          return await bridge.generate(genPayload, { timeoutMs: 900000 })
        }

        // 其余端点全部交给桥。它自己知道哪些 op 存在 ——
        // 不存在的会返回 ok:false 并附上可用清单。
        const payload2 = (payload && typeof payload === 'object') ? payload : {}
        return await bridge.call(endpoint, { project_root: getRoot(), ...payload2 })
      } catch (e) {
        return { ok: false, error: `${e?.name || 'Error'}: ${e?.message || e}` }
      }
    }

    const route = {
      kind: 'prefix',
      path: RPC_CHANNEL,
      handler: async (req, res) => {
        // 只接受 POST
        if (req.method !== 'POST') {
          res.writeHead(405, { 'content-type': 'text/plain' })
          res.end('method not allowed')
          return
        }
        let msg
        try { msg = await readBody(req) }
        catch {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'bad json' }))
          return
        }
        const rpcId = msg?.rpcId
        const endpoint = String(msg?.method || '')
        const data = await handleOne(endpoint, msg?.payload)
        // 响应信封（从 dsh-client-connection 的 parseConnectionResponse 读出来的）：
        //   { type:'server-response', rpcId, result: { ok:true, value } }
        //   { type:'server-response', rpcId, result: { ok:false, error:{message} } }
        const result = data && data.ok === false
          ? { ok: false, error: { code: 'internal',
                                  message: String(data.error || '未知错误'),
                                  details: {} } }
          : { ok: true, value: data }
        const body = JSON.stringify({ type: 'server-response', rpcId, result })
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'cache-control': 'no-store',
        })
        res.end(body)
      },
    }

    try {
      scoped.effect(() => server.register(route), 'youhui rpc route')
    } catch (e) {
      log('webServer.register failed: ' + (e?.message || e)).catch(() => {})
    }
  })
}

// ----------------------------------------------------------------------

export function apply(ctx, config) {
  const getRoot = () => resolveRoot(config)
  const getPython = () => resolvePython(config)
  const mockDefault = () => cfgValue(config, 'defaultMock', false) === true

  /* 一个桥实例服务所有调用方：工具、RPC 路由。
     python 传函数而不是字符串 —— 用户在设置里改了 pythonPath 之后，
     下一次冷启动就该用新路径，而不是沿用插件启动时读到的老值。 */
  const bridge = makeBridge({
    dir: join(HERE, 'lib'),
    python: getPython,
    log: (m) => ctx.logger?.warn?.('[游绘] ' + m),
  })
  // 插件卸载/重载时必须回收子进程，否则会留一堆僵尸 python
  try {
    ctx.effect(() => () => bridge.dispose(), 'youhui: python bridge')
  } catch { /* 没有 effect 服务就靠进程退出 */ }

  ctx.tools.register(makeRecipesTool(ctx, getRoot, bridge))
  ctx.tools.register(makeProjectsTool(ctx, getRoot, bridge))
  ctx.tools.register(makeGenerateTool(ctx, getRoot, bridge, mockDefault))
  registerRpc(ctx, getRoot, bridge)

  ctx.logger?.info?.(`[游绘] 项目目录 ${getRoot()} · python ${getPython()}`)
}
