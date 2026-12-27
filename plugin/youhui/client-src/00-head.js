/* 00 · 加载器外壳与全局常量。
      ⚠ 所有分片共享 factory 的作用域 —— 它们不是独立模块，拼在一起才成立。 */
/**
 * 游绘 · 游戏美术工作台 · 客户端半边
 *
 * 挂两个座位：
 *   1. 右侧栏面板（sidebar.right.pane.tab）—— 主入口：随时打开看风格码和已生成的图
 *   2. 工具结果视图（tool.call.toolview）—— 生成完直接内联在对话里
 *
 * 只依赖宿主的 react 和主题变量，不引入 CDN。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-youhui',
  factory: (require) => {
    const React = require('react')
    // 用 portal 把全屏画布挂到 document.body —— 不依赖 shell.overlay 的容器样式。
    // 实测：overlay 容器在 AppFrame 的 grid 里，position:fixed 会被那个上下文限制，
    // 结果画布只占右侧一栏，不像"全屏"。
    let createPortal = null
    try {
      const ReactDOM = require('react-dom')
      createPortal = ReactDOM.createPortal || (ReactDOM.default && ReactDOM.default.createPortal)
    } catch { /* 没有就算了，退回普通渲染 */ }
    const h = React.createElement
    const { useState, useEffect, useCallback, useMemo, useRef } = React

    const TAB_ID = '@local/dsh-youhui'
    const TAB_KIND = 'youhui-canvas'
    const RPC = '/youhui'

    /* 当前打开的游绘项目 id。
       右键菜单在 apply 层注册，拿不到 Studio 内部 state，用这个做桥。
       Studio 每次切项目时同步一次。 */
    let CURRENT_PID = ''
    /* 当前右侧栏「游绘」所在的对话会话 id（Studio 从 slot props.sessionId 同步）。
       「角色待机」卡片点开始制作时用它，把任务发回当前会话的 DSH Agent。 */
    let CURRENT_SESSION_ID = ''
