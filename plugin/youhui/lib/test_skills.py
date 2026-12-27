"""
拆层 Skill（PSD 前期可替换）自测 —— 不联网、不花钱。
跑法：python -X utf8 plugin/youhui/lib/test_skills.py

测：内置两道 Skill（逐层抠补 / 保守只抠可见）发现与读取；自定义 Skill 目录；
    skill.json 校验；模板渲染（if 块 / 占位符）；内置模板与旧内置提示词逐字一致；
    识图规划提示词随 Skill 切换；idlePrep 带 skill_id/mode（含未知回退）；nodeTypes 下拉；skillList；child 路径防穿越。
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

import projects as projlib      # noqa: E402
import store                    # noqa: E402
import studio                   # noqa: E402
import idle_kit                 # noqa: E402
import skilllib                 # noqa: E402
import idle_vision              # noqa: E402

FAILS: list[str] = []


def check(cond, msg):
    if not cond:
        FAILS.append(msg)


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="youhui-skills-"))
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

        # ---- 1. 内置 Skill ----
        ids = [s["id"] for s in skilllib.list_skills(root)]
        check("builtin-per-layer" in ids and "builtin-conservative" in ids, f"缺内置 Skill：{ids}")
        check(ids[0] == "builtin-per-layer", f"默认 Skill 应排第一：{ids}")
        a = skilllib.get_skill(root, "builtin-per-layer")
        b = skilllib.get_skill(root, "builtin-conservative")
        check(a and a["builtin"] and a["method"] == "extract", f"默认 Skill 元数据不对：{a}")
        check(b and b["builtin"] and b["method"] == "extract", f"保守 Skill 元数据不对：{b}")
        check("不补" in b["layer_prompt"] or "DO NOT FILL OR EXTEND" in b["layer_prompt"],
              "保守 Skill 应明说不要补画")
        check("COMPLETE THE HIDDEN PARTS" in a["layer_prompt"]
              and "COMPLETE THE HIDDEN PARTS" not in b["layer_prompt"],
              "逐层补全 vs 保守只抠可见 的模板应该不同")
        check("不补画" in b["description"] or "不补全" in b["description"],
              "保守 Skill 描述应说明不补画")

        # ---- 2. 内置「逐层抠补」模板渲染 == 旧内置 build_layer_prompt（逐字） ----
        for canon, label, style, note in (
            ("head", "头部", "", ""),
            ("head", "头部", "", "gray hood with orange eyes"),
            ("arm_r", "右臂", "", "the wooden-wrapped right arm"),
            ("tabard_2", "前垂布", "flat colors", "dark torn cloth"),
            ("part_01", "背负巨石", "", ""),
        ):
            got = idle_kit.build_layer_prompt_with_skill(a, canon, label, style=style, note=note)
            want = idle_kit.build_layer_prompt(canon, label, style=style, note=note)
            check(got == want, f"内置模板渲染应与旧提示词一致（{canon}）：\n{got!r}\nvs\n{want!r}")
        # 保守模板：note/style 条件块
        p_none = idle_kit.build_layer_prompt_with_skill(b, "head", "头部")
        p_all = idle_kit.build_layer_prompt_with_skill(b, "head", "头部", style="ink", note="hood")
        check("WHAT IS VISIBLE" not in p_none and "ARTIST'S STYLE NOTE" not in p_none, "无条件字段不该出现")
        check("WHAT IS VISIBLE IN THE REFERENCE IMAGE: hood" in p_all and "ink" in p_all,
              "note/style 没进保守模板")

        # ---- 3. 自定义 Skill（用户目录）+ 覆盖内置 + 校验 ----
        ud = Path(skilllib.user_dir(root))
        cdir = ud / "custom-a"
        cdir.mkdir(parents=True)
        (cdir / "skill.json").write_text(json.dumps({
            "id": "custom-a", "name": "我的拆层法", "description": "测试用",
            "method": "decompose"}), encoding="utf-8")
        (cdir / "plan.md").write_text("CUSTOM PLAN for {style}\n{{#if style}}style={style}{{/if}}", encoding="utf-8")
        (cdir / "decompose.md").write_text("CUSTOM DECOMPOSE {count}\n{layers}", encoding="utf-8")
        bad = ud / "evil"
        bad.mkdir()
        (bad / "skill.json").write_text(json.dumps({
            "id": "evil", "name": "bad", "plan_prompt": "../../secret.txt"}), encoding="utf-8")
        (ud.parent.parent / "secret.txt").write_text("TOP SECRET", encoding="utf-8")
        ids2 = [s["id"] for s in skilllib.list_skills(root)]
        check("custom-a" in ids2, f"自定义 Skill 没被发现：{ids2}")
        check("evil" not in ids2, "路径穿越的 skill.json 应被拒绝")
        ca = skilllib.get_skill(root, "custom-a")
        check(ca and ca["builtin"] is False and ca["method"] == "decompose", f"自定义 Skill 元数据不对：{ca}")
        check(skilllib.render_template(ca["plan_prompt"], {"style": ""}) == "CUSTOM PLAN for \n",
              "自定义 plan 模板渲染不对（空 style）")
        check(skilllib.render_template(ca["plan_prompt"], {"style": "ink"}) == "CUSTOM PLAN for ink\nstyle=ink",
              "自定义 plan 模板 if 块不对")
        pd = idle_kit.build_decompose_prompt_with_skill(ca, ["头", "腿"], "ink")
        check(pd == "CUSTOM DECOMPOSE 2\n1. 头\n2. 腿", f"自定义 decompose 提示词不对：{pd!r}")
        # 覆盖内置 id
        od = ud / "builtin-conservative"
        od.mkdir()
        (od / "skill.json").write_text(json.dumps({"id": "builtin-conservative", "name": "覆盖版"}), encoding="utf-8")
        (od / "layer.md").write_text("OVERRIDE {desc}", encoding="utf-8")
        cov = skilllib.get_skill(root, "builtin-conservative")
        check(cov and cov["builtin"] is False and cov["name"] == "覆盖版" and cov["layer_prompt"] == "OVERRIDE {desc}",
              f"用户同 id 应覆盖内置：{cov}")
        shutil.rmtree(od)

        # ---- 4. 识图规划提示词随 Skill 切换 ----
        pt_a = idle_vision.plan_text(a, "")
        check(pt_a == idle_vision.PLAN_PROMPT, "默认 Skill 的规划提示词应等于内置 PLAN_PROMPT")
        check("画风补充（用户写）：ink" in idle_vision.plan_text(a, "ink"), "默认 Skill 的 style 注入不对")
        pt_c = idle_vision.plan_text(ca, "ink")
        check(pt_c == "CUSTOM PLAN for ink\nstyle=ink", f"自定义 Skill 的规划提示词没被使用：{pt_c!r}")

        # ---- 5. studio：skillList / nodeTypes 下拉 / idlePrep 选择 Skill ----
        sl = call(op="skillList")
        check(sl.get("ok") and any(s["id"] == "custom-a" for s in sl.get("skills") or []),
              f"skillList 不对：{sl}")
        check(sl.get("dir_user", "").endswith(os.path.join("skills", "psd")), f"skillList dir_user 不对：{sl}")
        nt = call(op="nodeTypes")
        wb = next(t for t in nt["types"] if t["id"] == "workbench")
        ops = {o["id"]: o for o in wb["ops"]}
        ip = {p["key"]: p for p in ops["idle"]["params"]}
        # 2026-12-28：角色待机卡片改成「交给 DSH Agent 按 GameArt 原版 Skill 制作」，不再显示旧拆层 Skill 下拉
        check("preset" in ip and ip["preset"]["label"] == "制作流程", f"卡片缺制作流程（ye Skill 预设）参数：{list(ip)}")
        opts = {o["value"]: o["label"] for o in ip["preset"].get("options") or []}
        check(opts.get("gameart-full") and opts.get("gameart-split"), f"制作流程选项不对：{opts}")
        check(ip["preset"]["default"] == "gameart-full", f"制作流程默认值不对：{ip['preset']['default']}")
        check("gameart-spine-split" in str(ip["preset"].get("hint", "")), "制作流程 hint 应说明 ye Skill")

        # 建项目 + 图 + 卡片
        from PIL import Image
        pid = call(op="projectNew", name="skill-test")["project"]["id"]
        card = call(op="nodeAdd", pid=pid, type="workbench", params={"op": "idle"})
        cid = (card.get("node") or {}).get("id")
        check((card.get("node") or {}).get("params", {}).get("preset") == "gameart-full",
              f"新卡片默认 preset 没落上：{(card.get('node') or {}).get('params')}")
        Image.new("RGBA", (64, 96), (120, 140, 160, 255)).save(tmp / "src.png")
        (tmp / "assets" / "library" / "char.png").write_bytes((tmp / "src.png").read_bytes())
        an = call(op="nodeAdd", pid=pid, type="asset", asset_id="imported/char")
        node = an.get("node") if an.get("ok") else projlib.add_node(pid, "imported/char")
        check(bool(node) and call(op="edgeAdd", pid=pid, frm=node["id"], to=cid).get("ok"), "连线失败")
        r0 = call(op="idlePrep", pid=pid, node_id=cid)
        check(r0.get("ok") and r0.get("skill_id") == "builtin-per-layer" and r0.get("mode") == "extract",
              f"默认 idlePrep skill 不对：{r0}")
        r1 = call(op="nodeParams", pid=pid, node_id=cid, params={"skill": "builtin-conservative"})
        check(r1.get("ok"), f"改 skill 参数失败：{r1}")
        r2 = call(op="idlePrep", pid=pid, node_id=cid)
        check(r2.get("ok") and r2.get("skill_id") == "builtin-conservative" and r2.get("mode") == "extract",
              f"切到保守 Skill 后 idlePrep 不对：{r2}")
        r3 = call(op="nodeParams", pid=pid, node_id=cid, params={"skill": "custom-a"})
        r4 = call(op="idlePrep", pid=pid, node_id=cid)
        check(r4.get("ok") and r4.get("skill_id") == "custom-a" and r4.get("mode") == "decompose",
              f"自定义 decompose Skill 应把 mode 变成 decompose：{r4}")
        call(op="nodeParams", pid=pid, node_id=cid, params={"skill": "nope"})
        r5 = call(op="idlePrep", pid=pid, node_id=cid)
        check(r5.get("ok") and r5.get("skill_id") == "builtin-per-layer" and "nope" in r5.get("skill_warning", ""),
              f"未知 Skill 应回退内置并提示：{r5}")

        # ---- 6. idle_once 用所选 Skill 的模板（mock 模式，不联网） ----
        import subprocess
        out_dir = tmp / "outputs" / "idle" / "skill-mock"
        payload = {"project_root": root, "input": str(tmp / "src.png"),
                   "layers": ["头部", "前裳垂布", "前垂布"], "mode": "extract", "mock": True,
                   "skill_id": "builtin-conservative", "out_dir": str(out_dir)}
        p = subprocess.run([sys.executable, "-X", "utf8", HERE + "/idle_once.py"],
                           input=json.dumps(payload, ensure_ascii=False), capture_output=True,
                           text=True, encoding="utf-8", errors="replace", timeout=180)
        last = (p.stdout or "").strip().splitlines()[-1:] or [""]
        try:
            got = json.loads(last[0])
        except Exception:
            got = {}
        check(got.get("ok") is True, f"idle_once mock 跑失败：{last[0][:300]} {p.stderr[-300:]}")
        if got.get("ok"):
            m = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
            check((m.get("skill") or {}).get("id") == "builtin-conservative", f"manifest 应记所选 skill：{m.get('skill')}")
            prs = json.loads((out_dir / "prompts.json").read_text(encoding="utf-8"))
            check("DO NOT FILL OR EXTEND" in prs.get("head", ""), "idle_once 没用保守 Skill 的模板")
            check("tabard_2" in prs and "tabard" in prs, f"重名层应拆成 tabard/tabard_2：{list(prs)}")

        # ---- 7. decompose（整图拆层）Skill：一次调用多层 → 按固定标签命名、画布统一、PSD 层序不变 ----
        dd = ud / "dec-a"
        dd.mkdir()
        (dd / "skill.json").write_text(json.dumps({
            "id": "dec-a", "name": "整图拆层测试", "method": "decompose"}), encoding="utf-8")
        (dd / "decompose.md").write_text("DECOMPOSE TEST {count}\n{layers}", encoding="utf-8")
        (dd / "plan.md").write_text("FIXED PLAN", encoding="utf-8")
        out_dir2 = tmp / "outputs" / "idle" / "dec-mock"
        payload2 = {"project_root": root, "input": str(tmp / "src.png"),
                    "layers": ["后发", "身体", "双臂与手持物", "头部", "头饰"],
                    "mode": "decompose", "mock": True,
                    "skill_id": "dec-a", "out_dir": str(out_dir2)}
        p2 = subprocess.run([sys.executable, "-X", "utf8", HERE + "/idle_once.py"],
                            input=json.dumps(payload2, ensure_ascii=False), capture_output=True,
                            text=True, encoding="utf-8", errors="replace", timeout=300)
        last2 = (p2.stdout or "").strip().splitlines()[-1:] or [""]
        try:
            got2 = json.loads(last2[0])
        except Exception:
            got2 = {}
        check(got2.get("ok") is True, f"idle_once decompose mock 跑失败：{last2[0][:300]} {p2.stderr[-300:]}")
        if got2.get("ok"):
            m2 = json.loads((out_dir2 / "manifest.json").read_text(encoding="utf-8"))
            check(m2.get("mode") == "layer_decomposition", f"decompose 模式没记对：{m2.get('mode')}")
            fg = [l["label"] for l in m2["layers"] if l["role"] == "foreground"]
            check(fg == ["后发", "身体", "双臂与手持物", "头部", "头饰"], f"前景层命名/顺序不对：{fg}")
            check(m2["layers"][0]["role"] == "background", "第 0 张应作为背景层")
            check(list(m2.get("canvas") or []) == [64, 96], f"画布应统一为原图尺寸：{m2.get('canvas')}")
            prompt_txt = (out_dir2 / "prompt.txt").read_text(encoding="utf-8")
            check("DECOMPOSE TEST 5" in prompt_txt and "1. 后发" in prompt_txt, "decompose 提示词模板没被使用")
            check((out_dir2 / "layers.psd").is_file(), "decompose 没生成 PSD")
            try:
                from psd_tools import PSDImage
                psd = PSDImage.open(str(out_dir2 / "layers.psd"))
                names2 = [l.name for l in psd.descendants()]
                check(names2 == ["后发", "身体", "双臂与手持物", "头部", "头饰"], f"PSD 层序不对：{names2}")
            except ImportError:
                pass
    finally:
        (store.ROOT, store.LIB_DIR, store.GEN_DIR, store.THUMB_DIR, projlib.DATA) = old
        shutil.rmtree(tmp, ignore_errors=True)

    if FAILS:
        print(f"FAIL 拆层 Skill {len(FAILS)} 处：")
        for f in FAILS:
            print("  ✗", f)
        return 1
    print("PASS 拆层 Skill：内置 逐层抠补/保守只抠可见；自定义目录+校验+覆盖；模板 if/占位；"
          "内置模板逐字等价旧提示词；规划提示词随 Skill 切换；nodeTypes 下拉/默认；"
          "idlePrep skill_id/mode/未知回退；idle_once mock 用所选 Skill 模板且层名去重")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
