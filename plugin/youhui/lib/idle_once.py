#!/usr/bin/env python3
"""
角色待机插件 · 长任务进程（独立 spawn，不堵常驻 worker）

读 stdin 一行 JSON，跑完把一行 JSON 打到 stdout：
  {"ok": true, "job_dir": "...", "manifest": "...", "preview": "...", ...}

第一次干的事：一张角色立绘 → nano-banana-3-ext 图层分解 → 对齐的透明层 PNG
+ manifest.json + preview.png。后续阶段（PSD / Godot / 预览 MP4）也是在这里接。
"""
from __future__ import annotations

import io
import json
import os
import sys
import time
import traceback
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import idle_kit  # noqa: E402


def _resolve_input(root: str, spec: str) -> Path:
    s = str(spec or "").strip()
    if not s:
        raise ValueError("没有输入图")
    p = Path(s)
    if p.is_absolute():
        if p.is_file():
            return p
        raise ValueError(f"找不到输入图：{s}")
    cand = Path(root) / s.lstrip("/\\")
    if cand.is_file():
        return cand
    # 也被当成 assetId 找一下
    try:
        import studio
        studio._bootstrap(root)
        import store
        for a in store.scan():
            if a.get("id") == s:
                u = str(a.get("url") or "").lstrip("/")
                q = Path(root) / u
                if q.is_file():
                    return q
    except Exception:                                           # noqa: BLE001
        pass
    raise ValueError(f"找不到输入图：{s}")


def _write_state(job: Path, **kw):
    p = job / "state.json"
    cur = {}
    try:
        cur = json.loads(p.read_text(encoding="utf-8"))
    except Exception:                                           # noqa: BLE001
        pass
    cur.update(kw)
    p.write_text(json.dumps(cur, ensure_ascii=False, indent=2), encoding="utf-8")


