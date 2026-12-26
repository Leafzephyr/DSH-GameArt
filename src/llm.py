"""
DeepSeek 接入：把一句人话变成一次可执行的动作

设计原则：
  1. 不让模型自由发挥 —— 它只能回一个固定形状的 JSON 动作
  2. 模型看不到密钥，也碰不到文件系统
  3. 拿不准就回 reply，不硬猜（猜错了比不猜更烦人）

为什么这么做：
  真正的"agent 随便干"在这里是负担。美术师说「出一套冰霜皮肤」，
  需要的不是模型自由绘画，是它准确选中配方 + 填对槽位 + 触发一次生成。
"""

from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.request

DEFAULT_BASE = "https://api.deepseek.com"
DEFAULT_MODEL = "deepseek-chat"


class LLMError(Exception):
    def __init__(self, message: str, detail: str = ""):
        super().__init__(message)
        self.detail = detail


# ----------------------------------------------------------------------
def chat(messages: list[dict], base: str = "", key: str = "",
         model: str = "", timeout: int = 90,
         json_mode: bool = True) -> str:
    base = (base or os.environ.get("DEEPSEEK_BASE_URL") or DEFAULT_BASE).rstrip("/")
    key = key or os.environ.get("DEEPSEEK_API_KEY", "")
    model = model or os.environ.get("DEEPSEEK_MODEL") or DEFAULT_MODEL

    # mock 要在 key 检查之前 —— 它本来就不联网，不该要求有 key
    if mock_llm_on():
        return _mock_chat(messages)

    if not key:
        raise LLMError("还没填 DeepSeek key",
                       "去 设置 → 对话模型，填一个 key。"
                       "（platform.deepseek.com 可以建）")

    body = {"model": model, "messages": messages, "temperature": 0.3,
            "max_tokens": 1200, "stream": False}
    if json_mode:
        body["response_format"] = {"type": "json_object"}

    req = urllib.request.Request(
        base + "/chat/completions",
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json",
                 "Authorization": f"Bearer {key}"},
        method="POST")

    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:500]
        hint = ""
        if e.code == 401:
            hint = "key 不对，去设置里重新填。"
        elif e.code == 402:
            hint = "余额不足，去 platform.deepseek.com 充值。"
        elif e.code == 429:
            hint = "调用太频繁，等一会儿。"
        raise LLMError(f"DeepSeek HTTP {e.code}", (hint + "\n" if hint else "") + detail) from None
    except urllib.error.URLError as e:
        raise LLMError("连不上 DeepSeek", str(e.reason)) from None

    try:
        return data["choices"][0]["message"]["content"] or ""
    except (KeyError, IndexError):
        raise LLMError("DeepSeek 返回形状不对",
                       json.dumps(data, ensure_ascii=False)[:500]) from None


# ----------------------------------------------------------------------
SYSTEM = """你是"游绘"美术工作台的助手。使用者是 2D 游戏美术师，不是程序员。

你能做四件事：
1. 生成图 —— 选配方（风格码）、必要时改提示词、指定放哪一组
2. 改提示词/参数再出一版 —— 用户追问时（"再冷一点""换竖图"）基于上一次改
3. 把画布上已有的图换组 —— "移到完成区"
4. 回答关于这个工作台怎么用的问题

严格只输出一个 JSON 对象，不要 markdown 代码块，不要多余文字。

【出图】
{"action":"generate","recipe":"<配方id>","preset":"<预设名>","slots":{"<槽位>":"<英文值>"},"params":{"<参数>":"<值>"},"stage":"<组id>","say":"中文一句话"}

【换组】
{"action":"move","target":"last","stage":"<组id>","say":"中文一句话"}
  target 可以是 last（上一次出的图）或 all（画布上全部）
  可选 "index": 2 表示只要第 2 张

【只回话 / 问她一个必要的问题 / 给建议】
{"action":"reply","text":"中文回答"}

═══ 追问怎么处理（最重要）═══
下面「上一次的生成」如果存在，说明用户刚出过图。
她说「再冷一点」「换成竖图」「把帽子去掉」这种，是在**改上一次**，不是重新开始：

- 配方和预设**沿用上一次**，除非她明确要换
- slots 里**只写你改的那几个槽**，没写的一律沿用上一次的值（系统会自动合并）
- params 同理，只写要变的（比如只要 {"ar":"9:16"}）
- 不要因为你只看到"冰霜"就把上一次的其他改动丢掉

例子：上一次 face 是 "frost-covered skin, icy blue tones"，
她说「再冷一点」，你就只输出 {"slots":{"face":"frost-covered skin, deep icy blue tones, freezing mist"}}

═══ 规则 ═══
- recipe / preset / stage 必须是清单里真实存在的值，不要编
- stage 决定放哪组：草图区 draft、待优化 refine、完成区 done。拿不准就 draft
- 槽位值写英文（提示词是英文的），say / text 用中文
- 她说"换皮肤/改成冰霜"这类，保留预设，只改 face / body 之类的槽
- 意图不明确、猜错代价大，就用 reply 问一句，别硬猜
- 不要一次生成太多张；不确定就先出一张
"""


