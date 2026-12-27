"""
角色待机插件 · 拆层引擎（原创实现，2026-12-27）

流程：一张角色立绘 → 调 APIMart 的 nano-banana-3-ext，用官方
`layer_decomposition` 模式拆层 → 一次请求返回「一张底图 + 若干张与原画对齐的
透明前景层」（底到顶）→ 落盘成 godot 能直接吃的 PNG 层 + manifest。

这里只管：拼拆层提示词 / 提交 / 轮询 / 落盘 / manifest / 预览拼图。
PSD 打包在 psdpack.py，Godot 工程在 godot_idle.py（都是我们自己的实现）；
没有抄任何第三方 skill 的代码或文案。
"""
from __future__ import annotations

import base64
import io
import json
import os
import re
import time
from pathlib import Path

MODEL = "nano-banana-3-ext"
PROVIDER = "apimart"
MAX_FOREGROUND = 6                      # 图层分解：1 张底图 + 最多 6 张前景层
RESOLUTIONS = ("1K", "2K")
DEFAULT_LAYERS = ["双腿与脚", "躯干", "左臂", "右臂", "头部"]


def _now():
    return time.strftime("%Y%m%d-%H%M%S")


# ----------------------------------------------------------------------
# 提示词（自己写的）
# ----------------------------------------------------------------------

def build_prompt(labels, style_traits="") -> str:
    """按「从下到上」的图层清单写拆层指令。

    labels 是用户可改的 6 个以内的前景层名字（从底到顶）。
    """
    labels = [str(x).strip() for x in labels if str(x).strip()]
    if not labels:
        labels = list(DEFAULT_LAYERS)
    lines = [
        "这是一张 2D 游戏角色立绘。我要把它做成可绑定骨骼的呼吸待机动画，请按下面的顺序"
        "把画面拆成彼此独立、画布对齐的图层（从下到上）：",
        "第 1 层：干净的纯色背景（把角色和它的投影去掉后的底色，不透明）。",
    ]
    for i, label in enumerate(labels, start=2):
        lines.append(f"第 {i} 层：{label}（透明背景，只保留这个部位以及它身上的装备/配饰）。")
    lines += [
        "要求：",
        "- 每张前景层都必须是透明底的完整部件：位置、大小和画布尺寸跟原图一致，按顺序叠起来能还原原画。",
        "- 被别的部位挡住的隐藏部分，按原有结构自然补全，形成可以略微转动而不露缝的完整部件；"
        "硬质的东西（武器、头饰、甲片）保持完整刚性，不要拉弯。",
        "- 保住原画的画风、配色、线条粗细和神态，不要重新设计，不要加新元素。",
        "- 相邻层的边缘干净，不要带原背景的残色或阴影。",
    ]
    if style_traits:
        lines.append("补充说明：" + str(style_traits).strip())
    return "\n".join(lines)



# ----------------------------------------------------------------------
# 逐层抠补的提示词（通用部位模板 + 识图模型给这一层的描述）
# ----------------------------------------------------------------------
# 2026-12-27 深夜：之前这里按第一张图（幽灵船夫）写死了具体长相（骷髅面具、斗笠、
# 蓝灰细臂、紫斗篷…）。换一张图（背巨石的壮汉）后，模型仍被要求去抠旧角色的部件 →
# 张冠李戴、比例位置全乱。现在这里只剩**通用**的部位说法（不含颜色/造型）；每一层
# 具体长什么样，用识图模型针对这张图返回的 note（卡片 planNotes → idlePrep → 这里）。

_LAYER_DESC: dict[str, str] = {
    "cape": "the back cloak / cape that hangs BEHIND the character (the back piece of the outer garment)",
    "legs": "BOTH legs and their feet (from the hips to the toes, including footwear)",
    "arm_l": "the character's ARM ON THE VIEWER'S LEFT side — the whole arm from shoulder to hand, including whatever is worn on it or held by it",
    "arm_r": "the character's ARM ON THE VIEWER'S RIGHT side — the whole arm from shoulder to hand, including whatever is worn on it or held by it",
    "torso": "the FRONT torso garment — the outer clothing covering the chest, shoulders and upper body (not the rear piece)",
    "head": "the character's HEAD — the face/head shape together with any hat, helmet, mask, horns, hair or facial accessories that belong to it",
    "prop": "the PROP / WEAPON the character holds — the complete object (a weapon, tool, staff, or anything hanging from it)",
    "tabard": "the hanging FRONT waist cloth / tabard — cloth strips or a skirt panel that hangs down from the belt in front",
}
# 兼容旧名字：按标准层名给一个**通用**描述（不再是某个角色的长相）
LAYER_NOTES = {k: {"desc": v} for k, v in _LAYER_DESC.items()}


