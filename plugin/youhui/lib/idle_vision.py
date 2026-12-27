"""
识图规划（视觉模型）—— 角色待机卡片用。

用户 2026-12-27：卡片也得有识图能力 —— 用视觉模型看连入的原画，给出从底到顶的分层方案
（填进卡片的「分层」），不用每次都回来问对话里的 AI。

配置在 <数据根>/config/vision.json（本机文件，跟其它 key 一样只在本机）：
  {"provider":"deepseek","base":"https://api.deepseek.com","model":"deepseek-flash","key":"…"}
Key 只写不读回；任何接口/日志都不返回它。

DeepSeek 视觉接口（2026-12 官方文档 https://api-docs.deepseek.com/zh-cn/guides/vision.md）：
  POST {base}/chat/completions  OpenAI 兼容；model=deepseek-flash（旧名 deepseek-v4-flash-vision-exp 已下线但还能调）；
  图片放 user 消息 content 数组里的 {"type":"image_url","image_url":{"url":"data:image/jpeg;base64,…"}}。
我们只用它做「规划」，真正抠层还是后面的图像模型。
"""
from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.request
from pathlib import Path

PROVIDERS = {
    "deepseek": {
        "id": "deepseek", "label": "DeepSeek",
        "base": "https://api.deepseek.com", "models": ["deepseek-flash"],
    },
}
DEFAULT_PROVIDER = "deepseek"
VISION_FILE = os.path.join("config", "vision.json")


def _path(root) -> Path:
    return Path(str(root)) / "config" / "vision.json"


def load_config(root) -> dict:
    d = {}
    try:
        d = json.loads(_path(root).read_text(encoding="utf-8"))
    except Exception:                                           # noqa: BLE001
        d = {}
    if not isinstance(d, dict):
        d = {}
    prov = str(d.get("provider") or DEFAULT_PROVIDER)
    base = str(d.get("base") or (PROVIDERS.get(prov, {}).get("base") or PROVIDERS[DEFAULT_PROVIDER]["base"]))
    model = str(d.get("model") or (PROVIDERS.get(prov, {}).get("models") or PROVIDERS[DEFAULT_PROVIDER]["models"])[0])
    return {"provider": prov, "base": base, "model": model, "key": str(d.get("key") or "")}


def public_config(root) -> dict:
    """给前端的配置视图：**绝不带 key 原文**，只说有没有。"""
    c = load_config(root)
    return {"ok": True, "providers": [
        {"id": k, "label": v["label"], "base": v["base"], "models": v["models"]}
        for k, v in PROVIDERS.items()],
        "config": {"provider": c["provider"], "base": c["base"], "model": c["model"],
                   "hasKey": bool(c["key"]), "configured": bool(c["key"])}}


def save_config(root, provider=None, base=None, model=None, api_key=None) -> dict:
    """保存识图模型配置。api_key 为空 = 不改原来的 key；`clearKey: true` 才清掉。"""
    cur = load_config(root)
    if provider is not None and str(provider).strip():
        p = str(provider).strip()
        if p not in PROVIDERS:
            return {"ok": False, "error": f"目前只接了 DeepSeek 识图（provider={p} 不支持）"}
        cur["provider"] = p
    if base is not None and str(base).strip():
        cur["base"] = str(base).strip().rstrip("/")
    if model is not None and str(model).strip():
        cur["model"] = str(model).strip()
    if api_key:
        cur["key"] = str(api_key).strip()
    p = _path(root)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = str(p) + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(cur, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, p)
    return public_config(root)


def clear_key(root) -> dict:
    cur = load_config(root)
    cur["key"] = ""
    p = _path(root)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(cur, ensure_ascii=False, indent=2), encoding="utf-8")
    return public_config(root)


# ----------------------------------------------------------------------
# 让视觉模型给方案
# ----------------------------------------------------------------------

PLAN_PROMPT = """你是 2D 游戏美术的骨骼拆层规划助手。请看这张角色立绘，为它做「呼吸待机」的 2D 骨骼动画规划分层。

请只输出一个 JSON 对象（不要 markdown 代码块、不要多余的话），格式：
{"character": "一句话描述这个角色", "layers": [{"name": "层名（2-6 个汉字）", "note": "这一层包含什么、要补全什么被挡住的地方"}], "order_note": "遮挡关系一句话"}

规则：
- layers 按**从底到顶**（先画的在下面，会被后面的盖住）的顺序排列；不要列出背景层。
- 层数控制在 4-10 层之间：能在动画中独立运动或前后遮挡的部件要分开（例如 双腿、左右臂、武器、头部、前斗篷、后披风 可以各一层）；同一个刚体部件（如头+帽子）尽量合并，省调用次数。
- 有前后面之分的衣物（披风/斗篷的前片与后片）要分开列；握在手里的武器单独一层，并说明哪只手在武器的前面。
- 层名尽量用这些词之一（用于套用对应的抠补与骨骼规则）：双腿与脚、左臂、右臂、法杖与纸符（或把「法杖」换成该武器的名字）、头部、前斗篷躯干、后披风、前裳垂布。若角色没有这些部件，用你认为最贴切的 2-6 字中文名。
- 左右一律以**画面**为准（左臂 = 画面左边的手臂）。
- 被遮挡的隐藏部分，要在 note 里写清楚该补全什么，方便后面逐层抠补。
"""


