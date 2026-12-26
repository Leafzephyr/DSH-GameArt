"""
Midjourney 生图卡片的参数表（单一事实来源）。

为什么要有这个模块
------------------
MJ 的参数不是随便的键值对：每个参数有**范围**、**默认值**，而且**跟版本有关**
（Niji 8 不支持 quality / cref / cw / dref / dw / stop；V7 起 cref 被 Omni
Reference 取代；draft 与 hd 互斥；v8.2 的原始风格必须 raw:true …）。
前端要按这张表画控件、按版本灰显；后端要按同一张表校验、生成 body ——
两处各写一份必然分叉，所以：**表只写在这里**。

- `spec()`           给前端：版本清单、比例清单、分组、每个参数的控件/范围/说明
- `to_body(params)`  给后端：校验 + 归一 + 生成 APIMart /midjourney/generations 的 body
- `flags(params)`    给预览：把生效参数写成 MJ 原生写法（--v 8.2 --ar 16:9 --s 250）

约束以谁为准
------------
请求发到 APIMart，所以**真正会被拒绝/计费的约束以 APIMart 文档为准**；
Midjourney 官方文档用来理解语义与版本归属（2026-12-26 核对）：
  - 官方：当前默认 V9；V8.2 是 2026-07-24~12-08 的默认；V8.x / V9 里 Omni
    Reference 已被 Edit Model 取代（--oref / --ow 只在 V7）。
  - APIMart：版本清单到 8.2（没有 V9）；draft 支持 v7 / v8.1 / v8.2 / Niji 8；
    hd 支持 v8.1 / v8.2 / Niji 8；Niji 8 不支持 quality / cref / cw / dref / dw / stop。
APIMart 没列出的（V9、--thinking、--tile x/y）**不放进可选清单**，等它更新文档再加。
"""
from __future__ import annotations

import re

# ---------------------------------------------------------------------------
# 版本
# ---------------------------------------------------------------------------
# "" = 不指定：由接口按它当前的默认决定（不在我们这边写死某个版本当默认）
VERSIONS = [
    {"value": "", "label": "不指定（接口默认）"},
    {"value": "8.2", "label": "V8.2"},
    {"value": "8.1", "label": "V8.1"},
    {"value": "7", "label": "V7"},
    {"value": "6.1", "label": "V6.1"},
    {"value": "5.2", "label": "V5.2"},
    {"value": "5.1", "label": "V5.1"},
    {"value": "niji 8", "label": "Niji 8"},
    {"value": "niji 7", "label": "Niji 7"},
    {"value": "niji 6", "label": "Niji 6"},
]
_VERSION_SET = {v["value"] for v in VERSIONS}

# 比例：MJ 支持到 14:1（HD 4:1）；这里只给常用的。Niji 8 支持 1:14–14:1。
RATIOS = ["1:1", "4:3", "3:4", "3:2", "2:3", "16:9", "9:16", "21:9", "5:4", "4:5"]


def norm_version(v) -> str:
    """把各种写法归一：'v8.2' / '8.2 ' / 'Niji 8' / 'niji8' → '8.2' / 'niji 8'。"""
    s = str(v or "").strip().lower().replace("_", " ")
    s = re.sub(r"\s+", " ", s)
    if s.startswith("niji"):
        rest = s[4:].strip().lstrip("v").strip()
        return ("niji " + rest).strip()
    if s.startswith("v") and s[1:2].isdigit():
        s = s[1:]
    return s


def is_niji(version: str) -> bool:
    return norm_version(version).startswith("niji")