def build_context(recipes: list[dict], assets_summary: str = "",
                  stages: list[dict] | None = None,
                  models: list[str] | None = None,
                  last: dict | None = None) -> str:
    """把可用的东西压成模型能读的清单。"""
    lines = ["可用配方清单（配方 = 风格码 + 提示词模板）："]
    for r in recipes:
        lines.append(f"\n配方 id: {r['id']}  名字: {r.get('name','')}")
        if r.get("description"):
            lines.append(f"  说明: {r['description']}")
        presets = r.get("presets") or {}
        if presets:
            lines.append(f"  预设（画谁）: {', '.join(presets)}")
        slots = r.get("slots") or {}
        if slots:
            desc = []
            for k, v in slots.items():
                label = (v or {}).get("label") if isinstance(v, dict) else ""
                desc.append(f"{k}{('('+label+')') if label else ''}")
            lines.append(f"  可改槽位: {', '.join(desc)}")

    if stages:
        lines.append("\n画布分组（出图时用 stage 指定放哪一组）：")
        for z in stages:
            lines.append(f"  stage={z['id']}  {z.get('name','')}  {z.get('hint','')}")

    if models:
        lines.append(f"\n当前生图模型: {', '.join(models)}")

    if assets_summary:
        lines.append(f"\n{assets_summary}")

    # ---- 上一次的生成：追问的基础 ----
    if last and last.get("recipe"):
        lines.append("\n═══ 上一次的生成（追问时基于它改）═══")
        lines.append(f"配方 {last.get('recipe')} / 预设 {last.get('preset')}")
        lines.append(f"组: {last.get('stage')}  出图 {last.get('count', 0)} 张")

        slots = last.get("slots") or {}
        if slots:
            lines.append("槽位当前值（只改你要改的，其余会自动沿用）：")
            for k, v in slots.items():
                lines.append(f"  {k} = {v}")

        params = {k: v for k, v in (last.get("params") or {}).items() if v not in (None, "")}
        if params:
            lines.append("参数当前值：" + "  ".join(f"{k}={v}" for k, v in params.items()))

    return "\n".join(lines)


# ----------------------------------------------------------------------
def merge_state(base_slots: dict, base_params: dict,
                delta_slots: dict, delta_params: dict,
                valid_slots: set | None = None) -> tuple[dict, dict, list]:
    """
    合并「上一次的状态」和「模型这次要改的」。

    为什么需要它：追问时模型只该回**变化量**（"再冷一点" → 只改 face）。
    如果让它每次重写全部槽位，它会漏、会漂、会把上次的改动丢掉。
    所以合并这件事必须由代码做，不能交给模型。

    返回 (合并后的槽位, 合并后的参数, 改了哪些)。
    """
    slots = dict(base_slots or {})
    for k, v in (delta_slots or {}).items():
        if v in (None, ""):
            continue
        if valid_slots is not None and k not in valid_slots:
            continue
        slots[str(k)] = str(v)

    params = dict(base_params or {})
    for k, v in (delta_params or {}).items():
        if v in (None, ""):
            continue
        params[str(k)] = str(v)

    # 改了哪些：跟上一次比
    changed = []
    for k, v in slots.items():
        if str((base_slots or {}).get(k, "")) != str(v):
            changed.append(k)
    for k, v in params.items():
        if str((base_params or {}).get(k, "")) != str(v):
            changed.append("参数 " + k)
    return slots, params, changed


