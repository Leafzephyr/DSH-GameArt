/**
 * 登记租约：同一个插件被挂了两次时，只让一个入口注册工具 / RPC。
 *
 * 背景：bundle 自己插的行（id `dsh-youhui`）之外，有些机器上的 profile
 * `cordis.patch.yml` 还留着以前手工装法留下的旧行（id `dsh-youhui-plugin`，
 * name 也是本包）→ 同一个模块被 apply 两次。
 * 旧版 DSH 的 tools.register 重名只是覆盖，看不出来；新版会抛
 * 「tool "youhui_recipes" is already registered」→ 插件页显示「异常」。
 *
 * 规则：
 *   - 同一时刻只有一个「活着的入口」（mount）注册工具和路由；其它入口照样激活，不报错。
 *   - 持有者卸载时，如果还有别的活着的入口，就交给它接手（否则工具就没了）。
 *   - 登记表挂在 globalThis 的 Symbol 键上：万一两份不同路径的包各是一份模块实例，
 *     也能看到同一张表。
 *
 * 纯 JS，不依赖 cordis / DSH —— 可以直接 node 跑测试（mount-lease.test.mjs）。
 */

const KEY = Symbol.for('dsh-youhui.mount-registry')

/** 取（或建）全局登记表：{ mounts: Mount[], serving: Mount | null } */
export function mountRegistry() {
  let reg = globalThis[KEY]
  if (!reg || !Array.isArray(reg.mounts)) {
    reg = { mounts: [], serving: null }
    try { globalThis[KEY] = reg } catch { /* 冻住的全局对象：退化成不去重 */ }
  }
  return reg
}

/** 测试用：把全局登记表清掉 */
export function resetMountRegistry() {
  try { delete globalThis[KEY] } catch { /* 忽略 */ }
}

/**
 * 登记一个入口。
 * @param reg   mountRegistry() 的返回
 * @param ctx   入口的上下文（只用来认「谁还活着」）
 * @param bind  () => dispose：注册工具 + 路由，返回清理函数
 * @param log   可选 (msg: string) => void
 * @returns mount（交给 releaseMount）
 */
export function acquireMount(reg, ctx, bind, log) {
  const mount = { ctx, bind, dispose: null }
  reg.mounts.push(mount)
  if (!reg.serving) {
    try {
      mount.dispose = bind()
      reg.serving = mount
    } catch (e) {
      const i = reg.mounts.indexOf(mount)
      if (i >= 0) reg.mounts.splice(i, 1)
      throw e
    }
  } else {
    try {
      log?.('[游绘] 已经有入口在服务（同一个插件被挂了两次）—— 这个入口不重复注册工具 / 路由')
    } catch { /* 日志失败不影响 */ }
  }
  return mount
}

/** 卸载一个入口；如果它正持有注册，就交给下一个活着的入口。 */
export function releaseMount(reg, mount, log) {
  const i = reg.mounts.indexOf(mount)
  if (i >= 0) reg.mounts.splice(i, 1)
  if (reg.serving !== mount) return
  reg.serving = null
  try { mount.dispose?.() } catch { /* 已经卸载 */ }
  mount.dispose = null
  const next = reg.mounts.find((m) => m && m.ctx && typeof m.bind === 'function')
  if (next) {
    try {
      next.dispose = next.bind()
      reg.serving = next
    } catch (e) {
      try { log?.('[游绘] 接手注册失败: ' + ((e && e.message) || e)) } catch { /* 忽略 */ }
    }
  }
}
