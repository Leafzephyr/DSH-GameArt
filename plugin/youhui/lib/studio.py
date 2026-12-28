#!/usr/bin/env python3
"""
游绘插件 · 工作室后端（项目 + 配置）

复用 src/projects.py 和 src/config.py 里已经跑通的逻辑，
不在 Node 里重写。

输入 stdin: {"project_root": "...", "op": "...", ...}
输出 stdout: 单行 JSON
"""

from __future__ import annotations

import json
import math
import os
import shutil
import sys
import threading
import time
import traceback
import uuid


_BOUND_ROOT: str | None = None


def _code_dir() -> str:
    """业务代码在哪 —— **与数据根无关**。

    开发时：plugin/youhui/lib → 仓库根/src
    npm 包：lib/py（随包自带的业务代码）

    以前是拿 ``<root>/src`` 找代码。只要数据根不是仓库根（自定义存储位置、
    或 npm 安装时数据在 ~/.dsh/youhui），就 import 不到 config —— 这条路
    从来没真跑通过。现在代码只从插件自己这里找，数据根随便在哪都行。
    """
    here = os.path.dirname(os.path.abspath(__file__))
    bundled = os.path.join(here, "py")
    if os.path.isdir(bundled):
        return bundled
    # lib → youhui → plugin → 仓库根（三层上去）
    repo_src = os.path.normpath(os.path.join(here, "..", "..", "..", "src"))
    if os.path.isdir(repo_src):
        return repo_src
    return ""


def _bind_root(root: str):
    """把各业务模块里的路径常量指到**数据根** root（数据与代码分离）。幂等。

    为什么必须在这里统一绑：config.SETTINGS / store.LIB_DIR / projects.DATA /
    genlib.OUT_DIR / recipe.RECIPE_DIR 都是模块加载时按 ``__file__`` 算出来的。
    插件里数据根是可以变的（用户选的位置、从旧位置迁走），不重绑的话，
    "换了位置"只是换了个参数，读写还在老地方。
    """
    global _BOUND_ROOT
    import config as cfg
    import projects as projlib
    import store

    if _BOUND_ROOT == root:
        return cfg, projlib, store

    from pathlib import Path
    r = Path(root)
    cfg.ROOT = r
    cfg.CONFIG_DIR = r / "config"
    cfg.SETTINGS = cfg.CONFIG_DIR / "settings.json"
    store.ROOT = r
    store.LIB_DIR = r / "assets" / "library"
    store.GEN_DIR = r / "assets" / "generated"
    store.THUMB_DIR = r / "assets" / "thumbs"
    projlib.ROOT = r
    projlib.DATA = r / "data" / "projects"
    # 这两个模块可能还没被 import；import 一下再绑，代价只有几毫秒
    try:
        import genlib
        genlib.ROOT = r
        genlib.OUT_DIR = r / "assets" / "generated"
    except Exception:                                        # noqa: BLE001
        pass
    try:
        import recipe
        recipe.ROOT = r
        recipe.RECIPE_DIR = r / "recipes"
    except Exception:                                        # noqa: BLE001
        pass

    # 按"相对路径"当 key 的缓存必须清掉，否则换根后会读到上一个根的尺寸/价格
    _SIZE_CACHE.clear()
    try:
        cfg._price_cache.clear()
    except Exception:                                        # noqa: BLE001
        pass
    _BOUND_ROOT = root
    return cfg, projlib, store


def _bootstrap(root: str):
    """
    挂 import 路径 + 把数据模块的路径常量绑到 root。

    只 import 一次；每次调用都调用 _bind_root（幂等、只比较字符串）。
    """
    d = _code_dir()
    if d and d not in sys.path:
        sys.path.insert(0, d)
    return _bind_root(root)


# ----------------------------------------------------------------------
_SIZE_CACHE: dict = {}


def _image_aspect(root: str, rel_url: str) -> float | None:
    """
    原图宽高比（图片；视频走 video_size，见下）。用于：
      1. 新加节点按原比例给初始 w/h（不会一上来就变形）
      2. 前端拖大小的时候锁比例
    带缓存 —— 同一个项目反复打开不该重复读盘。
    """
    if not rel_url:
        return None
    if rel_url in _SIZE_CACHE:
        return _SIZE_CACHE[rel_url]
    import store as _store
    try:
        full = os.path.join(root, *rel_url.split("/"))
        from pathlib import Path as _Path
        p = _Path(full)
        sz = (_store.video_size(p) if _store.media_of(p) == "video"
              else _store.image_size(p))
        asp = (sz[0] / sz[1]) if sz and sz[1] else None
    except Exception:
        asp = None
    _SIZE_CACHE[rel_url] = asp
    return asp


def _fit_size(asp: float | None, long_side: float = 200.0) -> tuple[float, float]:
    """按比例算出 w/h，最长边 = long_side。比例未知就方形。"""
    if not asp or asp <= 0:
        return long_side, long_side
    if asp >= 1:
        return round(long_side, 1), round(long_side / asp, 1)
    return round(long_side * asp, 1), round(long_side, 1)


def _asset_url_map(store) -> dict:
    """assetId → 浏览器能取的文件相对路径"""
    out = {}
    for a in store.scan():
        aid = a.get("id") or ""
        url = a.get("url") or ""
        if aid and url:
            out[aid] = url.lstrip("/")
    return out


def _asset_media_map(store) -> dict:
    """
    assetId → 素材种类。

    一次扫库建一张表 —— 别在节点循环里逐个调 scan()，
    那是 O(节点数 × 素材数)，项目一大就卡在打开上。
    """
    out = {}
    try:
        for a in store.scan():
            aid = a.get("id") or ""
            if aid:
                out[aid] = a.get("media") or "image"
    except Exception:
        pass
    return out


# ══════════════════════════════════════════════════════════════════════
# 画布缩略图
#
# 为什么必须做：画布上每张卡片只有 200 多像素宽，却加载了 2688x1152 的原图。
# 17 张原图在 GPU 里约 210MB 纹理，缩放时每帧重采样 —— 这就是掉帧的根因。
#
# 长边从 720 提到 1280（2026-12-24）：
#   720 在**小卡片**上够用，但用户把卡片拉大（或在高分屏上）就会糊 ——
#   卡片 420 宽 × 2 倍屏 = 实际要 840px，720 已经不够。
#   1280 覆盖到"卡片拉到 640 宽 × 2 倍屏"，再大就看大图。
#   代价：单张 JPEG 从约 90KB 涨到约 250KB；40 张约 10MB 内存纹理，
#   远低于原图的 210MB，仍然只有它的 1/20。
#
# 文件名带尺寸（c1280_）：换尺寸时旧缓存不会顶替新文件，
#   否则用户升级后看到的还是旧的低清图。
#
# 存 JPEG 不存 PNG：这些是给人看的预览，不需要透明度；
# JPEG q82 体积约是 PNG 的 1/4，加载更快。
# ══════════════════════════════════════════════════════════════════════
THUMB_DIR = "assets/thumbs"
THUMB_LONG_SIDE = 1280
THUMB_QUALITY = 82


def _thumb_path(root: str, rel_url: str) -> str:
    """缩略图放在 assets/thumbs/c<尺寸>_<stem>.jpg。

    c 前缀避开用户自己裁的图；尺寸进文件名，换档时旧缓存自然失效。
    """
    stem = os.path.splitext(os.path.basename(rel_url))[0]
    return os.path.join(root, THUMB_DIR, f"c{THUMB_LONG_SIDE}_{stem}.jpg")


def _video_poster_path(root: str, rel_url: str) -> str:
    """
    视频封面：assets/thumbs/v_<stem>.jpg。

    v_ 前缀和图片的 c1280_ 分开 —— 两者来源不同（图片是后端缩的，
    视频是前端截帧传回来的），混在一起以后不好清。
    """
    stem = os.path.splitext(os.path.basename(rel_url))[0]
    return os.path.join(root, THUMB_DIR, "v_" + stem + ".jpg")


def _ensure_thumb(root: str, rel_url: str) -> bool:
    """确保缩略图存在。存在就跳过（永不重复生成）。"""
    if not rel_url:
        return False
    src = os.path.join(root, *rel_url.split("/"))
    if not os.path.exists(src):
        return False
    dst = _thumb_path(root, rel_url)
    if os.path.exists(dst):
        try:
            # 原图比缩略图新 → 重新生成（图片被替换过）
            if os.path.getmtime(dst) >= os.path.getmtime(src):
                return True
        except OSError:
            return True
    try:
        from PIL import Image
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        with Image.open(src) as im:
            im = im.convert("RGBA")
            w, h = im.size
            long_side = max(w, h)
            if long_side > THUMB_LONG_SIDE:
                k = THUMB_LONG_SIDE / float(long_side)
                im = im.resize((max(1, int(w * k)), max(1, int(h * k))),
                               Image.LANCZOS)
            bg = Image.new("RGB", im.size, (255, 255, 255))
            bg.paste(im, mask=im.split()[-1])
            bg.save(dst, format="JPEG", quality=THUMB_QUALITY, optimize=True)
        return True
    except Exception:
        return False


def op_imageBatch(root: str, pid: str = "", limit: int = 400) -> dict:
    """
    一次拿回整个项目的**缩略图**（base64），供画布渲染。

    为什么批量：以前是每张图一次 RPC，每张传原图 base64（2MB+），
    17 张就是 17 次往返 + 25MB 字符串。现在一次调用，总共约 2MB。

    为什么用缩略图：见上面 _ensure_thumb 的注释。
    """
    import base64
    import json as _json

    cfg, projlib, store = _bootstrap(root)
    urls = _asset_url_map(store)

    paths = []
    if pid:
        proj = projlib.load(pid)
        if not proj:
            return {"ok": False, "error": "项目不存在"}
        for n in proj.get("nodes") or []:
            # 结果叠节点：除了首图，整叠的图也要出缩略图（展开时要看得到）
            aids = [n.get("assetId") or ""]
            np = n.get("params") or {}
            if isinstance(np, dict) and isinstance(np.get("stack"), list):
                aids = list(np["stack"]) + aids
            for aid in aids:
                u = urls.get(aid or "")
                if u and u not in paths:
                    paths.append(u)
    else:
        paths = list(urls.values())

    out = {}
    made = 0
    for u in paths[:max(1, int(limit or 400))]:
        """只有图片类有缩略图。

        视频/音频/普通文件不生成也**不该生成**：
          · 视频要抽帧，得靠 ffmpeg（不是必装件）；
          · 音频没有画面。
        它们的显示交给前端（<video> 首帧、音频图标）。这里跳过，
        免得每张视频都白算一次缩略图。
        """
        media = store.media_of(u) if hasattr(store, "media_of") else "image"
        if media == "video":
            """视频：用**前端截的首帧**当封面。

            为什么不在后端抽帧：那要 ffmpeg（不是必装件）。
            浏览器本来就解码过这一帧，让它画到 canvas 上再传回来，
            零依赖。截到的 jpg 存 thumbs/v_<stem>.jpg，只做一次。
            """
            vp = _video_poster_path(root, u)
            if os.path.exists(vp):
                try:
                    with open(vp, "rb") as f:
                        out[u] = base64.b64encode(f.read()).decode()
                except OSError:
                    pass
            continue
        if media != "image":
            continue
        ok = _ensure_thumb(root, u)
        if ok:
            made += 1
        tp = _thumb_path(root, u)
        if not os.path.exists(tp):
            continue
        try:
            with open(tp, "rb") as f:
                out[u] = base64.b64encode(f.read()).decode()
        except OSError:
            continue

    total = sum(len(v) for v in out.values())
    return {"ok": True, "images": out, "count": len(out),
            "bytes": total, "prepared": made}


def op_projects(root: str) -> dict:
    cfg, projlib, store = _bootstrap(root)
    urls = _asset_url_map(store)
    items = []
    for p in projlib.list_all():
        try:
            full = projlib.load(p["id"]) or {}
        except Exception:
            full = {}
        nodes = full.get("nodes") or []
        # 用前几张图当封面
        covers = []
        for n in nodes:
            u = urls.get(n.get("assetId") or "")
            if u and u not in covers:
                covers.append(u)
            if len(covers) >= 4:
                break
        counts = projlib.stage_counts(full) if nodes else {}
        items.append({
            "id": p.get("id"),
            "name": p.get("name") or p.get("id"),
            "note": p.get("note") or "",
            "updated": p.get("updated") or "",
            "nodeCount": len(nodes),
            "covers": covers,
            "counts": counts,
        })
    return {"ok": True, "projects": items}


def op_projectOpen(root: str, pid: str) -> dict:
    cfg, projlib, store = _bootstrap(root)
    proj = projlib.load(pid)
    if not proj:
        return {"ok": False, "error": f"没有这个项目: {pid}"}
    urls = _asset_url_map(store)
    medias = _asset_media_map(store)
    nodes = []
    fixed = 0
    for n in proj.get("nodes") or []:
        aid = n.get("assetId") or ""
        url = urls.get(aid, "")
        asp = _image_aspect(root, url)
        w = n.get("w") or 220
        h = n.get("h") or 220

        # 节点尺寸和原图比例对不上 → 纠正。
        #
        # 为什么要纠正：卡片用 object-fit:contain 显示图片，比例不对就会留白，
        # 而留白处透出的是深色画布底 —— 用户看到的就是"生成的图带黑边框"。
        # 早期是写死的 220x220，后来是别处写死的 420x170，都会这样。
        #
        # 为什么安全：用户手动拖大小时锁原图比例，所以拖过的大小
        # 比例一定是对的（不会命中这里）。能命中的都是程序写死的错值。
        if asp and h and abs(w / h - asp) / asp > 0.02:
            if asp >= 1:
                w = round(w, 1)                    # 横图：宽度说了算
                h = round(w / asp, 1)
            else:
                h = round(h, 1)                    # 竖图：高度说了算
                w = round(h * asp, 1)
            n["w"], n["h"] = w, h
            fixed += 1

        nodes.append({
            "id": n.get("id"),
            # 类型：老数据由 nodetypes.infer 推出来（projects.load 已在内存里补过）
            "type": n.get("type") or "asset",
            "assetId": aid,
            "file": url,
            # 素材种类（image/video/audio/file）：画布据此决定用什么画
            "media": medias.get(aid, "image"),
            "kind": n.get("kind") or "image",
            "stage": n.get("stage") or "draft",
            "x": n.get("x") or 0,
            "y": n.get("y") or 0,
            "w": round(w, 1),
            "h": round(h, 1),
            "aspect": round(asp, 4) if asp else None,
            "archive": n.get("archive") or None,
            "name": n.get("name") or "",
            # 生图卡片自己的配置（提示词/模型/尺寸/n）
            "cfg": n.get("cfg") or None,
            # 工作台/分组自己的参数（拆图的 skip/want/names 等）
            "params": n.get("params") or None,
            # 结果叠：整叠的图 url（展开面板要用；首图就是 file）
            "stackFiles": ([urls.get(a) or "" for a in (n.get("params") or {}).get("stack")]
                           if isinstance((n.get("params") or {}).get("stack"), list) else None),
        })

    if fixed:
        projlib.save(proj)
    return {
        "ok": True,
        "project": {
            "id": proj.get("id"),
            "name": proj.get("name"),
            "note": proj.get("note") or "",
            "nodes": nodes,
            "edges": proj.get("edges") or [],
            "view": proj.get("view") or None,
        },
        "stages": projlib.STAGES,
    }


