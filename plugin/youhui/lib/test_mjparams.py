"""
MJ 生图卡片参数（src/mjparams.py + studio 接线）自测。

**不联网、不花钱**：全部在临时目录里跑，配置重定向到临时文件，跑完删掉。

跑法：
    python -X utf8 plugin/youhui/lib/test_mjparams.py

断言：
  1. 参数表：版本清单里「不指定」排第一、没有把某个版本写死成默认；范围/分组齐全
  2. 版本归一：8.2 / niji 8 / v8.2 / Niji8 → 正确的 version + niji
  3. raw：v8.2 走 raw:true；旧的 style:"raw" 也认；不会同时发 style:"raw"
  4. 范围收紧：stylize/chaos/iw/repeat 超界被收进范围；Niji 的 iw 上限是 2
  5. 版本不支持：Niji 8 的 quality/cref/cw/dref/dw/stop 被丢掉并写明原因；
     V7/V8 的 cref 被丢掉（被 Omni Reference / Edit Model 取代）；V6.1 的 cref 保留
  6. 互斥：draft 与 hd 同时开 → 丢掉 hd 并说明
  7. 比例：卡片上的 "16:9" 直接进 body；"1024x512" 折成 2:1；"auto"/空 → 1:1
  8. no → negative_prompt；extra 原样追加到 prompt 末尾；prompt 里残留的 --ar 被剥掉
  9. flags() 是给人看的原生写法；默认参数不列
 10. clean()：丢弃不支持项、保留 version 空串（= 不指定）
 11. studio 接线：最后一次选择存进 settings.defaults.mj；新卡片从它开始；
     换到 MJ 模型时也带上；非 MJ 卡片不写默认
 12. genPrep：带出 params / mj；预览里有 flags；repeat 让花费 ×N；
     被丢掉的参数在预览里列出来
"""
from __future__ import annotations

import json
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
import genlib                 # noqa: E402
import mjparams               # noqa: E402
import projects as projlib    # noqa: E402
import store                  # noqa: E402
import studio                 # noqa: E402

FAILS: list[str] = []


def check(cond, msg):
    if not cond:
        FAILS.append(msg)


def test_schema():
    sp = mjparams.spec()
    vs = [v["value"] for v in sp["versions"]]
    check(vs[0] == "", f"「不指定」应当排第一（不写死默认版本）：{vs[:3]}")
    check("" not in vs[1:] and "8.2" in vs and "niji 8" in vs, f"版本清单不对：{vs}")
    by = {p["key"]: p for p in sp["params"]}
    for k in ("version", "quality", "speed", "raw", "hd", "draft", "tile", "stylize",
              "chaos", "weird", "stop", "iw", "sref", "sw", "cref", "cw", "dref", "dw",
              "personalize", "seed", "no", "repeat", "extra"):
        check(k in by, f"参数表缺 {k}")
    check(by["version"]["default"] == "", "version 默认应当是「不指定」")
    check(by["stylize"]["max"] == 1000 and by["chaos"]["max"] == 100
          and by["weird"]["max"] == 3000, "stylize/chaos/weird 范围不对")
    check(sp["support"]["niji 8"]["quality"] is False, "Niji 8 不支持 quality")
    check(sp["support"]["7"]["cref"] is False, "V7 不该再支持 cref")
    check(sp["support"]["6.1"]["cref"] is True, "V6.1 应当还支持 cref")
    check(bool(sp["whyNot"]["niji 8"].get("quality")), "不支持时没给原因")
    # 不泄露任何 key 字段
    check("key" not in json.dumps(sp.get("defaults") or {}), "spec 里不该有 key")


