#!/usr/bin/env python3
"""
示例插件 · 单次生成入口

为什么用 Python 子进程而不是在 Node 里重写：
  配方渲染、MJ 参数翻译、三个生图通道、mock 生图，这些在 src/ 里
  已经写好、跑通过、对账过。Node 重写一遍等于把验证过的东西再赌一次。

输入：stdin 一个 JSON。两种模式：

  A. 风格码（老路）
     {"project_root":"...", "recipe":"example-hero", "preset":"示例角色A",
      "slots":{...}, "params":{...}, "project":"proj-x", "stage":"draft"}

  B. 提示词 + 参考图（新路，不需要 recipe）
     {"project_root":"...", "prompt":"...", "refs":["imported/xxx"],
      "model":"gpt-image-2.5-ext", "size":"21:9", "resolution":"2k",
      "project":"proj-x", "genNode":"n123", "stage":"draft"}

  两条路都能带 refs。refs 是「参考图」，走 image_urls 进 API ——
  这是「按这张图画」唯一能进接口的口子。

输出：stdout 一个 JSON（单行）
  {"ok": true, "files": [...], "prompt": "...", "size": "...", "elapsed": 1.2}
  或 {"ok": false, "error": "..."}
"""

from __future__ import annotations

import base64
import io
import json
import os
import sys
import traceback


# ══════════════════════════════════════════════════════════════════════
# 参考图 → data URI
#
# 为什么不用公网 URL：图在本机硬盘上，没有地方托管。API 收 data: base64。
# 为什么要压：一张 1275x795 的 PNG 有 1~2MB，base64 后约 2.7MB，
# 塞进请求体既慢又可能被服务端拒。压到长边 1536 / JPEG q88，
# 通常 200~400KB —— 对「看画风」这件事完全够。
# 为什么铺白底：参考图多半带透明通道，直接转 JPEG 透明处会变黑，
# 模型会把黑色当成画面的一部分（真的会）。
# ══════════════════════════════════════════════════════════════════════
MAX_REF_SIDE = 1536


def _find_ref_file(root: str, ref: str) -> str:
    """把 assetId（generated/xxx、imported/xxx、thumb/xxx）或路径变成磁盘文件。"""
    r = str(ref or "").strip().replace("\\", "/").lstrip("/")
    if not r:
        return ""

    if os.path.isabs(r) and os.path.isfile(r):
        return r

    cand = os.path.join(root, r)
    if os.path.isfile(cand):
        return cand

    folders = {"generated": "assets/generated", "imported": "assets/library",
               "thumb": "assets/thumbs", "thumbs": "assets/thumbs",
               "library": "assets/library"}
    head, _, stem = r.partition("/")
    folder = folders.get(head)
    if folder:
        for ext in (".png", ".jpg", ".jpeg", ".webp"):
            p = os.path.join(root, folder, stem + ext)
            if os.path.isfile(p):
                return p

    # 只剩文件名：三个目录都找一遍
    base = os.path.basename(r)
    for folder in ("assets/generated", "assets/library", "assets/thumbs"):
        p = os.path.join(root, folder, base)
        if os.path.isfile(p):
            return p
        for ext in (".png", ".jpg", ".jpeg", ".webp"):
            p2 = os.path.join(root, folder, os.path.splitext(base)[0] + ext)
            if os.path.isfile(p2):
                return p2
    return ""


def _to_data_uri(path: str) -> str:
    try:
        from PIL import Image
        with Image.open(path) as im:
            im = im.convert("RGBA")
            w, h = im.size
            long_side = max(w, h)
            if long_side > MAX_REF_SIDE:
                scale = MAX_REF_SIDE / float(long_side)
                im = im.resize((max(1, int(w * scale)), max(1, int(h * scale))),
                               Image.LANCZOS)
            # 铺白底：透明处不能变黑
            bg = Image.new("RGB", im.size, (255, 255, 255))
            bg.paste(im, mask=im.split()[-1])
            buf = io.BytesIO()
            bg.save(buf, format="JPEG", quality=88, optimize=True)
        return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()
    except Exception:
        # 没有 PIL 就原样塞（能跑，只是可能偏大）
        with open(path, "rb") as fh:
            raw = fh.read()
        ext = os.path.splitext(path)[1].lower()
        mt = "image/png" if ext == ".png" else (
            "image/webp" if ext == ".webp" else "image/jpeg")
        return f"data:{mt};base64," + base64.b64encode(raw).decode()


