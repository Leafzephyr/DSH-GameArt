"""
项目 + 画布布局

一个项目 = 一张画布。画布上摆的是「素材的引用」，不是素材本身 ——
同一张图可以同时出现在两个项目里，删项目不会删图。

这个决定很重要：
  如果项目"拥有"图片，那你在项目 A 里弃用的图，项目 B 也会受影响。
  引用关系则不会。而"这张图在哪个项目用过"以后能从画布布局反查出来。

目录：
  data/projects/<id>.json   一个项目一个文件
"""

from __future__ import annotations

import json
import re
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "projects"

SAFE = re.compile(r'[<>:"/\\|?*\x00-\x1f]')

try:                     # 插件里 src/ 在 sys.path 上；单独跑时同目录也能找到
    import nodetypes
except Exception:        # noqa: BLE001 —— 类型表缺失不该让整个项目库打不开
    nodetypes = None

# ----------------------------------------------------------------------
# 阶段分组（stage）
#
# 这不是"空间画框"——没有宽高、不会满、不会超出。
# 它是**每张图的标签**，画布上可以按标签筛选/隐藏。
#
# 为什么改：用户要的是「项目大了以后，方便找到做到一半的图接着做」。
# 那是一个**归档问题**，不是布局问题。空间画框会带来
# 「放几个就满」「放上去超出去了」这些完全没必要的限制。
# ----------------------------------------------------------------------
STAGES = [
    {"id": "draft",  "name": "草图区",   "color": "#f5a524",
     "hint": "试错、还没定下来的"},
    {"id": "refine", "name": "待优化",   "color": "#4d9fff",
     "hint": "方向对了，要继续改的"},
    {"id": "done",   "name": "完成区",   "color": "#3ddc97",
     "hint": "定稿、要交付的"},
]

STAGE_IDS = {s["id"] for s in STAGES}
STAGE_BY_ID = {s["id"]: s for s in STAGES}
DEFAULT_STAGE = "draft"

# 老数据的兼容：以前的 zone 字段映射到 stage
_ZONE_TO_STAGE = {"ref": "draft", "draft": "draft", "pick": "done"} 


def slug(name: str) -> str:
    """
    id 必须是纯 ASCII —— 否则会混进 URL、文件名、各种奇怪的地方。

    名字可能全是中文（几乎一定），那就退回时间戳 id。
    id 和显示名解耦，改名字不影响 id。
    """
    raw = (name or "").strip().lower()
    # 只留 ascii 字母数字和连字符
    s = re.sub(r"[^a-z0-9]+", "-", raw).strip("-")
    if len(s) >= 3:
        return s[:40]
    return "proj-" + time.strftime("%Y%m%d-%H%M%S")


# 项目 id 只允许这些字符。它是 slug() 的产物，也接受用户手写的短名。
_SAFE_PID = re.compile(r"^[A-Za-z0-9_-]{1,80}$")


def is_safe_pid(pid) -> bool:
    return bool(_SAFE_PID.match(str(pid or "").strip()))


def _path(pid: str) -> Path:
    """
    pid → data/projects/<pid>.json

    为什么必须校验：pid 会被直接拼进路径。不校验时
    ``pid="../../config/settings"`` 解析到 config/settings.json ——
    那里存着 API key。实测能读到，配合 projectDelete 还能把它移进回收站。
    这是安全边界，不是防御性编程。
    """
    p = str(pid or "").strip()
    if not _SAFE_PID.match(p):
        raise ValueError(f"项目 id 不合法：{pid!r}")
    return DATA / f"{p}.json"


# ----------------------------------------------------------------------
def create(name: str, note: str = "", template: str = "") -> dict:
    DATA.mkdir(parents=True, exist_ok=True)
    base = slug(name)
    pid = base
    n = 2
    while _path(pid).exists():
        pid = f"{base}-{n}"
        n += 1

    proj = {
        "id": pid,
        "name": (name or "未命名项目").strip(),
        "note": note,
        "created": time.strftime("%Y-%m-%d %H:%M"),
        "updated": time.strftime("%Y-%m-%d %H:%M"),
        "recipe": template or "",          # 这个项目默认用哪个配方
        "nodes": [],                       # 画布上的东西
        "edges": [],                       # 画布上的连线（图片 → 生图卡片）
        "hidden_stages": [],               # 被隐藏的组（画布上不显示）
        "view": {"x": 0, "y": 0, "z": 1},  # 视口
    }
    save(proj)
    return proj