def test_version_and_raw():
    b, _, r = mjparams.to_body({"version": "8.2"}, "a cat", size="16:9")
    check(b.get("version") == "8.2" and "niji" not in b, f"8.2 版本不对：{b}")
    b, _, _ = mjparams.to_body({"version": "Niji 8"}, "anime", size="9:16")
    check(b.get("niji") is True and b.get("version") == "8", f"Niji 8 版本不对：{b}")
    b, _, _ = mjparams.to_body({"version": "v7"}, "x")
    check(b.get("version") == "7", f"v7 没归一：{b}")
    b, _, _ = mjparams.to_body({"version": "8.2", "raw": "1"}, "x")
    check(b.get("raw") is True and "style" not in b, f"v8.2 的 raw 必须是 raw:true：{b}")
    # 旧写法 style: raw 也认（配方里可能这么写）
    b, _, _ = mjparams.to_body({"version": "6.1", "style": "raw"}, "x")
    check(b.get("raw") is True and "style" not in b, f"style:raw 旧写法没认：{b}")
    # 不指定版本 → 不传 version（交给接口）
    b, _, _ = mjparams.to_body({}, "x")
    check("version" not in b and "niji" not in b, f"不指定版本却传了 version：{b}")


def test_ranges_and_drops():
    b, _, r = mjparams.to_body({"stylize": "9999", "chaos": "200", "iw": "5"}, "x")
    check(b.get("stylize") == 1000, f"stylize 没收到 1000：{b.get('stylize')}")
    check(b.get("chaos") == 100, f"chaos 没收到 100：{b.get('chaos')}")
    check(b.get("iw") == 3, f"iw 没收到 3：{b.get('iw')}")
    b, _, _ = mjparams.to_body({"version": "niji 8", "iw": "5"}, "x")
    check(b.get("iw") == 2, f"Niji 的 iw 上限应为 2：{b.get('iw')}")
    b, _, _ = mjparams.to_body({"repeat": "1"}, "x")
    check(b.get("repeat") == 2, f"repeat 下限应为 2：{b.get('repeat')}")
    b, _, _ = mjparams.to_body({"repeat": "99"}, "x")
    check(b.get("repeat") == 40, f"repeat 上限应为 40：{b.get('repeat')}")

    b, _, r = mjparams.to_body(
        {"version": "niji 8", "quality": "2", "cref": "u", "cw": "50",
         "dref": "d", "dw": "10", "stop": "50"}, "x")
    keys = {d["key"] for d in r["dropped"]}
    check(keys == {"quality", "cref", "cw", "dref", "dw", "stop"},
          f"Niji 8 该丢的参数没丢全：{keys}")
    for k in keys:
        check("niji" in b.get(k, "") or k not in b, f"{k} 被丢了却还在 body 里")
    check(all(d.get("why") for d in r["dropped"]), "被丢的参数没写原因")

    b, _, r = mjparams.to_body({"version": "7", "cref": "u"}, "x")
    check("cref" not in b and any(d["key"] == "cref" for d in r["dropped"]),
          f"V7 的 cref 该丢：{b}")
    b, _, r = mjparams.to_body({"version": "6.1", "cref": "u", "cw": "80"}, "x")
    check(b.get("cref") == "u" and b.get("cw") == 80, f"V6.1 的 cref 该保留：{b}")
    check(r["dropped"] == [], f"V6.1 不该丢东西：{r['dropped']}")


def test_conflict_and_ratio():
    b, _, r = mjparams.to_body({"version": "8.1", "draft": "1", "hd": "1"}, "x")
    check(b.get("draft") is True and "hd" not in b, f"draft×hd 应当按草图：{b}")
    check(any(d["key"] == "hd" for d in r["dropped"]), "丢了 hd 却没说")
    # draft 在 v6.1 不支持
    b, _, r = mjparams.to_body({"version": "6.1", "draft": "1"}, "x")
    check("draft" not in b and any(d["key"] == "draft" for d in r["dropped"]),
          f"v6.1 的 draft 该丢：{b}")

    for size, want in (("16:9", "16:9"), ("1024x512", "2:1"), ("auto", "1:1"),
                       ("", "1:1"), ("1024x1024", "1:1")):
        b, _, _ = mjparams.to_body({}, "x", size=size)
        check(b.get("size") == want, f"size={size!r} 应得 {want}，实际 {b.get('size')}")
    b, _, _ = mjparams.to_body({"ar": "3:4"}, "x", size="16:9")
    check(b.get("size") == "3:4", f"显式 ar 应优先：{b.get('size')}")


