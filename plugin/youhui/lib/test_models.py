"""
模型目录（分类 / 勾选 / 默认）自测。

**不联网、不花钱、不碰真实配置**：settings.json 指向临时目录，
跑完删掉。生图守卫那段是直接调 generate_once.main()，
在被守卫挡住的地方就返回了，一个请求都发不出去。

跑法：
    python -X utf8 plugin/youhui/lib/test_models.py

断言：
  1. 老配置（只有 model 字段）能推出一份目录，只把默认模型标成已勾，且**不写盘**
  2. 拉取并进目录时：老项的勾选与分类一个字不动，新项默认不勾
  3. 保存勾选：默认模型不在勾选里时，归一到「勾选的第一个图像模型」
  4. 手填默认模型 → 自动进目录并标成已用（否则「只用勾选的」会把它挡在外面）
  5. 分类可人工改，改了之后 model_kind 认它
  6. 视频模型拿来生图 → 被守卫拦住，说明原因（不是接口回 400）
  7. 公开视图只给掩码/key 状态，不给明文 key
"""
from __future__ import annotations

import io
import json
import os
import sys
import tempfile
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
sys.path.insert(0, os.path.join(ROOT, "src"))
sys.path.insert(0, os.path.join(ROOT, "plugin", "youhui", "lib"))

import config as cfg             # noqa: E402
import studio                    # noqa: E402

FAILS: list[str] = []


