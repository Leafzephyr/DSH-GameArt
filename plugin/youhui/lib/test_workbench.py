"""
节点类型 + 工作台（拆图）端到端自测。

**不碰真实项目、不花一分钱**：所有读写都重定向到一个临时目录，
跑完删掉。数据库/素材目录全靠 monkeypatch，跑完能证明"真的隔离"。

跑法：
    python -X utf8 plugin/youhui/lib/test_workbench.py

断言：
  1. nodeTypes 只给能新增的类型（含工作台的活）
  2. 老项目（没有 type 字段）打开时类型能推出来，且不写盘
  3. 加一个工作台节点 → 连图 → 运行 → 结果落盘、上画布、连回卡片
  4. 复制工作台节点，参数跟着走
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
sys.path.insert(0, os.path.join(ROOT, "plugin", "youhui", "lib"))

import projects as projlib      # noqa: E402
import store                    # noqa: E402
import studio                   # noqa: E402
import nodetypes                # noqa: E402


def nodetypes_ports(type_id):
    t = nodetypes.get(type_id) or {}
    return t.get("ports") or {}

FAILS: list[str] = []


def check(cond, msg):
    if not cond:
        FAILS.append(msg)


def make_sheet(path: Path, n=3):
    from PIL import Image, ImageDraw
    im = Image.new("RGB", (1200, 600), (255, 255, 255))
    d = ImageDraw.Draw(im)
    for i, cx in enumerate((200, 600, 1000)[:n]):
        d.ellipse([cx - 70, 120, cx + 70, 260], fill=(40 + i * 60, 60, 90))
        d.rectangle([cx - 26, 260, cx + 26, 470], fill=(30, 40 + i * 50, 70))
        d.rectangle([cx - 34, 470, cx + 34, 500], fill=(20, 20, 20))
    path.parent.mkdir(parents=True, exist_ok=True)
    im.save(path, format="PNG")


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="youhui-test-"))
    old = (store.ROOT, store.LIB_DIR, store.GEN_DIR, store.THUMB_DIR, projlib.DATA)
    try:
        # ---- 把仓库里的所有读写都指到临时目录 ----
        store.ROOT = tmp
        store.LIB_DIR = tmp / "assets" / "library"
        store.GEN_DIR = tmp / "assets" / "generated"
        store.THUMB_DIR = tmp / "assets" / "thumbs"
        projlib.DATA = tmp / "data" / "projects"
        for d in (store.LIB_DIR, store.GEN_DIR, store.THUMB_DIR, projlib.DATA):
            d.mkdir(parents=True, exist_ok=True)

        root = str(tmp)
        call = lambda **kw: studio.dispatch(dict(project_root=root, **kw))   # noqa: E731

        # 源图放进"生成"目录（模拟一张设定稿）
        sheet = store.GEN_DIR / "sheet__test.png"
        make_sheet(sheet)
        (store.GEN_DIR / "sheet__test.json").write_text(
            json.dumps({"kind": "generated", "name": "设定稿"}, ensure_ascii=False),
            encoding="utf-8")

        # ---- 1. 类型表 ----
        r = call(op="nodeTypes")
        ids = [t["id"] for t in r.get("types") or []]
        check(r.get("ok") and ids == ["gen", "workbench", "group"],
              f"nodeTypes 不对：{ids}")
        wb = next((t for t in r.get("types") or [] if t["id"] == "workbench"), {})
        ops = {o["id"]: o for o in wb.get("ops") or []}
        check(list(ops) == ["split", "idle"], f"工作台的活不对：{list(ops)}")  # idle = 能力插件「角色待机」

        # 每个 op 必须带完整声明：前端照着画卡片，缺一项就画不出来
        for oid, o in ops.items():
            check(isinstance(o.get("params"), list) and o["params"],
                  f"{oid} 没有参数声明")
            check(isinstance(o.get("needs"), int), f"{oid} 没声明要连几张")
            check(isinstance(o.get("defaults"), dict), f"{oid} 没有默认值")
        check(ops["split"]["needs"] == 1, "split 需要连入 1 张")
        # 默认值必须由参数声明算出来，不能另写一份表
        check(ops["split"]["defaults"] == {"skip": 0, "names": ""},
              f"split 默认值不对：{ops['split'].get('defaults')}")

        # ---- 2. 老项目没有 type，打开时要能推出来 ----
        legacy = {
            "id": "legacy", "name": "老项目", "created": "", "updated": "",
            "nodes": [
                {"id": "a1", "assetId": "generated/sheet__test", "kind": "image",
                 "stage": "draft", "x": 0, "y": 0, "w": 200, "h": 100},
                {"id": "g1", "assetId": "", "kind": "gen", "stage": "draft",
                 "x": 0, "y": 200, "w": 360, "h": 250, "cfg": {"prompt": "x"}},
            ],
            "edges": [], "view": {},
        }
        (projlib.DATA / "legacy.json").write_text(
            json.dumps(legacy, ensure_ascii=False), encoding="utf-8")
        before = (projlib.DATA / "legacy.json").read_text(encoding="utf-8")
        r = call(op="projectOpen", pid="legacy")
        got = {n["id"]: n.get("type") for n in r["project"]["nodes"]}
        check(got == {"a1": "asset", "g1": "gen"}, f"老节点类型推断不对：{got}")
        after = (projlib.DATA / "legacy.json").read_text(encoding="utf-8")
        check(before == after, "打开老项目不该顺手改写文件（只读场景不能写盘）")

        # ---- 3. 工作台：加节点 → 连图 → 运行 ----
        pid = call(op="projectNew", name="类型测试")["project"]["id"]
        img = call(op="projectAddNode", pid=pid, asset_id="generated/sheet__test")["node"]
        card = call(op="nodeAdd", pid=pid, type="workbench",
                    params={"op": "split", "want": 3})["node"]
        check(card.get("type") == "workbench", f"加出来不是工作台：{card}")

        # 没连图就跑 → 应该明确报错，而不是静默
        bad = call(op="workbenchRun", pid=pid, node_id=card["id"])
        check(bad.get("ok") is False and "连入" in str(bad.get("error")), f"没连图应该报错：{bad}")

        call(op="edgeAdd", pid=pid, frm=img["id"], to=card["id"])
        run = call(op="workbenchRun", pid=pid, node_id=card["id"])
        check(run.get("ok") is True, f"运行失败：{run}")
        added = run.get("added") or []
        check(len(added) == 3, f"应该拆出 3 张，实际 {len(added)}")
        for a in added:
            p = tmp / a["file"]
            check(p.exists(), f"结果文件没落盘：{a['file']}")
            check((tmp / a["file"]).with_suffix(".json").exists(), "档案没写")

        opened = call(op="projectOpen", pid=pid)["project"]
        byid = {n["id"]: n for n in opened["nodes"]}
        for a in added:
            check(a["id"] in byid, f"结果没上画布：{a['id']}")
            check(any(e["from"] == card["id"] and e["to"] == a["id"]
                      for e in opened["edges"]), "结果没连回卡片")

        # ---- 4. 复制工作台，参数跟着走 ----
        dup = call(op="nodeClone", pid=pid, node_id=card["id"]).get("node") or {}
        check(dup.get("type") == "workbench", "复制出来的不是工作台")
        check((dup.get("params") or {}).get("op") == "split", f"复制的参数丢了：{dup}")

        # ---- 5. 不认识的活要被拒绝，而不是静默加一个空卡片 ----
        bad_op = call(op="nodeAdd", pid=pid, type="workbench",
                      params={"op": "no_such_op"})
        check(bad_op.get("ok") is False, f"不认识的活应该拒绝：{bad_op}")

        # ---- 6. 参数只改一个字段，另一个保持不动 ----
        call(op="nodeParams", pid=pid, node_id=card["id"], params={"skip": 2})
        opened2 = call(op="projectOpen", pid=pid)["project"]
        got_card = next((n for n in opened2["nodes"] if n["id"] == card["id"]), {})
        check((got_card.get("params") or {}).get("skip") == 2,
              f"参数没写进去：{got_card.get('params')}")
        check((got_card.get("params") or {}).get("op") == "split",
              "改参数不该把 op 冲掉")

        # ---- 7. 分组容器：能加、有默认尺寸和默认名、没有端口 ----
        grp = call(op="nodeAdd", pid=pid, type="group")["node"]
        check(grp.get("type") == "group", f"加出来不是分组：{grp}")
        check(grp.get("name") == "分组", f"分组应该有默认名：{grp.get('name')}")
        check((grp.get("w"), grp.get("h")) == (420.0, 320.0),
              f"分组默认尺寸不对：{grp.get('w')}x{grp.get('h')}")
        # 分组不吃连线：它只装东西，不传数据
        check(nodetypes_ports("group") == {"in": [], "out": []},
              "分组不该有端口")

        # 指定位置和名字
        grp2 = call(op="nodeAdd", pid=pid, type="group", name="封面组",
                    x=100, y=50, w=520, h=380)["node"]
        check(grp2.get("name") == "封面组" and grp2.get("x") == 100.0
              and grp2.get("w") == 520.0, f"分组位置/名字没生效：{grp2}")

        # ---- 断言隔离：真实仓库不该多出任何文件 ----
        check(not (Path(ROOT) / "data" / "projects" / "类型测试.json").exists(),
              "测试写进了真实项目目录")
    finally:
        (store.ROOT, store.LIB_DIR, store.GEN_DIR, store.THUMB_DIR, projlib.DATA) = old
        import shutil
        shutil.rmtree(tmp, ignore_errors=True)

    if FAILS:
        print("FAIL")
        for f in FAILS:
            print("  ✗ " + f)
        return 1
    print("PASS  节点类型 + 工作台：类型表 / 老数据只读推断 / 拆图落盘上画布连线 / 复制带参数 / 临时目录隔离")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
