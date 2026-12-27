r"""
拆层 Skill（PSD 前期）—— 把「怎么拆层 / 怎么辨别遮挡 / 每层怎么抠」做成可替换的 Skill 包。

用户 2026-12-28：自动化里「上半身本来没有那件衣服，却多画了」这类错误改起来很难；
希望把 PSD 前期（拆层规划 + 抠层提示词）抽成可选择的 Skill，多试几个 Skill 看效果；
动画（PSD 打包 / Godot 骨骼 / 预览 MP4）保持内置。

一个 Skill = 一个文件夹，里面：
  skill.json   { "id": "my-skill", "name": "显示名", "description": "一句话",
                 "version": "1", "method": "extract" | "decompose" }
  plan.md      给识图模型的分层规划提示词（可选；支持 {style} / {{#if style}}…{{/if}}）
  layer.md     逐层抠补提示词模板（extract 用；可选。占位符：
               {desc} {label} {canon} {note} {style} {index} {total}）
  decompose.md 一次性整图拆层的提示词模板（decompose 用；可选。占位符 {layers} {count} {style}）
缺哪个提示词文件 → 用内置默认（idle_kit / idle_vision 里的）。

放在哪：
  内置（随插件）：<插件目录>/skills/psd/<id>/
  自定义（用户）：<数据根>/skills/psd/<id>/   （D:\GameArt\skills\psd\...）
自定义 Skill 与内置同 id 时覆盖内置。

注意：暂不直接解析 Codex/Claude 的 SKILL.md（那是给有工具的 agent 读的长说明）；
外部 SKILL 需要改写成上面的 skill.json + 提示词模板，或把它的产物 PSD 通过「↻ 重做待机」接进来。
"""
from __future__ import annotations

import json
import os
import re
from pathlib import Path

DEFAULT_SKILL_ID = "builtin-per-layer"
BUILTIN_CONSERVATIVE_ID = "builtin-conservative"


def builtin_dir() -> str:
    """内置 Skill 目录：<插件目录>/skills/psd。"""
    here = os.path.dirname(os.path.abspath(__file__))
    return os.path.join(os.path.dirname(here), "skills", "psd")


def user_dir(root) -> str:
    """用户自定义 Skill 目录：<数据根>/skills/psd。"""
    return os.path.join(str(root), "skills", "psd")


def _safe_child(folder: Path, name: str) -> Path | None:
    """只允许 skill.json 里写同目录下的简单文件名（防路径穿越）。"""
    n = str(name or "").strip().replace("\\", "/")
    if not n or "/" in n or ".." in n:
        return None
    if not re.search(r"\.(md|txt|json)$", n, re.I):
        return None
    p = folder / n
    return p if p.is_file() else None


def _read(p: Path | None) -> str:
    if p is None:
        return ""
    try:
        return p.read_text(encoding="utf-8").strip()
    except Exception:                                           # noqa: BLE001
        return ""


_VALID_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$")


def _load_folder(folder: Path, builtin: bool) -> dict | None:
    jf = folder / "skill.json"
    if not jf.is_file():
        return None
    try:
        meta = json.loads(jf.read_text(encoding="utf-8"))
    except Exception:                                           # noqa: BLE001
        return None
    if not isinstance(meta, dict):
        return None
    sid = str(meta.get("id") or folder.name).strip()
    if not _VALID_ID.match(sid):
        return None
    method = str(meta.get("method") or "extract").strip().lower()
    if method not in ("extract", "decompose"):
        method = "extract"
    plan_file = _safe_child(folder, str(meta.get("plan_prompt") or "plan.md"))
    layer_file = _safe_child(folder, str(meta.get("layer_prompt") or "layer.md"))
    dec_file = _safe_child(folder, str(meta.get("decompose_prompt") or "decompose.md"))
    if not any((plan_file, layer_file, dec_file)):
        # 一个提示词文件都没有的 skill 没意义（只改 name 不改流程的壳子）
        return None
    return {
        "id": sid,
        "name": str(meta.get("name") or sid)[:60],
        "description": str(meta.get("description") or "")[:300],
        "version": str(meta.get("version") or "1")[:20],
        "method": method,
        "builtin": bool(builtin),
        "dir": str(folder),
        "plan_prompt": _read(plan_file),
        "layer_prompt": _read(layer_file),
        "decompose_prompt": _read(dec_file),
    }


def _scan(base: str, builtin: bool) -> list[dict]:
    out: list[dict] = []
    try:
        names = sorted(os.listdir(base))
    except Exception:                                           # noqa: BLE001
        return out
    for nm in names:
        folder = Path(base) / nm
        if not folder.is_dir():
            continue
        sk = _load_folder(folder, builtin)
        if sk:
            out.append(sk)
    return out


def list_skills(root) -> list[dict]:
    """内置 + 自定义（自定义同 id 覆盖内置），内置在前、自定义在后。返回含提示词的完整列表
    （内部用；对外的摘要见 summary()）。"""
    found: dict[str, dict] = {}
    order: list[str] = []
    for sk in _scan(user_dir(root), builtin=False):
        found[sk["id"]] = sk
        order.append(sk["id"])
    for sk in _scan(builtin_dir(), builtin=True):
        if sk["id"] in found:
            continue
        found[sk["id"]] = sk
        order.append(sk["id"])
    skills = [found[i] for i in order]
    # 内置在前，自定义在后；内置里 default 排第一
    skills.sort(key=lambda s: (0 if s.get("builtin") else 1,
                               0 if s["id"] == DEFAULT_SKILL_ID else 1, s["id"]))
    return skills


def get_skill(root, skill_id: str = "") -> dict | None:
    """按 id 取 Skill；空 id → 默认内置；找不到返回 None。"""
    skills = list_skills(root)
    sid = str(skill_id or "").strip()
    if not sid:
        sid = DEFAULT_SKILL_ID
    for sk in skills:
        if sk["id"] == sid:
            return sk
    if not skill_id:
        return skills[0] if skills else None
    return None


def summary(sk: dict | None) -> dict:
    if not sk:
        return {}
    return {k: sk.get(k) for k in ("id", "name", "description", "version", "method",
                                   "builtin", "dir")}


def render_template(tpl: str, ctx: dict) -> str:
    """极简模板：{{#if key}}…{{/if}}（不嵌套）+ {key} 占位符。不用 str.format，
    以免提示词里的 JSON 花括号被当格式符。未知占位符原样保留。"""
    s = str(tpl or "")

    def repl_if(m):
        key = m.group(1).strip()
        return m.group(2) if ctx.get(key) else ""

    s = re.sub(r"\{\{#if\s+([A-Za-z0-9_]+)\s*\}\}(.*?)\{\{/if\}\}", repl_if, s, flags=re.S)
    for k, v in ctx.items():
        s = s.replace("{" + k + "}", "" if v is None else str(v))
    return s
