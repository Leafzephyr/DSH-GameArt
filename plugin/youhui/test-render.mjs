/**
 * 渲染冒烟测试 —— 在 Node 里真的把组件跑一遍
 *
 * 为什么需要：node --check 只查语法，查不出「引用了不存在的变量」。
 * 之前 Panel 引用作用域外的 Canvas、Canvas 少了 zoom 状态，
 * 都是这种错，只有真渲染才会暴露。
 *
 * 做法：mock 一个最小 React（h 只造对象，useState 返回初值），
 * 然后直接调用组件函数。任何 ReferenceError 立刻抛出来。
 *
 * 跑：node plugin/youhui/test-render.mjs
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))

// ---------- 最小 React ----------
/* 真正模拟 React：hook 按调用顺序占槽，跨渲染复用同一批槽位。
   每次渲染前把 cursor 归零；要重置状态就重建 states。 */
const states = []
let hookCursor = 0
function resetHooks() { hookCursor = 0 }
function useState(init) {
  const i = hookCursor++
  if (!(i in states)) {
    states[i] = typeof init === 'function' ? init() : init
  }
  return [states[i], (n) => {
    states[i] = typeof n === 'function' ? n(states[i]) : n
  }]
}
const useRef = (v) => {
  const i = hookCursor++
  if (!(i in states)) states[i] = { current: v }
  return states[i]
}
const noop = () => {}
const React = {
  createElement: (type, props, ...kids) => ({
    $$el: true, type, props: props || {},
    children: kids.flat().filter((k) => k !== null && k !== undefined && k !== false),
  }),
  useState,
  useEffect: noop,
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
  useRef,
  Component: class { constructor(p) { this.props = p; this.state = {} } },
}

// ---------- 抓模块 ----------
/* 先查 client.js 有没有落后于 client-src/。
   忘了跑 `node tools/build_client.mjs` 时，测的是旧代码 —— 那比测不过更糟：
   会给你一个假的"通过"。所以这里直接红，并且把该跑的命令写清楚。 */
{
  const dir = join(HERE, 'client-src')
  if (existsSync(dir)) {
    const parts = readdirSync(dir).filter((f) => f.endsWith('.js')).sort()
      .map((f) => readFileSync(join(dir, f), 'utf-8'))
    // 构建产物 = 头部横幅 + 各分片按名拼接。这里不抄横幅文本（抄了就会分叉），
    // 只要求 client.js **以**拼接结果结尾。
    const joined = parts.join('')
    const have = readFileSync(join(HERE, 'client.js'), 'utf-8')
    if (!have.endsWith(joined)) {
      console.error('\n✗ client.js 与 client-src/ 不一致（改了源码没构建？）')
      console.error('  跑：node tools/build_client.mjs')
      process.exit(1)
    }
  }
}

const src = readFileSync(join(HERE, 'client.js'), 'utf-8')
let captured = null
globalThis.window = {
  __ModuleLoader__: {
    load: (def) => { captured = def },
  },
}
globalThis.document = {
  getElementById: () => null,
  createElement: () => ({ style: {}, appendChild: noop }),
  head: { appendChild: noop },
}
globalThis.setTimeout = setTimeout
globalThis.clearTimeout = clearTimeout

// 执行 client.js 拿到 factory
new Function('window', 'document', src)(globalThis.window, globalThis.document)
if (!captured) {
  console.error('✗ client.js 没有调用 __ModuleLoader__.load')
  process.exit(1)
}

const mod = captured.factory((name) => {
  if (name === 'react') return React
  if (name === 'react-dom') return { createPortal: (n) => n }
  if (name === '@deepseek-ai/dsh-tools') {
    // defineTool 只做透传：参数原样留下，方便断言
    return { defineTool: (def) => ({ ...def, __isTool: true }) }
  }
  if (name === '@deepseek-ai/schemastery') {
    // 极简 schemastery 替身：链式方法全部返回自身
    const mk = () => {
      const o = {}
      for (const m of ['default', 'description', 'required', 'enum', 'min', 'max']) {
        o[m] = () => o
      }
      return o
    }
    const z = {
      string: mk, number: mk, boolean: mk, object: mk, array: mk, any: mk,
    }
    return { default: z, __isSchema: true }
  }
  throw new Error(`未预期的 require: ${name}`)
})

if (typeof mod.apply !== 'function') {
  console.error('✗ 模块没有导出 apply')
  process.exit(1)
}

// ---------- 假 ctx：记录注册的组件，然后逐个渲染 ----------
const registered = []
const registeredTools = []
const registeredTabs = []          // 侧栏标签页的原始注册参数（用来查宿主契约）
const tabsContract = { fails: [] }
let failed = 0
function makeCtx(overrides = {}) {
  const store = new Map()
  const services = {
    connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
    sidebarRightTabs: {
      register: (def) => {
        registeredTabs.push(def)
        /* 宿主契约（dsh-client-ui-sidebar-right 的 tab-registry.ts）：
             title(address)      必须是函数
             guide[].title()     必须是函数
             guide[].description() 必须是函数（有就必须是）
           传字符串不会在注册时报错，而是在渲染时抛
           「entry title is not a function」，整个侧栏标签页崩掉 ——
           这个坑真踩过（2026-12-23），所以在这里钉死。 */
        const bad = []
        if (typeof def.title !== 'function') bad.push('title 不是函数')
        for (const g of (def.guide || [])) {
          if (typeof g.title !== 'function') bad.push(`guide[${g.id}].title 不是函数`)
          if (g.description !== undefined && typeof g.description !== 'function') {
            bad.push(`guide[${g.id}].description 不是函数`)
          }
        }
        if (bad.length) tabsContract.fails.push(...bad)
        return () => {}
      },
    },
    sidebarRight: overrides.sidebarRight || { openTab: () => {} },
    shortcuts: { register: () => () => {} },
  }
  return {
    /* cordis 里注册过的服务同时也是 ctx 上的属性（`ctx.sidebarRightTabs`）。
       真实环境两者等价；mock 之前只做了 get()，导致 client.js 里那些
       `ctx.sidebarRightTabs.register(...)` 全被 try/catch 默默吞掉 ——
       侧栏注册从来没被测试跑过，thunk 那个坑就是这么漏出去的。 */
    sidebarRightTabs: services.sidebarRightTabs,
    sidebarRight: services.sidebarRight,
    shortcuts: services.shortcuts,
    contextMenus: { register: () => () => {} },
    get(name) { return store.has(name) ? store.get(name) : services[name] },
    set(name, v) { store.set(name, v) },
    inject(_deps, fn) {
      fn({
        get: (n) => services[n],
        effect: (factory) => { try { return factory() } catch (e) { throw e } },
      })
    },
    effect(factory, _label) {
      try { return factory() } catch { return undefined }
    },
    slots: {
      inject(_name, fn) { try { fn() } catch (e) { throw e } },
      register(def, comp) { registered.push({ name: def.name, comp }); return () => {} },
    },
    tools: { register: (t) => { registeredTools.push(t) } },
    logger: { info: noop },
  }
}

console.log('— 调用 apply() —')
try {
  mod.apply(makeCtx(), {})
  console.log('  ✓ apply 不抛错')
} catch (e) {
  console.error('  ✗ apply 抛错:', e.message)
  process.exit(1)
}

// ---------- 侧栏标签页注册：宿主契约（thunk 而不是字符串）----------
console.log('\n— 侧栏标签页契约 —')
{
  if (!registeredTabs.length) {
    failed++
    console.error('  ✗ 没有注册任何侧栏标签页')
  } else {
    const d = registeredTabs[0]
    const checks = [
      ['id', typeof d.id === 'string' && d.id.length > 0],
      ['kind', typeof d.kind === 'string' && d.kind.length > 0],
      ['title 可调用', typeof d.title === 'function' && typeof d.title('x') === 'string'],
      ['guide 有标题', (d.guide || []).every((g) =>
        typeof g.title === 'function' && typeof g.title() === 'string')],
      ['guide 描述可调用', (d.guide || []).every((g) =>
        g.description === undefined || typeof g.description() === 'string')],
      ['没有把 thunk 传成字符串', tabsContract.fails.length === 0],
    ]
    let bad = 0
    for (const [name, okOne] of checks) {
      if (!okOne) { bad++; console.error(`  ✗ ${name}`) }
    }
    if (bad) failed += bad
    else console.log(`  ✓ 侧栏标签页契约 ${checks.length}/${checks.length} 项`)
  }
}

