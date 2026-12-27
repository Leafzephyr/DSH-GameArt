#!/usr/bin/env python3
"""Banana 3 单次参考图编辑（给 DSH Agent 用 —— 按 gameart-spine-split 规则逐层调用）。

stdin 一行 JSON：
  {"project_root": "...", "images": ["D:\\...\\orig.png", ...], "prompt": "...",
   "out": "D:\\...\\work\\nb3_raw\\hair.png", "model": "provider|model" 或 "",
   "resolution": "2K"|"1K", "work_dir": "可选：保存 submit/task 原始JSON", "mock": false,
   "deadline_sec": 900}
stdout 最后一行 JSON：
  {"ok": true, "image": "<out 绝对路径>", "task_id": "...", "provider": "...", "model": "...",
   "resolution": "...", "elapsed": 12.3, "mock": false}
或 {"ok": false, "error": "..."}

规则：**只提交一次**（握手阶段网络抖动可安全重试，但不会重复下单）；异步任务只轮询原有 task_id，
不自动重提、不自动换模型。原始回图字节原样写到 out（不裁剪/不改色/不降分辨率）。
"""
from __future__ import annotations

import json
import os
import sys
import time
import traceback
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)


def _abs(root: str, p: str) -> str:
    s = str(p or "").strip()
    if not s:
        return ""
    if os.path.isabs(s):
        return s
    return os.path.join(str(root), *s.replace("\\", "/").split("/"))


def _act(root, **kw):
    try:
        import agent_activity
        return agent_activity.set_activity(root, **kw)
    except Exception:                                           # noqa: BLE001
        return {}


def main() -> int:
    _calls = 0
    try:
        req = json.loads(sys.stdin.read() or "{}")
    except Exception as e:                                      # noqa: BLE001
        print(json.dumps({"ok": False, "error": f"请求不是合法 JSON: {e}"}, ensure_ascii=False))
        return 0
    try:
        root = str(req.get("project_root") or "").strip()
        if not root or not os.path.isdir(root):
            raise ValueError(f"数据根不存在：{root}")
        raw_images = req.get("images")
        if isinstance(raw_images, str):
            raw_images = [raw_images]
        images = [_abs(root, p) for p in (raw_images or []) if str(p).strip()]
        if not images:
            raise ValueError("没有参考图（images 为空）")
        for p in images:
            if not os.path.isfile(p):
                raise ValueError(f"找不到参考图：{p}")
        prompt = str(req.get("prompt") or "").strip()
        if not prompt:
            raise ValueError("prompt 不能为空")
        out = _abs(root, str(req.get("out") or ""))
        if not out:
            raise ValueError("out（回图保存路径）不能为空")
        resolution = str(req.get("resolution") or "2K").upper()
        if resolution not in ("1K", "2K"):
            resolution = "1K"
        ms = str(req.get("model") or "").strip()
        provider = str(req.get("provider") or "").strip()
        model = ms
        if "|" in ms:
            provider, model = ms.split("|", 1)
        provider = provider or "apimart"
        model = model or "nano-banana-3-ext"
        mock = bool(req.get("mock")) or os.environ.get("YOUHUI_MOCK", "").strip() in ("1", "true", "yes")
        work_dir = _abs(root, str(req.get("work_dir") or ""))
        if work_dir:
            os.makedirs(work_dir, exist_ok=True)
        os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
        t0 = time.time()
        try:
            import agent_activity
            _calls = int(agent_activity.get_activity(root).get("calls") or 0) + 1
        except Exception:                                       # noqa: BLE001
            _calls = 0
        _act(root, state="running", calls=_calls, model=model, resolution=resolution,
             stage="正在调用 Banana 3 · 第 %d 次（%s）" % (_calls, resolution) if _calls else "正在调用 Banana 3…")
        if mock:
            # MOCK：只把第一张参考图当“回图”存到 out（测试链路，不联网、不花钱）
            with open(images[0], "rb") as fh:
                raw = fh.read()
            Path(out).write_bytes(raw)
            _act(root, state="running", stage="第 %d 次回图完成 · 等待验收/修图" % _calls)
            print(json.dumps({"ok": True, "image": os.path.abspath(out), "task_id": "mock-task",
                              "provider": provider, "model": model, "resolution": resolution,
                              "elapsed": round(time.time() - t0, 2), "mock": True}, ensure_ascii=False))
            return 0
        import idle_kit
        tid, submitted = idle_kit.submit_edit_refs(
            root, images, prompt, resolution=resolution, model=model, provider=provider)
        if work_dir:
            try:
                (Path(work_dir) / "submit.json").write_text(
                    json.dumps(submitted, ensure_ascii=False, indent=2), encoding="utf-8")
            except Exception:                                   # noqa: BLE001
                pass
        urls, final = idle_kit.poll_task(
            root, tid, provider=provider,
            deadline_sec=float(req.get("deadline_sec") or 900))
        if work_dir:
            try:
                (Path(work_dir) / "task.json").write_text(
                    json.dumps(final, ensure_ascii=False, indent=2), encoding="utf-8")
            except Exception:                                   # noqa: BLE001
                pass
        raw = idle_kit.download(urls[:1])[0]
        Path(out).write_bytes(raw)
        _act(root, state="running", stage="第 %d 次回图完成 · 等待验收/修图" % _calls)
        print(json.dumps({"ok": True, "image": os.path.abspath(out), "task_id": tid,
                          "provider": provider, "model": model, "resolution": resolution,
                          "elapsed": round(time.time() - t0, 2), "mock": False}, ensure_ascii=False))
        return 0
    except Exception as e:                                      # noqa: BLE001
        msg = f"{type(e).__name__}: {e}"
        try:
            detail = getattr(e, "detail", "") or ""
            if detail:
                msg += " · " + " ".join(str(detail).split())[:300]
        except Exception:                                       # noqa: BLE001
            pass
        try:
            _act(root, state="running", stage="第 %d 次调用失败 · %s" % (_calls, msg[:80]) if _calls else "调用失败 · " + msg[:80])
        except Exception:                                       # noqa: BLE001
            pass
        print(json.dumps({"ok": False, "error": msg, "traceback": traceback.format_exc()[-800:]},
                         ensure_ascii=False))
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