def main() -> int:
    job = None
    try:
        raw = sys.stdin.read()
        req = json.loads(raw or "{}")
    except Exception as e:                                      # noqa: BLE001
        print(json.dumps({"ok": False, "error": f"请求不是合法 JSON: {e}"}, ensure_ascii=False))
        return 0
    try:
        root = str(req.get("project_root") or "").strip()
        if not root or not os.path.isdir(root):
            raise ValueError(f"数据根不存在：{root}")
        input_path = _resolve_input(root, req.get("input") or "")
        labels = [str(x).strip() for x in (req.get("layers") or []) if str(x).strip()]
        if not labels:
            labels = list(idle_kit.DEFAULT_LAYERS)
        resolution = str(req.get("resolution") or "1K")
        if resolution not in idle_kit.RESOLUTIONS:
            raise ValueError(f"resolution 只能是 {'/'.join(idle_kit.RESOLUTIONS)}")
        provider = str(req.get("provider") or idle_kit.PROVIDER)
        model = str(req.get("model") or idle_kit.MODEL)
        mock = bool(req.get("mock")) or os.environ.get("YOUHUI_MOCK", "").strip() in ("1", "true", "yes")

        stamp = time.strftime("%Y%m%d-%H%M%S")
        out_dir = str(req.get("out_dir") or "").strip()
        job = Path(out_dir) if out_dir else Path(root) / "outputs" / "idle" / f"{stamp}-{req.get('node_id') or 'job'}"
        if not job.is_absolute():
            job = Path(root) / job
        job.mkdir(parents=True, exist_ok=True)
        (job / "raw").mkdir(exist_ok=True)
        _write_state(job, stage="start", started_at=stamp, input=str(input_path),
                     labels=labels, resolution=resolution, model=model, provider=provider,
                     mock=mock, root=root)

        # 原图留一份规范化的 PNG（统一画布/尺寸对比用）
        from PIL import Image
        src_im = Image.open(input_path); src_im.load()
        src_im = src_im.convert("RGBA")
        src_im.save(job / "input.png")
        src_wh = list(src_im.size)

        mode = str(req.get("mode") or "decompose").lower()
        if mode not in ("decompose", "extract", "from_psd"):
            raise ValueError(f"不认识的 mode：{mode}（只有 decompose / extract / from_psd）")
        max_layers = idle_kit.MAX_FOREGROUND if mode == "decompose" else 12
        if mode != "from_psd" and len(labels) > max_layers:
            raise ValueError(f"{mode} 模式最多 {max_layers} 层（这次给了 {len(labels)} 个）")
        _write_state(job, mode=mode)

        # 拆层 Skill（PSD 前期：怎么分层/怎么辨别遮挡/每层怎么抠）；动画打包始终内置
        skill = None
        try:
            import skilllib
            skill = skilllib.get_skill(root, str(req.get("skill_id") or ""))
        except Exception:                                       # noqa: BLE001
            skill = None

        t0 = time.time()
        layers = []
        if mode == "from_psd":
            # ══ 从 PSD 重建（不再调 API、不花钱）：用户改好的 PSD → 图层 → Godot/预览 ══
            # 用 psd-tools 读分层（读不了就报错，绝不悄悄拿扁平图顶替）。
            try:
                from psd_tools import PSDImage
            except Exception as e:                              # noqa: BLE001
                raise ValueError("读 PSD 需要 psd-tools：pip install psd-tools（" + str(e) + "）")
            import hashlib
            src_psd = Path(input_path)
            psd = PSDImage.open(str(src_psd))
            try:
                psd_w, psd_h = int(psd.width), int(psd.height)
            except Exception:                                   # noqa: BLE001
                psd_w, psd_h = int(psd.size[0]), int(psd.size[1])
            (job / "layers_png").mkdir(exist_ok=True)
            fg_i = 0
            for layer in psd:
                try:
                    if layer.is_group():
                        continue
                except Exception:                               # noqa: BLE001
                    pass
                try:
                    if not layer.visible:
                        continue
                except Exception:                               # noqa: BLE001
                    pass
                try:
                    lim = layer.topil()
                except Exception:                               # noqa: BLE001
                    lim = None
                if lim is None:
                    continue
                lim = lim.convert("RGBA")
                full = Image.new("RGBA", (psd_w, psd_h), (0, 0, 0, 0))
                full.paste(lim, (int(getattr(layer, "left", 0) or 0), int(getattr(layer, "top", 0) or 0)))
                if full.getbbox() is None:
                    continue
                label = str(layer.name or f"图层{fg_i + 1}")
                canon = idle_kit.layer_name(label, fg_i + 1)
                fname = f"layers_png/{fg_i:02d}_{canon}.png"
                full.save(job / fname)
                fg_i += 1
                layers.append({"index": fg_i, "role": "foreground", "name": canon,
                               "label": label, "file": fname,
                               "size": [psd_w, psd_h], "bbox": idle_kit._bbox(full),
                               "opaque": False, "task_id": "", "from_psd": True})
            if not layers:
                raise ValueError("这个 PSD 里没有可用的可见图层（全是空的或只有分组）")
            w, h = psd_w, psd_h
            prompt = ""
            task_id = ""
            _write_state(job, stage="from_psd_layers", layers_done=len(layers))
        elif mode == "extract":
            # ══ 逐层抠补（参考做法）：一层一张图、一次调用 ══
            # 每层的提示词单独发给模型；已存在的层（续跑）不重复提交。
            (job / "layers_png").mkdir(exist_ok=True)
            (job / "raw" / "layers").mkdir(exist_ok=True)
            prompts = {}
            task_ids = {}
            try:
                _prev_state = json.loads((job / "state.json").read_text(encoding="utf-8"))
                _prev_tids = (_prev_state.get("task_ids")
                              if isinstance(_prev_state.get("task_ids"), dict) else {})
            except Exception:                                   # noqa: BLE001
                _prev_tids = {}
            try:
                import numpy as _np
                _src_rgb = _np.array(src_im.convert("RGB"))
            except Exception:                                   # noqa: BLE001
                _src_rgb = None
            _canons = idle_kit.layer_canons(labels)
            _realign = bool(req.get("realign"))
            for i, label in enumerate(labels):
                # 层名去重：两个不同层都套到同一个关键字（如「前裳垂布」「前垂布」都→tabard）时给后者加 _2，
                # 否则 prompts / 任务号 / Godot 骨骼会互相覆盖（2026-12-27 深夜发现）。
                base = idle_kit.layer_name(label, i + 1)
                canon = _canons[i]
                out_png = job / "layers_png" / f"{i:02d}_{canon}.png"
                raw_png = job / "raw" / "layers" / f"{i:02d}_{canon}_raw.png"
                _pm = req.get("plan_notes") if isinstance(req.get("plan_notes"), dict) else {}
                _note = str(_pm.get(label) or _pm.get(canon) or "")
                pr = idle_kit.build_layer_prompt_with_skill(
                    skill, canon, label, style=str(req.get("style") or ""), note=_note,
                    index=i + 1, total=len(labels))
                prompts[canon] = pr
                # 已有回图（续跑 / 修旧 job）：canon 改名后 raw 文件名可能还是旧名，按层序号兜底找
                _raw_src = raw_png if raw_png.exists() else None
                if _raw_src is None:
                    _cands = sorted((job / "raw" / "layers").glob(f"{i:02d}_*_raw.png"))
                    if _cands and _cands[0].stat().st_size > 0:
                        _raw_src = _cands[0]
                if out_png.exists() and _raw_src is not None and not req.get("force") and not _realign:
                    im = Image.open(out_png).convert("RGBA")
                    layers.append({"index": i + 1, "role": "foreground", "name": canon,
                                   "label": label, "file": f"layers_png/{out_png.name}",
                                   "size": [im.size[0], im.size[1]], "bbox": idle_kit._bbox(im),
                                   "opaque": False, "resumed": True})
                    continue
                _reuse = bool(_raw_src is not None and not req.get("force"))
                if _reuse:
                    # 已有回图：不调 API，只在本地重新归一化 + 对齐回原画布
                    raw = _raw_src.read_bytes()
                    if _raw_src != raw_png:
                        raw_png.write_bytes(raw)
                    tid = str(_prev_tids.get(canon) or _prev_tids.get(base) or "")
                    if tid and tid != "mock-task":
                        task_ids[canon] = tid
                elif mock:
                    mock_imgs = idle_kit.mock_layers(str(input_path), labels)
                    raw = mock_imgs[i + 1][0] if i + 1 < len(mock_imgs) else mock_imgs[-1][0]
                    tid = "mock-task"
                else:
                    tid, submitted = idle_kit.submit_edit(
                        root, input_path, pr, resolution=resolution, model=model, provider=provider)
                    task_ids[canon] = tid
                    (job / "raw" / f"submit_{canon}.json").write_text(
                        json.dumps(submitted, ensure_ascii=False, indent=2), encoding="utf-8")
                    _write_state(job, stage="submitted", layer=i, layer_name=canon,
                                 task_id=tid, task_ids=task_ids)
                    urls, final = idle_kit.poll_task(
                        root, tid, provider=provider,
                        deadline_sec=float(req.get("deadline_sec") or 600))
                    (job / "raw" / f"task_{canon}.json").write_text(
                        json.dumps(final, ensure_ascii=False, indent=2), encoding="utf-8")
                    raw = idle_kit.download(urls[:1])[0]
                raw_png.write_bytes(raw)
                # 统一画布 + 干净 alpha + 自动对齐回原画布（模型有时会自己放大/挪位某一层）
                im, _ainfo = idle_kit.normalize_layer_for_source(
                    raw, (src_wh[0], src_wh[1]), _src_rgb)
                im.save(out_png)
                _entry = {"index": i + 1, "role": "foreground", "name": canon,
                          "label": label, "file": f"layers_png/{out_png.name}",
                          "size": [im.size[0], im.size[1]], "bbox": idle_kit._bbox(im),
                          "opaque": False, "task_id": tid}
                if _ainfo:
                    _entry["align"] = _ainfo
                layers.append(_entry)
                _write_state(job, stage="layer_done", layer=i, layer_name=canon,
                             layers_done=i + 1)
            (job / "prompts.json").write_text(json.dumps(prompts, ensure_ascii=False, indent=2),
                                              encoding="utf-8")
            prompt = "\n\n".join(prompts.values())
            task_id = ",".join(v for v in task_ids.values() if v) or ("mock-task" if mock else "")
            w, h = src_wh
        else:
            prompt = idle_kit.build_decompose_prompt_with_skill(skill, labels, str(req.get("style") or ""))
            if mock:
                images = idle_kit.mock_layers(str(input_path), labels)
                urls = [u for _, u in images]
                task_id = "mock-task"
                (job / "raw" / "submit.json").write_text(
                    json.dumps({"mock": True, "task_id": task_id}, ensure_ascii=False, indent=2),
                    encoding="utf-8")
            else:
                resume = str(req.get("resume_task") or "").strip()
                if resume:
                    task_id = resume
                    _write_state(job, stage="resume", task_id=task_id)
                else:
                    task_id, submitted = idle_kit.submit_decompose(
                        root, input_path, prompt, resolution=resolution, model=model,
                        provider=provider)
                    (job / "raw" / "submit.json").write_text(
                        json.dumps(submitted, ensure_ascii=False, indent=2), encoding="utf-8")
                    _write_state(job, stage="submitted", task_id=task_id)
                deadline = float(req.get("deadline_sec") or 1200)
                last = {"t": 0}

                def tick(status, prog):
                    now = time.time()
                    if now - last["t"] > 10:
                        last["t"] = now
                        _write_state(job, stage="polling", status=status, progress=prog)
                urls, final = idle_kit.poll_task(root, task_id, provider=provider,
                                                 deadline_sec=deadline, tick=tick)
                (job / "raw" / "task.json").write_text(
                    json.dumps(final, ensure_ascii=False, indent=2), encoding="utf-8")
                images = [(b, u) for b, u in zip(idle_kit.download(urls), urls)]
            _write_state(job, stage="layers_downloaded", task_id=task_id)
            (job / "raw" / "layers").mkdir(exist_ok=True)
            for i, (b, _) in enumerate(images):
                (job / "raw" / "layers" / f"{i:02d}.png").write_bytes(b)

            layers = idle_kit.save_layers(job, images)
            layers = idle_kit.name_layers(layers, labels)
            # 统一画布到原图尺寸；前景层自动对齐回原画布。
            # （一次性整图拆层模式模型同样可能把某层放大/挪位 —— LangCore nb3 模板实测头部层常见）
            try:
                import numpy as _npd
                _src_rgb_d = _npd.array(src_im.convert("RGB"))
            except Exception:                                   # noqa: BLE001
                _src_rgb_d = None
            for _l in layers:
                _p = job / _l["file"]
                try:
                    _imd, _ainfo_d = idle_kit.normalize_layer_for_source(
                        _p.read_bytes(), (src_wh[0], src_wh[1]),
                        _src_rgb_d if _l.get("role") == "foreground" else None)
                    _imd.save(_p)
                    _l["size"] = [_imd.size[0], _imd.size[1]]
                    _l["bbox"] = idle_kit._bbox(_imd)
                    _l["align"] = _ainfo_d
                except Exception:                               # noqa: BLE001
                    pass
            w, h = src_wh

        (job / "prompt.txt").write_text(prompt, encoding="utf-8")
        manifest = {
            "version": 1,
            "kind": "idle",
            "mock": mock,
            "source": {"file": str(input_path), "size": src_wh},
            "canvas": [w, h],
            "provider": provider, "model": model,
            "mode": ("per_layer_edit" if mode == "extract" else "layer_decomposition"),
            "resolution": resolution,
            "task_id": task_id,
            "prompt": prompt,
            "elapsed_sec": round(time.time() - t0, 1),
            "labels": labels,
            "layers": layers,
            "skill": ({"id": skill.get("id"), "name": skill.get("name"),
                       "version": skill.get("version"), "method": skill.get("method")}
                      if (skill and mode != "from_psd") else None),
        }
        if mode == "from_psd":
            try:
                manifest["psd_source"] = {"file": str(input_path),
                                          "sha256": hashlib.sha256(Path(input_path).read_bytes()).hexdigest(),
                                          "layers": len(layers)}
            except Exception:                                   # noqa: BLE001
                pass
        idle_kit.write_manifest(job, manifest)
        idle_kit.build_preview(job, manifest)
        _write_state(job, stage="decomposed", task_id=task_id)

        # ---- 分层 PSD（前景层，底到顶；层名用中文 label）----
        try:
            import psdpack
            import godot_idle
            from PIL import Image as _Im
            psd_layers = []
            for l in layers:
                if l["role"] != "foreground":
                    continue
                psd_layers.append((l.get("label") or l["name"],
                                   _Im.open(job / l["file"]).convert("RGBA")))
            psd_path = psdpack.write_psd(job / "layers.psd", w, h, psd_layers)
            manifest["psd"] = "layers.psd"
            # ---- Godot 工程（骨骼 + 呼吸待机）----
            g = godot_idle.build_godot(job, manifest)
            manifest["godot"] = {"dir": "godot", "project": "godot/project.godot",
                                 "scene": "godot/main.tscn", "script": "godot/idle_actor.gd",
                                 "rig": "rig.json"}
            manifest["rig"] = "rig.json"
            idle_kit.write_manifest(job, manifest)
            _write_state(job, stage="packed", psd=psd_path, godot=g["dir"])
            # ---- 实机预览 MP4（Godot Movie Maker 渲染真工程；没有 Godot/ffmpeg 就如实说明）----
            try:
                import idle_video
                pv = idle_video.render_preview(job, timeout=300)
                if pv.get("ok"):
                    manifest["preview_mp4"] = "preview.mp4"
                    manifest["preview_frames"] = pv.get("frames")
                    manifest["preview_fps"] = pv.get("fps")
                else:
                    manifest["preview_warning"] = pv.get("warning", "")
                idle_kit.write_manifest(job, manifest)
            except Exception as ve:                              # noqa: BLE001
                manifest["preview_warning"] = f"{type(ve).__name__}: {ve}"
                idle_kit.write_manifest(job, manifest)
        except Exception as pe:                                  # noqa: BLE001
            # 拆层已经花了钱、层也保存了 —— 打包失败要把已完成的留住，并写明原因
            manifest["packError"] = f"{type(pe).__name__}: {pe}"
            idle_kit.write_manifest(job, manifest)
            _write_state(job, stage="pack_failed", error=manifest["packError"])

        # ---- 回画布：拆层拼图 / 分层 PSD / 预览 MP4 都登记成素材，挂在卡片右边连回卡片 ----
        added = []
        if req.get("pid") and req.get("node_id"):
            try:
                import shutil as _shutil
                import studio as _studio
                _studio._bootstrap(root)
                import projects as _projlib
                from generate_once import _add_to_canvas
                dest_dir = Path(root) / "assets" / "generated"
                dest_dir.mkdir(parents=True, exist_ok=True)
                pid_ = str(req.get("pid")); nid_ = str(req.get("node_id"))
                pnodes = (_projlib.load(pid_) or {}).get("nodes") or []
                pnode = next((x for x in pnodes if x.get("id") == nid_), None)
                stg = (pnode or {}).get("stage") or "draft"
                # (源文件, 入库文件名, 尺寸提示, 显示名)
                # 只挂 PSD 与预览 MP4；「8 层拼图」是检查用的草图，不显示在画布上（2026-12-27 用户要求）。
                want = []
                if manifest.get("psd") and (job / "layers.psd").exists():
                    want.append((job / "layers.psd", f"idle__{stamp}__layers.psd",
                                 (w, h), "待机 · PSD 分层"))
                if manifest.get("preview_mp4") and (job / "preview.mp4").exists():
                    want.append((job / "preview.mp4", f"idle__{stamp}__idle.mp4",
                                 (w, h), "待机 · 预览 MP4"))
                # 这一次的全部成果（PSD + MP4）一次挂回：自动打成一个分组，下次再制作另起一组
                rels, labels = [], {}
                for src_p, name, hint, label in want:
                    dest = dest_dir / name
                    _shutil.copy2(src_p, dest)
                    rel = dest.relative_to(Path(root)).as_posix()
                    rels.append(rel)
                    labels[rel] = label
                if rels:
                    got = _add_to_canvas(
                        root, pid_, rels, stage=stg, gen_node_id=nid_,
                        size_hint=(w, h),
                        group_name="角色待机结果 · " + time.strftime("%m-%d %H:%M"))
                    for a in got:
                        try:
                            _projlib.set_node_name(pid_, a["id"], labels.get(a.get("file"), ""))
                        except Exception:                       # noqa: BLE001
                            pass
                    added.extend(got)
            except Exception as ce:                              # noqa: BLE001
                manifest["canvas_warning"] = f"{type(ce).__name__}: {ce}"
                idle_kit.write_manifest(job, manifest)

        # ---- 交付说明（写在任务目录里，方便日后照着找文件）----
        try:
            lines = [
                "# 角色待机 · 交付说明", "",
                f"- 原画：{input_path}",
                f"- 拆层模型：{provider} / {model}（layer_decomposition，{resolution}）",
                f"- 任务号：{task_id}；用时 {manifest.get('elapsed_sec')} 秒",
                f"- 画布：{w} × {h}", "",
                "## 文件", "",
                "- `layers_png/`：与画布对齐的透明 PNG 前景层（00 是不透明底图，不进 PSD / Godot）",
                "- `layers.psd`：分层 PSD（前景层，从底到顶，中文层名）" if manifest.get("psd") else "- （PSD 没打成：见 manifest.packError）",
                "- `rig.json`：骨骼支点与运动参数（可改）",
                "- `godot/`：可用 Godot 4.5 打开/运行的工程（`project.godot`）",
                "  - 快捷键：空格 暂停/继续 · R 复位 · ↑/↓ 振幅 · ←/→ 速度",
                "- `preview.mp4`：Godot 实机渲染的呼吸待机预览" if manifest.get("preview_mp4") else "- （预览 MP4 没出：见 manifest.preview_warning）",
                "- `preview.png`：拆层拼图（上排各层，下排合成）",
                "- `manifest.json`：层序 / 包围盒 / 任务 / 模型 / 警告", "",
                "## 图层（从底到顶）", "",
            ]
            for l in layers:
                if l["role"] == "foreground":
                    lines.append(f"- {l.get('label')}（{l['name']}）`{l['file']}`")
            (job / "交付说明.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
        except Exception:                                       # noqa: BLE001
            pass

        result = {"ok": True, "job_dir": str(job), "task_id": task_id,
                  "canvas": [w, h], "layer_count": len(layers),
                  "foreground": len([l for l in layers if l["role"] == "foreground"]),
                  "manifest": str(job / "manifest.json"),
                  "preview": str(job / "preview.png"),
                  "psd": str(job / manifest.get("psd", "")) if manifest.get("psd") else "",
                  "godot": str(job / manifest["godot"]["dir"]) if manifest.get("godot") else "",
                  "preview_mp4": str(job / manifest["preview_mp4"]) if manifest.get("preview_mp4") else "",
                  "preview_warning": manifest.get("preview_warning", ""),
                  "packError": manifest.get("packError", ""),
                  "added": added, "canvas_warning": manifest.get("canvas_warning", ""),
                  "mock": mock}
        (job / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2),
                                         encoding="utf-8")
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except Exception as e:                                      # noqa: BLE001
        detail = str(getattr(e, "detail", "") or "")
        msg = f"{type(e).__name__}: {e}"
        if detail:
            msg += " · " + " ".join(detail.split())[:240]
        if "握手阶段" in (detail + msg):
            msg += " —— 网络抖动，请求没发出去、没扣费，再点一次即可"
        out = {"ok": False, "error": msg, "detail": detail[:2000]}
        try:
            if job is not None:
                _write_state(job, stage="failed", error=msg)
                (job / "result.json").write_text(json.dumps(out, ensure_ascii=False, indent=2),
                                                 encoding="utf-8")
                out["job_dir"] = str(job)
                out["task_id"] = ((json.loads((job / "state.json").read_text(encoding="utf-8")))
                                  .get("task_id") or "")
        except Exception:                                       # noqa: BLE001
            pass
        out["traceback"] = traceback.format_exc()[-1200:]
        print(json.dumps(out, ensure_ascii=False))
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