def op_projectNew(root: str, name: str, note: str = "") -> dict:
    cfg, projlib, store = _bootstrap(root)
    name = (name or "").strip()
    if not name:
        return {"ok": False, "error": "项目要有个名字"}
    proj = projlib.create(name, note or "")
    return {"ok": True, "project": {"id": proj.get("id"), "name": proj.get("name")}}


# ══════════════════════════════════════════════════════════════════════
# 回收站：只留 30 天
#
# 删掉的项目是「移到 _trash/」而不是真删（误删过一次全没了）。
# 但回收站不是永久仓库：超过 TRASH_RETENTION_DAYS 天的自动清掉。
#
# 何时清：dispatch 每次请求顺手扫一次（同一数据根每小时最多扫一次），
# 打开回收站时再强制扫一次 —— 不靠用户打开回收站才清，也不用起定时器。
# 判龄用文件 mtime（shutil.move 会保留它），跟界面上「删于」显示的是同一个值。
# ══════════════════════════════════════════════════════════════════════
TRASH_RETENTION_DAYS = 30
_TRASH_PURGE_AT: dict = {}
_TRASH_PURGE_INTERVAL = 3600


def _trash_dir(root: str) -> str:
    return os.path.join(root, "data", "projects", "_trash")


def purge_trash(root: str, now: float | None = None,
                days: int = TRASH_RETENTION_DAYS) -> list[str]:
    """删掉回收站里超过 days 天的项目文件，返回被删的文件名。"""
    trash = _trash_dir(root)
    if not os.path.isdir(trash):
        return []
    now = time.time() if now is None else now
    cutoff = now - days * 86400
    removed: list[str] = []
    for f in sorted(os.listdir(trash)):
        if not f.endswith(".json"):
            continue
        full = os.path.join(trash, f)
        try:
            if os.path.isfile(full) and os.path.getmtime(full) < cutoff:
                os.remove(full)
                removed.append(f)
        except OSError:
            pass                      # 删不掉（被占/没权限）就留到下次
    return removed


def _maybe_purge_trash(root: str) -> list[str]:
    """dispatch 里顺手调用：同一个数据根最多每小时扫一次。"""
    now = time.time()
    if now - _TRASH_PURGE_AT.get(root, 0.0) < _TRASH_PURGE_INTERVAL:
        return []
    _TRASH_PURGE_AT[root] = now
    return purge_trash(root, now=now)