def test_prompt_fields():
    b, p, _ = mjparams.to_body(
        {"no": "ugly, blurry", "extra": "--oref https://example.com/a.png --ow 400",
         "seed": "42", "sref": "123456"}, "a cat --ar 1:1")
    check(b.get("negative_prompt") == "ugly, blurry", f"no 没进 negative_prompt：{b}")
    check(b.get("seed") == 42 and b.get("sref") == "123456", f"seed/sref 不对：{b}")
    check(p.startswith("a cat") and p.endswith("--oref https://example.com/a.png --ow 400"),
          f"extra 没追加到 prompt 末尾：{p}")
    check("--ar" not in p, f"prompt 里的 --ar 没剥掉：{p}")
    check(b.get("prompt") == p, "body.prompt 和返回的 prompt 不一致")
    check("negative_prompt" in b and "no" not in b, "no 应该映射成 negative_prompt")


def test_flags_and_clean():
    fl = mjparams.flags({"version": "8.2", "stylize": "250", "hd": "1", "raw": "1"}, "16:9")
    s = " ".join(fl)
    check("--v 8.2" in s and "--ar 16:9" in s and "--raw" in s and "--hd" in s
          and "--s 250" in s, f"flags 不对：{s}")
    check("--q" not in s and "--sw" not in s, f"默认值不该出现在 flags：{s}")
    fl2 = mjparams.flags({"version": "niji 8"}, "")
    check(fl2 == ["--niji 8"], f"Niji flags 不对：{fl2}")
    check(mjparams.flags({}, "") == [], f"全默认时不该有 flags：{mjparams.flags({}, '')}")
    c = mjparams.clean({"version": "niji 8", "stylize": "9999", "quality": "2",
                        "cref": "u"})
    check(c.get("version") == "niji 8", f"version 没保留：{c}")
    check("quality" not in c and "cref" not in c, f"clean 没丢 Niji 8 不支持的：{c}")
    check(c.get("stylize") == "1000", f"clean 没收紧范围：{c}")
    c = mjparams.clean({"version": ""})
    check(c.get("version") == "", f"version 空串要保留（= 不指定）：{c}")