# ---------------------------------------------------------------------------
# 参数表
# ---------------------------------------------------------------------------
# type: select | range | number | text | toggle
# group: out（版本与输出）| style（风格与创意）| ref（参考）| more（其他）
PARAMS = [
    # ---- 版本与输出 ----
    {
        "key": "version", "group": "out", "label": "版本", "type": "select",
        "default": "", "options": VERSIONS, "inFooter": True,
        "hint": "不指定 = 由接口决定（APIMart 默认）；选了就固定用这个版本",
    },
    {
        "key": "quality", "group": "out", "label": "质量 q", "type": "select",
        "default": "1", "options": [
            {"value": "0.25", "label": "0.25（草稿级，快）"},
            {"value": "0.5", "label": "0.5（低，快）"},
            {"value": "1", "label": "1（默认）"},
            {"value": "2", "label": "2（高，更慢更贵）"},
        ],
        "hint": "渲染花多少时间；Niji 8 不支持",
    },
    {
        "key": "speed", "group": "out", "label": "速度", "type": "select",
        "default": "relax", "options": [
            {"value": "relax", "label": "relax（慢，不额外计费）"},
            {"value": "fast", "label": "fast（快）"},
            {"value": "turbo", "label": "turbo（最快；v8.x / Niji 8 按 fast 计费）"},
        ],
        "hint": "排队档位；v8.x 与 Niji 8 的 turbo 会按 fast 执行与计费",
    },
    {
        "key": "raw", "group": "out", "label": "原始风格 raw", "type": "toggle",
        "default": False,
        "hint": "关掉 MJ 默认审美，更贴近提示词字面（v5.1+）；v8.2 用 raw 字段，不传 style:raw",
    },
    {
        "key": "hd", "group": "out", "label": "高清 HD", "type": "toggle",
        "default": False,
        "hint": "原生 2K；仅 V8.1 / V8.2 / Niji 8；与「草图」互斥",
    },
    {
        "key": "draft", "group": "out", "label": "草图 draft", "type": "toggle",
        "default": False,
        "hint": "一次出一批小图，快而便宜；仅 V7 / V8.1 / V8.2 / Niji 8（APIMart）；与「高清」互斥",
    },
    {
        "key": "tile", "group": "out", "label": "无缝平铺 tile", "type": "toggle",
        "default": False,
        "hint": "出可平铺的图案（做贴图/背景用）",
    },
    # ---- 风格与创意 ----
    {
        "key": "stylize", "group": "style", "label": "风格化 stylize", "type": "range",
        "default": 100, "min": 0, "max": 1000, "step": 1,
        "hint": "0–1000，默认 100。越高越艺术化、越偏离提示词字面",
    },
    {
        "key": "chaos", "group": "style", "label": "混乱 chaos", "type": "range",
        "default": 0, "min": 0, "max": 100, "step": 1,
        "hint": "0–100，默认 0。越大四张之间的构图差异越大",
    },
    {
        "key": "weird", "group": "style", "label": "奇异 weird", "type": "range",
        "default": 0, "min": 0, "max": 3000, "step": 10,
        "hint": "0–3000，默认 0。偏离常规的古怪美学，比 chaos 更「怪」",
    },
    {
        "key": "stop", "group": "style", "label": "提前停止 stop", "type": "range",
        "default": 100, "min": 10, "max": 100, "step": 1,
        "hint": "10–100，默认 100。只支持 V5–V6.1 / Niji 6（Niji 8 不支持）",
    },
    # ---- 参考 ----
    {
        "key": "iw", "group": "ref", "label": "垫图权重 iw", "type": "number",
        "default": 1, "min": 0, "max": 3, "step": 0.1,
        "hint": "参考图相对文字的分量：Niji 0–2，其它 0–3，默认 1。只作用于连进卡片的参考图",
    },
    {
        "key": "sref", "group": "ref", "label": "风格参考 sref", "type": "text",
        "default": "", "placeholder": "图片 URL / 风格码 / random（可空格分隔多个）",
        "hint": "只借氛围、材质、光影，不抄对象；V6 起支持。本地图是 data URI，是否收未验证",
    },
    {
        "key": "sw", "group": "ref", "label": "风格权重 sw", "type": "range",
        "default": 100, "min": 0, "max": 1000, "step": 1,
        "hint": "0–1000，默认 100。配合 sref",
    },
    {
        "key": "cref", "group": "ref", "label": "角色参考 cref", "type": "text",
        "default": "", "placeholder": "图片 URL",
        "hint": "V6.1 及以下 / Niji 6 / Niji 7 的角色参考；V7 起改用 Omni Reference、V8 起用 Edit Model",
    },
    {
        "key": "cw", "group": "ref", "label": "角色权重 cw", "type": "range",
        "default": 100, "min": 0, "max": 100, "step": 1,
        "hint": "0–100，默认 100。配合 cref；Niji 8 不支持",
    },
    {
        "key": "dref", "group": "ref", "label": "深度参考 dref", "type": "text",
        "default": "", "placeholder": "图片 URL",
        "hint": "深度图参考；V6 系；Niji 8 不支持",
    },
    {
        "key": "dw", "group": "ref", "label": "深度权重 dw", "type": "number",
        "default": 100, "min": 0, "max": 100, "step": 1,
        "hint": "0–100，默认 100。配合 dref；Niji 8 不支持",
    },
    {
        "key": "personalize", "group": "ref", "label": "个性化 personalize", "type": "text",
        "default": "", "placeholder": "情绪板 / 个性化 code（多个用空格分隔）",
        "hint": "MJ 个性化 / 情绪板 code，不是网页版的 profile 编号",
    },
    # ---- 其他 ----
    {
        "key": "seed", "group": "more", "label": "随机种子 seed", "type": "number",
        "default": "", "min": 0, "max": 4294967295, "step": 1,
        "hint": "整数；固定后更可能复现同一构图（不保证跨渠道完全一致）",
    },
    {
        "key": "no", "group": "more", "label": "排除内容 no", "type": "text",
        "default": "", "placeholder": "例如：ugly, blurry, text",
        "hint": "负面提示词：写不想出现在图里的东西",
    },
    {
        "key": "repeat", "group": "more", "label": "重复 repeat", "type": "number",
        "default": "", "min": 2, "max": 40, "step": 1, "placeholder": "留空 = 1 次",
        "hint": "2–40。每重复一次都算一次钱（花费 ×N）；relax 队列不支持",
    },
    {
        "key": "extra", "group": "more", "label": "附加参数 extra", "type": "text",
        "default": "", "placeholder": "例如：--oref https://… --ow 400",
        "hint": "逃生口：原样追加到提示词末尾（不校验；APIMart 没验证过的参数自担风险）",
    },
]