def op_projectDelete(root: str, pid: str) -> dict:
    """删项目 = 移到 data/projects/_trash/，不真删文件。
    教训：项目 JSON 里就是全部画布数据，误删一次全没了（真发生过）。"""
    cfg, projlib, store = _bootstrap(root)
    # pid 先校验：这里手工拼路径，不校验的话
    # pid="../../config/settings" 会把存着 API key 的配置移进回收站。
    if not projlib.is_safe_pid(pid):
        return {"ok": False, "error": f"项目 id 不合法: {pid!r}"}
    src = os.path.join(root, "data", "projects", f"{pid}.json")
    if not os.path.exists(src):
        return {"ok": False, "error": f"没有这个项目文件: {pid}"}

    trash = os.path.join(root, "data", "projects", "_trash")
    os.makedirs(trash, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    dst = os.path.join(trash, f"{pid}.{stamp}.json")

    try:
        shutil.move(src, dst)
        return {"ok": True, "trashed": os.path.relpath(dst, root).replace("\\", "/")}
    except Exception as e:
        return {"ok": False, "error": f"移到回收站失败: {e}"}


def op_projectRestore(root: str, name: str) -> dict:
    """从回收站恢复一个项目。name = 回收站里的文件名。"""
    cfg, projlib, store = _bootstrap(root)
    trash = os.path.join(root, "data", "projects", "_trash")
    # name 也是从外面传进来的，同样要挡住 ../ 之类
    if "/" in str(name) or "\\" in str(name) or not str(name).endswith(".json"):
        return {"ok": False, "error": f"回收站文件名不合法: {name!r}"}
    src = os.path.join(trash, name)
    if not os.path.exists(src):
        return {"ok": False, "error": f"回收站里没有: {name}"}
    pid = name.split(".")[0]
    if not projlib.is_safe_pid(pid):
        return {"ok": False, "error": f"项目 id 不合法: {pid!r}"}
    dst = os.path.join(root, "data", "projects", f"{pid}.json")
    if os.path.exists(dst):
        return {"ok": False, "error": f"项目 {pid} 已存在"}
    try:
        shutil.move(src, dst)
        return {"ok": True, "pid": pid}
    except Exception as e:
        return {"ok": False, "error": str(e)}


def op_projectTrash(root: str) -> dict:
    cfg, projlib, store = _bootstrap(root)
    # 打开回收站时强制清一次（不等每小时那一次）
    purged = purge_trash(root)
    trash = _trash_dir(root)
    now = time.time()
    items = []
    if os.path.isdir(trash):
        for f in sorted(os.listdir(trash), reverse=True):
            if not f.endswith(".json"):
                continue
            full = os.path.join(trash, f)
            try:
                with open(full, encoding="utf-8") as fh:
                    d = json.load(fh)
                mt = os.path.getmtime(full)
                left = (mt + TRASH_RETENTION_DAYS * 86400 - now) / 86400
                items.append({
                    "name": f,
                    "projectName": d.get("name") or f,
                    "nodeCount": len(d.get("nodes") or []),
                    "deletedAt": time.strftime(
                        "%Y-%m-%d %H:%M", time.localtime(mt)),
                    # 还能留几天（0 = 今天到期）；界面显示「还剩 N 天」
                    "daysLeft": max(0, int(math.ceil(left))),
                    "expiresAt": time.strftime(
                        "%Y-%m-%d", time.localtime(mt + TRASH_RETENTION_DAYS * 86400)),
                })
            except Exception:
                items.append({"name": f, "projectName": f, "nodeCount": 0,
                              "deletedAt": ""})
    return {"ok": True, "trash": items, "retentionDays": TRASH_RETENTION_DAYS,
            "purged": len(purged)}


def op_assetImport(root: str, name: str = "", data_base64: str = "",
                   category: str = "导入", state: str = "待定") -> dict:
    """
    把一张外部图片存进素材库（assets/library），返回 assetId。

    为什么需要：拖进来的文件、粘贴的截图，本身只存在于浏览器内存里。
    要先落盘成和生成图一样的素材（图片 + 同名档案件），
    画布才能像引用别的图那样引用它 —— 否则刷新一下就没了。
    """
    import base64

    cfg, projlib, store = _bootstrap(root)
    raw = str(data_base64 or "")
    if "," in raw[:80]:                 # 允许直接传 dataURL
        raw = raw.split(",", 1)[1]

    """
    上限检查必须在解码之前。

    为什么：base64 解码会按输入长度分配内存。不设上限时，
    一次塞几百 MB 的字符串就能把进程打满 —— 本机自己用还好，
    发布给别人用就是别人的机器被拖死。
    150 MB 字符 ≈ 110 MB 图片，远超任何游戏美术素材的合理尺寸。
    """
    MAX_B64 = 150 * 1024 * 1024
    if len(raw) > MAX_B64:
        return {"ok": False,
                "error": f"图片太大（约 {len(raw) / 1048576:.0f} MB），上限 110 MB"}

    try:
        blob = base64.b64decode(raw)
    except Exception as e:
        return {"ok": False, "error": f"图片数据不是合法 base64: {e}"}
    if not blob:
        return {"ok": False, "error": "图片是空的"}

    # 去重交给 store：同一张图粘十次，库里只有一份
    r = store.save_import(name or "粘贴的图.png", blob,
                          category=category or "导入",
                          name=(name or "").rsplit(".", 1)[0],
                          state=state or "待定",
                          dedupe=True)
    if not r.get("ok"):
        return r

    # save_import 回的是 "assets/library/xxx.png"；assetId 用 "imported/<stem>"
    rel = r["file"]
    stem = os.path.splitext(os.path.basename(rel))[0]
    return {"ok": True, "assetId": "imported/" + stem,
            "file": rel, "name": r.get("name") or stem,
            "size": r.get("size") or "", "bytes": len(blob),
            "media": r.get("media") or store.media_of(rel),
            "reused": bool(r.get("reused"))}


def op_projectAddNode(root: str, pid: str, asset_id: str,
                      stage: str = "draft", x=None, y=None) -> dict:
    cfg, projlib, store = _bootstrap(root)
    if not projlib.load(pid):
        return {"ok": False, "error": "项目不存在"}

    urls = _asset_url_map(store)
    url = urls.get(asset_id, "")
    asp = _image_aspect(root, url)
    media = _asset_media_map(store).get(asset_id, "image")
    # 按比例给初始尺寸；视频/音频/文件没有比例，给各自合适的形状
    if media == "video":
        # 视频按容器头里的真实宽高比给尺寸；读不出才退回 16:9
        w, h = _fit_size(asp, 260.0) if asp else (240.0, 135.0)
    elif media == "audio":
        w, h = 240.0, 90.0                # 一条扁的波形/播放条
    elif media == "file":
        w, h = 180.0, 120.0               # 一个文件卡
    else:
        w, h = _fit_size(asp, 200.0)

    # x/y 传了就用（拖进来时落在鼠标位置），没传就让后端找空位
    try:
        px = None if x is None or x == "" else float(x)
        py = None if y is None or y == "" else float(y)
    except (TypeError, ValueError):
        px = py = None

    node = projlib.add_node(pid, asset_id, x=px, y=py, w=w, h=h,
                            stage=stage or "draft")
    if not node:
        return {"ok": False, "error": "加不进去"}
    return {"ok": True, "node": {
        "id": node["id"], "assetId": node["assetId"],
        "file": url,
        "media": media,
        "stage": node["stage"], "x": node["x"], "y": node["y"],
        "w": node["w"], "h": node["h"], "kind": node["kind"],
        "aspect": round(asp, 4) if asp else None,
    }}


def op_projectRename(root: str, pid: str, node_id: str, name: str = "") -> dict:
    """给画布上的节点改名。"""
    cfg, projlib, store = _bootstrap(root)
    node = projlib.set_node_name(pid, node_id, name)
    if node is None:
        return {"ok": False, "error": "改不了（节点不存在）"}
    return {"ok": True, "node": {"id": node["id"], "name": node.get("name", "")}}


def op_edgeAdd(root: str, pid: str, frm: str = "", to: str = "", **kw) -> dict:
    """
    连一条线。frm 也可以写成 "from"（JSON 里的自然写法）—— 这里都收。

    这条线的意义不是「好看」：它把「这张图是这次生成的第 N 张参考」
    变成结构。生成时按 from 的顺序决定 image_urls 的顺序。
    """
    cfg, projlib, store = _bootstrap(root)
    a = str(frm or kw.get("from") or "").strip()
    b = str(to or "").strip()
    if not a or not b:
        return {"ok": False, "error": "from / to 都要给"}

    """
    连线前查种类：生图卡片和工作台现在只吃**图片**。

    不查的话，把视频/音频拖到生图卡片上会"连上去"，
    然后按生成时才发现参考图不对 —— 那时用户已经在等出图了。
    宁可当场拒绝，并说清为什么。
    """
    proj = projlib.load(pid) or {}
    by_id = {n.get("id"): n for n in proj.get("nodes") or []}
    import nodetypes
    media_map = _asset_media_map(store)
    src_media = media_map.get((by_id.get(a) or {}).get("assetId") or "", "image")
    dst_type = nodetypes.infer(by_id.get(b) or {})
    if dst_type in ("gen", "workbench") and src_media != "image":
        names = {"video": "视频", "audio": "音频", "file": "文件"}
        target = "生图卡片" if dst_type == "gen" else "工作台"
        return {"ok": False,
                "error": f"{names.get(src_media, '这种素材')}不能连到{target}上 —— 那里只吃图片"}

    edge = projlib.add_edge(pid, a, b)
    if not edge:
        return {"ok": False, "error": "连不上（节点不存在，或连的是自己）"}
    return {"ok": True, "edge": edge}


def op_edgeRemove(root: str, pid: str, edge_id: str = "", frm: str = "",
                  to: str = "", **kw) -> dict:
    cfg, projlib, store = _bootstrap(root)
    a = str(frm or kw.get("from") or "").strip()
    ok = projlib.remove_edge(pid, str(edge_id or ""), a, str(to or ""))
    if not ok:
        return {"ok": False, "error": "没有这条线"}
    return {"ok": True}


def op_genAdd(root: str, pid: str, x=None, y=None, prompt: str = "",
              model: str = "", provider: str = "", size: str = "",
              resolution: str = "", n: int = 1, kind: str = "image",
              duration: str = "") -> dict:
    """在画布上放一张生图卡片。"""
    cfg, projlib, store = _bootstrap(root)
    node = projlib.add_gen_card(pid, x=x, y=y, cfg={
        "prompt": prompt, "model": model, "provider": provider,
        "size": size, "resolution": resolution, "n": n,
        "kind": kind or "image", "duration": duration,
    })
    if not node:
        return {"ok": False, "error": "加不进去"}
    # MJ 卡片：新卡片从「用户最后一次选的 MJ 参数」开始（存在 settings.defaults.mj）
    if _is_mj_card(cfg, node.get("cfg") or {}):
        dp = _mj_default_params(cfg)
        if dp:
            node = projlib.update_node(pid, node["id"], {"params": dp}) or node
    return {"ok": True, "node": node}


# ══════════════════════════════════════════════════════════════════════
# MJ 参数（src/mjparams.py 是参数表的唯一出处）
# ══════════════════════════════════════════════════════════════════════
def _mj_default_params(cfgmod) -> dict:
    """用户最后一次选的 MJ 参数（settings.json → defaults.mj.params）。"""
    d = (cfgmod.load().get("defaults") or {}).get("mj") or {}
    p = d.get("params") if isinstance(d, dict) else {}
    if not isinstance(p, dict):
        return {}
    return {str(k): str(v) for k, v in p.items() if v is not None}


def _mj_save_defaults(cfgmod, params: dict) -> None:
    """记住「最后一次选择」：下次新卡片 / 切到 MJ 模型时从它开始。

    只存 MJ 参数（不含任何 key / 用户隐私）；空 dict 也存 —— 表示回到默认。
    """
    data = cfgmod.load()
    defaults = data.setdefault("defaults", {})
    defaults["mj"] = {"params": {str(k): str(v) for k, v in (params or {}).items()
                                 if v is not None}}
    cfgmod.save(data)


def _is_mj_card(cfgmod, c: dict) -> bool:
    """这张卡片这次是不是走 MJ 通道：图片类型 + 模型是 MJ 系（含跟随设置）。"""
    if str(c.get("kind") or "image") != "image":
        return False
    model = str(c.get("model") or "").strip()
    if not model:
        provider = str(c.get("provider") or "").strip() \
            or str(cfgmod.load().get("active") or "")
        model = cfgmod.default_of_kind(provider, "image")
    return bool(model) and cfgmod.is_mj_model(model)


def op_mjSpec(root: str) -> dict:
    """MJ 参数声明（版本清单 / 范围 / 版本支持表）—— 前端只按它画控件。"""
    _bootstrap(root)
    import mjparams
    return mjparams.spec()


# ══════════════════════════════════════════════════════════════════════
# MJ 风格库（可视化选风格）：<数据根>/data/styles.json
#
# 每条风格 = 名字 + P 值（MJ 的 personalize code，--p / --profile）+ 参考图 + 效果示例。
# 为什么放数据根而不是插件里：P 值（情绪板 code）是跟 MJ 账号绑定的，
# 别人拿到也没用；它是用户自己的东西（跟项目/素材一样备份、跟着数据根走）。
# 结构（全部可选除 name/code）：
#   { "id": "example-style", "name": "示例风格", "code": "m…",
#     "note": "情绪板说明", "cover": "assets/styles/…jpg",
#     "refs": ["assets/library/…png"], "examples": ["assets/generated/…png"] }
# 图片路径都相对数据根。返回缩略图（data:image/jpeg;base64），前端直接显示。
# ══════════════════════════════════════════════════════════════════════
STYLES_FILE = "data/styles.json"


def _style_thumb(root: str, rel: str, max_side: int = 360) -> str:
    """一张参考图 → data:image/jpeg;base64（小缩略图，最长边 max_side）。

    只给风格库的预览用：现缩现编码、不落盘（不污染 assets/thumbs）。
    找不到 / 不是图 → 空串。
    """
    import base64
    import io
    rel_url = "/" + str(rel or "").replace("\\", "/").lstrip("/")
    src = os.path.join(root, *rel_url.split("/"))
    if not os.path.isfile(src):
        return ""
    try:
        from PIL import Image
        with Image.open(src) as im:
            im = im.convert("RGB")
            w, h = im.size
            if max(w, h) > max_side:
                k = max_side / float(max(w, h))
                im = im.resize((max(1, int(w * k)), max(1, int(h * k))), Image.LANCZOS)
            buf = io.BytesIO()
            im.save(buf, format="JPEG", quality=82, optimize=True)
        return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()
    except Exception:                                          # noqa: BLE001
        return ""


def op_mjStyles(root: str) -> dict:
    """风格库（只读）：[{id, name, code, note, cover, refs:[{path,thumb}]}]

    只返回预览要用的：封面 + 情绪板参考图 + P 值。styles.json 里还可以有
    examples（效果示例图）—— 那是资料，不再塞进返回（用户说不用显示）。
    """
    _bootstrap(root)
    path = os.path.join(root, *STYLES_FILE.split("/"))
    if not os.path.isfile(path):
        return {"ok": True, "styles": []}
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception as e:                                      # noqa: BLE001
        return {"ok": True, "styles": [], "error": f"读不到风格库: {e}"}
    styles = []
    for s in (data.get("styles") or []):
        if not isinstance(s, dict):
            continue
        name = str(s.get("name") or "").strip()
        code = str(s.get("code") or "").strip()
        if not name or not code:
            continue
        imgs = []
        for x in (s.get("refs") or []):
            t = _style_thumb(root, str(x))
            if t:
                imgs.append({"path": str(x), "thumb": t})
        cover = _style_thumb(root, str(s.get("cover") or "")) if s.get("cover") else ""
        if not cover and imgs:
            cover = imgs[0]["thumb"]
        styles.append({
            "id": str(s.get("id") or code),
            "name": name,
            "code": code,
            "note": str(s.get("note") or ""),
            "cover": cover,
            # 封面原图路径（编辑时要回传；cover 只是缩略图 dataURL）
            "coverPath": str(s.get("cover") or ""),
            "refs": imgs,
        })
    return {"ok": True, "styles": styles}


def _style_path_ok(root: str, rel) -> str | None:
    """风格库里的图片路径：必须相对数据根、在 assets/ 下面、不能 ../ 逃出去。
    合法返回规范化后的相对路径（assets/...），不合法返回 None。"""
    s = str(rel or "").replace("\\", "/").strip().lstrip("/")
    if not s:
        return ""
    if ".." in s.split("/"):
        return None
    if not s.startswith("assets/"):
        return None
    rr = os.path.realpath(root)
    full = os.path.realpath(os.path.join(root, *s.split("/")))
    if not full.startswith(rr + os.sep):
        return None
    return s


def _read_styles_raw(root: str) -> dict:
    path = os.path.join(root, *STYLES_FILE.split("/"))
    if not os.path.isfile(path):
        return {"version": 1, "styles": []}
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
        if not isinstance(data, dict) or not isinstance(data.get("styles"), list):
            return {"version": 1, "styles": []}
        return data
    except Exception:                                           # noqa: BLE001
        return {"version": 1, "styles": []}


def _write_styles_raw(root: str, data: dict) -> None:
    path = os.path.join(root, *STYLES_FILE.split("/"))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def op_mjStyleSave(root: str, style: dict | None = None) -> dict:
    """新建 / 修改一条风格（名字 + P 值 + 备注 + 参考图 / 封面）。

    用户 2026-12-27：情绪板可以无限创建 —— 风格库要能自己加、改、删。
    style.id 存在 → 改那一条；没有 id → 新建（分配 id）。
    图片路径只收 assets/ 下的相对路径；删掉不再引用的图不删文件。
    """
    _bootstrap(root)
    s = style if isinstance(style, dict) else {}
    name = str(s.get("name") or "").strip()[:80]
    code = " ".join(str(s.get("code") or "").split())[:300]
    note = str(s.get("note") or "").strip()[:800]
    if not name:
        return {"ok": False, "error": "风格要有名字"}
    if not code:
        return {"ok": False, "error": "风格要有 P 值（personalize code）"}
    refs_in = s.get("refs") if isinstance(s.get("refs"), list) else []
    refs = []
    for r in refs_in[:16]:
        p = _style_path_ok(root, r)
        if p is None:
            return {"ok": False, "error": f"参考图路径不合法: {r!r}"}
        if p and p not in refs:
            refs.append(p)
    cover_raw = s.get("cover")
    if isinstance(cover_raw, dict):
        cover_raw = cover_raw.get("path") or ""
    cover = _style_path_ok(root, cover_raw)
    if cover is None:
        return {"ok": False, "error": f"封面路径不合法: {cover_raw!r}"}
    data = _read_styles_raw(root)
    styles = data["styles"]
    sid = str(s.get("id") or "").strip()
    idx = next((i for i, x in enumerate(styles) if isinstance(x, dict) and str(x.get("id") or "") == sid), -1) if sid else -1
    if idx >= 0:
        rec = dict(styles[idx])
    else:
        if not sid:
            sid = "st-" + uuid.uuid4().hex[:10]
        rec = {"id": sid}
    rec.update({"id": sid, "name": name, "code": code, "note": note,
                "cover": cover, "refs": refs})
    if idx >= 0:
        styles[idx] = rec
    else:
        styles.append(rec)
    _write_styles_raw(root, data)
    return {"ok": True, "id": sid, "styles": op_mjStyles(root).get("styles", [])}


def op_mjStyleDelete(root: str, id: str = "") -> dict:
    """从风格库删掉一条（不动图片文件、不动已经套用在卡片上的 personalize）。"""
    _bootstrap(root)
    sid = str(id or "").strip()
    data = _read_styles_raw(root)
    before = len(data["styles"])
    data["styles"] = [x for x in data["styles"]
                      if not (isinstance(x, dict) and str(x.get("id") or "") == sid)]
    if len(data["styles"]) == before:
        return {"ok": False, "error": "风格库里没有这一条"}
    _write_styles_raw(root, data)
    return {"ok": True, "styles": op_mjStyles(root).get("styles", [])}


def op_genUpdate(root: str, pid: str, node_id: str, cfg: dict | None = None,
                 **kw) -> dict:
    """改生图卡片的配置。cfg 里可以只有一项（例如只改 prompt）。"""
    c, projlib, store = _bootstrap(root)
    patch = dict(cfg or {})
    for k in ("prompt", "model", "provider", "size", "resolution", "n", "stage",
              "kind", "duration"):
        if kw.get(k) not in (None, ""):
            patch[k] = kw[k]
    node = projlib.update_node(pid, node_id, patch)
    if node is None:
        return {"ok": False, "error": "改不了（节点不存在）"}
    nc = node.get("cfg") or {}
    if "params" in patch and _is_mj_card(c, nc):
        # 用户刚改了 MJ 参数 → 记住这次的选择
        _mj_save_defaults(c, nc.get("params") or {})
    elif ("model" in patch or "provider" in patch) and not (nc.get("params") or {}) \
            and _is_mj_card(c, nc):
        # 刚切到 MJ 模型、卡片还没参数 → 用「最后一次选择」
        dp = _mj_default_params(c)
        if dp:
            node = projlib.update_node(pid, node_id, {"params": dp}) or node
    return {"ok": True, "node": {"id": node["id"], "cfg": node.get("cfg") or {}}}


def op_nodeClone(root: str, pid: str, node_id: str) -> dict:
    """
    复制一个节点（卡片会把连进来的线一起复制）。
    「再生成一版」应该复制卡片，而不是在原件上改 —— 否则上一版就没了。
    """
    cfg, projlib, store = _bootstrap(root)
    node = projlib.clone_node(pid, node_id)
    if not node:
        return {"ok": False, "error": "复制不了（节点不存在）"}
    return {"ok": True, "node": {
        "id": node["id"], "type": node.get("type"), "kind": node.get("kind"),
        "assetId": node.get("assetId"),
        "x": node["x"], "y": node["y"], "w": node["w"], "h": node["h"],
        "stage": node.get("stage"), "name": node.get("name") or "",
        "params": node.get("params") or None,
    }}


def _gen_preview(cfg, card: dict, prompt: str, refs: list, mock: bool) -> dict:
    """把"这次要发什么"整理成一份能看的清单（只读，不发请求）。

    为什么要在后端算：参考图的**顺序**只存在后端（边是按插入顺序排的），
    价格和默认模型也在配置里。前端拼不出来，拼出来也会和后端分叉。
    """
    c = card.get("cfg") or {}
    kind = str(c.get("kind") or "image")
    provider = str(c.get("provider") or "").strip() or str(cfg.load().get("active") or "")
    model = str(c.get("model") or "").strip() or cfg.default_of_kind(provider, kind) or ""
    try:
        n = max(1, int(c.get("n") or 1))
    except (TypeError, ValueError):
        n = 1

    price = cfg.price_of(provider, model)
    # MJ 卡片：把生效参数写成原生 --flag 给预览看；repeat 会让花费 ×N
    mj_info = None
    repeat = 1
    try:
        import mjparams
        if kind == "image" and cfg.is_mj_model(model):
            cparams = c.get("params") or {}
            size_s = str(c.get("size") or "")
            # 提示词里写的 flag 优先于卡片上存的参数 —— 面板/预览/花费都按同一份
            merged = mjparams.merge_params(cparams, prompt)
            eff = mjparams.effective(merged)
            try:
                repeat = max(1, int(eff.get("repeat") or 1))
            except (TypeError, ValueError):
                repeat = 1
            body, _desc, report = mjparams.to_body(cparams, prompt, size=size_s)
            # image_urls 是用户的图（data URI），不往预览里塞
            body.pop("image_urls", None)
            mj_info = {
                "flags": mjparams.flags(cparams, size_s, prompt=prompt),
                "dropped": report.get("dropped") or [],
                "notes": report.get("notes") or [],
                "repeat": repeat,
                "body": body,
                # 哪些参数是从提示词的 flag 解析出来的（面板高亮用得到）
                "fromPrompt": report.get("fromPrompt") or [],
            }
    except Exception:                                  # noqa: BLE001
        mj_info = None
    estimate = None
    if price:
        estimate = {
            "perCall": price["price"],
            "total": round(price["price"] * n * repeat, 4),
            "currency": price.get("currency") or "USD",
            "unit": price.get("unit") or "次",
            "from": bool(price.get("from")),
            "n": n,
            "repeat": repeat,
        }

    # 参考图：按连线顺序编号 —— 提示词里说的「图片1」就是这个位次
    refs_out = [{
        "order": i + 1,
        "assetId": aid,
        "name": str(aid).split("/")[-1],
    } for i, aid in enumerate(refs)]

    # 现在只有图片通道会把参考图发出去；视频/音频的参考图还没接。
    refs_used = kind == "image"
    note = ""
    if refs_out and not refs_used:
        note = f"{kind} 通道现在还不发参考图 —— 这 {len(refs_out)} 张只会留在画布上"
    elif not refs_out:
        note = "没有参考图：这是纯文生图"

    return {
        "kind": kind,
        "provider": provider,
        "model": model,
        "size": str(c.get("size") or ""),
        "resolution": str(c.get("resolution") or ""),
        "duration": str(c.get("duration") or ""),
        "n": n,
        "prompt": prompt,
        "promptLength": len(prompt),
        "refs": refs_out,
        "refsUsed": refs_used,
        "estimate": estimate,
        "mock": bool(mock),
        "note": note,
        "mj": mj_info,
    }


def op_genPrep(root: str, pid: str, node_id: str, mock: bool | None = None) -> dict:
    """
    准备一次生成：把生图卡片 + 连进它的图，摊成 generate_once 要的参数。

    为什么要多这一步（而不是前端自己拼）：连线的**顺序**就是参考图的顺序。
    顺序只存在后端（边的插入顺序），前端不该猜。所以在这里定。

    返回 refs = 上游节点的 assetId 列表，按连线先后排。
    """
    cfg, projlib, store = _bootstrap(root)
    # mock 没被明确指定时，跟随设置页那个开关（预览里要如实说"这次花不花钱"）
    if mock is None:
        mock = cfg.mock_on()
    proj = projlib.load(pid)
    if not proj:
        return {"ok": False, "error": "项目不存在"}

    nodes = {n.get("id"): n for n in proj.get("nodes") or []}
    card = nodes.get(node_id)
    if not card:
        return {"ok": False, "error": "画布上没有这张生图卡片"}
    if (card.get("kind") or "") != "gen":
        return {"ok": False, "error": f"这个节点不是生图卡片（kind={card.get('kind')}）"}

    c = card.get("cfg") or {}
    prompt = str(c.get("prompt") or "").strip()
    if not prompt:
        return {"ok": False, "error": "生图卡片还没写提示词"}

    refs = []
    for e in proj.get("edges") or []:
        if e.get("to") != node_id:
            continue
        up = nodes.get(e.get("from"))
        if not up:
            continue
        aid = up.get("assetId") or ""
        if aid:                      # 生图卡片不能当参考图（它没有文件）
            refs.append(aid)

    if not refs:
        return {"ok": False,
                "error": "这张卡片上没有连参考图（也可以连，纯文生图）",
                "noRefs": True,
                "prompt": prompt,
                "kind": c.get("kind") or "image",
                "model": c.get("model") or "",
                "size": c.get("size") or "",
                "resolution": c.get("resolution") or "",
                "duration": c.get("duration") or "",
                "n": c.get("n") or 1,
                "params": c.get("params") or {},
                "mj": _is_mj_card(cfg, c),
                "preview": _gen_preview(cfg, card, prompt, [], mock),
                "refs": []}

    return {
        "ok": True,
        "pid": pid, "nodeId": node_id,
        "project_root": root,
        "project": pid, "genNode": node_id,
        "stage": card.get("stage") or "draft",
        "prompt": prompt,
        "kind": c.get("kind") or "image",
        "model": c.get("model") or "",
        "provider": c.get("provider") or "",
        "size": c.get("size") or "",
        "resolution": c.get("resolution") or "",
        "duration": c.get("duration") or "",
        "n": c.get("n") or 1,
        # MJ 卡片参数（版本 / stylize / …）：genRun 要原样带过去
        "params": c.get("params") or {},
        "mj": _is_mj_card(cfg, c),
        "preview": _gen_preview(cfg, card, prompt, refs, mock),
        "refs": refs,
        "mock": bool(mock),
    }


def op_archiveUpdate(root: str, pid: str, node_id: str, patch: dict | None = None,
                     **kw) -> dict:
    """改一个节点的档案。patch 里按段传：judge / rel / dest / birth。"""
    cfg, projlib, store = _bootstrap(root)
    p = patch if isinstance(patch, dict) else {}
    # 也允许扁平写法：judge_state=采用
    if kw.get("judge_state"):
        p = dict(p)
        p["judge"] = {**(p.get("judge") or {}), "state": kw["judge_state"]}
    node = projlib.update_archive(pid, node_id, p)
    if node is None:
        return {"ok": False, "error": "改不了（节点不存在，或判定状态非法）"}
    return {"ok": True, "node": {"id": node["id"], "archive": node.get("archive")}}


def op_archiveFind(root: str, pid: str, **kw) -> dict:
    """
    按档案字段查节点。例如：
      {"op":"archiveFind","pid":"...","judge_state":"采用"}
      {"op":"archiveFind","pid":"...","recipe":"example-hero"}
      {"op":"archiveFind","pid":"...","ref":"thumb/hero_a_ref"}
    """
    cfg, projlib, store = _bootstrap(root)
    want = {k: v for k, v in kw.items() if v not in (None, "")}
    hits = projlib.find_by_archive(pid, **want)
    return {"ok": True, "count": len(hits),
            "nodes": [{"id": n["id"], "assetId": n.get("assetId"),
                       "stage": n.get("stage"),
                       "archive": n.get("archive")} for n in hits]}


def op_archiveStates(root: str, pid: str) -> dict:
    """统计各判定状态多少个 —— 面板直接用。"""
    cfg, projlib, store = _bootstrap(root)
    try:
        import archive as arcmod
        states = arcmod.JUDGE_STATES
    except Exception:
        states = ["候选", "试稿", "采用", "弃"]

    proj = projlib.load(pid) or {}
    counts = {s: 0 for s in states}
    for n in proj.get("nodes") or []:
        a = n.get("archive") or {}
        st = (a.get("judge") or {}).get("state") or "候选"
        counts[st] = counts.get(st, 0) + 1
    return {"ok": True, "states": states, "counts": counts}


def op_projectRemoveNode(root: str, pid: str, node_id: str) -> dict:
    cfg, projlib, store = _bootstrap(root)
    return {"ok": bool(projlib.remove_node(pid, node_id))}


def op_projectMove(root: str, pid: str, moves: list, view: dict | None = None) -> dict:
    """
    moves = [{nodeId, x, y, stage, w?, h?}] —— 批量写回。

    w/h 是可选的：只有"按媒体真实比例纠正卡片尺寸"才用得上
    （视频读不出尺寸时，前端播一次拿到 videoWidth 再写回来）。
    """
    cfg, projlib, store = _bootstrap(root)
    proj = projlib.load(pid)
    if not proj:
        return {"ok": False, "error": "项目不存在"}
    by_id = {n["id"]: n for n in (proj.get("nodes") or [])}
    n = 0
    for m in moves or []:
        node = by_id.get(m.get("nodeId"))
        if not node:
            continue
        if m.get("x") is not None:
            node["x"] = round(float(m["x"]), 1)
        if m.get("y") is not None:
            node["y"] = round(float(m["y"]), 1)
        # 尺寸：两个都给才动，避免只改一边把卡片拉变形
        if m.get("w") is not None and m.get("h") is not None:
            try:
                nw, nh = float(m["w"]), float(m["h"])
                if nw >= 24 and nh >= 24:          # 小到看不见的不收
                    node["w"] = round(nw, 1)
                    node["h"] = round(nh, 1)
                    if m.get("aspect"):
                        node["aspect"] = round(float(m["aspect"]), 4)
            except (TypeError, ValueError):
                pass
        if m.get("stage") in projlib.STAGE_IDS:
            node["stage"] = m["stage"]
        n += 1
    if view:
        proj["view"] = {"x": round(float(view.get("x", 0)), 1),
                        "y": round(float(view.get("y", 0)), 1),
                        "z": round(float(view.get("z", 1)), 3)}
    if n or view:
        projlib.save(proj)
    return {"ok": True, "updated": n}


# ----------------------------------------------------------------------
def op_recipes(root: str) -> dict:
    """风格码列表。原先在 query.py，合并过来后少一个进程边界。"""
    cfg, projlib, store = _bootstrap(root)
    from pathlib import Path
    from recipe import load_recipe

    out = []
    for p in sorted((Path(root) / "recipes").glob("*.yaml")):
        try:
            r = load_recipe(p)
        except Exception:
            continue
        out.append({
            "id": r.get("id") or p.stem,
            "name": r.get("name") or p.stem,
            "description": (r.get("description") or "").strip(),
            "presets": sorted((r.get("presets") or {}).keys()),
            "slots": list((r.get("slots") or {}).keys()),
            "role": "style-code",
        })
    return {"ok": True, "recipes": out}


def op_generated(root: str, limit: int = 200) -> dict:
    """最近的生成结果（带 sidecar 里的配方/模型/是否 mock）。"""
    cfg, projlib, store = _bootstrap(root)
    from pathlib import Path
    d = Path(root) / "assets" / "generated"
    if not d.exists():
        return {"ok": True, "files": []}
    items = []
    pngs = sorted(d.glob("*.png"), key=lambda x: x.stat().st_mtime, reverse=True)
    for p in pngs[:max(1, int(limit or 200))]:
        meta = {}
        side = p.with_suffix(".json")
        if side.exists():
            try:
                meta = json.loads(side.read_text(encoding="utf-8"))
            except (json.JSONDecodeError, OSError):
                meta = {}
        items.append({
            "name": p.name,
            "path": str(p).replace("\\", "/"),
            "mtime": int(p.stat().st_mtime),
            "recipe": meta.get("recipe"),
            "preset": meta.get("preset"),
            "model": meta.get("model"),
            "mock": (meta.get("raw") or {}).get("mode") == "mock",
        })
    return {"ok": True, "files": items}


def op_assets(root: str, limit: int = 300, kind: str = "", state: str = "",
              category: str = "", query: str = "") -> dict:
    """
    素材库：所有可用的图。

    筛选放在后端：前端只管显示，不在 JS 里重写一遍"分类/状态怎么算"。
    搜索也在这儿 —— 素材量级是几百张，一次全发比分页简单，且断线重连不用记状态。
    """
    cfg, projlib, store = _bootstrap(root)
    q = str(query or "").strip().lower()
    items = []
    for a in store.scan():
        url = (a.get("url") or "").lstrip("/")
        if not url:
            continue
        if kind and (a.get("kind") or "") != kind:
            continue
        if state and (a.get("state") or "") != state:
            continue
        if category and (a.get("category") or "未分类") != category:
            continue
        if q:
            hay = " ".join(str(a.get(k) or "") for k in
                           ("name", "category", "state", "preset", "prompt", "note"))
            if q not in hay.lower():
                continue
        items.append({
            "id": a.get("id"),
            "file": url,
            "name": a.get("name") or "",
            "category": a.get("category") or "未分类",
            "state": a.get("state") or "",
            "kind": a.get("kind") or "",
            "recipe": a.get("recipe") or "",
            "preset": a.get("preset") or "",
            "size": a.get("size") or "",
            "note": a.get("note") or "",
            "mtime": a.get("mtime") or 0,
            # 案例图是只读的（别人的产出，没有档案件）
            "editable": bool(a.get("editable")),
        })
        if len(items) >= max(1, int(limit or 300)):
            break
    return {"ok": True, "assets": items,
            "categories": store.categories(),
            "states": list(store.STATES),
            "kinds": ["generated", "imported", "case"]}


def _asset_refs(root: str, asset_id: str) -> list:
    """
    哪些项目 / 节点正在用这张素材。

    为什么要查：删素材会把画布上那个节点变成空图 —— 用户看到的是"图没了"，
    但他只以为自己删了素材库里的一份。宁可拒绝删除并说清楚。
    一次扫完所有项目，不做 N 次 list_all。
    """
    out = []
    d = os.path.join(root, "data", "projects")
    if not os.path.isdir(d):
        return out
    for f in os.listdir(d):
        if not f.endswith(".json"):
            continue
        try:
            with open(os.path.join(d, f), encoding="utf-8") as fh:
                p = json.load(fh)
        except Exception:
            continue
        for n in p.get("nodes") or []:
            if (n.get("assetId") or "") == asset_id:
                out.append({"pid": p.get("id") or f[:-5],
                            "project": p.get("name") or p.get("id") or "",
                            "nodeId": n.get("id") or ""})
    return out


def op_videoPoster(root: str, path: str, data_base64: str = "") -> dict:
    """
    存前端截的视频首帧（jpg）当封面。

    为什么由前端截：浏览器已经解码过那一帧，画到 canvas 上就是现成的；
    后端要截得装 ffmpeg（不是必装件）。这里只负责落盘 + 以后按需回传。

    幂等：同一路径反复传会覆盖 —— 用户换了视频（同名替换）时正好要新封面。
    """
    cfg, projlib, store = _bootstrap(root)
    rel = str(path or "").strip().replace("\\", "/").lstrip("/")
    if not rel or ".." in rel:
        return {"ok": False, "error": "path 不合法"}
    raw = str(data_base64 or "")
    if "," in raw[:80]:
        raw = raw.split(",", 1)[1]
    try:
        import base64 as _b64
        blob = _b64.b64decode(raw)
    except Exception as e:
        return {"ok": False, "error": f"不是合法 base64: {e}"}
    if not blob:
        return {"ok": False, "error": "空数据"}
    if len(blob) > 4 * 1024 * 1024:
        return {"ok": False, "error": "封面太大（上限 4MB）"}
    dst = _video_poster_path(root, rel)
    try:
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        with open(dst, "wb") as f:
            f.write(blob)
    except OSError as e:
        return {"ok": False, "error": f"写不了封面: {e}"}
    return {"ok": True, "file": os.path.relpath(dst, root).replace("\\", "/")}


def op_assetUpdate(root: str, asset_id: str, patch: dict | None = None,
                   **kw) -> dict:
    """改素材的名字 / 分类 / 状态 / 备注。只改同名档案件，不动图。"""
    cfg, projlib, store = _bootstrap(root)
    aid = str(asset_id or "").strip()
    if not aid:
        return {"ok": False, "error": "要指定 asset_id"}
    body = dict(patch or {})
    for k in ("name", "category", "state", "note"):
        if k in kw and kw[k] is not None:
            body[k] = kw[k]
    if not body:
        return {"ok": False, "error": "没有要改的字段"}
    return store.update(aid, body)


def op_assetDelete(root: str, asset_id: str) -> dict:
    """
    删素材（图 + 档案件 + 缩略图）。

    被画布引用时**拒绝**：删了会让那些节点变成空图，而用户以为自己只删了库里一份。
    真要删，先把它从画布移除。
    """
    cfg, projlib, store = _bootstrap(root)
    aid = str(asset_id or "").strip()
    if not aid:
        return {"ok": False, "error": "要指定 asset_id"}

    refs = _asset_refs(root, aid)
    if refs:
        return {"ok": False,
                "error": f"还有 {len(refs)} 处画布在用这张图，先从那些画布移除再删",
                "usedBy": refs}
    return store.delete(aid)


def op_assetUsedIn(root: str, asset_id: str) -> dict:
    """这张素材被哪些画布引用（删之前先看，或者想知道它用在哪）。"""
    _bootstrap(root)
    return {"ok": True, "usedBy": _asset_refs(root, str(asset_id or ""))}


def op_config(root: str) -> dict:
    cfg, projlib, store = _bootstrap(root)
    v = cfg.public_view()
    return {"ok": True, "config": v}


def op_configSave(root: str, body: dict | None = None, **kw) -> dict:
    """改一家供应商的配置。

    **两种参数形态都收**：扁平字段（前端就是这么发的：{"provider","model",…}）
    或者包在 body 里。

    原先只声明 body，而 dispatch 会把 body **摊平**再传 ——
    于是这个 op 一按「保存」就报 unexpected keyword argument 'provider'，
    设置页的保存从上线起就是坏的（2026-12-24 发现）。llmSave 同一个毛病。
    """
    cfg, projlib, store = _bootstrap(root)
    data = cfg.load()
    body = dict(body or {})
    body.update({k: v for k, v in kw.items() if v is not None})

    pid = body.get("provider")
    if pid and pid in cfg.PROVIDERS:
        slot = data["providers"].setdefault(pid, {})
        for k in ("base", "model", "size"):
            if k in body and body[k] is not None:
                slot[k] = body[k]
        if "key" in body and body["key"]:
            slot["key"] = str(body["key"]).strip()
        if body.get("clear_key"):
            slot["key"] = ""
        if body.get("models"):
            slot["models"] = body["models"]
        # 手填的默认模型也要进目录并标成已用，否则「只用勾选的」会把它挡在外面
        if body.get("model"):
            cfg.touch_catalog(pid, slot, on_model=str(body["model"]))
    if body.get("active") in cfg.PROVIDERS:
        data["active"] = body["active"]
    cfg.save(data)
    return {"ok": True, "config": cfg.public_view()}


def op_modelsSave(root: str, pid: str, items: list | None = None,
                  model: str = "", price_meta: dict | None = None) -> dict:
    """存一张供应商的模型目录：哪些模型、归哪一类、勾了哪些、哪个是默认。

    前端只在这一个动作上落盘（点「完成」时）。拉取本身不写配置 ——
    拉到一半关掉窗口，不该把配置改成一半。
    """
    cfg, projlib, store = _bootstrap(root)
    if pid not in cfg.PROVIDERS:
        return {"ok": False, "error": f"未知供应商 {pid}",
                "available": list(cfg.PROVIDERS)}
    v = cfg.save_picked(pid, items or [], model, price_meta)
    return {"ok": True, "config": v}


def op_fetchModels(root: str, pid: str) -> dict:
    """拉一家的模型清单。

    **这个 op 本身一定成功**：拉不到是「结果里的事」，写在 error 字段里，
    由前端决定怎么显示 —— 顺便还能把内置清单摆出来给人勾。

    以前写成 ``{"ok": True, **r}``，r 里的 ``ok: False`` 会把外层覆盖掉，
    于是「拉不到就退回内置清单」这条设计从来没生效过：客户端直接当成调用失败，
    连清单都拿不到。现在分开说：``ok`` 永远是 True（这个动作跑完了），
    ``fetchOk`` 才是「真从 API 拉到了没有」。
    """
    cfg, projlib, store = _bootstrap(root)
    r = cfg.fetch_models(pid)
    return {**r, "ok": True, "fetchOk": bool(r.get("ok"))}


def op_llmSave(root: str, body: dict | None = None, **kw) -> dict:
    cfg, projlib, store = _bootstrap(root)
    patch = dict(body or {})
    patch.update({k: v for k, v in kw.items() if v is not None})
    return {"ok": True, "llm": cfg.save_llm(patch)}


def op_setMock(root: str, on: bool) -> dict:
    cfg, projlib, store = _bootstrap(root)
    cfg.set_mock(bool(on))
    return {"ok": True, "mock": cfg.mock_on()}


# ══════════════════════════════════════════════════════════════════════
# 环境体检
#
# 新用户第一分钟最常撞的几堵墙：python 不在 PATH、Pillow 没装、
# 目录不能写、key 没填。它们以前散落在设置页和报错里 ——
# 这里做成一次「体检」，每条都给「现在是什么」+「该做什么」。
#
# 只读：不装东西、不改配置、不联网。severity 只有三档：
#   ok / warn（不影响用，但要知道）/ fail（这条路现在走不通）
# ══════════════════════════════════════════════════════════════════════
def op_envCheck(root: str) -> dict:
    cfg, projlib, store = _bootstrap(root)
    checks: list[dict] = []

    def add(key: str, label: str, state: str, detail: str, hint: str = "") -> None:
        """state 只有三档：ok / warn（不影响用，但要知道）/ fail（这条路走不通）。"""
        checks.append({"key": key, "label": label, "state": state,
                       "detail": detail, "hint": hint})

    # 1. Python 版本（代码用了 X | None 与 list[str]，要 3.10+）
    v = sys.version_info
    ver = f"{v.major}.{v.minor}.{v.micro}"
    py_ok = (v.major, v.minor) >= (3, 10)
    add("python", "Python", "ok" if py_ok else "fail", ver,
        "" if py_ok else "要 Python 3.10 以上；或在插件设置里把 pythonPath 指到新版 python")

    # 2. Pillow（生图/拆图/占位图都靠它）
    try:
        import PIL  # noqa: F401
        pil_ver = str(getattr(PIL, "__version__", "") or "已安装")
        add("pillow", "Pillow", "ok", pil_ver)
    except Exception as e:                                   # noqa: BLE001
        add("pillow", "Pillow", "fail", "没装（%s）" % type(e).__name__,
            "pip install -r requirements.txt（或 pip install Pillow）")

    # 3. 项目目录可写（设置、项目、素材都写这里）
    import tempfile as _tf
    writable, why = True, ""
    for sub in ("config", "data", "assets"):
        d = os.path.join(root, sub)
        try:
            os.makedirs(d, exist_ok=True)
            with _tf.NamedTemporaryFile(dir=d, prefix=".yh-check-", delete=True) as f:
                f.write(b"ok")
            why = root
        except Exception as e:                               # noqa: BLE001
            writable, why = False, f"{d}：{type(e).__name__}: {e}"
            break
    add("writable", "项目目录可写", "ok" if writable else "fail",
        root if writable else why,
        "" if writable else "在插件配置里换一个 projectRoot（放 data/、assets/、config/），"
                            "或检查这个目录的权限")

    # 4. ffmpeg（可选）：只影响 MOCK 视频占位 / 本地抽帧，API 出视频不依赖它
    ff = shutil.which("ffmpeg")
    add("ffmpeg", "ffmpeg", "ok" if ff else "warn",
        ff if ff else "没找到 —— 只影响 MOCK 视频占位和本地抽帧，不影响 API 真出视频",
        "" if ff else "不需要装；想要能播的 MOCK 视频占位再装，装完放 PATH 里")

    # 5. 供应商 key（至少一家有 key 才能真跑；MOCK 不需要）
    data = cfg.load()
    keys = [pid for pid in cfg.PROVIDERS if cfg.resolve_key(pid)]
    active = data.get("active") or ""
    active_ok = bool(cfg.resolve_key(active)) if active in cfg.PROVIDERS else False
    label_active = (cfg.PROVIDERS.get(active) or {}).get("label") or active
    if keys:
        add("keys", "API key", "ok" if active_ok else "warn",
            f"已配 {len(keys)} 家（当前启用：{label_active}"
            + ("，有 key）" if active_ok else "，但这家没 key）"),
            "" if active_ok else f"给「{label_active}」填 key，或切到已配 key 的那家")
    else:
        add("keys", "API key", "warn",
            "一家都没配（MOCK 不需要 key；真出图必须配）",
            "设置 → 生图供应商 → 选一家 → 填 key → 保存")

    # 6. 当前启用那家有没有勾选的图像模型（没有的话卡片上选不到模型）
    try:
        cat = cfg.catalog_of(active, data["providers"].get(active, {}))
        on_img = [it["id"] for it in cat["items"]
                  if it["on"] and it["kind"] in ("image", "unknown")]
        add("models", "可用图像模型", "ok" if on_img else "warn",
            f"{len(on_img)} 个已勾选" if on_img else "还没勾选图像模型",
            "" if on_img else "设置 → 生图供应商 → 拉取模型 → 勾选要用的图像模型 → 完成")
    except Exception as e:                                   # noqa: BLE001
        add("models", "可用图像模型", "warn", f"读不到目录：{e}",
            "去设置 → 生图供应商 → 拉取模型 重新拉一次")

    bad = sum(1 for c in checks if c["state"] == "fail")
    warn = sum(1 for c in checks if c["state"] == "warn")
    return {"ok": True, "checks": checks, "fail": bad, "warn": warn,
            "root": root, "mock": cfg.mock_on()}


# ══════════════════════════════════════════════════════════════════════
# 存储用量 / 备份（导出 zip、导入到新文件夹）
#
# 备份只带「画布内容」：data/（项目 JSON）、assets/（素材与缩略图）、recipes/。
# **不带 config/settings.json** —— 里面是 API key 明文。拷来拷去的 zip 最容易
# 被随手转发；key 应该在新电脑上重填。清单 backup.json 写明带了什么、没带什么。
#
# 一切校验通过之后才开始解压（fail closed）；解压前校验每个路径都在目标里、
# 顶层只能是 data / assets / recipes，避免 zip 里带 ../ 写到别处。
# ══════════════════════════════════════════════════════════════════════
BACKUP_FORMAT = "youhui-backup"
BACKUP_VERSION = 1
BACKUP_TOP = ("data", "assets", "recipes")


def _expand_path(p: str) -> str:
    return os.path.abspath(os.path.expanduser(str(p or "").strip()))


def op_storageStats(root: str) -> dict:
    """存储用量：项目数 / 文件数 / 总字节 / 风格码数。只读、不联网。"""
    _bootstrap(root)
    from pathlib import Path
    r = Path(root)
    pdir = r / "data" / "projects"
    projects = len([p for p in pdir.glob("*.json") if p.is_file()]) \
        if pdir.is_dir() else 0
    files, total = 0, 0
    for sub in ("data", "assets", "recipes", "config"):
        d = r / sub
        if not d.is_dir():
            continue
        for dirpath, _dirs, fnames in os.walk(d):
            for fn in fnames:
                try:
                    files += 1
                    total += os.path.getsize(os.path.join(dirpath, fn))
                except OSError:
                    pass
    recipes = len(list((r / "recipes").glob("*.yaml")))
    return {"ok": True, "projects": projects, "files": files,
            "bytes": total, "recipes": recipes}


def op_backupExport(root: str, dest: str = "") -> dict:
    """把画布内容打包成一个 zip。默认放 <root>/exports/youhui-backup-<时间>.zip。"""
    _bootstrap(root)
    import zipfile
    from pathlib import Path
    r = os.path.abspath(root)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    if str(dest or "").strip():
        out = _expand_path(dest)
        if os.path.isdir(out):
            out = os.path.join(out, f"youhui-backup-{stamp}.zip")
        if not out.lower().endswith(".zip"):
            out += ".zip"
        # 导出文件别塞进会被打包的目录里（否则会把自己打进 zip）
        for sub in BACKUP_TOP:
            base = os.path.abspath(os.path.join(r, sub))
            if out == base or out.startswith(base + os.sep):
                return {"ok": False,
                        "error": "导出位置不能放在 data / assets / recipes 里面",
                        "hint": "换一个目录，比如默认的 exports/ 或桌面"}
    else:
        out = os.path.join(r, "exports", f"youhui-backup-{stamp}.zip")
    os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
    if not dest:
        n = 1
        base_out = out[:-4]
        while os.path.exists(out):
            n += 1
            out = f"{base_out}-{n}.zip"

    pdir = Path(r) / "data" / "projects"
    projects = len([p for p in pdir.glob("*.json") if p.is_file()]) \
        if pdir.is_dir() else 0
    manifest = {
        "format": BACKUP_FORMAT, "version": BACKUP_VERSION,
        "created": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "includes": list(BACKUP_TOP),
        "excludes": ["config (API key 不跟着备份走；新电脑上重填)"],
    }
    files = 0
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, allowZip64=True) as z:
        z.writestr("backup.json", json.dumps(manifest, ensure_ascii=False, indent=2))
        for sub in BACKUP_TOP:
            base = os.path.join(r, sub)
            if not os.path.isdir(base):
                continue
            for dirpath, dirs, fnames in os.walk(base):
                dirs[:] = [d for d in dirs if d not in ("__pycache__", ".pytest_cache")]
                for fn in fnames:
                    if fn.endswith((".pyc", ".pyo")):
                        continue
                    fp = os.path.join(dirpath, fn)
                    rel = os.path.relpath(fp, r).replace(os.sep, "/")
                    try:
                        z.write(fp, rel)
                        files += 1
                    except OSError:
                        pass
    return {"ok": True, "file": out, "size": os.path.getsize(out),
            "files": files, "projects": projects, "manifest": manifest}


