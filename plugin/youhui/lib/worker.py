#!/usr/bin/env python3
"""
常驻 worker：一行一个请求，一行一个响应。

为什么要有它：
  以前每次操作都 spawn 一个 python（约 80ms 启动），真正干活 2–20ms。
  画布上拖一下、复制一张、切个分组，都要付这 80ms —— 手感就是这么丢的。
  这里把进程留着，之后每个请求只付运输成本。

协议（刻意保持最笨的一种）：
  stdin  每行一个 JSON：{"_id":"r1", "op":"projectOpen", "pid":"..."}
  stdout 每行一个 JSON：{"_id":"r1", "ok":true, ...}
  JSON.stringify 不会产生裸换行，base64 也没有，所以按行切是安全的。

启动时先打一行 {"ready":true, "ops":[...]}，让 Node 端知道它会哪些操作 ——
这样 index.js 不必再手抄一份操作清单（抄着抄着必然分叉）。

不在这里做的事：
  · 不处理长任务（生图要几十秒到几分钟）。它必须独立进程，
    否则一个生图会把画布的所有操作堵在后面。
"""
from __future__ import annotations

import json
import os
import sys
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stdin.reconfigure(encoding="utf-8")
    except Exception:
        pass

    try:
        import studio
    except Exception as e:
        print(json.dumps({"ok": False, "error": f"加载 studio 失败: {e}",
                          "traceback": traceback.format_exc()[-800:]},
                         ensure_ascii=False), flush=True)
        return 1

    out = sys.stdout
    # 握手：Node 端据此确认"活着 + 会哪些操作"
    out.write(json.dumps({"ready": True, "pid": os.getpid(),
                          "ops": sorted(studio.OPS)}, ensure_ascii=False) + "\n")
    out.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as e:
            out.write(json.dumps({"ok": False, "error": f"bad json: {e}"},
                                 ensure_ascii=False) + "\n")
            out.flush()
            continue

        rid = req.pop("_id", None)
        op = req.get("op") or ""

        if op == "__ping__":
            res = {"ok": True, "pid": os.getpid()}
        elif op == "__ops__":
            res = {"ok": True, "ops": sorted(studio.OPS)}
        else:
            try:
                res = studio.dispatch(req)
            except Exception as e:
                # dispatch 内部已经兜了大部分，这里是最后一道网：
                # worker 绝不能因为一个请求崩掉，否则画布整个失联。
                res = {"ok": False, "error": f"{type(e).__name__}: {e}",
                       "traceback": traceback.format_exc()[-900:]}

        if not isinstance(res, dict):
            res = {"ok": False, "error": "op 返回的不是字典"}
        res["_id"] = rid
        try:
            out.write(json.dumps(res, ensure_ascii=False) + "\n")
        except (TypeError, ValueError) as e:
            out.write(json.dumps({"ok": False, "_id": rid,
                                  "error": f"结果无法序列化: {e}"},
                                 ensure_ascii=False) + "\n")
        out.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