def ensure_zones(proj: dict) -> dict:
    """
    数据迁移。名字保留是为了少改调用点。

    老项目里有 zones（空间矩形）和节点的 zone 字段，
    现在统一成 stage（标签）。迁移一次就好，之后不再产生 zone。
    """
    # 节点：zone → stage
    for n in proj.get("nodes") or []:
        if "stage" not in n:
            z = n.pop("zone", "") or ""
            n["stage"] = _ZONE_TO_STAGE.get(z, DEFAULT_STAGE)
        n.pop("zone", None)
    # 项目级：老字段清掉
    proj.pop("zones", None)
    proj.pop("zones_on", None)
    if "hidden_stages" not in proj:
        proj["hidden_stages"] = []
    if not isinstance(proj.get("edges"), list):
        proj["edges"] = []

    # 连线指向的节点可能已经被删了 —— 脏边留着会让画布画到空气上。
    ids = {n.get("id") for n in proj.get("nodes") or []}
    proj["edges"] = [e for e in proj["edges"]
                     if isinstance(e, dict) and e.get("from") in ids and e.get("to") in ids]

    # 节点：补档案（老数据没有 archive 字段）
    # 只补结构、不编内容 —— 推不出来的留空，等重新生成或用户手填。
    try:
        from archive import migrate_legacy
        for n in proj.get("nodes") or []:
            migrate_legacy(n)
    except Exception:
        pass

    # 节点：补类型（老数据没有 type 字段）
    #
    # 只补在内存里，不在这里写盘 —— 少一次"迁移脚本跑一半"的风险。
    # 项目下次因为别的原因存盘时 type 自然落下去（幂等）。
    if nodetypes is not None:
        for n in proj.get("nodes") or []:
            nodetypes.normalize(n)

    return proj


def load(pid: str) -> dict | None:
    try:
        p = _path(pid)
    except ValueError:
        return None          # 非法 id 一律当作"没有这个项目"，不抛给上层
    if not p.exists():
        return None
    try:
        return ensure_zones(json.loads(p.read_text(encoding="utf-8")))
    except (json.JSONDecodeError, OSError):
        return None


def save(proj: dict) -> None:
    DATA.mkdir(parents=True, exist_ok=True)
    proj["updated"] = time.strftime("%Y-%m-%d %H:%M")
    # 写盘也走校验：projectDelete 那种"用裸 pid 拼路径"的老写法一旦复用到这里，
    # 就能把内容写到 data/projects 外面去。
    _path(proj["id"]).write_text(
        json.dumps(proj, ensure_ascii=False, indent=2), encoding="utf-8")


def delete(pid: str) -> bool:
    try:
        p = _path(pid)
    except ValueError:
        return False
    if p.exists():
        p.unlink()
        return True
    return False


