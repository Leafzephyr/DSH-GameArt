/**
 * 存储位置（数据根）的解析与切换。
 *
 * 数据根 = 一个文件夹，里面是 data/（项目）、assets/（素材）、config/（设置与 key）、
 * recipes/（风格码）。**跟代码在哪无关**：开发时插件在仓库里，npm 装时在
 * node_modules 里 —— 数据都应该在用户自己的一个独立文件夹里。
 *
 * 位置从哪来（优先级从高到低）：
 *   1. DSH 插件配置里的 projectRoot（高级覆盖，改了立刻生效）
 *   2. 指针文件 ~/.dsh/youhui/storage.json（设置页「更改位置」写的）
 *   3. 老位置（仓库根）—— 只在它已经有游绘数据、而默认位置还没有时，
 *      为了不把老用户的数据"弄丢"而继续用
 *   4. 默认 ~/.dsh/youhui（独立目录，不跟别的东西混）
 *
 * 这里只做纯 Node 的事（读指针 / 判空 / 复制 / 写指针），不碰 Python。
 */
import {
  existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync,
} from 'node:fs'
import { join, resolve, sep, dirname, isAbsolute } from 'node:path'
import { cp, mkdir } from 'node:fs/promises'

export const DATA_ITEMS = ['data', 'assets', 'config', 'recipes']

export function anchorOf(home) {
  return join(home, '.dsh', 'youhui')
}

export function pointerPath(anchor) {
  return join(anchor, 'storage.json')
}

/** 读指针。没有 / 坏了 / 不是绝对路径 → 空串（当作没设过）。 */
export function readPointer(anchor) {
  try {
    const j = JSON.parse(readFileSync(pointerPath(anchor), 'utf-8'))
    const r = typeof j?.root === 'string' ? j.root.trim() : ''
    return r && isAbsolute(r) ? r : ''
  } catch {
    return ''
  }
}

/** 原子写指针：先写 .tmp 再 rename，写一半断电不会留下半个 JSON。 */
export function writePointer(anchor, root) {
  mkdirSync(anchor, { recursive: true })
  const file = pointerPath(anchor)
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify({
    root, updatedAt: new Date().toISOString(),
  }, null, 2), 'utf-8')
  renameSync(tmp, file)
}

/** 这个文件夹里有没有游绘的数据（用来判断"老位置"与"新位置是否为空"）。 */
export function hasYouhuiData(dir) {
  if (!dir) return false
  try {
    const pj = join(dir, 'data', 'projects')
    if (existsSync(pj)
      && readdirSync(pj).some((f) => f.endsWith('.json'))) return true
    for (const sub of ['generated', 'library']) {
      const d = join(dir, 'assets', sub)
      if (existsSync(d) && readdirSync(d).length > 0) return true
    }
    if (existsSync(join(dir, 'config', 'settings.json'))) return true
  } catch { /* 读不动就当没有 */ }
  return false
}

function norm(p) {
  const r = resolve(p)
  return process.platform === 'win32' ? r.toLowerCase() : r
}

export function samePath(a, b) {
  return norm(a) === norm(b)
}

/** child 是不是在 parent 里面（相等算"里面"）。 */
export function isInside(child, parent) {
  const c = norm(child)
  const p = norm(parent)
  if (c === p) return true
  return c.startsWith(p.endsWith(sep) ? p : p + sep)
}

/**
 * 选数据根（不建目录、不写盘）：{root, kind}
 * kind: 'config' | 'pointer' | 'legacy' | 'default'
 */
export function pickRoot({ configuredRoot, anchor, legacyRoot, pointer }) {
  const c = String(configuredRoot || '').trim()
  if (c) return { root: isAbsolute(c) ? c : resolve(c), kind: 'config' }
  if (pointer) return { root: pointer, kind: 'pointer' }
  if (legacyRoot && hasYouhuiData(legacyRoot) && !hasYouhuiData(anchor)) {
    return { root: legacyRoot, kind: 'legacy' }
  }
  return { root: anchor, kind: 'default' }
}

/** 用户可能输入 ~；展开成 home。 */
export function expandHome(p, home) {
  const s = String(p ?? '').trim()
  if (!s) return ''
  if (s === '~') return home
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(home, s.slice(2))
  return s
}

/**
 * 把存储位置切到 target。
 *
 *   copy=true  → 先把当前数据（data/assets/config/recipes）复制过去，再切
 *   copy=false → 只切（新位置空着就从头开始；已有游绘数据就用那里的）
 *
 * **旧位置的文件不删**：复制完切过去，旧位置原样留着（万一新位置有问题还能回去）。
 * 失败时不写指针 —— 当前还在用哪儿，一丁点都不动。
 */
export async function changeStorage({
  currentRoot, target, copy, anchor, configuredRoot, home,
}) {
  if (String(configuredRoot || '').trim()) {
    return {
      ok: false,
      error: '当前存储位置由插件配置 projectRoot 指定，这里改不了',
      hint: '到 DSH 的插件设置里把 projectRoot 清空（或改成别的位置），再回到这里改',
    }
  }
  const raw = expandHome(target, home)
  if (!raw) return { ok: false, error: '要填一个文件夹路径' }
  if (!isAbsolute(raw)) {
    return { ok: false, error: '请填绝对路径，例如 D:\\YouhuiData 或 ~/YouhuiData' }
  }
  const tgt = resolve(raw)
  const cur = resolve(currentRoot)
  if (samePath(tgt, cur)) return { ok: false, error: '已经是这个位置了' }
  if (isInside(tgt, cur)) {
    return { ok: false, error: '新位置不能放在当前存储目录里面' }
  }
  if (copy && isInside(cur, tgt)) {
    return { ok: false, error: '新位置不能是当前存储目录的上级文件夹（复制会打架）' }
  }

  if (copy) {
    // 先检查冲突，再动文件：目标里已有同名目录就拒绝，不覆盖任何东西
    for (const item of DATA_ITEMS) {
      const src = join(cur, item)
      const dst = join(tgt, item)
      if (!existsSync(src)) continue
      if (existsSync(dst)) {
        return {
          ok: false,
          error: `目标位置里已经有 ${item}/ —— 换一个空文件夹，或取消勾选「把当前数据复制过去」`,
        }
      }
    }
    try {
      await mkdir(tgt, { recursive: true })
      for (const item of DATA_ITEMS) {
        const src = join(cur, item)
        if (!existsSync(src)) continue
        await cp(src, join(tgt, item), {
          recursive: true, errorOnExist: true, force: false,
        })
      }
    } catch (e) {
      return {
        ok: false,
        error: `复制失败：${e?.message || e}。旧位置没动；新位置可能有半份文件，请删掉重来`,
      }
    }
  } else {
    await mkdir(tgt, { recursive: true })
  }

  writePointer(anchor, tgt)
  return { ok: true, root: tgt, kind: 'pointer' }
}
