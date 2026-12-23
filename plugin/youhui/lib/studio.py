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
import os
import shutil
import sys
import time
import traceback


def _bootstrap(root: str):
    """
    把 Python 业务代码挂上 import 路径。

    两个来源，顺序有意义：
      ① ``<root>/src``  —— 从仓库目录装的时候用它（改一行就生效，开发时就是这个）
      ② ``<插件>/lib/py`` —— 从 npm 装的时候用它（代码随包走，不依赖外部仓库）

    顺序不能反：仓库里两处都有时，用户改的是 ①，得让它赢。
    """
    from_repo = os.path.join(root, "src")
    bundled = os.path.join(os.path.dirname(os.path.abspath(__file__)), "py")

    if os.path.isdir(from_repo) and from_repo not in sys.path:
        sys.path.insert(0, from_repo)          # 仓库里的优先
    if os.path.isdir(bundled) and bundled not in sys.path:
        sys.path.append(bundled)               # 包内自带的兜底

    import config as cfg
    import projects as projlib
    import store
    return cfg, projlib, store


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
            u = urls.get(n.get("assetId") or "")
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
    trash = os.path.join(root, "data", "projects", "_trash")
    items = []
    if os.path.isdir(trash):
        for f in sorted(os.listdir(trash), reverse=True):
            if not f.endswith(".json"):
                continue
            full = os.path.join(trash, f)
            try:
                with open(full, encoding="utf-8") as fh:
                    d = json.load(fh)
                items.append({
                    "name": f,
                    "projectName": d.get("name") or f,
                    "nodeCount": len(d.get("nodes") or []),
                    "deletedAt": time.strftime(
                        "%Y-%m-%d %H:%M", time.localtime(os.path.getmtime(full))),
                })
            except Exception:
                items.append({"name": f, "projectName": f, "nodeCount": 0,
                              "deletedAt": ""})
    return {"ok": True, "trash": items}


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
              resolution: str = "", n: int = 1) -> dict:
    """在画布上放一张生图卡片。"""
    cfg, projlib, store = _bootstrap(root)
    node = projlib.add_gen_card(pid, x=x, y=y, cfg={
        "prompt": prompt, "model": model, "provider": provider,
        "size": size, "resolution": resolution, "n": n,
    })
    if not node:
        return {"ok": False, "error": "加不进去"}
    return {"ok": True, "node": node}


def op_genUpdate(root: str, pid: str, node_id: str, cfg: dict | None = None,
                 **kw) -> dict:
    """改生图卡片的配置。cfg 里可以只有一项（例如只改 prompt）。"""
    c, projlib, store = _bootstrap(root)
    patch = dict(cfg or {})
    for k in ("prompt", "model", "provider", "size", "resolution", "n", "stage"):
        if kw.get(k) not in (None, ""):
            patch[k] = kw[k]
    node = projlib.update_node(pid, node_id, patch)
    if node is None:
        return {"ok": False, "error": "改不了（节点不存在）"}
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


def op_genPrep(root: str, pid: str, node_id: str, mock: bool = False) -> dict:
    """
    准备一次生成：把生图卡片 + 连进它的图，摊成 generate_once 要的参数。

    为什么要多这一步（而不是前端自己拼）：连线的**顺序**就是参考图的顺序。
    顺序只存在后端（边的插入顺序），前端不该猜。所以在这里定。

    返回 refs = 上游节点的 assetId 列表，按连线先后排。
    """
    cfg, projlib, store = _bootstrap(root)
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
                "model": c.get("model") or "",
                "size": c.get("size") or "",
                "resolution": c.get("resolution") or "",
                "n": c.get("n") or 1,
                "refs": []}

    return {
        "ok": True,
        "pid": pid, "nodeId": node_id,
        "project_root": root,
        "project": pid, "genNode": node_id,
        "stage": card.get("stage") or "draft",
        "prompt": prompt,
        "model": c.get("model") or "",
        "provider": c.get("provider") or "",
        "size": c.get("size") or "",
        "resolution": c.get("resolution") or "",
        "n": c.get("n") or 1,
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


def op_configSave(root: str, body: dict) -> dict:
    cfg, projlib, store = _bootstrap(root)
    data = cfg.load()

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
    if body.get("active") in cfg.PROVIDERS:
        data["active"] = body["active"]
    cfg.save(data)
    return {"ok": True, "config": cfg.public_view()}


def op_fetchModels(root: str, pid: str) -> dict:
    cfg, projlib, store = _bootstrap(root)
    return {"ok": True, **cfg.fetch_models(pid)}


def op_llmSave(root: str, body: dict) -> dict:
    cfg, projlib, store = _bootstrap(root)
    return {"ok": True, "llm": cfg.save_llm(body)}


def op_setMock(root: str, on: bool) -> dict:
    cfg, projlib, store = _bootstrap(root)
    cfg.set_mock(bool(on))
    return {"ok": True, "mock": cfg.mock_on()}


# ══════════════════════════════════════════════════════════════════════
# 节点类型（类型表见 src/nodetypes.py）
#
# 前端"加节点"菜单不写死 —— 从后端读，否则菜单和类型表必然分叉。
# ══════════════════════════════════════════════════════════════════════
def op_nodeTypes(root: str) -> dict:
    _bootstrap(root)
    import nodetypes
    return {"ok": True, "types": nodetypes.public_list()}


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
        # 默认值从参数声明算，不再有第二份 default_params 表
        merged = nodetypes.op_defaults(op)
        merged.update({k: v for k, v in p.items() if v not in (None, "")})
        merged["op"] = op
        p = merged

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
        nx = round(card_x + card_w + 40, 1)
        ny = round(card_y + i * (nh + 24), 1)
        child = projlib.add_node(pid, new_aid, x=nx, y=ny, w=nw, h=nh,
                                 stage=node.get("stage") or "draft")
        if not child:
            continue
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
    "fetchModels": op_fetchModels,
    "llmSave": op_llmSave,
    "setMock": op_setMock,
    "nodeTypes": op_nodeTypes,
    "nodeAdd": op_nodeAdd,
    "nodeParams": op_nodeParams,
    "workbenchRun": op_workbenchRun,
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
