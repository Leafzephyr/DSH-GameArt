"""
「结果叠」自测：一次出多张（MJ 一次 4 张）叠成一个节点。

**不联网、不花钱**：全部在临时数据根里跑，跑完删掉。

跑法：
    python -X utf8 plugin/youhui/lib/test_stack.py

断言：
  1. 一次 4 张 → 只多 **1 个节点**（不是 4 个）：params.stack 4 个 assetId、
     active=0、节点 assetId=第一张（首图）；仍然连一条线回生图卡片
  2. 单张 → 还是老样子（一个普通节点，没有 stack 参数）
  3. 项目打开：节点带 params.stack 与 stackFiles（4 条 url），file = 首图
  4. imageBatch：整叠 4 张的缩略图都在（展开面板要看得到全部）
  5. stackSet(index=2)：首图换成第 3 张（assetId + active 跟着变），打开项目 file 也对
  6. 下标越界 / 不是叠的节点 → 报错
  7. 删掉叠节点：4 个素材都还在素材库（store.scan）里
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

import archive as arcmod    # noqa: E402
import config as cfg        # noqa: E402
import generate_once        # noqa: E402
import projects as projlib  # noqa: E402
import store                # noqa: E402
import studio               # noqa: E402

FAILS: list[str] = []


def check(cond, msg):
    if not cond:
        FAILS.append(msg)


def png(p: Path, w=72, h=108):
    from PIL import Image
    p.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (w, h), (90, 60, 40)).save(p, "PNG")


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="youhui-stack-"))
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

        proj = projlib.create("叠测试")
        pid = proj["id"]
        card = studio.op_genAdd(str(tmp), pid, prompt="a cat", model="midjourney",
                                provider="apimart", x=0, y=0)["node"]
        cid = card["id"]

        # ---- 1. 一次 4 张 → 1 个叠节点 ----
        files = []
        for i in range(4):
            p = store.GEN_DIR / f"adhoc__x__20261226-120000_{i}.png"
            png(p)
            files.append(str(p.relative_to(tmp)).replace("\\", "/"))
        birth = arcmod.with_birth(model="midjourney", prompt="a cat",
                                  params={"version": "8.2", "stylize": "250"}, size="2:3")
        out = generate_once._add_to_canvas(str(tmp), pid, files, stage="draft",
                                           birth=birth, gen_node_id=cid,
                                           size_hint=(72, 108))
        check(len(out) == 1, f"4 张应该只加 1 个节点，实际 {len(out)}")
        check(bool(out and out[0].get("stack")), f"没标成叠：{out}")
        p = projlib.load(pid)
        added_nodes = [n for n in p["nodes"] if n.get("id") != cid]
        groups = [n for n in added_nodes if (n.get("type") or "") == "group"]
        new_nodes = [n for n in added_nodes if (n.get("type") or "") != "group"]
        check(len(new_nodes) == 1, f"项目里应只多 1 个结果节点，实际 {len(new_nodes)}")
        check(len(groups) == 1, f"一次生成的结果应自动打成一个分组，实际 {len(groups)} 个分组")
        st = new_nodes[0]
        if groups:
            g0 = groups[0]
            ccx, ccy = st["x"] + st["w"] / 2, st["y"] + st["h"] / 2
            check(g0["x"] <= ccx <= g0["x"] + g0["w"] and g0["y"] <= ccy <= g0["y"] + g0["h"],
                  f"分组框应包住结果节点：group={g0} node={st['x'], st['y'], st['w'], st['h']}")
            check("生成结果" in str(g0.get("name") or ""), f"自动分组应有名字：{g0.get('name')}")
            check((g0.get("params") or {}).get("auto") is True, f"自动分组应带 params.auto：{g0.get('params')}")
        stack = (st.get("params") or {}).get("stack") or []
        check(len(stack) == 4, f"params.stack 应 4 个，实际 {len(stack)}: {st.get('params')}")
        check((st.get("params") or {}).get("active") == 0, "active 初始应为 0")
        check(st.get("assetId") == stack[0], "节点 assetId 应为第一张（首图）")
        check(st.get("type") == "asset" and st.get("kind") == "image",
              f"节点仍是 asset/image：{st.get('type')}/{st.get('kind')}")
        edges = [e for e in p.get("edges") or [] if e.get("from") == cid and e.get("to") == st["id"]]
        check(len(edges) == 1, f"卡片 → 叠节点应有连线：{p.get('edges')}")
        check(all(a.startswith("generated/adhoc__x__20261226-120000_") for a in stack),
              f"stack 里应是 4 张生成图的 assetId：{stack}")

        # ---- 2. 单张还是老样子 ----
        p1 = store.GEN_DIR / "adhoc__x__20261226-120100_0.png"
        png(p1)
        out1 = generate_once._add_to_canvas(str(tmp), pid, [str(p1.relative_to(tmp)).replace("\\", "/")],
                                            stage="draft", birth=birth, gen_node_id=cid,
                                            size_hint=(72, 108))
        check(len(out1) == 1 and not out1[0].get("stack"), f"单张不该叠：{out1}")
        single = next(n for n in projlib.load(pid)["nodes"] if n["id"] == out1[0]["id"])
        check("stack" not in (single.get("params") or {}), "单张节点不该有 stack 参数")

        # ---- 3. 打开项目：params / stackFiles ----
        po = studio.op_projectOpen(str(tmp), pid)
        node = next((n for n in po["project"]["nodes"] if n["id"] == st["id"]), None)
        check(node is not None, "打开项目没找到叠节点")
        if node:
            sf = node.get("stackFiles") or []
            check(len(sf) == 4 and all(sf), f"stackFiles 应 4 条 url：{sf}")
            check(node.get("file") == sf[0], f"file 应等于首图 url：{node.get('file')} vs {sf[:1]}")
            check((node.get("params") or {}).get("stack") == stack, "打开项目后 stack 变了")

        # ---- 4. imageBatch：整叠 4 张都要有缩略图 ----
        ib = studio.op_imageBatch(str(tmp), pid)
        imgs = ib.get("images") or {}
        sf = (node or {}).get("stackFiles") or []
        check(all(s in imgs for s in sf), f"imageBatch 少了叠里的图：{sorted(imgs)[:6]} 应对上 {sf}")

        # ---- 5. stackSet(index=2) → 首图换成第 3 张 ----
        r = studio.op_stackSet(str(tmp), pid, st["id"], index=2)
        check(r.get("ok"), f"stackSet 失败：{r}")
        check((r.get("node") or {}).get("assetId") == stack[2], f"assetId 没换成第 3 张：{r}")
        p2 = projlib.load(pid)
        st2 = next(n for n in p2["nodes"] if n["id"] == st["id"])
        check((st2.get("params") or {}).get("active") == 2, f"active 应 = 2：{st2.get('params')}")
        check((st2.get("params") or {}).get("stack") == stack, "设首图不该改 stack 清单")
        po2 = studio.op_projectOpen(str(tmp), pid)
        node2 = next((n for n in po2["project"]["nodes"] if n["id"] == st["id"]), None)
        check(node2 and node2.get("file") == sf[2], f"打开项目后 file 应为首图 3：{node2 and node2.get('file')}")

        # ---- 6. 越界 / 非叠节点 → 报错 ----
        check(not studio.op_stackSet(str(tmp), pid, st["id"], index=9).get("ok"), "越界下标该报错")
        check(not studio.op_stackSet(str(tmp), pid, st["id"], index=-1).get("ok"), "负下标该报错")
        check(not studio.op_stackSet(str(tmp), pid, cid, index=0).get("ok"), "非叠节点该报错")

        # ---- 7. 删掉叠节点：4 个素材仍在素材库 ----
        projlib.remove_node(pid, st["id"]) if hasattr(projlib, "remove_node") else None
        ids = {a.get("id") for a in store.scan()}
        check(all(s in ids for s in stack), f"删了叠节点后素材不该没：{stack}")

        # ---- 8. 新结果不压住旧结果：同一张卡片再生成一次，横向排在旧结果右边（同一行）----
        def gen4(tag: str):
            fs = []
            for i in range(4):
                p = store.GEN_DIR / f"adhoc__x__{tag}_{i}.png"
                png(p)
                fs.append(str(p.relative_to(tmp)).replace("\\", "/"))
            return generate_once._add_to_canvas(str(tmp), pid, fs, stage="draft",
                                               birth=birth, gen_node_id=cid,
                                               size_hint=(72, 108))

        groups_before = [n for n in projlib.load(pid)["nodes"] if (n.get("type") or "") == "group"]
        out2 = gen4("20261227-020000")
        p3 = projlib.load(pid)
        n2 = next(n for n in p3["nodes"] if n["id"] == out2[0]["id"])
        others2 = [n for n in p3["nodes"] if n["id"] != n2["id"]]
        check(not generate_once._overlaps(n2["x"], n2["y"], n2["w"], n2["h"], others2, margin=0),
              f"新结果压到了已有节点：({n2['x']},{n2['y']})")
        check(n2["x"] >= 400, f"新结果应在卡片右边：{n2['x']}")
        gs2 = sorted([n for n in p3["nodes"] if (n.get("type") or "") == "group"],
                     key=lambda n: (n["y"], n["x"]))
        check(len(gs2) == len(groups_before) + 1,
              f"这次生成应另起一个分组（{len(groups_before)} → {len(groups_before) + 1}），实际 {len(gs2)}")
        if len(gs2) == len(groups_before) + 1 and len(gs2) >= 2:
            g1, g2 = gs2[-2], gs2[-1]
            check(g2["x"] >= g1["x"] + g1["w"], f"新分组应在旧分组右边（横向排版）：g1={g1['x']}+{g1['w']} g2={g2['x']}")
            check(abs(g2["y"] - g1["y"]) < 1.0, f"新分组应与旧分组同一行：g1.y={g1['y']} g2.y={g2['y']}")
            check(not (g2["x"] < g1["x"] + g1["w"] and g2["x"] + g2["w"] > g1["x"]
                       and g2["y"] < g1["y"] + g1["h"] and g2["y"] + g2["h"] > g1["y"]),
                  "新分组框压到了旧分组框")
            check((g2.get("name") or "") != (g1.get("name") or ""), f"两次分组名不该相同：{g1.get('name')} / {g2.get('name')}")
        # 在结果旁边放一个旧结果（模拟「以前生成的那一叠」正好占着卡片右边）
        old = {"id": "oldstack", "type": "asset", "x": n2["x"], "y": n2["y"],
               "w": n2["w"], "h": n2["h"]}
        projlib.add_node(pid, "generated/adhoc__x__20261227-020000_0", x=old["x"], y=old["y"],
                         w=old["w"], h=old["h"])
        out2b = gen4("20261227-020050")
        p3b = projlib.load(pid)
        n2b = next(n for n in p3b["nodes"] if n["id"] == out2b[0]["id"])
        check(not generate_once._overlaps(n2b["x"], n2b["y"], n2b["w"], n2b["h"], others2, margin=0),
              f"旧结果挡在右边时，新结果压上去了：new=({n2b['x']},{n2b['y']}) "
              f"old=({n2['x']},{n2['y']})")
        check(n2b["x"] > n2["x"] and abs(n2b["y"] - n2["y"]) < 1.0,
              f"新结果应横向排在旧结果右边同一行：new=({n2b['x']},{n2b['y']}) old=({n2['x']},{n2['y']})")
        gs2b = sorted([n for n in projlib.load(pid)["nodes"] if (n.get("type") or "") == "group"],
                      key=lambda n: (n["y"], n["x"]))
        check(len(gs2b) == len(gs2) + 1, f"再生成一次应再多一个分组：{len(gs2)} → {len(gs2b)}")

        # 再生成一次 → 再往右排（不压住前面的组）
        out3 = gen4("20261227-020100")
        p4 = projlib.load(pid)
        n3 = next(n for n in p4["nodes"] if n["id"] == out3[0]["id"])
        others = [n for n in p4["nodes"] if n["id"] != n3["id"]]
        check(not generate_once._overlaps(n3["x"], n3["y"], n3["w"], n3["h"], others, margin=0),
              f"第三组压到了已有节点：({n3['x']},{n3['y']})")
        check(n3["x"] > n2b["x"] and abs(n3["y"] - n2b["y"]) < 1.0,
              f"第三组应横向排在第二组右边：{n3['x']} vs {n2b['x']}")
        gs3 = [n for n in p4["nodes"] if (n.get("type") or "") == "group"]
        check(len(gs3) == len(gs2b) + 1, f"第三次生成应再起一个分组（{len(gs2b)} → {len(gs2b) + 1}），实际 {len(gs3)}")

        # 一列被占满（一个很长的挡路节点）→ 换到右边新的一列
        blocker = {"id": "blk", "type": "asset", "x": 400, "y": 0, "w": 220, "h": 99999}
        bx, by = generate_once._place_beside_card(
            [blocker], {"x": 0, "y": 0, "w": 360, "h": 250}, 220, 330)
        check(bx is not None and bx >= 400 + 220 + 30, f"整列被挡时应换到右边一列：{bx}")
        check(by == 0, f"新列应从卡片顶部开始：{by}")

        # 分组框不算障碍（结果可以落在分组范围里）
        grp = {"id": "grp", "type": "group", "x": 400, "y": 0, "w": 800, "h": 800}
        gx, gy = generate_once._place_beside_card([grp], {"x": 0, "y": 0, "w": 360, "h": 250}, 220, 330)
        check((gx, gy) == (400.0, 0.0), f"分组不该被当成挡路：{(gx, gy)}")

        # 没有卡片 → 老行为（free_spot）
        out4 = generate_once._add_to_canvas(
            str(tmp), pid,
            [str((store.GEN_DIR / "adhoc__x__20261227-020000_0.png").relative_to(tmp)).replace("\\", "/")],
            stage="draft", birth=birth, gen_node_id="", size_hint=(72, 108))
        check(len(out4) == 1, f"没有卡片时也要能加进画布：{out4}")
    finally:
        cfg.SETTINGS, store.ROOT, store.LIB_DIR, store.GEN_DIR, store.THUMB_DIR, projlib.DATA = old
        shutil.rmtree(tmp, ignore_errors=True)

    if FAILS:
        print(f"FAIL 结果叠 {len(FAILS)} 处：")
        for f in FAILS:
            print("  ✗ " + f)
        return 1
    print("PASS 结果叠：一次 4 张只占 1 个节点 / 单张老样子 / stackFiles / 整叠缩略图 / "
          "stackSet 换首图 / 越界报错 / 删节点素材还在 / 新结果排在旧结果下面不压住 / "
          "整列被挡换右边一列 / 分组不算障碍")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