# ----------------------------------------------------------------------
# YOUHUI_MOCK_LLM=1：不联网、不花钱的对话
#
# 只用于验证管线（上下文拼装 / 状态合并 / 换组 / 前端渲染）。
# 它不证明真模型会正确输出"变化量" —— 那是提示词质量的问题，得真跑一次才知道。
def _mock_chat(messages: list[dict]) -> str:
    user = ""
    for m in reversed(messages):
        if m.get("role") == "user":
            user = str(m.get("content") or "")
            break
    t = user.lower()

    if any(k in t for k in ("移到", "放到", "归到")):
        stage = "done" if ("完成" in t) else ("refine" if ("优化" in t) else "draft")
        return json.dumps({"action": "move", "target": "last",
                           "stage": stage, "say": f"[mock] 移到 {stage}"},
                          ensure_ascii=False)

    if any(k in t for k in ("竖图", "9:16", "横图", "16:9", "方图")):
        ar = "9:16" if "竖" in t else ("16:9" if "横" in t else "1:1")
        return json.dumps({"action": "generate", "recipe": "example-hero",
                           "preset": "示例角色A", "params": {"ar": ar},
                           "stage": "draft", "say": f"[mock] 换成 {ar}"},
                          ensure_ascii=False)

    if any(k in t for k in ("冷", "冰", "霜")):
        return json.dumps({"action": "generate", "recipe": "example-hero",
                           "preset": "示例角色A",
                           "slots": {"face": "[mock] deeper icy blue, freezing mist"},
                           "stage": "draft", "say": "[mock] 再冷一点"},
                          ensure_ascii=False)

    if any(k in t for k in ("出", "画", "生成", "来一")):
        return json.dumps({"action": "generate", "recipe": "example-hero",
                           "preset": "示例角色A", "stage": "draft",
                           "say": "[mock] 出了一张"},
                          ensure_ascii=False)

    return json.dumps({"action": "reply", "text": "[mock] 我听到了：" + user[:40]},
                      ensure_ascii=False)


def mock_llm_on() -> bool:
    return os.environ.get("YOUHUI_MOCK_LLM", "").strip() not in ("", "0", "false", "off")


# ----------------------------------------------------------------------
def parse_action(raw: str) -> dict:
    """把模型输出解析成动作。解析不出来也不炸，退化成一条回复。"""
    raw = (raw or "").strip()

    # 模型有时会包 markdown
    fence = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", raw, re.S)
    if fence:
        raw = fence.group(1)
    else:
        # 或者前面带一句废话
        m = re.search(r"\{.*\}", raw, re.S)
        if m:
            raw = m.group(0)

    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return {"action": "reply", "text": raw or "（模型没返回内容）"}

    act = (data.get("action") or "reply").lower()

    if act == "generate":
        rid = data.get("recipe") or ""
        if not rid:
            return {"action": "reply", "text": "模型没说要哪个配方，再说具体点？"}
        slots = data.get("slots")
        params = data.get("params")
        # 兼容旧字段名 zone
        st = data.get("stage") or data.get("zone") or ""
        return {
            "action": "generate",
            "recipe": str(rid),
            "preset": str(data.get("preset") or ""),
            "stage": str(st),
            "slots": slots if isinstance(slots, dict) else {},
            "params": params if isinstance(params, dict) else {},
            "say": str(data.get("say") or f"用配方 {rid} 出一张"),
        }

    if act == "move":
        st = data.get("stage") or data.get("zone") or ""
        if not st:
            return {"action": "reply", "text": "要移到哪一组？（草图区 / 待优化 / 完成区）"}
        idx = data.get("index")
        try:
            idx = int(idx) if idx not in (None, "") else None
        except (TypeError, ValueError):
            idx = None
        return {
            "action": "move",
            "target": str(data.get("target") or "last"),
            "stage": str(st),
            "index": idx,
            "say": str(data.get("say") or "移过去了"),
        }

    return {"action": "reply", "text": str(data.get("text") or data.get("say") or raw)}