def _desc_for(canon: str, label: str = "") -> str:
    """canon → 通用部位描述（去掉重名后缀 _2 再查）。"""
    import re as _re
    base = _re.sub(r"_\d+$", "", str(canon or ""))
    return _LAYER_DESC.get(canon) or _LAYER_DESC.get(base) or f'the part called "{label or canon}"'


def build_layer_prompt(canon: str, label: str = "", style: str = "", note: str = "") -> str:
    """一层一张图的提取指令：通用规则 + 这张图这一层的描述（note 来自视觉模型/或人工）。

    note 为空时也能跑（只有通用部位说法）；有 note 才知道这一层的颜色、造型、遮挡细节。
    这是内置「逐层抠补」模板；可替换的拆层 Skill 走 build_layer_prompt_with_skill()。
    """
    desc = _desc_for(canon, label)
    note = " ".join(str(note or "").split())[:500]
    style = str(style or "").strip()
    lines = [
        "Edit the provided full-canvas 2D character illustration. Extract ONLY " + desc + ".",
        "This is for a 2D skeletal idle animation, so the layer must be a complete, "
        "well-separated piece on its own.",
        "- KEEP AND LOCK: the exact same canvas, position, scale, camera view, line weight "
        "and colours as the reference image. Do not redesign, restyle or repaint what is "
        "already visible; preserve every visible detail of the target.",
        "- REMOVE COMPLETELY: every other part of the character that is not this layer "
        "(other clothing, limbs, head, props), the background and any cast shadow. Leave "
        "nothing of them behind.",
        "- COMPLETE THE HIDDEN PARTS: wherever other parts cover this layer, rebuild the "
        "missing portion so the piece is whole and can move on its own without gaps; "
        "continue its outline, shading and texture naturally.",
        "- OUTPUT: one single image with a TRUE TRANSPARENT background (RGBA PNG, clean "
        "antialiased edges, no background colour or matte, no checkerboard, no shadow, "
        "no text, no labels). Do not add new objects or extra decorations.",
        "- CANVAS: keep the FULL original canvas framing — do NOT crop to the part, do NOT "
        "zoom in, re-center or resize the part. It must sit at the exact same pixel position "
        "and scale as in the reference image, with transparent padding all around it.",
    ]
    if note:
        lines.append("- FOR THIS CHARACTER, THIS SPECIFIC LAYER IS: " + note)
    if style:
        lines.append("- ARTIST'S STYLE NOTE (follow it, but never change the canvas, "
                     "placement or the visible details): " + style)
    return "\n".join(lines)


def build_layer_prompt_with_skill(skill, canon: str, label: str = "", style: str = "",
                                  note: str = "", index: int = 0, total: int = 0) -> str:
    """按当前拆层 Skill 的 layer.md 模板生成每层提示词；Skill 没给模板就用内置。"""
    tpl = str((skill or {}).get("layer_prompt") or "").strip()
    if not tpl:
        return build_layer_prompt(canon, label, style=style, note=note)
    import skilllib
    return skilllib.render_template(tpl, {
        "desc": _desc_for(canon, label),
        "label": label or canon,
        "canon": canon,
        "note": " ".join(str(note or "").split())[:500],
        "style": str(style or "").strip(),
        "index": int(index or 0),
        "total": int(total or 0),
    })


def build_decompose_prompt_with_skill(skill, labels, style: str = "") -> str:
    """一次性整图拆层（decompose）的提示词：Skill 给了 decompose.md 就按模板渲染，否则内置。"""
    tpl = str((skill or {}).get("decompose_prompt") or "").strip()
    if not tpl:
        return build_prompt(labels, style)
    import skilllib
    lines = "\n".join(f"{i}. {str(lb).strip()}" for i, lb in enumerate(labels, 1))
    return skilllib.render_template(tpl, {
        "layers": lines, "count": len(list(labels)), "style": str(style or "").strip(),
    })