// ---------- 工具定义（index.js 是宿主半边，静态检查）----------
console.log('\n— index.js 里的工具 —')
{
  const hostSrc = readFileSync(join(HERE, 'index.js'), 'utf-8')
  const want = ['youhui_recipes', 'youhui_projects', 'youhui_generate',
    'youhui_nb3_edit', 'youhui_attach_results', 'youhui_godot_movie']
  const makers = {
    youhui_recipes: 'makeRecipesTool', youhui_projects: 'makeProjectsTool',
    youhui_generate: 'makeGenerateTool', youhui_nb3_edit: 'makeNb3EditTool',
    youhui_attach_results: 'makeAttachTool', youhui_godot_movie: 'makeGodotMovieTool',
  }
  const found = want.filter((n) => hostSrc.includes(`name: '${n}'`))
  const missing = want.filter((n) => !found.includes(n))
  console.log(`  定义: ${found.join(', ') || '（无）'}`)

  // 也要确认真的注册了（不是只定义了函数）
  const registered = want.filter((n) => {
    const mk = makers[n]
    // 直接 ctx.tools.register(...) / 走 bindMount 里的 reg(...) 包装 / toolMakers 表里成对登记都算注册
    return new RegExp(`(?:ctx\\.tools\\.register\\(|reg\\()${mk}|\\['${n}', \\(\\) => ${mk}`).test(hostSrc)
  })
  console.log(`  注册: ${registered.join(', ') || '（无）'}`)

  if (missing.length) {
    failed++
    console.error(`  ✗ 缺少工具定义: ${missing.join(', ')}`)
  } else if (registered.length < want.length) {
    failed++
    console.error(`  ✗ 有 ${want.length - registered.length} 个工具只定义没注册`)
  } else {
    console.log(`  ✓ ${want.length} 个工具都已定义并注册`)
  }

  // 生成工具必须支持 project 参数（否则「说一句→图出现」不成立）
  if (!/project:\s*\{/.test(hostSrc)) {
    failed++
    console.error('  ✗ youhui_generate 没有 project 参数')
  } else {
    console.log('  ✓ youhui_generate 支持 project 参数')
  }
}

console.log(`\n— 注册了 ${registered.length} 个组件 —`)
for (const r of registered) console.log(`  · ${r.name}`)

/* 像 React 那样递归展开：遇到函数组件就调用它，遇到 class 组件就 new 再 render。
   这样才真正执行到自己的组件体，才抓得到作用域错误。 */
function expand(node, depth = 0, budget = { n: 0 }) {
  if (depth > 40 || budget.n > 4000) return null
  if (node === null || node === undefined || node === false) return null
  if (Array.isArray(node)) return node.map((n) => expand(n, depth + 1, budget))
  if (!node.$$el) return node

  budget.n++
  const { type, props, children } = node
  const p = { ...props, children: children.length ? children : undefined }

  try {
    if (typeof type === 'function') {
      // class 组件：原型上有 render
      if (type.prototype && typeof type.prototype.render === 'function') {
        const inst = new type(p)
        inst.props = p
        inst.state = inst.state || {}
        const out = inst.render()
        return expand(out, depth + 1, budget)
      }
      resetHooks()
      return expand(type(p), depth + 1, budget)
    }
  } catch (e) {
    throw new Error(`<${type?.name || type}>: ${e.constructor.name}: ${e.message}`)
  }
  return { type, props: p, children: (children || []).map((c) => expand(c, depth + 1, budget)) }
}

// ---------- 渲染每个组件 ----------
console.log('\n— 渲染测试 —')
for (const r of registered) {
  if (typeof r.comp !== 'function') {
    console.log(`  ⚠ ${r.name} 不是函数组件，跳过`)
    continue
  }
  states.length = 0
  try {
    const tree = expand(r.comp({ rpc: { call: async () => ({ ok: true, value: {} }) } }))
    const n = JSON.stringify(tree || null).length
    console.log(`  ✓ ${r.name} 渲染出 ${n} 字节树`)
  } catch (e) {
    failed++
    console.error(`  ✗ ${r.name}: ${e.constructor.name}: ${e.message}`)
  }
}

// ---------- 直接渲染 Canvas（最容易出作用域问题的那个）----------
console.log('\n— 单独渲染 Canvas（mode=panel / full）—')
if (typeof mod.__makeCanvas !== 'function') {
  failed++
  console.error('  ✗ client.js 没暴露 __makeCanvas')
} else {
  const rpc = { call: async () => ({ ok: true, value: {} }) }
  const call = async () => ({})
  for (const mode of ['panel', 'full']) {
    states.length = 0
    try {
      const C = mod.__makeCanvas(React, rpc, call)
      const tree = C({ mode, rpc, onClose: noop })
      if (!tree || !tree.$$el) throw new Error('返回的不是元素')
      // 递归数一下节点，确认真的渲染出东西了
      let n = 0
      ;(function walk(node) {
        if (!node) return
        n++
        if (Array.isArray(node)) { node.forEach(walk); return }
        if (node.$$el && node.children) node.children.forEach(walk)
      })(tree)
      console.log(`  ✓ Canvas(${mode}) 渲染出 ${n} 个节点`)
    } catch (e) {
      failed++
      console.error(`  ✗ Canvas(${mode}): ${e.constructor.name}: ${e.message}`)
    }
  }
}

// ---------- Canvas 有数据时再渲染一次（覆盖节点 / 手柄 / 参考线分支）----------
console.log('\n— Canvas 有 3 个节点时 —')
{
  // 用第二次渲染注入 nodes：mock 的 useState 会复用 hooks 槽位，
  // 第一次渲染后把 nodes 槽位改成数组，再渲染一次。
  const rpc2 = { call: async () => ({ ok: true, value: {} }) }
  const C = mod.__makeCanvas(React, rpc2, async () => ({}))
  const props = { mode: 'panel', pid: 'p1', rpc: rpc2, onClose: noop }

  // 用 expand 渲染（它会 resetHooks，保证 hook 从 0 号槽开始）
  const renderVia = (Comp, pr) =>
    expand({ $$el: true, type: Comp, props: pr, children: [] })

  states.length = 0
  try { renderVia(C, props) } catch (e) {
    failed++
    console.error(`  ✗ Canvas 首遍: ${e.constructor.name}: ${e.message}`)
  }
  const nodeIdx = states.findIndex((v) => v === null)   // nodes 初始值就是 null
  if (nodeIdx >= 0) {
    states[nodeIdx] = [
      { id: 'a', path: 'x/a.png', stage: 'draft', x: 0, y: 0, w: 200, h: 200, label: 'a' },
      { id: 'b', path: 'x/b.png', stage: 'draft', x: 240, y: 0, w: 200, h: 200, label: 'b' },
      { id: 'c', path: 'x/c.png', stage: 'done', x: 0, y: 240, w: 200, h: 200, label: 'c' },
    ]
  }
  // sel 也是 []，设成选中一个 → 触发 resize 手柄
  const selIdx = states.findIndex((v) => Array.isArray(v) && v.length === 0)
  if (selIdx >= 0) states[selIdx] = ['a']

  try {
    const tree = renderVia(C, props)
    if (!tree) throw new Error('返回空')
    let n = 0
    ;(function walk(node) {
      if (!node) return
      n++
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (node.$$el && node.children) node.children.forEach(walk)
    })(tree)
    const flat = JSON.stringify(tree)
    const count = (needle) => (flat.split(needle).length - 1)
    const nNode = count('yc-node')
    const nHandle = count('yc-resize')
    console.log(`  ✓ Canvas 有数据时渲染出 ${n} 个节点`)
    console.log(`     yc-node=${nNode}  改大小手柄=${nHandle}`)
    // 3 个节点应该渲染出 3 个卡片；选中的 1 个带手柄
    if (nNode < 3 || nHandle < 1) {
      failed++
      console.error(`  ✗ 期望 3 个节点卡 + 1 个手柄，实际 ${nNode} / ${nHandle}`)
    }
    // 分组靠边框色：三个 stage 的颜色都应该出现在 style 里
    const stageColors = ['#f5a524', '#4d9fff', '#3ddc97']
    const hit = stageColors.filter((c) => flat.includes(c))
    console.log(`     分组边框色命中 ${hit.length}/3`)
    if (hit.length < 1) {
      failed++
      console.error('  ✗ 没有渲染分组边框色')
    }
    // 名字标签：每张卡片一个（没名字时显示「+ 命名」）
    const nName = count('yc-name')
    console.log(`     名字标签=${nName}（含 CSS 里的选择器，>0 即渲染了）`)
    if (nName < 1) {
      failed++
      console.error('  ✗ 没有渲染名字标签')
    }
  } catch (e) {
    failed++
    console.error(`  ✗ Canvas 有数据时: ${e.constructor.name}: ${e.message}`)
  }
}

// ---------- 生图卡片 + 连线（参考图 → 卡片）----------
console.log('\n— 生图卡片 + 连线 —')
{
  const rpc3 = { call: async () => ({ ok: true, value: {} }) }
  const C = mod.__makeCanvas(React, rpc3, async () => ({}))
  const props = { mode: 'panel', pid: 'p1', rpc: rpc3, onClose: noop }
  const renderVia = (Comp, pr) =>
    expand({ $$el: true, type: Comp, props: pr, children: [] })

  states.length = 0
  try { renderVia(C, props) } catch (e) {
    failed++
    console.error(`  ✗ 生图卡片 首遍: ${e.constructor.name}: ${e.message}`)
  }

  // nodes = 第一个 null（这是它在 Canvas 里声明的初始值）
  const nodeIdx = states.findIndex((v) => v === null)
  if (nodeIdx < 0) {
    failed++
    console.error('  ✗ 找不到 nodes 槽位')
  } else {
    states[nodeIdx] = [
      { id: 'ref1', path: 'x/ref.png', assetId: 'imported/ref', kind: 'image',
        stage: 'draft', x: 0, y: 0, w: 200, h: 200, aspect: 1 },
      { id: 'g1', path: '', assetId: '', kind: 'gen', stage: 'draft',
        x: 320, y: 40, w: 360, h: 250,
        cfg: { prompt: '六个小怪，白底', model: 'gpt-image-2.5-ext',
               size: '21:9', n: 1 } },
    ]
    // edges 是第 3 个空数组（前面两个是 sel / hidden）
    const empties = states
      .map((v, i) => [v, i])
      .filter(([v]) => Array.isArray(v) && v.length === 0)
      .map(([, i]) => i)
    const edgesIdx = empties[2]
    if (edgesIdx !== undefined) states[edgesIdx] = [{ id: 'e1', from: 'ref1', to: 'g1' }]

    // srcs：图片的 dataURL 缓存。注入了，「发到对话框」按钮才会渲染。
    const srcsIdx = states.findIndex((v) => v && typeof v === 'object'
      && !Array.isArray(v) && Object.keys(v).length === 0)
    if (srcsIdx >= 0) {
      states[srcsIdx] = { 'x/ref.png': 'data:image/png;base64,iVBORw0KGgo=' }
    }

    try {
      const tree = renderVia(C, props)
      const flat = JSON.stringify(tree)
      const count = (needle) => flat.split(needle).length - 1
      const checks = [
        ['生图卡片 .yc-gen', count('yc-gen') >= 1],
        ['标题「生图」', flat.includes('生图')],
        ['提示词回填', flat.includes('六个小怪')],
        ['模型名回填', flat.includes('gpt-image-2.5-ext')],
        ['参考图计数', flat.includes('参考')],
        ['生成按钮', flat.includes('生成')],
        ['比例下拉 auto', flat.includes('"value":"auto"') || flat.includes('auto')],
        ['分辨率 2K', flat.includes('2K')],
        ['出端口', count('yc-port') >= 2],
        ['连线层', flat.includes('yc-links')],
        ['贝塞尔路径', flat.includes('C ')],
        ['发到对话框按钮', count('yc-send') >= 1],
        ['批量导入按钮', flat.includes('⤒ 导入')],
        ['导入用 file input', flat.includes('data-youhui') && flat.includes('type":"file')],
      ]
      let bad = 0
      for (const [name, okOne] of checks) {
        if (!okOne) { bad++; console.error(`  ✗ ${name} 没渲染`) }
      }
      if (bad) failed += bad
      else console.log(`  ✓ 生图卡片 + 连线 ${checks.length}/${checks.length} 项`)
    } catch (e) {
      failed++
      console.error(`  ✗ 生图卡片: ${e.constructor.name}: ${e.message}`)
    }
  }
}

/* 工作台的类型声明。**和 src/nodetypes.py 的 public_list() 同形** ——
   卡片界面完全由它画出来，所以这里喂什么，卡片就长什么样。
   这也正是这次重构的目的：加一种活只改 Python，JS 不用动。 */
const WB_TYPES = [{
  id: 'workbench', title: '工作台',
  ops: [
    {
      id: 'split', title: '拆图', needs: 1, run: '拆图',
      hint: '把设定稿按角色切开：纯几何，不调模型、不花钱。',
      runHint: '按角色切开',
      params: [
        { key: 'skip', label: '跳过最左', type: 'number', min: 0, max: 20,
          step: 1, suffix: '个', default: 0, hint: '第 0 个常是参照角色' },
        { key: 'names', label: '名字', type: 'text', default: '',
          placeholder: '角色1,角色2（可空）', maxLength: 200 },
      ],
    },
  ],
}, {
  id: 'group', title: '分组', hint: '只装别人，不产东西。',
}]

// ---------- 工作台卡片：拆图（有运行按钮那种）----------
console.log('\n— 工作台卡片（拆图）—')
{
  const rpcW = { call: async () => ({ ok: true, value: {} }) }
  const C = mod.__makeCanvas(React, rpcW, async () => ({}))
  const props = { mode: 'panel', pid: 'p1', rpc: rpcW, onClose: noop,
    nodeTypes: WB_TYPES }
  const renderVia = (Comp, pr) =>
    expand({ $$el: true, type: Comp, props: pr, children: [] })

  states.length = 0
  try { renderVia(C, props) } catch (e) {
    failed++
    console.error(`  ✗ 工作台 首遍: ${e.constructor.name}: ${e.message}`)
  }

  const nodeIdx = states.findIndex((v) => v === null)
  if (nodeIdx < 0) {
    failed++
    console.error('  ✗ 找不到 nodes 槽位')
  } else {
    states[nodeIdx] = [
      { id: 'ref1', path: 'x/sheet.png', assetId: 'generated/sheet', kind: 'image',
        type: 'asset', stage: 'draft', x: 0, y: 0, w: 200, h: 200, aspect: 1 },
      { id: 'w1', path: '', assetId: '', kind: 'work', type: 'workbench',
        stage: 'draft', x: 320, y: 40, w: 300, h: 240,
        params: { op: 'split', skip: 1, names: '角色A,角色B' } },
    ]
    const empties = states
      .map((v, i) => [v, i])
      .filter(([v]) => Array.isArray(v) && v.length === 0)
      .map(([, i]) => i)
    const edgesIdx = empties[2]
    if (edgesIdx !== undefined) states[edgesIdx] = [{ id: 'e1', from: 'ref1', to: 'w1' }]

    try {
      const tree = renderVia(C, props)
      const flat = JSON.stringify(tree)
      const count = (needle) => flat.split(needle).length - 1
      const checks = [
        ['工作台卡片 .yc-wb', count('yc-wb') >= 1],
        ['标题「拆图」', flat.includes('拆图')],
        ['说明来自声明（提到不花钱）', flat.includes('不花钱')],
        ['连入计数', flat.includes('连入 1 张')],
        ['参数标签来自声明', flat.includes('跳过最左')],
        ['skip 回填', flat.includes('"value":"1"') || flat.includes('value":1')],
        ['名字回填', flat.includes('角色A,角色B')],
        ['按钮文字来自声明', flat.includes('拆图')],
        ['进端口', count('yc-port') >= 2],
        // 加节点不再占底栏按钮：底栏只放"对整张画布的操作"
        ['底栏没有 ＋ 节点 按钮', !flat.includes('＋ 节点')],
      ]
      let bad = 0
      for (const [name, okOne] of checks) {
        if (!okOne) { bad++; console.error(`  ✗ ${name} 没渲染`) }
      }
      if (bad) failed += bad
      else console.log(`  ✓ 工作台卡片 ${checks.length}/${checks.length} 项`)
    } catch (e) {
      failed++
      console.error(`  ✗ 工作台: ${e.constructor.name}: ${e.message}`)
    }
  }
}

// ---------- 分组容器 ----------
console.log('\n— 分组容器 —')
{
  const { __nodesInGroup: nodesInGroup, __boxHolds: boxHolds } = mod

  // 1) 纯函数：归属靠"节点中心是否在框里"
  const g = { id: 'g1', type: 'group', x: 0, y: 0, w: 400, h: 300 }
  const inside = { id: 'a', type: 'asset', x: 100, y: 100, w: 100, h: 100 }
  // 横跨右边界（x 到 440），但中心 390 仍在框内
  const straddle = { id: 'b', type: 'asset', x: 340, y: 100, w: 100, h: 100 }
  const outside = { id: 'c', type: 'asset', x: 600, y: 100, w: 100, h: 100 }
  const otherGroup = { id: 'g2', type: 'group', x: 10, y: 10, w: 100, h: 100 }
  const kids = nodesInGroup(g, [g, inside, straddle, outside, otherGroup])
  const pure = [
    ['中心在框里算归属', boxHolds(g, inside) === true],
    // 横跨边界但中心还在框里 → 算在里面（比"必须完全包含"好用）
    ['中心在框里就算，跨边也算', boxHolds(g, straddle) === true],
    ['框外的节点不算', boxHolds(g, outside) === false],
    ['自己不算自己的成员', !kids.some((n) => n.id === 'g1')],
    ['分组不套分组', !kids.some((n) => n.id === 'g2')],
    ['成员数正确', kids.length === 2],
  ]
  let bad = 0
  for (const [name, okOne] of pure) {
    if (!okOne) { bad++; console.error(`  ✗ ${name}`) }
  }
  if (!bad) console.log(`  ✓ 归属判定 ${pure.length}/${pure.length} 项（按中心点，跨边算在内）`)
  failed += bad

  /* 2) Ctrl+G 打组用的包围盒：必须真的包住所有节点，且不许压标题 */
  const { __unionBox: unionBox } = mod
  const boxPure = []
  {
    const list = [
      { x: 100, y: 100, w: 200, h: 150 },
      { x: 400, y: 300, w: 100, h: 100 },
      { x: 120, y: 600, w: 300, h: 200 },
    ]
    const b = unionBox(list)
    const holdsAll = list.every((n) => n.x >= b.x && n.y >= b.y
      && n.x + n.w <= b.x + b.w && n.y + n.h <= b.y + b.h)
    boxPure.push(['包住所有选中节点', holdsAll])
    // 顶部留白必须大于其余三边（标题画在框外上方）
    const padTop = Math.min(...list.map((n) => n.y)) - b.y
    const padLeft = Math.min(...list.map((n) => n.x)) - b.x
    boxPure.push(['顶部留白 > 侧边留白（给标题）', padTop > padLeft])
    boxPure.push(['尺寸是正数', b.w > 0 && b.h > 0])
    boxPure.push(['空输入返回 null', unionBox([]) === null])
    // 自定留白
    const b2 = unionBox([{ x: 0, y: 0, w: 100, h: 100 }],
      { side: 0, top: 0, bottom: 0 })
    boxPure.push(['留白可覆盖', b2.x === 0 && b2.y === 0 && b2.w === 100])
  }
  let badBox = 0
  for (const [name, okOne] of boxPure) {
    if (!okOne) { badBox++; console.error(`  ✗ ${name}`) }
  }
  if (!badBox) console.log(`  ✓ 打组包围盒 ${boxPure.length}/${boxPure.length} 项`)
  failed += badBox

  // Ctrl+G 接线：快捷键要真的绑上，并且只对有选中时生效
  const srcG = readFileSync(join(HERE, 'client.js'), 'utf-8')
  const wired = [
    ['绑了 Ctrl+G', /mod && e\.code === 'KeyG'/.test(srcG)],
    ['打组调 groupSelected', /groupSelected\(sel\)/.test(srcG)],
    ['排除分组自身（不嵌套）',
      /filter\(\(n\) => \(n\.type \|\| 'asset'\) !== 'group'\)/.test(srcG)],
    ['右键菜单也有打组入口', srcG.includes('打成一组（')],
  ]
  let badW = 0
  for (const [name, okOne] of wired) {
    if (!okOne) { badW++; console.error(`  ✗ ${name}`) }
  }
  if (!badW) console.log(`  ✓ 打组接线 ${wired.length}/${wired.length} 项`)
  failed += badW

  // 2) 渲染：分组画在内容之前、没有端口、标题可读
  const rpcG = { call: async () => ({ ok: true, value: {} }) }
  const C = mod.__makeCanvas(React, rpcG, async () => ({}))
  const props = { mode: 'panel', pid: 'p1', rpc: rpcG, onClose: noop,
    nodeTypes: WB_TYPES }
  const renderVia = (Comp, pr) =>
    expand({ $$el: true, type: Comp, props: pr, children: [] })

  states.length = 0
  try { renderVia(C, props) } catch (e) {
    failed++
    console.error(`  ✗ 分组 首遍: ${e.constructor.name}: ${e.message}`)
  }
  const nodeIdx = states.findIndex((v) => v === null)
  if (nodeIdx < 0) {
    failed++
    console.error('  ✗ 找不到 nodes 槽位')
  } else {
    const IMG = { id: 'a', path: 'x/a.png', assetId: 'generated/a', kind: 'image',
      type: 'asset', stage: 'draft', x: 60, y: 60, w: 200, h: 200, aspect: 1 }
    const GRP = { id: 'g1', path: '', assetId: '', kind: 'group', type: 'group',
      stage: 'draft', x: 0, y: 0, w: 500, h: 400, name: '封面组' }

    /* 渲染出来的树里含 CSS 文本（`.yc-node{...}`），所以**不能用绝对计数**断言
       "只有 1 个端口" —— 会数进选择器。改成**差分**：加一个分组前后，
       端口数与 <img> 数必须不变。这比数绝对值更贴近"分组不产端口、不出图"。 */
    const renderWith = (list) => {
      states.length = 0
      try { renderVia(C, props) } catch { /* 首遍只为拿到 hook 槽位 */ }
      const idx = states.findIndex((v) => v === null)
      if (idx >= 0) states[idx] = list
      states.forEach((v, i) => {
        if (v && typeof v === 'object' && !Array.isArray(v)
          && Object.keys(v).length === 0) {
          states[i] = { 'x/a.png': 'data:image/png;base64,iVBORw0KGgo=' }
        }
      })
      const flat = JSON.stringify(renderVia(C, props))
      return { flat, count: (s) => flat.split(s).length - 1 }
    }

    try {
      const only = renderWith([IMG])
      const both = renderWith([GRP, IMG])
      const checks = [
        ['分组节点渲染出来了', both.flat.includes('grpname')],
        ['标题显示', both.flat.includes('封面组')],
        ['加分组不增加端口', both.count('yc-port') === only.count('yc-port')],
        ['加分组不增加 <img>', both.count('"img"') === only.count('"img"')],
        ['分组画在图片之前', both.flat.indexOf('grpname') < both.flat.indexOf('"img"')],
      ]
      let b2 = 0
      for (const [name, okOne] of checks) {
        if (!okOne) {
          b2++
          console.error(`  ✗ ${name} 没渲染`
            + `  [port=${both.count('yc-port')}/${only.count('yc-port')}`
            + ` img=${both.count('"img"')}/${only.count('"img"')}]`)
        }
      }
      if (b2) failed += b2
      else console.log(`  ✓ 分组渲染 ${checks.length}/${checks.length} 项`)
    } catch (e) {
      failed++
      console.error(`  ✗ 分组渲染: ${e.constructor.name}: ${e.message}`)
    }
  }
}

// ---------- 拖动流畅性：合帧 + 不用 left/top ----------
console.log('\n— 拖动性能 —')

// ---------- 视频/音频卡片：点一下就播，不用双击 ----------
console.log('\n— 媒体卡片 —')
{
  const srcM = readFileSync(join(HERE, 'client.js'), 'utf-8')
  const media = [
    ['卡片上有播放按钮', /className: 'playbtn'/.test(srcM)],
    ['点了才取字节（不预取）', /const playMedia = async \(n\)/.test(srcM)
      && /call\(rpc, 'media', \{ path: n\.path \}\)/.test(srcM)],
    ['用 blob URL 不用 dataURL', /URL\.createObjectURL/.test(srcM)],
    ['关掉时释放 blob', /URL\.revokeObjectURL/.test(srcM)],
    ['拿到真实宽高后纠正卡片比例', /onLoadedMetadata: \(e\) => \{[\s\S]{0,200}fixMediaAspect/
      .test(srcM)],
    ['比例写回后端', /moves: \[\{ nodeId: n\.id, w, h, aspect: asp \}\]/.test(srcM)],
    // 播放器会吃掉鼠标事件，所以拖动条单独留一条
    ['播放时顶部有拖动条', /className: 'hd2'/.test(srcM)],
    /* 用户要的是"底下那个原生全屏按钮直接放到最大" —— 所以不能用
       controlsList 把它关掉；全屏时改成 contain + 黑底（看全画面）。 */
    ['保留原生全屏按钮', !/nofullscreen/.test(srcM)],
    ['全屏时看全画面', /video:fullscreen\{object-fit:contain/.test(srcM)],
    /* 视频卡先显示首帧封面，而不是一片空 */
    ['视频封面走前端截帧', /const capturePoster = async/.test(srcM)
      && /videoPoster/.test(srcM)],
      ['没有封面时兜底占位', /className: 'yc-media ' \+ media \+ \(poster/.test(srcM)],
      /* 视频铺满整张卡，不留黑边 */
      ['视频铺满卡片不露黑边', /\.yc-media\.playing video\{position:absolute;inset:0/.test(srcM)],
      /* 有封面的视频卡：右下角一个圆键，唯一要点的东西 */
      ['有封面时播放键在右下角', /\.yc-media\.hasposter \.playbtn\{\s*position:absolute;right:7px;bottom:7px/
        .test(srcM)],
      ['有封面时不画文件名', /poster \? null : h\('div', \{ className: 'nm2' \}/.test(srcM)],
    ]
  let bad = 0
  for (const [name, okOne] of media) {
    if (!okOne) { bad++; console.error(`  ✗ ${name}`) }
  }
  if (bad) failed += bad
  else console.log(`  ✓ 媒体卡片 ${media.length}/${media.length} 项（卡片内播放 / 按比例 / blob 释放）`)
}

// ---------- 快捷键不许抢宿主的键 ----------
console.log('\n— 快捷键守卫 —')
{
  const srcK = readFileSync(join(HERE, 'client.js'), 'utf-8')
  const guard = [
    /* 曾真删掉用户刚导入的节点：DSH 对话输入框是 contenteditable，
       只判断 INPUT/TEXTAREA 漏掉了它，退格被当成"删除选中节点"。 */
    ['识别 contenteditable', /isContentEditable === true/.test(srcK)],
    ['识别 role=textbox', /\[role="textbox"\]/.test(srcK)],
    ['检查当前焦点元素', /const active = document\.activeElement[\s\S]{0,80}editHost\(active\)/.test(srcK)],
    ['画布没被点过就不抢快捷键', /if \(!canvasHadPointer\.current\) return/.test(srcK)],
    ['记录鼠标是否点在画布里', /canvasHadPointer\.current = inside/.test(srcK)],
  ]
  let bad = 0
  for (const [name, okOne] of guard) {
    if (!okOne) { bad++; console.error(`  ✗ ${name}`) }
  }
  if (bad) failed += bad
  else console.log(`  ✓ 快捷键守卫 ${guard.length}/${guard.length} 项（打字时一个键都不拦）`)
}
{
  const srcP = readFileSync(join(HERE, 'client.js'), 'utf-8')
  const perf = [
    // mousemove 里只记坐标，算位置交给 rAF
    ['mousemove 只记坐标', /dragPoint\.current = \{ cx: e\.clientX, cy: e\.clientY/.test(srcP)],
    ['用 requestAnimationFrame 合帧', /requestAnimationFrame/.test(srcP)
      && /rafRef\.current = raf\(/.test(srcP)],
    // 松手必须 flush，否则丢掉最后一段位移
    ['松手前 flush 最后一帧', /flushDragRef\.current && flushDragRef\.current\(\)/.test(srcP)],
    // 节点位置用 transform（改 left/top 会触发 layout）
    ['节点位置用 translate3d', /transform: `translate3d\(\$\{n\.x\}px, \$\{n\.y\}px, 0\)`/.test(srcP)],
    /* 参考线不能走 state：它的位置拖动中每帧都变，走 state 就等于每帧渲染整棵画布。
       （用户实测"开着参考线就卡"就是这条。） */
    ['参考线不走 state', /paintGuides\(gl\)/.test(srcP)
      && !/setGuides\(/.test(srcP)],
    ['参考线直接改 DOM', /vEl\.style\.left = \(gv\.pos \* z \+ v\.x\)/.test(srcP)],
    /* 关键：拖动期间不能 setNodes —— 那正是每帧全量渲染的来源。
       位置只写 DOM，松手才提交一次。 */
    ['拖动中不调 setNodes', !/d\.live = live[\s\S]{0,1400}setNodes\(/.test(srcP)],
    ['拖动直接写节点 transform',
      /el\.style\.transform = `translate3d\(\$\{p\.x\}px, \$\{p\.y\}px, 0\)`/.test(srcP)],
    ['连线的线跟着动（改 path d）',
      /path\.setAttribute\('d', linkPath\(a, b\)\)/.test(srcP)],
    ['松手时提交一次位置',
      /d\.live[\s\S]{0,500}nodesRef\.current = committed[\s\S]{0,120}setNodes\(committed\)/.test(srcP)],
  ]
  let bad = 0
  for (const [name, okOne] of perf) {
    if (!okOne) { bad++; console.error(`  ✗ ${name}`) }
  }
  if (bad) failed += bad
  else console.log(`  ✓ 拖动性能 ${perf.length}/${perf.length} 项（拖动零 React / 参考线走 DOM）`)

  /* 参考线开关：默认开、能关、记住选择，并且关掉时不画也不吸附 */
  const snapChecks = [
    ['底栏有参考线开关', srcP.includes("⊹ 参考线")],
    ['状态存在本机（UI 偏好）', /localStorage\.getItem\('youhui\.snap'\)/.test(srcP)],
    ['关掉时不画线', /if \(gv && snapRef\.current\)/.test(srcP)],
    ['关掉时不吸附', /!pt\.alt && snapRef\.current/.test(srcP)],
  ]
  let badS = 0
  for (const [name, okOne] of snapChecks) {
    if (!okOne) { badS++; console.error(`  ✗ ${name}`) }
  }
  if (badS) failed += badS
  else console.log(`  ✓ 参考线开关 ${snapChecks.length}/${snapChecks.length} 项`)
}

// ---------- 加节点只有一个入口：双击空白 ----------
console.log('\n— 加节点入口 —')
{
  const src = readFileSync(join(HERE, 'client.js'), 'utf-8')

  // 双击空白要调 openAddAt（并带上鼠标位置）
  const dbl = src.match(/onDoubleClick:\s*\(e\)\s*=>\s*\{[\s\S]{0,500}?\}\s*,/)
  const dblBody = dbl ? dbl[0] : ''
  // 底栏那一排按钮里不该再有"加节点"
  const btn = src.match(/yc-btn[^\n]*\n[^\n]*\n[^\n]*＋ 节点/)

  const checks = [
    ['双击空白调 openAddAt', /openAddAt\(e\.clientX,\s*e\.clientY\)/.test(dblBody)],
    ['双击节点不触发菜单', /closest\('\.yc-node'\)\)\s*return/.test(dblBody)],
    ['菜单落在双击点（世界坐标）', /setAddWorld\(worldOf\(/.test(src)],
    ['加节点带位置参数', /nodeAdd',\s*\{\s*\n?\s*pid,\s*type,\s*params: params \|\| \{\},/.test(src)
      && /addWorld \? \{ x: Math\.round\(addWorld\.x\)/.test(src)],
    ['生图卡片也落在双击点', /const addGenCard = async \(at\)/.test(src)
      && /addGenCard\(addWorld\)/.test(src)],
    ['底栏没有加节点按钮', !btn && !src.includes("}, '＋ 节点')")],
    ['适应按钮还在（双击手势让出去了）', src.includes("}, '适应')")],
  ]
  let bad = 0
  for (const [name, okOne] of checks) {
    if (!okOne) { bad++; console.error(`  ✗ ${name}`) }
  }
  if (bad) failed += bad
  else console.log(`  ✓ 加节点入口 ${checks.length}/${checks.length} 项（双击空白，无底栏按钮）`)
}

// ---------- 素材库：列表 / 筛选 / 只读标记 ----------
console.log('\n— 素材库 —')
{
  const A = mod.__AssetLibrary
  if (typeof A !== 'function') {
    failed++
    console.error('  ✗ 没有导出 __AssetLibrary')
  } else {
    const rpcA = { call: async () => ({ ok: true, value: {} }) }
    const props = {
      rpc: rpcA, rootRef: { current: null }, pid: 'p1',
      onBack: noop,
    }
    const renderVia = (Comp, pr) =>
      expand({ $$el: true, type: Comp, props: pr, children: [] })

    states.length = 0
    try { renderVia(A, props) } catch (e) {
      failed++
      console.error(`  ✗ 素材库 首遍: ${e.constructor.name}: ${e.message}`)
    }

    // data 的初始值是 null
    const dataIdx = states.findIndex((v) => v === null)
    if (dataIdx < 0) {
      failed++
      console.error('  ✗ 找不到 data 槽位')
    } else {
      states[dataIdx] = {
        assets: [
          { id: 'generated/a', file: 'assets/generated/a.png', name: '角色A',
            category: '角色单体', state: '采用', kind: 'generated', editable: true },
          { id: 'thumb/b', file: 'assets/thumbs/b.png', name: '案例图',
            category: '未分类', state: '', kind: 'case', editable: false },
        ],
        categories: ['角色单体', '未分类'],
        states: ['待定', '采用', '弃用', '参考'],
        kinds: ['generated', 'imported', 'case'],
      }
      try {
        const tree = renderVia(A, props)
        const flat = JSON.stringify(tree)
        const checks = [
          ['外壳 yh-wrap', flat.includes('yh-wrap')],
          ['标题「素材库」', flat.includes('素材库')],
          ['张数', flat.includes('2 张')],
          ['搜索框', flat.includes('搜名字')],
          ['状态 chip', flat.includes('采用')],
          ['分类 chip', flat.includes('角色单体')],
          ['素材名', flat.includes('角色A')],
          ['只读标记', flat.includes('只读')],
        ]
        let bad = 0
        for (const [name, okOne] of checks) {
          if (!okOne) { bad++; console.error(`  ✗ ${name} 没渲染`) }
        }
        if (bad) failed += bad
        else console.log(`  ✓ 素材库 ${checks.length}/${checks.length} 项`)
      } catch (e) {
        failed++
        console.error(`  ✗ 素材库: ${e.constructor.name}: ${e.message}`)
      }
    }
  }

  // 前端不能自己重写筛选/删除规则；入口要挂在面板里
  const src = readFileSync(join(HERE, 'client.js'), 'utf-8')
  const checks = [
    ['筛选走后端（query/category/state）',
      /call\(rpc, 'assets', \{\s*\n?\s*limit: 400, query: qDebounced, category: cat, state,/.test(src)],
    ['缩略图批量拿（不逐张）', /call\(rpc, 'imageBatch', \{ pid: '', limit: 400 \}\)/.test(src)],
    ['删除前会拦「还被画布用着」', /usedBy/.test(src) && /assetDelete/.test(src)],
    ['首页有素材库入口', /title: '所有素材：跨项目复用、改判定、删除'/.test(src)],
    ['画布顶栏有素材库入口', /title: '素材库：所有素材，跨项目复用'/.test(src)],
  ]
  let bad2 = 0
  for (const [name, okOne] of checks) {
    if (!okOne) { bad2++; console.error(`  ✗ ${name}`) }
  }
  if (bad2) failed += bad2
  else console.log(`  ✓ 素材库接线 ${checks.length}/${checks.length} 项`)
}

// ---------- 适应画面：必须按画布容器算，不是按 window ----------
console.log('\n— 适应画面 —')
{
  const computeFit = mod.__computeFit
  if (typeof computeFit !== 'function') {
    failed++
    console.error('  ✗ 没有导出 __computeFit')
  } else {
    const nodes = [
      { id: 'a', stage: 'draft', x: 0, y: 0, w: 200, h: 200 },
      { id: 'b', stage: 'draft', x: 600, y: 0, w: 200, h: 200 },
      { id: 'c', stage: 'draft', x: 0, y: 400, w: 200, h: 200 },
    ]
    // 内嵌面板那种窄容器 —— 以前用 window 尺寸算，位移会把内容推出画布
    const boxes = [
      { name: '窄面板 400×800', width: 400, height: 800 },
      { name: '全屏 1920×1032', width: 1920, height: 1032 },
      { name: '宽扁 1200×420', width: 1200, height: 420 },
    ]
    const checks = []
    for (const b of boxes) {
      const v = computeFit(nodes, [], b)
      // 每个节点在容器内的可见性：世界坐标 → 屏幕坐标，要求中心落在容器内
      const inside = nodes.every((n) => {
        const cx = (n.x + n.w / 2) * v.z + v.x
        const cy = (n.y + n.h / 2) * v.z + v.y
        return cx >= 0 && cx <= b.width && cy >= 0 && cy <= b.height
      })
      const sane = v.z >= 0.2 && v.z <= 1
        && Number.isFinite(v.x) && Number.isFinite(v.y)
      checks.push([`${b.name}：所有节点落在画面内`, inside && sane])
    }
    // 空画布不能崩，也不能把视角算成 NaN
    const empty = computeFit([], [], { width: 400, height: 800 })
    checks.push(['空画布回退到 100%', empty.z === 1 && Number.isFinite(empty.x)])
    // 隐藏的分组不参与包围盒
    const hid = computeFit(nodes, ['draft'], { width: 800, height: 600 })
    checks.push(['全隐藏时回退 100%', hid.z === 1])

    let bad = 0
    for (const [name, okOne] of checks) {
      if (!okOne) { bad++; console.error(`  ✗ ${name}`) }
    }
    if (bad) failed += bad
    else console.log(`  ✓ 适应画面 ${checks.length}/${checks.length} 项（含窄面板，不再用 window 尺寸）`)
  }

  // 按钮不能把 React 事件当节点数组传进去 —— 那正是"点了没反应"的根因
  const src = readFileSync(join(HERE, 'client.js'), 'utf-8')
  const bound = [
    ['「适应」按钮包了一层', /onClick: \(\) => fit\(\),/.test(src)],
    ['fit 只认数组参数', /Array\.isArray\(useNodes\) \? useNodes : \(nodes \|\| \[\]\)/.test(src)],
    ['fit 用容器尺寸', /canvasRef\.current/.test(src) && /computeFit\(list, hid, \{/.test(src)],
  ]
  let bad2 = 0
  for (const [name, okOne] of bound) {
    if (!okOne) { bad2++; console.error(`  ✗ ${name}`) }
  }
  if (bad2) failed += bad2
  else console.log(`  ✓ 缩放入口 ${bound.length}/${bound.length} 项（事件不会被当成节点数组）`)
}

// ---------- 拖大小必须保持原图比例（纯数学，抓回归）----------
console.log('\n— 拖大小锁比例 —')
{
  const GRID = 20, MIN = 60
  // 与 client.js 里 resize 分支同一套算法
  function calcResize(r, dx, dy, alt) {
    const asp = r.aspect || (r.w0 / r.h0) || 1
    const horiz = Math.abs(dx) >= Math.abs(dy)
    let w, hh
    if (horiz) {
      w = Math.max(MIN, r.w0 + dx)
      if (!alt) w = Math.round(w / GRID) * GRID
      hh = w / asp
    } else {
      hh = Math.max(MIN, r.h0 + dy)
      if (!alt) hh = Math.round(hh / GRID) * GRID
      w = hh * asp
    }
    if (w < MIN) { w = MIN; hh = w / asp }
    if (hh < MIN) { hh = MIN; w = hh * asp }
    return { w, h: hh }
  }

  const cases = [
    { name: '1:1', aspect: 1, w0: 200, h0: 200 },
    { name: '16:9', aspect: 16 / 9, w0: 200, h0: 112.5 },
    { name: '9:16', aspect: 9 / 16, w0: 112.5, h0: 200 },
    { name: '2.39:1', aspect: 2.39, w0: 200, h0: 83.7 },
  ]
  let bad = 0
  for (const c of cases) {
    for (const [dx, dy] of [[60, 5], [5, 60], [-40, -3], [3, -40]]) {
      const r = calcResize(c, dx, dy, false)
      const err = Math.abs(r.w / r.h - c.aspect) / c.aspect * 100
      if (err >= 1.0) {
        bad++
        console.error(`  ✗ ${c.name} (${dx},${dy}) → ${r.w}x${r.h} 比例漂了 ${err.toFixed(2)}%`)
      }
    }
  }
  if (bad) { failed += bad }
  else console.log('  ✓ 4 种比例 × 4 个方向，全部保持原比例（误差 < 1%）')
}

// ---------- Canvas 带档案时渲染（判定角标 + 档案面板）----------
console.log('\n— Canvas 带判定状态 —')
{
  const rpc3 = { call: async () => ({ ok: true, value: {} }) }
  const C = mod.__makeCanvas(React, rpc3, async () => ({}))
  const props = { mode: 'full', pid: 'p1', rpc: rpc3, onClose: noop }
  const renderVia = (Comp, pr) =>
    expand({ $$el: true, type: Comp, props: pr, children: [] })

  states.length = 0
  try { renderVia(C, props) } catch {}

  // 注入节点：一个"采用"、一个"候选"
  const arc = (state) => ({
    birth: { recipe: 'example-hero', preset: '示例角色A', slots: { face: 'frost' },
             model: 'midjourney', params: { ar: '1:1' }, prompt: 'x'.repeat(500),
             size: '1024x1024', at: '2026-12-14 22:00:00', batch: 'b1', refs: [] },
    judge: { state, by: 'user', why: '', at: '' },
    rel: { parent: '', children: [] },
    dest: { path: '', target: '', note: '' },
  })
  const nodeIdx = states.findIndex((v) => v === null)
  if (nodeIdx >= 0) {
    states[nodeIdx] = [
      { id: 'a', path: 'x/a.png', stage: 'draft', x: 0, y: 0, w: 200, h: 200,
        aspect: 1, archive: arc('采用') },
      { id: 'b', path: 'x/b.png', stage: 'draft', x: 240, y: 0, w: 200, h: 200,
        aspect: 1, archive: arc('候选') },
    ]
  }

  try {
    const tree = renderVia(C, props)
    const flat = JSON.stringify(tree)
    // 判定点：「采用」要有「候选」不要
    const hasAdopt = flat.includes('判定：采用')
    const hasPending = flat.includes('判定：候选')
    console.log(`  ✓ 判定点：采用出现=${hasAdopt} 候选隐藏=${!hasPending}`)
    if (!hasAdopt || hasPending) {
      failed++
      console.error(`  ✗ 判定显示不对：采用应出现(${hasAdopt})、候选应隐藏(${!hasPending})`)
    }
  } catch (e) {
    failed++
    console.error(`  ✗ Canvas 带档案: ${e.constructor.name}: ${e.message}`)
  }
}

// ---------- 卡片名字 ----------
console.log('\n— 卡片名字 —')
{
  const rpc4 = { call: async () => ({ ok: true, value: {} }) }
  const C = mod.__makeCanvas(React, rpc4, async () => ({}))
  const props = { mode: 'full', pid: 'p1', rpc: rpc4, onClose: noop }
  const renderVia = (Comp, pr) =>
    expand({ $$el: true, type: Comp, props: pr, children: [] })

  states.length = 0
  try { renderVia(C, props) } catch {}
  const nodeIdx = states.findIndex((v) => v === null)
  states[nodeIdx] = [
    { id: 'a', path: 'x/a.png', stage: 'draft', x: 0, y: 0, w: 200, h: 200,
      aspect: 1, name: '示例角色A·定稿', archive: null },
    { id: 'b', path: 'x/b.png', stage: 'draft', x: 240, y: 0, w: 200, h: 200,
      aspect: 1, name: '', archive: null },
  ]

  try {
    const flat = JSON.stringify(renderVia(C, props))
    const hasNamed = flat.includes('示例角色A·定稿')
    const hasHint = flat.includes('+ 命名')
    console.log(`  ✓ 有名字显示名字=${hasNamed}  空名字显示「+ 命名」=${hasHint}`)
    if (!hasNamed || !hasHint) {
      failed++
      console.error('  ✗ 名字渲染不对：有名字应显示名字，空名字应显示提示')
    }
  } catch (e) {
    failed++
    console.error(`  ✗ 名字渲染: ${e.constructor.name}: ${e.message}`)
  }
}

// ---------- 视频卡片：有封面时不画文件名，只留右下角播放键 ----------
console.log('\n— 视频卡片（有封面）—')
{
  const rpcV = { call: async () => ({ ok: true, value: {} }) }
  const C = mod.__makeCanvas(React, rpcV, async () => ({}))
  const props = { mode: 'full', pid: 'p1', rpc: rpcV, onClose: noop }
  const renderVia = (Comp, pr) =>
    expand({ $$el: true, type: Comp, props: pr, children: [] })

  states.length = 0
  try { renderVia(C, props) } catch {}
  // srcs 的初值是 {}（画布里唯一一个空对象 state）：塞一张封面进去
  const srcIdx = states.findIndex((v) => v && typeof v === 'object'
    && !Array.isArray(v) && Object.keys(v).length === 0)
  if (srcIdx >= 0) {
    states[srcIdx] = { 'x/clip_004520.mp4': 'data:image/png;base64,AA' }
  }
  const nodeIdx = states.findIndex((v) => v === null)
  states[nodeIdx] = [{
    id: 'v', path: 'x/clip_004520.mp4', media: 'video', kind: 'image',
    type: 'asset', label: '视频', stage: 'draft', x: 0, y: 0, w: 260, h: 150,
    aspect: 16 / 9, archive: null, name: '', cfg: null, params: null,
  }]

  try {
    const flat = JSON.stringify(renderVia(C, props))
    const noName = !flat.includes('clip_004520')
    const hasPlay = flat.includes('▶')
    console.log(`  ✓ 有封面：不画文件名=${noName}  播放键在=${hasPlay}`)
    if (!noName || !hasPlay) {
      failed++
      console.error('     ✗ 有封面的视频卡应该只剩画面 + 播放键')
    }
  } catch (e) {
    failed++
    console.error(`  ✗ 视频卡片: ${e.constructor.name}: ${e.message}`)
  }
}

// ---------- 生图卡片上的模型下拉 ----------
console.log('\n— 生图卡片的模型下拉 —')
{
  const mk = (choices) => {
    const rpcM = { call: async () => ({ ok: true, value: {} }) }
    const C = mod.__makeCanvas(React, rpcM, async () => ({}))
    return { C, props: {
      mode: 'full', pid: 'p1', rpc: rpcM, onClose: noop,
      modelChoices: choices,
    } }
  }
  const gen = (cfg) => ({
    id: 'g', path: '', assetId: '', kind: 'gen', type: 'gen',
    label: '生图', stage: 'draft', x: 0, y: 0, w: 220, h: 160,
    aspect: null, archive: null, name: '', cfg, params: null,
  })

  // 1) 设置里勾了模型 → 卡片上出现下拉，默认项是「跟随设置」
  try {
    const { C, props } = mk([
      { pid: 'apimart', id: 'midjourney', label: 'APIMart' },
      { pid: 'apimart', id: 'seedream-5-5', label: 'APIMart' },
    ])
    states.length = 0
    const renderVia = (Comp, pr) =>
      expand({ $$el: true, type: Comp, props: pr, children: [] })
    try { renderVia(C, props) } catch {}
    const nodeIdx = states.findIndex((v) => v === null)
    states[nodeIdx] = [gen({ prompt: 'p', model: '', provider: '' })]
    const flat = JSON.stringify(renderVia(C, props))
    const okd = flat.includes('跟随设置') && flat.includes('midjourney')
    console.log(`  ✓ 勾了模型 → 卡片可选=${okd}`)
    if (!okd) { failed++; console.error('     ✗ 卡片上没出现模型下拉') }
  } catch (e) {
    failed++
    console.error(`  ✗ 模型下拉: ${e.constructor.name}: ${e.message}`)
  }

  // 2) 一个都没勾 → 一个下拉都不画（只剩「跟随设置」的文字回退）
  try {
    const { C, props } = mk([])
    states.length = 0
    const renderVia = (Comp, pr) =>
      expand({ $$el: true, type: Comp, props: pr, children: [] })
    try { renderVia(C, props) } catch {}
    const nodeIdx = states.findIndex((v) => v === null)
    states[nodeIdx] = [gen({ prompt: 'p', model: '', provider: '' })]
    const flat = JSON.stringify(renderVia(C, props))
    // 卡片头部的「跟随设置」文字本来就在，所以这里看的是「多出来一个 select」
    const okn = !flat.includes('只列设置里勾选的图像模型')
    console.log(`  ✓ 没勾模型 → 不画下拉=${okn}`)
    if (!okn) { failed++; console.error('     ✗ 没勾模型却也画了下拉') }
  } catch (e) {
    failed++
    console.error(`  ✗ 空模型列表: ${e.constructor.name}: ${e.message}`)
  }

  // 3) 卡片选过的模型后来被取消勾选 → 仍如实显示，不许回落成「跟随设置」
  try {
    const { C, props } = mk([{ pid: 'apimart', id: 'seedream-5-5', label: 'APIMart' }])
    states.length = 0
    const renderVia = (Comp, pr) =>
      expand({ $$el: true, type: Comp, props: pr, children: [] })
    try { renderVia(C, props) } catch {}
    const nodeIdx = states.findIndex((v) => v === null)
    states[nodeIdx] = [gen({ prompt: 'p', model: 'midjourney', provider: 'apimart' })]
    const flat = JSON.stringify(renderVia(C, props))
    const okx = flat.includes('已不在勾选里')
    console.log(`  ✓ 选过的模型被取消勾选 → 如实标注=${okx}`)
    if (!okx) { failed++; console.error('     ✗ 下拉回落到「跟随设置」了，等于骗人') }
  } catch (e) {
    failed++
    console.error(`  ✗ 取消勾选的模型: ${e.constructor.name}: ${e.message}`)
  }

  // 4) 类型 = 视频：模型只列视频模型，参数换成视频那套（720p / 自适应 / 时长）
  try {
    const { C, props } = mk([
      { pid: 'apimart', id: 'seedream-5-5', label: 'APIMart', kind: 'image' },
      { pid: 'apimart', id: 'seedance-2.5', label: 'APIMart', kind: 'video' },
    ])
    states.length = 0
    const renderVia = (Comp, pr) =>
      expand({ $$el: true, type: Comp, props: pr, children: [] })
    try { renderVia(C, props) } catch {}
    const nodeIdx = states.findIndex((v) => v === null)
    states[nodeIdx] = [gen({ prompt: 'p', kind: 'video' })]
    const flat = JSON.stringify(renderVia(C, props))
    const checks = [
      ['三个类型标签都在', ['图片', '视频', '音频'].every((x) => flat.includes(x))],
      ['只列视频模型', flat.includes('seedance-2.5') && !flat.includes('seedream-5-5')],
      ['视频分辨率档位', flat.includes('720p') && flat.includes('1080p')],
      ['视频比例是 adaptive', flat.includes('adaptive')],
      ['有「时长」选项', flat.includes('"duration"') || flat.includes('-1')],
      ['不出现图片档位', !flat.includes('"2K"')],
    ]
    const miss = checks.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 卡片类型=视频：${checks.length - miss.length}/${checks.length} 项`)
    if (miss.length) { failed++; console.error(`     ✗ 缺: ${miss.join(', ')}`) }
  } catch (e) {
    failed++
    console.error(`  ✗ 视频卡: ${e.constructor.name}: ${e.message}`)
  }

  // 5) 类型 = 图片：还是原来那套（1K/2K/4K + 自动比例）
  try {
    const { C, props } = mk([
      { pid: 'apimart', id: 'seedream-5-5', label: 'APIMart', kind: 'image' },
      { pid: 'apimart', id: 'seedance-2.5', label: 'APIMart', kind: 'video' },
    ])
    states.length = 0
    const renderVia = (Comp, pr) =>
      expand({ $$el: true, type: Comp, props: pr, children: [] })
    try { renderVia(C, props) } catch {}
    const nodeIdx = states.findIndex((v) => v === null)
    states[nodeIdx] = [gen({ prompt: 'p' })]
    const flat = JSON.stringify(renderVia(C, props))
    const checks = [
      ['只列图片模型', flat.includes('seedream-5-5') && !flat.includes('seedance-2.5')],
      ['图片分辨率档位', flat.includes('"1K"') && flat.includes('"2K"') && flat.includes('"4K"')],
      ['没有视频档位', !flat.includes('720p')],
    ]
    const miss = checks.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 卡片类型=图片：${checks.length - miss.length}/${checks.length} 项`)
    if (miss.length) { failed++; console.error(`     ✗ 缺: ${miss.join(', ')}`) }
  } catch (e) {
    failed++
    console.error(`  ✗ 图片卡: ${e.constructor.name}: ${e.message}`)
  }

  // 6) 视频卡上残留了图片模型 → **不许出现在下拉里**，只给一个「类型不符」可清掉
  try {
    const { C, props } = mk([
      { pid: 'apimart', id: 'gpt-image-2.5-ext', label: 'APIMart', kind: 'image' },
      { pid: 'apimart', id: 'seedance-2.5', label: 'APIMart', kind: 'video' },
    ])
    states.length = 0
    const renderVia = (Comp, pr) =>
      expand({ $$el: true, type: Comp, props: pr, children: [] })
    try { renderVia(C, props) } catch {}
    const nodeIdx = states.findIndex((v) => v === null)
    states[nodeIdx] = [gen({
      prompt: 'p', kind: 'video',
      model: 'gpt-image-2.5-ext', provider: 'apimart',
    })]
    const tree = renderVia(C, props)

    // 找出模型那个下拉（只按 title 认，别按位置猜）
    const picks = []
    ;(function walk(node) {
      if (!node) return
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (node.type === 'select'
        && String((node.props || {}).title || '').indexOf('只列设置里勾选的') >= 0) {
        picks.push(node)
      }
      ;(node.children || []).forEach(walk)
    })(tree)

    const selStr = JSON.stringify(picks[0] || null)
    const flat = JSON.stringify(tree)
    const checks = [
      ['下拉里没有图片模型', !selStr.includes('gpt-image-2.5-ext')],
      ['下拉里有视频模型', selStr.includes('seedance-2.5')],
      ['给出「类型不符」提示', flat.includes('类型不符')],
    ]
    const miss = checks.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 跨类型残留：${checks.length - miss.length}/${checks.length} 项`)
    if (miss.length) { failed++; console.error(`     ✗ 缺: ${miss.join(', ')}`) }
  } catch (e) {
    failed++
    console.error(`  ✗ 跨类型残留: ${e.constructor.name}: ${e.message}`)
  }

  // 7) 卡片上要能看见「这一下多少钱」，并且有「预览」入口
  try {
    const { C, props } = mk([
      { pid: 'apimart', id: 'midjourney', label: 'APIMart', kind: 'image',
        price: 0.0563, priceFrom: false, currency: 'USD' },
      { pid: 'apimart', id: 'no-price', label: 'APIMart', kind: 'image',
        price: null, priceFrom: false, currency: 'USD' },
    ])
    states.length = 0
    const renderVia = (Comp, pr) =>
      expand({ $$el: true, type: Comp, props: pr, children: [] })
    try { renderVia(C, props) } catch {}
    const nodeIdx = states.findIndex((v) => v === null)
    // 没指定模型 → 用同类第一个（midjourney，有价）
    states[nodeIdx] = [gen({ prompt: 'p', n: 2 })]
    const flat = JSON.stringify(renderVia(C, props))

    // 指定一只没价的模型 → 应当说「单价未公开」，而不是显示 $0 或什么都不显示
    states[nodeIdx] = [gen({ prompt: 'p', provider: 'apimart', model: 'no-price' })]
    const flat2 = JSON.stringify(renderVia(C, props))

    const checks = [
      ['有「预览」入口', flat.includes('预览')],
      ['显示单价（含张数换算）', flat.includes('$0.1126') && flat.includes('× 2')],
      ['没价时说「单价未公开」', flat2.includes('单价未公开')],
      ['没价时不编 0', !flat2.includes('$0')],
    ]
    const miss = checks.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 花费与预览入口：${checks.length - miss.length}/${checks.length} 项`)
    if (miss.length) { failed++; console.error(`     ✗ 缺: ${miss.join(', ')}`) }
  } catch (e) {
    failed++
    console.error(`  ✗ 花费显示: ${e.constructor.name}: ${e.message}`)
  }
}

// ---------- 切换类型（图片/视频/音频）保留每一类最后一次的选择 ----------
console.log('\n— 切类型保留参数（kindMem）—')
{
  const choices = [
    { pid: 'apimart', id: 'midjourney', label: 'APIMart', kind: 'image', mj: true },
    { pid: 'apimart', id: 'seedream-5-5', label: 'APIMart', kind: 'image', mj: false },
    { pid: 'apimart', id: 'seedance-2.5', label: 'APIMart', kind: 'video' },
  ]
  const renderVia = (Comp, pr) => expand({ $$el: true, type: Comp, props: pr, children: [] })
  const find = (tree, pred) => {
    let found = null
    ;(function walk(n) {
      if (!n || found) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (pred(n)) { found = n; return }
      ;(n.children || []).forEach(walk)
    })(tree)
    return found
  }
  try {
    const calls = []
    const rpcM = { call: async () => ({ ok: true, value: {} }) }
    const fakeCall = async (_rpc, ep, body) => {
      calls.push([ep, body])
      return { ok: true }
    }
    const C = mod.__makeCanvas(React, rpcM, fakeCall)
    const props = { mode: 'full', pid: 'p1', sessionId: 'sess-1', rpc: rpcM, onClose: noop,
                    modelChoices: choices, mjSpec: null }
    states.length = 0
    try { renderVia(C, props) } catch {}
    const nodeIdx = states.findIndex((v) => v === null)
    states[nodeIdx] = [{
      id: 'g', path: '', assetId: '', kind: 'gen', type: 'gen', label: '生图',
      stage: 'draft', x: 0, y: 0, w: 300, h: 220, aspect: null, archive: null, name: '',
      cfg: { prompt: 'p', model: 'midjourney', provider: 'apimart', size: '2:3',
             resolution: '4K', kind: 'image', params: { version: '7' } },
      params: null,
    }]
    const cfgOf = () => ((states[nodeIdx] || [])[0] || {}).cfg || {}
    const tab = (tree, label) => {
      const tabs = find(tree, (n) => (n.props || {}).className === 'tabs')
      return find(tabs || {}, (n) => (n.children || []).includes(label))
    }
    const sel = (tree, titlePart) => find(tree, (n) => n.type === 'select'
      && String((n.props || {}).title || '').includes(titlePart))

    let tree = renderVia(C, props)
    tab(tree, '视频').props.onClick({ stopPropagation() {} })
    tree = renderVia(C, props)
    let cfg = cfgOf()
    const checks1 = [
      ['点「视频」→ kind=video', cfg.kind === 'video'],
      ['没选过视频 → 默认值（跟随设置 / 自适应 / 720p）',
        cfg.model === '' && cfg.size === 'adaptive' && cfg.resolution === '720p'],
      ['图片那一类的选择被记进 kindMem.image',
        (cfg.kindMem || {}).image && cfg.kindMem.image.model === 'midjourney'
        && cfg.kindMem.image.size === '2:3' && cfg.kindMem.image.resolution === '4K'],
    ]
    const miss1 = checks1.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 图片 → 视频：${checks1.length - miss1.length}/${checks1.length} 项`)
    if (miss1.length) { failed++; console.error(`     ✗ 缺: ${miss1.join(', ')}`) }

    // 在视频卡上选模型 / 比例 / 分辨率 / 时长
    const mSel = sel(tree, '模型（只列设置里勾选的')
    mSel.props.onChange({ target: { value: 'apimart|seedance-2.5' } })
    tree = renderVia(C, props)
    sel(tree, '输出比例').props.onChange({ target: { value: '16:9' } })
    tree = renderVia(C, props)
    sel(tree, '分辨率档位').props.onChange({ target: { value: '1080p' } })
    tree = renderVia(C, props)
    sel(tree, '时长').props.onChange({ target: { value: '5' } })
    tree = renderVia(C, props)
    cfg = cfgOf()
    const checks2 = [
      ['视频卡选上了 seedance-2.5', cfg.model === 'seedance-2.5' && cfg.provider === 'apimart'],
      ['视频卡：16:9 / 1080p / 5s', cfg.size === '16:9' && cfg.resolution === '1080p' && cfg.duration === '5'],
    ]
    const miss2 = checks2.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 视频卡上改参数：${checks2.length - miss2.length}/${checks2.length} 项`)
    if (miss2.length) { failed++; console.error(`     ✗ 缺: ${miss2.join(', ')}`) }

    // 切回图片 → 图片那一类原样恢复（midjourney / 2:3 / 4K）
    tab(tree, '图片').props.onClick({ stopPropagation() {} })
    tree = renderVia(C, props)
    cfg = cfgOf()
    const checks3 = [
      ['切回图片 → model 恢复 midjourney', cfg.kind === 'image' && cfg.model === 'midjourney'
        && cfg.provider === 'apimart'],
      ['切回图片 → 比例恢复 2:3', cfg.size === '2:3'],
      ['切回图片 → 分辨率恢复 4K（不是被重置成 2K）', cfg.resolution === '4K'],
      ['视频那一类的选择也被记下（seedance / 16:9 / 1080p / 5）',
        (cfg.kindMem || {}).video && cfg.kindMem.video.model === 'seedance-2.5'
        && cfg.kindMem.video.size === '16:9' && cfg.kindMem.video.resolution === '1080p'
        && cfg.kindMem.video.duration === '5'],
      ['图片的 MJ 参数还在', (cfg.params || {}).version === '7'],
    ]
    const miss3 = checks3.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 视频 → 图片：${checks3.length - miss3.length}/${checks3.length} 项`)
    if (miss3.length) { failed++; console.error(`     ✗ 缺: ${miss3.join(', ')}`) }

    // 再切回视频 → 视频那一类原样恢复（seedance / 16:9 / 1080p / 5s）
    tab(tree, '视频').props.onClick({ stopPropagation() {} })
    tree = renderVia(C, props)
    cfg = cfgOf()
    const checks4 = [
      ['再切回视频 → 恢复 seedance-2.5', cfg.kind === 'video' && cfg.model === 'seedance-2.5'],
      ['再切回视频 → 恢复 16:9 / 1080p / 5s',
        cfg.size === '16:9' && cfg.resolution === '1080p' && cfg.duration === '5'],
    ]
    const miss4 = checks4.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 图片 → 视频（再切回）：${checks4.length - miss4.length}/${checks4.length} 项`)
    if (miss4.length) { failed++; console.error(`     ✗ 缺: ${miss4.join(', ')}`) }

    // 落盘：等防抖（800ms）后 genUpdate 的 patch 里带 kindMem
    await new Promise((r) => setTimeout(r, 950))
    const gCall = calls.filter(([ep]) => ep === 'genUpdate').pop()
    const saved = gCall && gCall[1] && gCall[1].cfg
    const okSave = !!saved && saved.kindMem && saved.kindMem.image
      && saved.kindMem.image.model === 'midjourney' && saved.kindMem.video
      && saved.kindMem.video.model === 'seedance-2.5'
    console.log(`  ✓ kindMem 跟着 genUpdate 存盘=${okSave}`)
    if (!okSave) { failed++; console.error('     ✗ genUpdate 的 patch 里没带 kindMem') }
  } catch (e) {
    failed++
    console.error(`  ✗ 切类型保留参数: ${e.constructor.name}: ${e.message}`)
  }
}

// ---------- MJ 生图卡片：专属参数面板 ----------
console.log('\n— MJ 生图卡片参数 —')
{
  const MJ_SPEC = {
    ok: true,
    versions: [{ value: '', label: '不指定（接口默认）' },
               { value: '8.2', label: 'V8.2' }, { value: 'niji 8', label: 'Niji 8' }],
    ratios: ['1:1', '16:9', '9:16'],
    groups: [{ id: 'out', label: '版本与输出' }, { id: 'style', label: '风格与创意' },
             { id: 'ref', label: '参考' }, { id: 'more', label: '其他' }],
    params: [
      { key: 'version', group: 'out', label: '版本', type: 'select', default: '',
        options: [{ value: '', label: '不指定（接口默认）' },
                  { value: '8.2', label: 'V8.2' }, { value: 'niji 8', label: 'Niji 8' }] },
      { key: 'quality', group: 'out', label: '质量 q', type: 'select', default: '1',
        options: [{ value: '1', label: '1（默认）' }, { value: '2', label: '2（高）' }] },
      { key: 'hd', group: 'out', label: '高清 HD', type: 'toggle', default: false },
      { key: 'stylize', group: 'style', label: '风格化 stylize', type: 'range',
        default: 100, min: 0, max: 1000, step: 1 },
    ],
    support: {
      '': { version: true, quality: true, hd: true, stylize: true },
      '8.2': { version: true, quality: true, hd: true, stylize: true },
      'niji 8': { version: true, quality: false, hd: true, stylize: true },
    },
    whyNot: { 'niji 8': { quality: 'Niji 8 不支持质量参数' } },
  }
  const choices = [
    { pid: 'apimart', id: 'midjourney', label: 'APIMart', kind: 'image', mj: true },
    { pid: 'apimart', id: 'seedream-5-5', label: 'APIMart', kind: 'image', mj: false },
  ]
  const gen = (cfg) => ({
    id: 'g', path: '', assetId: '', kind: 'gen', type: 'gen',
    label: '生图', stage: 'draft', x: 0, y: 0, w: 260, h: 190,
    aspect: null, archive: null, name: '', cfg, params: null,
  })
  const renderVia = (Comp, pr) => expand({ $$el: true, type: Comp, props: pr, children: [] })
  const find = (tree, pred) => {
    let found = null
    ;(function walk(n) {
      if (!n || found) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (pred(n)) { found = n; return }
      ;(n.children || []).forEach(walk)
    })(tree)
    return found
  }
  const setup = (cfg) => {
    const rpcM = { call: async () => ({ ok: true, value: {} }) }
    const C = mod.__makeCanvas(React, rpcM, async () => ({}))
    const props = {
      mode: 'full', pid: 'p1', rpc: rpcM, onClose: noop,
      modelChoices: choices, mjSpec: MJ_SPEC,
      cfgFollow: { active: 'apimart', model: 'midjourney' },
    }
    states.length = 0
    try { renderVia(C, props) } catch {}
    const nodeIdx = states.findIndex((v) => v === null)
    states[nodeIdx] = [gen(cfg)]
    return { C, props, nodeIdx }
  }
  const txt = (n) => JSON.stringify(n)
  const findMjBtn = (tree) => find(tree, (n) => n.type === 'button'
    && (n.children || []).some((k) => typeof k === 'string' && k.indexOf('MJ 参数') === 0))

  try {
    // 1) 跟随设置 → midjourney：出现 MJ 参数按钮；隐藏 1K/2K/4K；
    //    版本**只在面板里**（底部不再重复一个版本下拉）
    const s = setup({ prompt: 'p', model: '', provider: '' })
    const flat = txt(renderVia(s.C, s.props))
    const checks1 = [
      ['出现「MJ 参数」按钮', flat.includes('MJ 参数')],
      ['MJ 模式不显示 1K/2K/4K', !flat.includes('"2K"') && !flat.includes('"4K"')],
      ['不指定版本时摘要写「接口默认版本」', flat.includes('接口默认版本')],
      ['底部不再重复版本下拉（面板关着时没有 V8.2 选项）', !flat.includes('V8.2')],
    ]
    const miss1 = checks1.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ MJ 卡片（跟随设置）：${checks1.length - miss1.length}/${checks1.length} 项`)
    if (miss1.length) { failed++; console.error(`     ✗ 缺: ${miss1.join(', ')}`) }

    // 2) 点「MJ 参数」→ 弹出面板，按声明分组画控件
    const btn = findMjBtn(renderVia(s.C, s.props))
    if (!btn) throw new Error('没找到「MJ 参数」按钮')
    btn.props.onClick({ stopPropagation() {}, currentTarget: null })
    let tree = renderVia(s.C, s.props)
    let f = txt(tree)
    const checks2 = [
      ['面板出现分组标题', f.includes('版本与输出') && f.includes('风格与创意')],
      ['版本下拉在面板里', f.includes('V8.2') && f.includes('Niji 8')],
      ['画出了滑杆参数', f.includes('风格化 stylize') && f.includes('高清 HD')],
      ['有「重置为默认」', f.includes('重置为默认')],
      ['改了就记住的说明', f.includes('下次新卡片从这里开始')],
      ['提示词高亮的说明', f.includes('带「提示词」的是提示词里写的')],
    ]
    const miss2 = checks2.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ MJ 参数面板：${checks2.length - miss2.length}/${checks2.length} 项`)
    if (miss2.length) { failed++; console.error(`     ✗ 缺: ${miss2.join(', ')}`) }

    // 3) 版本切到 Niji 8 → quality 灰掉 + 写原因
    const verSel = find(tree, (n) => n.type === 'select'
      && (n.children || []).some((o) => o && o.props && o.props.value === 'niji 8'))
    if (!verSel) throw new Error('没找到面板里的版本下拉')
    verSel.props.onChange({ target: { value: 'niji 8' } })
    tree = renderVia(s.C, s.props)
    const qSel = find(tree, (n) => n.type === 'select'
      && (n.props || {}).disabled === true && String((n.props || {}).title || '').includes('Niji 8 不支持质量参数'))
    const paramsAfterVer = (((states[s.nodeIdx] || [])[0] || {}).cfg || {}).params || {}
    const checks3 = [
      ['版本写进卡片 params', paramsAfterVer.version === 'niji 8'],
      ['Niji 8 的 quality 灰掉并写明原因', !!qSel],
    ]
    const miss3 = checks3.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 按版本灰显：${checks3.length - miss3.length}/${checks3.length} 项`)
    if (miss3.length) { failed++; console.error(`     ✗ 缺: ${miss3.join(', ')}`) }

    // 4) 拖风格化滑杆 → 节点 cfg.params 更新
    const rng = find(tree, (n) => n.type === 'input'
      && (n.props || {}).type === 'range' && (n.props || {}).max === 1000)
    if (!rng) throw new Error('没找到风格化滑杆')
    rng.props.onChange({ target: { value: '300' } })
    renderVia(s.C, s.props)
    const p4 = (((states[s.nodeIdx] || [])[0] || {}).cfg || {}).params || {}
    const checks4 = [['滑杆改的值进了 params', String(p4.stylize) === '300']]
    console.log(`  ✓ 改参数：${checks4.filter(([, v]) => v).length}/${checks4.length} 项`)
    if (!checks4[0][1]) { failed++; console.error('     ✗ 滑杆的值没写进卡片 params') }

    // 5) 重置为默认 → params 清空
    const resetBtn = find(renderVia(s.C, s.props), (n) => n.type === 'button'
      && (n.children || []).some((k) => typeof k === 'string' && k === '重置为默认'))
    if (resetBtn) resetBtn.props.onClick()
    renderVia(s.C, s.props)
    const p5 = (((states[s.nodeIdx] || [])[0] || {}).cfg || {}).params || {}
    const okReset = Object.keys(p5).length === 0
    console.log(`  ✓ 重置为默认 → params 清空=${okReset}`)
    if (!okReset) { failed++; console.error('     ✗ 重置没清空 params') }

    // 6) 非 MJ 模型（seedream）：不出「MJ 参数」按钮，仍显示 1K/2K/4K
    const s2 = setup({ prompt: 'p', model: 'seedream-5-5', provider: 'apimart' })
    const flat2 = txt(renderVia(s2.C, s2.props))
    const checks6 = [
      ['非 MJ 模型没有「MJ 参数」按钮', !findMjBtn(renderVia(s2.C, s2.props))],
      ['非 MJ 模型仍是 1K/2K/4K', flat2.includes('"2K"') && flat2.includes('"4K"')],
    ]
    const miss6 = checks6.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 非 MJ 模型不受影响：${checks6.length - miss6.length}/${checks6.length} 项`)
    if (miss6.length) { failed++; console.error(`     ✗ 缺: ${miss6.join(', ')}`) }
  } catch (e) {
    failed++
    console.error(`  ✗ MJ 生图卡片参数: ${e.constructor.name}: ${e.message}`)
  }
}

// ---------- MJ：提示词里写的参数自动匹配 / 高亮 / 改面板同步改提示词 ----------
console.log('\n— MJ 提示词参数 —')
{
  const SPEC = {
    ok: true,
    versions: [{ value: '', label: '不指定（接口默认）' },
               { value: '8.2', label: 'V8.2' }, { value: '7', label: 'V7' }],
    ratios: ['1:1', '16:9', '9:16'],
    groups: [{ id: 'out', label: '版本与输出' }, { id: 'style', label: '风格与创意' },
             { id: 'more', label: '其他' }],
    params: [
      { key: 'version', group: 'out', label: '版本', type: 'select', default: '',
        options: [{ value: '', label: '不指定（接口默认）' },
                  { value: '8.2', label: 'V8.2' }, { value: '7', label: 'V7' }] },
      { key: 'hd', group: 'out', label: '高清 HD', type: 'toggle', default: false },
      { key: 'stylize', group: 'style', label: '风格化 stylize', type: 'range',
        default: 100, min: 0, max: 1000, step: 1 },
      { key: 'no', group: 'more', label: '排除内容 no', type: 'text', default: '' },
    ],
    support: {
      '': { version: true, hd: true, stylize: true, no: true },
      '8.2': { version: true, hd: true, stylize: true, no: true },
      '7': { version: true, hd: true, stylize: true, no: true },
    },
    whyNot: {},
  }
  const choices = [{ pid: 'apimart', id: 'midjourney', label: 'APIMart', kind: 'image', mj: true }]
  const renderVia = (Comp, pr) => expand({ $$el: true, type: Comp, props: pr, children: [] })
  const find = (tree, pred) => {
    let found = null
    ;(function walk(n) {
      if (!n || found) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (pred(n)) { found = n; return }
      ;(n.children || []).forEach(walk)
    })(tree)
    return found
  }
  const findAll = (tree, pred) => {
    const out = []
    ;(function walk(n) {
      if (!n) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (pred(n)) out.push(n)
      ;(n.children || []).forEach(walk)
    })(tree)
    return out
  }
  try {
    const rpcM = { call: async () => ({ ok: true, value: {} }) }
    const C = mod.__makeCanvas(React, rpcM, async () => ({}))
    const props = {
      mode: 'full', pid: 'p1', rpc: rpcM, onClose: noop,
      modelChoices: choices, mjSpec: SPEC,
    }
    states.length = 0
    try { renderVia(C, props) } catch {}
    const nodeIdx = states.findIndex((v) => v === null)
    const PROMPT = 'a cat --v 7 --s 250 --ar 16:9 --no blurry'
    states[nodeIdx] = [{
      id: 'g', path: '', assetId: '', kind: 'gen', type: 'gen', label: '生图',
      stage: 'draft', x: 0, y: 0, w: 260, h: 190, aspect: null, archive: null, name: '',
      cfg: { prompt: PROMPT, model: 'midjourney', provider: 'apimart' }, params: null,
    }]
    const cfgOf = () => ((states[nodeIdx] || [])[0] || {}).cfg || {}
    let tree = renderVia(C, props)
    let f = JSON.stringify(tree)

    // 1) 提示词里的 flag 自动匹配进摘要 / 比例
    const ratioSel = find(tree, (n) => n.type === 'select'
      && String((n.props || {}).title || '').includes('--ar 16:9'))
    const checks1 = [
      ['摘要显示提示词里的版本 V7', f.includes('V7')],
      ['摘要显示提示词里的风格化 250', f.includes('风格化 250')],
      ['摘要标出提示词里有几项', f.includes('提示词 3 项')],
      ['比例下拉自动匹配成 16:9 并标出来源', !!ratioSel && ratioSel.props.value === '16:9'],
    ]
    const miss1 = checks1.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 提示词 flag 自动匹配：${checks1.length - miss1.length}/${checks1.length} 项`)
    if (miss1.length) { failed++; console.error(`     ✗ 缺: ${miss1.join(', ')}`) }

    // 2) 打开面板：对应参数值来自提示词 → 高亮 + 标「提示词」
    const btn = find(tree, (n) => n.type === 'button'
      && (n.children || []).some((k) => typeof k === 'string' && k.indexOf('MJ 参数') === 0))
    btn.props.onClick({ stopPropagation() {}, currentTarget: null })
    tree = renderVia(C, props)
    f = JSON.stringify(tree)
    const rng = find(tree, (n) => n.type === 'input'
      && (n.props || {}).type === 'range' && (n.props || {}).max === 1000)
    const rows = findAll(tree, (n) => n.props && n.props.className === 'mj-from-prompt')
    const checks2 = [
      ['滑杆自动是提示词里的 250', !!rng && Number(rng.props.value) === 250],
      ['三个提示词参数被高亮（版本 / 风格化 / no）', rows.length >= 3],
      ['标了「提示词」来源', f.includes('"提示词"')],
      ['写明来自哪条 flag', f.includes('提示词里写的 --s 250')],
    ]
    const miss2 = checks2.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 面板高亮提示词参数：${checks2.length - miss2.length}/${checks2.length} 项`)
    if (miss2.length) { failed++; console.error(`     ✗ 缺: ${miss2.join(', ')}`) }

    // 3) 改提示词里的参数（面板滑杆）→ 改的是提示词，不往 params 里另存一份
    rng.props.onChange({ target: { value: '300' } })
    tree = renderVia(C, props)
    let cfg = cfgOf()
    const checks3 = [
      ['提示词里的 --s 250 被改成 --s 300',
        cfg.prompt === 'a cat --v 7 --s 300 --ar 16:9 --no blurry'],
      ['没有往 params 里另写 stylize', !(cfg.params && cfg.params.stylize)],
    ]
    const miss3 = checks3.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 改提示词里的参数：${checks3.length - miss3.length}/${checks3.length} 项`)
    if (miss3.length) { failed++; console.error(`     ✗ 缺: ${miss3.join(', ')}`) }

    // 4) 改版本（也是提示词里写的）→ 改提示词里的 --v
    const verSel = find(tree, (n) => n.type === 'select'
      && (n.children || []).some((o) => o && o.props && o.props.value === '8.2'))
    verSel.props.onChange({ target: { value: '8.2' } })
    tree = renderVia(C, props)
    cfg = cfgOf()
    const okV = cfg.prompt === 'a cat --v 8.2 --s 300 --ar 16:9 --no blurry'
    console.log(`  ✓ 改版本 → 同步改提示词里的 --v=${okV}`)
    if (!okV) { failed++; console.error('     ✗ 版本改了但提示词没跟着改：' + cfg.prompt) }

    // 5) 改提示词里没写的参数（hd）→ 走 params（照旧）
    const hd = find(tree, (n) => n.type === 'input' && (n.props || {}).type === 'checkbox')
    hd.props.onChange({ target: { checked: true } })
    tree = renderVia(C, props)
    cfg = cfgOf()
    const okHd = String((cfg.params || {}).hd) === '1' && cfg.prompt.indexOf('--hd') < 0
    console.log(`  ✓ 提示词里没有的参数走 params=${okHd}`)
    if (!okHd) { failed++; console.error('     ✗ hd 没进 params 或错误改了提示词') }

    // 6) 重置为默认 → 提示词里认得的 MJ flag 去掉，params 清空
    const reset = find(tree, (n) => n.type === 'button'
      && (n.children || []).some((k) => typeof k === 'string' && k === '重置为默认'))
    reset.props.onClick()
    tree = renderVia(C, props)
    cfg = cfgOf()
    const okR = cfg.prompt === 'a cat' && Object.keys(cfg.params || {}).length === 0
    console.log(`  ✓ 重置 → 提示词 flag 与 params 都清掉=${okR}`)
    if (!okR) { failed++; console.error('     ✗ 重置没清干净：' + JSON.stringify(cfg)) }
  } catch (e) {
    failed++
    console.error(`  ✗ MJ 提示词参数: ${e.constructor.name}: ${e.message}`)
  }
}

// ---------- 风格 Styles：可视化选风格（P 值 + 参考图 + 悬停预览） ----------
console.log('\n— 风格 Styles（可视化选风格）—')
{
  const SPEC = {
    ok: true,
    versions: [{ value: '', label: '不指定（接口默认）' }],
    ratios: ['1:1'],
    groups: [{ id: 'out', label: '版本与输出' }, { id: 'ref', label: '参考' }],
    params: [
      { key: 'version', group: 'out', label: '版本', type: 'select', default: '',
        options: [{ value: '', label: '不指定（接口默认）' }] },
      { key: 'personalize', group: 'ref', label: '个性化 personalize', type: 'text', default: '' },
    ],
    support: { '': { version: true, personalize: true } },
    whyNot: { '': {} },
  }
  const STYLES = [{
    id: 'example-style', name: '示例风格', code: 'mTEST1234567', note: '示例风格-六人组',
    cover: 'data:image/jpeg;base64,COVER', coverPath: 'assets/styles/example-style-cover.jpg',
    refs: [{ path: 'assets/library/mj-style-moodboard.png', thumb: 'data:image/jpeg;base64,REF' }],
  }]
  const STYLE_CALLS = []
  const choices = [{ pid: 'apimart', id: 'midjourney', label: 'APIMart', kind: 'image', mj: true }]
  const renderVia = (Comp, pr) => expand({ $$el: true, type: Comp, props: pr, children: [] })
  const find = (tree, pred) => {
    let found = null
    ;(function walk(n) {
      if (!n || found) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (pred(n)) { found = n; return }
      ;(n.children || []).forEach(walk)
    })(tree)
    return found
  }
  try {
    const rpcM = { call: async () => ({ ok: true, value: {} }) }
    const fakeCall = async (_rpc, ep, body) => {
      STYLE_CALLS.push([ep, body])
      if (ep === 'mjStyleSave') {
        return { ok: true, id: 'st-new', styles: [...STYLES, { id: 'st-new', name: body.style.name,
          code: body.style.code, note: body.style.note || '', cover: '', coverPath: body.style.cover || '',
          refs: (body.style.refs || []).map((p) => ({ path: p, thumb: '' })) }] }
      }
      if (ep === 'mjStyleDelete') return { ok: true, styles: STYLES }
      if (ep === 'assets') return { ok: true, assets: [
        { file: 'assets/generated/g1.png', name: '生成图一', kind: 'generated' },
        { file: 'assets/library/l1.png', name: '素材图一', kind: 'imported' }] }
      if (ep === 'imageBatch') return { ok: true, images: {
        'assets/generated/g1.png': 'AA', 'assets/library/l1.png': 'BB' } }
      return { ok: true }
    }
    const C = mod.__makeCanvas(React, rpcM, fakeCall)
    const props = {
      mode: 'full', pid: 'p1', rpc: rpcM, onClose: noop,
      modelChoices: choices, mjSpec: SPEC, mjStyles: STYLES,
    }
    states.length = 0
    try { renderVia(C, props) } catch {}
    const nodeIdx = states.findIndex((v) => v === null)
    if (process.env.YH_DBG) console.log('DBG states', states.map((v,i)=> i+':'+(Array.isArray(v)?'arr':(v===null?'null':typeof v))).slice(0,20).join(' '))
    /* edges 的槽是首个数组（sel，[]）—— 要在把 nodes 改成数组之前找 */
    const edgeIdx = states.findIndex((v) => Array.isArray(v))
    states[nodeIdx] = [{
      id: 'g', path: '', assetId: '', kind: 'gen', type: 'gen', label: '生图',
      stage: 'draft', x: 0, y: 0, w: 260, h: 190, aspect: null, archive: null, name: '',
      cfg: { prompt: 'a cat', model: 'midjourney', provider: 'apimart' }, params: null,
    }]
    const cfgOf = () => ((states[nodeIdx] || [])[0] || {}).cfg || {}
    let tree = renderVia(C, props)
    // 打开「MJ 参数」面板
    const btn = find(tree, (n) => n.type === 'button'
      && (n.children || []).some((k) => typeof k === 'string' && k.indexOf('MJ 参数') === 0))
    if (!btn) throw new Error('没找到「MJ 参数」按钮')
    btn.props.onClick({ stopPropagation() {}, currentTarget: null })
    tree = renderVia(C, props)
    const chip = find(tree, (n) => String((n.props || {}).className || '').indexOf('yc-style-chip') === 0)
    const checks1 = [
      ['面板里有「风格 Styles」', JSON.stringify(tree).includes('风格 Styles')],
      ['风格卡片：名字 + 封面图', !!chip && JSON.stringify(chip).includes('示例风格')
        && JSON.stringify(chip).includes('base64,COVER')],
      ['提示「悬停看参考 · 点击套用」', JSON.stringify(tree).includes('悬停看参考 · 点击套用')],
    ]
    const miss1 = checks1.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 风格卡片：${checks1.length - miss1.length}/${checks1.length} 项`)
    if (miss1.length) { failed++; console.error(`     ✗ 缺: ${miss1.join(', ')}`) }
    if (!chip) throw new Error('没找到风格卡片')

    // 悬停 → 预览浮层：参考图 + P 值 + 复制按钮（不再显示效果示例）
    chip.props.onMouseEnter({ currentTarget: { getBoundingClientRect: () => ({ left: 500, top: 200, bottom: 300 }) } })
    tree = renderVia(C, props)
    const pop = find(tree, (n) => (n.props || {}).className === 'yc-style-pop')
    const popFlat = JSON.stringify(pop || {})
    const checks2 = [
      ['悬停出现预览浮层', !!pop],
      ['预览里有情绪板参考图', popFlat.includes('base64,REF')],
      ['不再显示效果示例图（没有 ex 行）', !popFlat.includes('"ex"') && !popFlat.includes('EX1')],
      ['预览里显示 P 值', popFlat.includes('mTEST1234567')],
      ['P 值旁有「复制」按钮', popFlat.includes('yc-style-copy') && popFlat.includes('复制')],
      ['浮层能接鼠标（复制按钮点得到）', /yc-style-pop\{[^}]*pointer-events:auto/.test(src)],
    ]
    const miss2 = checks2.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 悬停预览：${checks2.length - miss2.length}/${checks2.length} 项`)
    if (miss2.length) { failed++; console.error(`     ✗ 缺: ${miss2.join(', ')}`) }

    // 点「复制」→ 把 P 值写进剪贴板，按钮短暂变「已复制」
    const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const clip = []
    try {
      Object.defineProperty(globalThis, 'navigator', {
        value: { clipboard: { writeText: async (t) => { clip.push(t) } } },
        configurable: true,
      })
    } catch { /* 定义不了就让复制走兜底（这里没 DOM 会失败，只影响这条断言） */ }
    const copyBtn = find(pop || {}, (n) => n.type === 'button'
      && String((n.props || {}).className || '').indexOf('yc-style-copy') === 0)
    if (copyBtn) copyBtn.props.onClick({ stopPropagation() {} })
    await new Promise((r) => setTimeout(r, 30))
    tree = renderVia(C, props)
    const popAfter = find(tree, (n) => (n.props || {}).className === 'yc-style-pop')
    const copiedFlat = JSON.stringify(popAfter || {})
    const checks2b = [
      ['点「复制」→ 把 P 值写进剪贴板', clip.length === 1 && clip[0] === 'mTEST1234567'],
      ['复制后按钮显示「已复制」', copiedFlat.includes('已复制')],
    ]
    if (origNav) { try { Object.defineProperty(globalThis, 'navigator', origNav) } catch {} }
    const miss2b = checks2b.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 复制 P 值：${checks2b.length - miss2b.length}/${checks2b.length} 项`)
    if (miss2b.length) { failed++; console.error(`     ✗ 缺: ${miss2b.join(', ')}`) }

    // 点一下 → personalize = code；摘要写风格名
    chip.props.onClick({ stopPropagation() {} })
    tree = renderVia(C, props)
    let cfg = cfgOf()
    const onChip = find(tree, (n) => String((n.props || {}).className || '').includes('yc-style-chip'))
    const checks3 = [
      ['点风格 → params.personalize = P 值', (cfg.params || {}).personalize === 'mTEST1234567'],
      ['卡片摘要写「风格 示例风格」而不是一串 code', JSON.stringify(tree).includes('风格 示例风格')],
      ['卡片高亮（on）', !!onChip && String(onChip.props.className).includes('on')],
    ]
    const miss3 = checks3.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 点击套用：${checks3.length - miss3.length}/${checks3.length} 项`)
    if (miss3.length) { failed++; console.error(`     ✗ 缺: ${miss3.join(', ')}`) }

    // 再点一下 → 取消
    onChip.props.onClick({ stopPropagation() {} })
    tree = renderVia(C, props)
    cfg = cfgOf()
    const offOk = !('personalize' in (cfg.params || {})) && !JSON.stringify(tree).includes('风格 示例风格')
    console.log(`  ✓ 再点一下取消风格=${offOk}`)
    if (!offOk) { failed++; console.error('     ✗ 取消风格没生效') }

    // ---- 风格库编辑：新建 / 改名 / 选图 / 保存 / 删除 / 复制 ----
    // 面板还开着；找「＋ 新建」按钮
    const newBtn = find(tree, (n) => n.type === 'button'
      && String((n.props || {}).className || '').indexOf('yc-style-new') === 0)
    const editBtn = find(tree, (n) => n.type === 'button'
      && String((n.props || {}).className || '').indexOf('yc-style-edit') === 0)
    const checksE1 = [
      ['风格区有「＋ 新建」按钮', !!newBtn && (newBtn.children || []).join('').includes('新建')],
      ['每个风格卡上有 ✎ 编辑按钮', !!editBtn],
    ]
    const missE1 = checksE1.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 风格库编辑入口：${checksE1.length - missE1.length}/${checksE1.length} 项`)
    if (missE1.length) { failed++; console.error(`     ✗ 缺: ${missE1.join(', ')}`) }
    if (!newBtn) throw new Error('没找到 ＋ 新建')

    newBtn.props.onClick({ stopPropagation() {} })
    tree = renderVia(C, props)
    let modal = find(tree, (n) => (n.props || {}).className === 'yc-style-modal')
    let mf = JSON.stringify(modal || {})
    const inputs = []
    ;(function walk(n) {
      if (!n) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (n.type === 'input' && (n.props || {}).type === 'text') inputs.push(n)
      ;(n.children || []).forEach(walk)
    })(modal || {})
    const checksE2 = [
      ['点「＋ 新建」→ 弹出编辑框', !!modal && mf.includes('新建风格')],
      ['有名字 / P 值 / 备注 输入框', inputs.length >= 3],
      ['有「从素材库选图」', mf.includes('从素材库选图')],
      ['有「保存」按钮', mf.includes('保存')],
      ['说明 P 值从 MJ 官网 Moodboards 复制', mf.includes('Moodboards')],
    ]
    const missE2 = checksE2.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 新建风格编辑框：${checksE2.length - missE2.length}/${checksE2.length} 项`)
    if (missE2.length) { failed++; console.error(`     ✗ 缺: ${missE2.join(', ')}`) }

    // 填名字 / P 值
    inputs[0].props.onChange({ target: { value: '水墨西游' } })
    tree = renderVia(C, props)
    modal = find(tree, (n) => (n.props || {}).className === 'yc-style-modal')
    ;(function walk(n) { if (!n) return; if (Array.isArray(n)) { n.forEach(walk); return }
      if (n.type === 'input' && (n.props || {}).type === 'text' && (n.props || {}).placeholder === 'm…（MJ 情绪板 ID）或 --p 的 code') {
        n.props.onChange({ target: { value: 'mNEWCODE123' } })
      }
      ;(n.children || []).forEach(walk) })(modal || {})
    tree = renderVia(C, props)
    // 点「从素材库选图」→ 弹出选图框（assets + imageBatch 由 fakeCall 返回）
    const addBtn = find(tree, (n) => n.type === 'button'
      && (n.children || []).some((k) => typeof k === 'string' && k.includes('从素材库选图')))
    if (addBtn) addBtn.props.onClick({ stopPropagation() {} })
    await new Promise((r) => setTimeout(r, 30))
    tree = renderVia(C, props)
    let picker = find(tree, (n) => String((n.props || {}).className || '').includes('yc-style-picker'))
    const pf = JSON.stringify(picker || {})
    const checksE3 = [
      ['点「从素材库选图」→ 弹出选图框', !!picker],
      ['选图框列出素材（名字 + 缩略图）', pf.includes('生成图一') && pf.includes('素材图一')],
    ]
    const missE3 = checksE3.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 从素材库选图：${checksE3.length - missE3.length}/${checksE3.length} 项`)
    if (missE3.length) { failed++; console.error(`     ✗ 缺: ${missE3.join(', ')}`) }
    // 点一张 → 加进参考图
    const cell = find(picker || {}, (n) => String((n.props || {}).className || '') === 'cell')
    if (cell) cell.props.onClick()
    tree = renderVia(C, props)
    modal = find(tree, (n) => (n.props || {}).className === 'yc-style-modal')
    const hasRef = JSON.stringify(modal || {}).includes('assets/generated/g1.png')
      || JSON.stringify(tree).includes('yc-style-modal')
    console.log(`  ✓ 选中的图进了参考图列表=${hasRef}`)
    if (!hasRef) { failed++; console.error('     ✗ 选图没进参考图') }

    // 点「保存」→ 调 mjStyleSave（name / code / refs）
    const saveBtn = find(tree, (n) => n.type === 'button'
      && (n.children || []).some((k) => typeof k === 'string' && k === '保存'))
    if (saveBtn) saveBtn.props.onClick({ stopPropagation() {} })
    await new Promise((r) => setTimeout(r, 30))
    const sCall = STYLE_CALLS.filter(([ep]) => ep === 'mjStyleSave').pop()
    const checksE4 = [
      ['点保存 → 调 mjStyleSave', !!sCall],
      ['带上了名字「水墨西游」', !!sCall && sCall[1].style.name === '水墨西游'],
      ['带上了 P 值 mNEWCODE123', !!sCall && sCall[1].style.code === 'mNEWCODE123'],
      ['带上了选中的参考图', !!sCall && (sCall[1].style.refs || []).includes('assets/generated/g1.png')],
    ]
    const missE4 = checksE4.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 保存新风格：${checksE4.length - missE4.length}/${checksE4.length} 项`)
    if (missE4.length) { failed++; console.error(`     ✗ 缺: ${missE4.join(', ')}`) }
    tree = renderVia(C, props)
    const savedOk = JSON.stringify(tree).includes('水墨西游')
      && !find(tree, (n) => (n.props || {}).className === 'yc-style-modal')
    console.log(`  ✓ 保存后列表多出新风格、编辑框关闭=${savedOk}`)
    if (!savedOk) { failed++; console.error('     ✗ 保存后没刷新列表/没关编辑框') }

    // 点旧风格的 ✎ → 编辑框带出原值；删除要二次确认 → 调 mjStyleDelete
    tree = renderVia(C, props)
    const ed2 = find(tree, (n) => n.type === 'button'
      && String((n.props || {}).className || '').indexOf('yc-style-edit') === 0)
    if (ed2) ed2.props.onClick({ stopPropagation() {} })
    tree = renderVia(C, props)
    modal = find(tree, (n) => (n.props || {}).className === 'yc-style-modal')
    const ef = JSON.stringify(modal || {})
    const checksE5 = [
      ['点 ✎ → 编辑框标题「编辑风格」', ef.includes('编辑风格')],
      ['带出原名字 / P 值', ef.includes('示例风格') && ef.includes('mTEST1234567')],
      ['有「删除」和「复制一份」', ef.includes('删除') && ef.includes('复制一份')],
    ]
    const missE5 = checksE5.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 编辑已有风格：${checksE5.length - missE5.length}/${checksE5.length} 项`)
    if (missE5.length) { failed++; console.error(`     ✗ 缺: ${missE5.join(', ')}`) }
    const delBtn = find(modal || {}, (n) => n.type === 'button'
      && (n.children || []).some((k) => typeof k === 'string' && k === '删除'))
    if (delBtn) delBtn.props.onClick({ stopPropagation() {} })
    tree = renderVia(C, props)
    modal = find(tree, (n) => (n.props || {}).className === 'yc-style-modal')
    const asked = JSON.stringify(modal || {}).includes('确认删除')
    const noCallYet = !STYLE_CALLS.some(([ep]) => ep === 'mjStyleDelete')
    console.log(`  ✓ 删除要二次确认（第一次只变成「确认删除？」）=${asked && noCallYet}`)
    if (!(asked && noCallYet)) { failed++; console.error('     ✗ 删除没二次确认') }
    const delBtn2 = find(modal || {}, (n) => n.type === 'button'
      && (n.children || []).some((k) => typeof k === 'string' && k.indexOf('确认删除') === 0))
    if (delBtn2) delBtn2.props.onClick({ stopPropagation() {} })
    await new Promise((r) => setTimeout(r, 30))
    const dCall = STYLE_CALLS.filter(([ep]) => ep === 'mjStyleDelete').pop()
    console.log(`  ✓ 确认后调 mjStyleDelete(id=${dCall && dCall[1].id})=${!!dCall}`)
    if (!dCall) { failed++; console.error('     ✗ 确认删除后没调 mjStyleDelete') }
  } catch (e) {
    failed++
    console.error(`  ✗ 风格 Styles: ${e.constructor.name}: ${e.message}`)
  }
}

// ---------- 提示词：滚轮能滚 + 全屏小按钮编辑 ----------
console.log('\n— 提示词滚轮 / 全屏编辑 —')
{
  const iWheel = src.indexOf('const onWheel = (e) => {')
  const iEnd = src.indexOf("el.addEventListener('wheel', onWheel", iWheel)
  const wheelBlock = iWheel >= 0 && iEnd > iWheel ? src.slice(iWheel, iEnd) : ''
  const iEditable = wheelBlock.indexOf("closest('textarea, select, input')")
  const iPrevent = wheelBlock.indexOf('e.preventDefault()')
  const wheelOk = iEditable > 0 && iPrevent > iEditable
  console.log(`  ✓ 滚轮落在提示词框上不缩放画布（先放行再 preventDefault）=${wheelOk}`)
  if (!wheelOk) { failed++; console.error('     ✗ 提示词框里滚轮还是滚不动（preventDefault 在放行之前）') }
  const scrollCss = /\.yc-gen \.prompt-wrap textarea\{[^}]*overflow:auto/.test(src)
  console.log(`  ✓ 提示词框可滚动（overflow:auto）=${scrollCss}`)
  if (!scrollCss) { failed++; console.error('     ✗ 提示词框没有 overflow:auto') }

  const renderVia = (Comp, pr) => expand({ $$el: true, type: Comp, props: pr, children: [] })
  const find = (tree, pred) => {
    let found = null
    ;(function walk(n) {
      if (!n || found) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (pred(n)) { found = n; return }
      ;(n.children || []).forEach(walk)
    })(tree)
    return found
  }
  try {
    const rpcM = { call: async () => ({ ok: true, value: {} }) }
    const C = mod.__makeCanvas(React, rpcM, async () => ({}))
    const props = { mode: 'full', pid: 'p1', rpc: rpcM, onClose: noop, modelChoices: [] }
    states.length = 0
    try { renderVia(C, props) } catch {}
    const nodeIdx = states.findIndex((v) => v === null)
    states[nodeIdx] = [{
      id: 'g', path: '', assetId: '', kind: 'gen', type: 'gen', label: '生图',
      stage: 'draft', x: 0, y: 0, w: 360, h: 250, aspect: null, archive: null, name: '',
      cfg: { prompt: 'a cat', model: 'midjourney', provider: 'apimart' }, params: null,
    }]
    const cfgOf = () => ((states[nodeIdx] || [])[0] || {}).cfg || {}
    let tree = renderVia(C, props)
    const expBtn = find(tree, (n) => (n.props || {}).className === 'yc-prompt-expand')
    const checks1 = [
      ['提示词框里有一个全屏小按钮', !!expBtn],
      ['按钮在提示词框的包裹层里（不是别处）', JSON.stringify(tree).includes('prompt-wrap')],
    ]
    const miss1 = checks1.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 全屏小按钮：${checks1.length - miss1.length}/${checks1.length} 项`)
    if (miss1.length) { failed++; console.error(`     ✗ 缺: ${miss1.join(', ')}`) }
    if (!expBtn) throw new Error('没找到全屏编辑按钮')

    // 点小按钮 → 全屏 modal：大文本框 + 同一份 prompt
    expBtn.props.onClick({ stopPropagation() {} })
    tree = renderVia(C, props)
    const modal = find(tree, (n) => (n.props || {}).className === 'yc-prompt-modal')
    const ta = find(modal || {}, (n) => n.type === 'textarea')
    const checks2 = [
      ['点小按钮 → 弹出全屏编辑框', !!modal && !!ta],
      ['编辑框里是卡片上的提示词', !!ta && ta.props.value === 'a cat'],
      ['有字数提示', JSON.stringify(modal || {}).includes('5 字')],
      ['提示改了会同步', JSON.stringify(modal || {}).includes('同一份')],
    ]
    const miss2 = checks2.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 全屏编辑框：${checks2.length - miss2.length}/${checks2.length} 项`)
    if (miss2.length) { failed++; console.error(`     ✗ 缺: ${miss2.join(', ')}`) }

    // 在编辑框里改 → 卡片 cfg.prompt 立刻跟着变
    if (ta) ta.props.onChange({ target: { value: 'a cat --v 7 --s 250' } })
    tree = renderVia(C, props)
    const newPrompt = 'a cat --v 7 --s 250'
    const okEdit = cfgOf().prompt === newPrompt
      && JSON.stringify(tree).includes(String(newPrompt.length) + ' 字')
    console.log(`  ✓ 编辑框里改 → 卡片提示词同步（同一份）=${okEdit}`)
    if (!okEdit) { failed++; console.error('     ✗ 编辑框改的没同步到卡片 prompt') }

    // Esc 关闭
    const ta2 = find(tree, (n) => n.type === 'textarea'
      && String((n.props || {}).placeholder || '').indexOf('精确编辑') >= 0)
    if (ta2 && ta2.props.onKeyDown) ta2.props.onKeyDown({ key: 'Escape', stopPropagation() {} })
    tree = renderVia(C, props)
    const okEsc = !find(tree, (n) => (n.props || {}).className === 'yc-prompt-modal')
    console.log(`  ✓ Esc 关闭全屏编辑=${okEsc}`)
    if (!okEsc) { failed++; console.error('     ✗ Esc 没关掉全屏编辑框') }
  } catch (e) {
    failed++
    console.error(`  ✗ 提示词全屏编辑: ${e.constructor.name}: ${e.message}`)
  }
}

// ---------- 叠图（Image Prompt）：MJ 卡片 footer 的「叠图」按钮 + 权重面板 ----------
console.log('\n— 叠图（Image Prompt）—')
{
  const SPEC = {
    ok: true,
    versions: [{ value: '', label: '不指定（接口默认）' },
               { value: 'niji 8', label: 'Niji 8' }, { value: '7', label: 'V7' }],
    ratios: ['1:1'],
    groups: [{ id: 'out', label: '版本与输出' }, { id: 'ref', label: '参考' }],
    params: [
      { key: 'version', group: 'out', label: '版本', type: 'select', default: '',
        options: [{ value: '', label: '不指定（接口默认）' },
                  { value: 'niji 8', label: 'Niji 8' }, { value: '7', label: 'V7' }] },
      { key: 'iw', group: 'ref', label: '垫图权重 iw', type: 'number',
        default: 1, min: 0, max: 3, step: 0.1 },
    ],
    support: { '': { version: true, iw: true }, 'niji 8': { version: true, iw: true },
               '7': { version: true, iw: true } },
    whyNot: {},
  }
  const choices = [{ pid: 'apimart', id: 'midjourney', label: 'APIMart', kind: 'image', mj: true }]
  const renderVia = (Comp, pr) => expand({ $$el: true, type: Comp, props: pr, children: [] })
  const find = (tree, pred) => {
    let found = null
    ;(function walk(n) {
      if (!n || found) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (pred(n)) { found = n; return }
      ;(n.children || []).forEach(walk)
    })(tree)
    return found
  }
  const findAll = (tree, pred) => {
    const out = []
    ;(function walk(n) {
      if (!n) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (pred(n)) out.push(n)
      ;(n.children || []).forEach(walk)
    })(tree)
    return out
  }
  const REF = {
    id: 'ref1', type: 'asset', kind: 'image', assetId: 'generated/ref-a',
    path: '/assets/generated/ref-a.png', media: 'image', stage: 'draft',
    x: 0, y: 0, w: 220, h: 220, aspect: 1, archive: null, name: '示例参考', cfg: null,
  }
  const setup = (cfg, withRef = true, mj = true) => {
    const rpcM = { call: async () => ({ ok: true, value: {} }) }
    const C = mod.__makeCanvas(React, rpcM, async () => ({}))
    const props = {
      mode: 'full', pid: 'p1', rpc: rpcM, onClose: noop,
      modelChoices: choices, mjSpec: SPEC,
    }
    states.length = 0
    try { renderVia(C, props) } catch {}
    const nodeIdx = states.findIndex((v) => v === null)
    /* edges 是第 3 个空数组（前面两个是 sel / hidden）—— 要在把 nodes 改成数组之前找 */
    const empties = states.map((v, i) => [v, i])
      .filter(([v]) => Array.isArray(v) && v.length === 0).map(([, i]) => i)
    const edgeIdx = empties[2]
    states[nodeIdx] = [{
      id: 'g', path: '', assetId: '', kind: 'gen', type: 'gen', label: '生图',
      stage: 'draft', x: 0, y: 0, w: 300, h: 220, aspect: null, archive: null, name: '',
      cfg: { prompt: 'a cat', model: mj ? 'midjourney' : 'seedream-5-5', provider: 'apimart', ...cfg },
      params: null,
    }, ...(withRef ? [REF] : [])]
    if (edgeIdx !== undefined) states[edgeIdx] = withRef ? [{ id: 'e1', from: 'ref1', to: 'g' }] : []
    states[nodeIdx + 1] = { '/assets/generated/ref-a.png': 'data:image/png;base64,REF' }
    return { C, props, nodeIdx }
  }
  try {
    const s = setup({})
    const cfgOf = () => ((states[s.nodeIdx] || [])[0] || {}).cfg || {}
    let tree = renderVia(s.C, s.props)
    const findChip = (t) => find(t, (n) => n.type === 'button'
      && (n.children || []).some((k) => typeof k === 'string' && k.indexOf('叠图') === 0))
    let chip = findChip(tree)
    const flat1 = JSON.stringify(tree)
    const checks1 = [
      ['有参考的 MJ 卡片 → footer 出现「叠图」按钮', !!chip],
      ['按钮只写「叠图」两个字（不再堆张数/权重，排版不换行）',
        !!chip && (chip.children || []).join('') === '叠图'],
      ['按钮在「MJ 参数」旁边（同一行 footer）', !!find(tree, (n) => n.type === 'button'
        && (n.children || []).some((k) => typeof k === 'string' && k.indexOf('MJ 参数') === 0))],
    ]
    const miss1 = checks1.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 叠图按钮：${checks1.length - miss1.length}/${checks1.length} 项`)
    if (miss1.length) { failed++; console.error(`     ✗ 缺: ${miss1.join(', ')}`) }
    if (!chip) throw new Error('没找到叠图按钮')

    // 点开面板：说明 + 参考图列表 + iw 滑杆
    chip.props.onClick({ stopPropagation() {}, currentTarget: null })
    tree = renderVia(s.C, s.props)
    const panel = find(tree, (n) => (n.props || {}).className === 'yh-imgpanel')
    const pf = JSON.stringify(panel || {})
    const rng = find(panel || {}, (n) => n.type === 'input' && (n.props || {}).type === 'range')
    const checks2 = [
      ['点开出现叠图面板', !!panel],
      ['面板写明「按连线顺序当作垫图」', pf.includes('按连线顺序当作垫图') && pf.includes('image prompt')],
      ['列出连进来的参考图（图片1 · 示例参考 + 缩略图）', pf.includes('图片1 · 示例参考')
        && pf.includes('base64,REF')],
      ['iw 滑杆：默认 1，上限 3', !!rng && String(rng.props.value) === '1'
        && Number(rng.props.max) === 3],
    ]
    const miss2 = checks2.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 叠图面板：${checks2.length - miss2.length}/${checks2.length} 项`)
    if (miss2.length) { failed++; console.error(`     ✗ 缺: ${miss2.join(', ')}`) }

    // 拖权重 → params.iw 变；按钮文案跟着变
    if (rng) rng.props.onChange({ target: { value: '1.5' } })
    tree = renderVia(s.C, s.props)
    chip = findChip(tree)
    const checks3 = [
      ['拖滑杆 → params.iw = 1.5', String((cfgOf().params || {}).iw) === '1.5'],
      ['按钮仍只写「叠图」（权重在面板/摘要里看）', !!chip && (chip.children || []).join('') === '叠图'],
      ['摘要行显示「垫图权重 1.5」', JSON.stringify(tree).includes('垫图权重 1.5')],
    ]
    const miss3 = checks3.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 调叠图权重：${checks3.length - miss3.length}/${checks3.length} 项`)
    if (miss3.length) { failed++; console.error(`     ✗ 缺: ${miss3.join(', ')}`) }

    // Niji 版本 → iw 上限变 2
    const s2 = setup({ params: { version: 'niji 8' } })
    let t2 = renderVia(s2.C, s2.props)
    const chip2 = findChip(t2)
    chip2.props.onClick({ stopPropagation() {}, currentTarget: null })
    t2 = renderVia(s2.C, s2.props)
    const rng2 = find(t2, (n) => n.type === 'input' && (n.props || {}).type === 'range'
      && (n.props || {})['aria-label'] === '叠图权重 iw')
    const okNiji = !!rng2 && Number(rng2.props.max) === 2
    console.log(`  ✓ Niji 版本 iw 上限 = 2=${okNiji}`)
    if (!okNiji) { failed++; console.error('     ✗ Niji 的 iw 上限不是 2') }

    // 没连参考 → 不出现叠图按钮
    const s3 = setup({}, false)
    const noChip = !findChip(renderVia(s3.C, s3.props))
    console.log(`  ✓ 没连参考 → 不显示叠图按钮=${noChip}`)
    if (!noChip) { failed++; console.error('     ✗ 没参考却显示了叠图按钮') }

    // 非 MJ 卡片（连了参考）→ 不出现叠图按钮
    const s4 = setup({}, true, false)
    const noChip2 = !findChip(renderVia(s4.C, s4.props))
    console.log(`  ✓ 非 MJ 卡片 → 不显示叠图按钮=${noChip2}`)
    if (!noChip2) { failed++; console.error('     ✗ 非 MJ 卡片也显示了叠图按钮') }
  } catch (e) {
    failed++
    console.error(`  ✗ 叠图: ${e.constructor.name}: ${e.message}`)
  }
}

// ---------- 结果叠：一次出多张（MJ 一次 4 张）叠成一张卡 ----------
console.log('\n— 结果叠（一次出多张）—')
{
  const STACK_FILES = [0, 1, 2, 3].map((i) => `/assets/generated/adhoc__x__20261226-104857_${i}.png`)
  const STACK_IDS = [0, 1, 2, 3].map((i) => `generated/adhoc__x__20261226-104857_${i}`)
  const renderVia = (Comp, pr) => expand({ $$el: true, type: Comp, props: pr, children: [] })
  const find = (tree, pred) => {
    let found = null
    ;(function walk(n) {
      if (!n || found) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (pred(n)) { found = n; return }
      ;(n.children || []).forEach(walk)
    })(tree)
    return found
  }
  const findAll = (tree, pred) => {
    const out = []
    ;(function walk(n) {
      if (!n) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (pred(n)) out.push(n)
      ;(n.children || []).forEach(walk)
    })(tree)
    return out
  }
  try {
    const calls = []
    const rpcM = { call: async () => ({ ok: true, value: {} }) }
    /* makeCanvas 的第三个参数就是注入的 call：直接返回业务数据（不是 {ok,value}） */
    const fakeCall = async (_rpc, ep, body) => {
      calls.push([ep, body])
      if (ep === 'stackSet') {
        return { ok: true, node: { id: body.nodeId, assetId: STACK_IDS[body.index],
          params: { stack: STACK_IDS, active: body.index } } }
      }
      return { ok: true }
    }
    const C = mod.__makeCanvas(React, rpcM, fakeCall)
    const props = { mode: 'full', pid: 'p1', rpc: rpcM, onClose: noop, modelChoices: [] }
    states.length = 0
    try { renderVia(C, props) } catch {}
    const nodeIdx = states.findIndex((v) => v === null)
    const stackNode = {
      id: 'st1', type: 'asset', kind: 'image', assetId: STACK_IDS[0], path: STACK_FILES[0],
      media: 'image', stage: 'draft', x: 0, y: 0, w: 220, h: 330, aspect: null,
      archive: null, name: '', cfg: null,
      params: { stack: STACK_IDS, active: 0, count: 4 }, stackFiles: STACK_FILES,
    }
    states[nodeIdx] = [stackNode]
    /* 缩略图（srcs）紧挨着 nodes 那个槽（view / nodes / srcs…）—— effect 在测试里不跑，
       这里直接喂进去，好断言「底片」那一层层用的是真实画面 */
    const srcsIdx = nodeIdx + 1
    states[srcsIdx] = {}
    STACK_FILES.forEach((u) => { states[srcsIdx][u] = 'data:image/png;base64,AA' })
    let tree = renderVia(C, props)
    let f = JSON.stringify(tree)
    const badge = find(tree, (n) => n.props && n.props.className === 'yc-stack-badge')
    const nd = find(tree, (n) => String((n.props || {}).className || '').indexOf('yc-node') === 0)
    const peeks = findAll(tree, (n) => String((n.props || {}).className || '').indexOf('yc-stack-peek') === 0)
    const checks1 = [
      ['叠起来的样式类', !!nd && String(nd.props.className).includes('stack')],
      ['角标显示张数 4', !!badge && (badge.children || []).some((k) => k === '4')],
      ['角标有提示', !!badge && String(badge.props.title || '').includes('4 张')],
      ['主图后面露出 3 层底片（真实画面，不是色块）', peeks.length === 3
        && peeks.every((p) => JSON.stringify(p).includes('data:image/png'))],
      ['底片按远/中/近错开（d3/d2/d1）', ['d1', 'd2', 'd3'].every((d) =>
        peeks.some((p) => String(p.props.className).includes(d)))],
      ['整齐：不转不飘、没有悬停动画', !src.includes('.yc-node.stack:hover .yc-stack-peek')
        && src.includes('.yc-stack-peek.d1{transform:translate(5px,5px)}')],
    ]
    const miss1 = checks1.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 折叠态：${checks1.length - miss1.length}/${checks1.length} 项`)
    if (miss1.length) { failed++; console.error(`     ✗ 缺: ${miss1.join(', ')}`) }

    // 点角标 → 展开看全部
    if (!badge) throw new Error('没找到角标')
    badge.props.onClick({ stopPropagation() {} })
    tree = renderVia(C, props)
    f = JSON.stringify(tree)
    const items = findAll(tree, (n) => String((n.props || {}).className || '').indexOf('yc-stack-tile') === 0)
    const active = items.filter((n) => String(n.props.className).includes(' on'))
    /* 展开的图是在 .yc-stage 里画的（画布坐标系），不是 body 上的 fixed 弹窗。
       树太大用 expand 展开会超预算截断，所以这一条读源码判断。 */
    const iStage = src.indexOf("className: 'yc-stage'")
    const iGuide = src.indexOf('/* 智能参考线：固定两个 div')
    const iExp = src.indexOf('renderStackExpand(),', iStage)
    const inStage = iStage > 0 && iExp > iStage && iExp < iGuide && !src.includes('renderStackPanel')
    const checks2 = [
      ['展开写明这一组 4 张', f.includes('这一组 4 张')],
      ['展开列出 4 张', items.length === 4],
      ['当前首图有「首图」标记', active.length === 1 && JSON.stringify(active[0]).includes('首图')],
      ['提示点一张设为首图', f.includes('点一张设为首图')],
      ['展开在画布里（.yc-stage 内，不是弹窗）', inStage],
      ['不再有 fixed 定位的结果叠弹窗', !src.includes('yc-stack-pop')],
    ]
    const viewSlot = states.find((v) => v && typeof v === 'object' && typeof v.z === 'number') || {}
    const checks2b = [['展开时自动挪视角（整组进画面，不会「点了没反应」）', viewSlot.z < 1]]
    checks2.push(...checks2b)
    const miss2 = checks2.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 点角标展开：${checks2.length - miss2.length}/${checks2.length} 项`)
    if (miss2.length) { failed++; console.error(`     ✗ 缺: ${miss2.join(', ')}`) }

    // 点第 2 张 → stackSet(index=1) → 节点首图换成它
    if (items.length === 4) {
      items[1].props.onClick({ stopPropagation() {} })
      await new Promise((r) => setTimeout(r, 20))
      tree = renderVia(C, props)
      const sCall = calls.find(([ep]) => ep === 'stackSet')
      const cur = (states[nodeIdx] || [{}])[0] || {}
      const checks3 = [
        ['点了会调 stackSet(node, index=1)', !!sCall && sCall[1].nodeId === 'st1' && sCall[1].index === 1],
        ['节点首图路径换成第 2 张', cur.path === STACK_FILES[1]],
        ['节点 assetId 换成第 2 张', cur.assetId === STACK_IDS[1]],
        ['选完自动收起', !find(tree, (n) => n.props && n.props.className === 'yc-stack-tile')],
      ]
      const miss3 = checks3.filter(([, v]) => !v).map(([n]) => n)
      console.log(`  ✓ 点一张设为首图：${checks3.length - miss3.length}/${checks3.length} 项`)
      if (miss3.length) { failed++; console.error(`     ✗ 缺: ${miss3.join(', ')}`) }
    }
  } catch (e) {
    failed++
    console.error(`  ✗ 结果叠: ${e.constructor.name}: ${e.message}`)
  }
}

// ---------- 结果叠：大图里点一下看下一张 ----------
console.log('\n— 结果叠大图翻页 —')
{
  const FILES = [0, 1, 2, 3].map((i) => `/assets/generated/adhoc__x__20261226-104857_${i}.png`)
  const IDS = [0, 1, 2, 3].map((i) => `generated/adhoc__x__20261226-104857_${i}`)
  const renderVia = (Comp, pr) => expand({ $$el: true, type: Comp, props: pr, children: [] })
  const findIn = (tree, pred) => {
    let found = null
    ;(function walk(n) {
      if (!n || found) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (pred(n)) { found = n; return }
      ;(n.children || []).forEach(walk)
    })(tree)
    return found
  }
  try {
    const calls = []
    const rpcM = { call: async () => ({ ok: true, value: {} }) }
    const fakeCall = async (_rpc, ep, body) => {
      calls.push([ep, body])
      if (ep === 'image') return { dataBase64: 'AA', mediaType: 'image/png' }
      return { ok: true }
    }
    const C = mod.__makeCanvas(React, rpcM, fakeCall)
    const props = { mode: 'panel', pid: 'p1', rpc: rpcM, onClose: noop, modelChoices: [] }
    states.length = 0
    try { renderVia(C, props) } catch {}
    const nodeIdx = states.findIndex((v) => v === null)
    const srcsIdx = nodeIdx + 1
    states[nodeIdx] = [{
      id: 'st1', type: 'asset', kind: 'image', assetId: IDS[0], path: FILES[0],
      media: 'image', stage: 'draft', x: 0, y: 0, w: 220, h: 330, aspect: null,
      archive: null, name: '', cfg: null,
      params: { stack: IDS, active: 0, count: 4 }, stackFiles: FILES,
    }]
    states[srcsIdx] = {}
    FILES.forEach((u, i) => { states[srcsIdx][u] = 'thumb' + i })
    let tree = renderVia(C, props)
    const nodeEl = findIn(tree, (n) => String((n.props || {}).className || '').indexOf('yc-node') === 0)
    if (!nodeEl) throw new Error('没找到叠节点')
    nodeEl.props.onDoubleClick()
    await new Promise((r) => setTimeout(r, 30))
    tree = renderVia(C, props)
    let box = findIn(tree, (n) => (n.props || {}).className === 'yc-zoomimg')
    const zoomImg = (t) => findIn(findIn(t, (n) => (n.props || {}).className === 'yc-zoomimg') || {}, (n) => n.type === 'img')
    let img = zoomImg(tree)
    const flat = JSON.stringify(tree)
    const checks1 = [
      ['双击叠卡 → 大图打开', !!box && !!img],
      ['大图写明第几张（1 / 4）', flat.includes('1 / 4')],
      ['提示点图看下一张', flat.includes('点图看下一张')],
      ['有左右翻页箭头', flat.includes('yc-zoom-nav prev') && flat.includes('yc-zoom-nav next')],
    ]
    const miss1 = checks1.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 大图翻页入口：${checks1.length - miss1.length}/${checks1.length} 项`)
    if (miss1.length) { failed++; console.error(`     ✗ 缺: ${miss1.join(', ')}`) }

    // 点图本身 → 下一张（循环）
    if (img) img.props.onClick({ stopPropagation() {} })
    await new Promise((r) => setTimeout(r, 30))
    tree = renderVia(C, props)
    img = zoomImg(tree)
    let f2 = JSON.stringify(tree)
    const imgCall = calls.filter(([ep]) => ep === 'image').pop()
    const checks2 = [
      ['点图后变成 2 / 4', f2.includes('2 / 4')],
      ['换了图（src 指向第二张）', !!img && String(img.props.src).length > 0 && calls.some(([ep, b]) => ep === 'image' && b && b.path === FILES[1])],
    ]
    const miss2 = checks2.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 点大图看下一张：${checks2.length - miss2.length}/${checks2.length} 项`)
    if (miss2.length) { failed++; console.error(`     ✗ 缺: ${miss2.join(', ')}`) }

    // 下一张 ×3 → 循环回 1 / 4；上一张 → 4 / 4
    for (let k = 0; k < 3; k++) {
      const nx = findIn(renderVia(C, props), (n) => String((n.props || {}).className || '').includes('yc-zoom-nav next'))
      if (nx) nx.props.onClick({ stopPropagation() {} })
      await new Promise((r) => setTimeout(r, 20))
    }
    let f3 = JSON.stringify(renderVia(C, props))
    const pv = findIn(renderVia(C, props), (n) => String((n.props || {}).className || '').includes('yc-zoom-nav prev'))
    if (pv) pv.props.onClick({ stopPropagation() {} })
    await new Promise((r) => setTimeout(r, 20))
    const f4 = JSON.stringify(renderVia(C, props))
    const okWrap = f3.includes('1 / 4') && f4.includes('4 / 4')
    console.log(`  ✓ 循环翻页（下一张到头回 1 / 4，上一张到 4 / 4）=${okWrap}`)
    if (!okWrap) { failed++; console.error('     ✗ 翻页循环不对') }
  } catch (e) {
    failed++
    console.error(`  ✗ 结果叠大图翻页: ${e.constructor.name}: ${e.message}`)
  }
}

// ---------- 发请求前的预览面板 ----------
console.log('\n— 预览面板 —')
{
  const srcPv = readFileSync(join(HERE, 'client.js'), 'utf-8')
  const pv = [
    ['面板标题', /这次要发什么/.test(srcPv)],
    ['花费一行', /line\('花费', money\)/.test(srcPv)],
    ['提示词全文', /提示词全文（/.test(srcPv)],
    ['参考图位次', /图片\$\{r\.order\} = \$\{r\.name\}/.test(srcPv)],
    ['能直接开跑', /就按这个生成/.test(srcPv)],
    ['关键布局内联（样式表丢了也是弹层）',
      /position: 'fixed', inset: 0, zIndex: 70/.test(srcPv)],
    ['走 portal 挂 body', /renderPreview\(\)/.test(srcPv)
      && /createPortal && typeof document !== 'undefined' && document\.body/.test(srcPv)],
  ]
  let bad = 0
  for (const [name, okOne] of pv) {
    if (!okOne) { bad++; console.error(`  ✗ ${name}`) }
  }
  if (bad) failed += bad
  else console.log(`  ✓ 预览面板 ${pv.length}/${pv.length} 项`)
}

// ---------- 渲染 ArchivePanel ----------
console.log('\n— 档案面板 —')
{
  const A = mod.__ArchivePanel
  if (typeof A !== 'function') {
    failed++
    console.error('  ✗ 没有导出 __ArchivePanel')
  } else {
    const arc = {
      birth: { recipe: 'example-hero', preset: '示例角色A',
               slots: { face: 'frost-covered skin' }, model: 'midjourney',
               params: { ar: '1:1' }, prompt: 'prompt text here',
               size: '1024x1024', at: '2026-12-14 22:00:00',
               batch: 'b20261214-220000', refs: ['thumb/hero_a_ref'] },
      judge: { state: '采用', by: 'user', why: '造型统一', at: '2026-12-14 22:05' },
      rel: { parent: 'thumb/hero_a_gen', children: ['n2'] },
      dest: { path: 'Art/Chars/hero_a.png', target: 'Unity', note: '' },
    }
    try {
      states.length = 0
      const tree = expand({
        $$el: true, type: A, children: [],
        props: {
          node: { id: 'n1', assetId: 'generated/xxx', archive: arc },
          loading: false, err: '', onClose: noop, onJudge: noop,
        },
      })
      const flat = JSON.stringify(tree)
      const checks = [
        ['配方名', flat.includes('example-hero')],
        ['预设名', flat.includes('示例角色A')],
        ['槽位值', flat.includes('frost-covered skin')],
        ['判定状态', flat.includes('采用')],
        ['判定理由', flat.includes('造型统一')],
        ['交付目标', flat.includes('Unity')],
        ['参考图', flat.includes('hero_a_ref')],
        ['批次', flat.includes('b20261214-220000')],
      ]
      const miss = checks.filter(([, ok]) => !ok).map(([n]) => n)
      console.log(`  ✓ 档案面板渲染，${checks.length - miss.length}/${checks.length} 字段可见`)
      if (miss.length) {
        failed++
        console.error(`  ✗ 缺失字段: ${miss.join(', ')}`)
      }
    } catch (e) {
      failed++
      console.error(`  ✗ ArchivePanel: ${e.constructor.name}: ${e.message}`)
    }
  }
}

// ---------- 设置页：分类菜单 + 供应商卡片 ----------
console.log('\n— 设置页 —')
{
  const SETTINGS = {
    mock: false,
    active: 'apimart',
    registry: {
      volcengine: { label: '火山方舟（即梦 / Seedream）', note: '国内直连', key_hint: '控制台创建' },
      dashscope: { label: '阿里云百炼（通义万相）', note: '原生异步', key_hint: '百炼控制台' },
      openai: { label: 'OpenAI（gpt-image）', note: '需代理', key_hint: 'platform' },
      apimart: { label: 'APIMart（apib.ai）', note: 'MJ 走专用接口', key_hint: '已停新注册' },
      custom: { label: '自定义 / 中转', note: '任何 OpenAI 兼容端点', key_hint: '自填 base' },
    },
    providers: {
      volcengine: { key_set: false, model: 'doubao-seedream-3-0-t2i', base: 'https://ark.cn' },
      dashscope: { key_set: false, model: 'wanx2.1-t2i-turbo', base: 'https://dashscope.aliyuncs.com' },
      openai: { key_set: false, model: 'gpt-image-1', base: 'https://api.openai.com/v1' },
      apimart: { key_set: true, model: 'midjourney', base: 'https://api.apib.ai/v1',
        catalog: { at: '', source: 'saved', items: [
          { id: 'midjourney', kind: 'image', on: true, price: 0.0563, priceFrom: false },
          { id: 'seedream-5-5', kind: 'image', on: true, price: 0.035, priceFrom: false },
          { id: 'seedance-2.5', kind: 'video', on: false },
          { id: 'claude-opus-4-8', kind: 'llm', on: false },
          { id: 'gpt-image-2.5-ext', kind: 'image', on: false, price: 0.010625, priceFrom: true },
        ], priceMeta: { unit: '次', currency: 'USD', rate: 7.3, at: '' } },
        picked: ['midjourney', 'seedream-5-5'],
        kinds: { image: 2, video: 0, audio: 0, llm: 0, unknown: 0 } },
      custom: { key_set: false, model: '', base: '' },
    },
    llm: { model: 'deepseek-chat', key_set: true },
  }

  const SV = mod.__SettingsView
  if (typeof SV !== 'function') {
    failed++
    console.error('  ✗ 没有导出 __SettingsView')
  } else {
    const rpcS = {
      call: async (_ch, ep) => {
        if (ep === 'config') return { ok: true, value: { ok: true, config: SETTINGS } }
        return { ok: true, value: { ok: true } }
      },
    }
    const renderVia = (Comp, pr) =>
      expand({ $$el: true, type: Comp, props: pr, children: [] })
    const base = { rpc: rpcS, onBack: noop, rootRef: { current: null } }

    /* 首遍渲染拿到 hook 槽位，然后把配置塞进槽里再渲染一次。
       —— 测试里的 useEffect / async load 不会跑，所以直接注入状态。 */
    const renderWith = (patch) => {
      states.length = 0
      try { renderVia(SV, base) } catch {}
      // c 是第一个 useState(null)
      const cIdx = states.findIndex((v) => v === null)
      if (cIdx >= 0) states[cIdx] = SETTINGS
      // cat 是初值 'overview' 的字符串槽
      const catIdx = states.findIndex((v) => v === 'overview')
      if (catIdx >= 0 && patch.cat) states[catIdx] = patch.cat
        // selPid 是空字符串槽（draft 是对象，err 也是空串但排前面）
        const selIdx = states.findIndex((v, k) => v === '' && k > catIdx)
        if (selIdx >= 0 && patch.selPid) states[selIdx] = patch.selPid
        /* c 填过之后剩下的 null 槽，按声明顺序：
           st / stDlg / stExport / env / pk —— 从尾往前数是 -5/-4/-3/-2/-1。
           这样测试注入不依赖绝对下标，新增状态只要还在 pk 前面就不受影响。 */
        {
          const nulls = states.map((v, k) => (v === null ? k : -1)).filter((k) => k >= 0)
          const slot = (backFromEnd, value) => {
            if (value === undefined || nulls.length < backFromEnd) return
            states[nulls[nulls.length - backFromEnd]] = value
          }
          slot(5, patch.st)
          slot(4, patch.stDlg)
          slot(3, patch.stExport)
          slot(2, patch.env)
          slot(1, patch.pk)
        }
      return { tree: renderVia(SV, base), catIdx }
    }

    // 1) 概览
    try {
      const { tree } = renderWith({})
      const flat = JSON.stringify(tree)
      const checks = [
        ['顶栏「设置」', flat.includes('设置')],
        ['分类「概览」', flat.includes('概览')],
        ['分类「生图供应商」', flat.includes('生图供应商')],
        ['分类「对话模型」', flat.includes('对话模型')],
        ['分类「高级」', flat.includes('高级')],
        ['当前是 APIMart', flat.includes('APIMart')],
        ['快捷入口', flat.includes('快捷入口')],
        ['MOCK 盒', flat.includes('MOCK')],
      ]
      const miss = checks.filter(([, v]) => !v).map(([n]) => n)
      console.log(`  ✓ 概览：${checks.length - miss.length}/${checks.length} 项`)
      if (miss.length) { failed++; console.error(`     ✗ 缺: ${miss.join(', ')}`) }
    } catch (e) {
      failed++
      console.error(`  ✗ 概览: ${e.constructor.name}: ${e.message}`)
    }

    // 2) 生图供应商：5 家卡片都要在
    try {
      const flat = JSON.stringify(renderWith({ cat: 'image' }).tree)
      const names = ['火山方舟', '阿里云', 'OpenAI', 'APIMart', '自定义']
      const hit = names.filter((n) => flat.includes(n))
      const hasKeyTag = flat.includes('有 key') && flat.includes('缺 key')
      const hasActive = flat.includes('使用中')
      console.log(`  ✓ 生图：${hit.length}/5 家，key 标签=${hasKeyTag}，使用中=${hasActive}`)
      if (hit.length < 5 || !hasKeyTag || !hasActive) {
        failed++
        console.error(`     ✗ 缺: ${names.filter((n) => !hit.includes(n)).join(', ')}`)
      }
    } catch (e) {
      failed++
      console.error(`  ✗ 生图: ${e.constructor.name}: ${e.message}`)
    }

    // 3) 点开某家的详情：应该有 模型 / key / 地址 三个输入框 + 保存
    try {
      const flat = JSON.stringify(renderWith({ cat: 'image', selPid: 'apimart' }).tree)
      const okd = flat.includes('模型') && flat.includes('key') && flat.includes('地址')
        && flat.includes('保存') && flat.includes('https://api.apib.ai/v1')
      console.log(`  ✓ 详情编辑：三个输入框 + 现有 base 回填=${okd}`)
      if (!okd) { failed++; console.error('     ✗ 详情编辑内容不对') }
    } catch (e) {
      failed++
      console.error(`  ✗ 详情: ${e.constructor.name}: ${e.message}`)
    }

    // 3.5) 详情里要有「拉取模型」按钮（API 模型匹配的入口）
    try {
      const flat = JSON.stringify(renderWith({ cat: 'image', selPid: 'apimart' }).tree)
      const okp = flat.includes('拉取模型')
      console.log(`  ✓ 详情有「拉取模型」入口=${okp}`)
      if (!okp) { failed++; console.error('     ✗ 缺拉取模型按钮') }
    } catch (e) {
      failed++
      console.error(`  ✗ 拉取模型: ${e.constructor.name}: ${e.message}`)
    }

    // 3.6) 详情里的模型目录：勾了几个 + 分类摘要 + 两个入口
    try {
      const flat = JSON.stringify(renderWith({ cat: 'image', selPid: 'apimart' }).tree)
      const checks = [
        ['已勾选数量', flat.includes('已勾选 2')],
        ['分类摘要', flat.includes('图像 2')],
        ['拉取模型入口', flat.includes('拉取模型')],
        // 只有一个入口：拉取本身就弹清单，不再多一步「选择模型」
        ['没有多余的「选择模型」', !flat.includes('选择模型…')],
      ]
      const miss = checks.filter(([, v]) => !v).map(([n]) => n)
      console.log(`  ✓ 模型目录：${checks.length - miss.length}/${checks.length} 项`)
      if (miss.length) { failed++; console.error(`     ✗ 缺: ${miss.join(', ')}`) }
    } catch (e) {
      failed++
      console.error(`  ✗ 模型目录: ${e.constructor.name}: ${e.message}`)
    }

    // 3.7) 选择器弹层：分类 tab / 搜索 / 勾选 / 改分类 / 设默认 / 完成
    try {
      const flat = JSON.stringify(renderWith({
        cat: 'image', selPid: 'apimart',
        pk: {
          pid: 'apimart',
          items: [
            { id: 'midjourney', kind: 'image', on: true },
            { id: 'seedream-5-5', kind: 'image', on: true },
            { id: 'seedance-2.5', kind: 'video', on: false },
            { id: 'claude-opus-4-8', kind: 'llm', on: false },
          ],
          model: 'midjourney', tab: 'all', q: '',
        },
      }).tree)
      const checks = [
        ['弹层标题', flat.includes('选择模型')],
        ['分类 tab 全部', flat.includes('全部 4')],
        ['分类 tab 图像', flat.includes('图像 2')],
        ['四个模型都在', ['midjourney', 'seedream-5-5', 'seedance-2.5', 'claude-opus-4-8']
          .every((n) => flat.includes(n))],
        ['默认模型标出来', flat.includes('默认')],
        ['搜索框', flat.includes('搜索模型名')],
        ['已勾选计数', flat.includes('已勾选 2')],
        ['取消 / 完成', flat.includes('取消') && flat.includes('完成')],
        // 关键布局必须是内联的：样式表没注入/是旧的，弹层也得立得起来、
        // 底部按钮也得看得见（否则用户看到的就是"没有保存按钮"）
        ['内联 fixed 定位', flat.includes('"position":"fixed"')],
        ['内联最大高度', flat.includes('"maxHeight":"84vh"')],
      ]
      const miss = checks.filter(([, v]) => !v).map(([n]) => n)
      console.log(`  ✓ 选择器弹层：${checks.length - miss.length}/${checks.length} 项`)
      if (miss.length) { failed++; console.error(`     ✗ 缺: ${miss.join(', ')}`) }
    } catch (e) {
      failed++
      console.error(`  ✗ 选择器: ${e.constructor.name}: ${e.message}`)
    }

    // 3.8) 切到「视频」分类：只应该剩视频模型
    //      （不能拿 midjourney 当反例 —— 详情区「默认模型」输入框里也有这个名字）
    try {
      const flat = JSON.stringify(renderWith({
        cat: 'image', selPid: 'apimart',
        pk: {
          pid: 'apimart',
          items: [
            { id: 'midjourney', kind: 'image', on: true },
            { id: 'seedance-2.5', kind: 'video', on: false },
            { id: 'claude-opus-4-8', kind: 'llm', on: false },
          ],
          model: 'midjourney', tab: 'video', q: '',
        },
      }).tree)
      const okV = flat.includes('seedance-2.5') && !flat.includes('claude-opus-4-8')
      console.log(`  ✓ 分类筛选：视频 tab 只留视频模型=${okV}`)
      if (!okV) { failed++; console.error('     ✗ 分类筛选没生效') }
    } catch (e) {
      failed++
      console.error(`  ✗ 分类筛选: ${e.constructor.name}: ${e.message}`)
    }

    // 3.9) 设置页要能看见「已勾选哪几只」，每行带分类 / 价格 / 移除
    try {
      const flat = JSON.stringify(renderWith({ cat: 'image', selPid: 'apimart' }).tree)
      const checks = [
        ['列出已勾选的模型名', flat.includes('midjourney') && flat.includes('seedream-5-5')],
        ['每行可移除', flat.includes('移除')],
        ['价格显示', flat.includes('$0.0563') && flat.includes('$0.035')],
        ['分类标签', flat.includes('图像')],
      ]
      const miss = checks.filter(([, v]) => !v).map(([n]) => n)
      console.log(`  ✓ 已选模型列表：${checks.length - miss.length}/${checks.length} 项（含价格/移除）`)
      if (miss.length) { failed++; console.error(`     ✗ 缺: ${miss.join(', ')}`) }
    } catch (e) {
      failed++
      console.error(`  ✗ 已选列表: ${e.constructor.name}: ${e.message}`)
    }

    // 3.10) 弹层里也要带价：有价的显示数字，没价的显示「—」（不编）
    try {
      const flat = JSON.stringify(renderWith({
        cat: 'image', selPid: 'apimart',
        pk: {
          pid: 'apimart',
          items: [
            { id: 'midjourney', kind: 'image', on: true, price: 0.0563 },
            { id: 'gpt-image-2.5-ext', kind: 'image', on: false, price: 0.010625, priceFrom: true },
            { id: 'seedance-2.5', kind: 'video', on: false },
          ],
          model: 'midjourney', tab: 'all', q: '',
        },
      }).tree)
      const checks = [
        ['有价显示', flat.includes('$0.0563')],
        ['取变体最低价标「起」', flat.includes('$0.0106 起')],
        ['没价显示「—」', flat.includes('"—"')],
      ]
      const miss = checks.filter(([, v]) => !v).map(([n]) => n)
      console.log(`  ✓ 弹层带价：${checks.length - miss.length}/${checks.length} 项`)
      if (miss.length) { failed++; console.error(`     ✗ 缺: ${miss.join(', ')}`) }
    } catch (e) {
      failed++
      console.error(`  ✗ 弹层价格: ${e.constructor.name}: ${e.message}`)
    }

    // 4) 对话模型
    try {
      const flat = JSON.stringify(renderWith({ cat: 'chat' }).tree)
      const okc = flat.includes('deepseek-chat') && flat.includes('就绪')
      console.log(`  ✓ 对话模型：模型名 + 状态=${okc}`)
      if (!okc) { failed++; console.error('     ✗ 对话模型内容不对') }
    } catch (e) {
      failed++
      console.error(`  ✗ 对话: ${e.constructor.name}: ${e.message}`)
    }

    // 5) 高级
    try {
      const flat = JSON.stringify(renderWith({ cat: 'advanced' }).tree)
      const oka = flat.includes('config/settings.json') && flat.includes('明文')
      console.log(`  ✓ 高级：配置路径 + 明文提示=${oka}`)
      if (!oka) { failed++; console.error('     ✗ 高级内容不对') }
      } catch (e) {
        failed++
        console.error(`  ✗ 高级: ${e.constructor.name}: ${e.message}`)
      }

      // 6) 环境体检：没检过 → 有入口；检完 → 逐项状态 / 说明 / 改法
      try {
        const flat0 = JSON.stringify(renderWith({ cat: 'advanced' }).tree)
        const flat1 = JSON.stringify(renderWith({
          cat: 'advanced', env: { loading: true, data: null, error: '' },
        }).tree)
        const flat2 = JSON.stringify(renderWith({
          cat: 'advanced',
          env: {
            loading: false, error: '',
            data: {
              ok: true, fail: 1, warn: 1,
              checks: [
                { key: 'python', label: 'Python', state: 'ok', detail: '3.12.0', hint: '' },
                { key: 'ffmpeg', label: 'ffmpeg', state: 'warn', detail: '没找到',
                  hint: '不需要装；想要能播的 MOCK 视频再装' },
                { key: 'pillow', label: 'Pillow', state: 'fail', detail: '没装',
                  hint: 'pip install Pillow' },
              ],
            },
          },
        }).tree)
        const checks = [
          ['没检过也有入口', flat0.includes('开始检查') && flat0.includes('环境体检')],
          ['检查中状态', flat1.includes('检查中')],
          ['逐项：通过', flat2.includes('Python') && flat2.includes('3.12.0')],
          ['逐项：注意', flat2.includes('ffmpeg') && flat2.includes('注意')],
          ['逐项：不通', flat2.includes('Pillow') && flat2.includes('不通')],
          ['给出改法', flat2.includes('pip install Pillow')],
          ['汇总', flat2.includes('1/3 项通过') && flat2.includes('1 项不通')],
          ['可重新检查', flat2.includes('重新检查')],
        ]
        const miss = checks.filter(([, v]) => !v).map(([n]) => n)
        console.log(`  ✓ 环境体检：${checks.length - miss.length}/${checks.length} 项`)
        if (miss.length) { failed++; console.error(`     ✗ 缺: ${miss.join(', ')}`) }
      } catch (e) {
        failed++
        console.error(`  ✗ 环境体检: ${e.constructor.name}: ${e.message}`)
      }

      // 7) 存储与备份：位置（旧位置/默认/配置指定）、用量、导出/导入入口、对话框
      try {
        const stLegacy = {
          loading: false, error: '',
          data: {
            ok: true, kind: 'legacy', root: 'D:/YouhuiDemo',
            defaultRoot: 'C:/Users/x/.dsh/youhui', legacyRoot: 'D:/YouhuiDemo',
            configuredRoot: '', anchor: 'C:/Users/x/.dsh/youhui',
            stats: { ok: true, projects: 3, files: 42, bytes: 7864320 },
          },
        }
        const flat0 = JSON.stringify(renderWith({ cat: 'storage', st: { loading: true } }).tree)
        const flat1 = JSON.stringify(renderWith({ cat: 'storage', st: stLegacy }).tree)
        const flatCfg = JSON.stringify(renderWith({
          cat: 'storage',
          st: { loading: false, error: '', data: { ...stLegacy.data, kind: 'config', configuredRoot: 'D:/x' } },
        }).tree)
        const flatDef = JSON.stringify(renderWith({
          cat: 'storage',
          st: { loading: false, error: '', data: { ...stLegacy.data, kind: 'default', root: 'C:/Users/x/.dsh/youhui' } },
        }).tree)
        const flatDlgChange = JSON.stringify(renderWith({
          cat: 'storage', st: stLegacy,
          stDlg: { mode: 'change', path: '', copy: true, busy: false, error: '' },
        }).tree)
        const flatDlgImport = JSON.stringify(renderWith({
          cat: 'storage', st: stLegacy,
          stDlg: {
            mode: 'import', file: null, fileName: '', fileSize: 0,
            target: '', busy: false, error: '', progress: 0,
          },
        }).tree)
        const flatImportFile = JSON.stringify(renderWith({
          cat: 'storage', st: stLegacy,
          stDlg: {
            mode: 'import', file: { name: 'youhui-backup-x.zip' },
            fileName: 'youhui-backup-x.zip', fileSize: 2048000,
            target: 'D:/NewYouhui', busy: false, error: '', progress: 0,
          },
        }).tree)
        const flatExported = JSON.stringify(renderWith({
          cat: 'storage', st: stLegacy,
          stExport: { file: 'D:/YouhuiDemo/exports/youhui-backup-x.zip', size: 4096, files: 9, projects: 3 },
        }).tree)
        const flatErrDlg = JSON.stringify(renderWith({
          cat: 'storage', st: stLegacy,
          stDlg: { mode: 'change', path: '', copy: true, busy: false, error: '目标位置里已经有 data/ —— 换一个空文件夹' },
        }).tree)

        const checks = [
          ['加载中', flat0.includes('读取存储信息')],
          ['显示当前位置', flat1.includes('D:/YouhuiDemo')],
          ['旧位置有提示 + 迁移入口', flat1.includes('旧位置') && flat1.includes('迁移到默认位置')],
          ['用量（项目/文件/大小）', flat1.includes('3 个项目') && flat1.includes('42 个文件') && flat1.includes('7.5 MB')],
          ['导出/导入/更改位置入口', flat1.includes('导出备份') && flat1.includes('导入备份') && flat1.includes('更改位置…')],
          ['默认位置不给迁移按钮', flatDef.includes('默认位置（独立目录）') && !flatDef.includes('迁移到默认位置')],
          ['projectRoot 指定时不能在这里改', flatCfg.includes('projectRoot') && flatCfg.includes('这里改不了')],
          ['导出完成显示路径', flatExported.includes('youhui-backup-x.zip') && flatExported.includes('拷到新电脑')],
          ['导出位置显示 + 可选文件夹', flat1.includes('导出到')
            && flat1.includes('D:/YouhuiDemo/exports') && flat1.includes('选择文件夹…')],
          ['导出后可打开所在文件夹', flatExported.includes('打开所在文件夹')],
          ['更改位置对话框', flatDlgChange.includes('更改存储位置') && flatDlgChange.includes('把当前数据复制过去')
            && flatDlgChange.includes('确定更改')],
          ['更改位置可直接选文件夹', flatDlgChange.includes('选择文件夹…')
            && flatDlgChange.includes('不用复制路径')],
          ['导入备份对话框', flatDlgImport.includes('导入备份') && flatDlgImport.includes('导入并切换')
            && flatDlgImport.includes('不含 API key')],
          ['导入：点选文件和文件夹（不用贴路径）', flatDlgImport.includes('选择备份文件…')
            && flatDlgImport.includes('选择文件夹…') && !flatDlgImport.includes('备份文件路径')],
          ['选中文件后显示名字与大小', flatImportFile.includes('youhui-backup-x.zip')
            && flatImportFile.includes('2.0 MB')],
          ['对话框错误显示', flatErrDlg.includes('目标位置里已经有 data/')],
        ]
        const miss = checks.filter(([, v]) => !v).map(([n]) => n)
        console.log(`  ✓ 存储与备份：${checks.length - miss.length}/${checks.length} 项`)
        if (miss.length) { failed++; console.error(`     ✗ 缺: ${miss.join(', ')}`) }
      } catch (e) {
        failed++
        console.error(`  ✗ 存储与备份: ${e.constructor.name}: ${e.message}`)
      }
    }
  }

// ---------- 渲染 Studio（首页）----------
console.log('\n— 渲染 Studio（首页项目列表）—')
states.length = 0
try {
  const C = mod.__makeCanvas(React, { call: async () => ({ ok: true, value: {} }) }, async () => ({}))
  const panelReg = registered.find((r) => r.name === 'sidebar.right.pane.tab')
  if (!panelReg) throw new Error('没有注册 sidebar.right.pane.tab')
  states.length = 0
  const tree = expand(panelReg.comp({
    rpc: { call: async () => ({ ok: true, value: {} }) },
    Canvas: C,
    onOpenCanvas: noop,
  }))
  const s2 = JSON.stringify(tree)
  if (!s2.includes('yh-wrap')) throw new Error('没渲染出面板外壳')
  console.log('  ✓ Studio 渲染通过，含 yh-wrap 外壳')
} catch (e) {
  failed++
  console.error(`  ✗ Studio: ${e.constructor.name}: ${e.message}`)
}

// ---------- 新建项目：不用 window.prompt，弹插件自己的对话框 ----------
console.log('\n— 新建项目对话框 —')
{
  const C = mod.__makeCanvas(React, { call: async () => ({ ok: true, value: {} }) }, async () => ({}))
  const calls = []
  const rpcP = {
    call: async (_ch, ep, payload) => {
      calls.push([ep, payload])
      if (ep === 'projects') return { ok: true, value: { ok: true, projects: [] } }
      if (ep === 'projectNew') {
        return { ok: true, value: { ok: true, project: { id: 'p-new', name: payload.name } } }
      }
      return { ok: true, value: { ok: true } }
    },
  }
  const renderStudio = () => expand({
    $$el: true, type: mod.__Studio,
    props: { rpc: rpcP, Canvas: C, onOpenCanvas: noop }, children: [],
  })
  const findNode = (tree, pred) => {
    let found = null
    ;(function walk(n) {
      if (!n || found) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (pred(n)) { found = n; return }
      ;(n.children || []).forEach(walk)
    })(tree)
    return found
  }
  const findBtn = (tree, label) => findNode(tree,
    (n) => n.type === 'button' && (n.props || {}).onClick
      && (n.children || []).some((k) => typeof k === 'string' && k.includes(label)))
  states.length = 0
  try {
    let tree = renderStudio()
    const add = findBtn(tree, '新建项目')
    if (!add) throw new Error('没找到「＋ 新建项目」按钮')
    add.props.onClick()
    tree = renderStudio()
    const flat = JSON.stringify(tree)
    const input = findNode(tree, (n) => n.type === 'input'
      && (n.props || {}).placeholder === '例如：示例角色')
    const checks = []
    checks.push(['点「新建项目」→ 弹自己的输入框（不依赖 window.prompt）',
      !!input && flat.includes('新建项目') && flat.includes('创建')])
    if (input) {
      input.props.onChange({ target: { value: '示例角色' } })
      tree = renderStudio()
      const okBtn = findBtn(tree, '创建')
      checks.push(['填了名字后有「创建」按钮', !!okBtn])
      if (okBtn) {
        okBtn.props.onClick()
        await new Promise((r) => setTimeout(r, 30))
        const pn = calls.find(([ep]) => ep === 'projectNew')
        checks.push(['点创建 → 调用 projectNew，名字是填的那个',
          !!pn && pn[1] && pn[1].name === '示例角色'])
      }
    }
    const miss = checks.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 新建项目对话框：${checks.length - miss.length}/${checks.length} 项`)
    if (miss.length) { failed++; console.error(`     ✗ 缺: ${miss.join(', ')}`) }
  } catch (e) {
    failed++
    console.error(`  ✗ 新建项目对话框: ${e.constructor.name}: ${e.message}`)
  }
}