def test_studio():
    tmp = Path(tempfile.mkdtemp(prefix="youhui-mj-"))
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
        os.environ["YOUHUI_MOCK"] = "0"

        call = lambda **kw: studio.dispatch(dict(project_root=str(tmp), **kw))  # noqa: E731
        call(op="modelsSave", pid="apimart", model="midjourney",
             price_meta={"unit": "次", "currency": "USD"},
             items=[
                 {"id": "midjourney", "kind": "image", "on": True, "price": 0.05},
                 {"id": "seedream-5-5", "kind": "image", "on": True, "price": 0.02},
             ])
        call(op="configSave", provider="apimart", active="apimart")

        # ---- 11. 新卡片（跟随设置 → midjourney）：一开始没有参数 = 全默认 ----
        pid = projlib.create("MJ 测试")["id"]
        n1 = call(op="genAdd", pid=pid, prompt="a cat", x=0, y=0)["node"]
        check(n1["cfg"].get("params") in (None, {}), f"全新安装不该预设参数：{n1['cfg'].get('params')}")
        pr = call(op="genPrep", pid=pid, node_id=n1["id"])
        check(pr.get("mj") is True, f"MJ 模型却没标 mj：{pr.get('mj')}")
        pv = pr.get("preview") or {}
        check((pv.get("mj") or {}).get("flags") == [], f"默认参数不该有 flags：{pv.get('mj')}")
        check(pr.get("params") == {}, f"genPrep 没带 params：{pr.get('params')}")

        # 用户改了参数 → 记住「最后一次选择」
        call(op="genUpdate", pid=pid, node_id=n1["id"],
             cfg={"params": {"version": "8.2", "stylize": "250", "raw": "1"}})
        saved = (cfg.load().get("defaults") or {}).get("mj") or {}
        check(saved.get("params", {}).get("version") == "8.2",
              f"最后一次选择没存进 settings.defaults.mj：{saved}")

        # 新卡片从「最后一次选择」开始
        n2 = call(op="genAdd", pid=pid, prompt="a dog", x=300, y=0)["node"]
        p2 = n2["cfg"].get("params") or {}
        check(p2.get("version") == "8.2" and p2.get("stylize") == "250"
              and p2.get("raw") == "1", f"新卡片没沿用最后一次选择：{p2}")

        # genPrep 带 params + 预览 flags
        pr = call(op="genPrep", pid=pid, node_id=n2["id"])
        check(pr.get("params", {}).get("stylize") == "250", f"genPrep 的 params 不对：{pr.get('params')}")
        pv = pr.get("preview") or {}
        fl = " ".join((pv.get("mj") or {}).get("flags") or [])
        check("--v 8.2" in fl and "--s 250" in fl and "--raw" in fl,
              f"预览 flags 不对：{fl}")
        check(pr.get("mj") is True, "genPrep 的 mj 标记不对")

        # 预览的花费：repeat 乘进去
        call(op="genUpdate", pid=pid, node_id=n2["id"],
             cfg={"params": {"version": "8.2", "stylize": "250", "raw": "1", "repeat": "3"}})
        pv = call(op="genPrep", pid=pid, node_id=n2["id"]).get("preview") or {}
        est = pv.get("estimate") or {}
        check(abs((est.get("total") or 0) - 0.05 * 3) < 1e-9,
              f"repeat 没乘进花费：{est}")
        check(est.get("repeat") == 3, f"estimate 没记 repeat：{est}")
        check("--r 3" in " ".join((pv.get("mj") or {}).get("flags") or []),
              f"预览 flags 里没 --r 3：{pv.get('mj')}")

        # 版本切到 Niji 8：quality 被丢掉 → 预览里列出来
        call(op="genUpdate", pid=pid, node_id=n2["id"],
             cfg={"params": {"version": "niji 8", "quality": "2"}})
        pv = call(op="genPrep", pid=pid, node_id=n2["id"]).get("preview") or {}
        dropped = (pv.get("mj") or {}).get("dropped") or []
        check(any(d.get("key") == "quality" for d in dropped),
              f"预览没列出被丢掉的 quality：{dropped}")
        check("--niji 8" in " ".join((pv.get("mj") or {}).get("flags") or []),
              f"Niji 8 的 flags 不对：{pv.get('mj')}")

        # 重置为默认（params {}）→ 默认也回到空
        call(op="genUpdate", pid=pid, node_id=n2["id"], cfg={"params": {}})
        saved = (cfg.load().get("defaults") or {}).get("mj") or {}
        check(saved.get("params") == {}, f"重置后默认没清：{saved}")
        n3 = call(op="genAdd", pid=pid, prompt="x", x=600, y=0)["node"]
        check(n3["cfg"].get("params") in (None, {}), f"重置后新卡片还带旧参数：{n3['cfg'].get('params')}")

        # 非 MJ 卡片：写 params 不该改 MJ 默认
        n4 = call(op="genAdd", pid=pid, prompt="x", x=0, y=300)["node"]
        call(op="genUpdate", pid=pid, node_id=n4["id"],
             cfg={"model": "seedream-5-5", "provider": "apimart"})
        check(call(op="genPrep", pid=pid, node_id=n4["id"]).get("mj") is False,
              "非 MJ 模型不该标 mj")
        call(op="genUpdate", pid=pid, node_id=n4["id"], cfg={"params": {"stylize": "300"}})
        saved = (cfg.load().get("defaults") or {}).get("mj") or {}
        check(saved.get("params") == {}, f"非 MJ 卡片把 MJ 默认改脏了：{saved}")

        # 切到 MJ 模型：卡片没参数时用「最后一次选择」
        call(op="genUpdate", pid=pid, node_id=n2["id"],
             cfg={"params": {"version": "7", "seed": "7"}})
        n5 = call(op="genAdd", pid=pid, prompt="x", x=0, y=600)["node"]
        call(op="genUpdate", pid=pid, node_id=n5["id"],
             cfg={"model": "seedream-5-5", "provider": "apimart"})
        r = call(op="genUpdate", pid=pid, node_id=n5["id"],
                 cfg={"model": "midjourney", "provider": "apimart"})
        p5 = ((r.get("node") or {}).get("cfg") or {}).get("params") or {}
        check(p5.get("version") == "7" and p5.get("seed") == "7",
              f"切到 MJ 模型没带上最后一次选择：{p5}")

        # ---- 切类型保留每一类最后一次的选择（cfg.kindMem）----
        km = {"image": {"model": "midjourney", "provider": "apimart",
                        "size": "2:3", "resolution": "4K", "duration": ""},
              "video": {"model": "seedance-2.5", "provider": "apimart",
                        "size": "16:9", "resolution": "1080p", "duration": "5"},
              "bogus": {"model": "x"}}
        r = call(op="genUpdate", pid=pid, node_id=n5["id"],
                 cfg={"kind": "video", "kindMem": km})
        saved_km = ((r.get("node") or {}).get("cfg") or {}).get("kindMem") or {}
        check(saved_km.get("image", {}).get("model") == "midjourney",
              f"kindMem.image 没存上：{saved_km}")
        check(saved_km.get("video", {}).get("model") == "seedance-2.5"
              and saved_km.get("video", {}).get("resolution") == "1080p",
              f"kindMem.video 没存上：{saved_km}")
        check("bogus" not in saved_km, f"非法类型不该进 kindMem：{saved_km}")
        # 落盘了（重新读项目 JSON）
        on_disk = json.loads((tmp / "data" / "projects" / f"{pid}.json").read_text(encoding="utf-8"))
        disk_n = next(x for x in on_disk["nodes"] if x["id"] == n5["id"])
        check((disk_n.get("cfg") or {}).get("kindMem", {}).get("video", {}).get("model")
              == "seedance-2.5", f"kindMem 没落盘：{disk_n.get('cfg', {}).get('kindMem')}")
        check((disk_n.get("cfg") or {}).get("kind") == "video", "kind 没切到 video")
        # 空 dict → 清掉
        r = call(op="genUpdate", pid=pid, node_id=n5["id"], cfg={"kindMem": {}})
        check("kindMem" not in ((r.get("node") or {}).get("cfg") or {}),
              "kindMem 传空该清掉")
    finally:
        cfg.SETTINGS, store.ROOT, store.LIB_DIR, store.GEN_DIR, store.THUMB_DIR, projlib.DATA = old
        for k, v in env_backup.items():
            if v is not None:
                os.environ[k] = v
        os.environ.pop("YOUHUI_MOCK", None)
        shutil.rmtree(tmp, ignore_errors=True)


