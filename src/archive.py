"""
档案（Archive）—— 每个节点的身份证

来源：docs/产品设计-从案例反推.md 第 1 个名词。

一张图不只是一张图，它带着出生证明：
    出生 从哪来：配方 / 预设 / 槽位值 / 参考图 / 模型 / 参数 / 时间
    判定 谁判的：候选 / 试稿 / 采用 / 弃，谁判的，为什么
    关系 谁生的：父（从谁派生）/ 子（派生了谁）
    去处 去哪了：交付路径 / 引擎目标

为什么字段一次定全：
    "字段留着不用，成本是零。要加字段，成本是迁移所有旧文件。"

为什么不塞进 node 顶层：
    顶层已经有 8 个字段（id/assetId/kind/stage/x/y/w/h）。
    档案是另一个维度，单独一层，以后加什么都不会污染布局字段。
"""

from __future__ import annotations

import time

# 判定状态 —— 顺序就是流程图上的顺序，不是字母序
JUDGE_STATES = ["候选", "试稿", "采用", "弃"]
DEFAULT_JUDGE = "候选"

# 交付目标（先留空，用户填）
DEST_TARGETS = ["", "Unity", "PSD", "图集", "其他"]


def _now() -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S")


def blank() -> dict:
    """空档案 —— 所有字段都在，值留空。"""
    return {
        "birth": {
            "recipe": "",       # 配方 id（风格码）
            "preset": "",       # 预设名（画谁）
            "slots": {},        # 覆盖了哪些槽位，例如 {"face": "frost-covered skin"}
            "refs": [],         # 参考图 assetId 列表
            "model": "",        # 模型名
            "params": {},       # 生成参数，例如 {"ar": "1:1", "version": "niji 7"}
            "prompt": "",       # 提示词全文
            "size": "",         # 例如 1024x1024
            "at": "",           # 生成时间
            "batch": "",        # 同一次生成的几张共享一个 batch id
        },
        "judge": {
            "state": DEFAULT_JUDGE,
            "by": "",           # 谁判的：user / agent / ""
            "why": "",          # 理由（采用/弃时填）
            "at": "",
        },
        "rel": {
            "parent": "",       # 从谁派生（assetId 或 nodeId）
            "children": [],     # 派生了谁
        },
        "dest": {
            "path": "",         # 交付路径
            "target": "",       # Unity / PSD / 图集 / 其他
            "note": "",
        },
    }


def normalize(a: dict | None) -> dict:
    """
    补齐缺失字段。幂等 —— 可以反复调。
    用于：老数据迁移、外部传入的残缺档案。
    """
    out = blank()
    if not isinstance(a, dict):
        return out

    for sec in ("birth", "judge", "rel", "dest"):
        got = a.get(sec)
        if isinstance(got, dict):
            out[sec].update({k: v for k, v in got.items() if v is not None})

    # 判定状态非法就退回默认
    if out["judge"]["state"] not in JUDGE_STATES:
        out["judge"]["state"] = DEFAULT_JUDGE

    # 类型保护
    for k in ("slots", "params"):
        if not isinstance(out["birth"][k], dict):
            out["birth"][k] = {}
    for k in ("refs",):
        if not isinstance(out["birth"][k], list):
            out["birth"][k] = []
    if not isinstance(out["rel"]["children"], list):
        out["rel"]["children"] = []

    return out


def with_birth(recipe: str = "", preset: str = "", slots: dict | None = None,
               refs: list | None = None, model: str = "", params: dict | None = None,
               prompt: str = "", size: str = "", batch: str = "") -> dict:
    """生成时用：造一份带出生信息的档案。"""
    a = blank()
    b = a["birth"]
    b["recipe"] = str(recipe or "")
    b["preset"] = str(preset or "")
    b["slots"] = dict(slots or {})
    b["refs"] = list(refs or [])
    b["model"] = str(model or "")
    b["params"] = dict(params or {})
    b["prompt"] = str(prompt or "")
    b["size"] = str(size or "")
    b["at"] = _now()
    b["batch"] = str(batch or "")
    return a


def set_judge(a: dict, state: str, by: str = "user", why: str = "") -> dict:
    """改判定状态。state 非法就抛错，不静默吞掉。"""
    if state not in JUDGE_STATES:
        raise ValueError(f"判定状态必须是 {JUDGE_STATES} 之一，收到 {state!r}")
    out = normalize(a)
    out["judge"].update({"state": state, "by": by, "why": why, "at": _now()})
    return out


def migrate_legacy(node: dict) -> dict:
    """
    老节点没有 archive 字段 —— 从现有信息推一份。
    能推出来的：判定状态（stage 映射不了，用默认）、出生（如果 sidecar 有）。
    推不出来的留空，不编。
    """
    if isinstance(node.get("archive"), dict):
        return node

    a = blank()
    # 已经有 sidecar 的老图：assetId 里通常带配方/预设，但不该猜。
    # 这里只做「结构补齐」，内容等下次重新生成或用户手填。
    node["archive"] = a
    return node