def op_backupImport(root: str, zip_path: str = "", target: str = "") -> dict:
    """把备份 zip 解到一个**空文件夹**（不能是当前存储根）。

    只负责校验 + 解压；「把存储位置指过去」由 Node 半边写指针做。
    """
    _bootstrap(root)
    import zipfile
    zpath = _expand_path(zip_path)
    if not zpath or not os.path.isfile(zpath):
        return {"ok": False,
                "error": f"找不到备份文件：{zip_path or '（空）'}",
                "hint": "把导出时那个 .zip 拷过来，填它的完整路径（例如 D:\\youhui-backup-xxxx.zip）"}
    tgt = _expand_path(target)
    if not str(target or "").strip():
        return {"ok": False, "error": "要选一个空文件夹作为导入位置",
                "hint": "填一个绝对路径，比如 D:\\YouhuiData"}
    r_abs = os.path.abspath(root)
    if tgt == r_abs:
        return {"ok": False, "error": "导入位置不能是当前的存储位置",
                "hint": "选一个新的空文件夹，导完会切过去"}
    try:
        if os.path.commonpath([tgt, r_abs]) == r_abs:
            return {"ok": False, "error": "导入位置不能放在当前存储目录里面",
                    "hint": "选一个目录外的空文件夹"}
    except ValueError:
        pass
    # 目标必须没有游绘数据（其它无关文件不管，但目录里已有这几个就拒绝）
    for sub in BACKUP_TOP + ("config",):
        p = os.path.join(tgt, sub)
        if os.path.exists(p):
            try:
                nonempty = (not os.path.isdir(p)) or bool(os.listdir(p))
            except OSError:
                nonempty = True
            if nonempty:
                return {"ok": False,
                        "error": f"目标文件夹里已经有 {sub}/，不是空文件夹",
                        "hint": "换一个空文件夹再导入（不会动你现在的位置）"}
    try:
        z = zipfile.ZipFile(zpath)
    except Exception as e:                                    # noqa: BLE001
        return {"ok": False, "error": f"打不开 zip：{type(e).__name__}: {e}"}
    with z:
        names = [i.filename.replace("\\", "/") for i in z.infolist()]
        if "backup.json" not in names:
            return {"ok": False,
                    "error": "这不是游绘的备份文件（里面没有 backup.json）",
                    "hint": "请选从 设置 → 存储 → 导出备份 得到的 zip"}
        try:
            manifest = json.loads(z.read("backup.json").decode("utf-8"))
        except Exception as e:                                # noqa: BLE001
            return {"ok": False, "error": f"备份清单读不出来：{e}"}
        if manifest.get("format") != BACKUP_FORMAT:
            return {"ok": False, "error": "备份格式不认识（backup.json format 不对）"}
        try:
            ver = int(manifest.get("version") or 0)
        except Exception:                                     # noqa: BLE001
            ver = 0
        if ver > BACKUP_VERSION:
            return {"ok": False,
                    "error": f"这个备份是更新版本的游绘导出的（v{ver}）",
                    "hint": "先把游绘升级到最新版再导入"}

        total, n = 0, 0
        for info in z.infolist():
            name = info.filename.replace("\\", "/")
            if not name or name.endswith("/"):
                continue
            parts = name.split("/")
            if name.startswith("/") or ".." in parts or ":" in parts[0] or "\\" in name:
                return {"ok": False, "error": f"备份里有不安全的路径：{name}"}
            if name == "backup.json":
                continue
            if parts[0] not in BACKUP_TOP or len(parts) < 2:
                return {"ok": False, "error": f"备份里有不认识的文件：{name}"}
            dest = os.path.abspath(os.path.join(tgt, *parts))
            if not (dest == tgt or dest.startswith(tgt + os.sep)):
                return {"ok": False, "error": f"备份里有不安全的路径：{name}"}
            n += 1
            total += int(info.file_size or 0)
            if n > 200000:
                return {"ok": False, "error": "备份里的文件太多（超过 20 万个）"}
            if total > 20 * 1024 ** 3:
                return {"ok": False, "error": "备份解压后超过 20GB，拒绝导入"}

        os.makedirs(tgt, exist_ok=True)
        try:
            for info in z.infolist():
                name = info.filename.replace("\\", "/")
                if not name or name.endswith("/") or name == "backup.json":
                    continue
                z.extract(info, tgt)
        except Exception as e:                                # noqa: BLE001
            return {"ok": False,
                    "error": f"解压失败（{type(e).__name__}: {e}）",
                    "hint": f"目标文件夹 {tgt} 里可能有半份文件，删掉它再重试"}

    from pathlib import Path
    pd = Path(tgt) / "data" / "projects"
    projects = len([p for p in pd.glob("*.json") if p.is_file()]) \
        if pd.is_dir() else 0
    return {"ok": True, "target": tgt, "files": n, "projects": projects,
            "manifest": manifest}


