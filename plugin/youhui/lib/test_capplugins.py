"""
能力插件（画布功能插件卡片）+「角色待机」准备阶段 的自测。

不联网、不花钱：拆层请求用 monkeypatch 截住 payload；真实调用另行记录。
跑法：python -X utf8 plugin/youhui/lib/test_capplugins.py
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
import idle_kit                 # noqa: E402
import capplugins               # noqa: E402

FAILS: list[str] = []


def check(cond, msg):
    if not cond:
        FAILS.append(msg)


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="youhui-cap-"))
    old = (store.ROOT, store.LIB_DIR, store.GEN_DIR, store.THUMB_DIR, projlib.DATA)
    try:
        store.ROOT = tmp
        store.LIB_DIR = tmp / "assets" / "library"
        store.GEN_DIR = tmp / "assets" / "generated"
        store.THUMB_DIR = tmp / "assets" / "thumbs"
        projlib.DATA = tmp / "data" / "projects"
        for d in (store.LIB_DIR, store.GEN_DIR, store.THUMB_DIR, projlib.DATA):
            d.mkdir(parents=True, exist_ok=True)
        # 假的供应商标识（不发网络；只让 resolve_base / resolve_key 有值）
        (tmp / "config").mkdir(parents=True, exist_ok=True)
        (tmp / "config" / "settings.json").write_text(json.dumps({
            "active": "apimart", "mock": False,
            "providers": {"apimart": {"base": "https://api.example.com/v1",
                                      "key": "fake-key-not-real", "kind": "async-task"}},
        }), encoding="utf-8")
        root = str(tmp)
        call = lambda **kw: studio.dispatch(dict(project_root=root, **kw))   # noqa: E731

        # ---- 1. capList：两条内置能力插件，默认都开 ----
        r = call(op="capList")
        caps = {c["id"]: c for c in r.get("caps") or []}
        check(r.get("ok") and list(caps) == ["idle", "psd_edit", "split"], f"capList 不对：{list(caps)}")
        check(caps.get("psd_edit", {}).get("enabled") is True and caps.get("psd_edit", {}).get("op") == "", "psd_edit 应默认开启且没有工作台 op")
        check(all(c["enabled"] for c in caps.values()), "默认应该都开着")
        check(caps.get("idle", {}).get("title") == "角色待机", "idle 的标题不对")
        check("PSD" in caps.get("idle", {}).get("hint", ""), "idle hint 应该说明交付物")

        # ---- 2. nodeTypes：op 带 enabled；idle 的参数声明齐全 ----
        nt = call(op="nodeTypes")
        wb = next(t for t in nt["types"] if t["id"] == "workbench")
        ops = {o["id"]: o for o in wb["ops"]}
        check("idle" in ops and "split" in ops, f"workbench ops 不对：{list(ops)}")
        check(ops["idle"]["enabled"] is True, "idle 应该 enabled")
        ip = {p["key"]: p for p in ops["idle"]["params"]}
        check(set(ip) == {"model", "preset"}, f"idle 参数不对：{list(ip)}")
        check(ip["preset"]["label"] == "制作流程" and ip["preset"]["default"] == "gameart-full",
              f"idle 的制作流程（ye Skill 预设）参数不对：{ip.get('preset')}")
        pv = {o["value"] for o in ip["preset"].get("options") or []}
        check({"gameart-full", "gameart-split"} <= pv, f"制作流程选项不对：{pv}")
        check("神" not in str(ip["preset"].get("hint", "")) and "gameart-spine-split" in str(ip["preset"].get("hint", "")),
              "制作流程 hint 应说明 ye Skill")
        check(ops["idle"]["needs"] == 1, "idle 需要 1 张输入")
        check(ops["idle"]["run"] == "开始制作", "idle 的运行按钮文字")

        # ---- 3. 加一张 idle 卡片，连图，关掉插件 → 运行/加节点都被拒 ----
        pid = call(op="projectNew", name="cap-test")["project"]["id"]
        card = call(op="nodeAdd", pid=pid, type="workbench", params={"op": "idle"})
        check(card.get("ok"), f"加 idle 卡片失败：{card.get('error')}")
        cid = (card.get("node") or {}).get("id")
        p = (card.get("node") or {}).get("params") or {}
        check(p.get("op") == "idle" and p.get("preset") == "gameart-full", f"默认参数没落上：{p}")

        # 造一张小图当素材 → 加 asset 节点 → 连线
        from PIL import Image
        src = tmp / "src.png"
        Image.new("RGBA", (64, 96), (120, 140, 160, 255)).save(src)
        lib = tmp / "assets" / "library" / "char.png"
        lib.write_bytes(src.read_bytes())
        an = call(op="nodeAdd", pid=pid, type="asset", asset_id="imported/char")
        # ↑ asset 节点可能走别的 op；用项目文件直接加更稳
        if not an.get("ok"):
            node = projlib.add_node(pid, "imported/char")
        else:
            node = an.get("node")
        check(bool(node), f"加素材节点失败：{an}")
        ed = call(op="edgeAdd", pid=pid, frm=node["id"], to=cid)
        check(ed.get("ok"), f"连线失败：{ed}")
        proj = projlib.load(pid)
        cnode = next(n for n in proj["nodes"] if n["id"] == cid)
        # 把 id 记成 imported/char（store.scan 用 url 找 assetId）
        aid = node.get("assetId") or "imported/char"
        check(bool(call(op="idlePrep", pid=pid, node_id=cid).get("ok")),
              f"idlePrep 应成功：{call(op='idlePrep', pid=pid, node_id=cid)}")

        # 关掉 idle
        r = call(op="capSetEnabled", id="idle", enabled=False)
        check(r.get("ok") and r.get("enabled") is False, f"关闭 idle 失败：{r}")
        caps2 = {c["id"]: c["enabled"] for c in r.get("caps") or []}
        check(caps2.get("idle") is False and caps2.get("split") is True, f"开关状态不对：{caps2}")
        nt2 = call(op="nodeTypes")
        wb2 = next(t for t in nt2["types"] if t["id"] == "workbench")
        ops2 = {o["id"]: o["enabled"] for o in wb2["ops"]}
        check(ops2.get("idle") is False and ops2.get("split") is True, f"nodeTypes 的 enabled 不对：{ops2}")
        a2 = call(op="nodeAdd", pid=pid, type="workbench", params={"op": "idle"})
        check(a2.get("ok") is False and "已关闭" in a2.get("error", ""), f"关掉后应拒绝加 idle 卡片：{a2}")
        p2 = call(op="idlePrep", pid=pid, node_id=cid)
        check(p2.get("ok") is False and p2.get("idle") is True and "已关闭" in p2.get("error", ""),
              f"关掉后 idlePrep 应拒绝并带 idle 标记：{p2}")
        w2 = call(op="workbenchRun", pid=pid, node_id=cid)
        check(w2.get("ok") is False and "已关闭" in w2.get("error", ""), f"关掉后 workbenchRun 应拒绝：{w2}")
        # 开关落盘
        disk = json.loads((tmp / "data" / "capabilities.json").read_text(encoding="utf-8"))
        check("idle" in (disk.get("disabled") or []), f"开关没落盘：{disk}")
        # 打开回来
        r = call(op="capSetEnabled", id="idle", enabled=True)
        check(r.get("ok") and r["caps"][0]["enabled"] is True, "重新打开 idle 失败")
        check(call(op="capSetEnabled", id="nope", enabled=True).get("ok") is False, "未知插件应报错")

        # ---- 4. idlePrep 的参数解析 ----
        r = call(op="idlePrep", pid=pid, node_id=cid)
        check(r.get("ok") and r.get("input"), f"idlePrep 失败：{r}")
        check(r.get("layers") == ["后披风", "双腿与脚", "前裳垂布", "左臂", "法杖与纸符", "右臂", "前斗篷躯干", "头部"],
              f"层名解析不对：{r.get('layers')}")
        check(r.get("mode") == "extract", f"应该走逐层抠补模式：{r.get('mode')}")
        check(r.get("resolution") == "1K" and r.get("model") == "nano-banana-3-ext",
              f"档位/模型不对：{r}")
        check(r.get("idle") is True, "idlePrep 要带 idle 标记")
        # 改参数：中文逗号、超过 6 层截断、非法档位回 1K
        call(op="nodeParams", pid=pid, node_id=cid,
             params={"layers": "腿，躯干，左臂，右臂，武器，头，尾巴", "quality": "8K"})
        r = call(op="idlePrep", pid=pid, node_id=cid)
        check(len(r.get("layers") or []) == 7, f"7 个层名应都保留：{r.get('layers')}")
        check(r.get("resolution") == "1K", "非法档位应回落 1K")
        # 模型可选（不是写死）：nodeParams 里写 pid|model → idlePrep 原样带回
        call(op="nodeParams", pid=pid, node_id=cid, params={"model": "volcengine|seedream-test"})
        r = call(op="idlePrep", pid=pid, node_id=cid)
        check(r.get("provider") == "volcengine" and r.get("model") == "seedream-test",
              f"idlePrep 没用上选的模型：{r.get('provider')}/{r.get('model')}")
        # 识图规划给的「每层描述」随卡片保存 → idlePrep 带出来 → 抠补提示词用上
        call(op="nodeParams", pid=pid, node_id=cid, params={"planNotes": json.dumps({"头部": "stone ogre with a blue-black hood"}, ensure_ascii=False)})
        r = call(op="idlePrep", pid=pid, node_id=cid)
        check((r.get("plan_notes") or {}).get("头部", "").startswith("stone ogre"),
              f"idlePrep 没带出 planNotes：{r.get('plan_notes')}")
        # 画风补充会进每层的提示词
        call(op="nodeParams", pid=pid, node_id=cid, params={"style": "粗描线赛璐璐平涂"})
        check(call(op="idlePrep", pid=pid, node_id=cid).get("style") == "粗描线赛璐璐平涂", "画风补充没传出来")
        pr_st = idle_kit.build_layer_prompt("arm_r", "右臂", "粗描线赛璐璐平涂")
        check("STYLE NOTE" in pr_st and "粗描线赛璐璐平涂" in pr_st, "画风补充没进提示词")
        check("STYLE NOTE" not in idle_kit.build_layer_prompt("arm_r", "右臂"), "没填画风不该有 STYLE NOTE")
        call(op="nodeParams", pid=pid, node_id=cid, params={"model": "", "style": ""})
        # 非 idle 卡片 → idle:false（index.js 据此走短操作）
        sp = call(op="nodeAdd", pid=pid, type="workbench", params={"op": "split"})
        r = call(op="idlePrep", pid=pid, node_id=sp["node"]["id"])
        check(r.get("ok") is False and r.get("idle") is False, f"split 卡不该被当 idle：{r}")

        # ---- 5. 拆层请求 payload（不联网）----
        seen = {}

        def fake_post(url, body, key, **kw):
            seen["url"] = url
            seen["body"] = body
            return {"code": 200, "data": [{"status": "submitted", "task_id": "task_T1"}]}

        real_post = idle_kit._bootstrap
        # _bootstrap 里 import genlib，再 monkeypatch genlib._post_json
        import genlib
        real = genlib._post_json
        try:
            genlib._post_json = fake_post
            tid, raw = idle_kit.submit_decompose(
                root, lib, idle_kit.build_prompt(["双腿与脚", "躯干"]), resolution="1K")
            check(tid == "task_T1", f"task_id 解析不对：{tid}")
            b = seen.get("body") or {}
            check(str(seen.get("url", "")).endswith("/images/generations"), f"端点不对：{seen.get('url')}")
            check(b.get("model") == "nano-banana-3-ext", f"model 不对：{b.get('model')}")
            check(b.get("layer_decomposition") is True, f"没开 layer_decomposition：{b.get('layer_decomposition')}")
            check(isinstance(b.get("image_urls"), list) and len(b["image_urls"]) == 1
                  and str(b["image_urls"][0]).startswith("data:image/"), "参考图没带 data URI")
            check(b.get("resolution") == "1K" and b.get("aspect_ratio") == "auto",
                  f"档位/比例不对：{b.get('resolution')}, {b.get('aspect_ratio')}")
            check("prompt" in b and "双腿与脚" in b["prompt"] and "从下到上" in b["prompt"],
                  f"拆层提示词不对：{str(b.get('prompt'))[:80]}")
            check("size" not in b, "ext 不该带像素 size")
        finally:
            genlib._post_json = real

        # ---- 5b. 逐层抠补（extract）：submit_edit 的 payload 与提示词 ----
        seen2 = {}

        def fake_post2(url, body, key, **kw):
            seen2["url"] = url
            seen2["body"] = body
            return {"code": 200, "data": [{"status": "submitted", "task_id": "task_E1"}]}

        import genlib as g3
        real_post2 = g3._post_json
        try:
            g3._post_json = fake_post2
            tid2, raw2 = idle_kit.submit_edit(root, lib,
                                               idle_kit.build_layer_prompt("arm_r", "右臂"),
                                               resolution="1K")
            b2 = seen2.get("body") or {}
            check(tid2 == "task_E1", f"submit_edit 的 task_id 不对：{tid2}")
            check(str(seen2.get("url", "")).endswith("/images/generations"), "extract 端点不对")
            check(b2.get("model") == "nano-banana-3-ext", "extract model 不对")
            check(b2.get("background") == "transparent" and b2.get("output_format") == "png",
                  f"extract 应该要透明 PNG：{b2.get('background')}/{b2.get('output_format')}")
            check(b2.get("aspect_ratio") == "auto" and b2.get("resolution") == "1K",
                  f"extract 比例/档位不对：{b2.get('aspect_ratio')}")
            check("layer_decomposition" not in b2, "extract 不该带 layer_decomposition")
            check(isinstance(b2.get("image_urls"), list) and len(b2["image_urls"]) == 1
                  and str(b2["image_urls"][0]).startswith("data:image/"), "extract 参考图没带 data URI")
            pr2 = b2.get("prompt") or ""
            check("KEEP AND LOCK" in pr2 and "REMOVE COMPLETELY" in pr2 and "hidden" in pr2.lower(),
                  "extract 提示词缺少 保留/移除/补全 三段")
            check("viewer's right" in pr2.lower(), "arm_r 提示词应说明是画面右臂")
            # 2026-12-27 深夜：逐层模板不能再写死上一个角色的长相（骷髅面具/斗笠/蓝灰细臂…) ——
            # 否则换一张图（背巨石的壮汉）会被要求去抠旧角色的部件，抠错/比例乱。
            check("straw hat" not in pr2.lower() and "bracer" not in pr2.lower(),
                  "arm_r 提示词还写死了旧角色的细节")
            ph = idle_kit.build_layer_prompt("head", "头部")
            check("skull mask" not in ph.lower() and "straw hat" not in ph.lower(),
                  "head 提示词还写死了旧角色的骷髅面具/斗笠")
            # 识图模型给这张图的层描述（note）会进到这一层的提示词里
            prn = idle_kit.build_layer_prompt("head", "头部", note="a stone-ogre head with a blue-black hood and orange eyes")
            check("stone-ogre head with a blue-black hood" in prn and "FOR THIS CHARACTER" in prn,
                  "识图给的层描述没进提示词")
            check("FOR THIS CHARACTER" not in idle_kit.build_layer_prompt("head", "头部"),
                  "没有 note 时不该出现 FOR THIS CHARACTER")
        finally:
            g3._post_json = real_post2

        # 7 个标准层名都有各自的提示词（不是同一段套话）
        notes = idle_kit.LAYER_NOTES
        need = ("cape", "legs", "arm_l", "torso", "head", "prop", "arm_r")
        check(all(k in notes for k in need), f"LAYER_NOTES 缺层：{[k for k in need if k not in notes]}")
        ps = [idle_kit.build_layer_prompt(k) for k in need]
        check(len(set(ps)) == len(need), "7 层的提示词应该各不相同")
        check(all("OUTPUT" in p and "true transparent" in p.lower() for p in ps), "提示词要求透明输出")
        check(idle_kit.layer_name("后披风", 1) == "cape", "后披风→cape")
        check(idle_kit.layer_name("前斗篷躯干", 4) == "torso", "前斗篷躯干→torso")
        check(idle_kit.layer_name("右臂", 7) == "arm_r", "右臂→arm_r")

        # ---- 6. 提示词包含所有层名、按底到顶顺序 ----
        pr = idle_kit.build_prompt(["双腿与脚", "斗篷躯干", "法杖"])
        check(pr.index("双腿与脚") < pr.index("斗篷躯干") < pr.index("法杖"), "提示词层序不是从底到顶")
        check(pr.count("第 ") >= 4, "提示词里层数不对")
        check(idle_kit.layer_name("画面左侧手臂", 3) == "arm_l", "左臂命名")
        check(idle_kit.layer_name("法杖与纸符", 5) == "prop", "武器命名")
        check(idle_kit.build_prompt(["a"] * 9) .count("第 ") >= 2, "提示词至少包含层")

        # ---- 7. 轮询：completed 取 url、failed 报错（假 _get_json）----
        import genlib as g2
        real_get = g2._get_json
        calls2 = {"n": 0}

        def fake_get(url, key, **kw):
            calls2["n"] += 1
            if calls2["n"] == 1:
                return {"code": 200, "data": {"status": "processing", "progress": 40}}
            return {"code": 200, "data": {"status": "completed",
                    "result": {"images": [{"url": ["https://x/a.png", "https://x/b.png"]},
                                          {"url": ["https://x/c.png"]}]}}}
        try:
            g2._get_json = fake_get
            import time as _t
            real_sleep = idle_kit.time.sleep
            idle_kit.time.sleep = lambda s: None
            urls, fin = idle_kit.poll_task(root, "task_T1", deadline_sec=30)
            idle_kit.time.sleep = real_sleep
            check(urls == ["https://x/a.png", "https://x/b.png", "https://x/c.png"],
                  f"轮询结果顺序不对：{urls}")
        finally:
            g2._get_json = real_get
            idle_kit.time.sleep = real_sleep

        # ---- 8. psdOpen：连续点击同一张 PSD 只启动一次（防连点）----
        import subprocess
        import time as _tm
        psd_file = tmp / "assets" / "library" / "demo-click.psd"
        psd_file.write_bytes(b"8BPS-demo")
        fake_exe = tmp / "tools" / "photocraft" / "photocraft.exe"
        fake_exe.parent.mkdir(parents=True, exist_ok=True)
        fake_exe.write_bytes(b"fake")
        real_find = studio._find_photocraft
        real_popen = subprocess.Popen
        started = []

        class FakeProc:
            pid = 4242

        def fake_popen(args, **kw):
            started.append(args)
            return FakeProc()

        studio._find_photocraft = lambda root_: str(fake_exe)
        subprocess.Popen = fake_popen
        studio._PSD_OPEN_RECENT.clear()
        try:
            r1 = call(op="psdOpen", path="assets/library/demo-click.psd")
            r2 = call(op="psdOpen", path="assets/library/demo-click.psd")
            r3 = call(op="psdOpen", path=str(psd_file))
            check(r1.get("ok") and not r1.get("already") and r1.get("pid") == 4242,
                  f"psdOpen 第一次应该启动：{r1}")
            check(r2.get("ok") and r2.get("already") is True and r2.get("pid") == 4242,
                  f"psdOpen 连续点击应返回已在启动：{r2}")
            check(r3.get("ok") and r3.get("already") is True,
                  "同一个 PSD 的绝对路径 / 相对路径应视为同一次启动")
            check(len(started) == 1,
                  f"重复点击不应重复启动 PhotoCraft（实际启动 {len(started)} 次）")
            key = os.path.normcase(os.path.abspath(str(psd_file)))
            studio._PSD_OPEN_RECENT[key] = (
                _tm.monotonic() - studio.PSD_OPEN_DEDUPE_SECONDS - 1, 4242)
            r4 = call(op="psdOpen", path="assets/library/demo-click.psd")
            check(r4.get("ok") and not r4.get("already") and len(started) == 2,
                  "冷却时间过去后应允许重新打开 PhotoCraft")
        finally:
            studio._find_photocraft = real_find
            subprocess.Popen = real_popen
            studio._PSD_OPEN_RECENT.clear()
        def fake_get_fail(url, key, **kw):
            return {"code": 200, "data": {"status": "failed", "error": {"message": "quota"}}}
        try:
            g2._get_json = fake_get_fail
            idle_kit.time.sleep = lambda s: None
            threw = False
            try:
                idle_kit.poll_task(root, "task_T2", deadline_sec=10)
            except Exception as e:                              # noqa: BLE001
                threw = "failed" in str(e) or "失败" in str(e) or "failed" in str(e)
            check(threw, "failed 状态应该抛错")
        finally:
            g2._get_json = real_get
            idle_kit.time.sleep = real_sleep
    finally:
        import shutil
        store.ROOT, store.LIB_DIR, store.GEN_DIR, store.THUMB_DIR, projlib.DATA = old
        shutil.rmtree(tmp, ignore_errors=True)

    if FAILS:
        print(f"FAIL 能力插件 {len(FAILS)} 处：")
        for f in FAILS:
            print("  ✗", f)
        return 1
    print("PASS 能力插件：capList 默认 / nodeTypes enabled / 关掉后拒绝加与跑 / 落盘 / 重开 / "
          "idlePrep 解析 / 拆层 payload（layer_decomposition+image_urls+data URI）/ 提示词层序 / 轮询结果顺序 / "
          "psdOpen 防连点")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