def test_prompt_flags():
    """提示词里写的 MJ 原生参数：解析出来、优先于存的参数、认不出的原样留着。"""
    clean, flags, unknown = mjparams.parse_flags(
        "a cat --ar 16:9 --v 7 --s 250 --no ugly, blurry --raw --oref https://x/y.png --ow 400")
    check(clean == "a cat", f"纯描述没剥干净：{clean!r}")
    check(flags.get("version") == "7" and flags.get("stylize") == "250"
          and flags.get("ar") == "16:9" and flags.get("no") == "ugly, blurry"
          and flags.get("raw") is True, f"提示词 flag 没解析对：{flags}")
    check("--oref" in unknown and "https://x/y.png" in unknown and "--ow" in unknown,
          f"认不出的 flag 没留下：{unknown}")

    # 提示词里的 flag 优先于卡片上存的参数（版本 / 风格化 / 比例都是）
    b, p, r = mjparams.to_body(
        {"version": "8.2", "stylize": "100", "raw": "0"},
        "a cat --v 7 --s 250 --ar 16:9", size="1:1")
    check(b.get("version") == "7" and b.get("stylize") == 250 and b.get("size") == "16:9",
          f"提示词的 flag 没盖过存的参数：{b}")
    check("version" in (r.get("fromPrompt") or []) and "stylize" in r.get("fromPrompt", []),
          f"fromPrompt 没标对：{r.get('fromPrompt')}")
    check(p == "a cat", f"已识别的 flag 该从 prompt 里去掉：{p!r}")

    # 认不出的 flag 原样留在提示词里，继续发给接口
    b, p, _ = mjparams.to_body({}, "a cat --oref https://x/y.png --ow 400")
    check(p == "a cat --oref https://x/y.png --ow 400",
          f"认不出的 flag 被吃掉了：{p!r}")
    check(b.get("prompt") == p, "body.prompt 和返回的不一致")

    # --niji 8 + --q 2 + --fast：niji 版本、速度生效，quality 被丢并说明
    b, _, r = mjparams.to_body({}, "anime girl --niji 8 --q 2 --fast", size="9:16")
    check(b.get("niji") is True and b.get("version") == "8", f"--niji 8 没认：{b}")
    check(b.get("speed") == "fast", f"--fast 没认：{b}")
    check(any(d["key"] == "quality" for d in r["dropped"]), f"Niji 8 的 --q 2 该丢：{r}")

    # --style raw 旧写法 → raw:true
    b, _, _ = mjparams.to_body({}, "x --style raw --v 6.1")
    check(b.get("raw") is True and "style" not in b, f"--style raw 没认：{b}")

    # 没写 flag：行为不变（描述原样）
    b, p, r = mjparams.to_body({"version": "8.2"}, "a cat sitting", size="1:1")
    check(p == "a cat sitting" and r.get("fromPrompt") == [], f"没 flag 时描述变了：{p!r} {r}")

    # 预览的 flags 也把提示词里的算进去
    fl = " ".join(mjparams.flags({"version": "8.2"}, "1:1",
                                 prompt="a cat --v 7 --s 250 --ar 16:9"))
    check("--v 7" in fl and "--s 250" in fl and "--ar 16:9" in fl,
          f"flags 没算提示词里的：{fl}")