# ----------------------------------------------------------------------
# 图层命名（给 Godot 用的安全名字只含小写字母/数字/下划线）
# ----------------------------------------------------------------------

_NAME_RULES = [
    (("背景", "底图", "background", "bg"), "background"),
    (("前裳", "垂布", "tabard", "sash", "waist_cloth"), "tabard"),
    (("腿", "脚", "足", "legs"), "legs"),
    (("躯干", "斗篷", "身体", "衣", "袍", "胸", "torso", "body", "cloak"), "torso"),
    (("左臂", "左手", "画面左", "arm_l", "left arm"), "arm_l"),
    (("右臂", "右手", "画面右", "arm_r", "right arm"), "arm_r"),
    (("法杖", "武器", "棍", "剑", "刀", "杖", "staff", "weapon", "prop"), "prop"),
    (("头", "脸", "斗笠", "帽", "head", "hat"), "head"),
    (("披风", "披肩", "斗篷后", "cape", "cloak_back"), "cape"),
    (("尾巴", "尾", "tail"), "tail"),
    (("头发", "发", "hair"), "hair"),
]


def layer_name(label: str, index: int) -> str:
    low = str(label or "").strip().lower()
    for keys, name in _NAME_RULES:
        for k in keys:
            if k in low:
                return name
    return f"part_{index:02d}"


def layer_canons(labels) -> list[str]:
    """按顺序把中文层名套成 Godot 用的 canon 名，并保证不重名。
    两个不同的层名可能套到同一个关键字（「前裳垂布」「前垂布」都→tabard），
    后一个加 _2 后缀 —— 否则 prompts.json / task_ids / Godot 骨骼会被后一层覆盖。"""
    out: list[str] = []
    used: set[str] = set()
    for i, label in enumerate(labels):
        base = layer_name(label, i + 1)
        canon = base
        k = 2
        while canon in used:
            canon = f"{base}_{k}"
            k += 1
        used.add(canon)
        out.append(canon)
    return out


# ----------------------------------------------------------------------
# 提交 / 轮询
# ----------------------------------------------------------------------

def _bootstrap(root):
    """挂 import 路径并把数据根绑到 config/genlib（和 generate_once 走同一条路）。"""
    import sys
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    import studio
    studio._bootstrap(root)          # 加 src/（开发）或 lib/py（npm）到 sys.path + 绑数据根
    import config as cfgmod
    import genlib
    return cfgmod, genlib


def submit_decompose(root, image_path, prompt, resolution="1K", model=MODEL,
                     provider=PROVIDER, aspect_ratio="auto"):
    """提交一次图层分解任务，返回 (task_id, submit_raw)。不发第二次。"""
    cfgmod, genlib = _bootstrap(root)
    genlib_out = genlib.OUT_DIR
    import generate_once
    uri = generate_once._to_data_uri(str(image_path))
    base = genlib.resolve_base(provider).rstrip("/")
    key = genlib.resolve_key(provider)
    if not base or not key:
        raise genlib.GenError("还没配置 APIMart 的地址或 key")
    body = {
        "model": model,
        "prompt": prompt,
        "image_urls": [uri],
        "layer_decomposition": True,
        "resolution": resolution or "1K",
        "aspect_ratio": aspect_ratio or "auto",
    }
    data = genlib._post_json(base + "/images/generations", body, key,
                             timeout=120, retry_handshake=4)
    tid = _find_task_id(data)
    if not tid:
        raise genlib.GenError("提交成功但没拿到 task_id", json.dumps(data, ensure_ascii=False)[:600])
    genlib.OUT_DIR = genlib_out
    return tid, data


def _find_task_id(data) -> str:
    """从提交响应里找 task_id（APIMart：data[0].task_id）。"""
    def walk(node, key="task_id"):
        if isinstance(node, dict):
            if key in node:
                v = node.get(key)
                if isinstance(v, str) and v.strip():
                    return v.strip()
            for k in ("data", "result", "task"):
                if k in node:
                    got = walk(node[k], key)
                    if got:
                        return got
            for v in node.values():
                if isinstance(v, (dict, list)):
                    got = walk(v, key)
                    if got:
                        return got
        elif isinstance(node, list):
            for v in node:
                got = walk(v, key)
                if got:
                    return got
        return ""
    tid = walk(data, "task_id") or walk(data, "taskId")
    if tid:
        return tid
    # 兜底：形如 task_xxx 的 id
    import re as _re
    m = _re.search(r'"id"\s*:\s*"(task_[^"]+)"', json.dumps(data, ensure_ascii=False))
    return m.group(1) if m else ""


