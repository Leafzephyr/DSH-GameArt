/* 99 · 模块导出（测试与宿主用）。 */
    const module = { exports: {} }
    // 测试钩子：让 test-render.mjs 能直接把 Canvas 跑起来。
    // 生产环境没人调它，无副作用。
    module.exports.__makeCanvas = makeCanvas
    module.exports.__computeFit = computeFit
    module.exports.__nodesInGroup = nodesInGroup
    module.exports.__boxHolds = boxHolds
    module.exports.__unionBox = unionBox
    module.exports.__ArchivePanel = ArchivePanel
    module.exports.__AssetLibrary = AssetLibrary
    module.exports.__SettingsView = SettingsView
    module.exports.__Studio = Studio
    module.exports.__React = React
    module.exports.apply = apply
    module.exports.inject = inject
    return module.exports
  },
})
