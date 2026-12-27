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
import {
  existsSync, mkdirSync, writeFileSync, appendFileSync, statSync, unlinkSync,
  readFileSync, renameSync,
} from 'node:fs'
import { spawn } from 'node:child_process'
import {
  anchorOf, readPointer, writePointer, pickRoot, changeStorage, expandHome,
} from './lib/storage.js'
import { mountRegistry, acquireMount, releaseMount } from './lib/mount-lease.js'

export const name = 'dsh-youhui'

export const inject = ['tools']

/**
 * 配置 schema —— 声明了它，插件详情页才会出现可填的表单。
 * 标签/说明写在各字段的 .description() 上，那是 DSH 真正读的地方。
 */
export const Config = z.object({
  projectRoot: z.string().default('')
    .description('存储位置（放 data/、assets/、config/、recipes/）。'
      + '留空 = 自动：默认在 ~/.dsh/youhui（独立目录），'
      + '也可以在游绘 设置 → 存储 里改。填了这里就以这里为准。'),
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

/* ── 存储位置（数据根）──

   数据应该在用户自己的独立文件夹里，跟代码在哪无关（详见 lib/storage.js）。
   优先级：插件配置 projectRoot > 指针文件（设置页写的）> 老位置（仓库根，
   只在它已经有数据时沿用，避免老用户升级后画布变空）> 默认 ~/.dsh/youhui。

   每次 getRoot() 都重新读指针（一个几百字节的 JSON，~0.1ms）：
   用户在设置页改了位置之后，不用重启插件，下一次请求就走新位置。 */

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || resolve(HERE, '..', '..')
}

/** 仓库 + 插件的开发布局里，"往上两级就是仓库根"（有 src/ 或 assets/）。 */
function legacyRepoRoot() {
  const up2 = resolve(HERE, '..', '..')
  if (existsSync(join(up2, 'src')) || existsSync(join(up2, 'assets'))) return up2
  return ''
}

function storageState(config) {
  const configuredRoot = String(cfgValue(config, 'projectRoot', '') || '').trim()
  const anchor = anchorOf(homeDir())
  const pointer = readPointer(anchor)
  const legacyRoot = legacyRepoRoot()
  const picked = pickRoot({ configuredRoot, anchor, legacyRoot, pointer })
  return {
    ...picked,
    anchor, defaultRoot: anchor, legacyRoot,
    configuredRoot, pointer,
  }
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
  return ensureRoot(storageState(config).root)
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

/** 把 GameArt 两个技能（gameart-spine-split / gameart-godot-idle）注册给 DSH Agent。
    技能文件放在 <数据根>/skills/agent/<name>/（原样，不改写；含 references / scripts）。 */
function registerYeSkills(ctx, getRoot) {
  const offs = []
  try {
    let svc = null
    try { svc = ctx.get('skills') || ctx.skills } catch { svc = null }
    if (!svc || typeof svc.register !== 'function') return offs
    const base = join(getRoot(), 'skills', 'agent')
    const defs = [
      ['gameart-spine-split',
        '在 DSH 中用 Banana 3 把单张角色立绘抠补成分层 PSD、透明 PNG 和层序清单。'
        + '用户要求角色拆层、遮挡补全或从原画接 Godot 待机时使用；含 references 与 scripts（spine_split_kit.py、banana3-ag.ps1）。'],
      ['gameart-godot-idle',
        '把已拆层的角色透明 PNG / 从底到顶清单 / 分层 PSD 组装为可编辑的 Godot 4.5.1 呼吸待机工程并验证；'
        + '含 scripts（build_idle.py、idle_actor.gd）。'],
    ]
    for (const [nm, desc] of defs) {
      const dir = join(base, nm)
      const md = join(dir, 'SKILL.md')
      if (!existsSync(md)) continue
      let content = ''
      try { content = readFileSync(md, 'utf8') } catch { continue }
      const off = svc.register({
        name: nm, description: desc, content, path: md,
        source: 'custom', provider: 'youhui',
        invocation: { modelInvocable: true, userInvocable: true },
        resourceBase: { kind: 'directory', path: dir },
      })
      if (typeof off === 'function') offs.push(off)
    }
    ctx.logger?.info?.(`[游绘] 已注册 ye 技能 ${offs.length} 个（${base}）`)
  } catch (e) {
    ctx.logger?.warn?.('[游绘] 注册 ye 技能失败：' + (e?.message || e))
  }
  return offs
}

/** 把「角色待机」卡片变成一段发给当前对话 Agent 的提示词（就是用户在对话里手打的那句）。 */
function buildIdleAgentPrompt({ root, pid, nodeId, srcAbs, modelSel, preset }) {
  const full = preset !== 'gameart-split'
  const lines = []
  if (full) {
    lines.push('用 gameart-spine-split 把这张角色原画拆成分层 PSD，再用 gameart-godot-idle 做成可编辑的 Godot 骨骼待机动画。'
      + '交付分层 PSD、透明 PNG（layers_png）、从底到顶的层序清单、Godot 工程和实机预览 MP4。')
  } else {
    lines.push('用 gameart-spine-split 把这张角色原画拆成分层 PSD。交付分层 PSD、透明 PNG（layers_png）和从底到顶的层序清单。')
  }
  lines.push('')
  lines.push('原画（绝对路径，直接读图/看图）：' + srcAbs)
  lines.push('游绘项目：' + pid + '；来源卡片节点：' + nodeId
    + '（完成后用 youhui_attach_results 工具把成果挂回这张卡片：传 pid、node_id、文件绝对路径与显示名）')
  if (modelSel) {
    lines.push('Banana 3 通道：用游绘已配置的图像模型 ' + modelSel + '，通过 youhui_nb3_edit 工具调用'
      + '（一次参考图编辑 = 一次调用，按张计费；未经我同意不要换模型，也不要用本地直抠代替 Banana 3）。')
  } else {
    lines.push('Banana 3 通道：用 youhui_nb3_edit 工具（默认游绘设置里配置的 APIMart Banana 3 模型；一次调用按张计费）。')
  }
  lines.push('')
  lines.push('请严格按 gameart-spine-split 与 gameart-godot-idle 两个 Skill（用 skill 工具加载规则与 references/scripts）执行：')
  lines.push('- 先自己仔细看原画，按 GameArt 的《分层规划规则》回答三个结构问题、逐件列遮挡物与补全计划、按真实前后遮挡排从底到顶；'
    + '先不要调用任何付费图像模型，把方案（层名/分组、谁挡谁、补什么、预计层数与 Banana 3 调用次数）发给我，'
    + '等我回复「按推荐」或明确确认后再开始调用 youhui_nb3_edit（每次一层、每份计划图一次，绝不自动重抽；原始回图存到 work/nb3_raw/）。')
  lines.push('- 回图后按 GameArt 规则逐层验收/修图（spine_split_kit.py 的 split-sprite / align-crop、恢复可见区原色、去重线白边、'
    + '保留模型补的隐藏造型、做 verify 叠图/轮廓差与暗底检查）；缺主要结构时先向我说明再加调用重抠。')
  if (full) {
    lines.push('- 拆好后按 gameart-godot-idle 规则：看图规划 rig.json（骨骼支点/链/延迟/固定脚底），用 gameart-godot-idle 的 scripts/build_idle.py '
      + '构建 Godot 4.5.1 工程并做真实 headless 导入与运行验证（本机 Godot 可执行文件在 <数据根>/tools/godot/'
      + 'Godot_v4.5.1-stable_win64_console.exe，也可查环境变量 YOUHUI_GODOT；数据根 = ' + root + '；Python 用 PATH 的 python）。'
      + '再用 youhui_godot_movie 工具录实机预览 MP4；最后**一次性**调用 youhui_attach_results（files 数组里放这次的全部成果：PSD、MP4 和要展示的 PNG），'
      + '游绘会自动把它们归到同一个新分组里并排在卡片右边（同一张卡片再做一次会另起一组）。')
  } else {
    lines.push('- 拆完打包好分层 PSD / layers_png / 层序清单后，**一次性**调用 youhui_attach_results（files 数组里放这次的全部成果：PSD 和要展示的 PNG），游绘会自动归到同一个新分组并排在卡片右边。')
  }
  lines.push('- 所有交付物放在一个明确的任务输出目录（例如 ' + root + '\\outputs\\idle\\<日期>-<角色>\\），最后告诉我目录、实际调用/成功次数、遗留瑕疵。')
  return lines.join('\n')
}

function makeNb3EditTool(ctx, getRoot, bridge) {
  return defineTool({
    name: 'youhui_nb3_edit',
    description:
      '用游绘设置里已配置的 Banana 3 兼容图像编辑模型（APIMart 异步参考图编辑）做一次参考图编辑：'
      + '提交 1 次（绝不自动重试、不自动换模型），等待并把第一张回图原样保存成 PNG。按张计费。'
      + '按 gameart-spine-split 规则：只在你看图给出拆层计划并得到用户确认后调用；'
      + '参考图传干净原画或含上下文的裁图，提示词写成自包含的五段结构（锁画布/画风、KEEP & LOCK、'
      + 'COMPLETELY REMOVE、INPAINT/RECONSTRUCT、原生透明 RGBA 输出）。',
    parameters: {
      images: {
        type: 'array', items: { type: 'string' },
        description: '参考图绝对路径；常规只传 1 张干净原画或裁图（图1）；仅强歧义局部才加同坐标单色引导图（图2）',
      },
      prompt: { type: 'string', description: '完整自包含的编辑提示词（模型看不到聊天记录）' },
      out: { type: 'string', description: '回图保存绝对路径（PNG），目录自动创建' },
      model: { type: 'string', description: '可选 provider|model；省略用默认 Banana 3（apimart|nano-banana-3-ext）' },
      resolution: { type: 'string', enum: ['1K', '2K'], description: '清晰度；ye P1 建议 2K' },
      work_dir: { type: 'string', description: '可选：保存提交/任务原始 JSON 的目录（如 work/nb3_raw）' },
      mock: { type: 'boolean', description: '自测用：不联网不花钱，把第一张参考图复制为回图' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, v) => {
        if (!v?.ok) return textContent('Banana 3 调用失败：' + (v?.error || '未知错误') + (v?.hint ? ' — ' + v.hint : ''))
        return textContent(`Banana 3 回图已保存：${v.image}\n模型 ${v.provider} / ${v.model} · ${v.resolution}`
          + ` · 任务 ${v.task_id} · 用时 ${v.elapsed}s` + (v.mock ? ' · MOCK' : ''))
      },
    },
    async execute(args) {
      const payload = {
        project_root: getRoot(),
        images: args.images || [],
        prompt: args.prompt || '',
        out: args.out || '',
        model: args.model || '',
        resolution: args.resolution || '2K',
        work_dir: args.work_dir || '',
      }
      if (args.mock === true) payload.mock = true
      const r = await bridge.generate(payload, { script: 'nb3_once.py', timeoutMs: 900000 })
      if (!r?.ok) return { ok: false, error: r?.error || '调用失败', hint: r?.hint || '', stderr: r?.stderr || '' }
      return r
    },
  })
}

function makeAttachTool(ctx, getRoot, bridge) {
  return defineTool({
    name: 'youhui_attach_results',
    description: '把 Agent 生成的成果文件（分层 PSD、预览 MP4、透明 PNG 等）复制进游绘素材库，并作为新卡片挂到指定项目卡片的右边（连回卡片）。',
    parameters: {
      pid: { type: 'string', description: '项目 id' },
      node_id: { type: 'string', description: '来源卡片节点 id（可选；给了就排在它右边并连线）' },
      files: {
        type: 'array',
        description: '要挂到画布的文件：[{ "path": "文件绝对路径", "label": "卡片上显示的名字（可选）" }]',
        items: {
          type: 'object', additionalProperties: true,
          properties: {
            path: { type: 'string', description: '文件绝对路径' },
            label: { type: 'string', description: '画布卡片显示名（可选）' },
          },
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, v) => {
        if (!v?.ok) return textContent('挂回画布失败：' + (v?.error || '未知错误')
          + (v?.warnings?.length ? '\n' + v.warnings.join('\n') : ''))
        return textContent(`已挂回画布 ${v.added.length} 项：\n`
          + v.added.map((a) => `- ${a.label}（${a.id} · ${a.rel}）`).join('\n')
          + (v.warnings?.length ? '\n注意：\n' + v.warnings.join('\n') : ''))
      },
    },
    async execute(args) {
      const r = await bridge.call('agentAttach', {
        project_root: getRoot(),
        pid: String(args.pid || ''),
        node_id: String(args.node_id || ''),
        files: args.files || [],
      }, { timeoutMs: 120000 })
      return r || { ok: false, error: '没有返回' }
    },
  })
}

function makeGodotMovieTool(ctx, getRoot, bridge) {
  return defineTool({
    name: 'youhui_godot_movie',
    description: '把一个可运行的 Godot 4.5.1 工程（含 project.godot；如 gameart-godot-idle 生成的新目录）用本机 Godot 窗口录制一个完整呼吸周期、再用 ffmpeg 转成实机预览 MP4。按张不收费，只花本机时间；需要本机有 Godot 与 ffmpeg（游绘已找好路径）。',
    parameters: {
      project_dir: { type: 'string', description: 'Godot 工程目录（含 project.godot）的绝对路径' },
      out: { type: 'string', description: '输出 MP4 的绝对路径' },
      period: { type: 'number', description: '可选：完整周期秒数（默认读工程目录下 rig_motion.json 的 period，否则 3.6）' },
      fps: { type: 'number', description: '可选帧率，默认 24' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, v) => {
        if (!v?.ok) return textContent('Godot 预览录制失败：' + (v?.warning || v?.error || '未知错误'))
        return textContent(`实机预览 MP4 已生成：${v.preview_mp4 || v.out}\n${v.frames} 帧 · ${v.fps} fps · ${v.seconds}s · Godot 用时 ${v.render_sec ?? '?'}s`)
      },
    },
    async execute(args) {
      const payload = {
        project_root: getRoot(),
        project_dir: args.project_dir || '',
        out: args.out || '',
      }
      if (args.period !== undefined) payload.period = args.period
      if (args.fps !== undefined) payload.fps = args.fps
      const r = await bridge.generate(payload, { script: 'godot_movie_once.py', timeoutMs: 600000 })
      return r || { ok: false, error: '没有返回' }
    },
  })
}

function registerRpc(ctx, getRoot, bridge, getStorageState) {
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

    /* 存储信息：位置从哪来 + 用量。两段拼起来：Node 知道指针与默认位置，
       Python 知道文件数与字节数。 */
    const storageInfoPayload = async () => {
      const st = getStorageState()
      let stats = null
      try {
        const r = await bridge.call('storageStats', { project_root: st.root })
        if (r && r.ok) stats = r
      } catch { /* 读不到用量不影响显示位置 */ }
      return {
        ok: true, root: st.root, kind: st.kind,
        defaultRoot: st.defaultRoot, legacyRoot: st.legacyRoot || '',
        configuredRoot: st.configuredRoot || '', anchor: st.anchor,
        stats,
      }
    }

    const handleOne = async (endpoint, payload) => {
      try {
        /* ── 存储位置（Node 半边负责：指针、复制目录）── */
        if (endpoint === 'storageInfo') return await storageInfoPayload()

        /* ── 角色待机卡片 → 把任务交给当前对话的 DSH Agent（不调任何识图 API）──
           卡片只是替用户输入那句 GameArt 制作提示词；Agent 按 gameart-spine-split / gameart-godot-idle 规则
           自己看图、规划、逐层调 Banana 3、验收、打包，并先向用户确认后再花钱。 */
        /* Agent 制作进度：<数据根>/data/agent_activity.json（画布卡片轮询 agentActivity 显示「生成中…」） */
        if (endpoint === 'agentActivity') {
          try {
            const ap = join(getRoot(), 'data', 'agent_activity.json')
            const act = existsSync(ap) ? JSON.parse(readFileSync(ap, 'utf-8')) : {}
            return { ok: true, activity: act || {} }
          } catch (e) {
            return { ok: true, activity: {} }
          }
        }

        if (endpoint === 'idleAgentRun') {
          try {
            const root = getRoot()
            const pid = String(payload?.pid || '')
            const nodeId = String(payload?.nodeId || '')
            const sessionId = String(payload?.sessionId || '')
            if (!sessionId) {
              return { ok: false, error: '没有拿到当前对话的会话 id —— 请从右侧栏「游绘」里打开画布再点「开始制作」' }
            }
            const prep = await bridge.call('agentCardPrep', { project_root: root, pid, node_id: nodeId })
            if (!prep || !prep.ok) return prep || { ok: false, error: '准备失败' }
            const p = prep.params || {}
            const modelSel = String(payload?.model || p.model || '').trim()
            const preset = String(payload?.preset || p.preset || 'gameart-full')
            const text = buildIdleAgentPrompt({ root, pid, nodeId, srcAbs: prep.abs, modelSel, preset })
            let sc = null
            try { sc = ctx.get('sessionController') || ctx.sessionController } catch { sc = null }
            if (!sc || typeof sc.prompt !== 'function') {
              return { ok: false, error: '当前 DSH 没有 sessionController —— 无法把任务发给对话里的 Agent' }
            }
            const writeAct = (o) => {
              try {
                const d = join(root, 'data')
                mkdirSync(d, { recursive: true })
                const ap = join(d, 'agent_activity.json')
                writeFileSync(ap + '.tmp', JSON.stringify({ ...o, pid, node_id: nodeId, updated: Date.now() }), 'utf-8')
                renameSync(ap + '.tmp', ap)
              } catch { /* 进度写失败不影响主流程 */ }
            }
            writeAct({ state: 'running', stage: '已交给 Agent · 等待拆层计划', calls: 0 })
            const reqId = 'youhui-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10)
            const res = await sc.prompt({
              requestId: reqId, sessionId, mode: 'queue',
              content: [{ type: 'text', text }],
            }, new AbortController().signal)
            return { ok: true, accepted: !!(res && res.accepted), sessionId, prompt: text }
          } catch (e) {
            try {
              const d = join(getRoot(), 'data')
              mkdirSync(d, { recursive: true })
              const ap = join(d, 'agent_activity.json')
              writeFileSync(ap, JSON.stringify({ state: 'error', stage: '把任务发给 Agent 失败：' + (e?.message || e), updated: Date.now() }), 'utf-8')
            } catch { /* 忽略 */ }
            return { ok: false, error: '把任务发给 Agent 失败：' + (e?.message || e) }
          }
        }

        /* ── 工作台运行：能力插件「角色待机」是长任务，走独立进程 ──
           先问一下 idlePrep：是角色待机卡片吗？
             · idle:true 且 ok    → 调 idle_once.py（不走常驻 worker，不堵画布）
             · idle:true 且 !ok   → 原样把它的错误带回去（别落到"还没执行器"）
             · 不是角色待机       → 原来的短操作 workbenchRun（拆图）
        */
        if (endpoint === 'workbenchRun') {
          const prep = await bridge.call('idlePrep', {
            project_root: getRoot(),
            pid: String(payload?.pid || ''),
            node_id: String(payload?.nodeId || ''),
          })
          if (prep && prep.idle) {
            if (!prep.ok) return prep
            const request = { ...prep, project_root: getRoot(),
              pid: payload?.pid, node_id: payload?.nodeId }
            if (typeof payload?.mock === 'boolean') request.mock = payload.mock
            return await bridge.generate(request, { script: 'idle_once.py', timeoutMs: 1800000 })
          }
          return await bridge.call('workbenchRun', {
            project_root: getRoot(), pid: payload?.pid, nodeId: payload?.nodeId,
          })
        }

        /* ── 识图规划：视觉模型看原画 → 给出分层方案（不调图像模型） ── */
        if (endpoint === 'idlePlan') {
          const prep = await bridge.call('idlePrep', {
            project_root: getRoot(),
            pid: String(payload?.pid || ''),
            node_id: String(payload?.nodeId || ''),
          })
          if (!prep || !prep.ok) return prep || { ok: false, error: '准备失败' }
          return await bridge.generate({ ...prep, project_root: getRoot(),
            pid: payload?.pid, node_id: payload?.nodeId },
            { script: 'idle_plan_once.py', timeoutMs: 300000 })
        }

        /* ── 用改好的 PSD 重做待机：不调模型、不花钱，长任务走独立进程 ── */
        if (endpoint === 'idleFromPsd') {
          const prep = await bridge.call('idleFromPsdPrep', {
            project_root: getRoot(),
            pid: String(payload?.pid || ''),
            node_id: String(payload?.nodeId || ''),
          })
          if (!prep || !prep.ok) return prep || { ok: false, error: '准备失败' }
          return await bridge.generate({ ...prep, project_root: getRoot(),
            pid: payload?.pid, node_id: payload?.nodeId },
            { script: 'idle_once.py', timeoutMs: 1200000 })
        }

        if (endpoint === 'storageChange') {
          const st = getStorageState()
          const r = await changeStorage({
            currentRoot: st.root,
            target: payload?.path,
            copy: payload?.copy !== false,
            anchor: st.anchor,
            configuredRoot: st.configuredRoot,
            home: homeDir(),
          })
          if (!r.ok) return r
          ensureRoot(r.root)
          const info = await storageInfoPayload()
          return { ...info, copied: r.copied || [] }
        }

        /* ── 导入备份的分片上传 ──
           浏览器「选择备份文件」拿到的是内容、不是绝对路径。前端把 zip 的字节
           分片发来，这里写到 <存储位置>/imports/upload-<id>.zip，再把路径交给
           backupImport。分片 2MB 左右 —— 远小于桥 64MB 的单行上限。 */
        if (endpoint === 'backupUploadChunk') {
          const uid = String(payload?.uploadId || '')
          if (!/^[A-Za-z0-9_-]{1,80}$/.test(uid)) return { ok: false, error: 'uploadId 不合法' }
          const dir = join(getRoot(), 'imports')
          const file = join(dir, `upload-${uid}.zip`)
          const b64 = String(payload?.dataBase64 || '')
          let buf = null
          try { buf = Buffer.from(b64, 'base64') } catch { /* 下面统一报 */ }
          if (!buf) return { ok: false, error: '分片不是合法 base64' }
          if (buf.length > 8 * 1024 * 1024) return { ok: false, error: '分片太大（上限 8MB）' }
          try {
            mkdirSync(dir, { recursive: true })
            if (payload?.first) writeFileSync(file, buf)
            else appendFileSync(file, buf)
            const size = statSync(file).size
            if (size > 2 * 1024 * 1024 * 1024) return { ok: false, error: '备份文件超过 2GB，太大' }
            return { ok: true, bytes: size }
          } catch (e) {
            return { ok: false, error: `写不进去：${e?.message || e}` }
          }
        }
        if (endpoint === 'backupUploadFinish') {
          const uid = String(payload?.uploadId || '')
          if (!/^[A-Za-z0-9_-]{1,80}$/.test(uid)) return { ok: false, error: 'uploadId 不合法' }
          const file = join(getRoot(), 'imports', `upload-${uid}.zip`)
          try {
            const st = statSync(file)
            if (!st.size) return { ok: false, error: '备份文件是空的' }
            return { ok: true, path: file, size: st.size }
          } catch {
            return { ok: false, error: '没有收到上传的文件' }
          }
        }

        /* 打开导出文件所在的文件夹（系统文件管理器）。只认绝对路径。 */
        if (endpoint === 'openPath') {
          const p = String(payload?.path || '')
          if (!p || !isAbsolute(p)) return { ok: false, error: '要打开的路径必须是绝对路径' }
          let st = null
          try { st = statSync(p) } catch { return { ok: false, error: '这个路径不存在：' + p } }
          const dir = st.isDirectory() ? p : dirname(p)
          try {
            let cmd = 'xdg-open'
            if (process.platform === 'win32') cmd = 'explorer.exe'
            else if (process.platform === 'darwin') cmd = 'open'
            const ch = spawn(cmd, [dir], { detached: true, stdio: 'ignore' })
            ch.on('error', () => {})
            ch.unref()
            return { ok: true }
          } catch (e) {
            return { ok: false, error: `打不开文件夹：${e?.message || e}` }
          }
        }

        if (endpoint === 'backupImport') {
          const st = getStorageState()
          if (String(st.configuredRoot || '').trim()) {
            return {
              ok: false,
              error: '当前存储位置由插件配置 projectRoot 指定，导入后没法切过去',
              hint: '到 DSH 的插件设置里把 projectRoot 清空，再回来导入',
            }
          }
          const zipPath = expandHome(payload?.zipPath, homeDir())
          const target = expandHome(payload?.target, homeDir())
          if (!zipPath || !isAbsolute(zipPath)) {
            return { ok: false, error: '备份文件要填绝对路径（例如 D:\\youhui-backup-xxxx.zip）' }
          }
          if (!target || !isAbsolute(target)) {
            return { ok: false, error: '导入位置要填绝对路径（一个空文件夹）' }
          }
          let r = null
          try {
            r = await bridge.call('backupImport', {
              project_root: st.root, zip_path: zipPath, target,
            }, { timeoutMs: 900000 })
          } finally {
            // 浏览器上传的临时 zip：用完就删（留一份没意义，还占空间）
            try {
              const upDir = resolve(st.root, 'imports') + sep
              if (resolve(zipPath).startsWith(upDir)) unlinkSync(zipPath)
            } catch { /* 删不掉也不影响结果 */ }
          }
          if (!r?.ok) return r
          try {
            writePointer(st.anchor, r.target)
          } catch (e) {
            return {
              ok: false,
              error: `已解压到 ${r.target}，但写不了位置指针：${e?.message || e}`,
              hint: '到 设置 → 存储 → 更改位置 手动指到这个文件夹',
            }
          }
          const info = await storageInfoPayload()
          return {
            ...info,
            imported: { files: r.files, projects: r.projects, target: r.target },
          }
        }

        if (endpoint === 'backupExport') {
          const payload2 = (payload && typeof payload === 'object') ? payload : {}
          return await bridge.call('backupExport', {
            project_root: getRoot(), ...payload2,
          }, { timeoutMs: 900000 })
        }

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
            pid, node_id: nodeId,
            // 只有明确给了布尔值才覆盖；否则让后端按设置页那个 MOCK 开关算
            // （以前这里恒传 true/false，等于每次都在覆盖设置页）
            ...(typeof payload?.mock === 'boolean' ? { mock: payload.mock } : {}),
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
            // 这次要出什么：image / video / audio（卡片上选的）
               kind: prep.kind || 'image',
               duration: prep.duration || '',
               n: prep.n || 1,
               // MJ 卡片的参数（版本 / stylize / …）：genPrep 带出来的原样传下去
               params: prep.params || {},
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

/* 同一个插件被挂了两次（bundle 的行 + profile 里遗留的手工行）时，只让一个入口
   注册工具 / 路由 —— 租约本身在 lib/mount-lease.js，那边有测试。 */
function isDuplicateToolError(e) {
  return String((e && e.message) || e || '').includes('already registered')
}

function bindMount(m) {
  const { ctx, getRoot, bridge, mockDefault, config } = m
  const offs = []
  const reg = (tool) => {
    try {
      const d = ctx.tools.register(tool)
      if (typeof d === 'function') offs.push(d)
    } catch (e) {
      // 已经有别的副本注册了同名工具（不同路径的同一插件 / 不同模块实例）
      // → 不重复注册，也不让这个入口失败
      if (!isDuplicateToolError(e)) throw e
      ctx.logger?.info?.(`[游绘] 工具 ${tool.name} 已经注册过，跳过重复注册`)
    }
  }
  const toolMakers = [
    ['youhui_recipes', () => makeRecipesTool(ctx, getRoot, bridge)],
    ['youhui_projects', () => makeProjectsTool(ctx, getRoot, bridge)],
    ['youhui_generate', () => makeGenerateTool(ctx, getRoot, bridge, mockDefault)],
    ['youhui_nb3_edit', () => makeNb3EditTool(ctx, getRoot, bridge)],
    ['youhui_attach_results', () => makeAttachTool(ctx, getRoot, bridge)],
    ['youhui_godot_movie', () => makeGodotMovieTool(ctx, getRoot, bridge)],
  ]
  for (const [tname, mk] of toolMakers) {
    try {
      reg(mk())
    } catch (e) {
      // 单个工具定义/注册失败（如 schema 不被 DSH 接受）不能连累 RPC 路由和别的工具
      ctx.logger?.warn?.(`[游绘] 注册工具 ${tname} 失败：` + (e?.message || e))
    }
  }
  registerRpc(ctx, getRoot, bridge, () => storageState(config))
  return () => {
    for (const d of offs.reverse()) { try { d() } catch { /* 已卸载 */ } }
  }
}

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

  const reg = mountRegistry()
  const mount = acquireMount(reg, ctx, () => bindMount({ ctx, getRoot, bridge, mockDefault, config }),
    (m) => ctx.logger?.info?.(m))
  try {
    ctx.effect(() => () => releaseMount(reg, mount, (m) => ctx.logger?.warn?.(m)), 'youhui: mount lease')
  } catch { /* 没有 effect 服务就靠进程退出 */ }

  /* GameArt 的两个 Skill 注册给 DSH Agent（文件在 <数据根>/skills/agent/） */
  try {
    const skOffs = registerYeSkills(ctx, getRoot)
    if (skOffs.length) {
      try {
        ctx.effect(() => () => {
          for (const d of skOffs.reverse()) { try { d() } catch { /* 已卸载 */ } }
        }, 'youhui: ye skills')
      } catch { /* 没有 effect 服务就随进程退出 */ }
    }
  } catch { /* 注册失败不影响画布 */ }

  ctx.logger?.info?.(`[游绘] 项目目录 ${getRoot()} · python ${getPython()}`)
}
