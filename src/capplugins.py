"""
能力插件 —— 「可以装进画布、也可以关掉」的功能卡片（2026-12-27）

和 DSH 的插件（整包安装在 profile 里的那个）不是一回事：
能力插件是游绘画布上的一种功能卡片，对应一个工作台 op（拆图 / 角色待机 / 以后的更多）。
每个能力插件可以独立开、关 —— 开关存在数据根 `data/capabilities.json`：
    {"disabled": ["idle"]}

开关的语义（三处一致，避免"关了还能用"）：
  · 加节点菜单不列已关闭的插件（studio.op_nodeTypes 给每个 op 带 enabled）
  · 已经画在画布上的卡片显示「已关闭」、不能运行（前端按 caps 判）
  · 后端 nodeAdd / workbenchRun 也拒绝（不只靠前端）
第三方插件（商店）以后往 CAPS 里加：id + 模块路径 + 元数据，先只支持内置两条。
"""
from __future__ import annotations

import json
import os

STATE_FILE = os.path.join("data", "capabilities.json")

# 内置能力插件（id 就是对应的工作台 op id —— 现在一一对应，别处不用再抄一份）
CAPS: dict[str, dict] = {
    "split": {
        "id": "split", "op": "split", "icon": "✂", "builtin": True,
        "title": "拆图",
        "hint": "把一张设定稿按角色切开：统一尺寸、底部对齐。纯几何，不调模型、不花钱。",
    },
    "psd_edit": {
        "id": "psd_edit", "op": "", "icon": "🎨", "builtin": True,
        "title": "PSD 编辑",
        "hint": "用开源 PSD 编辑器 PhotoCraft 打开画布上的 PSD（用的时候才启动，不常驻，不花钱）；"
                "改好的 PSD 点「↻ 重做待机」就能直接重生成骨骼和预览，不再调模型。",
    },
    "idle": {
        "id": "idle", "op": "idle", "icon": "🦴", "builtin": True,
        "title": "角色待机",
        "hint": "角色立绘 → 交给当前对话的 DSH Agent：按 gameart-spine-split 规则规划分层、逐层调用 Banana 3 "
                "抠补并验收 → 分层 PSD / 透明 PNG / 层序清单；再按 gameart-godot-idle 规则做可编辑 Godot "
                "骨骼呼吸待机工程与实机预览 MP4。卡片只是替你输入 GameArt 的制作提示词；Agent 会先给计划，"
                "你确认后才花费。图像模型在卡片上选（选项来自设置），不再用单独的识图 API。",
    },
}
ORDER = ["idle", "psd_edit", "split"]


def _path(root: str) -> str:
    return os.path.join(str(root), *STATE_FILE.split("/"))


def _read(root: str) -> dict:
    try:
        with open(_path(root), encoding="utf-8") as fh:
            d = json.load(fh)
        return d if isinstance(d, dict) else {}
    except Exception:                                           # noqa: BLE001
        return {}


def disabled_ids(root: str) -> set[str]:
    d = _read(root)
    out = d.get("disabled")
    return {str(x) for x in out} if isinstance(out, list) else set()


def is_enabled(root: str, cap_id: str) -> bool:
    cid = str(cap_id or "").strip()
    if cid not in CAPS:
        return False
    return cid not in disabled_ids(root)


def list_caps(root: str) -> dict:
    dis = disabled_ids(root)
    out = []
    for cid in ORDER:
        c = CAPS[cid]
        out.append({"id": cid, "op": c["op"], "title": c["title"], "hint": c["hint"],
                    "icon": c["icon"], "builtin": bool(c.get("builtin")),
                    "enabled": cid not in dis})
    return {"ok": True, "caps": out}


def set_enabled(root: str, cap_id: str, enabled: bool) -> dict:
    cid = str(cap_id or "").strip()
    if cid not in CAPS:
        return {"ok": False, "error": f"没有这个功能插件：{cid}", "available": ORDER}
    dis = disabled_ids(root)
    if enabled:
        dis.discard(cid)
    else:
        dis.add(cid)
    p = _path(root)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    data = _read(root)
    data["disabled"] = sorted(dis)
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, p)
    r = list_caps(root)
    r["id"] = cid
    r["enabled"] = bool(enabled)
    return r