# ══════════════════════════════════════════════════════════════════════
# 节点类型（类型表见 src/nodetypes.py）
#
# 前端"加节点"菜单不写死 —— 从后端读，否则菜单和类型表必然分叉。
# ══════════════════════════════════════════════════════════════════════
def op_capList(root: str) -> dict:
    """能力插件清单（带开关状态）—— 前端「插件」面板用。"""
    _bootstrap(root)
    import capplugins
    return capplugins.list_caps(root)


def op_capSetEnabled(root: str, id: str = "", enabled: bool = True) -> dict:
    """打开 / 关闭一个能力插件。开关落在数据根 data/capabilities.json。"""
    _bootstrap(root)
    import capplugins
    return capplugins.set_enabled(root, id, bool(enabled))


def op_idlePrep(root: str, pid: str, node_id: str) -> dict:
    """「角色待机」长任务前的准备（短操作）：解析连入的原画、层名、档位。"""
    cfg, projlib, store = _bootstrap(root)
    import nodetypes
    import capplugins
    proj = projlib.load(pid)
    if not proj:
        return {"ok": False, "idle": True, "error": "项目不存在"}
    node = next((n for n in proj.get("nodes") or [] if n.get("id") == node_id), None)
    if not node:
        return {"ok": False, "idle": False, "error": "没有这个节点"}
    if nodetypes.infer(node) != "workbench" or (node.get("params") or {}).get("op") != "idle":
        return {"ok": False, "idle": False, "error": "这不是「角色待机」插件卡片"}
    if not capplugins.is_enabled(root, "idle"):
        return {"ok": False, "idle": True, "error": "功能插件「角色待机」已关闭 —— 先在插件面板打开它"}
    # 连进来的第一张当原画（连线顺序就是位次）
    src_id = ""
    for e in proj.get("edges") or []:
        if e.get("to") == node_id:
            src_id = str(e.get("from") or "")
            if src_id:
                break
    src_node = next((n for n in proj.get("nodes") or [] if n.get("id") == src_id), None)
    aid = (src_node or {}).get("assetId") or ""
    urls = _asset_url_map(store)
    rel = urls.get(aid, "")
    if not rel:
        return {"ok": False, "idle": True, "error": "「角色待机」还没有连入一张可用的图"}
    full = os.path.join(root, *rel.split("/"))
    if not os.path.isfile(full):
        return {"ok": False, "idle": True, "error": f"找不到连入的原画文件：{rel}"}
    p = node.get("params") or {}
    default_layers = nodetypes.op_defaults("idle").get("layers") or (
        "后披风,双腿与脚,前裳垂布,左臂,法杖与纸符,右臂,前斗篷躯干,头部")
    raw = str(p.get("layers") or default_layers)
    for ch in ("，", "、", ";", "；", "\n"):
        raw = raw.replace(ch, ",")
    layers = [s.strip() for s in raw.split(",") if s.strip()][:10]
    if not layers:
        return {"ok": False, "idle": True, "error": "分层不能为空：至少写一层"}
    res = str(p.get("quality") or "1K")
    if res not in ("1K", "2K"):
        res = "1K"
    ms = str(p.get("model") or "").strip()
    if "|" in ms:
        prov_, mod_ = ms.split("|", 1)
    else:
        prov_, mod_ = "apimart", (ms or "nano-banana-3-ext")
    # 识图模型给这张图每一层的描述（AI 识图规划时随卡片保存）→ 传给逐层抠补提示词。
    # 没有也没关系（通用模板），但那样就不知道这一层具体长什么样（换角色时会抠错）。
    plan_notes = {}
    pn_raw = p.get("planNotes") or p.get("plan_notes")
    if isinstance(pn_raw, dict):
        plan_notes = {str(k): str(v) for k, v in pn_raw.items()}
    elif isinstance(pn_raw, str) and pn_raw.strip():
        try:
            pn = json.loads(pn_raw)
            if isinstance(pn, dict):
                plan_notes = {str(k): str(v) for k, v in pn.items()}
        except Exception:                                       # noqa: BLE001
            plan_notes = {}
    import genlib
    # 拆层 Skill（PSD 前期可替换；动画打包内置）。空/未知 → 回退内置并在返回里说明。
    skill = None
    skill_warning = ""
    try:
        import skilllib
        want_sid = str(p.get("skill") or "").strip()
        skill = skilllib.get_skill(root, want_sid)
        if skill is None:
            skill = skilllib.get_skill(root, "")
            skill_warning = f"没有这个拆层 Skill：{want_sid}，已改用内置「{(skill or {}).get('name', '')}」"
    except Exception:                                           # noqa: BLE001
        skill = None
        skill_warning = "拆层 Skill 读取失败，已用内置默认"
    mode = "extract"
    if skill and skill.get("method") == "decompose":
        mode = "decompose"
    out = {"ok": True, "idle": True, "input": rel, "layers": layers, "resolution": res,
           "mode": mode,
           "style": str(p.get("style") or ""),
           "skill_id": (skill or {}).get("id") or "builtin-per-layer",
           "skill": (skill and {"id": skill.get("id"), "name": skill.get("name"),
                                "description": skill.get("description"),
                                "method": skill.get("method"),
                                "builtin": skill.get("builtin")}) or None,
           "plan_notes": plan_notes,
           "provider": prov_ or "apimart", "model": mod_ or "nano-banana-3-ext",
           "mock": bool(genlib.mock_on())}
    if skill_warning:
        out["skill_warning"] = skill_warning
    return out