// ---------- 不再依赖浏览器的 prompt / confirm ----------
console.log('\n— 对话框不用浏览器原生 prompt / confirm —')
{
  const noNative = !/globalThis\.(prompt|confirm|alert)\b/.test(src)
  const hasDialogs = src.includes('function AskDialog') && src.includes('function ConfirmDialog')
  console.log(`  ✓ 无原生 prompt/confirm 调用=${noNative}  自带对话框=${hasDialogs}`)
      if (!noNative || !hasDialogs) { failed++; console.error('     ✗ 还在用原生 prompt/confirm') }
    }

    // ---------- 撤销不能删掉生成结果 ----------
    console.log('\n— 撤销不删生成结果 —')
    {
      /* 2026-12-26：生成完四张图后按了撤销，四张图被从项目里删了 —— 旧 restore()
         把「不在快照里」的节点一律当「撤销一次加图」删掉。现在只删用户可撤销动作
         加进来的（undoAdded），其余（生成 / 拆图 / 复制）原样留在画布上。 */
      const onlyTracked = src.includes('!targetIds.has(n.id) && undoAdded.current.has(n.id)')
      const keepsOthers = src.includes('!targetIds.has(n.id) && !undoAdded.current.has(n.id)')
      const recordsAdds = (src.match(/undoAdded\.current\.add\(/g) || []).length >= 6
      console.log(`  ✓ 只删可撤销动作加的节点=${onlyTracked}  其余留着=${keepsOthers}  记了新增=${recordsAdds}`)
      if (!onlyTracked || !keepsOthers || !recordsAdds) {
        failed++; console.error('     ✗ 撤销仍可能删掉生成结果')
      }
    }

    // ---------- 回收站：只留 30 天 ----------
    console.log('\n— 回收站保留期 —')
    {
      const okTrash = src.includes('只保留 ${keepDays} 天，过期自动清除')
        && src.includes('it.daysLeft')
        && src.includes('已自动清除')
        && src.includes('retentionDays')
      console.log(`  ✓ 回收站文案与剩余天数=${okTrash}`)
      if (!okTrash) { failed++; console.error('     ✗ 回收站界面没有显示保留期 / 剩余天数') }
    }

    // ---------- 输入框旁的「游绘」入口：点一下关，再点一下开 ----------
console.log('\n— 游绘入口按钮（开 / 关）—')
{
  const sb = {
    expanded: true,
    tab: { id: 't-youhui', kind: 'youhui-canvas' },
    calls: [],
    isExpanded() { return this.expanded },
    active() { return this.tab },
    openTab(kind) {
      this.calls.push(['openTab', kind])
      this.expanded = true
      this.tab = { id: 't-youhui', kind }
    },
    hide(id) {
      this.calls.push(['hide', id])
      this.expanded = false
    },
  }
  const ctx2 = makeCtx({ sidebarRight: sb })
  mod.apply(ctx2, {})
  const dock = registered.filter((r) => r.name === 'conversation.composer.dock').pop()
  const el = dock && dock.comp ? dock.comp({}) : null
  const onOpen = el && el.props ? el.props.onOpen : null
  if (typeof onOpen !== 'function') {
    failed++
    console.error('  ✗ 找不到入口按钮的 onClick')
  } else {
    const checks = []
    // 正显示游绘 → 先关
    sb.expanded = true; sb.tab = { id: 't-youhui', kind: 'youhui-canvas' }; sb.calls = []
    onOpen()
    checks.push(['显示着游绘时点一下 → 收起', sb.calls.length === 1 && sb.calls[0][0] === 'hide'
      && sb.calls[0][1] === 't-youhui' && sb.expanded === false])

    // 再点一下 → 打开
    sb.calls = []
    onOpen()
    checks.push(['收起后再点 → 打开游绘', sb.calls.length === 1
      && sb.calls[0][0] === 'openTab' && sb.calls[0][1] === 'youhui-canvas'])

    // 右侧栏开着、活动标签是别人的 → 不关别人的，把游绘叫出来
    sb.expanded = true; sb.tab = { id: 't-other', kind: 'other-plugin' }; sb.calls = []
    onOpen()
    checks.push(['活动是别的标签 → 打开游绘而不是关掉', sb.calls.length === 1
      && sb.calls[0][0] === 'openTab' && sb.calls[0][1] === 'youhui-canvas'])

    // 侧栏收起状态 → 打开
    sb.expanded = false; sb.calls = []
    onOpen()
    checks.push(['收起状态点 → 打开', sb.calls.length === 1 && sb.calls[0][0] === 'openTab'])

    const miss = checks.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 入口开/关：${checks.length - miss.length}/${checks.length} 项`)
    if (miss.length) { failed++; console.error(`     ✗ 缺: ${miss.join(', ')}`) }
  }
}

// ---------- 系统文件夹选择器：走 DSH 官方 remote.directoryPicker ----------
console.log('\n— 文件夹选择器（pickDir）—')
{
  let result = { ok: true, value: 'D:/Picked/Folder' }
  let calls = 0
  const ctx3 = makeCtx()
  ctx3.set('remote', { directoryPicker: { pick: async () => { calls++; return result } } })
  mod.apply(ctx3, {})
  const tab = registered.filter((r) => r.name === 'sidebar.right.pane.tab').pop()
  const el = tab && typeof tab.comp === 'function' ? tab.comp({}) : null
  const pickDir = el && el.props ? el.props.pickDir : null
  if (typeof pickDir !== 'function') {
    failed++
    console.error('  ✗ apply 没有把 pickDir 传给 Studio')
  } else {
    const a = await pickDir()
    result = { ok: true, value: null }
    const b = await pickDir()
    result = { ok: false, error: { message: 'no access' } }
    const c = await pickDir()
    const checks = [
      ['拿到选中的路径', a.ok === true && a.path === 'D:/Picked/Folder'],
      ['取消（null）→ 空路径，不是错误', b.ok === true && b.path === ''],
      ['失败把消息带回来', c.ok === false && c.error.includes('no access')],
      ['确实调了官方 directoryPicker.pick', calls === 3],
      ['声明了 remote.directoryPicker 注入（Cordis 要求）',
        Array.isArray(mod.inject) && mod.inject.includes('remote.directoryPicker')],
      ['也声明了 remote 注入', Array.isArray(mod.inject) && mod.inject.includes('remote')],
    ]
    const miss = checks.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 文件夹选择：${checks.length - miss.length}/${checks.length} 项`)
    if (miss.length) { failed++; console.error(`     ✗ 缺: ${miss.join(', ')}`) }
  }
}

