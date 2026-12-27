"""
节点类型表 —— 画布上「能有几种东西」的唯一真相。

为什么要有这张表：
    在这之前节点是两种硬编码（图片 / 生图卡片），加第三种要同时改
    Python 字段、studio 的 op、client.js 的渲染分支，三处漏一处就静默坏。
    加成表之后，加一种节点 = 这里加一条 + 一个渲染器，别处不用动。

范围（刻意的）：
    只有**四种**类型。差异放在 params 的 schema 上，不放在代码里 ——
    DX OS 那种 18 个节点里有 7 个其实是同一套渲染，我们不做那种。

兼容（刻意的）：
    老项目 JSON 里没有 type 字段。infer() 按老字段推出来，**只在内存里补**，
    不做一次性批量改写 —— 少一次"迁移脚本跑一半"的风险。
    项目下次因为别的原因存盘时，type 自然就落下去了（幂等）。

词表：类型 = 节点的一类；params = 类型自己的参数；ports = 端口。
"""

from __future__ import annotations

# ----------------------------------------------------------------------
# 四种类型
#
# role 是语义角色（照 DX OS 的说法）：asset 来自素材，gen 产图，
# workbench 是"卡片只是把手、活儿在面板里干"，group 只装别人。
# ----------------------------------------------------------------------
TYPES: dict[str, dict] = {
    "asset": {
        "title": "图片",
        "role": "asset",
        "hint": "素材的引用。移除节点不会删素材。",
        "default_size": (220.0, 220.0),
        "ports": {"in": [], "out": ["image"]},
        "params_field": None,          # 图片没有自己的参数
    },
    "gen": {
        "title": "生图卡片",
        "role": "generator",
        "hint": "一次待执行的操作：提示词 + 参考图 → 结果。",
        "default_size": (360.0, 250.0),
        "ports": {"in": ["image"], "out": ["image"]},
        # 生图卡片的历史字段是 cfg（提示词/模型/尺寸/n）。
        # 不迁到 params：迁移=改所有旧文件，收益是"看起来整齐"，不值。
        "params_field": "cfg",
    },
    "workbench": {
        "title": "工作台",
        "role": "transform",
        "hint": "卡片是把手，具体操作在面板里做完写回结果。",
        "default_size": (300.0, 240.0),
        "ports": {"in": ["image"], "out": ["image"]},
        "params_field": "params",
    },
    "group": {
        "title": "分组",
        "role": "layout",
        "hint": "只装别人，不产东西。",
        "default_size": (420.0, 320.0),
        "ports": {"in": [], "out": []},
        "params_field": "params",
    },
    # ---- 下面是历史类型，不进"加节点"菜单 ----
    "recipe": {
        "title": "风格码卡片",
        "role": "generator",
        "hint": "指向 recipes/*.yaml 的老卡片。风格码入口已停用，仅保留读。",
        "default_size": (320.0, 0.0),
        "ports": {"in": ["image"], "out": ["image"]},
        "params_field": "cfg",
        "hidden": True,
    },
}

# 能出现在"加节点"菜单里的类型（顺序即菜单顺序）
ADDABLE = ["gen", "workbench", "group"]

# 老字段 kind → 类型
_KIND_TO_TYPE = {
    "image": "asset",
    "gen": "gen",
    "recipe": "recipe",
    "work": "workbench",
    "group": "group",
}


