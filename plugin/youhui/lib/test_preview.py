"""
发请求前的预览（genPrep → preview）自测。

**不联网、不花钱**：全部在临时目录里跑，配置也重定向到临时文件。

跑法：
    python -X utf8 plugin/youhui/lib/test_preview.py

断言：
  1. 没连参考图也能预览（noRefs 不是错误），并且说清"这是纯文生图"
  2. 参考图带**位次**（图片1/图片2 = 连线顺序），顺序就是提示词里的编号
  3. 花费 = 单价 × 张数；变体价标「起」；没价的模型 estimate 为空（不编 0）
  4. 视频/音频通道明明不发参考图 → 预览里如实说，不假装发了
  5. 模型为空时按「跟随设置」取同类第一个勾选的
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
import projects as projlib    # noqa: E402
import store                  # noqa: E402
import studio                 # noqa: E402

FAILS: list[str] = []


def check(cond, msg):
    if not cond:
        FAILS.append(msg)


def png(p: Path, w=64, h=64):
    from PIL import Image
    p.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (w, h), (60, 90, 140)).save(p, "PNG")


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="youhui-prev-"))
    old = (cfg.SETTINGS, store.ROOT, store.LIB_DIR, store.GEN_DIR,
           store.THUMB_DIR, projlib.DATA)
    env_backup = {}
    for p in cfg.PROVIDERS.values():
        env_backup[p["key_env"]] = os.environ.pop(p["key_env"], None)
    try:
        cfg.SETTINGS = tmp / "config" / "settings.json"
        cfg.SETTINGS.parent.mkdir(parents=True, exist_ok=True)
        store.ROOT = tmp
        store.LIB_DIR = tmp / "assets" / "library"
        store.GEN_DIR = tmp / "assets" / "generated"
        store.THUMB_DIR = tmp / "assets" / "thumbs"
        projlib.DATA = tmp / "data" / "projects"
        for d in (store.LIB_DIR, store.GEN_DIR, store.THUMB_DIR, projlib.DATA):
            d.mkdir(parents=True, exist_ok=True)

        call = lambda **kw: studio.dispatch(dict(project_root=str(tmp), **kw))  # noqa: E731

        # 目录：一只图像模型（有价，按次 0.0563）、一只视频模型、一只没价
        call(op="modelsSave", pid="apimart", model="midjourney", price_meta={
            "unit": "次", "currency": "USD", "rate": 7.3,
        }, items=[
            {"id": "midjourney", "kind": "image", "on": True,
             "price": 0.0563, "priceFrom": False},
            {"id": "flux-2-flex", "kind": "image", "on": True,
             "price": 0.0625, "priceFrom": True},
            {"id": "seedance-2.5", "kind": "video", "on": True, "price": 1.089},
            {"id": "no-price-model", "kind": "image", "on": True},
        ])
        # 「跟随设置」跟的是**当前启用**的那家，所以要把 apimart 设成 active
        call(op="configSave", provider="apimart", base="https://api.apib.ai/v1",
             active="apimart")

        proj = projlib.create("预览测试")
        pid = proj["id"]

        # 一张图当参考图（只为了有位次可看）
        png(store.GEN_DIR / "ref_a.png")
        png(store.GEN_DIR / "ref_b.png")
        aid_a = "generated/ref_a"
        aid_b = "generated/ref_b"

        r = call(op="genAdd", pid=pid, prompt="一只穿运动服的猫", x=0, y=0)
        card = r["node"]["id"]

        # ---- 1. 没连参考图也能预览 ----
        pr = call(op="genPrep", pid=pid, node_id=card)
        check(pr.get("noRefs") is True, "没连参考图时 genPrep 该回 noRefs")
        pv = pr.get("preview") or {}
        check(bool(pv), "没连参考图时没给 preview")
        check(pv.get("refs") == [], "没连参考图却列出了参考图")
        check("纯文生图" in str(pv.get("note", "")), f"没说清这是纯文生图：{pv.get('note')}")

        # ---- 2/3/5. 连两张图：位次 + 价格 + 跟随设置 ----
        n1 = call(op="projectAddNode", pid=pid, asset_id=aid_a, x=200, y=0)["node"]["id"]
        n2 = call(op="projectAddNode", pid=pid, asset_id=aid_b, x=200, y=200)["node"]["id"]
        call(op="edgeAdd", pid=pid, frm=n1, to=card)
        call(op="edgeAdd", pid=pid, frm=n2, to=card)
        call(op="genUpdate", pid=pid, node_id=card, cfg={"n": 2})

        pr = call(op="genPrep", pid=pid, node_id=card)
        pv = pr.get("preview") or {}
        refs = pv.get("refs") or []
        check([x["order"] for x in refs] == [1, 2], f"参考图位次不对：{refs}")
        check(refs[0]["name"] == "ref_a" and refs[1]["name"] == "ref_b",
              f"参考图顺序不对（应当等于连线顺序）：{refs}")
        check(pv.get("refsUsed") is True, "图片通道的参考图应当是「会发出去」")
        # 卡片没指定模型 → 跟随设置：同类第一个勾选的（midjourney）
        check(pv.get("model") == "midjourney", f"跟随设置取错了模型：{pv.get('model')}")
        est = pv.get("estimate") or {}
        check(est.get("perCall") == 0.0563, f"单价不对：{est}")
        check(abs(est.get("total", 0) - 0.1126) < 1e-9, f"总价没乘张数：{est}")
        check(est.get("n") == 2 and est.get("currency") == "USD", f"估算字段不对：{est}")

        # 指定一只"变体最低价"的模型 → 标「起」
        call(op="genUpdate", pid=pid, node_id=card,
             cfg={"provider": "apimart", "model": "flux-2-flex"})
        est = (call(op="genPrep", pid=pid, node_id=card).get("preview") or {}).get("estimate") or {}
        check(est.get("from") is True, "变体最低价没标「起」")

        # 没价的模型 → estimate 为空，不编 0
        call(op="genUpdate", pid=pid, node_id=card,
             cfg={"provider": "apimart", "model": "no-price-model"})
        pv = call(op="genPrep", pid=pid, node_id=card).get("preview") or {}
        check(pv.get("estimate") is None, f"没价的模型却给了估算：{pv.get('estimate')}")

        # ---- 4. 视频卡：参考图不参与请求，要如实说 ----
        call(op="genUpdate", pid=pid, node_id=card,
             cfg={"kind": "video", "model": "seedance-2.5"})
        pv = call(op="genPrep", pid=pid, node_id=card).get("preview") or {}
        check(pv.get("kind") == "video", f"kind 没传过去：{pv.get('kind')}")
        check(pv.get("refsUsed") is False, "视频通道现在还发不了参考图，不该标成已发")
        check("不发参考图" in str(pv.get("note", "")),
              f"视频卡带着参考图却没说明：{pv.get('note')}")
        check((pv.get("estimate") or {}).get("perCall") == 1.089, "视频单价没取到")

    finally:
        cfg.SETTINGS, store.ROOT, store.LIB_DIR, store.GEN_DIR, store.THUMB_DIR, projlib.DATA = old
        for k, v in env_backup.items():
            if v is not None:
                os.environ[k] = v
        shutil.rmtree(tmp, ignore_errors=True)

    if FAILS:
        print(f"FAIL 发请求前预览 {len(FAILS)} 处：")
        for f in FAILS:
            print("  ✗ " + f)
        return 1
    print("PASS 发请求前预览：无参考图也能看 / 参考图位次 / 花费=单价×张数 / "
          "变体价标起 / 没价不编 / 视频不发图要说 / 跟随设置按类型")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
