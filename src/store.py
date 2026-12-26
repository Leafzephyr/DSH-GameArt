"""
资产仓库：一份图片 + 一份同名档案件

为什么要有这个模块：
  之前 build_app.py 直接扫文件夹、把结果焊进 HTML —— 只能看，不能改。
  现在每个资产都带 sidecar（同名 .json），名字/分类/状态/备注都能改，
  生成的和导入的走同一套结构。

目录约定：
  assets/library/    你导入的
  assets/generated/  生成的
两个目录平级，靠 sidecar 里的 kind 区分。
"""

from __future__ import annotations

import hashlib
import json
import re
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LIB_DIR = ROOT / "assets" / "library"
GEN_DIR = ROOT / "assets" / "generated"
THUMB_DIR = ROOT / "assets" / "thumbs"

STATES = ["待定", "采用", "弃用", "参考"]
STATE_ALIAS = {
    "candidate": "待定", "adopt": "采用", "reject": "弃用", "ref": "参考",
    "候选": "待定", "试稿": "待定",
}

SAFE_NAME = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


# ----------------------------------------------------------------------
# 素材种类（media）
#
# 四种：image / video / audio / file。
# 节点类型仍然**只有一种**（asset）—— "种类"是它的属性，不是又一种节点。
# 理由见 ADR-0009：类型少而通用，差异放数据里。
# ----------------------------------------------------------------------
MEDIA_BY_EXT: dict[str, str] = {
    ".png": "image", ".jpg": "image", ".jpeg": "image", ".webp": "image",
    ".gif": "image", ".bmp": "image", ".tif": "image", ".tiff": "image",
    ".avif": "image",
    # PSD 也算图片：Pillow 能读合成结果，当预览正好。
    # 分层信息读不到（要 psd-tools），但画布上只需要"看得到样子"。
    ".psd": "image",
    ".mp4": "video", ".webm": "video", ".mov": "video", ".mkv": "video",
    ".avi": "video",
    ".mp3": "audio", ".wav": "audio", ".ogg": "audio", ".flac": "audio",
    ".m4a": "audio", ".aac": "audio",
    ".pdf": "file", ".zip": "file", ".txt": "file", ".md": "file",
    ".json": "file", ".docx": "file", ".xlsx": "file", ".pptx": "file",
    ".ai": "file", ".eps": "file", ".blend": "file", ".fbx": "file",
    ".obj": "file",
}

# scan 时认哪些扩展名。
# 排除 .json：素材的**档案件本身**就是同名 .json，扫进来会变成一堆假素材
# （历史上图被删了、档案件还留着的孤儿也会被当成素材）。
# 判定种类时仍然认 .json（见 media_of）。
MEDIA_EXTS = tuple(e for e in MEDIA_BY_EXT if e != ".json")


def media_of(path) -> str:
    """扩展名 → 种类。认不出来的一律当 file（宁可显示成附件，也别当图）。"""
    return MEDIA_BY_EXT.get(Path(path).suffix.lower(), "file")


def safe_stem(name: str, fallback: str = "asset") -> str:
    s = SAFE_NAME.sub("_", (name or "").strip())
    s = s.strip(" .")
    return s[:60] or fallback


def norm_state(s: str) -> str:
    s = (s or "").strip()
    return STATE_ALIAS.get(s, s if s in STATES else "待定")


# ----------------------------------------------------------------------
# 内容寻址去重
#
# 为什么要有：把同一张图粘两次，就多一份 1.6MB 的副本和一条独立档案件。
# 用户在画布上来回粘，磁盘就悄悄涨。**同一份字节在库里只该存在一份。**
#
# 用 sha256 而不是"文件名+大小"：名字会变（同一张图可能叫 a.png 或 b.png），
# 大小会撞（纯色图）。哈希是唯一可靠的判等。
# ----------------------------------------------------------------------
def sha256_of_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_of_file(path: Path) -> str:
    h = hashlib.sha256()
    try:
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
    except OSError:
        return ""
    return h.hexdigest()


def find_by_sha256(digest: str, folders: tuple[Path, ...] | None = None) -> Path | None:
    """在库里找内容相同的那张图。老档案没有 sha256 的，现算一次并补写。"""
    if not digest:
        return None
    for folder in (folders or (LIB_DIR, GEN_DIR)):
        if not folder.exists():
            continue
        for side in folder.glob("*.json"):
            img = side.with_suffix(".png")
            if not img.exists():
                continue
            try:
                meta = json.loads(side.read_text(encoding="utf-8"))
            except (json.JSONDecodeError, OSError):
                continue
            got = meta.get("sha256")
            if not got:
                # 老档案：补齐一次，之后走缓存
                got = sha256_of_file(img)
                if got:
                    meta["sha256"] = got
                    try:
                        write_meta(img, meta)
                    except OSError:
                        pass
            if got == digest:
                return img
    return None


