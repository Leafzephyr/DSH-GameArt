/**
 * 登记租约测试：同一个插件被挂了两次（bundle 的行 + 遗留的手工行）时，
 * 只让一个入口注册工具 / 路由，且持有者卸载后能交给下一个活着的入口。
 *
 *   node plugin/youhui/lib/mount-lease.test.mjs
 */
import {
  mountRegistry, resetMountRegistry, acquireMount, releaseMount,
} from './mount-lease.js'

let failed = 0
function check(cond, msg) {
  if (!cond) { failed++; console.error('  ✗ ' + msg) }
}

resetMountRegistry()
const reg = mountRegistry()

// 1. 第一个入口：注册（bind 被调用一次），成为 serving
let aBinds = 0, aDisposes = 0, bBinds = 0, bDisposes = 0, cBinds = 0
const ctxA = { name: 'A' }, ctxB = { name: 'B' }, ctxC = { name: 'C' }
const logA = []
const mountA = acquireMount(reg, ctxA, () => {
  aBinds++
  return () => { aDisposes++ }
}, (m) => logA.push(m))
check(aBinds === 1, '第一个入口应该注册（bind 调 1 次）')
check(reg.serving === mountA, '第一个入口应是 serving')
check(reg.mounts.length === 1, '登记表里有 1 个入口')

// 2. 第二个入口（重复挂载）：不重复注册、不报错
const mountB = acquireMount(reg, ctxB, () => {
  bBinds++
  return () => { bDisposes++ }
}, (m) => logA.push(m))
check(bBinds === 0, '第二个入口不该再注册（会被 already registered 拦住）')
check(reg.serving === mountA, 'serving 仍是第一个入口')
check(reg.mounts.length === 2, '登记表里有 2 个入口')
check(logA.some((m) => m.includes('已经有入口在服务')), '应该记一条「已有入口在服务」的日志')

// 3. 第一个卸载 → 第二个接手（工具不会没）
releaseMount(reg, mountA, (m) => logA.push(m))
check(aDisposes === 1, '第一个入口卸载时调了自己的 dispose')
check(bBinds === 1, '第一个卸载后第二个应接手（bind 调 1 次）')
check(reg.serving === mountB, 'serving 变成第二个入口')
check(reg.mounts.length === 1, '登记表只剩第二个入口')

// 4. 第三个入口在 B 持有期间挂上 → 不注册
const mountC = acquireMount(reg, ctxC, () => {
  cBinds++
  return () => {}
}, () => {})
check(cBinds === 0, 'B 持有期间第三个入口不注册')

// 5. 卸载不持有注册的入口（C）→ 什么都不变
releaseMount(reg, mountC, () => {})
check(reg.serving === mountB && reg.mounts.length === 1, '卸载不持有的入口不影响 B')

// 6. 卸载 B → 没入口了
releaseMount(reg, mountB, () => {})
check(bDisposes === 1, 'B 卸载时调了 dispose')
check(reg.serving === null, '没人持有注册了')
check(reg.mounts.length === 0, '登记表空了')

// 7. 全都卸载后再挂一个 → 正常注册
let dBinds = 0
const mountD = acquireMount(reg, { name: 'D' }, () => { dBinds++; return () => {} }, () => {})
check(dBinds === 1 && reg.serving === mountD, '全卸载后再挂应正常注册')
releaseMount(reg, mountD, () => {})

// 8. bind 抛错（真错误）→ 原样抛出，登记表清干净
let threw = false
try {
  acquireMount(reg, { name: 'E' }, () => { throw new Error('boom') }, () => {})
} catch (e) { threw = String(e.message) === 'boom' }
check(threw, 'bind 抛错应该原样抛出去（不能吞）')
check(reg.mounts.length === 0 && reg.serving === null, 'bind 抛错后登记表要清干净')

// 9. 接手时 bind 抛错 → 不让 release 崩，serving 空着
const m1 = acquireMount(reg, { name: 'F' }, () => () => {}, () => {})
const m2 = acquireMount(reg, { name: 'G' }, () => { throw new Error('second fails') }, () => {})
let releaseThrew = false
try { releaseMount(reg, m1, () => {}) } catch { releaseThrew = true }
check(!releaseThrew, '接手失败时 releaseMount 不该抛')
check(reg.serving === null, '接手失败后 serving 应为空')
check(reg.mounts.length === 1 && reg.mounts[0] === m2, '接手失败的入口还留在登记表里')
resetMountRegistry()

if (failed) {
  console.error(`✗ mount-lease 测试 ${failed} 处失败`)
  process.exit(1)
}
console.log('PASS 登记租约：重复挂载不重复注册 / 持有者卸载后接手 / 卸载不持有的不影响 / bind 抛错原样抛 / 接手失败不崩')
