#!/usr/bin/env python3
"""给 DSH Agent 用：把任意 Godot 4.5.1 工程（如 gameart-godot-idle 的 build_idle.py 产物）录成实机预览 MP4。

stdin JSON: {"project_root": "...", "project_dir": "D:\\...\\godot_out", "out": "D:\\...\\preview.mp4",
             "period": 可选, "fps": 可选}
stdout 一行 JSON: {"ok": true, "preview_mp4": "...", "frames": 86, "fps": 24, "seconds": 3.58, ...}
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


def _abs(root: str, p: str) -> str:
    s = str(p or "").strip()
    if not s:
        return ""
    return s if os.path.isabs(s) else os.path.join(root, *s.replace("\\", "/").split("/"))


def _act(root, **kw):
    try:
        import agent_activity
        return agent_activity.set_activity(root, **kw)
    except Exception:                                           # noqa: BLE001
        return {}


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
        proj = _abs(root, str(req.get("project_dir") or ""))
        out = _abs(root, str(req.get("out") or ""))
        if not proj or not os.path.isdir(proj):
            raise ValueError(f"找不到 Godot 工程目录：{proj}")
        if not out:
            raise ValueError("out 不能为空")
        _act(root, state="running", stage="正在录制实机预览 MP4…")
        import idle_video
        res = idle_video.render_project(
            proj, out, period=req.get("period"), fps=req.get("fps") or 24,
            timeout=float(req.get("timeout") or 240))
        if not res.get("ok"):
            _act(root, state="running", stage="预览录制失败 · " + str(res.get("warning") or "录制失败")[:80])
            print(json.dumps({"ok": False, "error": res.get("warning") or "录制失败",
                              "warning": res.get("warning") or ""}, ensure_ascii=False))
            return 0
        _act(root, state="running", stage="预览 MP4 已生成 · 等待挂回画布")
        print(json.dumps(res, ensure_ascii=False))
        return 0
    except Exception as e:                                      # noqa: BLE001
        print(json.dumps({"ok": False, "error": f"{type(e).__name__}: {e}",
                          "traceback": traceback.format_exc()[-800:]}, ensure_ascii=False))
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
