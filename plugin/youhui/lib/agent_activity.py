"""Agent 制作进度（给画布上的「角色待机」卡片实时显示「生成中…」用）。

写一个很小的 JSON 到 <数据根>/data/agent_activity.json（读-改-写，原子替换）：
  {"state":"running"|"done"|"error", "stage":"正在调用 Banana 3 · 第 2 次（1K）",
   "calls":2, "pid":"...", "node_id":"...", "updated":毫秒时间戳}
- 点「开始制作」发任务给 Agent 时，index.js 写初始 running；
- youhui_nb3_edit（nb3_once.py）每次调用前后更新 stage/calls；
- youhui_godot_movie（godot_movie_once.py）写「正在录制实机预览」；
- youhui_attach_results（studio.op_agentAttach）成功后写 done。
画布卡片轮询 agentActivity RPC 显示在卡片底部状态条上。纯本地文件，不联网。
"""
from __future__ import annotations

import json
import os
import time


def _path(root) -> str:
    return os.path.join(str(root), "data", "agent_activity.json")


def get_activity(root) -> dict:
    try:
        with open(_path(root), encoding="utf-8") as fh:
            d = json.load(fh)
        return d if isinstance(d, dict) else {}
    except Exception:                                           # noqa: BLE001
        return {}


def set_activity(root, **kw) -> dict:
    cur = get_activity(root)
    cur.update(kw)
    cur["updated"] = int(time.time() * 1000)
    try:
        p = _path(root)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        tmp = p + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(cur, fh, ensure_ascii=False)
        os.replace(tmp, p)
    except Exception:                                           # noqa: BLE001
        pass
    return cur