def check(cond, msg):
    if not cond:
        FAILS.append(msg)


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="youhui-models-"))
    old_settings = cfg.SETTINGS
    # 供应商的 key 会从环境变量兜底 —— 测试里先摘掉，不然行为跟着本机环境漂
    env_backup = {}
    for p in cfg.PROVIDERS.values():
        k = p["key_env"]
        env_backup[k] = os.environ.pop(k, None)

    try:
        cfg.SETTINGS = tmp / "config" / "settings.json"
        cfg.SETTINGS.parent.mkdir(parents=True, exist_ok=True)
        call = lambda **kw: studio.dispatch(dict(project_root=str(tmp), **kw))  # noqa: E731

        # ---- 1. 老配置：没有 catalog，只有 model ----
        cfg.SETTINGS.write_text(json.dumps({
            "active": "apimart",
            "providers": {"apimart": {"model": "midjourney", "key": "", "base": ""}},
        }, ensure_ascii=False), encoding="utf-8")
        before = cfg.SETTINGS.read_text(encoding="utf-8")

        r = call(op="config")
        pv = r["config"]["providers"]["apimart"]
        cat = pv["catalog"]
        on = [it["id"] for it in cat["items"] if it["on"]]
        check(on == ["midjourney"], f"老配置的目录只该勾默认模型，实际 {on}")
        check(all(it["kind"] in cfg.MODEL_KINDS for it in cat["items"]),
              "目录里有项的 kind 不在五种之内")
        check(cfg.SETTINGS.read_text(encoding="utf-8") == before,
              "读一遍配置就把盘改了 —— 老配置应该只在内存里推目录")

        # ---- 2. 拉取并进目录：老项保住，新项默认不勾 ----
        prev = cat["items"]
        merged = cfg.merge_catalog(
            [{"id": "midjourney", "kind": "image", "on": True},
             {"id": "seedance-2.5", "kind": "video", "on": True}],
            ["midjourney", "seedance-2.5", "seedream-5-5"],
            "live")
        by = {it["id"]: it for it in merged["items"]}
        check(by["midjourney"]["on"] is True, "并目录时把老项的勾选弄丢了")
        check(by["seedance-2.5"]["kind"] == "video", "并目录时把老项的分类弄丢了")
        check(by["seedream-5-5"]["on"] is False, "新拉到的模型不该默认勾上")
        check(len(merged["items"]) == 3, f"并目录后条数不对：{len(merged['items'])}")
        check(prev and merged["source"] == "live", "目录来源没标成 live")

        # 拉取没覆盖到的老项不能删 —— 网络只回一半时删了等于弄丢用户的勾选
        kept = cfg.merge_catalog([{"id": "only-old", "kind": "image", "on": True}],
                                 ["new-one"], "live")
        check([it["id"] for it in kept["items"]] == ["new-one", "only-old"],
              f"拉取覆盖不到的老项被删了：{[it['id'] for it in kept['items']]}")

        # ---- 3. 保存勾选：默认模型归一 ----
        r = call(op="modelsSave", pid="apimart", model="seedance-2.5", items=[
            {"id": "midjourney", "kind": "image", "on": True},
            {"id": "seedream-5-5", "kind": "image", "on": True},
            {"id": "seedance-2.5", "kind": "video", "on": False},
        ])
        check(r.get("ok"), f"modelsSave 失败：{r}")
        pv = r["config"]["providers"]["apimart"]
        check(pv["picked"] == ["midjourney", "seedream-5-5"],
              f"勾选没存对：{pv['picked']}")
        check(pv["model"] == "midjourney",
              f"默认模型该归一到第一个勾选的图像模型，实际 {pv['model']}")
        check(pv["kinds"]["image"] == 2, f"分类计数不对：{pv['kinds']}")

        # ---- 4. 手填默认模型 → 自动进目录并标成已用 ----
        r = call(op="configSave", body={"provider": "apimart",
                                        "model": "flux-3-image"})
        pv = r["config"]["providers"]["apimart"]
        hit = next((it for it in pv["catalog"]["items"] if it["id"] == "flux-3-image"), None)
        check(hit is not None, "手填的模型没进目录")
        check(hit and hit["on"], "手填的模型没标成已用 —— 会被「只用勾选的」挡住")
        check(hit and hit["kind"] == "image", f"手填模型的分类猜错了：{hit}")
        check("flux-3-image" in pv["picked"], f"手填的模型不在勾选里：{pv['picked']}")

        # ---- 5. 分类可人工改，改了就认 ----
        r = call(op="modelsSave", pid="apimart", model="midjourney", items=[
            {"id": "midjourney", "kind": "image", "on": True},
            {"id": "seedance-2.5", "kind": "video", "on": True},
            {"id": "claude-opus-4-8", "kind": "llm", "on": True},
        ])
        check(r.get("ok"), "第二次 modelsSave 失败")
        check(cfg.model_kind("apimart", "seedance-2.5") == "video",
              "人工把模型改成视频后，model_kind 没认")
        check(cfg.model_kind("apimart", "claude-opus-4-8") == "llm",
              "人工把模型改成文本后，model_kind 没认")
        # 目录里没有的，现猜一次（名字里带 midjourney → 图像）
        check(cfg.model_kind("apimart", "midjourney-v7") == "image",
              "目录外的模型没按名字猜")
        check(cfg.model_kind("apimart", "") == "unknown", "空模型名该判 unknown")

        # ---- 5.5 「跟随设置」跟到哪：按类型取第一个勾选的 ----
        check(cfg.default_of_kind("apimart", "video") == "seedance-2.5",
              "视频卡的「跟随设置」没跟到勾选的视频模型")
        check(cfg.default_of_kind("apimart", "image") == "midjourney",
              "图片卡的「跟随设置」没跟到勾选的图像模型")
        check(cfg.default_of_kind("apimart", "audio") == "",
              "没勾音频模型时不该编一个出来")

        # 未知分类放行：宁可让它去试，也不拿猜测把人拦死
        call(op="modelsSave", pid="apimart", model="mystery-model", items=[
            {"id": "mystery-model", "kind": "unknown", "on": True},
        ])
        check(cfg.model_kind("apimart", "mystery-model") == "unknown",
              "未分类的模型被改写了")

        # ---- 6. 拿视频模型生图：必须被守卫拦住 ----
        call(op="modelsSave", pid="apimart", model="midjourney", items=[
            {"id": "midjourney", "kind": "image", "on": True},
            {"id": "seedance-2.5", "kind": "video", "on": True},
        ])
        import generate_once as g1

        def run_once(req: dict) -> dict:
            old_in, old_out = sys.stdin, sys.stdout
            buf = io.StringIO()
            sys.stdin = io.StringIO(json.dumps(req, ensure_ascii=False))
            sys.stdout = buf
            try:
                g1.main()
            finally:
                sys.stdin, sys.stdout = old_in, old_out
            line = (buf.getvalue() or "").strip().splitlines()
            return json.loads(line[-1]) if line else {}

        out = run_once({"prompt": "a cat", "model": "seedance-2.5",
                        "provider": "apimart", "mock": True,
                        "project_root": str(tmp)})
        check(out.get("ok") is False, f"视频模型居然被放去生图了：{out}")
        check("视频" in str(out.get("error", "")), f"拦下来的理由不对：{out.get('error')}")
        check("拉取模型" in str(out.get("hint", "")), "拦下来时没告诉人怎么改")

        # ---- 6.5 价格：按次价 / 变体最低价 / 没价不编 ----
        mp = {"midjourney": 0.0563, "flux-2-flex@1MP": 0.0625, "flux-2-flex@2MP": 0.125,
              "free-one": 0}
        check(cfg._price_of("midjourney", mp) == {"price": 0.0563, "from": False},
              "精确价没取对")
        check(cfg._price_of("flux-2-flex", mp) == {"price": 0.0625, "from": True},
              "变体价没取到最低那个")
        check(cfg._price_of("seedance-2.5", mp) is None, "没价的模型不该编一个价出来")
        check(cfg._price_of("free-one", mp) is None, "0 价应当当成没价")
        check(cfg._price_of("", mp) is None, "空模型名不该有价")

        # annotate_prices：拿到价目就补上，拿不到就不动（也不清掉旧价）
        real_fetch_prices = cfg.fetch_prices
        try:
            cfg.fetch_prices = lambda pid, force=False: {
                "ok": True, "prices": mp, "error": "", "cached": False,
                "meta": {"unit": "次", "currency": "USD", "rate": 7.3, "at": "t"},
            }
            items = [{"id": "midjourney", "kind": "image", "on": True},
                     {"id": "flux-2-flex", "kind": "image", "on": False},
                     {"id": "seedance-2.5", "kind": "video", "on": False}]
            got, meta = cfg.annotate_prices("apimart", items)
            by = {it["id"]: it for it in got}
            check(by["midjourney"].get("price") == 0.0563, "有价的模型没补上价")
            check(by["flux-2-flex"].get("priceFrom") is True, "变体价没标成「起」")
            check("price" not in by["seedance-2.5"], "没价的模型被硬塞了价")
            check(meta.get("currency") == "USD" and meta.get("rate") == 7.3,
                  f"价目元信息不对：{meta}")

            cfg.fetch_prices = lambda pid, force=False: {
                "ok": False, "prices": {}, "error": "这家没有公开价目",
                "cached": False, "meta": {},
            }
            # 拉不到价目时：已有的价不清掉，没价的不乱塞
            kept, meta2 = cfg.annotate_prices("apimart", [
                {"id": "midjourney", "kind": "image", "on": True, "price": 0.0563},
                {"id": "seedance-2.5", "kind": "video", "on": False},
            ])
            check(meta2 == {}, "拉不到价目却给了元信息")
            check(kept[0].get("price") == 0.0563, "拉不到价目时把已有的价清掉了")
            check("price" not in kept[1], "拉不到价目时给没价的塞了价")
        finally:
            cfg.fetch_prices = real_fetch_prices

        # 价格要能跟着「完成」存下来（回设置页才看得见），且不被当成勾选态
        r = call(op="modelsSave", pid="apimart", model="midjourney", price_meta={
            "unit": "次", "currency": "USD", "rate": 7.3, "at": "2026-12-24T00:00:00",
        }, items=[
            {"id": "midjourney", "kind": "image", "on": True,
             "price": 0.0563, "priceFrom": False},
            {"id": "seedance-2.5", "kind": "video", "on": False},
        ])
        cat = r["config"]["providers"]["apimart"]["catalog"]
        it = next(x for x in cat["items"] if x["id"] == "midjourney")
        check(it.get("price") == 0.0563, "存下来的条目把价格丢了")
        check(cat.get("priceMeta", {}).get("currency") == "USD", "价目元信息没存下来")
        check(r["config"]["providers"]["apimart"]["picked"] == ["midjourney"],
              "价格字段被当成了勾选态")

        # 没填 key 时拉价目要老实说拿不到，而不是瞎返回
        pr = cfg.fetch_prices("apimart", force=True)
        check(pr["ok"] is False and "key" in str(pr.get("error", "")),
              f"没 key 时的价目结果不对：{pr}")

        # ---- 7. 公开视图不泄露明文 key ----
        data = cfg.load()
        # 测试用的假 key 拼出来，别在源码里写成一整串 —— 发布安全检查会把
        # 「sk- 加一长串字母数字」当成真 key 形状拦下来（踩过一次）。
        fake_key = "sk-" + "test" * 5
        data["providers"]["apimart"]["key"] = fake_key
        cfg.save(data)
        pv = cfg.public_view()["providers"]["apimart"]
        blob = json.dumps(pv, ensure_ascii=False)
        check(fake_key not in blob, "公开视图把明文 key 发出去了")
        check(pv["key_set"] is True and "…" in pv["key_hint"], "key 掩码不对")

    finally:
        cfg.SETTINGS = old_settings
        for k, v in env_backup.items():
            if v is not None:
                os.environ[k] = v
        import shutil
        shutil.rmtree(tmp, ignore_errors=True)

    if FAILS:
        print(f"FAIL 模型目录 {len(FAILS)} 处：")
        for f in FAILS:
            print("  ✗ " + f)
        return 1
    print("PASS 模型目录：老配置推断 / 合并保勾选 / 默认归一 / 手填入库 / "
          "人工分类 / 视频守卫 / 按次价格（变体最低价·没价不编·跟着保存走）/ key 掩码")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
