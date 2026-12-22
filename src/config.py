"""
配置层：供应商登记、读写 settings.json、模型列表

设计要点：
  1. 配置是文件（config/settings.json）—— 人和 agent 都能读能改
  2. key 只存在本机，GET 时永远只回掩码
  3. 每家供应商都声明「怎么拉模型」，拉不到就退回已知列表并说明原因
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONFIG_DIR = ROOT / "config"
SETTINGS = CONFIG_DIR / "settings.json"


# ----------------------------------------------------------------------
# 供应商登记表
#
# kind:
#   openai     —— OpenAI 兼容：POST {base}/images/generations
#   dashscope  —— 阿里云原生异步：提交任务 + 轮询
# ----------------------------------------------------------------------
PROTOCOLS = {
    "midjourney": {
        "label": "Midjourney 专用接口",
        "short": "MJ 专用",
        "how": "POST {base}/midjourney/generations，字段是结构化的（size / version / personalize…），"
               "一次返回 4 张图，轮询 /tasks/{id} 取结果。",
        "when": "MJ 不走 /images/generations。模型名含 midjourney / mj / niji 时自动走这条。",
    },
    "openai": {
        "label": "OpenAI 兼容（同步）",
        "short": "OpenAI 同步",
        "how": "POST {base}/images/generations，一次返回图（b64 或 url）。",
        "when": "绝大多数中转站、及各家的兼容模式都走这个。",
    },
    "async-task": {
        "label": "OpenAI 兼容（异步任务）",
        "short": "OpenAI 异步",
        "how": "POST 提交拿 task_id → 轮询 GET {base}/tasks/{id} 直到 completed。",
        "when": "接口形状像 OpenAI，但生成是排队的。",
    },
    "dashscope": {
        "label": "阿里云原生异步",
        "short": "阿里原生",
        "how": "POST …/image-synthesis 带 X-DashScope-Async: enable，拿 task_id 后轮询。",
        "when": "通义万相原生接口。走兼容模式时改用 OpenAI 兼容。",
    },
}

# ----------------------------------------------------------------------
# MJ 模型识别
#
# 为什么需要：MJ 是**独立端点 + 独立字段名**，跟 OpenAI 兼容接口完全不同。
# 之前用 /images/generations 调 model=midjourney，服务器回 model_price_error，
# 看起来像"模型没开通"，实际是走错了接口。
# ----------------------------------------------------------------------
_MJ_PAT = ("midjourney", "niji", "-mj", "mj-", "mj_")


def is_mj_model(model: str) -> bool:
    m = (model or "").strip().lower()
    if not m:
        return False
    if m in ("midjourney", "mj"):
        return True
    return any(p in m for p in _MJ_PAT)

PROVIDERS: dict[str, dict] = {
    "volcengine": {
        "id": "volcengine",
        "label": "火山方舟（即梦 / Seedream）",
        "kind": "openai",
        "base": "https://ark.cn-beijing.volces.com/api/v3",
        "key_env": "ARK_API_KEY",
        "console": "https://console.volcengine.com/ark",
        "key_hint": "控制台 → API Key 管理 → 创建。图像模型需先开通。",
        "note": "国内直连，不需代理。推荐先用这家。",
        "known": [
            "doubao-seedream-3-0-t2i-250415",
            "doubao-seedream-4-0-250828",
        ],
        "sizes": ["1024x1024", "864x1152", "1152x864", "1280x720", "720x1280"],
    },
    "dashscope": {
        "id": "dashscope",
        "label": "阿里云百炼（通义万相）",
        "kind": "dashscope",
        "base": "https://dashscope.aliyuncs.com",
        "key_env": "DASHSCOPE_API_KEY",
        "console": "https://bailian.console.aliyun.com/",
        "key_hint": "百炼控制台 → API-KEY 管理 → 创建。",
        "note": "国内直连。走原生异步接口，不走 OpenAI 兼容。",
        "known": ["wanx2.1-t2i-turbo", "wanx2.1-t2i-plus", "wanx-v1"],
        "sizes": ["1024*1024", "720*1280", "1280*720", "768*1152", "1152*768"],
    },
    "openai": {
        "id": "openai",
        "label": "OpenAI（gpt-image）",
        "kind": "openai",
        "base": "https://api.openai.com/v1",
        "key_env": "OPENAI_API_KEY",
        "console": "https://platform.openai.com/api-keys",
        "key_hint": "platform.openai.com → API keys。",
        "note": "中国大陆需代理。",
        "known": ["gpt-image-1", "dall-e-3"],
        "sizes": ["1024x1024", "1024x1536", "1536x1024"],
    },
    "apimart": {
        "id": "apimart",
        "label": "APIMart（apib.ai）",
        "kind": "async-task",          # 默认 OpenAI 兼容异步；MJ 模型自动走专用端点
        "base": "https://api.apib.ai/v1",
        "key_env": "APIMART_API_KEY",
        "console": "https://apib.ai",
        "key_hint": "该站已停中国大陆新用户注册。",
        "note": "⚠ 2026-12-31 起终止中国大陆支持。MJ 模型自动走 /midjourney/generations。",
        "known": [
            "midjourney",
            "gpt-image-2.5-sunburst", "gpt-image-2.5-flare",
            "seedream-5-5",
            "flux-3-image", "qwen-image-3.0-pro",
            "nano-banana-3-ext", "grok-imagine-image-2.0",
        ],
        "sizes": ["1024x1024", "1024x1792", "1792x1024"],
    },
    "custom": {
        "id": "custom",
        "label": "自定义 / 中转",
        "kind": "openai",
        "base": "",
        "key_env": "IMAGE_API_KEY",
        "console": "",
        "key_hint": "任何 OpenAI 兼容端点，例如自建中转。",
        "note": "自己填 base（到 /v1 为止）和模型名。",
        "known": [],
        "sizes": ["1024x1024", "1024x1792", "1792x1024"],
    },
}

DEFAULT_SETTINGS = {
    "active": "volcengine",
    "providers": {pid: {"base": p["base"], "key": "", "model": (p["known"] or [""])[0],
                        "size": p["sizes"][0], "models": list(p["known"])}
                  for pid, p in PROVIDERS.items()},
    "defaults": {"n": 1},
    # mock = 不联网、不花钱、本地画占位图。
    # 用于开发自测：整条链路（提交/轮询/落盘/档案/放画布）都能跑，
    # 只是不出真图。界面上会有明显的红色标记，不会让人以为是真出图。
    "mock": False,
    # 对话模型（首页那个输入框用它）
    "llm": {"base": "https://api.deepseek.com", "key": "",
            "model": "deepseek-chat",
            "models": ["deepseek-chat", "deepseek-reasoner"]},
}


# ----------------------------------------------------------------------
def load() -> dict:
    if not SETTINGS.exists():
        return json.loads(json.dumps(DEFAULT_SETTINGS))
    try:
        data = json.loads(SETTINGS.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return json.loads(json.dumps(DEFAULT_SETTINGS))

    # 补齐新增供应商 / 新字段
    merged = json.loads(json.dumps(DEFAULT_SETTINGS))
    merged["active"] = data.get("active", merged["active"])
    merged["defaults"].update(data.get("defaults") or {})
    merged["llm"].update(data.get("llm") or {})
    if "mock" in data:
        merged["mock"] = bool(data["mock"])
    for pid, p in (data.get("providers") or {}).items():
        if pid in merged["providers"]:
            merged["providers"][pid].update(p)
    return merged


def mock_on() -> bool:
    """是不是 mock 模式。环境变量优先（方便我跑测试时强制开）。"""
    env = os.environ.get("YOUHUI_MOCK", "").strip()
    if env:
        return env not in ("0", "false", "off", "no")
    return bool(load().get("mock"))


def set_mock(on: bool) -> dict:
    data = load()
    data["mock"] = bool(on)
    save(data)
    return public_view()


def save(data: dict) -> None:
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    SETTINGS.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    try:                      # 尽量收紧权限，Windows 上可能无效但不影响
        os.chmod(SETTINGS, 0o600)
    except OSError:
        pass


def mask(key: str) -> str:
    if not key:
        return ""
    return key[:6] + "…" + key[-4:] if len(key) > 14 else "…" + key[-3:]


def public_view() -> dict:
    """给前端的视图：key 换成掩码，其余照常。"""
    data = load()
    out = {"active": data["active"], "defaults": data["defaults"],
           "providers": {}, "registry": {}}
    for pid, p in PROVIDERS.items():
        cfg = data["providers"].get(pid, {})
        key = cfg.get("key") or os.environ.get(p["key_env"], "")
        out["providers"][pid] = {
            "base": cfg.get("base", p["base"]),
            "model": cfg.get("model", ""),
            "size": cfg.get("size", p["sizes"][0]),
            "models": cfg.get("models") or list(p["known"]),
            "key_set": bool(key),
            "key_hint": mask(key),
            "key_from_env": bool(os.environ.get(p["key_env"])),
        }
        out["registry"][pid] = {
            "label": p["label"], "kind": p["kind"],
            "protocol": PROTOCOLS.get(p["kind"], {}).get("label", p["kind"]),
            "protocol_how": PROTOCOLS.get(p["kind"], {}).get("how", ""),
            "note": p["note"],
            "console": p["console"], "key_hint": p["key_hint"],
            "key_env": p["key_env"], "sizes": p["sizes"],
            "known": p["known"],
        }

    llm = resolve_llm()
    out["llm"] = {
        "base": llm["base"],
        "model": llm["model"],
        "models": llm["models"],
        "key_set": llm["key_set"],
        "key_hint": mask(llm["key"]),
    }
    out["mock"] = mock_on()
    out["registry"]["llm"] = {
        "label": "DeepSeek（对话）",
        "kind": "llm",
        "protocol": "OpenAI 兼容",
        "protocol_how": "POST {base}/chat/completions —— 首页那句输入用它来理解。",
        "note": "填了它，首页就能用一句话触发生成。",
        "console": "https://platform.deepseek.com/api_keys",
        "key_hint": "platform.deepseek.com → API keys → 创建",
        "key_env": "DEEPSEEK_API_KEY",
        "sizes": [],
        "known": ["deepseek-chat", "deepseek-reasoner"],
    }
    return out


def resolve_llm() -> dict:
    """对话模型的 base / key / model。key 优先取文件，其次环境变量。"""
    cfg = load().get("llm") or {}
    key = (cfg.get("key") or "").strip() or os.environ.get("DEEPSEEK_API_KEY", "").strip()
    return {
        "base": (cfg.get("base") or "https://api.deepseek.com").strip(),
        "key": key,
        "model": (cfg.get("model") or "deepseek-chat").strip(),
        "models": cfg.get("models") or [],
        "key_set": bool(key),
    }


def save_llm(patch: dict) -> dict:
    data = load()
    llm = data.setdefault("llm", {})
    for k in ("base", "model"):
        if k in patch and patch[k] is not None:
            llm[k] = str(patch[k]).strip()
    if patch.get("key"):
        llm["key"] = str(patch["key"]).strip()
    if patch.get("clear_key"):
        llm["key"] = ""
    if patch.get("models"):
        llm["models"] = patch["models"]
    save(data)
    return public_view()


def resolve_key(pid: str) -> str:
    """生图供应商的 key：优先取文件，其次环境变量。"""
    cfg = load()["providers"].get(pid, {})
    key = (cfg.get("key") or "").strip()
    if key:
        return key
    return os.environ.get(PROVIDERS[pid]["key_env"], "").strip()


def resolve_base(pid: str) -> str:
    cfg = load()["providers"].get(pid, {})
    return (cfg.get("base") or PROVIDERS[pid]["base"]).strip().rstrip("/")


# ----------------------------------------------------------------------
# 模型分类
#
# 中转站一次返回几百个模型，混着 LLM / 视频 / 语音。直接丢给美术师选是灾难。
# 思路：能判出来的排前面并标注，判不出的留在后面 —— 不删除，因为规则会漏。
# ----------------------------------------------------------------------
_IMAGE_HINT = (
    "image", "flux", "dall", "imagen", "seedream", "kolors", "nano-banana",
    "midjourney", "gpt-image", "ideogram", "recraft", "stable-diffusion",
    "sdxl", "z-image", "wan2.7-image", "kling-v", "mai-image",
    "hunyuan-image", "grok-imagine-image", "muse-image",
)
_VIDEO_HINT = (
    "video", "veo", "seedance", "kling-v", "hailuo", "skyreels", "pixverse",
    "viduq", "wan2.1-", "wan2.2-", "runway", "sora",
)
_LLM_HINT = (
    "claude", "gpt-4", "gpt-5", "gpt-6", "deepseek", "qwen3", "qwen4",
    "gemini-2.5-pro", "gemini-3-pro$", "kimi", "glm", "grok-4", "o3", "o4",
    "r1", "chat", "instruct", "thinking",
)


def classify_model(name: str) -> str:
    """返回 image / video / llm / unknown。宁可判 unknown，也不乱猜。"""
    n = (name or "").lower()

    # 先排掉明确的视频
    if any(h in n for h in _VIDEO_HINT) and "image" not in n:
        return "video"
    # 生图特征（优先级最高：seedream、flux、image 这类）
    if any(h in n for h in _IMAGE_HINT):
        return "image"
    if "image" in n:
        return "image"
    # 文本模型
    if any(h in n for h in _LLM_HINT):
        return "llm"
    # 语音
    if any(h in n for h in ("whisper", "tts", "suno", "flowmusic", "speech")):
        return "audio"
    return "unknown"


def sort_models(models: list[str]) -> list[dict]:
    """生图优先排序，并带上类别标签。"""
    order = {"image": 0, "unknown": 1, "video": 2, "llm": 3, "audio": 4}
    seen, out = set(), []
    for m in models:
        if m in seen:
            continue
        seen.add(m)
        out.append({"id": m, "kind": classify_model(m)})
    out.sort(key=lambda x: (order.get(x["kind"], 9), x["id"].lower()))
    return out
#
# 为什么要有这个：配方里声明的是「比例」（ar: 1:1），
# 但每家 API 要的是「像素」（1024x1024 / 1024*1024）。
# 两处各填一次必然打架 —— 配方说方图、设置说横图，出图就不对。
# 所以：比例由配方定，尺寸由比例算，设置页的尺寸只做兜底。
# ----------------------------------------------------------------------
_SIZE_RE = __import__("re").compile(r"^\s*(\d+)\s*[x*×]\s*(\d+)\s*$")


def parse_size(s: str) -> tuple[int, int] | None:
    m = _SIZE_RE.match(s or "")
    return (int(m.group(1)), int(m.group(2))) if m else None


def parse_ar(ar: str) -> float | None:
    m = __import__("re").match(r"^\s*(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)\s*$", ar or "")
    if not m:
        return None
    w, h = float(m.group(1)), float(m.group(2))
    return (w / h) if h else None


def size_for_ar(pid: str, ar: str, fallback: str = "") -> str:
    """在该供应商支持的尺寸里，找比例最接近 ar 的那个。"""
    target = parse_ar(ar)
    sizes = PROVIDERS.get(pid, {}).get("sizes") or []
    if not target or not sizes:
        return fallback or (sizes[0] if sizes else "1024x1024")

    best, best_err = sizes[0], 1e9
    for s in sizes:
        wh = parse_size(s)
        if not wh or not wh[1]:
            continue
        err = abs(wh[0] / wh[1] - target)
        if err < best_err:
            best, best_err = s, err
    return best


def ar_fit(pid: str, ar: str) -> dict:
    """
    比例对得上吗？

    MJ 的 --ar 有十几种，但生图接口的尺寸只有几档。
    要 4:5 只能给 1:1，用户不说的话会以为出错了。
    这个函数就是那句提醒。
    """
    target = parse_ar(ar)
    size = size_for_ar(pid, ar)
    wh = parse_size(size)
    if not target or not wh or not wh[1]:
        return {"requested": ar, "actual": "", "exact": True, "size": size}
    actual = wh[0] / wh[1]
    return {
        "requested": ar,
        "actual": f"{wh[0]}:{wh[1]}" if False else f"{round(actual,2)}:1",
        "size": size,
        "exact": abs(actual - target) < 0.02,
        "hint": ("" if abs(actual - target) < 0.02 else
                 f"要 {ar}，这家只支持 {size}，比例会变成约 {round(actual,2)}:1"),
    }


# ----------------------------------------------------------------------
# 拉模型
# ----------------------------------------------------------------------
def _get_json(url: str, key: str, extra_headers: dict | None = None,
              timeout: int = 25) -> dict:
    headers = {"Authorization": f"Bearer {key}"}
    if extra_headers:
        headers.update(extra_headers)
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def fetch_models(pid: str) -> dict:
    """返回 {ok, models, source, error}。拉不到不报错，退回已知列表。"""
    if pid not in PROVIDERS:
        return {"ok": False, "models": [], "source": "none", "error": f"未知供应商 {pid}"}

    p = PROVIDERS[pid]
    key = resolve_key(pid)
    if not key:
        return {"ok": False, "models": list(p["known"]), "source": "known",
                "error": f"还没填 key（{p['key_env']}）"}

    base = resolve_base(pid)
    if not base:
        return {"ok": False, "models": list(p["known"]), "source": "known",
                "error": "还没填 base URL"}

    # DashScope 的模型列表接口在 compat 模式下
    if p["kind"] == "dashscope":
        url = base.rstrip("/") + "/compatible-mode/v1/models"
    else:
        url = base + "/models"

    try:
        data = _get_json(url, key)
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")[:300]
        return {"ok": False, "models": list(p["known"]), "source": "known",
                "error": f"HTTP {e.code}：{body}",
                "hint": "有些平台不开放模型列表接口。可在下拉里手动填模型名。"}
    except Exception as e:                                    # noqa: BLE001
        return {"ok": False, "models": list(p["known"]), "source": "known",
                "error": f"{type(e).__name__}: {e}"}

    items = data.get("data") or data.get("models") or []
    ids = []
    for it in items:
        if isinstance(it, str):
            ids.append(it)
        elif isinstance(it, dict):
            mid = it.get("id") or it.get("name") or it.get("model")
            if mid:
                ids.append(str(mid))
    if not ids:
        return {"ok": False, "models": list(p["known"]), "source": "known",
                "error": "接口有响应但没解析出模型名", "raw": str(data)[:300]}

    return {"ok": True, "models": sorted(set(ids)), "source": "live", "error": "",
            "classified": sort_models(sorted(set(ids)))}


def test_connection(pid: str) -> dict:
    """只验证 key 能不能用：拉模型，能通就算通。"""
    r = fetch_models(pid)
    key = resolve_key(pid)
    return {
        "ok": r["ok"],
        "key_set": bool(key),
        "base": resolve_base(pid),
        "models": r["models"][:20],
        "source": r["source"],
        "error": r["error"],
        "hint": r.get("hint", ""),
    }