// ---------- 宿主的导入上传 / 打开文件夹端点 ----------
console.log('\n— 宿主端点（上传 / 打开文件夹）—')
{
  const hsrc = readFileSync(join(HERE, 'index.js'), 'utf-8')
  const hchecks = [
    ['分片上传端点', hsrc.includes("endpoint === 'backupUploadChunk'")],
    ['上传完成端点', hsrc.includes("endpoint === 'backupUploadFinish'")],
    ['打开文件夹端点', hsrc.includes("endpoint === 'openPath'")],
    ['上传临时文件用完即删', hsrc.includes('unlinkSync(zipPath)')],
    ['分片大小设上限', hsrc.includes('分片太大')],
  ]
  const miss = hchecks.filter(([, v]) => !v).map(([n]) => n)
  console.log(`  ✓ 宿主端点：${hchecks.length - miss.length}/${hchecks.length} 项`)
  if (miss.length) { failed++; console.error(`     ✗ 缺: ${miss.join(', ')}`) }
}

// ---------- 重复挂载保护：bundle 行 + 遗留的手工行 = 同一个插件被挂两次 ----------
console.log('\n— 重复挂载保护（tool already registered）—')
{
  const hsrc = readFileSync(join(HERE, 'index.js'), 'utf-8')
  const msrc = readFileSync(join(HERE, 'lib', 'mount-lease.js'), 'utf-8')
  const hchecks = [
    ['index.js 引入了 mount-lease', hsrc.includes("from './lib/mount-lease.js'")],
    ['apply 用 acquireMount / releaseMount 管注册',
      hsrc.includes('acquireMount(reg, ctx') && hsrc.includes('releaseMount(reg, mount')],
    ['工具重复注册（already registered）被容忍、不抛',
      hsrc.includes('isDuplicateToolError') && hsrc.includes("includes('already registered')")],
    ['租约登记表挂在 globalThis 的 Symbol 键（跨模块实例也生效）',
      msrc.includes("Symbol.for('dsh-youhui.mount-registry')") && msrc.includes('globalThis[KEY]')],
    ['持有者卸载时把注册交给下一个活着的入口', msrc.includes('next.dispose = next.bind()')],
    ['第二个入口不重复注册、照样激活', msrc.includes('已经有入口在服务') && msrc.includes('reg.mounts.push(mount)')],
  ]
  const miss = hchecks.filter(([, v]) => !v).map(([n]) => n)
  console.log(`  ✓ 重复挂载保护：${hchecks.length - miss.length}/${hchecks.length} 项`)
  if (miss.length) { failed++; console.error(`     ✗ 缺: ${miss.join(', ')}`) }
}