def poll_task(root, task_id, provider=PROVIDER, deadline_sec=900, tick=None):
    """等任务完，返回 (urls, final_data)。只查，不重提。"""
    cfgmod, genlib = _bootstrap(root)
    base = genlib.resolve_base(provider).rstrip("/")
    key = genlib.resolve_key(provider)
    url = base + f"/tasks/{task_id}"
    deadline = time.time() + float(deadline_sec)
    last = ""
    while time.time() < deadline:
        time.sleep(3)
        try:
            r = genlib._get_json(url, key, tries=2)
        except Exception as e:                                  # noqa: BLE001
            last = f"轮询出错 {type(e).__name__}: {e}"
            continue
        d = r.get("data") if isinstance(r.get("data"), dict) else r
        status = str(d.get("status") or d.get("state") or "").lower()
        prog = d.get("progress")
        if tick:
            try:
                tick(status, prog)
            except Exception:                                   # noqa: BLE001
                pass
        last = f"{status} {prog if prog is not None else ''}".strip()
        if status in ("completed", "succeeded", "success", "finished", "done"):
            urls = genlib._extract_result_urls(
                d, (".png", ".jpg", ".jpeg", ".webp"))
            if not urls:
                raise genlib.GenError("任务完成但没有图片地址",
                                      json.dumps(d, ensure_ascii=False)[:600])
            return urls, d
        if status in ("failed", "error", "canceled", "cancelled"):
            detail = ""
            try:
                detail = json.dumps(d.get("error") or d, ensure_ascii=False)[:600]
            except Exception:                                   # noqa: BLE001
                pass
            raise genlib.GenError(f"图层分解任务{status}：{detail}", detail)
    raise genlib.GenError(
        f"等图层分解超时（{int(deadline_sec)} 秒，最后状态 {last}）",
        f"task_id={task_id} —— 任务可能还在跑，可以拿这个 id 续查，别再提交一次")


# ----------------------------------------------------------------------
# 落盘
# ----------------------------------------------------------------------

def _im_rgba(path):
    from PIL import Image
    im = Image.open(path)
    im.load()
    if im.mode != "RGBA":
        im = im.convert("RGBA")
    return im


def _bbox(im):
    """alpha > 8 的像素包围盒；空图返回 None。"""
    bb = im.split()[-1].point(lambda a: 255 if a > 8 else 0).getbbox()
    return [int(v) for v in bb] if bb else None


def _is_opaque(im) -> bool:
    a = im.split()[-1]
    lo, hi = a.getextrema()
    return lo >= 250


def save_layers(job_dir, images):
    """images: [(bytes, url)] 已按底到顶的顺序。返回 manifest 的 layers 列表。"""
    from PIL import Image
    job = Path(job_dir)
    lp = job / "layers_png"
    lp.mkdir(parents=True, exist_ok=True)
    layers = []
    for i, (raw, url) in enumerate(images):
        im = _im_rgba(io.BytesIO(raw))
        role = "background" if i == 0 else "foreground"
        label = "背景（底图）" if role == "background" else f"前景 {i}"
        name = "background" if role == "background" else f"layer_{i:02d}"
        fn = f"{i:02d}_{name}.png"
        # 统一存成 RGBA PNG（原始字节另存 raw/layers 供核对）
        im.save(lp / fn)
        layers.append({"index": i, "role": role, "name": name, "label": label,
                       "file": f"layers_png/{fn}", "url": url,
                       "size": [im.size[0], im.size[1]], "bbox": _bbox(im),
                       "opaque": _is_opaque(im)})
    return layers


