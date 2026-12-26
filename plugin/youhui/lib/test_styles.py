"""
MJ 风格库（可视化选风格）自测。

**不联网、不花钱**：临时数据根里跑，跑完删掉。

跑法：
    python -X utf8 plugin/youhui/lib/test_styles.py

断言：
  1. 没有 styles.json → ok、空列表（不报错）
  2. 正常库：名字 / P 值（personalize code）/ 备注 / cover / refs 都在，
     图片是 data:image/jpeg;base64 缩略图（最长边 ≤ 360）；examples 不再返回（不显示）
  3. 缺图 / 图片不是图 → 跳过那一张，不崩；缺 name 或 code 的条目跳过
  4. JSON 坏了 → ok、空列表 + error
  5. P 值进 body：personalize 字段；flags 写 --p <code>
  6. 卡片上套用风格 = 写 personalize 参数 → 被「最后一次选择」记住（settings.defaults.mj）
  7. 没有代码把 P 值写进插件/仓库（只在数据根的 styles.json 里）
"""
from __future__ import annotations

import base64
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
import mjparams               # noqa: E402
import projects as projlib    # noqa: E402
import store                  # noqa: E402
import studio                 # noqa: E402

FAILS: list[str] = []
CODE = "mTEST0000000000000001"


def check(cond, msg):
    if not cond:
        FAILS.append(msg)


