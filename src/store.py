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
            })

    # ---- 导入的 + 生成的 ----
    for folder, kind in ((LIB_DIR, "imported"), (GEN_DIR, "generated")):
        if not folder.exists():
            continue
        for img in sorted(folder.glob("*.png"), key=lambda p: p.stat().st_mtime,
                          reverse=True):
            meta = read_meta(img)
            stem = img.stem
            parts = stem.split("__")
            preset = meta.get("preset") or (parts[1] if len(parts) > 1 else "")
            recipe = meta.get("recipe") or (parts[0] if parts else "")

            out.append({
                "id": f"{kind}/{stem}",
                "url": f"/assets/{'library' if kind == 'imported' else 'generated'}/{img.name}",
                "name": meta.get("name") or (preset or stem),
                "category": meta.get("category") or ("生成结果" if kind == "generated" else "未分类"),
                "state": norm_state(meta.get("state") or "待定"),
                "model": meta.get("model") or "—",
                "recipe": recipe,
                "preset": preset,
                "prompt": meta.get("prompt") or "",
                "note": meta.get("note") or "",
                "size": meta.get("size") or (
                    "{}x{}".format(*image_size(img)) if image_size(img) else "—"),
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
    落盘一张导入的图 + 缩略图 + 档案。

    dedupe=True 时先按内容哈希查重：库里已有同一张图就**直接复用**，
    不写新文件。返回里带 reused=True，调用方据此提示"已存在"。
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

    img_path = LIB_DIR / f"{stem}.png"
    n = 1
    while img_path.exists():
        # 同名同秒：如果字节完全一样，就是同一张，直接复用
        if dedupe and sha256_of_file(img_path) == digest:
            rel = str(img_path.relative_to(ROOT)).replace("\\", "/")
            meta = read_meta(img_path)
            return {"ok": True, "reused": True, "file": rel,
                    "name": meta.get("name") or img_path.stem,
                    "size": meta.get("size") or ""}
        img_path = LIB_DIR / f"{stem}_{n}.png"
        n += 1

    # 统一转成 PNG（用户可能传 jpg/webp）
    try:
        from PIL import Image
        import io
        with Image.open(io.BytesIO(data)) as im:
            im = im.convert("RGBA") if im.mode in ("RGBA", "LA", "P") else im.convert("RGB")
            im.save(img_path, format="PNG", optimize=True)
            w, h = im.size
    except Exception:
        img_path.write_bytes(data)
        wh = image_size(img_path)
        w, h = wh if wh else (0, 0)

    thumb = THUMB_DIR / f"lib_{img_path.stem}.png"
    make_thumb(img_path, thumb, 640)

    meta = {
        "kind": "imported", "name": base_name or stem,
        "category": category, "state": norm_state(state),
        "size": f"{w}x{h}", "note": "",
        "created": stamp,
        "sha256": digest,
    }
    write_meta(img_path, meta)
    return {"ok": True, "reused": False,
            "file": str(img_path.relative_to(ROOT)).replace("\\", "/"),
            "name": meta["name"], "size": meta["size"]}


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