def name_layers(layers, labels):
    """把用户给的层名（从底到顶，不含背景）套到前景层上。"""
    fg = [l for l in layers if l["role"] == "foreground"]
    for l, label in zip(fg, labels):
        l["label"] = label
        l["name"] = layer_name(label, l["index"])
    # 名字冲突 → 加后缀
    used = set()
    for l in fg:
        nm = l["name"]
        if nm in used:
            nm = f"{nm}_{l['index']}"
            l["name"] = nm
        used.add(nm)
    return layers


def write_manifest(job_dir, manifest):
    p = Path(job_dir) / "manifest.json"
    p.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return str(p)


def read_manifest(job_dir):
    return json.loads((Path(job_dir) / "manifest.json").read_text(encoding="utf-8"))


def build_preview(job_dir, manifest):
    """预览拼图：上排＝各前景层（棋盘底上）；下排＝按层序叠起来的效果。"""
    from PIL import Image, ImageDraw
    job = Path(job_dir)
    fg = [l for l in manifest["layers"] if l["role"] == "foreground"]
    w, h = manifest["canvas"]
    scale = min(1.0, 220.0 / max(w, h))
    tw, th = max(1, int(w * scale)), max(1, int(h * scale))
    n = len(fg)
    gap = 8
    cols = n
    out = Image.new("RGB", (cols * (tw + gap) + gap, 2 * (th + gap) + gap), (24, 26, 30))
    dr = ImageDraw.Draw(out)

    def checker(size, cell=10):
        c = Image.new("RGB", size, (46, 48, 54))
        d = ImageDraw.Draw(c)
        for yy in range(0, size[1], cell):
            for xx in range(0, size[0], cell):
                if ((xx // cell) + (yy // cell)) % 2 == 0:
                    d.rectangle([xx, yy, xx + cell - 1, yy + cell - 1], fill=(60, 63, 70))
        return c

    # 上排：每层
    for i, l in enumerate(fg):
        im = Image.open(job / l["file"]).convert("RGBA").resize((tw, th), Image.LANCZOS)
        cell = checker((tw, th)).convert("RGBA")
        cell.alpha_composite(im)
        out.paste(cell.convert("RGB"), (gap + i * (tw + gap), gap))
    # 下排：合成（铺在棋盘上）
    comp = checker((tw, th)).convert("RGBA")
    for l in fg:
        im = Image.open(job / l["file"]).convert("RGBA").resize((tw, th), Image.LANCZOS)
        comp.alpha_composite(im)
    out.paste(comp.convert("RGB"), (gap, 2 * gap + th))
    p = job / "preview.png"
    out.save(p)
    return str(p)


def mock_layers(image_path, labels):
    """MOCK 用：把原图切成一堆横向色块当"图层"（只为测管线，不冒充模型拆分）。"""
    from PIL import Image, ImageDraw
    src = Image.open(image_path).convert("RGBA")
    w, h = src.size
    out = []
    # 底图：原图压暗当背景
    base = src.convert("RGB").point(lambda v: int(v * 0.35 + 40)).convert("RGBA")
    buf = io.BytesIO(); base.save(buf, format="PNG"); out.append((buf.getvalue(), "mock://bg"))
    n = max(1, len(labels))
    for i in range(n):
        y0 = int(h * 0.08 + (h * 0.84) * i / n)
        y1 = int(h * 0.08 + (h * 0.84) * (i + 1) / n)
        im = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        d = ImageDraw.Draw(im)
        hue = [(210, 160, 80), (120, 170, 220), (190, 120, 200), (120, 200, 150),
               (220, 130, 120), (180, 180, 100)][i % 6]
        d.rounded_rectangle([int(w * 0.2), y0, int(w * 0.8), y1], radius=18,
                            fill=hue + (235,))
        buf = io.BytesIO(); im.save(buf, format="PNG"); out.append((buf.getvalue(), f"mock://{i}"))
    return out


def download(urls, timeout=180):
    import urllib.request
    out = []
    for u in urls:
        req = urllib.request.Request(u, headers={"User-Agent": "youhui-idle/1.0"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            out.append(r.read())
    return out

# ----------------------------------------------------------------------
# 逐层抠补：单张参考图编辑（不是 layer_decomposition），一次一层
# ----------------------------------------------------------------------

def submit_edit(root, image_path, prompt, resolution="1K", model=MODEL,
                provider=PROVIDER, aspect_ratio="auto"):
    """提交一次「参考图编辑」：要透明底、PNG、保留原画布。返回 (task_id, submit_raw)。"""
    return submit_edit_refs(root, [image_path], prompt, resolution=resolution,
                            model=model, provider=provider, aspect_ratio=aspect_ratio)


def submit_edit_refs(root, image_paths, prompt, resolution="1K", model=MODEL,
                     provider=PROVIDER, aspect_ratio="auto"):
    """同 submit_edit，但可以一次带多张参考图（gameart-spine-split 的高歧义局部才用「干净原图 + 单色引导图」两张）。"""
    cfgmod, genlib = _bootstrap(root)
    import generate_once
    paths = [str(p) for p in (image_paths or []) if str(p).strip()]
    if not paths:
        raise genlib.GenError("没有参考图")
    uris = [generate_once._to_data_uri(p) for p in paths]
    base = genlib.resolve_base(provider).rstrip("/")
    key = genlib.resolve_key(provider)
    if not base or not key:
        raise genlib.GenError("还没配置 APIMart 的地址或 key")
    body = {
        "model": model, "prompt": prompt, "image_urls": uris,
        "aspect_ratio": aspect_ratio or "auto",
        "resolution": resolution or "1K",
        "background": "transparent",
        "output_format": "png",
    }
    data = genlib._post_json(base + "/images/generations", body, key,
                             timeout=120, retry_handshake=4)
    tid = _find_task_id(data)
    if not tid:
        raise genlib.GenError("提交成功但没拿到 task_id", json.dumps(data, ensure_ascii=False)[:600])
    return tid, data


def normalize_layer(png_bytes, size, alpha_thresh=6, min_island=24):
    """把模型回的图整成「原画布大小的 RGBA + 干净的 alpha」：
    尺寸不对 → 缩放回原画布；alpha <= alpha_thresh 的尘点清零；
    去掉极小的孤立 alpha 岛（模型常留下 1–20 像素的碎屑）。"""
    from PIL import Image
    im = Image.open(io.BytesIO(png_bytes)).convert("RGBA")
    if tuple(im.size) != tuple(size):
        im = im.resize((int(size[0]), int(size[1])), Image.LANCZOS)
    try:
        import numpy as np
        arr = np.array(im)
        a = arr[:, :, 3].astype(np.int16)
        a[a <= int(alpha_thresh)] = 0
        try:
            import cv2
            mask = (a > int(alpha_thresh)).astype(np.uint8)
            n, labels, stats, _ = cv2.connectedComponentsWithStats(mask, 8)
            for k in range(1, n):
                if stats[k, cv2.CC_STAT_AREA] < int(min_island):
                    a[labels == k] = 0
        except Exception:                                      # noqa: BLE001
            pass
        arr[:, :, 3] = a.astype(np.uint8)
        im = Image.fromarray(arr, "RGBA")
    except Exception:                                          # noqa: BLE001
        # numpy 不可用就退化成 PIL 的 threshold 清理
        try:
            alpha = im.getchannel("A").point(lambda v: 0 if v <= alpha_thresh else v)
            im.putalpha(alpha)
        except Exception:                                      # noqa: BLE001
            pass
    return im


def align_layer_to_source(im, src_rgb, *, min_inliers=12, min_scale=0.35, max_scale=2.5,
                          max_rot=15.0, min_shift=4.0, min_scale_delta=0.02):
    """把模型「没守住原画布」的层自动对齐回原画布（2026-12-27 深夜）。

    实测：新角色（背巨石）的「头部」层被模型自己放大了 2.1 倍、位置也偏了 (260,192)，
    拼出来头/兜帽盖住整个躯干、比例和原画对不上。提示词里写了 KEEP AND LOCK 也没用。
    办法：用 SIFT 把这一层里「和原画同位置可见」的像素跟原画匹配 → RANSAC 估计相似变换
    （缩放/旋转/平移）→ 把层反变换回原画布。匹配内点不够 / 变换不合理就不动（原样返回）。
    src_rgb: numpy uint8 (h, w, 3)，和 im 同一画布尺寸。返回 (PIL RGBA, info dict)。
    """
    info = {"applied": False}
    try:
        import numpy as np
        import cv2
        from PIL import Image
    except Exception as e:                                      # noqa: BLE001
        info["reason"] = "no_cv2: " + type(e).__name__
        return im, info
    try:
        w, h = im.size
        if tuple(src_rgb.shape[:2]) != (h, w):
            info["reason"] = "size_mismatch"
            return im, info
        sgray = cv2.cvtColor(np.ascontiguousarray(src_rgb, dtype=np.uint8), cv2.COLOR_RGB2GRAY)
        sift = cv2.SIFT_create(nfeatures=4000)
        ks, ds = sift.detectAndCompute(sgray, None)
        if ds is None or len(ks) < 8:
            info["reason"] = "source_too_few_features"
            return im, info
        arr = np.array(im.convert("RGBA"))
        mask = (arr[:, :, 3] > 128).astype(np.uint8) * 255
        if int((mask > 0).sum()) < 24:
            info["reason"] = "layer_empty"
            return im, info
        g = cv2.cvtColor(np.ascontiguousarray(arr[:, :, :3]), cv2.COLOR_RGB2GRAY)
        kl, dl = sift.detectAndCompute(g, mask)
        if dl is None or len(kl) < 6:
            info["reason"] = "layer_too_few_features"
            return im, info
        bf = cv2.BFMatcher(cv2.NORM_L2)
        pairs = bf.knnMatch(dl, ds, k=2)
        good = [a for a, b in pairs if len((a, b)) == 2 and a.distance < 0.75 * b.distance]
        info["matches"] = len(good)
        if len(good) < 6:
            info["reason"] = "too_few_matches"
            return im, info
        p1 = np.float32([kl[g.queryIdx].pt for g in good])
        p2 = np.float32([ks[g.trainIdx].pt for g in good])
        M, inl = cv2.estimateAffinePartial2D(
            p1, p2, method=cv2.RANSAC, ransacReprojThreshold=4.0, maxIters=5000, confidence=0.995)
        if M is None or inl is None:
            info["reason"] = "no_transform"
            return im, info
        n_in = int(inl.sum())
        scale = float(np.hypot(M[0, 0], M[1, 0]))
        rot = float(np.degrees(np.arctan2(M[1, 0], M[0, 0])))
        dx, dy = float(M[0, 2]), float(M[1, 2])
        shift = float(np.hypot(dx, dy))
        info = {"inliers": n_in, "matches": len(good), "scale": round(scale, 4),
                "rot": round(rot, 2), "dx": round(dx, 2), "dy": round(dy, 2)}
        significant = abs(scale - 1.0) > float(min_scale_delta) or shift > float(min_shift)
        if (n_in < int(min_inliers) or not (min_scale <= scale <= max_scale)
                or abs(rot) > max_rot or not significant):
            info["applied"] = False
            info["reason"] = "not_confident"
            return im, info
        # 预乘 alpha 后再变换，避免透明边缘发黑
        f = arr.astype(np.float32)
        af = f[:, :, 3:4] / 255.0
        prem = np.concatenate([f[:, :, :3] * af, f[:, :, 3:4]], axis=2)
        wv = cv2.warpAffine(prem, M, (w, h), flags=cv2.INTER_LINEAR,
                            borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))
        aw = wv[:, :, 3:4]
        rgb = np.where(aw > 0.5, wv[:, :, :3] * 255.0 / np.maximum(aw, 1e-6), 0.0)
        out = np.concatenate([np.clip(rgb, 0, 255), np.clip(aw, 0, 255)], axis=2).astype(np.uint8)
        info["applied"] = True
        return Image.fromarray(out, "RGBA"), info
    except Exception as e:                                      # noqa: BLE001
        info["applied"] = False
        info["reason"] = type(e).__name__ + ": " + str(e)[:120]
        return im, info


def normalize_layer_for_source(png_bytes, size, src_rgb=None, **kw):
    """normalize_layer + 自动对齐回原画布（src_rgb 为空就只做归一化）。
    返回 (PIL RGBA, align_info)。"""
    im = normalize_layer(png_bytes, size)
    info = {"applied": False, "reason": "no_source"}
    if src_rgb is not None:
        im2, info = align_layer_to_source(im, src_rgb, **kw)
        if info.get("applied"):
            buf = io.BytesIO()
            im2.save(buf, format="PNG")
            im = normalize_layer(buf.getvalue(), size)
    return im, info