# ----------------------------------------------------------------------
# 工作台里现在有哪几种活
#
# 一次只上一种（拆图），后面的对比/拼接/修复色调都往这里加一条 + 一个
# 执行函数即可 —— 不用再碰节点类型表。
# ----------------------------------------------------------------------
# op 的字段（前端按这份声明画卡片，**不在 JS 里写死任何一句界面文案**）：
#   title    卡片标题
#   hint     一句话说明
#   needs    至少连入几张才能跑
#   run      按钮文字
#   run_hint 按钮的悬停提示
#   params   参数声明列表，见下面几种 type
#
# params 每一项：
#   {key, label, type, default, hint?, ...}
#   type = number  → min / max / step / suffix
#   type = text    → placeholder / maxLength
#   type = bool    → 开关
#   type = select  → options: [{value, label}]
WORKBENCH_OPS: dict[str, dict] = {
    "split": {
        "title": "拆图",
        "hint": "把设定稿按角色切成单张：统一尺寸、底部对齐。纯几何，不调模型。",
        "needs": 1,
        "run": "拆图",
        "run_hint": "按角色切开，结果出现在右边并连回这张卡片",
        "params": [
            {"key": "skip", "label": "跳过最左", "type": "number",
             "min": 0, "max": 20, "step": 1, "suffix": "个", "default": 0,
             "hint": "设定稿里第 0 个常是「参照角色」，不参与拆分"},
            {"key": "names", "label": "名字", "type": "text", "default": "",
             "placeholder": "角色1,角色2（可空）", "maxLength": 200,
             "hint": "按顺序给拆出来的图起名，英文逗号分隔；不填就自动编号"},
        ],
    },
    # 能力插件「角色待机」（2026-12-27）：原画 → 拆层 → 分层 PSD / Godot 骨骼呼吸待机。
    # 拆层方式：逐层抠补 —— 每层一次参考图编辑调用（一层一张透明 PNG）。
    # 这个 op 的跑法走独立的 idle_once.py（长任务），不走 workbenchRun 短操作。
    "idle": {
        "title": "角色待机",
        "hint": "连入一张角色立绘后点「开始制作」：把这张原画交给当前对话的 DSH Agent，由它按 gameart-spine-split "
                "规则拆成分层 PSD，再按 gameart-godot-idle 规则做成可编辑的 Godot 骨骼待机工程与实机预览 MP4。"
                "Agent 会先看图给出拆层计划（组数、遮挡补全、预计 Banana 3 调用次数），你确认后才调用、按张计费。",
        "needs": 1,
        "run": "开始制作",
        "default_size": [360.0, 280.0],
        "run_hint": "开始制作：把原画和所选流程发到当前对话（等于替你输入一遍 GameArt 制作提示词）；"
                    "Agent 会先给拆层计划等你确认，再调用 Banana 3 出图、验收、打包",
        "params": [
            {"key": "model", "label": "Banana 3 模型", "type": "select", "default": "",
             "options": [{"value": "", "label": "默认（nano-banana-3-ext）"}],
             "hint": "Agent 调 Banana 3 抠补时用哪个已配置的图像模型（设置里勾选的图像模型；"
                     "选项来自设置，需要支持「参考图编辑 + 透明 PNG」输出）"},
            {"key": "preset", "label": "制作流程", "type": "select", "default": "gameart-full",
             "options": [{"value": "gameart-full", "label": "GameArt 拆层 → 骨骼待机（PSD + Godot 待机）"},
                          {"value": "gameart-split", "label": "只拆层：GameArt 拆层（分层 PSD）"}],
             "hint": "Agent 按哪个 ye Skill 流程做。两个 Skill 分开保留（不内置重写）："
                     "gameart-spine-split 负责看原画规划、Banana 3 抠补与验收打 PSD；gameart-godot-idle 负责骨骼、呼吸待机与 Godot 验证。"},
        ],
    }
}


def op(op_id: str) -> dict | None:
    return WORKBENCH_OPS.get(str(op_id or ""))


def op_defaults(op_id: str) -> dict:
    """按声明算出这个 op 的参数默认值 —— 默认值只有一处定义。"""
    o = op(op_id) or {}
    out = {}
    for spec in o.get("params") or []:
        out[spec["key"]] = spec.get("default")
    return out


def get(type_id: str) -> dict | None:
    return TYPES.get(str(type_id or ""))


def title(type_id: str) -> str:
    t = get(type_id)
    return t["title"] if t else "节点"


def infer(node: dict) -> str:
    """老节点没有 type：按老字段推。推不出来的一律当图片。"""
    t = str((node or {}).get("type") or "")
    if t in TYPES:
        return t
    kind = str((node or {}).get("kind") or "").strip()
    return _KIND_TO_TYPE.get(kind, "asset")


def normalize(node: dict) -> dict:
    """就地补 type（幂等）。不写盘，由调用方的 save 决定什么时候落。"""
    node["type"] = infer(node)
    return node


def defaults(type_id: str) -> dict:
    t = get(type_id) or {}
    return {"w": (t.get("default_size") or (220.0, 220.0))[0],
            "h": (t.get("default_size") or (220.0, 220.0))[1]}


def can_connect(from_type: str, to_type: str) -> bool:
    """
    端口能不能连。

    现在只有一条规则：源类型有 out，目标类型有 in。
    刻意不按"图片只能进图"细分 —— 我们只有 image 一种数据，
    过早加类型会让连线变成拦住用户的墙。
    """
    a, b = get(from_type) or {}, get(to_type) or {}
    return bool((a.get("ports") or {}).get("out")) and bool((b.get("ports") or {}).get("in"))


def public_list() -> list[dict]:
    """
    给前端的菜单：只有能新增的类型，以及每种可以选哪些活。

    工作台的每个 op 连同**完整的参数声明**一起发下去 ——
    前端照着画卡片，加一种活不用改 JS。
    """
    out = []
    for tid in ADDABLE:
        t = get(tid)
        if not t:
            continue
        item = {"id": tid, "title": t["title"], "hint": t["hint"]}
        if tid == "workbench":
            item["ops"] = [
                {"id": k, "title": v["title"], "hint": v["hint"],
                 "needs": v.get("needs", 0),
                 "run": v.get("run") or v["title"],
                 "runHint": v.get("run_hint", ""),
                 "params": v.get("params") or [],
                 "defaults": op_defaults(k)}
                for k, v in WORKBENCH_OPS.items()
            ]
        out.append(item)
    return out