def op_agentCardPrep(root: str, pid: str, node_id: str) -> dict:
    """「角色待机」卡片 → 交给 DSH Agent 制作：解析连入的原画 + 卡片参数。
    （不再调用识图 API；层数/遮挡/提示词由 Agent 按 gameart-spine-split 规则自己看原画决定。）"""
    cfg, projlib, store = _bootstrap(root)
    proj = projlib.load(pid)
    if not proj:
        return {"ok": False, "error": "项目不存在"}
    node = next((n for n in proj.get("nodes") or [] if n.get("id") == node_id), None)
    if not node:
        return {"ok": False, "error": "没有这个节点"}
    src_id = ""
    for e in proj.get("edges") or []:
        if e.get("to") == node_id:
            src_id = str(e.get("from") or "")
            if src_id:
                break
    src_node = next((n for n in proj.get("nodes") or [] if n.get("id") == src_id), None)
    aid = (src_node or {}).get("assetId") or ""
    urls = _asset_url_map(store)
    rel = urls.get(aid, "")
    if not rel:
        return {"ok": False, "error": "卡片还没有连入一张可用的图"}
    full = os.path.join(root, *rel.split("/"))
    if not os.path.isfile(full):
        return {"ok": False, "error": f"找不到连入的原画文件：{rel}"}
    return {"ok": True, "input": rel, "abs": full, "pid": pid, "node_id": node_id,
            "stage": node.get("stage") or "draft",
            "params": node.get("params") if isinstance(node.get("params"), dict) else {}}