PARAM_BY_KEY = {p["key"]: p for p in PARAMS}
GROUPS = [
    {"id": "out", "label": "版本与输出"},
    {"id": "style", "label": "风格与创意"},
    {"id": "ref", "label": "参考"},
    {"id": "more", "label": "其他"},
]

# 文本字段不设上限，但别让人贴进来一兆
_TEXT_MAX = 2000


# ---------------------------------------------------------------------------
# 版本支持
# ---------------------------------------------------------------------------
def supports(version: str, key: str) -> bool:
    """当前版本能不能用这个参数（按 APIMart 文档；语义参考官方）。"""
    v = norm_version(version)
    if key in ("version", "ar", "stylize", "chaos", "weird", "tile", "seed",
               "no", "repeat", "extra", "personalize", "speed", "raw", "iw"):
        return True
    if key == "quality":
        return v != "niji 8"
    if key == "stop":
        return v in ("6.1", "5.2", "5.1", "niji 6")
    if key in ("cref", "cw", "dref", "dw"):
        if v == "niji 8":
            return False
        # 官方：V7 用 Omni Reference，V8.x/V9 用 Edit Model 取代了 cref/dref；
        # 「不指定」时 APIMart 按 V8.1 处理 → 同样不可用
        if v in ("7", "8.1", "8.2", ""):
            return False
        return True
    if key == "draft":
        return v in ("7", "8.1", "8.2", "niji 8", "")
    if key == "hd":
        return v in ("8.1", "8.2", "niji 8", "")
    if key in ("sref", "sw"):
        return v not in ("5.2", "5.1")
    return True


def why_not(version: str, key: str) -> str:
    """为什么不支持 —— 给界面显示的一句话原因。"""
    v = norm_version(version)
    if key == "quality":
        return "Niji 8 不支持质量参数"
    if key == "stop":
        return "提前停止只支持 V5–V6.1 / Niji 6"
    if key in ("cref", "cw", "dref", "dw"):
        if v == "niji 8":
            return "Niji 8 不支持这个参数"
        return "V7 起改用 Omni Reference，V8 起用 Edit Model 取代了它"
    if key == "draft":
        return "草图只支持 V7 / V8.1 / V8.2 / Niji 8（APIMart）"
    if key == "hd":
        return "高清只支持 V8.1 / V8.2 / Niji 8（APIMart）"
    if key in ("sref", "sw"):
        return "风格参考从 V6 起才支持"
    return "当前版本不支持"


