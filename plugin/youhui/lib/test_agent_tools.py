"""
DSH Agent 工具链自测（不联网、不花钱）：
  - agentCardPrep：解析「角色待机」卡片连入的原画
  - agentAttach：把成果文件复制进素材库并挂回卡片（生成结果节点 + 连回卡片的边）
  - nb3_once.py：MOCK 模式下把参考图复制为回图（验证 stdin/stdout 与落盘）
  - idle_video.render_project：非 Godot 目录时如实失败
跑法：python -X utf8 plugin/youhui/lib/test_agent_tools.py
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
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
import generate_once            # noqa: E402

FAILS: list[str] = []


def check(cond, msg):
    if not cond:
        FAILS.append(msg)


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="youhui-agent-"))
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

        from PIL import Image
        src = tmp / "assets" / "library" / "orig.png"
        Image.new("RGBA", (80, 120), (110, 130, 150, 255)).save(src)
        pid = call(op="projectNew", name="agent-test")["project"]["id"]
        card = call(op="nodeAdd", pid=pid, type="workbench", params={"op": "idle"})
        cid = (card.get("node") or {}).get("id")
        p0 = (card.get("node") or {}).get("params") or {}
        check(p0.get("preset") == "gameart-full", f"新 idle 卡片默认 preset 不对：{p0}")
        an = call(op="nodeAdd", pid=pid, type="asset", asset_id="imported/orig")
        node = an.get("node") if an.get("ok") else projlib.add_node(pid, "imported/orig")
        check(bool(node) and call(op="edgeAdd", pid=pid, frm=node["id"], to=cid).get("ok"), "连线失败")

        # 1) agentCardPrep 解析原画
        prep = call(op="agentCardPrep", pid=pid, node_id=cid)
        check(prep.get("ok") and os.path.isfile(prep.get("abs", "")) and prep["abs"].endswith("orig.png"),
              f"agentCardPrep 不对：{prep}")

        # 2) agentAttach：成果文件进素材库 + 挂回卡片
        outdir = tmp / "output"
        outdir.mkdir()
        psd = outdir / "角色_待机.psd"
        psd.write_bytes(b"8BPS-test-bytes")
        mp4 = outdir / "preview.mp4"
        mp4.write_bytes(b"fake-mp4")
        png = outdir / "composite.png"
        Image.new("RGB", (80, 120), (200, 100, 50)).save(png)
        att = call(op="agentAttach", pid=pid, node_id=cid, files=[
            {"path": str(psd), "label": "角色 · 分层 PSD"},
            {"path": str(mp4), "label": "角色 · 预览 MP4"},
            {"path": str(png), "label": "角色 · 合成图"},
            {"path": str(outdir / "nope.png")},
        ])
        check(att.get("ok") and len(att.get("added") or []) == 3, f"agentAttach 应挂 3 项：{att}")
        check(any("nope.png" in w for w in att.get("warnings") or []), "不存在的文件应报告 warning")
        proj = projlib.load(pid)
        names = {n["id"]: n.get("name") for n in proj["nodes"]}
        check(all(names.get(a["id"]) == a["label"] for a in att.get("added") or []), "结果节点显示名没写进去")
        check(all(os.path.isfile(tmp / a["rel"]) for a in att.get("added") or []), "成果文件没复制进 assets/generated")
        check(all(any(e.get("from") == cid and e.get("to") == a["id"] for e in proj["edges"])
                  for a in att.get("added") or []), "结果节点没有连回卡片")

        # 2b) 一次挂回的全部成果自动打成一个分组；再挂一次另起一组，排在下面不重叠
        proj = projlib.load(pid)
        groups = [n for n in proj["nodes"] if (n.get("type") or "") == "group"]
        check(len(groups) == 1, f"一次挂回应自动生成 1 个分组，实际 {len(groups)}")
        g1 = groups[0] if groups else {}
        check(str(g1.get("name") or "").startswith("角色待机结果"), f"分组名不对：{g1.get('name')}")
        check((g1.get("params") or {}).get("auto") is True, f"分组应带 params.auto：{g1.get('params')}")

        def _in_group(g, n):
            cx = n["x"] + n["w"] / 2.0
            cy = n["y"] + n["h"] / 2.0
            return g["x"] <= cx <= g["x"] + g["w"] and g["y"] <= cy <= g["y"] + g["h"]

        added_nodes = [next(n for n in proj["nodes"] if n["id"] == a["id"]) for a in att["added"]]
        check(all(_in_group(g1, n) for n in added_nodes), "分组框应包住这一次的全部结果节点")
        check(any(a.get("group", {}).get("id") == g1.get("id") for a in att["added"]),
              "agentAttach 的 added 里应带 group 信息")
        act_file = tmp / "data" / "agent_activity.json"
        aa = json.loads(act_file.read_text(encoding="utf-8")) if act_file.is_file() else {}
        check(aa.get("state") == "done" and "已挂回画布" in str(aa.get("stage")),
              f"挂回后进度应标为 done：{aa}")
        act_get = call(op="agentActivity")
        check(act_get.get("ok") and (act_get.get("activity") or {}).get("state") == "done",
              f"agentActivity op 应返回 done：{act_get}")

        png2 = outdir / "v2.png"
        Image.new("RGB", (64, 96), (10, 20, 30)).save(png2)
        att2 = call(op="agentAttach", pid=pid, node_id=cid, files=[{"path": str(png2), "label": "第二版"}])
        check(att2.get("ok") and len(att2.get("added") or []) == 1, f"第二次挂回失败：{att2}")
        proj2 = projlib.load(pid)
        groups2 = sorted([n for n in proj2["nodes"] if (n.get("type") or "") == "group"],
                         key=lambda n: n["y"])
        check(len(groups2) == 2, f"第二次挂回应另起一组（共 2 组），实际 {len(groups2)}")
        if len(groups2) == 2:
            ga, gb = groups2
            check(gb["x"] >= ga["x"] + ga["w"], f"新组应在旧组右边（横向排版）：ga={ga['x']}+{ga['w']} gb={gb['x']}")
            check(abs(gb["y"] - ga["y"]) < 1.0, f"新组应与旧组同一行：ga.y={ga['y']} gb.y={gb['y']}")
            n_new = next(n for n in proj2["nodes"] if n["id"] == att2["added"][0]["id"])
            check(_in_group(gb, n_new) and not _in_group(ga, n_new), "新结果应只属于新分组")
            check((gb.get("name") or "") != (ga.get("name") or ""), "两次分组名应不同")
            check(not (gb["x"] < ga["x"] + ga["w"] and gb["x"] + gb["w"] > ga["x"]
                       and gb["y"] < ga["y"] + ga["h"] and gb["y"] + gb["h"] > ga["y"]),
                  "新分组框压到了旧分组框")

        # 2c) 一次传两个不同尺寸的文件（PSD + MP4，类似 idle_once 的挂回）：一个分组、竖直排列不重叠
        import psdpack
        from PIL import Image as _Im
        real_psd = outdir / "real.psd"
        psdpack.write_psd(real_psd, 64, 96, [("层", _Im.new("RGBA", (64, 96), (200, 100, 50, 255)))])
        r1 = "assets/generated/agent__x__real.psd"
        r2 = "assets/generated/agent__x__v.mp4"
        shutil.copy2(real_psd, tmp / r1)
        (tmp / r2).write_bytes(b"fake-mp4")
        out_pair = generate_once._add_to_canvas(
            root, pid, [r1, r2], stage="draft", gen_node_id=cid, size_hint=(64, 96),
            group_name="角色待机结果 · 12-28 01:00")
        check(len(out_pair) == 2, f"两个文件应建 2 个结果节点：{out_pair}")
        proj3 = projlib.load(pid)
        gs3 = sorted([n for n in proj3["nodes"] if (n.get("type") or "") == "group"], key=lambda n: n["y"])
        check(len(gs3) == 3, f"这一批应新增 1 个分组（共 3 组），实际 {len(gs3)}")
        if len(out_pair) == 2 and len(gs3) == 3:
            g3 = gs3[-1]
            na = next(n for n in proj3["nodes"] if n["id"] == out_pair[0]["id"])
            nb = next(n for n in proj3["nodes"] if n["id"] == out_pair[1]["id"])
            check(_in_group(g3, na) and _in_group(g3, nb), "两个结果节点都应在同一分组框内")
            check(na["y"] == nb["y"] and nb["x"] >= na["x"] + na["w"], "同一批结果应在组内横向排列（每条一列）不重叠")

        # 3) nb3_once.py MOCK：参考图复制为回图，输出一行 JSON
        out_png = tmp / "work" / "nb3_raw" / "head_raw.png"
        payload = {"project_root": root, "images": [str(src)], "prompt": "test prompt",
                   "out": str(out_png), "mock": True, "work_dir": str(tmp / "work" / "nb3_raw")}
        p = subprocess.run([sys.executable, "-X", "utf8", HERE + "/nb3_once.py"],
                           input=json.dumps(payload, ensure_ascii=False), capture_output=True,
                           text=True, encoding="utf-8", errors="replace", timeout=120)
        last = (p.stdout or "").strip().splitlines()[-1:] or [""]
        try:
            got = json.loads(last[0])
        except Exception:
            got = {}
        check(got.get("ok") is True and got.get("mock") is True and out_png.is_file()
              and out_png.read_bytes() == src.read_bytes(), f"nb3_once mock 不对：{last[0][:200]} {p.stderr[-200:]}")
        check(os.path.isfile(out_png), "nb3_once 没写出 out")
        act2 = call(op="agentActivity").get("activity") or {}
        check(act2.get("calls") == 1 and "回图完成" in str(act2.get("stage")),
              f"nb3_once 应把进度写成「第 1 次回图完成」：{act2}")

        # 4) render_project 对非 Godot 目录如实失败
        import idle_video
        rp = idle_video.render_project(str(tmp), str(tmp / "x.mp4"))
        check(rp.get("ok") is False and "project.godot" in str(rp.get("warning", "")),
              f"render_project 非工程目录应失败：{rp}")
    finally:
        (store.ROOT, store.LIB_DIR, store.GEN_DIR, store.THUMB_DIR, projlib.DATA) = old
        shutil.rmtree(tmp, ignore_errors=True)

    if FAILS:
        print(f"FAIL Agent 工具链 {len(FAILS)} 处：")
        for f in FAILS:
            print("  ✗", f)
        return 1
    print("PASS Agent 工具链：agentCardPrep 解析原画 / agentAttach 复制入库+连回卡片+报告缺件 / "
          "nb3_once mock 出图 / render_project 非工程目录如实失败")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