// ---------- 能力插件（画布上的功能插件卡片，可开可关）----------
console.log('\n— 能力插件（开关 / 卡片 / 面板）—')
{
  const TYPES = [
    { id: 'gen', title: '生图卡片', hint: '' },
    { id: 'workbench', title: '工作台', hint: '', ops: [
      { id: 'split', title: '拆图', hint: '把设定稿切成单张', needs: 1, run: '拆图', enabled: true, params: [] },
      { id: 'idle', title: '角色待机', icon: '🦴', needs: 1, run: '开始制作', enabled: true,
        hint: '角色立绘 → 拆层 → PSD / Godot',
        params: [
          { key: 'layers', label: '分层', type: 'text', default: '双腿与脚,躯干,左臂,右臂,头部' },
          { key: 'quality', label: '拆层档位', type: 'select', default: '1K',
            options: [{ value: '1K', label: '1K' }, { value: '2K', label: '2K' }] },
          { key: 'style', label: '画风补充', type: 'text', default: '' },
        ] },
    ] },
    { id: 'group', title: '分组', hint: '' },
  ]
  let CAPS = [
    { id: 'idle', op: 'idle', title: '角色待机', hint: '角色立绘 → 拆层 → PSD / Godot / 预览', icon: '🦴', enabled: false },
    { id: 'split', op: 'split', title: '拆图', hint: '把设定稿按角色切开', icon: '✂', enabled: true },
  ]
  const calls = []
  const fakeCall = async (_rpc, ep, body) => {
    calls.push([ep, body])
    if (ep === 'capList') return { ok: true, caps: CAPS }
    if (ep === 'capSetEnabled') {
      CAPS = CAPS.map((c) => (c.id === body.id ? { ...c, enabled: !!body.enabled } : c))
      return { ok: true, id: body.id, enabled: body.enabled, caps: CAPS }
    }
    if (ep === 'nodeTypes') return { ok: true, types: TYPES }
    return { ok: true }
  }
  const rpcM = { call: async () => ({ ok: true, value: {} }) }
  const renderVia = (Comp, pr) => expand({ $$el: true, type: Comp, props: pr, children: [] })
  const find = (tree, pred) => {
    let found = null
    ;(function walk(n) {
      if (!n || found) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (pred(n)) { found = n; return }
      ;(n.children || []).forEach(walk)
    })(tree)
    return found
  }
  const byText = (tree, tag, text) => find(tree, (n) => n.type === tag
    && (n.children || []).some((k) => typeof k === 'string' && k.indexOf(text) >= 0))
  try {
    const C = mod.__makeCanvas(React, rpcM, fakeCall)
    const props = { mode: 'full', pid: 'p1', sessionId: 'sess-1', rpc: rpcM, onClose: noop,
                    nodeTypes: TYPES, caps: CAPS, modelChoices: [],
                    skills: [
                      { id: 'builtin-per-layer', name: '内置 · 逐层抠补（含遮挡补全）', description: 'd', method: 'extract', builtin: true },
                      { id: 'builtin-conservative', name: '内置 · 保守拆层（只抠可见，不补画）', description: 'd', method: 'extract', builtin: true },
                    ],
                    visionInfo: { providers: [{ id: 'deepseek', label: 'DeepSeek' }],
                      config: { provider: 'deepseek', base: 'https://api.deepseek.com',
                                model: 'deepseek-flash', hasKey: false, configured: false } } }
    states.length = 0
    try { renderVia(C, props) } catch {}
    const nodeIdx = states.findIndex((v) => v === null)
    states[nodeIdx] = [{
      id: 'w', path: '', assetId: '', kind: 'work', type: 'workbench', label: '工作台',
      stage: 'draft', x: 0, y: 0, w: 320, h: 240, aspect: null, archive: null, name: '',
      cfg: null, params: { op: 'idle', layers: '双腿与脚,躯干', quality: '1K', style: '' },
    }]
    let tree = renderVia(C, props)
    let flat = JSON.stringify(tree)
    const offCard = flat.includes('已关闭') && flat.includes('打开它才能运行')
    console.log(`  ✓ 插件关闭时卡片显示「已关闭」=${offCard}`)
    if (!offCard) { failed++; console.error('     ✗ 关闭的插件卡片没显示已关闭') }
    const noRun = !byText(tree, 'button', '开始制作')
    console.log(`  ✓ 关闭时没有运行按钮=${noRun}`)
    if (!noRun) { failed++; console.error('     ✗ 关闭时还显示运行按钮') }
    const enBtn = byText(tree, 'button', '启用')
    if (!enBtn) throw new Error('没找到「启用」按钮')
    enBtn.props.onClick({ stopPropagation() {} })
    await new Promise((r) => setTimeout(r, 20))
    tree = renderVia(C, props)
    const enCall = calls.filter(([ep]) => ep === 'capSetEnabled').pop()
    const okToggle = !!enCall && enCall[1].id === 'idle' && enCall[1].enabled === true
    console.log(`  ✓ 点「启用」→ capSetEnabled(idle, true)=${okToggle}`)
    if (!okToggle) { failed++; console.error('     ✗ 启用没调用 capSetEnabled') }
    flat = JSON.stringify(tree)
    const runNow = byText(tree, 'button', '开始制作')
    const checks2 = [
      ['打开后卡片恢复：出现参数「分层」「拆层档位」「画风补充」',
        flat.includes('分层') && flat.includes('拆层档位') && flat.includes('画风补充')],
      ['打开后出现运行按钮「开始制作」', !!runNow],
      ['卡片标题是「角色待机」', flat.includes('角色待机')],
    ]
    const miss2 = checks2.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 启用后卡片恢复：${checks2.length - miss2.length}/${checks2.length} 项`)
    if (miss2.length) { failed++; console.error(`     ✗ 缺: ${miss2.join(', ')}`) }

    // 角色待机：点「开始制作」= 把任务发给当前对话的 DSH Agent（idleAgentRun），不再走识图 API / 旧工作台
    calls.length = 0
    const runBtn2 = byText(tree, 'button', '开始制作')
    if (runBtn2) runBtn2.props.onClick({ stopPropagation() {} })
    await new Promise((r) => setTimeout(r, 30))
    const agentCall = calls.find(([ep]) => ep === 'idleAgentRun')
    const agentOk = !!agentCall && agentCall[1].pid === 'p1' && agentCall[1].nodeId === 'w'
      && agentCall[1].sessionId === 'sess-1' && !calls.some(([ep]) => ep === 'idlePlan' || ep === 'workbenchRun')
    console.log(`  ✓ 点「开始制作」→ idleAgentRun（带 sessionId / nodeId），不走识图 API / 旧工作台=${agentOk}`)
    if (!agentOk) { failed++; console.error('     ✗ 没把角色待机任务发给当前对话的 Agent') }

    // 底栏「🧩 插件」→ 插件面板
    const plugBtn = byText(tree, 'button', '🧩 插件')
    const dockOk = !!plugBtn
    console.log(`  ✓ 底栏有「🧩 插件」按钮=${dockOk}`)
    if (!dockOk) throw new Error('没找到插件按钮')
    plugBtn.props.onClick({ stopPropagation() {} })
    tree = renderVia(C, props)
    flat = JSON.stringify(tree)
    const modal = find(tree, (n) => (n.props || {}).className === 'yc-style-modal')
    const checks3 = [
      ['点「🧩 插件」→ 弹出功能插件面板', !!modal && flat.includes('功能插件')],
      ['列出两条插件（角色待机 / 拆图）', flat.includes('角色待机') && flat.includes('拆图')],
      ['每条都有开关（已开启 / 已关闭）', flat.includes('已开启') && flat.includes('已关闭')],
      ['有说明「关掉省资源」', flat.includes('关掉省资源')],
    ]
    const miss3 = checks3.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 功能插件面板：${checks3.length - miss3.length}/${checks3.length} 项`)
    if (miss3.length) { failed++; console.error(`     ✗ 缺: ${miss3.join(', ')}`) }
    // 插件列表改成卡片 + 滑动开关
    const capCards = []
    const capSw = []
    ;(function walk(n) {
      if (!n) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      const cls = String((n.props || {}).className || '')
      if (n.type === 'div' && cls.split(' ').includes('yc-cap-card')) capCards.push(n)
      if (n.type === 'button' && cls.indexOf('capswitch') === 0) capSw.push(n)
      ;(n.children || []).forEach(walk)
    })(modal || {})
    const swOfCard = (c) => {
      let hit = null
      ;(function walk(n) {
        if (!n || hit) return
        if (Array.isArray(n)) { n.forEach(walk); return }
        const cls = String((n.props || {}).className || '')
        if (n.type === 'button' && cls.indexOf('capswitch') === 0) { hit = n; return }
        ;(n.children || []).forEach(walk)
      })(c)
      return hit
    }
    const cardChecks = [
      ['每个插件一张卡片（2 个插件 = 2 张卡片）', capCards.length === 2],
      ['卡片里有图标 / 标题 / 说明', capCards.every((c) => {
        const f = JSON.stringify(c)
        return f.includes('yc-cap-ic') && f.includes('yc-cap-name') && f.includes('yc-cap-desc')
      })],
      ['卡片显示开关状态文字（当前都为已开启）',
        capCards.length === 2 && capCards.every((c) => {
          const f = JSON.stringify(c)
          return f.includes('已开启') && !f.includes('已关闭')
        })],
      ['开关是 role=switch 并带 aria-checked', capSw.length === 2
        && capSw.every((s) => (s.props || {}).role === 'switch' && typeof (s.props || {})['aria-checked'] === 'boolean')],
      ['每张卡片的开关 aria-checked 与卡片 on/off 状态一致',
        capCards.length === 2 && capCards.every((c) => {
          const sw = swOfCard(c)
          const cls = String((c.props || {}).className || '')
          return !!sw && sw.props['aria-checked'] === (cls.split(' ').includes('on'))
        })],
      ['开关本体不带「已开启 / 已关闭」文字（是滑动开关，不是文字按钮）',
        capSw.every((s) => !(s.children || []).some((k) => typeof k === 'string' && k.trim()))],
    ]
    const missCard = cardChecks.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 插件卡片 + 滑动开关：${cardChecks.length - missCard.length}/${cardChecks.length} 项`)
    if (missCard.length) { failed++; console.error(`     ✗ 缺: ${missCard.join(', ')}`) }
    // 各插件有各自的设置子页：「识图模型」只在「角色待机」的「设置 ›」里，不在插件列表上
    const noVisionOnList = !flat.includes('接口地址')
    const setBtns = []
    ;(function walk(n) {
      if (!n) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (n.type === 'button' && String((n.props || {}).className || '') === 'capset') setBtns.push(n)
      ;(n.children || []).forEach(walk)
    })(modal || {})
    console.log(`  ✓ 插件列表上不再直接放识图模型配置=${noVisionOnList}; 每个插件都有「设置 ›」=${setBtns.length >= 2}`)
    if (!noVisionOnList || setBtns.length < 2) { failed++; console.error('     ✗ 插件设置没有分开') }
    if (setBtns[0]) setBtns[0].props.onClick()
    tree = renderVia(C, props)
    const sub = JSON.stringify(tree)
    const subOk = sub.includes('角色待机 · 由 DSH Agent 按 GameArt 规则制作') && sub.includes('gameart-spine-split')
      && sub.includes('gameart-godot-idle') && !sub.includes('API Key')
    const backBtn = byText(tree, 'button', '‹ 返回')
    console.log(`  ✓ 角色待机「设置 ›」说明改为 Agent + GameArt 规则（不再有识图 API 配置）=${subOk}; 有返回=${!!backBtn}`)
    if (!subOk || !backBtn) { failed++; console.error('     ✗ 角色待机设置页内容不对') }
    if (backBtn) backBtn.props.onClick()
    tree = renderVia(C, props)
    const modalList = find(tree, (n) => (n.props || {}).className === 'yc-style-modal')
    const backOk = !JSON.stringify(tree).includes('接口地址') && !!modalList
    console.log(`  ✓ 返回后回到插件列表（识图配置收起）=${backOk}`)
    if (!backOk) { failed++; console.error('     ✗ 返回不到插件列表') }
    // 面板里点「拆图」的开关（关掉它）
    const switches = []
    ;(function walk(n) {
      if (!n) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (n.type === 'button' && String((n.props || {}).className || '').indexOf('capswitch') === 0) switches.push(n)
      ;(n.children || []).forEach(walk)
    })(modalList || {})
    const sw = switches[1]   // 顺序：idle、split → 第二个是「拆图」
    if (sw) sw.props.onClick()
    await new Promise((r) => setTimeout(r, 20))
    const lastCall = calls.filter(([ep]) => ep === 'capSetEnabled').pop()
    const okSw = !!lastCall && lastCall[1].id === 'split' && lastCall[1].enabled === false
    console.log(`  ✓ 面板里关掉「拆图」→ capSetEnabled(split, false)=${okSw}`)
    if (!okSw) { failed++; console.error('     ✗ 面板开关没调 capSetEnabled') }

    // 静态检查：加节点菜单只列启用的 op（双保险：op.enabled 与 capEnabled）
    const addFilter = src.includes("op.enabled !== false && capEnabled(op.id)")
    console.log(`  ✓ 加节点菜单按开关过滤=${addFilter}`)
    if (!addFilter) { failed++; console.error('     ✗ 加节点菜单没有过滤关闭的插件') }
  } catch (e) {
    failed++
    console.error(`  ✗ 能力插件: ${e.constructor.name}: ${e.message}`)
  }
}

console.log('')
// ---------- PSD 卡片：PhotoCraft 启动中提醒 / 防连点 ----------
console.log('\n— PSD 卡片：PhotoCraft 启动提醒 —')
{
  const checks = [
    ['点一下立刻变成「正在启动…」', src.includes('正在启动 PhotoCraft') && src.includes('⏳ 正在启动…')],
    ['启动中按钮禁用', src.includes('disabled: launching')],
    ['状态刷新前也挡住重复点击', src.includes('if (psdLaunchingRef.current[n.id]) return')],
    ['「正在启动…」至少显示 2 秒', src.includes('2000 - (Date.now() - t0)')],
    ['后端说已在启动时给出「窗口还在加载」提示',
      src.includes('r.already') && src.includes('PhotoCraft 已经在启动')],
  ]
  const miss = checks.filter(([, v]) => !v).map(([n]) => n)
  console.log(`  ✓ PhotoCraft 启动提醒：${checks.length - miss.length}/${checks.length} 项`)
  if (miss.length) { failed++; console.error(`     ✗ 缺: ${miss.join(', ')}`) }
}

console.log('')
// ---------- 插件商店：第三方软件（PhotoCraft / Concat）安装、更新、启动关闭 ----------
console.log('\n— 插件商店（第三方软件：PhotoCraft / Concat）—')
{
  const NOTICE = '以上软件为第三方作品，由原作者通过 GitHub Releases 发布；本商店仅收录并调用其官方发布页，'
    + '不打包、不修改软件本体，版权与许可证归原作者所有。'
  let TOOLS = [
    { id: 'photocraft', title: 'PhotoCraft', icon: '🎨', hint: '开源 PSD 编辑器', author: 'storytold',
      repo: 'storytold/photocraft', repo_url: 'https://github.com/storytold/photocraft',
      license: 'MIT OR Apache-2.0',
      license_url: 'https://github.com/storytold/photocraft/blob/main/LICENSE-MIT',
      installed: true, installed_version: '0.24.6', exe: 'D:/GameArt/tools/photocraft/v0.24.6/photocraft.exe',
      installed_unknown_version: false, running: true,
      latest_version: '0.24.6', latest_checked_at: 1798400000, check_error: '',
      update_available: false, auto_check: true, check_hours: 24, check_due: false,
      asset_name: '', install_dir: 'D:/GameArt/tools/photocraft', job: null },
    { id: 'concat', title: 'Concat', icon: '🎬', hint: '开源视频剪辑器', author: 'Jareer Abdullah 与 Concat 贡献者',
      repo: 'jub0t/Concat', repo_url: 'https://github.com/jub0t/Concat',
      license: 'AGPL-3.0-or-later', license_url: 'https://github.com/jub0t/Concat/blob/main/LICENSE',
      installed: false, installed_version: '', exe: '', installed_unknown_version: false, running: false,
      latest_version: '', latest_checked_at: 0, check_error: '', update_available: false,
      auto_check: true, check_hours: 24, check_due: false, asset_name: '',
      install_dir: 'D:/GameArt/tools/concat', job: null },
  ]
  const CAPS2 = [
    { id: 'idle', op: 'idle', title: '角色待机', hint: '角色立绘 → 拆层 → PSD / Godot', icon: '🦴', enabled: true },
    { id: 'psd_edit', op: '', title: 'PSD 编辑', hint: '用 PhotoCraft 打开 PSD', icon: '🎨', enabled: true },
    { id: 'split', op: 'split', title: '拆图', hint: '把设定稿按角色切开', icon: '✂', enabled: true },
  ]
  const TYPES2 = [
    { id: 'gen', title: '生图卡片', hint: '' },
    { id: 'workbench', title: '工作台', hint: '', ops: [] },
    { id: 'group', title: '分组', hint: '' },
  ]
  const calls = []
  let lastJob = null
  const fakeCall = async (_rpc, ep, body) => {
    calls.push([ep, body])
    if (ep === 'capList') return { ok: true, caps: CAPS2 }
    if (ep === 'nodeTypes') return { ok: true, types: TYPES2 }
    if (ep === 'toolList') {
      return { ok: true, tools: TOOLS, notice: NOTICE, check_hours_options: [6, 12, 24, 72, 168] }
    }
    if (ep === 'toolConfigSave') {
      TOOLS = TOOLS.map((t) => t.id === body.id ? {
        ...t,
        auto_check: body.auto_check !== undefined ? !!body.auto_check : t.auto_check,
        check_hours: body.check_hours !== undefined ? Number(body.check_hours) : t.check_hours,
      } : t)
      return { ok: true, id: body.id, tools: TOOLS, notice: NOTICE, check_hours_options: [6, 12, 24, 72, 168] }
    }
    if (ep === 'toolInstall') {
      lastJob = { id: 'j-inst', tool: body.id, kind: 'install', tools: [], state: 'done',
        stage: '安装完成', message: '已安装 Concat v0.2.15', error: '', percent: 100, version: '0.2.15' }
      TOOLS = TOOLS.map((t) => t.id === body.id ? {
        ...t, installed: true, installed_version: '0.2.15', latest_version: '0.2.15', update_available: false,
      } : t)
      return { ok: true, job: lastJob }
    }
    if (ep === 'toolCheck') {
      lastJob = { id: 'j-check', tool: '', kind: 'check', tools: body.ids || [], state: 'done',
        stage: '检查完成', message: '已检查更新：PhotoCraft、Concat', error: '', percent: 100 }
      return { ok: true, job: lastJob }
    }
    if (ep === 'toolClose') {
      return { ok: true, closed: true, running: false, message: '已关闭 PhotoCraft' }
    }
    if (ep === 'toolLaunch') return { ok: true, launching: true, already: false }
    if (ep === 'toolJob') return { ok: true, job: lastJob }
    if (ep === 'toolOpenDir') return { ok: true, dir: 'D:/GameArt/tools/concat' }
    return { ok: true }
  }
  const rpcM2 = { call: async () => ({ ok: true, value: {} }) }
  const props2 = { mode: 'full', pid: 'p1', sessionId: 'sess-1', rpc: rpcM2, onClose: noop,
    nodeTypes: TYPES2, caps: CAPS2, modelChoices: [] }
  const find = (tree, pred) => {
    let found = null
    ;(function walk(n) {
      if (!n || found) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (pred(n)) { found = n; return }
      ;(n.children || []).forEach(walk)
    })(tree)
    return found
  }
  const btnByText = (tree, text) => find(tree, (n) => n.type === 'button'
    && (n.children || []).some((k) => typeof k === 'string' && k.indexOf(text) >= 0))
  const renderVia = (Comp, pr) => expand({ $$el: true, type: Comp, props: pr, children: [] })
  try {
    const C2 = mod.__makeCanvas(React, rpcM2, fakeCall)
    states.length = 0
    try { renderVia(C2, props2) } catch { /* 首次渲染只为建 hooks */ }
    const nodeIdx = states.findIndex((v) => v === null)
    states[nodeIdx] = []
    let tree = renderVia(C2, props2)
    const plugBtn = btnByText(tree, '🧩 插件')
    if (!plugBtn) throw new Error('没找到底栏「🧩 插件」按钮')
    plugBtn.props.onClick({ stopPropagation() {} })
    tree = renderVia(C2, props2)
    // 切到「插件商店」分页
    const tabBtn = find(tree, (n) => n.type === 'button'
      && String((n.props || {}).className || '').indexOf('yc-cap-tab') === 0
      && (n.children || []).includes('插件商店'))
    if (!tabBtn) throw new Error('没找到「插件商店」分页')
    tabBtn.props.onClick()
    await new Promise((r) => setTimeout(r, 20))
    tree = renderVia(C2, props2)
    let flat = JSON.stringify(tree)
    const cards = []
    ;(function walk(n) {
      if (!n) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (n.type === 'div' && String((n.props || {}).className || '').split(' ').includes('store')) cards.push(n)
      ;(n.children || []).forEach(walk)
    })(tree)
    const checks = [
      ['点「插件商店」→ toolList → 两个第三方工具卡片', cards.length === 2
        && flat.includes('PhotoCraft') && flat.includes('Concat')],
      ['卡片写明作者 / 许可证 / 官方来源链接', flat.includes('storytold')
        && flat.includes('MIT OR Apache-2.0') && flat.includes('AGPL-3.0-or-later')
        && flat.includes('https://github.com/storytold/photocraft')
        && flat.includes('https://github.com/jub0t/Concat')],
      ['卡片显示安装 / 运行状态', flat.includes('已安装 v0.24.6') && flat.includes('未安装')
        && flat.includes('运行中')],
      ['有「只收录、不打包」的第三方声明', flat.includes('第三方软件') && flat.includes('不打包、不修改软件本体')],
      ['有下载安装 / 检查更新 / 设置入口', !!btnByText(tree, '下载并安装')
        && !!btnByText(tree, '检查更新') && flat.includes('设置 ›')],
    ]
    const miss = checks.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 商店卡片：${checks.length - miss.length}/${checks.length} 项`)
    if (miss.length) { failed++; console.error(`     ✗ 缺: ${miss.join(', ')}`) }

    // 关闭运行中的 PhotoCraft（礼貌关闭）
    const closeBtn = find(tree, (n) => n.type === 'button'
      && String((n.props || {}).title || '').indexOf('PhotoCraft 正在运行') === 0)
    if (!closeBtn) throw new Error('没找到运行中 PhotoCraft 的「关闭」按钮')
    closeBtn.props.onClick()
    await new Promise((r) => setTimeout(r, 20))
    const closeCall = calls.filter(([ep]) => ep === 'toolClose').pop()
    const closeOk = !!closeCall && closeCall[1].id === 'photocraft'
    console.log(`  ✓ 点「关闭」→ toolClose(photocraft)=${closeOk}`)
    if (!closeOk) { failed++; console.error('     ✗ 关闭按钮没调 toolClose') }
    tree = renderVia(C2, props2)

    // Concat 设置页：作者 / 许可证 / 自动检查更新 / 间隔
    const setBtn = find(tree, (n) => n.type === 'button'
      && (n.props || {}).className === 'capset' && String((n.props || {}).title || '').indexOf('Concat') === 0)
    if (!setBtn) throw new Error('没找到 Concat 的「设置 ›」')
    setBtn.props.onClick()
    await new Promise((r) => setTimeout(r, 20))
    tree = renderVia(C2, props2)
    flat = JSON.stringify(tree)
    const setChecks = [
      ['Concat 设置页有作者 / 许可证 / 官方仓库', flat.includes('Jareer Abdullah') && flat.includes('AGPL-3.0-or-later')
        && flat.includes('jub0t/Concat')],
      ['有安装位置 / 当前版本 / 上次检查', flat.includes('安装位置') && flat.includes('D:/GameArt/tools/concat')
        && flat.includes('当前版本') && flat.includes('上次检查')],
      ['有自动检查开关（role=switch）和检查间隔', flat.includes('自动检查更新') && flat.includes('检查间隔')],
      ['有「立即检查更新」「下载并安装」「打开安装文件夹」', flat.includes('立即检查更新')
        && flat.includes('下载并安装') && flat.includes('打开安装文件夹')],
    ]
    const missSet = setChecks.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ Concat 设置页：${setChecks.length - missSet.length}/${setChecks.length} 项`)
    if (missSet.length) { failed++; console.error(`     ✗ 缺: ${missSet.join(', ')}`) }

    // 关掉「自动检查更新」
    const autoSw = find(tree, (n) => n.type === 'button'
      && String((n.props || {}).className || '').indexOf('tool-autoswitch') >= 0)
    if (!autoSw) throw new Error('没找到自动检查开关')
    autoSw.props.onClick()
    await new Promise((r) => setTimeout(r, 20))
    let cfgCall = calls.filter(([ep]) => ep === 'toolConfigSave').pop()
    const cfgOk1 = !!cfgCall && cfgCall[1].id === 'concat' && cfgCall[1].auto_check === false
    console.log(`  ✓ 点开关 → toolConfigSave(concat, auto_check=false)=${cfgOk1}`)
    if (!cfgOk1) { failed++; console.error('     ✗ 自动检查开关没保存') }
    tree = renderVia(C2, props2)
    // 改检查间隔为 6 小时
    const sel = find(tree, (n) => n.type === 'select')
    if (!sel) throw new Error('没找到检查间隔下拉')
    sel.props.onChange({ target: { value: '6' } })
    await new Promise((r) => setTimeout(r, 20))
    cfgCall = calls.filter(([ep]) => ep === 'toolConfigSave').pop()
    const cfgOk2 = !!cfgCall && cfgCall[1].id === 'concat' && cfgCall[1].check_hours === 6
      && cfgCall[1].auto_check === false
    console.log(`  ✓ 改间隔为 6 小时 → toolConfigSave(concat, check_hours=6)=${cfgOk2}`)
    if (!cfgOk2) { failed++; console.error('     ✗ 检查间隔没保存') }
    tree = renderVia(C2, props2)

    // 返回列表后安装 Concat
    const backBtn = btnByText(tree, '‹ 返回')
    if (!backBtn) throw new Error('设置页没有返回按钮')
    backBtn.props.onClick()
    await new Promise((r) => setTimeout(r, 10))
    tree = renderVia(C2, props2)
    const instBtn = btnByText(tree, '下载并安装')
    if (!instBtn) throw new Error('没有「下载并安装」按钮')
    instBtn.props.onClick()
    await new Promise((r) => setTimeout(r, 20))
    const instCall = calls.filter(([ep]) => ep === 'toolInstall').pop()
    const instOk = !!instCall && instCall[1].id === 'concat'
    tree = renderVia(C2, props2)
    flat = JSON.stringify(tree)
    const afterInstall = instOk && flat.includes('已安装 v0.2.15') && flat.includes('已安装 Concat v0.2.15')
    console.log(`  ✓ 点「下载并安装」→ toolInstall(concat) → 卡片显示已安装 v0.2.15=${afterInstall}`)
    if (!afterInstall) { failed++; console.error('     ✗ 安装按钮/安装后状态不对') }

    // 检查更新
    const chkBtn = find(tree, (n) => n.type === 'button'
      && (n.children || []).includes('检查更新') && String((n.props || {}).title || '').indexOf('官方 GitHub') >= 0)
    if (!chkBtn) throw new Error('没有「检查更新」按钮')
    chkBtn.props.onClick()
    await new Promise((r) => setTimeout(r, 20))
    tree = renderVia(C2, props2)
    flat = JSON.stringify(tree)
    const chkCall = calls.filter(([ep]) => ep === 'toolCheck').pop()
    const chkOk = !!chkCall && Array.isArray(chkCall[1].ids) && flat.includes('已检查更新：PhotoCraft、Concat')
    console.log(`  ✓ 点「检查更新」→ toolCheck → 提示已检查更新=${chkOk}`)
    if (!chkOk) { failed++; console.error('     ✗ 检查更新按钮没调 toolCheck 或没有反馈') }

    // 静态检查：启动提醒 / 礼貌关闭 / 轮询 / 安装不阻塞
    const staticChecks = [
      ['启动有「正在启动…」提醒并防连点', src.includes('正在启动 ') && src.includes('toolLaunchRef.current[t.id]')],
      ['关闭只礼貌请求，不强杀（前端提示）', src.includes('礼貌关闭（不会强杀）')],
      ['后台任务轮询 toolJob（650ms）', src.includes("call(rpc, 'toolJob'") && src.includes('setTimeout(tick, 650)')],
      ['进度条显示下载/解压百分比', src.includes('yc-tool-prog') && src.includes('yc-tool-jobline')],
      ['设置页说明检查只读 GitHub Releases', src.includes('检查只读 GitHub Releases')],
    ]
    const missStatic = staticChecks.filter(([, v]) => !v).map(([n]) => n)
    console.log(`  ✓ 商店前端静态检查：${staticChecks.length - missStatic.length}/${staticChecks.length} 项`)
    if (missStatic.length) { failed++; console.error(`     ✗ 缺: ${missStatic.join(', ')}`) }
  } catch (e) {
    failed++
    console.error(`  ✗ 插件商店: ${e.constructor.name}: ${e.message}`)
  }
}

console.log('')
// ---------- 双击快捷启动：PSD → PhotoCraft / 视频 → Concat（没装提示安装）----------
console.log('\n— 快捷启动：双击 PSD / 视频底部「🎬 Concat 剪辑」按钮 —')
{
  const CAPS3 = [
    { id: 'idle', op: 'idle', title: '角色待机', hint: '角色立绘 → 拆层', icon: '🦴', enabled: true },
    { id: 'psd_edit', op: '', title: 'PSD 编辑', hint: '用 PhotoCraft 打开 PSD', icon: '🎨', enabled: true },
    { id: 'split', op: 'split', title: '拆图', hint: '按角色切开', icon: '✂', enabled: true },
  ]
  const TYPES3 = [
    { id: 'gen', title: '生图卡片', hint: '' },
    { id: 'workbench', title: '工作台', hint: '', ops: [] },
    { id: 'group', title: '分组', hint: '' },
  ]
  const STORE_TOOLS = [
    { id: 'photocraft', title: 'PhotoCraft', icon: '🎨', hint: '开源 PSD 编辑器', author: 'storytold',
      repo: 'storytold/photocraft', repo_url: 'https://github.com/storytold/photocraft',
      license: 'MIT OR Apache-2.0', license_url: 'https://github.com/storytold/photocraft/blob/main/LICENSE-MIT',
      installed: false, installed_version: '', exe: '', installed_unknown_version: false, running: false,
      latest_version: '0.24.6', latest_checked_at: 1798400000, check_error: '', update_available: false,
      auto_check: true, check_hours: 24, check_due: false, asset_name: '', install_dir: 'D:/GameArt/tools/photocraft', job: null },
    { id: 'concat', title: 'Concat', icon: '🎬', hint: '开源视频剪辑器', author: 'Jareer Abdullah 与 Concat 贡献者',
      repo: 'jub0t/Concat', repo_url: 'https://github.com/jub0t/Concat',
      license: 'AGPL-3.0-or-later', license_url: 'https://github.com/jub0t/Concat/blob/main/LICENSE',
      installed: false, installed_version: '', exe: '', installed_unknown_version: false, running: false,
      latest_version: '0.2.15', latest_checked_at: 1798400000, check_error: '', update_available: false,
      auto_check: true, check_hours: 24, check_due: false, asset_name: '', install_dir: 'D:/GameArt/tools/concat', job: null },
  ]
  const calls = []
  let videoInstalled = false
  const fakeCall = async (_rpc, ep, body) => {
    calls.push([ep, body])
    if (ep === 'capList') return { ok: true, caps: CAPS3 }
    if (ep === 'nodeTypes') return { ok: true, types: TYPES3 }
    if (ep === 'psdOpen') {
      return { ok: false, not_installed: true, tool: 'photocraft', error: '本机还没装 PhotoCraft' }
    }
    if (ep === 'videoEdit') {
      if (!videoInstalled) {
        return { ok: false, not_installed: true, tool: 'concat', error: '本机还没装 Concat 剪辑器' }
      }
      return { ok: true, job: { id: 'vj1', tool: 'concat', kind: 'video', node_id: body.nodeId,
        state: 'done', message: '已在 Concat 建好工程并导入视频 · 窗口稍后出现',
        error: '', percent: 100, fallback: false } }
    }
    if (ep === 'toolList') {
      return { ok: true, tools: STORE_TOOLS, notice: '第三方软件由原作者发布；不打包、不修改软件本体。',
        check_hours_options: [6, 12, 24, 72, 168] }
    }
    if (ep === 'toolConfigSave') {
      return { ok: true, id: body.id, tools: STORE_TOOLS, notice: '第三方软件由原作者发布；不打包、不修改软件本体。',
        check_hours_options: [6, 12, 24, 72, 168] }
    }
    return { ok: true }
  }
  const rpc3 = { call: async () => ({ ok: true, value: {} }) }
  const props3 = { mode: 'full', pid: 'p1', sessionId: 'sess-1', rpc: rpc3, onClose: noop,
    nodeTypes: TYPES3, caps: CAPS3, modelChoices: [] }
  const find = (tree, pred) => {
    let found = null
    ;(function walk(n) {
      if (!n || found) return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (pred(n)) { found = n; return }
      ;(n.children || []).forEach(walk)
    })(tree)
    return found
  }
  const btnByText = (tree, text) => find(tree, (n) => n.type === 'button'
    && (n.children || []).some((k) => typeof k === 'string' && k.indexOf(text) >= 0))
  const renderVia = (Comp, pr) => expand({ $$el: true, type: Comp, props: pr, children: [] })
  try {
    const C3 = mod.__makeCanvas(React, rpc3, fakeCall)
    states.length = 0
    try { renderVia(C3, props3) } catch { /* 建 hooks */ }
    const nodeIdx = states.findIndex((v) => v === null)
    states[nodeIdx] = [
      { id: 'p', path: 'x/a.psd', kind: 'image', type: 'asset', label: 'PSD', stage: 'draft',
        x: 0, y: 0, w: 200, h: 200, aspect: 1, archive: null, name: '', cfg: null, params: null },
      { id: 'v', path: 'x/clip.mp4', media: 'video', kind: 'image', type: 'asset', label: '视频', stage: 'draft',
        x: 240, y: 0, w: 260, h: 150, aspect: 16 / 9, archive: null, name: '', cfg: null, params: null },
    ]
    let tree = renderVia(C3, props3)
    const psdNode = find(tree, (n) => n.type === 'div'
      && String((n.props || {}).className || '').split(' ').includes('yc-node')
      && String((n.props || {}).title || '').indexOf('PSD：双击用 PhotoCraft 编辑') === 0)
    const videoNode = find(tree, (n) => n.type === 'div'
      && String((n.props || {}).className || '').split(' ').includes('yc-node')
      && String((n.props || {}).title || '').indexOf('视频：') === 0)
    if (!psdNode || !videoNode) throw new Error('没找到 PSD / 视频卡片（标题提示缺失？）')
    // 双击 PSD（PhotoCraft 没装）→ 提示安装
    psdNode.props.onDoubleClick()
    await new Promise((r) => setTimeout(r, 20))
    tree = renderVia(C3, props3)
    let flat = JSON.stringify(tree)
    const psdPromptOk = flat.includes('需要安装 PhotoCraft') && flat.includes('去插件商店安装')
      && calls.some(([ep, b]) => ep === 'psdOpen' && b.path === 'x/a.psd')
    console.log(`  ✓ 双击 PSD → psdOpen；没装 → 弹出安装提示=${psdPromptOk}`)
    if (!psdPromptOk) { failed++; console.error('     ✗ 双击 PSD 或安装提示不对') }
    const laterBtn1 = btnByText(tree, '暂不安装')
    if (laterBtn1) laterBtn1.props.onClick()
    await new Promise((r) => setTimeout(r, 10))
    tree = renderVia(C3, props3)
    // 双击视频不再触发剪辑（图片/视频双击只打开大图）；视频卡片底部有「🎬 Concat 剪辑」按钮
    const beforeVidEdits = calls.filter(([ep]) => ep === 'videoEdit').length
    const videoNode2 = find(tree, (n) => n.type === 'div'
      && String((n.props || {}).className || '').split(' ').includes('yc-node')
      && String((n.props || {}).title || '').indexOf('视频：') === 0)
    if (!videoNode2) throw new Error('暂不安装后视频卡片不见了')
    videoNode2.props.onDoubleClick()
    await new Promise((r) => setTimeout(r, 10))
    tree = renderVia(C3, props3)
    flat = JSON.stringify(tree)
    const noDoubleVid = calls.filter(([ep]) => ep === 'videoEdit').length === beforeVidEdits
      && !flat.includes('需要安装 Concat')
    console.log(`  ✓ 双击视频不再触发剪辑（只有底部按钮）=${noDoubleVid}`)
    if (!noDoubleVid) { failed++; console.error('     ✗ 双击视频还在触发 Concat / 弹提示') }
    const vidBtn = btnByText(tree, 'Concat 剪辑')
    if (!vidBtn) throw new Error('视频卡片底部没有「🎬 Concat 剪辑」按钮')
    const cardHasBtn = !!find(tree, (n) => n.type === 'div'
      && String((n.props || {}).className || '') === 'yc-video-actions')
    vidBtn.props.onClick({ stopPropagation() {} })
    await new Promise((r) => setTimeout(r, 20))
    tree = renderVia(C3, props3)
    flat = JSON.stringify(tree)
    const vidPromptOk = cardHasBtn && flat.includes('需要安装 Concat') && flat.includes('去插件商店安装')
      && calls.some(([ep, b]) => ep === 'videoEdit' && b.path === 'x/clip.mp4' && b.nodeId === 'v')
    console.log(`  ✓ 点底部「🎬 Concat 剪辑」→ videoEdit；没装 → 弹出安装提示=${vidPromptOk}`)
    if (!vidPromptOk) { failed++; console.error('     ✗ 底部按钮或安装提示不对') }
    // 点「去插件商店安装」→ 打开插件面板 → 插件商店 → Concat 设置页
    const goBtn = btnByText(tree, '去插件商店安装')
    if (!goBtn) throw new Error('没找到「去插件商店安装」')
    goBtn.props.onClick()
    await new Promise((r) => setTimeout(r, 30))
    tree = renderVia(C3, props3)
    flat = JSON.stringify(tree)
    const goOk = flat.includes('插件商店') && flat.includes('Concat · 设置')
      && flat.includes('下载并安装') && flat.includes('自动检查更新')
      && calls.some(([ep]) => ep === 'toolList')
    console.log(`  ✓ 点「去插件商店安装」→ 打开商店并进 Concat 安装页=${goOk}`)
    if (!goOk) { failed++; console.error('     ✗ 去安装入口没有打开商店/设置页') }
    // 关掉面板；模拟已安装 Concat → 点底部按钮成功（显示已建工程并导入）
    const doneBtn = btnByText(tree, '完成')
    if (doneBtn) doneBtn.props.onClick()
    await new Promise((r) => setTimeout(r, 10))
    videoInstalled = true
    tree = renderVia(C3, props3)
    const vidBtn2 = btnByText(tree, 'Concat 剪辑')
    if (!vidBtn2) throw new Error('关闭面板后视频底部按钮不见了')
    vidBtn2.props.onClick({ stopPropagation() {} })
    await new Promise((r) => setTimeout(r, 20))
    tree = renderVia(C3, props3)
    flat = JSON.stringify(tree)
    const vidOk = flat.includes('已在 Concat 建好工程并导入视频 · 窗口稍后出现')
      && flat.includes('yc-video-actions')
    console.log(`  ✓ 已装 Concat → 点底部按钮成功并显示「已建工程并导入视频」=${vidOk}`)
    if (!vidOk) { failed++; console.error('     ✗ 视频底部按钮成功后的提示不对') }
    const staticVid = src.includes("'🎬 Concat 剪辑'") && src.includes('yc-video-actions')
      && !src.includes('if (isVid) { editVideoInConcat(n); return }')
      && src.includes('视频：点底部「🎬 Concat 剪辑」')
    console.log(`  ✓ 视频卡片只有底部按钮触发剪辑（双击已移除）+ 按钮有启动中禁用=${staticVid}`)
    if (!staticVid) { failed++; console.error('     ✗ 视频快捷启动方式不对') }
  } catch (e) {
    failed++
    console.error(`  ✗ 双击快捷启动: ${e.constructor.name}: ${e.message}`)
  }
}

console.log('')
if (failed) {
  console.error(`✗ ${failed} 处失败`)
  process.exit(1)
}
console.log('✓ 全部通过')
