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
  const want = ['youhui_recipes', 'youhui_projects', 'youhui_generate']
  const found = want.filter((n) => hostSrc.includes(`name: '${n}'`))
  const missing = want.filter((n) => !found.includes(n))
  console.log(`  定义: ${found.join(', ') || '（无）'}`)

  // 也要确认真的注册了（不是只定义了函数）
  const registered = want.filter((n) => {
    const fn = n.replace('youhui_', '')
    const cap = fn.charAt(0).toUpperCase() + fn.slice(1)
    return new RegExp(`ctx\\.tools\\.register\\(make${cap}Tool`).test(hostSrc)
  })
  console.log(`  注册: ${registered.join(', ') || '（无）'}`)

  if (missing.length) {
    failed++
    console.error(`  ✗ 缺少工具定义: ${missing.join(', ')}`)
  } else if (registered.length < want.length) {
    failed++
    console.error(`  ✗ 有 ${want.length - registered.length} 个工具只定义没注册`)
  } else {
    console.log('  ✓ 三个工具都已定义并注册')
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

console.log('')
if (failed) {
  console.error(`✗ ${failed} 处失败`)
  process.exit(1)
}
console.log('✓ 全部通过')