def test_image_prompt():
    """叠图（Image Prompt）：连进来的参考图当 image_urls 发给 MJ，iw 是权重。"""
    # to_body：iw 进 body（数字）
    b, _, _ = mjparams.to_body({"iw": "1.5"}, "a cat", size="1:1")
    check(b.get("iw") == 1.5, f"iw 没进 body：{b.get('iw')}")
    b, _, _ = mjparams.to_body({"iw": "9"}, "a cat", size="1:1")
    check(b.get("iw") == 3, f"iw 该收到 3：{b.get('iw')}")
    b, _, _ = mjparams.to_body({"version": "niji 8", "iw": "9"}, "a cat", size="1:1")
    check(b.get("iw") == 2, f"Niji 的 iw 该收到 2：{b.get('iw')}")
    check("--iw 1.5" in " ".join(mjparams.flags({"iw": "1.5"}, "", "a cat")),
          "flags 没写 --iw")

    # _midjourney_generate：body 里带 image_urls + iw；没参考图就不带 image_urls
    seen = {}
    real = (genlib._post_json, genlib.resolve_base, genlib.resolve_key)

    def fake_post(url, body, key, timeout=120, **kw):
        seen["url"] = url
        seen["body"] = dict(body)
        raise RuntimeError("stop-after-capture")

    try:
        genlib._post_json = fake_post
        genlib.resolve_base = lambda pid: "https://api.example.com/v1"
        genlib.resolve_key = lambda pid: "fake-key-not-real"
        uris = ["data:image/png;base64,AAAA", "data:image/png;base64,BBBB"]
        try:
            genlib._midjourney_generate("apimart", "midjourney", "a cat", "1:1", 1,
                                        {"iw": "1.5"}, image_urls=uris)
        except RuntimeError:
            pass
        b = seen.get("body") or {}
        check(str(seen.get("url", "")).endswith("/midjourney/generations"),
              f"端点不对：{seen.get('url')}")
        check(b.get("image_urls") == uris, f"image_urls 没带上：{b.get('image_urls')}")
        check(b.get("iw") == 1.5, f"iw 没带上：{b.get('iw')}")
        check(b.get("prompt") == "a cat", f"prompt 不对：{b.get('prompt')}")
        seen.clear()
        try:
            genlib._midjourney_generate("apimart", "midjourney", "a cat", "1:1", 1, {})
        except RuntimeError:
            pass
        check("image_urls" not in (seen.get("body") or {}),
              f"没参考图却带了 image_urls：{seen.get('body')}")

        # generate() 把 image_urls 透传给 MJ 通道
        got = {}
        real_mj = genlib._midjourney_generate
        try:
            def fake_mj(pid, model, prompt, size, n, options=None, image_urls=None):
                got["image_urls"] = image_urls
                got["options"] = options
                return {"b64": [], "url": [], "raw": {"mode": "midjourney"}}
            genlib._midjourney_generate = fake_mj
            os.environ["YOUHUI_MOCK"] = "0"
            genlib.OUT_DIR.mkdir(parents=True, exist_ok=True)
            genlib.generate("apimart", "midjourney", "a cat", "1:1", 1,
                            options={"iw": "1.2"}, image_urls=uris)
        finally:
            genlib._midjourney_generate = real_mj
            os.environ.pop("YOUHUI_MOCK", None)
        check(got.get("image_urls") == uris, f"generate 没把 image_urls 透传给 MJ：{got}")
        check((got.get("options") or {}).get("iw") == "1.2",
              f"generate 没把 options 透传：{got.get('options')}")
    finally:
        genlib._post_json, genlib.resolve_base, genlib.resolve_key = real


