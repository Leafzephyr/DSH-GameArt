/**
 * 存储位置（数据根）解析与切换的测试。纯 Node，不联网、不碰真实 ~/.dsh。
 *
 * 跑法：node plugin/youhui/lib/storage.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  anchorOf, pointerPath, readPointer, writePointer, hasYouhuiData, pickRoot,
  changeStorage, expandHome, isInside, samePath,
} from './storage.js'

let failed = 0
function ok(cond, name) {
  if (cond) console.log('  ✓ ' + name)
  else { failed++; console.error('  ✗ ' + name) }
}

const tmp = mkdtempSync(join(tmpdir(), 'youhui-storage-'))
try {
  const home = join(tmp, 'home')
  const anchor = anchorOf(home)
  const legacy = join(tmp, 'repo')
  mkdirSync(join(legacy, 'data', 'projects'), { recursive: true })
  writeFileSync(join(legacy, 'data', 'projects', 'p1.json'), '{"nodes":[]}', 'utf-8')
  mkdirSync(join(legacy, 'assets', 'generated'), { recursive: true })
  writeFileSync(join(legacy, 'assets', 'generated', 'a.png'), 'PNGDATA', 'utf-8')
  mkdirSync(join(legacy, 'recipes'), { recursive: true })
  writeFileSync(join(legacy, 'recipes', 'r.yaml'), 'id: r\n', 'utf-8')
  mkdirSync(join(legacy, 'config'), { recursive: true })
  writeFileSync(join(legacy, 'config', 'settings.json'), '{"mock":false}', 'utf-8')

  // ---- 1. 选根：老位置有数据 → legacy；新默认空 → default ----
  ok(hasYouhuiData(legacy) === true, 'hasYouhuiData 认得出老位置的数据')
  ok(hasYouhuiData(anchor) === false, '默认位置还没数据')
  let picked = pickRoot({ configuredRoot: '', anchor, legacyRoot: legacy, pointer: '' })
  ok(picked.kind === 'legacy' && picked.root === legacy,
    `有老数据时沿用老位置（不把用户画布弄空）实际 ${picked.kind}`)
  // 默认位置也有数据了 → 用默认（而不是继续粘着老位置）
  mkdirSync(join(anchor, 'data', 'projects'), { recursive: true })
  writeFileSync(join(anchor, 'data', 'projects', 'p2.json'), '{}', 'utf-8')
  picked = pickRoot({ configuredRoot: '', anchor, legacyRoot: legacy, pointer: '' })
  ok(picked.kind === 'default' && picked.root === anchor, '默认位置有数据后用默认')
  rmSync(join(anchor, 'data'), { recursive: true, force: true })

  // ---- 2. 优先级：pointer > 老位置；configuredRoot > pointer ----
  const ptrTarget = join(tmp, 'chosen')
  picked = pickRoot({ configuredRoot: '', anchor, legacyRoot: legacy, pointer: ptrTarget })
  ok(picked.kind === 'pointer' && picked.root === ptrTarget, '指针优先于老位置')
  picked = pickRoot({ configuredRoot: join(tmp, 'fromcfg'), anchor, legacyRoot: legacy, pointer: ptrTarget })
  ok(picked.kind === 'config', '插件配置 projectRoot 优先级最高')

  // ---- 3. 指针读写 ----
  ok(readPointer(anchor) === '', '没有指针文件 → 空串')
  writePointer(anchor, ptrTarget)
  ok(readPointer(anchor) === ptrTarget, '写了指针能读回')
  ok(existsSync(pointerPath(anchor)), '指针文件在 anchor/storage.json')
  writeFileSync(pointerPath(anchor), '{坏 json', 'utf-8')
  ok(readPointer(anchor) === '', '坏指针当没设过（不崩）')
  writeFileSync(pointerPath(anchor), '{"root":"relative/path"}', 'utf-8')
  ok(readPointer(anchor) === '', '相对路径的指针不认')
  rmSync(pointerPath(anchor), { force: true })

  // ---- 4. 切换：copy=true 复制四个目录 + 写指针 ----
  const target1 = join(tmp, 'new-home')
  let r = await changeStorage({
    currentRoot: legacy, target: target1, copy: true,
    anchor, configuredRoot: '', home,
  })
  ok(r.ok === true, `复制并切换成功：${r.error || ''}`)
  ok(existsSync(join(target1, 'data', 'projects', 'p1.json')), '项目 JSON 复制过来了')
  ok(existsSync(join(target1, 'assets', 'generated', 'a.png')), '素材复制过来了')
  ok(existsSync(join(target1, 'config', 'settings.json')), 'config（key）也复制（原地迁移要保留）')
  ok(existsSync(join(target1, 'recipes', 'r.yaml')), 'recipes 复制过来了')
  ok(readPointer(anchor) === target1, '指针指向新位置')
  ok(existsSync(join(legacy, 'data', 'projects', 'p1.json')), '旧位置文件保留（没删）')

  // ---- 5. 错误路径：不动当前、不写指针 ----
  const ptrBefore = readPointer(anchor)
  r = await changeStorage({ currentRoot: target1, target: target1, copy: true, anchor, configuredRoot: '', home })
  ok(r.ok === false && /已经/.test(r.error), '切到原位被拒')
  r = await changeStorage({ currentRoot: target1, target: join(target1, 'sub'), copy: true, anchor, configuredRoot: '', home })
  ok(r.ok === false, '目标在当前目录里面被拒')
  r = await changeStorage({ currentRoot: target1, target: tmp, copy: true, anchor, configuredRoot: '', home })
  ok(r.ok === false, '目标是当前目录的上级被拒（复制会打架）')
  r = await changeStorage({ currentRoot: target1, target: legacy, copy: true, anchor, configuredRoot: '', home })
  ok(r.ok === false && /已经有/.test(r.error),
    `目标里已有同名目录时拒绝覆盖：${r.error}`)
  r = await changeStorage({ currentRoot: target1, target: 'relative/dir', copy: true, anchor, configuredRoot: '', home })
  ok(r.ok === false && /绝对路径/.test(r.error), '相对路径被拒')
  r = await changeStorage({ currentRoot: target1, target: join(tmp, 'x'), copy: true, anchor, configuredRoot: '/some/where', home })
  ok(r.ok === false && /projectRoot/.test(r.error), '配置了 projectRoot 时这里改不了')
  ok(readPointer(anchor) === ptrBefore, '失败的切换不写指针')
  ok(!existsSync(join(target1, 'sub')), '失败不建无用的目录')
  // 拒绝覆盖时：目标目录里原来的东西没被碰
  ok(existsSync(join(legacy, 'data', 'projects', 'p1.json')), '拒绝覆盖后旧数据完好')

  // ---- 6. copy=false：只切，不复制 ----
  const target2 = join(tmp, 'fresh-start')
  r = await changeStorage({ currentRoot: target1, target: target2, copy: false, anchor, configuredRoot: '', home })
  ok(r.ok === true && readPointer(anchor) === target2, 'copy=false 也能切（新位置空）')
  ok(existsSync(target2) && !existsSync(join(target2, 'data')), '不复制时新位置没有老数据')

  // ---- 7. 路径工具 ----
  ok(expandHome('~/x', home) === join(home, 'x'), 'expandHome 展开 ~')
  ok(expandHome('', home) === '', '空串还是空串')
  ok(isInside(join(tmp, 'a', 'b'), join(tmp, 'a')) === true, 'isInside 真')
  ok(isInside(join(tmp, 'ab'), join(tmp, 'a')) === false, 'isInside 不误判同前缀目录')
  ok(samePath(join(tmp, 'a'), join(tmp, 'a')) === true, 'samePath 真')
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

if (failed) {
  console.error(`✗ ${failed} 处失败`)
  process.exit(1)
}
console.log('\n✓ 全部通过')