def max_for(version: str, key: str) -> float | None:
    """按版本收紧的上限（目前只有 iw：Niji 0–2，其它 0–3）。"""
    p = PARAM_BY_KEY.get(key) or {}
    mx = p.get("max")
    if key == "iw" and is_niji(version):
        return 2
    return mx


# ---------------------------------------------------------------------------
# 值归一 / 校验
# ---------------------------------------------------------------------------
def _bool(v) -> bool:
    if isinstance(v, bool):
        return v
    return str(v).strip().lower() in ("1", "true", "on", "yes", "y")


def _num(v, integer: bool):
    s = str(v).strip()
    if s == "":
        return None
    f = float(s)
    return int(round(f)) if integer else f


def clean(params: dict | None, version: str | None = None) -> dict:
    """把参数归一成「前端会存的样子」：所有值都是字符串 / 布尔 → 统一成字符串。

    返回只含**合法且当前版本支持**的键；空值不保留（version 除外 —— 它空着
    表示「不指定」，本身就是一个有效选择）。
    """
    p = dict(params or {})
    v = norm_version(p.get("version") if version is None else version)
    if v not in _VERSION_SET:
        v = ""
    out: dict = {}
    if "version" in p or version is not None:
        out["version"] = v
    for spec in PARAMS:
        k = spec["key"]
        if k == "version" or k not in p:
            continue
        raw = p[k]
        if raw is None or str(raw).strip() == "":
            continue
        if not supports(v, k):
            continue
        if spec["type"] == "toggle":
            out[k] = "1" if _bool(raw) else "0"
            continue
        if spec["type"] in ("range", "number"):
            integer = spec.get("step") == 1
            try:
                n = _num(raw, integer)
            except (TypeError, ValueError):
                continue
            if n is None:
                continue
            lo = spec.get("min", 0)
            hi = max_for(v, k)
            n = max(lo, min(hi if hi is not None else n, n))
            out[k] = str(int(n)) if integer else str(n)
            continue
        # text / select
        out[k] = str(raw).strip()[:_TEXT_MAX]
    return out


def effective(params: dict | None) -> dict:
    """每个参数最终生效的值（没写的取默认）。给界面与预览用。"""
    p = dict(params or {})
    v = norm_version(p.get("version"))
    out = {}
    for spec in PARAMS:
        k = spec["key"]
        raw = p.get(k, None)
        if k == "version":
            out[k] = v if v in _VERSION_SET else ""
            continue
        if raw is None or str(raw).strip() == "":
            out[k] = spec["default"]
        elif spec["type"] == "toggle":
            out[k] = _bool(raw)
        elif spec["type"] in ("range", "number"):
            try:
                out[k] = _num(raw, spec["step"] == 1)
            except (TypeError, ValueError):
                out[k] = spec["default"]
        else:
            out[k] = str(raw)
    return out


def changed(params: dict | None) -> list[str]:
    """哪些参数和默认不一样（用于卡片上的「MJ 参数 N」徽标）。不含 version。"""
    eff = effective(params)
    keys = []
    for spec in PARAMS:
        k = spec["key"]
        if k in ("version", "extra"):
            continue
        if str(eff.get(k)) != str(spec["default"]):
            keys.append(k)
    if str(eff.get("extra") or "").strip():
        keys.append("extra")
    return keys


# ---------------------------------------------------------------------------
# 生成 body
# ---------------------------------------------------------------------------
_FIELD = {
    "quality": "quality",
    "speed": "speed",
    "stylize": "stylize",
    "chaos": "chaos",
    "weird": "weird",
    "stop": "stop",
    "iw": "iw",
    "sref": "sref",
    "sw": "sw",
    "cref": "cref",
    "cw": "cw",
    "dref": "dref",
    "dw": "dw",
    "personalize": "personalize",
    "seed": "seed",
    "no": "negative_prompt",
    "repeat": "repeat",
    "tile": "tile",
    "raw": "raw",
    "hd": "hd",
    "draft": "draft",
}
_INT = {"stylize", "chaos", "weird", "stop", "sw", "cw", "seed", "repeat"}
_FLOAT = {"iw", "dw"}