def _refs_to_uris(root: str, refs: list) -> tuple[list, list]:
    """返回 (data URIs, 找不到的 ref 列表)。找不到的不能静默丢。"""
    uris, missing = [], []
    for ref in refs or []:
        p = _find_ref_file(root, ref)
        if not p:
            missing.append(str(ref))
            continue
        try:
            uris.append(_to_data_uri(p))
        except Exception:
            missing.append(str(ref))
    return uris, missing


def _add_to_canvas(root: str, pid: str, files: list, stage: str = "draft",
                   birth: dict | None = None,
                   gen_node_id: str = "", size_hint: tuple | None = None,
                   sizes: dict | None = None, group_name: str = "",
                   no_group: bool = False) -> list:
    """
    把刚生成/产出的文件建成画布节点，写下出生档案，并把**这一次的全部结果自动打成一个分组**
    （用户 2026-12-28：每次生成的内容自动分成一组，下次再点生成排版好同样分成另一组）。

    - 结果节点放在锚点卡片（gen_node_id）右边一列；整组框（含标题留白）作为一个整体找位置：
      已有节点和已有分组框都避开 → 同一张卡片再生成一次，新的一组落在上一组下面。
    - 分组是几何容器（节点中心在框内即属于该组），组名 = group_name 或「生成结果 · MM-DD HH:MM」；
      重名自动加 #2。
    - sizes: {相对路径: (宽, 高)} —— 一次挂多个尺寸不同的文件时逐个给尺寸提示。
    - no_group=True 可关掉自动分组（兼容旧行为/测试）。

    为什么不复用 studio.py：那个是独立进程，多一次 spawn 没意义。
    这里只要「文件路径 → assetId」这一步，复制过来更直接。

    birth: 出生信息（配方/预设/槽位/模型/参数/提示词/时间/参考图）。
    """
    try:
        import projects as projlib
        import store

        proj = projlib.load(pid)
        if not proj:
            return []

        # 重新扫盘拿到刚生成的 assetId
        by_url = {}
        for a in store.scan():
            u = (a.get("url") or "").lstrip("/")
            if u:
                by_url[u] = a.get("id")

        import time as _t
        batch = _t.strftime("b%Y%m%d-%H%M%S")

        card = None
        if gen_node_id:
            card = next((n for n in proj.get("nodes") or []
                         if n.get("id") == gen_node_id), None)

        resolved = []
        for fp in files:
            rel = str(fp).replace("\\", "/").lstrip("/")
            aid = by_url.get(rel)
            if aid:
                resolved.append((rel, aid))
        if not resolved:
            return []

        # ══ 一次出多张图 → 只放**一个「结果叠」节点** ══
        # 存法：还是一个 asset 节点（type=asset，kind=image）—— 不用加节点类型，差异放数据（ADR-0009）：
        #   node.assetId = 首图；node.params.stack = 全部 assetId；node.params.active = 首图下标
        try:
            from pathlib import Path as _Path
            only_images = all(store.media_of(_Path(os.path.join(root, rel))) == "image"
                              for rel, _ in resolved)
        except Exception:                                          # noqa: BLE001
            only_images = False
        is_stack = len(resolved) > 1 and only_images

        def _dims(sh):
            w, h = 200.0, 200.0
            try:
                if sh and len(sh) == 2 and float(sh[1]) > 0:
                    asp = float(sh[0]) / float(sh[1])
                    w = 220.0
                    h = max(60.0, round(w / asp, 1))
            except Exception:                                      # noqa: BLE001
                pass
            return w, h

        specs = []
        if is_stack:
            w, h = _dims(size_hint)
            specs.append({"rel": resolved[0][0], "aid": resolved[0][1], "w": w, "h": h,
                          "stack": [aid for _, aid in resolved]})
        else:
            for rel, aid in resolved:
                sh = None
                if isinstance(sizes, dict):
                    sh = sizes.get(rel) or sizes.get(os.path.basename(rel))
                if not sh:
                    sh = size_hint
                w, h = _dims(sh)
                specs.append({"rel": rel, "aid": aid, "w": w, "h": h})

        # ══ 自动分组：整组框作为一个整体找位置（已有节点 + 已有分组框都避开）══
        SIDE, TOP, BOTTOM, ROW_GAP = 28.0, 44.0, 28.0, 24.0
        do_group = (not no_group) and bool(specs)
        group_box = None
        if do_group:
            # 横向排版：这次的全部结果并排成一行（每条一列），组框宽 = 各列宽之和 + 间距
            COL_GAP = 24.0
            gw = (SIDE * 2 + sum(s["w"] for s in specs)
                  + COL_GAP * (len(specs) - 1))
            gh = TOP + max(s["h"] for s in specs) + BOTTOM
            gx = gy = None
            if card:
                gx, gy = projlib.place_group_beside(
                    proj.get("nodes") or [], card, gw, gh,
                    left_pad=SIDE, top_pad=TOP, gap=40.0, row_gap=ROW_GAP)
            if gx is None:
                gx, gy = projlib.free_spot(proj, gw, gh)
            cx = gx + SIDE
            for s in specs:
                s["x"] = round(cx, 1)
                s["y"] = round(gy + TOP, 1)
                cx += s["w"] + COL_GAP
            group_box = {"x": round(gx, 1), "y": round(gy, 1),
                         "w": round(gw, 1), "h": round(gh, 1)}
        else:
            for s in specs:
                x = y = None
                if card:
                    x, y = _place_beside_card(proj.get("nodes") or [], card, s["w"], s["h"])
                    if x is None:
                        x, y = projlib.free_spot(proj, s["w"], s["h"])
                s["x"], s["y"] = x, y

        out = []
        for s in specs:
            arc = None
            try:
                import archive as arcmod
                arc = arcmod.normalize(birth)
                arc["birth"]["batch"] = batch
            except Exception:                                      # noqa: BLE001
                arc = None
            extra = None
            if s.get("stack"):
                ids = s["stack"]
                extra = {"params": {"stack": ids, "active": 0, "count": len(ids)}}
            node = projlib.add_node(pid, s["aid"], x=s["x"], y=s["y"], w=s["w"], h=s["h"],
                                    stage=stage if stage in projlib.STAGE_IDS else "draft",
                                    archive=arc, extra=extra)
            if not node:
                continue
            if card:
                projlib.add_edge(pid, card["id"], node["id"])
            e = {"id": node["id"], "assetId": node["assetId"], "file": s["rel"],
                 "stage": node["stage"], "x": node["x"], "y": node["y"],
                 "w": node["w"], "h": node["h"], "batch": batch}
            if s.get("stack"):
                e.update({"count": len(s["stack"]), "files": [r for r, _ in resolved],
                          "stack": True})
            out.append(e)

        # 整组框（最后加，节点已在盘上）
        if do_group and out and group_box:
            try:
                base = str(group_name or "").strip() or ("生成结果 · " + _t.strftime("%m-%d %H:%M"))
                proj2 = projlib.load(pid) or proj
                existing = {str(n.get("name") or "") for n in (proj2.get("nodes") or [])
                            if (n.get("type") or "") == "group"}
                nm = base
                k = 2
                while nm in existing:
                    nm = f"{base} #{k}"
                    k += 1
                grp = projlib.add_typed_node(
                    pid, "group", params={"auto": True, "role": "results"},
                    x=group_box["x"], y=group_box["y"], w=group_box["w"], h=group_box["h"],
                    stage=stage if stage in projlib.STAGE_IDS else "draft", name=nm)
                if grp:
                    for e in out:
                        e["group"] = {"id": grp["id"], "name": nm}
            except Exception:                                      # noqa: BLE001
                pass
        return out
    except Exception:
        return []

