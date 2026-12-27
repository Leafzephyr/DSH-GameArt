#!/usr/bin/env python3
"""角色待机 · 识图规划（长一点的短任务：调一次视觉模型，10–60 秒）

stdin JSON: {"project_root": "...", "input": "assets/...png" | "pid": "...", "node_id": "...",
             "style": "可选画风补充"}
stdout 一行 JSON: {"ok": true, "layers": ["后披风", ...], "character": "...", ...}
不写盘（除必要时不），不调用图像模型，不改卡片的 layers —— 写回由前端做。
"""
from __future__ import annotations

import json
import os
import sys
import traceback
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)


def main() -> int:
    try:
        req = json.loads(sys.stdin.read() or "{}")
    except Exception as e:                                      # noqa: BLE001
        print(json.dumps({"ok": False, "error": f"请求不是合法 JSON: {e}"}, ensure_ascii=False))
        return 0
    try:
        root = str(req.get("project_root") or "").strip()
        if not root or not os.path.isdir(root):
            raise ValueError(f"数据根不存在：{root}")
        rel = str(req.get("input") or "").strip()
        style = str(req.get("style") or "")
        skill_id = str(req.get("skill_id") or req.get("skill") or "").strip()
        if not rel:
            # 自己解析一遍（不依赖调用方一定传 idlePrep 的结果）
            import studio
            studio._bootstrap(root)
            prep = studio.op_idlePrep(root, str(req.get("pid") or ""), str(req.get("node_id") or ""))
            if not prep.get("ok"):
                print(json.dumps(prep, ensure_ascii=False))
                return 0
            rel = prep.get("input") or ""
            style = prep.get("style") or ""
            skill_id = str(prep.get("skill_id") or skill_id or "")
        # 绝对路径直接用；相对 → 数据根下
        image_path = rel if os.path.isabs(rel) else str(Path(root) / rel)
        import idle_vision
        res = idle_vision.plan(root, image_path, style=style, skill_id=skill_id)
        print(json.dumps(res, ensure_ascii=False))
        return 0
    except Exception as e:                                      # noqa: BLE001
        print(json.dumps({"ok": False, "error": f"{type(e).__name__}: {e}",
                          "traceback": traceback.format_exc()[-800:]}, ensure_ascii=False))
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