def png(p: Path, w=120, h=80):
    from PIL import Image
    p.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (w, h), (120, 90, 70)).save(p, "PNG")


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="youhui-styles-"))
    old = (cfg.SETTINGS, store.ROOT, store.LIB_DIR, store.GEN_DIR,
           store.THUMB_DIR, projlib.DATA)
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
        studio._bootstrap(str(tmp))

        # ---- 1. 没有 styles.json ----
        r = studio.op_mjStyles(str(tmp))
        check(r.get("ok") is True and r.get("styles") == [], f"没库时应空列表：{r}")

        # ---- 2. 正常库 ----
        png(tmp / "assets" / "styles" / "cover.png", 500, 250)
        png(tmp / "assets" / "library" / "ref.png", 400, 300)
        png(tmp / "assets" / "generated" / "ex0.png", 300, 600)
        (tmp / "data" / "styles.json").write_text(json.dumps({
            "version": 1,
            "styles": [{
                "id": "example-style", "name": "示例风格", "code": CODE,
                "note": "示例风格-六人组 · 情绪板",
                "cover": "assets/styles/cover.png",
                "refs": ["assets/library/ref.png"],
                "examples": ["assets/generated/ex0.png"],
            }, {
                "id": "missing-imgs", "name": "缺图风格", "code": "mTEST2",
                "refs": ["assets/library/nope.png"], "examples": ["assets/generated/nope.png"],
            }, {
                "name": "没 code 的条目", "refs": [],
            }],
        }, ensure_ascii=False), encoding="utf-8")
        r = studio.op_mjStyles(str(tmp))
        st = r.get("styles") or []
        check(r.get("ok") is True and len(st) == 2, f"应返回 2 条（缺 name/code 的跳过）：{len(st)}")
        s0 = st[0] if st else {}
        check(s0.get("name") == "示例风格" and s0.get("code") == CODE,
              f"名字 / P 值不对：{s0.get('name')} / {s0.get('code')}")
        check(s0.get("note") == "示例风格-六人组 · 情绪板", f"备注不对：{s0.get('note')}")
        check(str(s0.get("cover", "")).startswith("data:image/jpeg;base64,"), "cover 不是缩略图")
        check(len(s0.get("refs") or []) == 1 and (s0["refs"][0].get("thumb") or "").startswith("data:image/jpeg;base64,"),
              "refs 缩略图不对")
        check("examples" not in s0, f"examples 不该再返回（不用显示）：{s0.get('examples')}")

        # 缩略图最长边 ≤ 360
        try:
            from PIL import Image
            import io
            b = base64.b64decode(s0["refs"][0]["thumb"].split(",", 1)[1])
            with Image.open(io.BytesIO(b)) as im:
                check(max(im.size) <= 360, f"缩略图太大：{im.size}")
        except Exception as e:                                  # noqa: BLE001
            check(False, f"缩略图解不开：{e}")

        # ---- 3. 缺图不崩 ----
        s1 = st[1] if len(st) > 1 else {}
        check(s1.get("refs") == [], f"缺图该跳过：{s1}")
        check(s1.get("cover") == "", f"没图时 cover 应为空：{s1.get('cover')}")

        # ---- 4. JSON 坏了 ----
        (tmp / "data" / "styles.json").write_text("{bad json", encoding="utf-8")
        r = studio.op_mjStyles(str(tmp))
        check(r.get("ok") is True and r.get("styles") == [] and r.get("error"),
              f"坏 JSON 应空列表 + error：{r}")
        # 写回正常库（下面还要用）
        (tmp / "data" / "styles.json").write_text(json.dumps({
            "version": 1,
            "styles": [{"name": "示例风格", "code": CODE, "note": "x"}],
        }, ensure_ascii=False), encoding="utf-8")

        # ---- 5. P 值进 body / flags ----
        # ---- 4b. 风格库编辑：新建 / 修改 / 校验 / 删除 ----
        # 先用一个干净的库（上一步写过只有一条没有 id 的）
        (tmp / "data" / "styles.json").write_text(json.dumps({"version": 1, "styles": []},
                                                              ensure_ascii=False), encoding="utf-8")
        r = studio.op_mjStyleSave(str(tmp), style={
            "name": "示例风格", "code": CODE, "note": "六人组",
            "cover": "assets/styles/cover.png",
            "refs": ["assets/library/ref.png"],
        })
        check(r.get("ok") and r.get("id"), f"新建风格失败：{r}")
        sid = r.get("id") or ""
        sts = r.get("styles") or []
        check(len(sts) == 1 and sts[0].get("name") == "示例风格" and sts[0].get("code") == CODE,
              f"新建后列表不对：{sts}")
        check(sts and sts[0].get("coverPath") == "assets/styles/cover.png",
              f"coverPath 没返回：{sts[0].get('coverPath') if sts else None}")
        check(sts and len(sts[0].get("refs") or []) == 1, f"参考图没存上：{sts}")
        # 改：同一个 id → 更新
        r = studio.op_mjStyleSave(str(tmp), style={
            "id": sid, "name": "示例风格 v2", "code": CODE + "x", "note": "改过",
            "cover": "", "refs": ["assets/library/ref.png", "assets/generated/ex0.png"],
        })
        check(r.get("ok"), f"修改风格失败：{r}")
        sts = r.get("styles") or []
        check(len(sts) == 1, f"修改不该多出一条：{len(sts)}")
        check(sts[0].get("name") == "示例风格 v2" and sts[0].get("code") == CODE + "x",
              f"修改没生效：{sts[0].get('name')}")
        check(len(sts[0].get("refs") or []) == 2, f"参考图没更新：{sts[0].get('refs')}")
        # 再新建一条 → 两条；id 不同
        r2 = studio.op_mjStyleSave(str(tmp), style={"name": "另一个", "code": "mTEST2", "refs": []})
        check(r2.get("ok") and len(r2.get("styles") or []) == 2, f"第二条没加上：{r2}")
        ids = [s.get("id") for s in (r2.get("styles") or [])]
        check(len(set(ids)) == 2, f"两条风格 id 重复：{ids}")
        # 校验：没名字 / 没 code / 路径逃逸 → 报错
        check(not studio.op_mjStyleSave(str(tmp), style={"name": "", "code": "x"}).get("ok"),
              "没名字该报错")
        check(not studio.op_mjStyleSave(str(tmp), style={"name": "x", "code": ""}).get("ok"),
              "没 code 该报错")
        check(not studio.op_mjStyleSave(str(tmp), style={
            "name": "x", "code": "c", "refs": ["../config/settings.json"]}).get("ok"),
            "参考图路径逃逸该报错")
        check(not studio.op_mjStyleSave(str(tmp), style={
            "name": "x", "code": "c", "cover": "/etc/passwd"}).get("ok"),
            "封面路径不合法该报错")
        # 删：删一条 → 剩一条；删不存在 → 报错
        r3 = studio.op_mjStyleDelete(str(tmp), id=sid)
        check(r3.get("ok") and len(r3.get("styles") or []) == 1, f"删除失败：{r3}")
        check(not studio.op_mjStyleDelete(str(tmp), id="nope").get("ok"), "删不存在的该报错")
        # 把库恢复成一条（下面还要用）
        studio.op_mjStyleSave(str(tmp), style={"name": "示例风格", "code": CODE, "note": "x"})

        # ---- 5. P 值进 body / flags ----
        body, prompt, rep = mjparams.to_body({"personalize": CODE, "version": "8.2"}, "a cat")
        check(body.get("personalize") == CODE, f"personalize 没进 body：{body}")
        check("--p " + CODE in " ".join(mjparams.flags({"personalize": CODE}, "", "a cat")),
              f"flags 应写 --p <code>：{mjparams.flags({'personalize': CODE})}")
        # 提示词里写 --p 也认（并被提示词优先）
        b2, _, r2 = mjparams.to_body({"personalize": "other"}, f"a cat --p {CODE}")
        check(b2.get("personalize") == CODE, f"提示词里的 --p 应生效：{b2.get('personalize')}")
        check("personalize" in (r2.get("fromPrompt") or []), f"fromPrompt 没标 personalize：{r2}")

        # ---- 6. 套用风格 = 写 personalize 参数 → 被「最后一次选择」记住 ----
        studio.op_modelsSave(str(tmp), pid="apimart", model="midjourney",
                             items=[{"id": "midjourney", "kind": "image", "on": True}])
        studio.op_configSave(str(tmp), provider="apimart", active="apimart")
        pid = projlib.create("风格测试")["id"]
        node = studio.op_genAdd(str(tmp), pid, prompt="a cat", x=0, y=0)["node"]
        r = studio.op_genUpdate(str(tmp), pid, node["id"], cfg={"params": {"personalize": CODE}})
        check(r.get("ok") and (r.get("node") or {}).get("cfg", {}).get("params", {}).get("personalize") == CODE,
              f"genUpdate 没存 personalize：{r}")
        saved = (cfg.load().get("defaults") or {}).get("mj") or {}
        check((saved.get("params") or {}).get("personalize") == CODE,
              f"套用风格没被「最后一次选择」记住：{saved}")
        n2 = studio.op_genAdd(str(tmp), pid, prompt="a dog", x=300, y=0)["node"]
        check((n2.get("cfg", {}).get("params") or {}).get("personalize") == CODE,
              f"新卡片没带上最后一次选的风格：{n2.get('cfg', {}).get('params')}")

        # ---- 7. 代码里不写死 P 值 ----
        repo = Path(ROOT)
        plugin_dir = repo / "plugin" / "youhui"
        for f in list(plugin_dir.rglob("*.js")) + list(plugin_dir.rglob("*.py")) + list((repo / "src").rglob("*.py")):
            if f.name.startswith("test_"):
                continue                       # 测试文件里的假 code 不算
            try:
                t = f.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            check(CODE not in t, f"{f.name} 里写死了测试 P 值（应该只在数据根的 styles.json）")
    finally:
        cfg.SETTINGS, store.ROOT, store.LIB_DIR, store.GEN_DIR, store.THUMB_DIR, projlib.DATA = old
        shutil.rmtree(tmp, ignore_errors=True)

    if FAILS:
        print(f"FAIL 风格库 {len(FAILS)} 处：")
        for f in FAILS:
            print("  ✗ " + f)
        return 1
    print("PASS 风格库：空库 / 正常返回 + 缩略图 / 缺图跳过 / 坏 JSON / personalize→body 与 --p / "
          "套用风格被记住并沿用 / 代码不写死 P 值")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
