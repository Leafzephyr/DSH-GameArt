# 拆层 Skill（PSD 前期）

「角色待机」分成两段：

- **PSD 前期（可换 Skill）**：看原画规划分层、辨别遮挡关系、逐层抠出透明层并（可选）补全被挡住的部分。
- **动画后期（内置，不可换）**：把透明层对齐回原画布 → 分层 PSD → Godot 骨骼呼吸待机工程 → 实机预览 MP4。

卡片上「拆层方案」下拉里选 PSD 前期用哪个 Skill；换 Skill **不影响**后面的动画打包。

## 内置 Skill

| id | 名字 | 做法 |
|---|---|---|
| `builtin-per-layer` | 内置 · 逐层抠补（含遮挡补全） | 默认。识图规划 4–10 层 → 每层一次参考图编辑（被挡处让模型补全） |
| `builtin-conservative` | 内置 · 保守拆层（只抠可见，不补画） | 同样的流程，但每层只抠原图里看得见的像素，被挡住的地方留透明；不补画、不新增衣物/装饰 |

## 自定义 Skill 放哪

放到 `<数据根>/skills/psd/<id>/`（Windows 默认 `D:\GameArt\skills\psd\<id>\`）。
插件设置面板（底栏「🧩 插件」→ 角色待机 →「设置 ›」）里有「打开 Skill 文件夹」按钮。
放好后刷新页面即可在卡片「拆层方案」下拉里看到。自定义 Skill 与内置同 id 时覆盖内置。

## 一个 Skill 文件夹里有什么

`skill.json`（必需，至少有一个提示词文件）：

```json
{
  "id": "my-skill",
  "name": "显示名字",
  "description": "一句话说明这个 Skill 怎么拆、和默认的区别",
  "version": "1",
  "method": "extract"
}
```

- `id`：只用字母/数字/`_`/`-`/`.`，和文件夹名一致最好
- `method`：`extract`（逐层参考图编辑，默认）或 `decompose`（一次调用整图拆层）
- 文件名可以自定义（如 `"plan_prompt": "my-plan.md"`），但只能是本文件夹里的 `.md` / `.txt`

可选提示词文件：

- `plan.md` — 给**识图模型**的分层规划提示词。要求它输出 JSON：
  `{"character": "...", "layers": [{"name": "...", "note": "..."}], "order_note": "..."}`，
  `layers` 从底到顶。可用 `{style}` 和 `{{#if style}}…{{/if}}`。不提供则用内置 PLAN_PROMPT。
- `layer.md` — `extract` 模式下**每一层**的抠图提示词模板。占位符：
  `{desc}`（内置的通用部位说法）、`{label}`（卡片上的中文层名）、`{canon}`（英文类目名）、
  `{note}`（识图规划给这一层的描述，可能为空）、`{style}`（画风补充，卡片上已无此项）、
  `{index}`、`{total}`。条件块：`{{#if note}}…{{/if}}`、`{{#if style}}…{{/if}}`。不提供则用内置逐层模板。
- `decompose.md` — `decompose` 模式下的一次性整图拆层提示词模板。占位符 `{layers}`（编号列表）、
  `{count}`、`{style}`。不提供则用内置整图提示词。

参考现成写法：`builtin-per-layer/plan.md`、`builtin-per-layer/layer.md`；
`plugin/youhui/skills/examples/my-skill-example/` 是可直接复制改的最小模板。

## 说明与边界

- **不直接解析** Codex / Claude 的 `SKILL.md`（那是给有工具的 agent 读的长篇说明）。
  想把外部 Skill 接进来：把它的拆层/遮挡规则改写成上面的 `plan.md` + `layer.md`（可以让对话里的 AI 帮你改）；
  或者让外部 agent 按那个 Skill 先产出 PSD，再在画布上对 PSD 卡片点「↻ 重做待机」，走内置动画后期。
- 换 Skill 或换原画后，**不用先手动点「AI 识图规划」**：直接点「开始制作」，如果这张卡片还没有针对「当前原画 + 当前 Skill」做过识图规划，会先自动调一次识图模型（用新 Skill 的 `plan.md`），把分层和每层描述填好并**停下来让你核对**；再点一次「开始制作」才真正开始逐层抠图（扣图像模型费用）。
- 「✨ AI 识图规划」按钮仍保留：想只重新规划、不开始制作时点它即可。
- 拆层结果仍由图像模型生成；自动对齐只负责把整层缩放/旋转/平移到原画布位置，不保证画得对。
  不对就改提示词 / 换 Skill，或在 PhotoCraft 里手动修 PSD。