def test_error_hint_402():
    """HTTP 402（账户余额不足）要翻成人话，不能只甩一个「HTTP 402」。"""
    body = '{"error":{"code":402,"message":"账户余额不足，请充值后再试","type":"payment_required"}}'
    short, advice = genlib.friendly(body)
    check(("额度" in short) or ("余额" in short), f"402 没翻译成人话：{short!r}")
    check(("充值" in advice) or ("余额" in advice), f"402 没给建议：{advice!r}")
    short2, advice2 = genlib.friendly('{"error":{"message":"余额不足"}}')
    check(bool(short2), f"中文「余额不足」没匹配：{short2!r}")


def main() -> int:
    test_schema()
    test_version_and_raw()
    test_ranges_and_drops()
    test_conflict_and_ratio()
    test_prompt_fields()
    test_flags_and_clean()
    test_studio()
    test_prompt_flags()
    test_image_prompt()
    test_error_hint_402()
    if FAILS:
        print(f"FAIL MJ 参数 {len(FAILS)} 处：")
        for f in FAILS:
            print("  ✗ " + f)
        return 1
    print("PASS MJ 参数：版本清单不写死默认 / 版本归一 / raw / 范围收紧 / 按版本丢弃并说明 / "
          "draft×hd / 比例 / no 与 extra / flags / clean / 最后一次选择记住并沿用 / "
          "预览 flags 与 repeat 花费 / 提示词 flag 解析且优先 / 认不出的原样留着 / 叠图 image_urls+iw / 402 人话")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