def _parse_plan(content: str) -> dict | None:
    if not content:
        return None
    s = content.strip()
    s = re.sub(r"^```(?:json)?\s*", "", s)
    s = re.sub(r"\s*```$", "", s)
    try:
        return json.loads(s)
    except Exception:                                           # noqa: BLE001
        pass
    i, j = s.find("{"), s.rfind("}")
    if i >= 0 and j > i:
        try:
            return json.loads(s[i:j + 1])
        except Exception:                                       # noqa: BLE001
            return None
    return None


def _extract_names(obj) -> list[str]:
    out: list[str] = []
    layers = obj.get("layers") if isinstance(obj, dict) else None
    if not isinstance(layers, list):
        return out
    for it in layers:
        if isinstance(it, str):
            nm = it
        elif isinstance(it, dict):
            nm = it.get("name") or it.get("label") or ""
        else:
            continue
        nm = " ".join(str(nm).replace(",", " ").replace("，", " ").split()).strip()
        if nm and nm not in out:
            out.append(nm[:20])
    return out[:10]


MAX_TOKENS = 8000   # deepseek-flash 会先输出 reasoning_content（思考）再给 content；2200 会被截断（试过）


def plan_text(skill, style: str = "") -> str:
    """识图规划提示词：拆层 Skill 给了 plan.md 就用它的，否则用内置 PLAN_PROMPT。"""
    tpl = str((skill or {}).get("plan_prompt") or "").strip()
    if tpl:
        import skilllib
        return skilllib.render_template(tpl, {"style": str(style or "").strip()})
    return PLAN_PROMPT + ("\n\n画风补充（用户写）：" + style if style else "")


def plan(root, image_path, style: str = "", timeout: int = 240, skill_id: str = "") -> dict:
    """调视觉模型看图 → 返回 {"ok", "layers": [层名...], "character", "order_note", ...}。
    skill_id：拆层 Skill（plan.md 决定怎么分层/怎么辨别遮挡）；空 = 默认内置。"""
    cfg = load_config(root)
    if not cfg.get("key"):
        return {"ok": False, "need_config": True,
                "error": "还没配置识图模型的 API Key —— 到「🧩 插件」面板的「识图模型」填 DeepSeek 的 Key；"
                         "或者在对话里把原画发给我，我来帮你规划"}
    if not str(image_path or "") or not os.path.isfile(str(image_path)):
        return {"ok": False, "error": f"找不到原画：{image_path}"}
    try:
        import generate_once
        uri = generate_once._to_data_uri(str(image_path))
    except Exception as e:                                      # noqa: BLE001
        return {"ok": False, "error": f"读图失败：{type(e).__name__}: {e}"}
    skill = None
    try:
        import skilllib
        skill = skilllib.get_skill(root, skill_id)
    except Exception:                                           # noqa: BLE001
        skill = None
    prompt = plan_text(skill, style)
    body = {
        "model": cfg["model"],
        "messages": [{"role": "user", "content": [
            {"type": "text", "text": prompt},
            {"type": "image_url", "image_url": {"url": uri}},
        ]}],
        "max_tokens": MAX_TOKENS,
        "temperature": 0.2,
        "stream": False,
    }
    url = cfg["base"].rstrip("/") + "/chat/completions"
    req = urllib.request.Request(
        url, data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {cfg['key']}"},
        method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = e.read().decode("utf-8", "replace")[:400]
        except Exception:                                       # noqa: BLE001
            pass
        if e.code == 401:
            return {"ok": False, "error": "DeepSeek 说 API Key 不对（401）—— 到 🧩 插件 面板重新填一次"}
        if e.code == 402:
            return {"ok": False, "error": "DeepSeek 余额不足（402）—— 去控制台充值后再试"}
        return {"ok": False, "error": f"识图模型调用失败 HTTP {e.code}：{' '.join(detail.split())[:200]}"}
    except Exception as e:                                      # noqa: BLE001
        return {"ok": False, "error": f"连不上识图模型 / 超时：{type(e).__name__}: {e}"}
    try:
        content = data["choices"][0]["message"]["content"]
        if isinstance(content, list):
            content = "".join(p.get("text", "") if isinstance(p, dict) else str(p) for p in content)
    except Exception:                                           # noqa: BLE001
        return {"ok": False, "error": "识图模型返回里没有 content：" + json.dumps(data, ensure_ascii=False)[:200]}
    obj = _parse_plan(content)
    if not obj:
        fr = ""
        try:
            fr = str(data["choices"][0].get("finish_reason") or "")
        except Exception:                                       # noqa: BLE001
            pass
        hint2 = "（回复被截断：finish_reason=length，思考把 max_tokens 用完了）" if fr == "length" else ""
        return {"ok": False, "error": f"识图模型的回复不是 JSON{hint2}", "raw": str(content)[:600]}
    names = _extract_names(obj)
    if not names:
        return {"ok": False, "error": "识图模型没有给出可用的 layers", "raw": str(content)[:600]}
    notes = {}
    if isinstance(obj.get("layers"), list):
        for it in obj["layers"]:
            if isinstance(it, dict) and it.get("name"):
                notes[str(it["name"])] = str(it.get("note") or "")[:200]
    return {"ok": True, "layers": names, "character": str(obj.get("character") or "")[:80],
            "order_note": str(obj.get("order_note") or "")[:200], "notes": notes,
            "model": cfg["model"], "provider": cfg["provider"],
            "skill": ({"id": skill.get("id"), "name": skill.get("name"),
                       "method": skill.get("method")} if skill else None)}