# ----------------------------------------------------------------------
def _sidecar(img: Path) -> Path:
    return img.with_suffix(".json")


def read_meta(img: Path) -> dict:
    side = _sidecar(img)
    if not side.exists():
        return {}
    try:
        return json.loads(side.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return {}


def write_meta(img: Path, meta: dict) -> None:
    _sidecar(img).write_text(
        json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")


def image_size(path: Path) -> tuple[int, int] | None:
    """不依赖 PIL 也能跑的兜底；有 PIL 就用更稳的。"""
    try:
        from PIL import Image
        with Image.open(path) as im:
            return im.size
    except Exception:                                    # noqa: BLE001
        return None


def video_size(path: Path) -> tuple[int, int] | None:
    """
    读视频的像素尺寸（不装 ffmpeg，直接看容器头）。

    为什么需要：视频卡片要按视频的**真实比例**显示。
    没有尺寸就只能给个 16:9 的默认框，竖屏视频会被压成一条。

    支持 MP4 / MOV（同一个 QuickTime 容器，`tkhd` 里有宽高）。
    WebM / MKV 先不解析（EBML 那套变量长编码容易读错，宁可返回 None
    让前端播一次自动纠正，也不能给出错的尺寸）。

    做法：在文件里找 `tkhd` box，按 version 定位 width/height
    （16.16 定点数）。moov 既可能在文件头也可能在尾，
    所以前 1MB 找不到就再读尾 2MB。
    """
    try:
        return _mp4_tkhd_size(path)
    except Exception:                                    # noqa: BLE001
        return None


def _mp4_tkhd_size(path: Path) -> tuple[int, int] | None:
    size = path.stat().st_size
    if size < 32:
        return None
    chunks = []
    head_len = min(size, 1024 * 1024)
    with open(path, "rb") as f:
        chunks.append((0, f.read(head_len)))
        if size > head_len + 1024:
            tail_len = min(size, 2 * 1024 * 1024)
            f.seek(size - tail_len)
            chunks.append((size - tail_len, f.read(tail_len)))

    for base, buf in chunks:
        start = 0
        while True:
            p = buf.find(b"tkhd", start)
            if p < 0:
                break
            start = p + 4
            if p + 5 > len(buf):
                continue
            ver = buf[p + 4]
            # 按 version 定位 width/height 的起点（相对 'tkhd' 的位置 p）。
            # v0：时间字段各 4 字节；v1：各 8 字节 —— 差 12 字节，
            # 所以 v0 是 80、v1 是 92（不是 84，这里一开始算错过）。
            off = 80 if ver == 0 else 92 if ver == 1 else -1
            if off < 0:
                continue
            if p + off + 8 > len(buf):
                continue
            w_raw = int.from_bytes(buf[p + off:p + off + 4], "big")
            h_raw = int.from_bytes(buf[p + off + 4:p + off + 8], "big")
            w, h = w_raw >> 16, h_raw >> 16
            # 定点数高位是整数部分；合理范围 16..10000
            if 16 <= w <= 10000 and 16 <= h <= 10000:
                return w, h
    return None


def make_thumb(src: Path, dest: Path, size: int = 640) -> bool:
    try:
        from PIL import Image
        with Image.open(src) as im:
            im = im.convert("RGB")
            im.thumbnail((size, size), Image.LANCZOS)
            dest.parent.mkdir(parents=True, exist_ok=True)
            im.save(dest, quality=88, optimize=True)
        return True
    except Exception:                                    # noqa: BLE001
        return False


# ----------------------------------------------------------------------
def scan() -> list[dict]:
    """扫两个目录，合成统一的资产列表。"""
    out: list[dict] = []

    # ---- 案例裁出的图（只有 index.json 标签，没有 sidecar）----
    idx = THUMB_DIR / "index.json"
    if idx.exists():
        try:
            meta = json.loads(idx.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            meta = []
        labels = {}
        for m in meta:
            key = Path(m["file"]).stem
            name, cat, state, model = labels.get(key, (key, "未分类", "待定", "?"))
            out.append({
                "id": f"thumb/{key}",
                "url": "/assets/thumbs/" + Path(m["file"]).name,
                "name": name, "category": cat, "state": state, "model": model,
                "recipe": "example-hero" if cat in ("示例角色", "Boss") else "",
                "kind": "case", "editable": False,
                "media": "image", "ext": "png",
            })

    # ---- 导入的 + 生成的 ----
    for folder, kind in ((LIB_DIR, "imported"), (GEN_DIR, "generated")):
        if not folder.exists():
            continue
        # 不再只认 *.png：视频、音频、PSD 和普通文件也是素材。
        # 一个文件一份 sidecar（同名 .json），和图片同一套规则。
        #
        # 但 sidecar 自己也是 .json —— 别把它当成"一个 JSON 素材"扫进来。
        # 判据：同目录里有同名的其它媒体文件 → 这个 .json 是它的档案件。
        files = [p for p in folder.iterdir()
                 if p.is_file() and p.suffix.lower() in MEDIA_EXTS]
        for img in sorted(files, key=lambda p: p.stat().st_mtime, reverse=True):
            meta = read_meta(img)
            stem = img.stem
            # 种类以档案件为准：导入时可能因为读不动而把 PSD 降级成 file，
            # 光看扩展名会把它又当成图。
            media = meta.get("media") or media_of(img)
            parts = stem.split("__")
            preset = meta.get("preset") or (parts[1] if len(parts) > 1 else "")
            recipe = meta.get("recipe") or (parts[0] if parts else "")

            out.append({
                "id": f"{kind}/{stem}",
                "url": f"/assets/{'library' if kind == 'imported' else 'generated'}/{img.name}",
                "name": meta.get("name") or (preset or stem),
                "category": meta.get("category") or ("生成结果" if kind == "generated" else "未分类"),
                "state": norm_state(meta.get("state") or "待定"),
                # 种类：节点与素材库据此决定怎么显示（图 / 视频 / 音频 / 附件）
                "media": media,
                "ext": img.suffix.lower().lstrip("."),
                "model": meta.get("model") or "—",
                "recipe": recipe,
                "preset": preset,
                "prompt": meta.get("prompt") or "",
                "note": meta.get("note") or "",
                # 尺寸只有图片（含 PSD）有意义；视频/音频/文件的"大小"
                # 用文件体积更有用，所以分开给两个字段。
                # 像素尺寸只对图片有意义；视频/音频/文件用右下角的体积表示
                "size": (meta.get("size") or (
                    "{}x{}".format(*image_size(img)) if image_size(img) else "—"))
                    if media == "image" else "—",
                "bytes": img.stat().st_size,
                "elapsed": meta.get("elapsed_sec"),
                "kind": kind,
                "editable": True,
                "mtime": int(img.stat().st_mtime),
            })

    # 生成的排前面（最近干的活最想看见），案例图垫底
    order = {"generated": 0, "imported": 1, "case": 2}
    out.sort(key=lambda a: (order.get(a["kind"], 9), -(a.get("mtime") or 0)))
    return out


# ----------------------------------------------------------------------
def save_import(filename: str, data: bytes, category: str = "未分类",
                name: str = "", state: str = "待定",
                dedupe: bool = True) -> dict:
    """
    落盘一份导入的素材 + 缩略图（仅图片类）+ 档案。

    dedupe=True 时先按内容哈希查重：库里已有同一张图就**直接复用**，
    不写新文件。返回里带 reused=True，调用方据此提示"已存在"。

    除了图片，也收视频 / 音频 / PSD / 普通文件：
      · 图片类（含 PSD）统一转成 PNG 存 —— 保证画布一定能显示
      · 其余按**原扩展名**原样存 —— 转码没意义（视频转了就没法再编辑），
        而且前端 <video>/<audio> 能直接播
    """
    LIB_DIR.mkdir(parents=True, exist_ok=True)

    digest = sha256_of_bytes(data)
    if dedupe and digest:
        same = find_by_sha256(digest)
        if same is not None:
            rel = str(same.relative_to(ROOT)).replace("\\", "/")
            meta = read_meta(same)
            return {"ok": True, "reused": True, "file": rel,
                    "name": meta.get("name") or same.stem,
                    "size": meta.get("size") or ""}

    # 名字里可能带着扩展名（"image.png"），先剥掉再加时间戳，
    # 否则会存成 "image.png-1797871130919__...png"，中间那个 .png 很误导。
    base_name = name or Path(filename).stem
    base_name = Path(str(base_name)).stem or "import"
    stem_base = safe_stem(base_name, "import")
    stamp = time.strftime("%Y%m%d-%H%M%S")
    stem = f"{stem_base}__{stamp}"

    original_ext = Path(str(filename or name or "")).suffix.lower()
    media = MEDIA_BY_EXT.get(original_ext, "")
    if not media:
        # 扩展名不认识：试着当图片，不行就当普通文件
        try:
            from PIL import Image
            import io
            with Image.open(io.BytesIO(data)) as _probe:
                _probe.size
            media = "image"
        except Exception:
            media = "file"

    # 图片存 .png（保证能显示）；其余保留原扩展名。
    # 先按 .png 试，转不动再退回原扩展名（比如读不了的 PSD）。
    png_path = LIB_DIR / f"{stem}.png"
    use_png = media == "image"
    if use_png and png_path.exists():
        n = 1
        while (LIB_DIR / f"{stem}_{n}.png").exists():
            n += 1
    keep_ext = ".png" if use_png else (original_ext or ".bin")

    img_path = LIB_DIR / f"{stem}{keep_ext}"
    n = 1
    while img_path.exists():
        # 同名同秒：如果字节完全一样，就是同一张，直接复用
        if dedupe and sha256_of_file(img_path) == digest:
            rel = str(img_path.relative_to(ROOT)).replace("\\", "/")
            meta = read_meta(img_path)
            return {"ok": True, "reused": True, "file": rel,
                    "name": meta.get("name") or img_path.stem,
                    "size": meta.get("size") or ""}
        img_path = LIB_DIR / f"{stem}_{n}{keep_ext}"
        n += 1

    w = h = 0
    if use_png:
        # 统一转成 PNG（用户可能传 jpg/webp/psd —— PSD 取的是合成结果）
        try:
            from PIL import Image
            import io
            with Image.open(io.BytesIO(data)) as im:
                im = (im.convert("RGBA") if im.mode in ("RGBA", "LA", "P")
                      else im.convert("RGB"))
                im.save(img_path, format="PNG", optimize=True)
                w, h = im.size
        except Exception:
            # 读不动（损坏的 PSD、或缺解码器）：按原扩展名原样存，
            # 至少在素材库里还看得见这个文件，而不是"导入成功但什么也没有"。
            try:
                img_path.unlink(missing_ok=True)
            except OSError:
                pass
            keep_ext = original_ext or ".bin"
            img_path = LIB_DIR / f"{stem}{keep_ext}"
            n = 1
            while img_path.exists():
                img_path = LIB_DIR / f"{stem}_{n}{keep_ext}"
                n += 1
            img_path.write_bytes(data)
            media = "file"
    else:
        # 视频/音频/文件：原样存，不转码
        img_path.write_bytes(data)

    thumb = THUMB_DIR / f"lib_{img_path.stem}.png"
    if media == "image":
        make_thumb(img_path, thumb, 640)

    meta = {
        "kind": "imported", "name": base_name or stem,
        "category": category, "state": norm_state(state),
        "size": f"{w}x{h}", "note": "",
        "media": media,
        "ext": keep_ext.lstrip("."),
        "bytes": len(data),
        "created": stamp,
        "sha256": digest,
    }
    write_meta(img_path, meta)
    return {"ok": True, "reused": False,
            "file": str(img_path.relative_to(ROOT)).replace("\\", "/"),
            "name": meta["name"], "size": meta["size"],
            "media": meta.get("media") or media_of(img_path)}


# ----------------------------------------------------------------------
def update(id_or_path: str, patch: dict) -> dict:
    """改名字/分类/状态/备注。只能改 library 和 generated 里的。"""
    kind, _, stem = id_or_path.partition("/")
    folder = {"imported": LIB_DIR, "generated": GEN_DIR}.get(kind)
    if not folder:
        return {"ok": False, "error": "这张图不能改（案例图是只读的）"}

    img = folder / f"{stem}.png"
    if not img.exists():
        return {"ok": False, "error": f"找不到文件 {img.name}"}

    meta = read_meta(img)
    for k in ("name", "category", "note"):
        if k in patch and patch[k] is not None:
            meta[k] = str(patch[k])[:200]
    if "state" in patch and patch["state"]:
        meta["state"] = norm_state(patch["state"])
    write_meta(img, meta)
    return {"ok": True, "meta": meta}


def delete(id_or_path: str) -> dict:
    kind, _, stem = id_or_path.partition("/")
    folder = {"imported": LIB_DIR, "generated": GEN_DIR}.get(kind)
    if not folder:
        return {"ok": False, "error": "这张图不能删"}
    img = folder / f"{stem}.png"
    if not img.exists():
        return {"ok": False, "error": "找不到文件"}
    side = _sidecar(img)
    thumb = THUMB_DIR / f"lib_{stem}.png"
    for p in (img, side, thumb):
        try:
            p.unlink(missing_ok=True)
        except OSError:
            pass
    return {"ok": True}


# ----------------------------------------------------------------------
def categories() -> list[str]:
    seen = []
    for a in scan():
        c = a.get("category") or "未分类"
        if c not in seen:
            seen.append(c)
    return seen