def list_all() -> list[dict]:
    """列表用精简视图 —— 带上封面（前几张图）和计数。"""
    if not DATA.exists():
        return []
    out = []
    for f in DATA.glob("*.json"):
        try:
            p = json.loads(f.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            continue
        nodes = p.get("nodes") or []
        out.append({
            "id": p["id"],
            "name": p.get("name", p["id"]),
            "note": p.get("note", ""),
            "created": p.get("created", ""),
            "updated": p.get("updated", ""),
            "recipe": p.get("recipe", ""),
            "count": len(nodes),
            "covers": [n.get("assetId") for n in nodes
                       if n.get("kind") == "image"][:4],
        })
    out.sort(key=lambda x: x.get("updated", ""), reverse=True)
    return out


# ----------------------------------------------------------------------
def _new_node_id(proj: dict) -> str:
    """
    节点 id。

    早先用 int(time.time()*1000)，循环里批量加节点会撞（同一毫秒）。
    撞了之后 moveremove 会同时命中两个，症状很难查。所以用序列号兜底。
    """
    used = {n.get("id") for n in proj.get("nodes") or []}
    base = int(time.time() * 1000)
    n = 0
    while f"n{base + n}" in used:
        n += 1
    return f"n{base + n}"


def free_spot(proj: dict, w: float = 220, h: float = 220,
              gap: float = 30) -> tuple[float, float]:
    """
    找一个不跟已有节点重叠的位置。

    没有"区"了，就是往右排一行排满换行 —— 因为分组是标签，不是空间。
    """
    nodes = proj.get("nodes") or []
    if not nodes:
        return 60.0, 80.0

    visible = [n for n in nodes if n.get("stage") not in (proj.get("hidden_stages") or [])]
    pool = visible or nodes

    step_x, step_y = w + gap, h + gap
    x0, y0 = 60.0, 80.0
    # 每行最多几个：按已有内容的宽度估算，最多 6 个
    per_row = 6
    x_max = x0 + step_x * per_row

    def overlaps(x, y):
        return any(
            x < n["x"] + n.get("w", 220) + gap * 0.5 and
            x + w + gap * 0.5 > n["x"] and
            y < n["y"] + n.get("h", 220) + gap * 0.5 and
            y + h + gap * 0.5 > n["y"]
            for n in pool
        )

    y = y0
    for _ in range(200):
        x = x0
        while x < x_max:
            if not overlaps(x, y):
                return round(x, 1), round(y, 1)
            x += step_x
        y += step_y
    return x0, y


def overlaps(nodes, x, y, w, h, margin: float = 12.0, include_groups: bool = False) -> bool:
    """新节点 (x, y, w, h) 会不会压到已有节点（分组是框，默认不算障碍；
    include_groups=True 时连分组框也算障碍 —— 给「自动分组」摆整个组框用）。"""
    for n in nodes or []:
        if (n.get("type") or "") == "group" and not include_groups:
            continue
        nx, ny = float(n.get("x") or 0), float(n.get("y") or 0)
        nw, nh = float(n.get("w") or 220), float(n.get("h") or 220)
        if (x < nx + nw + margin and x + w + margin > nx
                and y < ny + nh + margin and y + h + margin > ny):
            return True
    return False


def place_beside(nodes, anchor, w, h, gap: float = 40.0, row_gap: float = 24.0):
    """
    给新生成的结果找一个**不压住任何已有节点**的位置（2026-12-27 用户反馈：
    「新生成的不要盖在以前的卡片上，排版别太随意」）。

      1. 先在锚点（生图卡片 / 工作台）右边一列里找：从锚点顶部往下扫，
         碰到挡路的就跳到它下面再试 —— 同一张卡片再生成一次，会落在上一次结果
         的下面，不会叠在一起；
      2. 一列只往下找「锚点顶部起 2600px」这么深；再往下太远了 —— 改往右再开
         一列（列间距 = 节点宽 + gap）；
      3. 都找不到 → 返回 (None, None)，由调用方用 free_spot 兜底。
    """
    if not anchor:
        return None, None
    cx = float(anchor.get("x") or 0)
    cy = float(anchor.get("y") or 0)
    cw = float(anchor.get("w") or 360)
    x0 = cx + cw + gap
    y_limit = cy + 2600.0
    for col in range(0, 12):
        x = x0 + col * (w + gap)
        y = cy
        for _ in range(60):
            if not overlaps(nodes, x, y, w, h):
                return round(x, 1), round(y, 1)
            bottoms = []
            for n in nodes or []:
                if (n.get("type") or "") == "group":
                    continue
                nx, ny = float(n.get("x") or 0), float(n.get("y") or 0)
                nw, nh = float(n.get("w") or 220), float(n.get("h") or 220)
                if (x < nx + nw + 12 and x + w + 12 > nx
                        and y < ny + nh + 12 and y + h + 12 > ny):
                    bottoms.append(ny + nh)
            if not bottoms:
                break
            y = max(bottoms) + row_gap
            if y > y_limit:
                break                      # 这一列太深了，换右边一列
    return None, None


def place_group_beside(nodes, anchor, w, h, left_pad: float = 28.0,
                       top_pad: float = 44.0, gap: float = 40.0,
                       row_gap: float = 24.0):
    """给「一次生成的结果组」找位置：组框 (w,h) 放在锚点卡片右边。

    2026-12-28 用户：新生成的内容横向排版，每一列展示 —— **先横向**：从卡片右边开始，
    依次试「紧贴本行已有节点/分组右边 + gap」的候选 x，找第一个不重叠的位置（上一组占着第 1 列，
    新组就紧挨在它右边）。这一行都放不下才换下一行（落到本行挡路物最低点 + row_gap）。
    已有节点和已有分组框都算障碍。找不到返回 (None, None)。"""
    if not anchor:
        return None, None
    cx = float(anchor.get("x") or 0)
    cy = float(anchor.get("y") or 0)
    cw = float(anchor.get("w") or 360)
    x0 = cx + cw + gap - float(left_pad)
    y = cy - float(top_pad)
    for _row in range(0, 40):
        cands = [x0]
        for n in nodes or []:
            ny = float(n.get("y") or 0)
            nh = float(n.get("h") or 220)
            if y < ny + nh + 12 and y + h + 12 > ny:
                cands.append(float(n.get("x") or 0) + float(n.get("w") or 220) + gap)
        for x in sorted(set(round(c, 1) for c in cands)):
            if x < x0:
                continue
            if not overlaps(nodes, x, y, w, h, margin=12.0, include_groups=True):
                return round(x, 1), round(y, 1)
        bottoms = []
        for n in nodes or []:
            ny = float(n.get("y") or 0)
            nh = float(n.get("h") or 220)
            if y < ny + nh + 12 and y + h + 12 > ny:
                bottoms.append(ny + nh)
        if not bottoms:
            break
        y = max(bottoms) + row_gap
    return None, None

def add_node(pid: str, asset_id: str, x: float | None = None, y: float | None = None,
             w: float = 220, h: float = 220, kind: str = "image",
             extra: dict | None = None, zone: str = "", stage: str = "",
             archive: dict | None = None) -> dict | None:
    """zone 参数保留只为兼容旧调用，实际用 stage。

    archive: 出生档案（见 src/archive.py）。不传就给一份空的。
    """
    proj = load(pid)
    if not proj:
        return None

    st = stage or _ZONE_TO_STAGE.get(zone or "", DEFAULT_STAGE)
    if st not in STAGE_IDS:
        st = DEFAULT_STAGE

    if x is None or y is None:
        fx, fy = free_spot(proj, w, h)
        x = fx if x is None else x
        y = fy if y is None else y

    try:
        from archive import normalize
        arc = normalize(archive)
    except Exception:
        arc = archive or {}

    node = {
        "id": _new_node_id(proj),
        "type": "asset",
        "assetId": asset_id,
        "kind": kind,
        "stage": st,
        "x": round(x, 1), "y": round(y, 1),
        "w": round(w, 1), "h": round(h, 1),
        "archive": arc,
    }
    if extra:
        node.update(extra)
        # extra 可能改了 kind（例如历史调用方传 kind="group"）—— 类型跟着走
        if nodetypes is not None:
            node["type"] = nodetypes.infer(node)
    proj["nodes"].append(node)
    save(proj)
    return node


def add_recipe_card(pid: str, recipe: str = "", preset: str = "",
                    x: float | None = None, y: float | None = None) -> dict | None:
    """在画布上放一张配方卡片。"""
    proj = load(pid)
    if not proj:
        return None
    if x is None or y is None:
        fx, fy = free_spot(proj, 320, 60)
        x = fx if x is None else x
        y = fy if y is None else y
    node = {
        "id": _new_node_id(proj),
        "type": "recipe",
        "kind": "recipe",
        "assetId": "",
        "x": round(x, 1), "y": round(y, 1),
        "w": 320, "h": 0,                      # h=0 表示高度自动
        "cfg": {"recipe": recipe, "preset": preset, "slots": {}},
    }
    proj["nodes"].append(node)
    save(proj)
    return node


def move_node(pid: str, node_id: str, x: float, y: float) -> bool:
    proj = load(pid)
    if not proj:
        return False
    for n in proj["nodes"]:
        if n["id"] == node_id:
            n["x"], n["y"] = round(x, 1), round(y, 1)
            save(proj)
            return True
    return False


def set_node_name(pid: str, node_id: str, name: str) -> dict | None:
    """给节点起名（用户标注，不是生成信息）。"""
    proj = load(pid)
    if not proj:
        return None
    v = str(name or "").strip()[:60]
    for n in proj["nodes"]:
        if n["id"] != node_id:
            continue
        if v:
            n["name"] = v
        else:
            n.pop("name", None)      # 空名 = 删除这个字段，不留空串
        save(proj)
        return n
    return None


def update_archive(pid: str, node_id: str, patch: dict) -> dict | None:
    """
    改档案的某几段。只合并传入的 section，别的段不动。

    patch 形状（每段都可选）：
      {"judge": {"state": "采用", "why": "造型和定稿一致"},
       "rel":   {"parent": "generated/xxx"},
       "dest":  {"target": "Unity", "path": "Art/Chars/hero_a.png"},
       "birth": {"refs": ["thumb/hero_a_ref"]}}

    judge.state 会走校验 —— 非法值抛 ValueError，不静默改成默认。
    """
    proj = load(pid)
    if not proj:
        return None

    try:
        from archive import normalize, set_judge
    except Exception:
        return None

    for n in proj["nodes"]:
        if n["id"] != node_id:
            continue

        arc = normalize(n.get("archive"))
        by = str(patch.get("by") or "user")

        if isinstance(patch.get("judge"), dict):
            j = patch["judge"]
            if "state" in j:
                arc = set_judge(arc, str(j["state"]), by=str(j.get("by") or by),
                                why=str(j.get("why") or ""))
            else:
                for k in ("by", "why"):
                    if k in j:
                        arc["judge"][k] = str(j[k])

        if isinstance(patch.get("rel"), dict):
            r = patch["rel"]
            if "parent" in r:
                arc["rel"]["parent"] = str(r["parent"] or "")
            if "children" in r and isinstance(r["children"], list):
                arc["rel"]["children"] = [str(x) for x in r["children"]]
            if r.get("addChild"):
                c = str(r["addChild"])
                if c and c not in arc["rel"]["children"]:
                    arc["rel"]["children"].append(c)

        if isinstance(patch.get("dest"), dict):
            for k in ("path", "target", "note"):
                if k in patch["dest"]:
                    arc["dest"][k] = str(patch["dest"][k] or "")

        if isinstance(patch.get("birth"), dict):
            b = patch["birth"]
            if "refs" in b and isinstance(b["refs"], list):
                arc["birth"]["refs"] = [str(x) for x in b["refs"]]
            if "slots" in b and isinstance(b["slots"], dict):
                arc["birth"]["slots"] = {str(a): str(v) for a, v in b["slots"].items()}
            for k in ("recipe", "preset", "model", "prompt", "size", "batch", "at"):
                if k in b:
                    arc["birth"][k] = str(b[k] or "")

        n["archive"] = arc
        save(proj)
        return n
    return None


def find_by_archive(pid: str, **want) -> list:
    """
    按档案字段找节点。例如 find_by_archive(pid, judge_state="采用")。

    支持：recipe / preset / model / judge_state / judge_by / dest_target / ref
    """
    proj = load(pid)
    if not proj:
        return []

    out = []
    for n in proj["nodes"]:
        a = n.get("archive") or {}
        b, j, d = a.get("birth") or {}, a.get("judge") or {}, a.get("dest") or {}

        ok = True
        if "recipe" in want and b.get("recipe") != want["recipe"]:
            ok = False
        if "preset" in want and b.get("preset") != want["preset"]:
            ok = False
        if "model" in want and b.get("model") != want["model"]:
            ok = False
        if "judge_state" in want and j.get("state") != want["judge_state"]:
            ok = False
        if "judge_by" in want and j.get("by") != want["judge_by"]:
            ok = False
        if "dest_target" in want and d.get("target") != want["dest_target"]:
            ok = False
        if "ref" in want and want["ref"] not in (b.get("refs") or []):
            ok = False
        if ok:
            out.append(n)
    return out


def update_node(pid: str, node_id: str, patch: dict) -> dict | None:
    """
    改节点的配置（不改位置）。

    配方卡片用这个：它在画布上存的是 {recipe, preset, slots}，
    改一下就能换风格，不用回配方页。
    """
    proj = load(pid)
    if not proj:
        return None
    for n in proj["nodes"]:
        if n["id"] != node_id:
            continue
        cfg = n.setdefault("cfg", {})
        for k in ("recipe", "preset"):
            if k in patch and patch[k] is not None:
                cfg[k] = str(patch[k])
        if "slots" in patch and isinstance(patch["slots"], dict):
            cfg["slots"] = {str(a): str(b) for a, b in patch["slots"].items()}
        if "params" in patch:
            p = patch["params"]
            if isinstance(p, dict) and p:
                cfg["params"] = {str(a): str(b) for a, b in p.items()}
            else:
                cfg.pop("params", None)      # 空 = 恢复用配方默认
        # 粘贴进来、又拆不回模板槽位的那段描述
        if patch.get("clear_raw"):
            cfg.pop("raw", None)
        elif "raw" in patch and patch["raw"]:
            cfg["raw"] = str(patch["raw"])[:4000]
        # 生图卡片自己的字段（不经过风格码）
        for k in ("prompt", "model", "provider", "size", "resolution",
                  "kind", "duration"):
            if k in patch and patch[k] is not None:
                cfg[k] = str(patch[k])[:8000 if k == "prompt" else 120]
        if "n" in patch and patch["n"] is not None:
            try:
                cfg["n"] = max(1, min(8, int(patch["n"])))
            except (TypeError, ValueError):
                pass
        # 切换类型（图片 / 视频 / 音频）时记住每一类最后一次的选择
        # （模型 / 供应商 / 比例 / 分辨率 / 时长）—— 切回来原样恢复，不清空。
        if "kindMem" in patch:
            km = patch["kindMem"]
            if isinstance(km, dict) and km:
                clean = {}
                for kk, vv in km.items():
                    if kk not in ("image", "video", "audio") or not isinstance(vv, dict):
                        continue
                    clean[kk] = {str(a): str(b)[:120] for a, b in vv.items()
                                 if a in ("model", "provider", "size", "resolution",
                                          "duration") and b is not None}
                cfg["kindMem"] = clean
            else:
                cfg.pop("kindMem", None)
        if patch.get("stage") and patch["stage"] in STAGE_IDS:
            n["stage"] = patch["stage"]
        for k in ("x", "y", "w", "h"):
            if k in patch and patch[k] is not None:
                n[k] = round(float(patch[k]), 1)
        save(proj)
        return n
    return None


def remove_node(pid: str, node_id: str) -> bool:
    proj = load(pid)
    if not proj:
        return False
    before = len(proj["nodes"])
    proj["nodes"] = [n for n in proj["nodes"] if n["id"] != node_id]
    if len(proj["nodes"]) != before:
        # 节点没了，连着它的边也必须走 —— 否则画布会画一条到空气的线
        proj["edges"] = [e for e in proj.get("edges") or []
                         if e.get("from") != node_id and e.get("to") != node_id]
        save(proj)
        return True
    return False


# ══════════════════════════════════════════════════════════════════════
# 连线（边）
#
# 为什么需要边：在这之前画布上的东西是平铺的 —— 图和图之间没有关系。
# 但用户真实的做法是「指着这张图说：按这张，画这六个」。
# 那条指令里有三个部件：参考图、提示词、结果。
# 边就是把「这张图是这次生成的第几张参考」变成结构，
# 而不是让人在提示词里手写「图片1」。
# ══════════════════════════════════════════════════════════════════════
def _new_edge_id(proj: dict) -> str:
    used = {e.get("id") for e in proj.get("edges") or []}
    base = int(time.time() * 1000)
    n = 0
    while f"e{base + n}" in used:
        n += 1
    return f"e{base + n}"


def add_edge(pid: str, frm: str, to: str) -> dict | None:
    """
    从 frm 连一条线到 to，返回边对象。

    拒绝：自己连自己、连不存在的节点。重复连接静默返回已有那条
    —— 手抖双击会真的发生，报错等于惩罚用户。
    """
    proj = load(pid)
    if not proj:
        return None
    if not frm or not to or frm == to:
        return None

    ids = {n.get("id") for n in proj.get("nodes") or []}
    if frm not in ids or to not in ids:
        return None

    for e in proj.get("edges") or []:
        if e.get("from") == frm and e.get("to") == to:
            return e

    edge = {"id": _new_edge_id(proj), "from": frm, "to": to}
    proj.setdefault("edges", []).append(edge)
    save(proj)
    return edge


def remove_edge(pid: str, edge_id: str = "", frm: str = "", to: str = "") -> bool:
    """按 id 删；也可以按 from/to 删（画布上点线断开时不一定知道 id）。"""
    proj = load(pid)
    if not proj:
        return False
    before = len(proj.get("edges") or [])
    proj["edges"] = [
        e for e in (proj.get("edges") or [])
        if not ((edge_id and e.get("id") == edge_id)
                or (not edge_id and frm and e.get("from") == frm and e.get("to") == to))
    ]
    if len(proj["edges"]) != before:
        save(proj)
        return True
    return False


# ══════════════════════════════════════════════════════════════════════
# 生图卡片
#
# 一张卡片 = 一次生成的配方：提示词 + 模型 + 尺寸 + 参数。
# 和「配方卡片」（kind='recipe'）的区别：
#   recipe 卡片指向 recipes/*.yaml 里一个风格码；
#   gen 卡片自己带完整提示词 —— 不依赖任何风格码文件。
# 刻意保留两条路：老的风格码还能用，但新东西不必先造一个 yaml。
# ══════════════════════════════════════════════════════════════════════
GEN_W, GEN_H = 360.0, 250.0


def add_gen_card(pid: str, x: float | None = None, y: float | None = None,
                 cfg: dict | None = None, w: float = GEN_W,
                 h: float = GEN_H) -> dict | None:
    proj = load(pid)
    if not proj:
        return None
    if x is None or y is None:
        fx, fy = free_spot(proj, w, h)
        x = fx if x is None else x
        y = fy if y is None else y

    c = cfg or {}
    node = {
        "id": _new_node_id(proj),
        "type": "gen",
        "kind": "gen",
        "assetId": "",
        "stage": DEFAULT_STAGE,
        "x": round(x, 1), "y": round(y, 1),
        "w": round(w, 1), "h": round(h, 1),
        "cfg": {
            "prompt": str(c.get("prompt") or ""),
            "model": str(c.get("model") or ""),
            "provider": str(c.get("provider") or ""),
            "size": str(c.get("size") or ""),
            "resolution": str(c.get("resolution") or ""),
            "n": int(c.get("n") or 1),
        },
    }
    proj["nodes"].append(node)
    save(proj)
    return node


def add_typed_node(pid: str, ntype: str = "asset", params: dict | None = None,
                   asset_id: str = "", x: float | None = None,
                   y: float | None = None, w: float | None = None,
                   h: float | None = None, stage: str = "",
                   name: str = "") -> dict | None:
    """
    按**类型**加一个节点（类型表见 src/nodetypes.py）。

    为什么单独一条而不是让 add_node 收 type：
        add_node 的语义是"把一份素材放上画布"，它有比例纠正、assetId 必填
        这些只对图片成立的规矩。新类型（工作台/分组）没有素材，
        混进同一条会让那条路多出一堆 if。

    只做"把记录写对"这一件事，具体执行（例如拆图）由 studio 那边的 op 负责。
    """
    proj = load(pid)
    if not proj:
        return None

    tp = (nodetypes.get(ntype) if nodetypes is not None else None) or {}
    if not tp:
        return None
    dw, dh = tp.get("default_size") or (220.0, 220.0)
    w = float(w if w is not None else dw)
    h = float(h if h is not None else dh)

    st = stage if stage in STAGE_IDS else DEFAULT_STAGE
    if x is None or y is None:
        fx, fy = free_spot(proj, w, h or 160)
        x = fx if x is None else x
        y = fy if y is None else y

    field = tp.get("params_field") or "params"
    node = {
        "id": _new_node_id(proj),
        "type": ntype,
        # kind 是历史字段，前端旧代码按它分支；新类型给个对应值，别让旧代码炸
        "kind": {"asset": "image", "gen": "gen", "workbench": "work",
                 "group": "group"}.get(ntype, ntype),
        "assetId": asset_id or "",
        "stage": st,
        "x": round(x, 1), "y": round(y, 1),
        "w": round(w, 1), "h": round(h, 1),
    }
    if ntype in ("asset", "gen", "recipe"):
        try:
            from archive import normalize
            node["archive"] = normalize(None)
        except Exception:
            node["archive"] = {}
    if field in ("params", "cfg"):
        node[field] = dict(params or {})
    if name:
        node["name"] = str(name)[:60]
    proj["nodes"].append(node)
    save(proj)
    return node


def clone_node(pid: str, node_id: str, dx: float = 60, dy: float = 60) -> dict | None:
    """
    复制一个节点，摆到原节点右下一点点。

    为什么要它：**迭代的正确做法是复制，不是改原件。**
    在原件上改提示词，上一版的记录就没了 —— 用户的过程不可恢复。
    复制一份、只改新那份，画布上就留下了完整的版本谱系。

    卡片复制时连**连进来的线**一起复制 —— 那正是"同样的参考图、再生成一版"。
    图片复制时只复制引用（素材文件只有一份，画布上多一份引用）。
    """
    proj = load(pid)
    if not proj:
        return None
    src = None
    for n in proj.get("nodes") or []:
        if n.get("id") == node_id:
            src = n
            break
    if not src:
        return None

    kind = src.get("kind") or "image"
    ntype = (nodetypes.infer(src) if nodetypes is not None else "asset")
    x = float(src.get("x") or 0) + dx
    y = float(src.get("y") or 0) + dy
    w = float(src.get("w") or GEN_W)
    h = float(src.get("h") or GEN_H)

    if kind == "gen":
        new = add_gen_card(pid, x=x, y=y, cfg=dict(src.get("cfg") or {}), w=w, h=h)
    elif ntype in ("workbench", "group"):
        # 工作台/分组：参数一起复制，否则复制出来的卡片是空壳
        new = add_typed_node(pid, ntype,
                             params=json.loads(json.dumps(src.get("params") or {})),
                             x=x, y=y, w=w, h=h,
                             stage=src.get("stage") or DEFAULT_STAGE)
    else:
        new = add_node(pid, src.get("assetId") or "", x=x, y=y, w=w, h=h,
                       kind=kind, stage=src.get("stage") or DEFAULT_STAGE,
                       archive=json.loads(json.dumps(src.get("archive") or {})))
    if not new:
        return None
    if src.get("name"):
        set_node_name(pid, new["id"], str(src["name"]))
        new["name"] = src["name"]

    # 卡片：把连进来的线也复制一份，顺序保持在前面
    if kind == "gen" or ntype in ("workbench", "group"):
        for e in proj.get("edges") or []:
            if e.get("to") == node_id:
                add_edge(pid, e.get("from"), new["id"])
    return new


def save_view(pid: str, x: float, y: float, z: float) -> bool:
    proj = load(pid)
    if not proj:
        return False
    proj["view"] = {"x": round(x, 1), "y": round(y, 1), "z": round(z, 3)}
    save(proj)
    return True


def set_meta(pid: str, patch: dict) -> dict | None:
    proj = load(pid)
    if not proj:
        return None
    for k in ("name", "note", "recipe"):
        if k in patch and patch[k] is not None:
            proj[k] = str(patch[k])[:200]
    save(proj)
    return proj


def set_zones(pid: str, zones: list | None = None,
              on: bool | None = None) -> dict | None:
    """改分组状态。

    zones 参数现在当成 hidden_stages 用（要隐藏哪些组）；
    on=False 就是"全不隐藏"（等于一整张画布）。
    """
    proj = load(pid)
    if not proj:
        return None
    if on is False:
        proj["hidden_stages"] = []
    if isinstance(zones, list):
        proj["hidden_stages"] = [s for s in zones if s in STAGE_IDS]
    save(proj)
    return proj


def set_hidden(pid: str, hidden: list[str]) -> dict | None:
    """设哪些组在画布上隐藏。"""
    proj = load(pid)
    if not proj:
        return None
    proj["hidden_stages"] = [s for s in hidden if s in STAGE_IDS]
    save(proj)
    return proj


def set_node_stage(pid: str, node_id: str, stage: str) -> bool:
    """把一张图换到另一个组。"""
    if stage not in STAGE_IDS:
        return False
    proj = load(pid)
    if not proj:
        return False
    for n in proj["nodes"]:
        if n["id"] == node_id:
            n["stage"] = stage
            save(proj)
            return True
    return False


def stage_counts(proj: dict) -> dict:
    out = {s["id"]: 0 for s in STAGES}
    for n in proj.get("nodes") or []:
        st = n.get("stage") or DEFAULT_STAGE
        out[st] = out.get(st, 0) + 1
    return out


def set_node_zone(pid: str, node_id: str, zone: str = "") -> bool:
    """兼容旧接口 → 转成 stage。"""
    return set_node_stage(pid, node_id, _ZONE_TO_STAGE.get(zone, zone) or DEFAULT_STAGE)


# ----------------------------------------------------------------------
def where_used(asset_id: str) -> list[dict]:
    """这张图出现在哪些项目里 —— 血缘的雏形。"""
    hits = []
    for p in list_all():
        full = load(p["id"])
        if not full:
            continue
        if any(n.get("assetId") == asset_id for n in full.get("nodes") or []):
            hits.append({"id": p["id"], "name": p["name"]})
    return hits
