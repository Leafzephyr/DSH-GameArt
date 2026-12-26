"""
环境体检（envCheck）自测。

**只读、不联网、不花钱**：配置重定向到临时目录；不装任何东西。

跑法：
    python -X utf8 plugin/youhui/lib/test_env.py

断言：
  1. 六项都在：python / pillow / writable / ffmpeg / keys / models
  2. 状态只有 ok / warn / fail 三档；每项都有 label 与 detail
  3. 没配 key → keys = warn（MOCK 不需要 key），并且提醒去填
  4. 配了 key → keys = ok，detail 里**不能出现明文 key**
  5. 勾了图像模型 → models = ok；没勾 → warn 且告诉人去哪勾
  6. 项目目录不可写 → writable = fail 并给出改法（不是只报错）
  7. 体检结果带 root 与 mock；mock 开着时不影响体检
"""
from __future__ import annotations

import os
import shutil
import sys
import tempfile
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
sys.path.insert(0, os.path.join(ROOT, "src"))
sys.path.insert(0, os.path.join(ROOT, "plugin", "youhui", "lib"))

import config as cfg          # noqa: E402
import studio                 # noqa: E402

FAILS: list[str] = []


def check(cond, msg):
    if not cond:
        FAILS.append(msg)


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="youhui-env-"))
    old_settings = cfg.SETTINGS
    env_backup = {}
    for p in cfg.PROVIDERS.values():
        env_backup[p["key_env"]] = os.environ.pop(p["key_env"], None)

    try:
        cfg.SETTINGS = tmp / "config" / "settings.json"
        cfg.SETTINGS.parent.mkdir(parents=True, exist_ok=True)
        call = lambda **kw: studio.dispatch(dict(project_root=str(tmp), **kw))  # noqa: E731

        # ---- 1/2/3/5. 刚装好：没 key、没勾模型 ----
        r = call(op="envCheck")
        check(r.get("ok") is True, f"envCheck 没回 ok：{r}")
        by = {c["key"]: c for c in r["checks"]}
        check(list(by) == ["python", "pillow", "writable", "ffmpeg", "keys", "models"],
              f"体检项不齐：{list(by)}")
        check(all(c["state"] in ("ok", "warn", "fail") for c in r["checks"]),
              "出现了三档之外的状态")
        check(all(c.get("label") and c.get("detail") for c in r["checks"]),
              "有体检项缺 label / detail")
        check(by["python"]["state"] == "ok", f"当前 Python 应当通过：{by['python']}")
        check(by["pillow"]["state"] == "ok", f"Pillow 应当已装：{by['pillow']}")
        check(by["writable"]["state"] == "ok", f"临时目录应当可写：{by['writable']}")

        check(by["keys"]["state"] == "warn", f"没 key 时该 warn：{by['keys']}")
        check("MOCK 不需要 key" in by["keys"]["detail"], "没说明 MOCK 不需要 key")
        check("生图供应商" in by["keys"]["hint"], "没告诉人去哪填 key")

        # 刚装好时配置里自带的默认模型会被推成"已勾" —— 有得用就算过
        check(by["models"]["state"] == "ok", f"默认模型在时该 ok：{by['models']}")
        check(r.get("fail") == 0, f"没人该是 fail：{r.get('fail')}")

        # 把勾选全清空 → 该 warn，并告诉人去哪勾
        call(op="modelsSave", pid="volcengine", model="", items=[
            {"id": "doubao-seedream-3-0-t2i-250415", "kind": "image", "on": False},
        ])
        by_none = {c["key"]: c for c in call(op="envCheck")["checks"]}
        check(by_none["models"]["state"] == "warn", f"没勾模型时该 warn：{by_none['models']}")
        check("拉取模型" in by_none["models"]["hint"], "没告诉人去哪勾模型")

        # ffmpeg 是可选件：有就 ok，没有就 warn，绝不 fail
        check(by["ffmpeg"]["state"] in ("ok", "warn"),
              f"ffmpeg 不该判 fail：{by['ffmpeg']}")
        if by["ffmpeg"]["state"] == "warn":
            check("不影响" in by["ffmpeg"]["detail"], "没说明不影响什么")

        # ---- 4. 配了 key：ok，且 detail 里不能有明文 ----
        # 测试用的假 key，拼出来而不是写成一整串（免得被密钥扫描器当真 key）
        secret = "sk-" + "envchecktest" + "-0123456789abcdef"
        call(op="configSave", provider="apimart", key=secret, active="apimart")
        r2 = call(op="envCheck")
        by2 = {c["key"]: c for c in r2["checks"]}
        check(by2["keys"]["state"] == "ok", f"配了 key 该 ok：{by2['keys']}")
        blob = str(r2)
        check(secret not in blob, "体检结果把明文 key 带出去了")
        check("有 key" in by2["keys"]["detail"], "没写清当前启用那家有没有 key")

        # ---- 5. 勾了图像模型：ok ----
        call(op="modelsSave", pid="apimart", model="midjourney", items=[
            {"id": "midjourney", "kind": "image", "on": True},
            {"id": "seedance-2.5", "kind": "video", "on": False},
        ])
        by3 = {c["key"]: c for c in call(op="envCheck")["checks"]}
        check(by3["models"]["state"] == "ok", f"勾了图像模型该 ok：{by3['models']}")
        check("1 个" in by3["models"]["detail"], f"计数不对：{by3['models']}")

        # 只勾视频、没勾图像 → 仍然 warn（图像是默认那条路）
        call(op="modelsSave", pid="apimart", model="seedance-2.5", items=[
            {"id": "midjourney", "kind": "image", "on": False},
            {"id": "seedance-2.5", "kind": "video", "on": True},
        ])
        by4 = {c["key"]: c for c in call(op="envCheck")["checks"]}
        check(by4["models"]["state"] == "warn", "只勾视频时该提示没有图像模型")

        # ---- 6. 目录不可写：fail + 改法 ----
        # 拿一个"文件路径"当根：下面建 config/ 会失败
        not_dir = tmp / "iam-a-file"
        not_dir.write_text("x", encoding="utf-8")
        r5 = studio.op_envCheck(str(not_dir))
        by5 = {c["key"]: c for c in r5["checks"]}
        check(by5["writable"]["state"] == "fail", f"不可写时该 fail：{by5['writable']}")
        check("projectRoot" in by5["writable"]["hint"], "不可写时没给改法")

        # ---- 7. 带 root / mock；MOCK 开着也能体检 ----
        call(op="setMock", on=True)
        r6 = call(op="envCheck")
        check(r6.get("root") == str(tmp), f"root 不对：{r6.get('root')}")
        check(r6.get("mock") is True, "没带 mock 状态")

    finally:
        cfg.SETTINGS = old_settings
        for k, v in env_backup.items():
            if v is not None:
                os.environ[k] = v
        shutil.rmtree(tmp, ignore_errors=True)

    if FAILS:
        print(f"FAIL 环境体检 {len(FAILS)} 处：")
        for f in FAILS:
            print("  ✗ " + f)
        return 1
    print("PASS 环境体检：六项齐全 / 三档状态 / 没 key 不吓人 / 有 key 不漏明文 / "
          "勾了模型才 ok / 不可写给改法")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