# ---------------------------------------------------------------------------
# 提示词里写的原生参数（--v 7 --s 250 --no cats …）
#
# 用户在提示词里写参数是最顺手的；但参数如果只留在 prompt 文本里，就：
#   - 界面上「MJ 参数」面板看不到它（看起来没生效）
#   - 结构化字段里若还有别的值，body 会盖掉提示词里的（APIMart 文档：body 优先）
# 所以：**解析出来，让提示词里的 flag 优先于卡片上存的参数**（提示词是用户当下
# 写下的最明确意图）；面板高亮显示它，改面板时由前端把 flag 改回提示词。
# 认不出来的 flag（--oref / --ow / --thinking …）原样留在提示词里，继续发给接口。
# ---------------------------------------------------------------------------
_FLAG_ALIAS = {
    "ar": "ar", "aspect": "ar",
    "v": "version", "version": "version", "niji": "version",
    "s": "stylize", "stylize": "stylize",
    "c": "chaos", "chaos": "chaos",
    "w": "weird", "weird": "weird",
    "q": "quality", "quality": "quality",
    "seed": "seed", "no": "no", "sref": "sref", "sw": "sw",
    "cref": "cref", "cw": "cw", "dref": "dref", "dw": "dw",
    "r": "repeat", "repeat": "repeat", "stop": "stop", "iw": "iw",
    "p": "personalize", "personalize": "personalize", "profile": "personalize",
}
_FLAG_BOOL = {"raw": "raw", "hd": "hd", "draft": "draft", "tile": "tile"}
_FLAG_SPEED = {"fast": "fast", "relax": "relax", "turbo": "turbo"}
_FLAG_RE = re.compile(r"^--[A-Za-z]")


def _is_flag_token(tok: str) -> bool:
    return bool(_FLAG_RE.match(tok or ""))


def parse_flags(prompt: str) -> tuple[str, dict, list[str]]:
    """把提示词里的 MJ 原生参数拆出来。

    返回 (去掉已识别 flag 的文字, {参数键: 值}, [认不出的 flag 片段…])。
    flag 的写法按 MJ 的来：--s 250 / --stylize 250 / --v 7 / --niji 8 /
    --no cats, dogs / --raw / --fast …
    """
    tokens = str(prompt or "").split()
    kept: list[str] = []
    unknown: list[str] = []
    flags: dict = {}
    i = 0
    n = len(tokens)
    while i < n:
        tok = tokens[i]
        if not _is_flag_token(tok):
            kept.append(tok)
            i += 1
            continue
        name = tok[2:].lower()
        j = i + 1
        vals: list[str] = []
        while j < n and not _is_flag_token(tokens[j]):
            vals.append(tokens[j])
            j += 1
        val = " ".join(vals).strip()
        raw_tokens = tokens[i:j]
        i = j
        # 速度：--fast / --relax / --turbo
        if name in _FLAG_SPEED:
            flags["speed"] = _FLAG_SPEED[name]
            continue
        # 布尔：--raw / --hd / --draft / --tile
        if name in _FLAG_BOOL:
            if name == "tile" and val:
                # --tile x / --tile y 是 V9 的写法，APIMart 没列 → 原样留着
                unknown.extend(raw_tokens)
            else:
                flags[_FLAG_BOOL[name]] = True
            continue
        # --style raw（旧写法）→ raw:true；其它 style 值认不出，留着
        if name == "style":
            if val.lower() == "raw":
                flags["raw"] = True
            else:
                unknown.extend(raw_tokens)
            continue
        key = _FLAG_ALIAS.get(name)
        if not key:
            unknown.extend(raw_tokens)
            continue
        if key == "version":
            if name == "niji":
                v = val.strip().lstrip("v").strip() or "7"
                flags["version"] = "niji " + v
            else:
                v = val.strip().lstrip("v").strip()
                if not v:
                    unknown.extend(raw_tokens)
                else:
                    flags["version"] = v
            continue
        if key == "ar":
            if re.match(r"^\d+:\d+$", val):
                flags["ar"] = val
            else:
                unknown.extend(raw_tokens)
            continue
        if not val and key not in ("no",):
            unknown.extend(raw_tokens)
            continue
        flags[key] = val
    return " ".join(kept).strip(), flags, unknown