def op_agentAttach(root: str, pid: str, node_id: str = "", files=None) -> dict:
    """把 Agent 产出的成果文件（PSD/MP4/PNG…）复制进游绘素材库并挂到卡片右边、连回卡片。
    files: [{"path": "绝对路径", "label": "显示名（可选）", "name": "入库文件名（可选）"}]
    这一次调用的全部文件自动打成一个分组（组名「角色待机结果 · MM-DD HH:MM」或 files 里给的 group）；
    同一张卡片再挂一次 → 另起一组，排在上一组下面。"""
    cfg, projlib, store = _bootstrap(root)
    proj = projlib.load(pid)
    if not proj:
        return {"ok": False, "error": "项目不存在"}
    card = next((n for n in proj.get("nodes") or [] if n.get("id") == node_id), None)
    if node_id and not card:
        return {"ok": False, "error": "没有这个卡片节点"}
    items = files if isinstance(files, list) else []
    if not items:
        return {"ok": False, "error": "files 不能为空"}
    import time as _t
    import shutil
    from generate_once import _add_to_canvas
    gen_dir = os.path.join(root, "assets", "generated")
    os.makedirs(gen_dir, exist_ok=True)
    stamp = _t.strftime("%Y%m%d-%H%M%S")
    added, warns = [], []
    rels, labels, sizes, froms = [], {}, {}, {}

    def _hint_of(path: str, ext: str):
        """给画布卡片算尺寸：图片读像素；PSD 读文件头（宽高在偏移 18/14，大端）；视频读容器头。"""
        e = ext.lower()
        try:
            if e in (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"):
                from PIL import Image
                with Image.open(path) as im:
                    return (im.size[0], im.size[1])
            if e == ".psd":
                with open(path, "rb") as fh:
                    head = fh.read(26)
                if head[:4] == b"8BPS":
                    h = int.from_bytes(head[14:18], "big")
                    w = int.from_bytes(head[18:22], "big")
                    if w > 0 and h > 0:
                        return (w, h)
            if e in (".mp4", ".mov", ".webm", ".mkv", ".avi"):
                import store as _st
                from pathlib import Path as _P
                sz = _st.video_size(_P(path))
                if sz:
                    return sz
        except Exception:                                       # noqa: BLE001
            pass
        return None

    for k, it in enumerate(items, 1):
        if isinstance(it, str):
            it = {"path": it}
        if not isinstance(it, dict):
            continue
        src = str(it.get("path") or "").strip()
        if not src:
            continue
        if not os.path.isabs(src):
            src = os.path.join(root, *src.replace("\\", "/").split("/"))
        if not os.path.isfile(src):
            warns.append(f"找不到文件：{src}")
            continue
        base = os.path.basename(src)
        stem, ext = os.path.splitext(base)
        safe = "".join(ch if (ch.isalnum() or ch in "-_.") else "_" for ch in stem)[:70] or "result"
        dst_name = str(it.get("name") or f"agent__{stamp}__{k:02d}_{safe}{ext}")
        dst_name = os.path.basename(dst_name)
        dst = os.path.join(gen_dir, dst_name)
        try:
            shutil.copy2(src, dst)
        except Exception as e:                                  # noqa: BLE001
            warns.append(f"复制失败 {base}：{type(e).__name__}: {e}")
            continue
        rel = "assets/generated/" + dst_name
        rels.append(rel)
        labels[rel] = str(it.get("label") or base)
        froms[rel] = src
        hint = _hint_of(dst, ext)
        if hint:
            sizes[rel] = hint

    if rels:
        got = _add_to_canvas(root, pid, rels, stage=(card or {}).get("stage") or "draft",
                             gen_node_id=node_id, sizes=sizes,
                             group_name="角色待机结果 · " + _t.strftime("%m-%d %H:%M"))
        by_file = {a.get("file"): a for a in got}
        for rel in rels:
            a = by_file.get(rel)
            if not a:
                warns.append(f"挂不上：{rel}")
                continue
            label = labels.get(rel, "")
            try:
                projlib.set_node_name(pid, a["id"], label)
            except Exception:                                   # noqa: BLE001
                pass
            added.append({"id": a.get("id"), "assetId": a.get("assetId"),
                          "label": label, "rel": rel, "from": froms.get(rel, ""),
                          "group": a.get("group")})
    try:
        import agent_activity
        if added:
            agent_activity.set_activity(root, state="done", pid=pid, node_id=node_id,
                                        stage="完成 · 已挂回画布（%d 项）" % len(added))
        else:
            agent_activity.set_activity(root, state="running", pid=pid, node_id=node_id,
                                        stage="挂回画布失败 · " + (warns[0] if warns else "没有可挂的文件"))
    except Exception:                                           # noqa: BLE001
        pass
    return {"ok": bool(added), "added": added, "warnings": warns,
            "error": ("" if added else (warns[0] if warns else "没有可挂的文件"))}


def op_agentActivity(root: str) -> dict:
    """画布轮询：当前 Agent 制作进度（<数据根>/data/agent_activity.json）。"""
    _bootstrap(root)
    import agent_activity
    return {"ok": True, "activity": agent_activity.get_activity(root)}


def op_skillList(root: str) -> dict:
    """列出可选的拆层 Skill（内置 + <数据根>/skills/psd/ 下的自定义）。给卡片下拉 / 设置页用。"""
    _bootstrap(root)
    import skilllib
    skills = [skilllib.summary(s) for s in skilllib.list_skills(root)]
    return {"ok": True, "skills": skills, "default": skilllib.DEFAULT_SKILL_ID,
            "dir_user": skilllib.user_dir(root), "dir_builtin": skilllib.builtin_dir()}


def op_skillOpenDir(root: str) -> dict:
    """在系统文件管理器里打开/创建用户自定义 Skill 目录（方便放别的 Skill 包）。"""
    _bootstrap(root)
    import skilllib
    d = skilllib.user_dir(root)
    try:
        os.makedirs(d, exist_ok=True)
    except Exception as e:                                      # noqa: BLE001
        return {"ok": False, "error": f"建不了 Skill 目录：{type(e).__name__}: {e}"}
    try:
        if os.name == "nt":
            os.startfile(d)                                     # noqa: S606
        else:
            import subprocess
            subprocess.Popen(["open" if sys.platform == "darwin" else "xdg-open", d],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL)
        return {"ok": True, "dir": d}
    except Exception as e:                                      # noqa: BLE001
        return {"ok": False, "dir": d, "error": f"打不开目录（路径在上面）：{type(e).__name__}: {e}"}


def _find_photocraft(root: str) -> str:
    """找本机 PhotoCraft（开源 PSD 编辑器）的可执行文件。环境变量优先，其次数据根 tools/photocraft。"""
    _bootstrap(root)
    import toolstore
    return toolstore.find_exe(root, "photocraft")[0]


PSD_OPEN_DEDUPE_SECONDS = 8.0
_PSD_OPEN_RECENT: dict[str, tuple[float, int]] = {}
_PSD_OPEN_LOCK = threading.Lock()


def op_psdOpen(root: str, path: str = "") -> dict:
    """能力插件「PSD 编辑」：用本机 PhotoCraft 打开这个 PSD（只启动，不常驻；不花钱）。"""
    cfg, projlib, store = _bootstrap(root)
    import capplugins
    if not capplugins.is_enabled(root, "psd_edit"):
        return {"ok": False, "error": "功能插件「PSD 编辑」已关闭 —— 先在插件面板打开它"}
    rel = str(path or "").replace("\\", "/").lstrip("/")
    full = rel if os.path.isabs(rel) else os.path.join(str(root), *rel.split("/"))
    if not full.lower().endswith(".psd"):
        return {"ok": False, "error": "只能对 PSD 文件用 PhotoCraft 打开"}
    if not os.path.isfile(full):
        return {"ok": False, "error": f"找不到这个 PSD 文件：{rel}"}
    exe = _find_photocraft(root)
    if not exe:
        return {"ok": False, "not_installed": True, "tool": "photocraft",
                "error": "本机还没装 PhotoCraft（开源 PSD 编辑器）",
                "hint": "打开 🧩 插件 → 插件商店，一键安装 PhotoCraft 后再试"}
    key = os.path.normcase(os.path.abspath(full))
    now = time.monotonic()
    with _PSD_OPEN_LOCK:
        prev = _PSD_OPEN_RECENT.get(key)
        if prev and (now - prev[0]) < PSD_OPEN_DEDUPE_SECONDS:
            # PhotoCraft 刚被这个 PSD 启动过：可能窗口还在加载，别再起第二个
            return {"ok": True, "pid": prev[1], "exe": exe, "file": full,
                    "already": True, "launching": True}
        # 清掉过期记录，避免长会话里越攒越多
        for k, v in list(_PSD_OPEN_RECENT.items()):
            if now - v[0] >= PSD_OPEN_DEDUPE_SECONDS:
                _PSD_OPEN_RECENT.pop(k, None)
        try:
            import subprocess
            if os.name == "nt":
                flags = (getattr(subprocess, "DETACHED_PROCESS", 0)
                         | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0))
                proc = subprocess.Popen([exe, full], cwd=os.path.dirname(exe) or None,
                                        creationflags=flags, stdin=subprocess.DEVNULL,
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            else:
                proc = subprocess.Popen([exe, full], stdin=subprocess.DEVNULL,
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                        start_new_session=True)
            _PSD_OPEN_RECENT[key] = (now, proc.pid)
            return {"ok": True, "pid": proc.pid, "exe": exe, "file": full,
                    "already": False, "launching": True}
        except Exception as e:                                      # noqa: BLE001
            return {"ok": False, "error": f"启动 PhotoCraft 失败：{type(e).__name__}: {e}"}


# ---- 第三方工具商店（PhotoCraft / Concat）----
def _toolstore(root: str):
    _bootstrap(root)
    import toolstore
    return toolstore


def op_toolList(root: str) -> dict:
    """商店列表：每个工具的安装状态 / 最新版本 / 运行状态 / 自动检查配置。"""
    return _toolstore(root).list_tools(root)


def op_toolCheck(root: str, ids=None) -> dict:
    """开始检查更新（后台线程；返回 job，前端轮询 toolJob）。"""
    return _toolstore(root).start_check(root, ids)


def op_toolInstall(root: str, id: str = "", force: bool = False) -> dict:
    """下载安装 / 更新到官方最新版（后台线程；不阻塞 worker）。"""
    return _toolstore(root).start_install(root, id, force)


def op_toolUpdate(root: str, id: str = "") -> dict:
    """「更新」= 安装官方最新版；已是最新时不会重复下载。"""
    return _toolstore(root).start_install(root, id, False)


def op_toolJob(root: str, id: str = "") -> dict:
    """查后台任务进度（下载 / 解压 / 检查更新）。"""
    return _toolstore(root).get_job(root, id)


def op_toolConfigSave(root: str, id: str = "", auto_check=None, check_hours=None) -> dict:
    """保存某个工具「查更新」的配置（自动检查开关 / 间隔小时）。"""
    return _toolstore(root).save_config(root, id, auto_check, check_hours)


def op_toolLaunch(root: str, id: str = "") -> dict:
    """启动已安装的第三方工具（注：不支持直接打开视频文件；Concat 只认 --project）。"""
    return _toolstore(root).launch(root, id)


def op_toolClose(root: str, id: str = "") -> dict:
    """礼貌关闭软件：先发关闭请求；有未保存弹窗时不强杀，报错让用户处理。"""
    return _toolstore(root).close(root, id)


def op_videoEdit(root: str, path: str = "", node_id: str = "") -> dict:
    """双击视频卡片：后台为这个视频准备 Concat 工程（已有则复用），然后启动窗口。"""
    return _toolstore(root).start_video_edit(root, path, node_id)


def op_toolOpenDir(root: str, id: str = "") -> dict:
    """在系统文件管理器里打开某个工具的安装目录。"""
    tstore = _toolstore(root)
    tool = tstore.TOOLS.get(str(id or ""))
    if not tool:
        return {"ok": False, "error": f"商店里没有这个工具：{id}", "available": tstore.ORDER}
    d = os.path.join(str(root), "tools", tool["subdir"])
    try:
        os.makedirs(d, exist_ok=True)
    except Exception as e:                                      # noqa: BLE001
        return {"ok": False, "error": f"建不了工具目录：{type(e).__name__}: {e}"}
    try:
        if os.name == "nt":
            os.startfile(d)                                     # noqa: S606
        else:
            import subprocess
            subprocess.Popen(["open" if sys.platform == "darwin" else "xdg-open", d],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL)
        return {"ok": True, "dir": d}
    except Exception as e:                                      # noqa: BLE001
        return {"ok": False, "dir": d, "error": f"打不开目录：{type(e).__name__}: {e}"}


def op_idleFromPsdPrep(root: str, pid: str, node_id: str) -> dict:
    """「用改好的 PSD 重做待机」的长任务前准备：输入是一张 PSD 素材节点。"""
    cfg, projlib, store = _bootstrap(root)
    import capplugins
    if not capplugins.is_enabled(root, "idle"):
        return {"ok": False, "idle": True, "error": "功能插件「角色待机」已关闭 —— 先在插件面板打开它"}
    proj = projlib.load(pid)
    if not proj:
        return {"ok": False, "idle": True, "error": "项目不存在"}
    node = next((n for n in proj.get("nodes") or [] if n.get("id") == node_id), None)
    if not node:
        return {"ok": False, "idle": True, "error": "没有这个节点"}
    aid = str(node.get("assetId") or "")
    rel = _asset_url_map(store).get(aid, "")
    if not rel.lower().endswith(".psd"):
        return {"ok": False, "idle": True, "error": "这张卡片不是 PSD 文件"}
    full = os.path.join(str(root), *rel.split("/"))
    if not os.path.isfile(full):
        return {"ok": False, "idle": True, "error": f"找不到 PSD 文件：{rel}"}
    return {"ok": True, "idle": True, "mode": "from_psd", "input": rel,
            "pid": pid, "node_id": node_id,
            "provider": "apimart", "model": "nano-banana-3-ext",
            "resolution": "1K", "mock": False}


def op_visionConfigGet(root: str) -> dict:
    """识图模型配置（给前端）：不含 key 原文，只说有没有。"""
    _bootstrap(root)
    import idle_vision
    return idle_vision.public_config(root)


def op_visionConfigSave(root: str, provider: str = "", base: str = "", model: str = "",
                        api_key: str = "", clear_key: bool = False) -> dict:
    """保存识图模型配置（Key 只写本机 config/vision.json，不回显）。"""
    _bootstrap(root)
    import idle_vision
    if clear_key:
        return idle_vision.clear_key(root)
    return idle_vision.save_config(root, provider=provider or None, base=base or None,
                                   model=model or None, api_key=api_key or None)


def op_nodeTypes(root: str) -> dict:
    _bootstrap(root)
    import nodetypes
    import capplugins
    types = nodetypes.public_list()
    dis = capplugins.disabled_ids(root)
    # 「角色待机」的模型下拉：来自设置里勾选的图像模型（供应商 + 模型），不再写死某一家
    try:
        cfg0, _pl, _st = _bootstrap(root)
        data0 = cfg0.load()
        mopts = []
        for pidx, pv in (data0.get("providers") or {}).items():
            for it in ((pv.get("catalog") or {}).get("items") or []):
                if it.get("kind") == "image" and it.get("on"):
                    lab = ((cfg0.PROVIDERS.get(pidx) or {}).get("label") or pidx)
                    mopts.append({"value": f"{pidx}|{it.get('id')}",
                                  "label": f"{lab} · {it.get('id')}"})
        seen0 = set()
        mopts = [x for x in mopts if not (x["value"] in seen0 or seen0.add(x["value"]))]
        for t0 in types:
            if t0.get("id") != "workbench":
                continue
            for o0 in t0.get("ops") or []:
                if o0.get("id") != "idle":
                    continue
                for prm0 in o0.get("params") or []:
                    if prm0.get("key") == "model" and mopts:
                        prm0["options"] = mopts
                        want0 = "apimart|nano-banana-3-ext"
                        prm0["default"] = want0 if any(x["value"] == want0 for x in mopts) else mopts[0]["value"]
                # 拆层方案（Skill）：内置 + <数据根>/skills/psd/ 下自定义的；动画打包始终内置
                import skilllib
                sk_list = skilllib.list_skills(root)
                if sk_list:
                    sk_opts = [{"value": s["id"],
                                "label": s["name"] + ("" if s.get("builtin") else "（自定义）")}
                               for s in sk_list]
                    for prm0 in o0.get("params") or []:
                        if prm0.get("key") == "skill":
                            prm0["options"] = sk_opts
                            want_s = skilllib.DEFAULT_SKILL_ID
                            prm0["default"] = want_s if any(x["value"] == want_s for x in sk_opts) else sk_opts[0]["value"]
    except Exception:                                           # noqa: BLE001
        pass
    for t in types:
        if t.get("id") != "workbench":
            continue
        for o in t.get("ops") or []:
            cap = capplugins.CAPS.get(o.get("id") or "")
            # 没登记成能力插件的 op（内置老 op）默认可用；登记了的按开关
            o["enabled"] = (cap is None) or ((o.get("id") or "") not in dis)
            if cap:
                o["icon"] = cap.get("icon") or ""
    return {"ok": True, "types": types}


def op_nodeAdd(root: str, pid: str, type: str = "asset", params: dict | None = None,
               x=None, y=None, w=None, h=None, stage: str = "",
               name: str = "") -> dict:
    """按类型加一个节点。目前能加的见 nodetypes.ADDABLE。"""
    cfg, projlib, store = _bootstrap(root)
    import nodetypes

    if type not in nodetypes.ADDABLE:
        return {"ok": False, "error": f"这个类型不能新增：{type}",
                "available": nodetypes.ADDABLE}
    if not projlib.load(pid):
        return {"ok": False, "error": "项目不存在"}

    p = dict(params or {})
    if type == "workbench":
        op = str(p.get("op") or "")
        if op not in nodetypes.WORKBENCH_OPS:
            return {"ok": False, "error": f"工作台没有这种活：{op}",
                    "available": sorted(nodetypes.WORKBENCH_OPS)}
        # 能力插件已关闭 → 不让加（不只在界面上藏起来）
        import capplugins
        if not capplugins.is_enabled(root, op):
            return {"ok": False,
                    "error": f"功能插件「{capplugins.CAPS[op]['title']}」已关闭 —— 先到插件面板打开它"}
        # 默认值从参数声明算，不再有第二份 default_params 表
        merged = nodetypes.op_defaults(op)
        merged.update({k: v for k, v in p.items() if v not in (None, "")})
        merged["op"] = op
        p = merged
        # 有些工作台内容多（角色待机：说明 + 分层 + 模型 + 质量 + 画风 + 按钮），默认给大一点的卡片
        ds = nodetypes.WORKBENCH_OPS.get(op, {}).get("default_size")
        if ds and w is None:
            w = float(ds[0])
        if ds and h is None:
            h = float(ds[1])

    # 分组没名字时给个默认名，否则画布上是一块没有标题的框
    title = str(name or params.get("name") if isinstance(params, dict) else name or "")
    if type == "group" and not title.strip():
        title = "分组"

    def num(v):
        try:
            return None if v is None or v == "" else float(v)
        except (TypeError, ValueError):
            return None

    node = projlib.add_typed_node(pid, type, params=p, x=num(x), y=num(y),
                                  w=num(w), h=num(h), stage=stage or "",
                                  name=title)
    if not node:
        return {"ok": False, "error": "加不进去"}
    return {"ok": True, "node": node}


def op_nodeParams(root: str, pid: str, node_id: str, params: dict | None = None) -> dict:
    """
    改一个节点的 params（工作台的 skip/names 这类）。

    只合并传入的键，不整份覆盖 —— 前端每改一个输入框只传那一个字段，
    整份覆盖会把别的字段冲掉。
    """
    cfg, projlib, store = _bootstrap(root)
    proj = projlib.load(pid)
    if not proj:
        return {"ok": False, "error": "项目不存在"}
    node = next((n for n in proj.get("nodes") or [] if n.get("id") == node_id), None)
    if not node:
        return {"ok": False, "error": "没有这个节点"}
    p = node.get("params")
    if not isinstance(p, dict):
        p = {}
    for k, v in (params or {}).items():
        if v in (None, ""):
            p.pop(k, None)
        else:
            p[str(k)] = v
    node["params"] = p
    projlib.save(proj)
    return {"ok": True, "params": p}


def op_stackSet(root: str, pid: str, node_id: str, index: int = 0) -> dict:
    """把「结果叠」里的第 index 张设为首图（叠加态露在外面的那张）。

    节点的 assetId 跟着换成它 → 画布渲染、当参考图、连线全都用它；
    整叠的清单在 params.stack 里不动（素材库里 4 张仍然是独立素材）。
    """
    cfg, projlib, store = _bootstrap(root)
    proj = projlib.load(pid)
    if not proj:
        return {"ok": False, "error": "项目不存在"}
    node = next((n for n in proj.get("nodes") or [] if n.get("id") == node_id), None)
    if not node:
        return {"ok": False, "error": "没有这个节点"}
    p = node.get("params") if isinstance(node.get("params"), dict) else {}
    stack = p.get("stack")
    if not isinstance(stack, list) or len(stack) < 2:
        return {"ok": False, "error": "这个节点不是一组结果"}
    try:
        idx = int(index)
    except (TypeError, ValueError):
        return {"ok": False, "error": f"下标不合法: {index!r}"}
    if idx < 0 or idx >= len(stack):
        return {"ok": False, "error": f"下标超出范围: {idx}"}
    p = dict(p)
    p["active"] = idx
    node["params"] = p
    node["assetId"] = str(stack[idx])
    projlib.save(proj)
    return {"ok": True, "node": {"id": node["id"], "assetId": node["assetId"],
                                 "params": p}}


def op_workbenchRun(root: str, pid: str, node_id: str) -> dict:
    """
    执行一个工作台节点。

    支持哪些活由 `nodetypes.WORKBENCH_OPS` 声明；这里按 op 分派。
    拆图（split）**不调模型、不花钱**，纯几何。
    结果落成素材，作为新节点出现在卡片右侧并连回卡片 ——
    和生图结果的摆放规则一致（ADR-0008：结果连回操作）。

    """
    cfg, projlib, store = _bootstrap(root)
    import split as splitlib

    proj = projlib.load(pid)
    if not proj:
        return {"ok": False, "error": "项目不存在"}

    node = next((n for n in proj.get("nodes") or [] if n.get("id") == node_id), None)
    if not node:
        return {"ok": False, "error": "没有这个节点"}

    import nodetypes
    if nodetypes.infer(node) != "workbench":
        return {"ok": False, "error": "这不是工作台节点"}

    params = dict(node.get("params") or {})
    op = str(params.get("op") or "")
    spec = nodetypes.op(op)
    if not spec:
        return {"ok": False, "error": f"这个工作台还不能运行：{op or '(未设置)'}"}
    # 能力插件已关闭 → 不能运行
    import capplugins
    if not capplugins.is_enabled(root, op):
        return {"ok": False,
                "error": f"功能插件「{capplugins.CAPS.get(op, {}).get('title', op)}」已关闭 —— 先到插件面板打开它"}
    if op != "split":
        return {"ok": False, "error": f"「{spec['title']}」还没有执行器"}

    # 源图：优先用连进来的第一张（连线顺序 = 参考图位次）
    src_id = ""
    for e in proj.get("edges") or []:
        if e.get("to") == node_id:
            src_id = str(e.get("from") or "")
            if src_id:
                break
    src_node = next((n for n in proj.get("nodes") or [] if n.get("id") == src_id), None)
    aid = (src_node or {}).get("assetId") or ""
    if not aid:
        return {"ok": False, "error": "工作台还没有连入图片：把图片右侧的圆点拖到这张卡片上"}

    urls = _asset_url_map(store)
    rel = urls.get(aid, "")
    full = os.path.join(root, *rel.split("/")) if rel else ""
    if not rel or not os.path.exists(full):
        return {"ok": False, "error": f"找不到源图：{aid}"}

    try:
        im = splitlib.load(full)
    except Exception as e:
        return {"ok": False, "error": f"读不了这张图：{e}"}

    try:
        r = splitlib.split_pieces(im, skip=int(params.get("skip") or 0),
                                  want_total=int(params.get("want") or 0))
    except Exception as e:
        return {"ok": False, "error": f"拆图失败：{type(e).__name__}: {e}"}
    if not r.get("ok"):
        return r

    pieces = r.get("pieces") or []
    if not pieces:
        return {"ok": False, "error": "一块都没拆出来（是不是选错图了？）"}

    names = [s.strip() for s in str(params.get("names") or "").split(",") if s.strip()]
    stamp = time.strftime("%Y%m%d-%H%M%S")
    gen_dir = os.path.join(root, "assets", "generated")
    os.makedirs(gen_dir, exist_ok=True)
    src_name = os.path.basename(full)

    made = []
    for k, piece in enumerate(pieces):
        cw, ch = piece["image"].size
        name = names[k] if k < len(names) else "角色%d" % (k + 1)
        fp = splitlib.save_piece(piece["image"], gen_dir, "sheet-split", name, stamp)
        stem = os.path.splitext(os.path.basename(fp))[0]
        try:
            with open(os.path.join(gen_dir, stem + ".json"), "w", encoding="utf-8") as fh:
                json.dump({
                    "kind": "generated", "name": name, "category": "角色单体",
                    "state": "待定", "size": "%dx%d" % (cw, ch),
                    "note": "从 %s 拆出（第 %d 个）" % (src_name, piece["index"]),
                    "recipe": "sheet-split", "preset": name,
                    "prompt": "", "model": "—",
                    "source": os.path.relpath(full, root).replace("\\", "/"),
                    "created": stamp,
                }, fh, ensure_ascii=False, indent=2)
        except OSError:
            pass
        made.append({"file": "assets/generated/" + os.path.basename(fp),
                     "name": name, "w": cw, "h": ch})

    # 重新扫盘拿 assetId（不猜，和生图那条路一致）
    # 注意方向：_asset_url_map 是 assetId → url，这里要反过来查。
    aid_by_url = {v: k for k, v in _asset_url_map(store).items()}
    nw, nh = _fit_size(cw / float(ch) if ch else 1.0, 200.0)
    card_x = float(node.get("x") or 0)
    card_y = float(node.get("y") or 0)
    card_w = float(node.get("w") or 300)
    card_h = float(node.get("h") or 240)

    added = []
    for i, m in enumerate(made):
        new_aid = aid_by_url.get(m["file"], "")
        if not new_aid:
            continue
        # 和生图结果同一套摆放：在卡片右边一列找空位，不压住已有节点
        nx, ny = projlib.place_beside(proj.get("nodes") or [], node, nw, nh)
        if nx is None:
            nx, ny = projlib.free_spot(proj, nw, nh)
        child = projlib.add_node(pid, new_aid, x=nx, y=ny, w=nw, h=nh,
                                 stage=node.get("stage") or "draft")
        if not child:
            continue
        proj.setdefault("nodes", []).append(child)
        projlib.set_node_name(pid, child["id"], m["name"])
        projlib.add_edge(pid, node_id, child["id"])
        _ensure_thumb(root, m["file"])
        added.append({"id": child["id"], "assetId": new_aid, "file": m["file"],
                      "name": m["name"], "x": nx, "y": ny, "w": nw, "h": nh})

    if not added:
        return {"ok": False, "error": "拆出来了但没能放上画布（素材索引没跟上）"}

    return {"ok": True, "added": added, "canvas": r.get("canvas"),
            "band": r.get("band"), "blocks": r.get("blocks"),
            "count": len(added), "skip": int(params.get("skip") or 0)}


# ----------------------------------------------------------------------
OPS = {
    "projects": op_projects,
    "projectOpen": op_projectOpen,
    "projectNew": op_projectNew,
    "projectDelete": op_projectDelete,
    "projectRestore": op_projectRestore,
    "projectTrash": op_projectTrash,
    "projectAddNode": op_projectAddNode,
    "projectRename": op_projectRename,
    "archiveUpdate": op_archiveUpdate,
    "archiveFind": op_archiveFind,
    "archiveStates": op_archiveStates,
    "projectRemoveNode": op_projectRemoveNode,
    "projectMove": op_projectMove,
    "edgeAdd": op_edgeAdd,
    "edgeRemove": op_edgeRemove,
    "genAdd": op_genAdd,
    "genUpdate": op_genUpdate,
    "genPrep": op_genPrep,
    "mjSpec": op_mjSpec,
    "mjStyles": op_mjStyles,
    "mjStyleSave": op_mjStyleSave,
    "mjStyleDelete": op_mjStyleDelete,
    "nodeClone": op_nodeClone,
    "assetImport": op_assetImport,
    "imageBatch": op_imageBatch,
    "recipes": op_recipes,
    "generated": op_generated,
    "assets": op_assets,
    "assetUpdate": op_assetUpdate,
    "assetDelete": op_assetDelete,
    "assetUsedIn": op_assetUsedIn,
    "videoPoster": op_videoPoster,
    "config": op_config,
    "configSave": op_configSave,
    "envCheck": op_envCheck,
    "storageStats": op_storageStats,
    "backupExport": op_backupExport,
    "backupImport": op_backupImport,
    "fetchModels": op_fetchModels,
    "modelsSave": op_modelsSave,
    "llmSave": op_llmSave,
    "setMock": op_setMock,
    "nodeTypes": op_nodeTypes,
    "nodeAdd": op_nodeAdd,
    "nodeParams": op_nodeParams,
    "stackSet": op_stackSet,
    "workbenchRun": op_workbenchRun,
    "capList": op_capList,
    "capSetEnabled": op_capSetEnabled,
    "idlePrep": op_idlePrep,
    "agentCardPrep": op_agentCardPrep,
    "agentAttach": op_agentAttach,
    "agentActivity": op_agentActivity,
    "idleFromPsdPrep": op_idleFromPsdPrep,
    "visionConfigGet": op_visionConfigGet,
    "visionConfigSave": op_visionConfigSave,
    "skillList": op_skillList,
    "skillOpenDir": op_skillOpenDir,
    "psdOpen": op_psdOpen,
    "toolList": op_toolList,
    "toolCheck": op_toolCheck,
    "toolInstall": op_toolInstall,
    "toolUpdate": op_toolUpdate,
    "toolJob": op_toolJob,
    "toolConfigSave": op_toolConfigSave,
    "toolLaunch": op_toolLaunch,
    "toolClose": op_toolClose,
    "toolOpenDir": op_toolOpenDir,
    "videoEdit": op_videoEdit,
}


def dispatch(req: dict) -> dict:
    """
    执行一个请求，返回结果字典（不打印、不退出）。

    main()（一次性进程）和 worker.py（常驻进程）共用这一条路径 ——
    参数名归一化、错误分类只写一遍，两处行为不会悄悄分叉。
    """
    root = req.get("project_root") or ""
    if not root or not os.path.isdir(root):
        return {"ok": False, "error": f"项目目录不存在: {root}"}

    # 回收站只留 30 天：每次请求顺手扫一次（同一数据根每小时最多一次）
    try:
        _maybe_purge_trash(root)
    except Exception:
        pass                      # 清理失败不影响这个请求本身

    op = req.get("op") or ""
    fn = OPS.get(op)
    if not fn:
        return {"ok": False, "error": f"不认识 op={op}", "available": sorted(OPS)}

    """
    入口统一校验各类"会拼进路径"的参数。

    为什么要在这里再做一次：单个 op 里校验容易漏。以后新加一个 op、
    忘了校验 pid，就又开了一个口子。这一层是兜底 —— 谁传进来都先过这里。
    """
    try:
        import projects as _pl
        for key in ("pid", "node_id", "nodeId"):
            v = req.get(key)
            if key in ("node_id", "nodeId"):
                continue          # node_id 只在项目内部用，不拼路径
            if v not in (None, "") and not _pl.is_safe_pid(v):
                return {"ok": False, "error": f"参数 {key} 不合法: {v!r}"}
    except Exception:
        pass                      # 校验本身失败不影响正常调用

    args = {k: v for k, v in req.items() if k not in ("project_root", "op")}
    # body 单独传的也摊平
    if isinstance(args.get("body"), dict):
        merged = dict(args["body"])
        merged.update({k: v for k, v in args.items() if k != "body"})
        args = merged

    # 前端习惯驼峰（nodeId / assetId），Python 用下划线。两种都收，
    # 否则会静默失败成「参数不对」，而前端只看到 ok:false。
    def camel_to_snake(k: str) -> str:
        out = []
        for ch in k:
            if ch.isupper():
                out.append("_")
                out.append(ch.lower())
            else:
                out.append(ch)
        return "".join(out)

    norm = {}
    for k, v in args.items():
        norm[camel_to_snake(k)] = v
    args = norm

    try:
        return fn(root, **args)
    except TypeError as e:
        """
        这个分支最常见的原因不是"前端传错了"，而是**worker 跑的是旧代码**。

        worker 是常驻进程：改了 studio.py 之后，不重启插件它还在跑旧的，
        新加的 op 会说"不认识 op"，改了签名会说"unexpected keyword argument"。
        两层含义都写出来，省得下一轮又对着"参数不对"猜半天。
        """
        return {"ok": False,
                "error": f"参数不对（{op}）: {e}",
                "hint": "如果刚更新过插件：在插件管理里关掉再打开，"
                        "让常驻 Python worker 换新代码，然后刷新页面"}
    except Exception as e:
        return {"ok": False, "error": f"{type(e).__name__}: {e}",
                "traceback": traceback.format_exc()[-900:]}


def main() -> int:
    try:
        req = json.loads(sys.stdin.read() or "{}")
    except Exception as e:
        print(json.dumps({"ok": False, "error": f"bad json: {e}"}, ensure_ascii=False))
        return 0

    print(json.dumps(dispatch(req), ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
