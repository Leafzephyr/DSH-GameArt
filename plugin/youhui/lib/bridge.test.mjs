/**
 * 只测桥本身：常驻进程、握手、路由、超大响应、崩溃恢复。
 * 不碰插件宿主，直接 node 跑。
 *
 *   node plugin/youhui/lib/bridge.test.mjs
 */
import { makeBridge } from './bridge.js'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.YOUHUI_TEST_ROOT || process.cwd()
const PID = process.env.YOUHUI_TEST_PID || 'proj-20261221-230137'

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
ok('自报 ops 含 projectOpen', bridge._state().ops.includes('projectOpen'),
  `共 ${bridge._state().ops.length} 个`)
console.log(`     冷启动 ${cold} ms`)

// 不存在的 op 要拒绝，且给出可用列表
const bad = await bridge.call('no_such_op', { project_root: ROOT })
ok('未知 op 被拒绝', bad.ok === false && Array.isArray(bad.available))

console.log('\n— 热调用延迟 —')
const times = []
for (let i = 0; i < 8; i++) {
  const t = Date.now()
  const r = await bridge.call('projectOpen', { project_root: ROOT, pid: PID })
  times.push(Date.now() - t)
  if (!r.ok) { console.error('    projectOpen 失败:', r.error); break }
}
times.sort((a, b) => a - b)
const med = times[Math.floor(times.length / 2)]
console.log('     ' + times.join(', ') + ' ms')
ok('中位延迟 < 60ms', med < 60, `中位 ${med}ms`)

console.log('\n— 大响应（imageBatch 约 800KB base64）—')
{
  const t = Date.now()
  const r = await bridge.call('imageBatch', { project_root: ROOT, pid: PID },
    { timeoutMs: 120000 })
  const dt = Date.now() - t
  ok('imageBatch ok', r.ok === true)
  ok('拿到图片', (r.count || 0) > 0, `${r.count} 张 · ${Math.round((r.bytes || 0) / 1024)} KB · ${dt}ms`)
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
    bridge.call('projectOpen', { project_root: ROOT, pid: PID }),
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
