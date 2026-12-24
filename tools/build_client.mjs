#!/usr/bin/env node
/**
 * 把 client-src/ 的分片拼成 client.js
 *
 * 为什么要这一步（而不是直接 import 几个文件）：
 *   DSH 的客户端插件要求 `exports["./client"]` 指向**一个构建好的 bundle**
 *   （见 DSH 文档 docs/subsystems/client-modules：在 package.json 里声明
 *   `dsh.client`，并导出构建好的 bundle）。插件里的 `require` 只能解析宿主
 *   模块（react / react-dom 之类），**不解析相对路径**。
 *   所以多文件只能靠我们自己拼回来 —— 这里用纯 Node 做，不引 esbuild，
 *   免得为了拆文件再添一个工具链依赖。
 *
 * 分片是**同一个闭包里的片段**（不是独立模块）：按文件名排序拼接，
 * 共享 factory 作用域。想调整顺序就改文件名前缀。
 *
 * 用：
 *   node tools/build_client.mjs          写回 plugin/youhui/client.js
 *   node tools/build_client.mjs --check  只检查有没有漂移（CI/测试用）
 */
import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = join(HERE, '..', 'plugin', 'youhui')
const SRC = join(PLUGIN, 'client-src')
const OUT = join(PLUGIN, 'client.js')

const BANNER = `/* ⚠ 这个文件是**生成**的，别直接改。
   源码在 plugin/youhui/client-src/（按文件名顺序拼），改完跑：
       node tools/build_client.mjs
   test-render.mjs 会先检查有没有漂移，忘了构建会直接红。
*/
`

function build() {
  const files = readdirSync(SRC)
    .filter((f) => f.endsWith('.js'))
    .sort()
  if (!files.length) throw new Error(`分片目录是空的：${SRC}`)
  const parts = files.map((f) => readFileSync(join(SRC, f), 'utf-8'))
  return BANNER + parts.join('')
}

const want = build()
const check = process.argv.includes('--check')

if (check) {
  let have = ''
  try { have = readFileSync(OUT, 'utf-8') } catch { have = '' }
  if (have === want) {
    console.log('✓ client.js 与 client-src/ 一致')
  } else {
    const a = have.split('\n'); const b = want.split('\n')
    let i = 0
    while (i < a.length && i < b.length && a[i] === b[i]) i++
    console.error(`✗ client.js 与 client-src/ 不一致（第 ${i + 1} 行开始）`)
    console.error(`   client.js : ${JSON.stringify((a[i] || '').slice(0, 90))}`)
    console.error(`   重新构建后: ${JSON.stringify((b[i] || '').slice(0, 90))}`)
    console.error('   跑 node tools/build_client.mjs 重新生成。')
    process.exit(1)
  }
} else {
  writeFileSync(OUT, want, 'utf-8')
  const n = readdirSync(SRC).filter((f) => f.endsWith('.js')).length
  console.log(`✓ 已生成 client.js（${n} 个分片，${want.split('\n').length} 行）`)
}