def merge_params(params: dict | None, prompt: str) -> dict:
    """卡片上存的参数 + 提示词里的 flag → 最终生效的那一份（提示词的优先）。"""
    merged = {str(k): v for k, v in (params or {}).items()
              if v is not None and str(v).strip() != ""}
    _clean, pflags, _unknown = parse_flags(prompt)
    merged.update(pflags)
    return merged


def to_body(params: dict | None, prompt: str,
            size: str = "") -> tuple[dict, str, dict]:
    """
    参数 + 提示词 + 卡片比例 → (body, 纯描述, 报告)。

    报告：{"dropped": [{"key","why"}], "notes": [str]} —— 被丢掉的参数要说清楚，
    不然用户以为生效了（例如 Niji 8 上填了 quality）。
    """
    desc, pflags, unknown = parse_flags(prompt)
    # 提示词里的 flag 优先于卡片上存的参数（提示词是用户当下写下的）
    raw_p = merge_params(params, prompt)
    ver = norm_version(raw_p.get("version"))
    if ver not in _VERSION_SET:
        ver = ""
    body: dict = {}
    dropped: list[dict] = []
    notes: list[str] = []
    clean_p = clean(raw_p, version=ver)

    body["prompt"] = desc

    # ---- 版本 ----
    if ver:
        if is_niji(ver):
            body["niji"] = True
            num = ver.split(" ", 1)[1].strip() if " " in ver else ""
            if num:
                body["version"] = num
        else:
            body["version"] = ver

    # ---- 旧的写法：style: raw / tile: on / hd: on / draft: on / style 其它值 ----
    style = str(raw_p.get("style") or "").strip()
    if style.lower() == "raw":
        body["raw"] = True
    elif style:
        body["style"] = style

    # ---- 每个参数 ----
    for spec in PARAMS:
        k = spec["key"]
        if k in ("version", "extra"):
            continue
        if k not in raw_p:
            continue
        raw = raw_p[k]
        if raw is None or str(raw).strip() == "":
            continue
        if not supports(ver, k):
            dropped.append({"key": k, "why": why_not(ver, k)})
            continue
        if spec["type"] == "toggle":
            on = _bool(raw)
            if on:
                body[_FIELD.get(k, k)] = True
            continue
        if k in _INT:
            try:
                n = int(round(float(raw)))
            except (TypeError, ValueError):
                continue
            if k == "repeat":
                n = max(2, min(40, n))
            elif k == "seed":
                n = max(0, min(4294967295, n))
            else:
                n = max(int(spec.get("min", 0)), min(int(max_for(ver, k) or spec.get("max", 0)), n))
            body[_FIELD[k]] = n
            continue
        if k in _FLOAT:
            try:
                n = float(raw)
            except (TypeError, ValueError):
                continue
            hi = max_for(ver, k)
            n = max(float(spec.get("min", 0)), min(float(hi if hi is not None else spec.get("max", 0)), n))
            body[_FIELD[k]] = n
            continue
        # text / select
        val = str(raw).strip()
        if k == "no":
            body["negative_prompt"] = val
        elif k == "quality":
            body["quality"] = val
        elif k == "speed":
            body["speed"] = val
        else:
            body[_FIELD.get(k, k)] = val

    # ---- 互斥：draft × hd ----
    if body.get("draft") and body.get("hd"):
        body.pop("hd", None)
        dropped.append({"key": "hd", "why": "草图和清晰互斥：两个都开时按草图算"})

    # ---- 比例 ----
    if "size" not in body:
        r = str(raw_p.get("ar") or size or "").strip()
        if re.match(r"^\d+:\d+$", r):
            body["size"] = r
        elif re.match(r"^\d+[x×*]\d+$", r):
            a, b = re.split(r"[x×*]", r)
            g = _gcd(int(a), int(b))
            body["size"] = f"{int(a)//g}:{int(b)//g}"
        else:
            body["size"] = "1:1"

    # ---- 提示词里认不出的 flag 原样留着；逃生口 extra 追加到末尾 ----
    extra = str(raw_p.get("extra") or "").strip()
    if extra:
        notes.append("已把附加参数原样追加到提示词末尾（不做校验）")
    tail = " ".join([x for x in [desc] + unknown + ([extra] if extra else []) if x]).strip()
    body["prompt"] = tail

    # 只保留我们认识的字段（防止前端误传别的东西进 body）
    return body, body["prompt"], {"dropped": dropped, "notes": notes, "version": ver,
                                  "fromPrompt": sorted(pflags.keys())}


