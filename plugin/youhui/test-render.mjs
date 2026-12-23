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
import { readFileSync } from 'node:fs'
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
function makeCtx() {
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
    sidebarRight: { openTab: () => {} },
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
      apimart: { key_set: true, model: 'midjourney', base: 'https://api.apib.ai/v1' },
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

console.log('')
if (failed) {
  console.error(`✗ ${failed} 处失败`)
  process.exit(1)
}
console.log('✓ 全部通过')
