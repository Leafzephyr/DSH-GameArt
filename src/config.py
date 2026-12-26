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
import time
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
        cat = catalog_of(pid, cfg)
        # 每只模型是不是 Midjourney 系：前端按这个切到「MJ 参数」面板，不自己抄正则
        cat = {**cat, "items": [{**it, "mj": is_mj_model(it["id"])} for it in cat["items"]]}
        out["providers"][pid] = {
            "base": cfg.get("base", p["base"]),
            "model": cfg.get("model", ""),
            "size": cfg.get("size", p["sizes"][0]),
            "models": cfg.get("models") or list(p["known"]),
            "key_set": bool(key),
            "key_hint": mask(key),
            "key_from_env": bool(os.environ.get(p["key_env"])),
            # 目录：拉到的清单 + 勾选 + 分类。前端只按它画选择器，
            # 不再自己去猜哪个是图哪个是视频。
            "catalog": cat,
            "picked": [it["id"] for it in cat["items"] if it["on"]],
            "kinds": {k: sum(1 for it in cat["items"] if it["on"] and it["kind"] == k)
                      for k in MODEL_KINDS},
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
    # 写 "gemini" 就够了：带 image 的（gemini-*-image）在上面已经被判成图像，
    # 到不了这里。原来是 "gemini-3-pro$" —— 那个 $ 是字面量，永远匹配不上。
    "gemini", "kimi", "glm", "grok-4", "o3", "o4",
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


# ----------------------------------------------------------------------
# 模型目录：每个供应商「能用哪些模型」= 拉到的清单 + 用户勾选 + 人工分类
#
# 为什么落在配置里，而不是每次开设置页现算：
#   1. 拉取要联网、要等、可能还算额度 —— 设置页不该每开一次就拉一次
#   2. 分类规则一定会猜错（nano-banana 是图还是文？），猜错了必须能人工改
#   3. 「只用勾选的」需要一个能持久放勾选的地方
# 代价：API 那边上了新模型，得重新拉一次才看得见（拉取时并进目录，不覆盖勾选）。
# 详见 ADR-0010。
# ----------------------------------------------------------------------
MODEL_KINDS = ("image", "video", "audio", "llm", "unknown")

KIND_LABEL = {"image": "图像", "video": "视频", "audio": "音频",
              "llm": "文本", "unknown": "未分类"}


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S")


# ----------------------------------------------------------------------
# 价格
#
# new-api / one-api 系的站点把价目公开在 `GET /api/ratio_config`：
# `data.model_price[模型名]` 是**按次**的美元价（`quota_per_unit=500000` 即
# 50 万配额 = $1）。`GET /api/status` 里有 `quota_display_type` 和
# `usd_exchange_rate`，用来知道这站按什么币种显示。
#
# 有的模型只在「带规格后缀」的键上有价（`flux-2-flex@2MP`），基础名查不到 ——
# 那就取变体里最低的那个，标成「起」。查不到就是没价：显示「—」，不猜不编。
#
# 别的站（OpenAI 官方 / 火山 / 百炼）没有这个接口 → ok:False，UI 显示「—」。
# ----------------------------------------------------------------------
_PRICE_TTL = 6 * 3600        # 价目缓存 6 小时（价格不会一天变几次）
_price_cache: dict = {}      # pid -> {"at_ts": float, "value": dict}


def _price_host(pid: str) -> str:
    base = (resolve_base(pid) or "").rstrip("/")
    if base.endswith("/v1"):
        base = base[:-3].rstrip("/")
    return base


def _price_of(model: str, mp: dict) -> dict | None:
    """精确价优先；没有就取 @规格 变体里最低的，标成「起」。"""
    m = str(model or "").strip()
    if not m:
        return None
    v = mp.get(m)
    if isinstance(v, (int, float)) and v > 0:
        return {"price": float(v), "from": False}
    cands = [float(x) for k, x in mp.items()
             if str(k).startswith(m + "@") and isinstance(x, (int, float)) and x > 0]
    if cands:
        return {"price": min(cands), "from": True}
    return None


def fetch_prices(pid: str, force: bool = False) -> dict:
    """拉这家的价目表。返回 {ok, prices, meta, error, cached}。

    拿不到不算错误 —— 价格是附加信息，缺了照样能生图。
    """
    now = time.time()
    hit = _price_cache.get(pid)
    if hit and not force and (now - hit["at_ts"]) < _PRICE_TTL:
        return {**hit["value"], "cached": True}

    key = resolve_key(pid)
    host = _price_host(pid)
    if not key:
        return {"ok": False, "prices": {}, "meta": {}, "cached": False,
                "error": "还没填 key，拉不到价目"}
    if not host:
        return {"ok": False, "prices": {}, "meta": {}, "cached": False,
                "error": "还没填地址，拉不到价目"}

    try:
        ratio = _get_json(host + "/api/ratio_config", key)
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")[:160]
        return {"ok": False, "prices": {}, "meta": {}, "cached": False,
                "error": f"这家没有公开价目（HTTP {e.code}）{body}"}
    except Exception as e:                                   # noqa: BLE001
        return {"ok": False, "prices": {}, "meta": {}, "cached": False,
                "error": f"{type(e).__name__}: {e}"}

    data = (ratio or {}).get("data") or {}
    mp = data.get("model_price") or {}
    if not isinstance(mp, dict) or not mp:
        return {"ok": False, "prices": {}, "meta": {}, "cached": False,
                "error": "价目接口有响应但里面没有 model_price"}

    meta = {"unit": "次", "currency": "USD", "at": _now()}
    try:
        sd = (_get_json(host + "/api/status", key) or {}).get("data") or {}
        if str(sd.get("quota_display_type") or "").upper() == "CNY":
            meta["currency"] = "CNY"
        rate = float(sd.get("usd_exchange_rate") or 0)
        if rate > 0:
            meta["rate"] = rate
    except Exception:                                        # noqa: BLE001
        pass                                                  # 只有币种猜不到，不影响价格

    value = {"ok": True, "prices": {str(k): float(v) for k, v in mp.items()
                                    if isinstance(v, (int, float))},
             "meta": meta, "error": "", "cached": False}
    _price_cache[pid] = {"at_ts": now, "value": value}
    return value


def annotate_prices(pid: str, items: list[dict]) -> tuple[list[dict], dict]:
    """给目录里的模型补上价格。返回 (items, priceMeta)。

    没价的不动 —— 旧价也不会被清掉（一次接口抖动不该把显示弄没）。
    """
    r = fetch_prices(pid)
    if not r.get("ok"):
        return items, {}
    mp = r["prices"]
    for it in items:
        p = _price_of(it["id"], mp)
        if p:
            it["price"] = p["price"]
            it["priceFrom"] = p["from"]
    return items, r["meta"]


def _norm_kind(kind) -> str:
    k = str(kind or "").strip().lower()
    return k if k in MODEL_KINDS else "unknown"


def _norm_items(items) -> list[dict]:
    """去重、补字段、丢掉没有 id 的项。顺序保留 —— 那就是用户看到的顺序。"""
    out, seen = [], set()
    for it in items or []:
        if isinstance(it, str):
            it = {"id": it}
        if not isinstance(it, dict):
            continue
        mid = str(it.get("id") or it.get("name") or "").strip()
        if not mid or mid in seen:
            continue
        seen.add(mid)
        rec = {"id": mid, "kind": _norm_kind(it.get("kind")),
               "on": bool(it.get("on"))}
        # 价格是随目录一起带回的附属信息：留着，别在每次保存时丢掉
        try:
            if it.get("price") is not None:
                rec["price"] = float(it["price"])
                rec["priceFrom"] = bool(it.get("priceFrom"))
        except (TypeError, ValueError):
            pass
        out.append(rec)
    return out


def catalog_of(pid: str, slot: dict | None = None) -> dict:
    """一个供应商的模型目录：{at, source, items:[{id, kind, on}]}。

    老配置里没有 catalog 时**当场推一份、不写盘**（ADR-0009 的老做法）：
    把已知清单铺开、分类现猜，只把当前默认模型标成已勾 ——
    刚装或刚升级的人看到的仍是「默认那个在用」，跟改之前一样。
    """
    p = PROVIDERS.get(pid) or {}
    s = slot if isinstance(slot, dict) else {}

    cat = s.get("catalog")
    if isinstance(cat, dict) and isinstance(cat.get("items"), list):
        items = _norm_items(cat["items"])
        if items:
            pm = cat.get("priceMeta")
            return {"at": str(cat.get("at") or ""),
                    "source": str(cat.get("source") or "saved"),
                    "items": items,
                    "priceMeta": pm if isinstance(pm, dict) else {}}

    cur = str(s.get("model") or "").strip()
    ids = [str(x) for x in (s.get("models") or p.get("known") or []) if str(x).strip()]
    if cur and cur not in ids:
        ids.insert(0, cur)
    items = [{"id": i, "kind": classify_model(i), "on": bool(cur) and i == cur}
             for i in ids]
    return {"at": "", "source": "guessed", "items": items, "priceMeta": {}}


def merge_catalog(prev_items, ids: list[str], source: str) -> dict:
    """把刚拉到的 ids 并进旧目录：老项的勾选与分类一个字不动，新项默认不勾。

    拉取没覆盖到的老项**不删** —— 网络只回了一半时删掉，等于把用户的勾选弄丢。
    """
    old = {it["id"]: it for it in _norm_items(prev_items)}
    items = []
    for i in ids:
        items.append(old.pop(i, None)
                     or {"id": i, "kind": classify_model(i), "on": False})
    items.extend(old.values())
    return {"at": _now(), "source": source, "items": items}


def touch_catalog(pid: str, slot: dict, on_model: str = "") -> dict:
    """把 slot 里的目录整理好并**就地写进 slot**（不落盘，由调用方 save）。

    两件事：老配置（只有 model / models）补一份目录；
    手填的模型名标成已用 —— 否则「只用勾选的」会把手填的那个挡在外面。
    """
    cat = catalog_of(pid, slot)
    items = cat["items"]
    m = str(on_model or "").strip()
    if m:
        hit = next((it for it in items if it["id"] == m), None)
        if hit:
            hit["on"] = True
            hit["kind"] = classify_model(m) if hit["kind"] == "unknown" else hit["kind"]
        else:
            items.append({"id": m, "kind": classify_model(m), "on": True})
    slot["catalog"] = {"at": cat.get("at") or _now(),
                       "source": cat.get("source") or "saved",
                       "items": items}
    return slot["catalog"]


def _default_of(items: list[dict], model: str) -> str:
    """默认模型必须是勾选里的一个：给的不对就退回「勾选的第一个图像模型」。"""
    on = [it["id"] for it in items if it["on"]]
    m = str(model or "").strip()
    if m and m in on:
        return m
    for it in items:
        if it["on"] and it["kind"] == "image":
            return it["id"]
    return on[0] if on else ""


def save_picked(pid: str, items, model: str = "", price_meta: dict | None = None) -> dict:
    """存目录（勾选 + 分类）与默认模型，返回 public_view()。

    只存一件事实：用户点过「完成」的那份目录。拉取本身不落盘 ——
    拉到一半关掉窗口，不该把配置改成一半。
    """
    if pid not in PROVIDERS:
        raise KeyError(pid)
    data = load()
    slot = data["providers"].setdefault(pid, {})
    norm = _norm_items(items)
    old_cat = slot.get("catalog") if isinstance(slot.get("catalog"), dict) else {}
    meta = price_meta if isinstance(price_meta, dict) and price_meta \
        else (old_cat.get("priceMeta") if isinstance(old_cat.get("priceMeta"), dict) else {})
    slot["catalog"] = {"at": _now(), "source": "saved", "items": norm}
    if meta:
        slot["catalog"]["priceMeta"] = meta
    slot["model"] = _default_of(norm, str(model or "").strip())
    # 老字段跟着存一份 id 清单：还按 models 读的旧前端不至于读到空
    slot["models"] = [it["id"] for it in norm]
    save(data)
    return public_view()


def model_kind(pid: str, model: str) -> str:
    """这个模型在用户目录里被标成哪一类。目录里没有就现猜一次。"""
    m = str(model or "").strip()
    if not m:
        return "unknown"
    try:
        cat = catalog_of(pid, load()["providers"].get(pid, {}))
    except Exception:                                     # noqa: BLE001
        return classify_model(m)
    for it in cat["items"]:
        if it["id"] == m:
            return it["kind"]
    return classify_model(m)


def default_of_kind(pid: str, kind: str = "image") -> str:
    """这一类里**第一个被勾选**的模型。

    卡片上选「跟随设置」时用它：视频卡不该跟到供应商的默认图像模型上去，
    否则一按生成就被类型守卫拦下来 —— 看着像 bug，其实是没得跟。
    """
    k = _norm_kind(kind)
    try:
        cat = catalog_of(pid, load()["providers"].get(pid, {}))
    except Exception:                                     # noqa: BLE001
        return ""
    for it in cat["items"]:
        if it["on"] and it["kind"] == k:
            return it["id"]
    return ""


def price_of(pid: str, model: str) -> dict:
    """这只模型的按次单价：{price, from, currency, unit} ；没价就是 {}。

    价格是随目录一起存的（拉取时从站点价目并进来），这里只读，不联网。
    """
    m = str(model or "").strip()
    if not m:
        return {}
    try:
        slot = load()["providers"].get(pid, {})
        cat = catalog_of(pid, slot)
    except Exception:                                     # noqa: BLE001
        return {}
    for it in cat["items"]:
        if it["id"] != m:
            continue
        if "price" not in it:
            return {}
        meta = cat.get("priceMeta") or {}
        return {"price": it["price"], "from": bool(it.get("priceFrom")),
                "currency": str(meta.get("currency") or "USD"),
                "unit": str(meta.get("unit") or "次")}
    return {}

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


def _models_result(pid: str, ids: list[str], source: str, ok: bool,
                   error: str = "", **extra) -> dict:
    """拉取模型的统一返回形状：清单 + 分类 + 目录（并进已有的勾选）。"""
    prev = catalog_of(pid, load()["providers"].get(pid, {}))["items"]
    cat = merge_catalog(prev, [str(i) for i in ids], source)
    # 顺手把价目带上：同一趟里拿到，用户勾的时候就能看见贵不贵。
    # 拿不到不影响拉取结果（prices 为空 = UI 显示「—」）。
    cat["items"], pm = annotate_prices(pid, cat["items"])
    if pm:
        cat["priceMeta"] = pm
    out = {"ok": ok, "models": [it["id"] for it in cat["items"]],
           "source": source, "error": error,
           "classified": [{"id": it["id"], "kind": it["kind"]} for it in cat["items"]],
           "catalog": cat}
    price_err = "" if cat.get("priceMeta") else fetch_prices(pid).get("error", "")
    if price_err:
        out["priceError"] = price_err
    out.update(extra)
    return out


def fetch_models(pid: str) -> dict:
    """返回 {ok, models, source, error}。拉不到不报错，退回已知列表。"""
    if pid not in PROVIDERS:
        return {"ok": False, "models": [], "source": "none", "error": f"未知供应商 {pid}"}

    p = PROVIDERS[pid]
    key = resolve_key(pid)
    if not key:
        return _models_result(pid, list(p["known"]), "known", False,
                              f"还没填 key（{p['key_env']}）")

    base = resolve_base(pid)
    if not base:
        return _models_result(pid, list(p["known"]), "known", False, "还没填 base URL")

    # DashScope 的模型列表接口在 compat 模式下
    if p["kind"] == "dashscope":
        url = base.rstrip("/") + "/compatible-mode/v1/models"
    else:
        url = base + "/models"

    try:
        data = _get_json(url, key)
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")[:300]
        return _models_result(pid, list(p["known"]), "known", False,
                              f"HTTP {e.code}：{body}",
                              hint="有些平台不开放模型列表接口。可在「默认模型」里手动填模型名。")
    except Exception as e:                                    # noqa: BLE001
        return _models_result(pid, list(p["known"]), "known", False,
                              f"{type(e).__name__}: {e}")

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
        return _models_result(pid, list(p["known"]), "known", False,
                              "接口有响应但没解析出模型名", raw=str(data)[:300])

    return _models_result(pid, sorted(set(ids)), "live", True)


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
