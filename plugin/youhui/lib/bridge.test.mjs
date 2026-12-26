/**
 * 只测桥本身：常驻进程、握手、路由、超大响应、崩溃恢复。
 * 不碰插件宿主，直接 node 跑。
 *
 *   node plugin/youhui/lib/bridge.test.mjs
 */
import { makeBridge } from './bridge.js'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { existsSync } from 'node:fs'

const HERE = dirname(fileURLToPath(import.meta.url))

/* 找到仓库根（含 src/projects.py 的那一层），而不是"当前目录"。
   以前用 process.cwd()：在 plugin/youhui 里跑就变成了插件目录当项目根，
   所有 op 都会报"项目目录不存在"——而这个测试当时报的是"imageBatch 失败"，
   看起来像功能坏了，其实是根目录找错了。 */
function findRoot(start) {
  let d = start
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(d, 'src', 'projects.py'))) return d
    const up = dirname(d)
    if (up === d) break
    d = up
  }
  return start
}

const ROOT = process.env.YOUHUI_TEST_ROOT || findRoot(HERE)
let PID = process.env.YOUHUI_TEST_PID || ''

let failed = 0
const ok = (name, cond, extra) => {
  if (cond) console.log('  ✓ ' + name + (extra ? '  ' + extra : ''))
  else { failed++; console.error('  ✗ ' + name + (extra ? '  ' + extra : '')) }
}

const bridge = makeBridge({ dir: HERE, python: () => process.env.YOUHUI_PYTHON || 'python' })

console.log('\n— 握手与路由 —')
const t0 = Date.now()
const first = await bridge.call('projects', { project_root: ROOT })
const cold = Date.now() - t0
ok('projects 返回 ok', first.ok === true)

/* 项目 id 不写死：测试要能在任意一台机器上跑，
   而别人的项目名不一定叫 proj-xxx。拿不到项目就跳过需要 pid 的断言。 */
if (!PID) {
  const list = (first && first.projects) || []
  PID = (list[0] && list[0].id) || ''
}
if (!PID) console.log('     （这个仓库还没有项目，跳过需要 pid 的断言）')
ok('自报 ops 含 projectOpen', bridge._state().ops.includes('projectOpen'),
  `共 ${bridge._state().ops.length} 个`)
console.log(`     冷启动 ${cold} ms`)

// 不存在的 op 要拒绝，且给出可用列表
const bad = await bridge.call('no_such_op', { project_root: ROOT })
ok('未知 op 被拒绝', bad.ok === false && Array.isArray(bad.available))

console.log('\n— 热调用延迟 —')
const times = []
for (let i = 0; i < 8 && PID; i++) {
  const t = Date.now()
  const r = await bridge.call('projectOpen', { project_root: ROOT, pid: PID })
  times.push(Date.now() - t)
  if (!r.ok) { console.error('    projectOpen 失败:', r.error); break }
}
times.sort((a, b) => a - b)
const med = times[Math.floor(times.length / 2)]
console.log('     ' + times.join(', ') + ' ms')
/* 阈值 80ms 而不是 60：这条断言真正要拦的是「热调用退回了每次起进程」
   （冷启动约 126ms），60ms 在本机偶尔会抖到 62ms —— 那是机器负载，
   不是性能退化。80ms 仍然离冷启动很远，拦得住真正的退化，
   但不再因为并行跑测试就红（2026-12-24 实测 5 次里抖 1 次）。 */
ok('中位延迟 < 80ms', med < 80, `中位 ${med}ms`)

console.log('\n— 大响应（imageBatch 约 800KB base64）—')
if (PID) {
  const t = Date.now()
  const r = await bridge.call('imageBatch', { project_root: ROOT, pid: PID },
    { timeoutMs: 120000 })
  const dt = Date.now() - t
  ok('imageBatch ok', r.ok === true)
  ok('拿到图片', (r.count || 0) > 0, `${r.count} 张 · ${Math.round((r.bytes || 0) / 1024)} KB · ${dt}ms`)
} else {
  console.log('     （无项目，跳过）')
}

console.log('\n— 大请求（400KB 无效 base64，验证运输通路且不落盘）—')
{
  // 故意用非法 base64：既压满管道，又在解码阶段失败 —— 不会写出垃圾素材文件
  const pad = '!'.repeat(400 * 1024)
  const t = Date.now()
  const r = await bridge.call('assetImport',
    { project_root: ROOT, name: 'bridge-test.png', data_base64: pad },
    { timeoutMs: 60000 })
  ok('大请求走通且如期失败（不卡死、不落盘）',
    r && r.ok === false && typeof r.error === 'string',
    `${Date.now() - t}ms · ${String(r && r.error).slice(0, 40)}`)
}

console.log('\n— 并发 —')
{
  const t = Date.now()
  const rs = await Promise.all([
    bridge.call('projects', { project_root: ROOT }),
    bridge.call('assets', { project_root: ROOT, limit: 5 }),
    bridge.call('assets', { project_root: ROOT, limit: 5 }),
    bridge.call('config', { project_root: ROOT }),
  ])
  const dt = Date.now() - t
  ok('4 个并发全部返回', rs.every((r) => r && typeof r.ok === 'boolean'),
    `${dt}ms`)
}

bridge.dispose()
console.log('\n' + (failed ? `✗ ${failed} 处失败` : '✓ 全部通过'))
process.exit(failed ? 1 : 0)
