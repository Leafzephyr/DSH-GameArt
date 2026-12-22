"""
素材库后端自测（不联网、不花钱、不碰真实素材）。

跑法：
    python -X utf8 plugin/youhui/lib/test_assets.py

断言：
  1. 列表带分类/状态/只读标记
  2. 筛选（kind / state / category / query）在后端生效
  3. 改名 / 改分类 / 改判定 落到档案件（图不动）
  4. 删除：没被画布用 → 真删；被画布用 → 拒绝并列出哪张画布
  5. 案例图（只读）不能改、不能删
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
sys.path.insert(0, os.path.join(ROOT, "src"))
sys.path.insert(0, HERE)

import projects as projlib      # noqa: E402
import store                    # noqa: E402
import studio                   # noqa: E402

FAILS: list[str] = []


def check(cond, msg):
    if not cond:
        FAILS.append(msg)


def make_png(path: Path, color=(90, 120, 200)):
    from PIL import Image
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (40, 40), color).save(path, format="PNG")


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="youhui-assets-"))
    old = (store.ROOT, store.LIB_DIR, store.GEN_DIR, store.THUMB_DIR, projlib.DATA)
    try:
        store.ROOT = tmp
        store.LIB_DIR = tmp / "assets" / "library"
        store.GEN_DIR = tmp / "assets" / "generated"
        store.THUMB_DIR = tmp / "assets" / "thumbs"
        projlib.DATA = tmp / "data" / "projects"
        for d in (store.LIB_DIR, store.GEN_DIR, store.THUMB_DIR, projlib.DATA):
            d.mkdir(parents=True, exist_ok=True)

        root = str(tmp)
        call = lambda **kw: studio.dispatch(dict(project_root=root, **kw))   # noqa: E731

        # 两张可编辑的素材 + 一张只读案例图
        make_png(store.GEN_DIR / "hero__20260101.png", (200, 60, 60))
        (store.GEN_DIR / "hero__20260101.json").write_text(
            json.dumps({"kind": "generated", "name": "英雄", "category": "角色单体",
                        "state": "待定"}, ensure_ascii=False), encoding="utf-8")
        make_png(store.LIB_DIR / "ref__20260101.png", (60, 200, 60))
        (store.LIB_DIR / "ref__20260101.json").write_text(
            json.dumps({"kind": "imported", "name": "参考", "category": "参考图",
                        "state": "参考"}, ensure_ascii=False), encoding="utf-8")
        make_png(store.THUMB_DIR / "case__x.png", (10, 10, 10))
        (store.THUMB_DIR / "index.json").write_text(
            json.dumps([{"file": "case__x.png"}]), encoding="utf-8")

        # ---- 1. 列表 ----
        r = call(op="assets")
        check(r.get("ok"), f"assets 失败：{r}")
        ids = [a["id"] for a in r.get("assets") or []]
        check(len(ids) == 3, f"应该有 3 张，实际 {len(ids)}：{ids}")
        case = next((a for a in r["assets"] if a["kind"] == "case"), None)
        check(case is not None and case["editable"] is False, "案例图必须标记为只读")
        gen = next((a for a in r["assets"] if a["kind"] == "generated"), None)
        check(gen is not None and gen["editable"] is True, "生成图应该可编辑")
        check(gen and gen["category"] == "角色单体", "分类没读出来")

        # ---- 2. 筛选 ----
        r = call(op="assets", kind="imported")
        check([a["kind"] for a in r["assets"]] == ["imported"], "按 kind 筛选失效")
        r = call(op="assets", state="参考")
        check([a["name"] for a in r["assets"]] == ["参考"], "按状态筛选失效")
        r = call(op="assets", category="角色单体")
        check(len(r["assets"]) == 1, "按分类筛选失效")
        r = call(op="assets", query="英雄")
        check(len(r["assets"]) == 1, "搜索失效")
        r = call(op="assets", query="不存在的词")
        check(len(r["assets"]) == 0, "搜不到应该返回空")

        # ---- 3. 改元数据（图不动） ----
        before = os.path.getmtime(store.GEN_DIR / "hero__20260101.png")
        r = call(op="assetUpdate", assetId="generated/hero__20260101",
                 patch={"name": "英雄·改", "state": "采用", "category": "定稿"})
        check(r.get("ok"), f"改名失败：{r}")
        meta = json.loads((store.GEN_DIR / "hero__20260101.json").read_text(encoding="utf-8"))
        check(meta["name"] == "英雄·改" and meta["state"] == "采用"
              and meta["category"] == "定稿", f"档案件没写对：{meta}")
        check(os.path.getmtime(store.GEN_DIR / "hero__20260101.png") == before,
              "改元数据不该动图片文件")

        # 只读图不能改
        r = call(op="assetUpdate", assetId="thumb/case__x", patch={"name": "x"})
        check(r.get("ok") is False, "案例图不该允许改")

        # ---- 4. 删除：没被引用 → 删掉 ----
        r = call(op="assetDelete", assetId="generated/hero__20260101")
        check(r.get("ok"), f"没被引用的图应该能删：{r}")
        check(not (store.GEN_DIR / "hero__20260101.png").exists(), "图没删掉")
        check(not (store.GEN_DIR / "hero__20260101.json").exists(), "档案件没删掉")

        # ---- 5. 删除：被画布引用 → 拒绝并说清楚 ----
        pid = call(op="projectNew", name="引用测试")["project"]["id"]
        call(op="projectAddNode", pid=pid, asset_id="imported/ref__20260101")
        r = call(op="assetDelete", assetId="imported/ref__20260101")
        check(r.get("ok") is False, "还被画布用着就不该删")
        check("画布" in str(r.get("error")), f"错误要说清原因：{r.get('error')}")
        check((r.get("usedBy") or []) and r["usedBy"][0]["pid"] == pid,
              f"要列出引用它的画布：{r.get('usedBy')}")
        check((store.LIB_DIR / "ref__20260101.png").exists(), "拒绝删除时不该动文件")

        # 先从画布移除，就能删了
        full = projlib.load(pid)
        nid = full["nodes"][0]["id"]
        call(op="projectRemoveNode", pid=pid, node_id=nid)
        r = call(op="assetDelete", assetId="imported/ref__20260101")
        check(r.get("ok"), f"移除引用后应该能删：{r}")

        # ---- 隔离：真实仓库不该被动过 ----
        real = Path(ROOT) / "data" / "projects" / "引用测试.json"
        check(not real.exists(), "测试写进了真实项目目录")
    finally:
        (store.ROOT, store.LIB_DIR, store.GEN_DIR, store.THUMB_DIR, projlib.DATA) = old
        import shutil
        shutil.rmtree(tmp, ignore_errors=True)

    if FAILS:
        print("FAIL")
        for f in FAILS:
            print("  ✗ " + f)
        return 1
    print("PASS  素材库：列表 / 筛选 / 改元数据不动图 / 只读保护 / 引用时拒删 / 临时目录隔离")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