def _overlaps(x, y, w, h, nodes, margin=12.0):
    """薄壳：真正的实现在 projects.overlaps（studio 的拆图结果也用同一套摆放）。"""
    import projects as projlib
    return projlib.overlaps(nodes, x, y, w, h, margin=margin)


def _place_beside_card(nodes, card, w, h, gap=40.0, row_gap=24.0):
    """薄壳：真正的实现在 projects.place_beside。"""
    import projects as projlib
    return projlib.place_beside(nodes, card, w, h, gap=gap, row_gap=row_gap)




def main() -> int:
    try:
        raw = sys.stdin.read()
        req = json.loads(raw or "{}")
    except Exception as e:
        print(json.dumps({"ok": False, "error": f"请求不是合法 JSON: {e}"},
                         ensure_ascii=False))
        return 0

    root = req.get("project_root") or ""
    if not root or not os.path.isdir(root):
        print(json.dumps({"ok": False, "error": f"项目目录不存在: {root}"},
                         ensure_ascii=False))
        return 0

    # 业务代码从插件自己这里找（开发=仓库 src，npm=lib/py），
    # 并把 config/store/projects/genlib 的路径常量绑到数据根 root。
    # 以前是 `<root>/src` —— 数据根一换（自定义存储位置）就 import 不到，
    # 生成这一步就废了。
    try:
        import studio
        studio._bootstrap(root)
    except Exception as e:                                    # noqa: BLE001
        print(json.dumps({"ok": False,
                          "error": f"加载业务代码失败: {type(e).__name__}: {e}",
                          "traceback": traceback.format_exc()[-800:]},
                         ensure_ascii=False))
        return 0

    # mock 开关：环境变量传入，config.py 会读。
    #
    # 三种语义必须分清（踩过一次坑）：
    #   请求里没有 mock   → 跟随设置页的 MOCK 开关
    #   请求里 mock=true  → 强制 mock（自测用）
    #   请求里 mock=false → 强制真跑（真出图用）
    # 之前 false 是「删掉环境变量」，结果设置页 MOCK 开着时，
    # 明确说"这次要真跑"也会被静默改成 mock —— 用户会以为生成了、其实没有。
    if req.get("mock") is not None:
        os.environ["YOUHUI_MOCK"] = "1" if req.get("mock") else "0"
    else:
        os.environ.pop("YOUHUI_MOCK", None)

    try:
        import config as cfg
        import genlib
        from pathlib import Path

        raw_prompt = str(req.get("prompt") or "").strip()
        recipe_id = str(req.get("recipe") or "").strip()
        preset = ""
        merged_slots: dict = {}
        slots_base: dict = {}
        params: dict = {}

        # ---- 模式 A：风格码 ----
        if recipe_id:
            from recipe import load_recipe, render_prompt

            path = Path(root) / "recipes" / f"{recipe_id}.yaml"
            if not path.exists():
                avail = sorted(p.stem for p in (Path(root) / "recipes").glob("*.yaml"))
                print(json.dumps({"ok": False,
                                  "error": f"没有配方 {recipe_id}",
                                  "available": avail}, ensure_ascii=False))
                return 0

            recipe = load_recipe(path)
            presets = sorted(recipe.get("presets") or {})
            preset = str(req.get("preset") or (presets[0] if presets else ""))
            if preset not in (recipe.get("presets") or {}):
                preset = presets[0] if presets else ""

            # 合并：预设默认 ← 请求里的 slots
            # base 必须在这里存一份 —— 下面会把 merged 写回 recipe["presets"][preset]，
            # 之后再去读 recipe 里的原值就永远等于 merged，算不出"改了什么"。
            base_slots = dict(recipe.get("presets", {}).get(preset) or {})
            slots_base = dict(base_slots)
            merged_slots = dict(base_slots)
            for k, v in (req.get("slots") or {}).items():
                if k in (recipe.get("slots") or {}) and v not in (None, ""):
                    merged_slots[str(k)] = str(v)
            if preset:
                recipe["presets"][preset] = merged_slots

            params = dict(recipe.get("model", {}).get("params") or {})
            for k, v in (req.get("params") or {}).items():
                if v not in (None, ""):
                    params[str(k)] = str(v)
            recipe.setdefault("model", {})["params"] = params

            raw_prompt = render_prompt(recipe, preset)

        # ---- 模式 B：直接给提示词 ----
        elif not raw_prompt:
            print(json.dumps({"ok": False,
                              "error": "要么给 recipe（风格码），要么给 prompt（提示词）"},
                             ensure_ascii=False))
            return 0

        # 请求里直接给的参数（两种模式都能覆盖）
        for k, v in (req.get("params") or {}).items():
            if v not in (None, ""):
                params[str(k)] = str(v)

        data = cfg.load()
        pid_provider = str(req.get("provider") or "").strip() or data["active"]
        slot = data["providers"].get(pid_provider, {})
        # 这次要出什么：图片 / 视频 / 音频。卡片上选的那个，优先于按模型名猜。
        kind = str(req.get("kind") or "image").strip().lower()
        if kind not in ("image", "video", "audio"):
            kind = "image"

        # 「跟随设置」跟到哪：**这一类**里第一个勾选的模型。
        # （图片还是老规矩：先看供应商的默认模型，没配再取勾选的第一个。）
        model = str(req.get("model") or "").strip()
        if not model:
            if kind == "image":
                model = str(slot.get("model") or "").strip()
            model = model or cfg.default_of_kind(pid_provider, kind)
        if not model:
            label = cfg.KIND_LABEL.get(kind, kind)
            print(json.dumps({
                "ok": False,
                "error": f"这次要出{label}，但还没选{label}模型",
                "hint": "设置 → 生图供应商 →「拉取模型」，勾一只"
                        f"{label}模型；或者在卡片上直接选。",
            }, ensure_ascii=False))
            return 0

        # 类型对不上就当场拦住，别等接口回一句看不懂的 400。
        # 分类是用户在设置页确认过的那份（ADR-0010），所以措辞要指向"去改分类或换模型"。
        model_kind = cfg.model_kind(pid_provider, model)
        allowed = {"image": ("image", "unknown"),
                   "video": ("video", "image", "unknown"),
                   "audio": ("audio", "video", "unknown")}[kind]
        if model_kind not in allowed:
            print(json.dumps({
                "ok": False,
                "error": f"这次要出{cfg.KIND_LABEL.get(kind, kind)}，"
                         f"但「{model}」被标成"
                         f"{cfg.KIND_LABEL.get(model_kind, model_kind)}模型",
                "hint": "设置 → 生图供应商 → 选中这家 →「拉取模型」，"
                        f"把它的分类改对，或者换一个{cfg.KIND_LABEL.get(kind, kind)}模型；"
                        "也可以改卡片上的类型。",
            }, ensure_ascii=False))
            return 0

        # 尺寸：给的是比例就用比例（APIMart 直接收 21:9 这种），否则按像素换算
        size = str(req.get("size") or "").strip()
        if not size:
            ar = params.get("ar", "")
            size = cfg.size_for_ar(pid_provider, ar, slot.get("size", "")) if ar \
                else slot.get("size")

        # 视频/音频的"尺寸"不是像素：
        #   视频这家收比例（16:9 / adaptive），空着就自适应；
        #   音频根本没有尺寸 —— 把 1024x1024 发过去只会换来一句看不懂的 400。
        if kind == "video" and not size:
            size = "adaptive"
        elif kind == "audio":
            size = ""

        # 参考图
        refs = req.get("refs") or []
        if isinstance(refs, str):
            refs = [refs]
        image_urls, ref_missing = _refs_to_uris(root, refs)
        if refs and not image_urls:
            print(json.dumps({
                "ok": False,
                "error": "参考图一个都没找到，不敢瞎画",
                "detail": f"这些 ref 找不到文件：{ref_missing}",
            }, ensure_ascii=False))
            return 0

        extra = {}
        for k in ("resolution", "quality", "watermark", "seed", "version", "duration"):
            if req.get(k) not in (None, ""):
                extra[k] = str(req[k])

        # 分辨率：图片档位必须**大写**（1K/2K/4K，小写会被判非法，报错只说"参数不对"）；
        # 视频档位反过来是**小写**（480p/720p/1080p/4k）。两套不能混。
        res_raw = str(extra.get("resolution") or "").strip()
        if kind == "video":
            if res_raw:
                extra["resolution"] = res_raw.lower()
            else:
                extra.pop("resolution", None)
        else:
            res_tier = res_raw.upper()
            if res_tier and res_tier in ("1K", "2K", "4K"):
                extra["resolution"] = res_tier
            else:
                extra.pop("resolution", None)

        # 一次出几张：卡片上可以选，默认 1。gpt-image 系列上限 4。
        try:
            n_img = max(1, min(4, int(req.get("n") or 1)))
        except (TypeError, ValueError):
            n_img = 1

        res = genlib.generate(pid_provider, model, raw_prompt, size, n_img,
                              recipe=recipe_id, preset=preset, options=params,
                              image_urls=image_urls, extra=extra, kind=kind)

        rec = res.get("record") or {}
        files = res.get("files") or []

        # ---- 自动进画布 ----
        added = []
        project_id = (req.get("project") or "").strip()
        if project_id and files:
            birth = None
            try:
                import archive as arcmod
                # slots 只记「和预设不同」的那些 —— 这才是这次真正改了什么
                changed = {k: v for k, v in merged_slots.items()
                           if str(v) != str(slots_base.get(k, ""))}
                birth = arcmod.with_birth(
                    recipe=recipe_id, preset=preset,
                    slots=changed,
                    refs=refs,
                    model=model, params=params,
                    prompt=raw_prompt, size=size or "",
                )
            except Exception:
                birth = None

            size_hint = None
            try:
                import store as _st
                from pathlib import Path as _Path
                first = os.path.join(root, files[0].replace("/", os.sep))
                if _st.media_of(_Path(first)) == "video":
                    # 视频要读容器头拿真实宽高（不装 ffmpeg 也能读）
                    size_hint = _st.video_size(_Path(first))
                else:
                    from PIL import Image
                    with Image.open(first) as im:
                        size_hint = im.size
            except Exception:
                size_hint = None

            added = _add_to_canvas(root, project_id, files,
                                   stage=(req.get("stage") or "draft"),
                                   birth=birth,
                                   gen_node_id=str(req.get("genNode") or ""),
                                   size_hint=size_hint)

        print(json.dumps({
            "ok": True,
            "files": files,
            "kind": kind,
            "note": res.get("note") or rec.get("note") or "",
            "prompt": raw_prompt,
            "promptLength": len(raw_prompt),
            "size": size,
            "recipe": recipe_id,
            "preset": preset,
            "model": model,
            "provider": pid_provider,
            "elapsed": rec.get("elapsed_sec"),
            "mock": bool(rec.get("raw", {}).get("mode") == "mock"),
            "slots": merged_slots,
            "params": params,
            "refs": len(image_urls),
            "refMissing": ref_missing,
            "project": project_id or None,
            "nodes": added,
        }, ensure_ascii=False))
        return 0

    except Exception as e:
        # GenError 的 detail 里是供应商原始返回（例如 402 的「账户余额不足」）——
        # 以前只打 str(e)（"HTTP 402"），用户看不到原因。现在带上（截断）。
        detail = str(getattr(e, "detail", "") or "")
        msg = f"{type(e).__name__}: {e}"
        if detail:
            msg += " · " + " ".join(detail.split())[:240]
        print(json.dumps({
            "ok": False,
            "error": msg,
            "detail": detail[:2000],
            "traceback": traceback.format_exc()[-1200:],
        }, ensure_ascii=False))
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