def _gcd(a: int, b: int) -> int:
    while b:
        a, b = b, a % b
    return a or 1


# ---------------------------------------------------------------------------
# 预览用的「原生写法」字符串
# ---------------------------------------------------------------------------
def flags(params: dict | None, size: str = "", prompt: str = "") -> list[str]:
    """把生效参数写成 MJ 原生的 --flag 写法（给人看的，不是发给接口的 body）。"""
    p = merge_params(params, prompt)
    # 提示词里写了 --ar 的话，以它为准（不然预览显示的比实际发的还旧）
    size = str(p.get("ar") or size or "")
    ver = norm_version(p.get("version"))
    out: list[str] = []
    if ver in _VERSION_SET and ver:
        if is_niji(ver):
            out.append("--niji " + (ver.split(" ", 1)[1] if " " in ver else ""))
        else:
            out.append("--v " + ver)
    eff = effective(p)
    if size:
        r = str(size).strip()
        if re.match(r"^\d+:\d+$", r):
            out.append("--ar " + r)
        elif re.match(r"^\d+[x×*]\d+$", r):
            a, b = re.split(r"[x×*]", r)
            g = _gcd(int(a), int(b))
            out.append(f"--ar {int(a)//g}:{int(b)//g}")
    if eff.get("raw"):
        out.append("--raw")
    if eff.get("hd"):
        out.append("--hd")
    if eff.get("draft"):
        out.append("--draft")
    if eff.get("tile"):
        out.append("--tile")
    q = eff.get("quality")
    if q is not None and str(q) != "1" and supports(ver, "quality"):
        out.append("--q " + str(q))
    sp = eff.get("speed")
    if sp and sp != "relax":
        out.append("--" + str(sp))
    for k, fl in (("stylize", "--s"), ("chaos", "--c"), ("weird", "--w"),
                  ("stop", "--stop"), ("sw", "--sw"), ("cw", "--cw")):
        v = eff.get(k)
        if v is None or str(v) == str(PARAM_BY_KEY[k]["default"]):
            continue
        if not supports(ver, k):
            continue
        out.append(f"{fl} {v}")
    if str(eff.get("iw")) != "1":
        out.append(f"--iw {eff.get('iw')}")
    if eff.get("dw") not in (None, "", 100, "100"):
        out.append(f"--dw {eff.get('dw')}")
    for k, fl in (("sref", "--sref"), ("cref", "--cref"), ("dref", "--dref"),
                  ("personalize", "--p"), ("seed", "--seed"), ("no", "--no"),
                  ("repeat", "--r")):
        v = eff.get(k)
        if v in (None, ""):
            continue
        if not supports(ver, k):
            continue
        out.append(f"{fl} {v}")
    if str(eff.get("extra") or "").strip():
        out.append(str(eff.get("extra")).strip())
    return out


# ---------------------------------------------------------------------------
# 给前端的声明
# ---------------------------------------------------------------------------
def spec() -> dict:
    return {
        "ok": True,
        "versions": VERSIONS,
        "ratios": RATIOS,
        "groups": GROUPS,
        "params": PARAMS,
        # 给前端做「灰显」用：对每个版本，哪些参数不可用及原因
        "support": {
            v["value"]: {p["key"]: supports(v["value"], p["key"]) for p in PARAMS}
            for v in VERSIONS
        },
        "whyNot": {
            v["value"]: {p["key"]: why_not(v["value"], p["key"])
                         for p in PARAMS if not supports(v["value"], p["key"])}
            for v in VERSIONS
        },
    }
