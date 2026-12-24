"""
生图执行：两种适配器 + 结果落盘

两种是因为各家接口长相不同：
  openai     —— POST {base}/images/generations，一次返回
  dashscope  —— 提交任务拿 task_id，轮询直到完成

失败时把原始报错原样带回来，不包装成"未知错误"。
"""

from __future__ import annotations

import base64
import json
import os
import re
import ssl
import time
import uuid
import urllib.error
import urllib.request
from pathlib import Path

from config import PROVIDERS, resolve_base, resolve_key
from config import is_mj_model as config_is_mj
from config import mock_on

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "assets" / "generated"
PENDING_DIR = OUT_DIR / ".pending"


# ══════════════════════════════════════════════════════════════════════
# 在途任务落盘
#
# 为什么：提交成功了 = 钱已经花了。但结果是异步回来的，
# 中间任何一步失败（断网、进程被杀、轮询超时）都会让这张图找不回来 ——
# task_id 只存在内存里，进程一死就没了。
# 所以拿到 task_id 的第一件事是写文件，成功后再删。
# 这样"钱花出去了但没拿到图"可以人工/脚本补收。
# ══════════════════════════════════════════════════════════════════════
def pending_save(task_id: str, info: dict) -> None:
    try:
        PENDING_DIR.mkdir(parents=True, exist_ok=True)
        (PENDING_DIR / f"{task_id}.json").write_text(
            json.dumps(info, ensure_ascii=False, indent=2), encoding="utf-8")
    except OSError:
        pass


def pending_done(task_id: str) -> None:
    try:
        (PENDING_DIR / f"{task_id}.json").unlink(missing_ok=True)
    except OSError:
        pass


def pending_list() -> list[dict]:
    if not PENDING_DIR.exists():
        return []
    out = []
    for f in sorted(PENDING_DIR.glob("*.json")):
        try:
            out.append(json.loads(f.read_text(encoding="utf-8")))
        except (json.JSONDecodeError, OSError):
            continue
    return out


class GenError(Exception):
    def __init__(self, message: str, detail: str = ""):
        super().__init__(message)
        self.detail = detail


# 中转站常见的、能翻译成人话的错误
ERROR_HINTS = {
    "model_price_error": (
        "这个模型没开通",
        "服务器返回：该模型未配置价格或渠道。\n"
        "这不是你配错了 —— 是这家聚合站没给这个模型开通道（例如 midjourney 需要单独申请）。\n"
        "去 设置 换一个能用的模型，或换一家供应商。"
    ),
    "model_not_found": ("没有这个模型", "去设置页点「拉取模型」，从列表里选一个。"),
    "invalid_api_key": ("key 不对", "去设置页重新粘贴 key，然后点「测试连接」。"),
    "insufficient_quota": ("额度不够", "去供应商控制台充值，或换一家。"),
    "content_policy_violation": ("提示词被内容策略拦了", "改一下提示词里的敏感描述再试。"),
    "rate_limit_exceeded": ("调用太快被限流", "等几十秒再试。"),
}


def friendly(detail: str) -> tuple[str, str]:
    """把供应商的原始报错翻成能行动的一句话。"""
    low = (detail or "").lower()
    for code, (short, advice) in ERROR_HINTS.items():
        if code in low:
            return short, advice
    return "", ""


def _post_json(url: str, body: dict, key: str, timeout: int = 300,
               extra_headers: dict | None = None,
               retry_handshake: int = 1) -> dict:
    """
    提交生成请求。

    retry_handshake：**只**在 TLS 握手阶段失败时重试。
    为什么只在这一阶段：握手没完成 = 请求一个字节都没发出去，
    重试不会造成重复提交、不会重复扣钱。而"读超时"时请求可能已经被受理，
    盲目重试等于下两单 —— 那种情况宁可报错让人来看。

    另外带 Idempotency-Key（APIMart 支持），同一个 key 重试由服务端去重。
    """
    headers = {"Content-Type": "application/json", "Authorization": f"Bearer {key}"}
    if extra_headers:
        headers.update(extra_headers)
    headers.setdefault("Idempotency-Key", uuid.uuid4().hex)
    req = urllib.request.Request(
        url, data=json.dumps(body).encode("utf-8"), headers=headers, method="POST")
    data = None
    last = None
    for attempt in range(max(1, retry_handshake)):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                data = json.loads(r.read().decode("utf-8"))
            break
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:800]
            short, advice = friendly(detail)
            raise GenError(f"HTTP {e.code}" + (f"：{short}" if short else ""),
                           (advice + "\n\n" if advice else "") + detail) from None
        except urllib.error.URLError as e:
            last = e
            reason = e.reason
            handshake = isinstance(reason, (ssl.SSLError, ssl.CertificateError)) \
                or "SSL" in str(reason) or "EOF" in str(reason)
            if handshake and attempt < retry_handshake - 1:
                time.sleep(2.0 * (attempt + 1))
                continue
            raise GenError("连不上接口", f"{reason}（握手阶段，未提交）") from None
    if data is None:
        raise GenError("连不上接口", str(last))

    # 有些站 200 但 body 里带 error
    if isinstance(data, dict) and data.get("error"):
        detail = json.dumps(data, ensure_ascii=False)[:800]
        short, advice = friendly(detail)
        raise GenError(short or "接口返回错误",
                       (advice + "\n\n" if advice else "") + detail)

    return data


def _get_json(url: str, key: str, timeout: int = 60, tries: int = 3) -> dict:
    """
    轮询用的 GET。**网络抖动要重试**。

    为什么：一次生成要轮询几十次，每次都是一次 HTTP。
    之前任何一次抖动都会整单报废 —— 而任务在服务器上其实还在跑、钱已经花了。
    实测断一次网就丢了整张图，所以这里必须扛住瞬时断链。

    只重试"连不上"这类瞬时错误；HTTP 4xx/5xx 是服务器的明确答复，重试没意义。
    """
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {key}"})
    last = None
    for i in range(max(1, tries)):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            raise GenError(f"HTTP {e.code}",
                           e.read().decode("utf-8", "replace")[:800]) from None
        except Exception as e:                      # noqa: BLE001
            last = e
            if i < tries - 1:
                time.sleep(1.5 * (i + 1))
    reason = getattr(last, "reason", None) or str(last)
    raise GenError("连不上接口", f"重试 {tries} 次都失败：{reason}") from None


# ----------------------------------------------------------------------
def _collect_images(data: dict) -> tuple[list[str], list[str]]:
    """从各家返回里抠图：返回 (b64 列表, url 列表)。"""
    b64s, urls = [], []
    for item in (data.get("data") or []):
        if isinstance(item, dict):
            if item.get("b64_json"):
                b64s.append(item["b64_json"])
            elif item.get("url"):
                urls.append(item["url"])
    return b64s, urls


def _openai_generate(pid: str, model: str, prompt: str, size: str, n: int,
                     image_urls: list[str] | None = None,
                     extra: dict | None = None) -> dict:
    base = resolve_base(pid)
    key = resolve_key(pid)
    if not base:
        raise GenError("还没填 base URL")
    if not key:
        raise GenError(f"还没填 key（{PROVIDERS[pid]['key_env']}）")

    body = {"model": model, "prompt": prompt, "n": n, "size": size,
            "response_format": "b64_json"}
    # 参考图在这条通道上要另走 /images/edits（multipart），当前没实现。
    # 宁可报错，也不能把参考图静默丢掉然后给你一张"看着像但不是按图画的"图。
    if image_urls:
        raise GenError(
            "这家接口还不支持参考图",
            f"同步 OpenAI 通道要参考图得走 /images/edits，还没实现。\n"
            f"解决：换 APIMart 异步通道（kind=async-task）或 MJ 模型。\n"
            f"本次被丢掉的参考图数量：{len(image_urls)}")
    # 网络抖动时握手重试（不重复提交：只重试"尚未发出请求"的失败）
    data = _post_json(base + "/images/generations", body, key,
                      timeout=90, retry_handshake=4)
    b64s, urls = _collect_images(data)
    if not b64s and not urls:
        raise GenError("返回里没有图", json.dumps(data, ensure_ascii=False)[:800])
    return {"b64": b64s, "url": urls, "raw": {k: v for k, v in data.items() if k != "data"}}


def _dashscope_generate(pid: str, model: str, prompt: str, size: str, n: int,
                        image_urls: list[str] | None = None,
                        extra: dict | None = None) -> dict:
    base = resolve_base(pid) or "https://dashscope.aliyuncs.com"
    key = resolve_key(pid)
    if not key:
        raise GenError(f"还没填 key（{PROVIDERS[pid]['key_env']}）")
    if image_urls:
        raise GenError(
            "通义原生接口还不支持参考图",
            f"要走图生图得换 /image-synthesis 的 ref_img 字段，还没实现。\n"
            f"本次被丢掉的参考图数量：{len(image_urls)}")

    submit = base.rstrip("/") + "/api/v1/services/aigc/text2image/image-synthesis"
    body = {"model": model, "input": {"prompt": prompt},
            "parameters": {"size": size, "n": n}}
    data = _post_json(submit, body, key, extra_headers={"X-DashScope-Async": "enable"})

    task_id = (data.get("output") or {}).get("task_id")
    if not task_id:
        raise GenError("没有拿到 task_id", json.dumps(data, ensure_ascii=False)[:800])

    # 轮询
    poll = base.rstrip("/") + f"/api/v1/tasks/{task_id}"
    deadline = time.time() + 240
    while time.time() < deadline:
        time.sleep(3)
        r = _get_json(poll, key)
        out = r.get("output") or {}
        status = out.get("task_status")
        if status == "SUCCEEDED":
            urls = [x.get("url") for x in (out.get("results") or []) if x.get("url")]
            if not urls:
                raise GenError("任务成功但没有图 URL",
                               json.dumps(r, ensure_ascii=False)[:800])
            return {"b64": [], "url": urls, "raw": {"task_id": task_id, "status": status}}
        if status in ("FAILED", "CANCELED", "UNKNOWN"):
            raise GenError(f"任务 {status}", json.dumps(out, ensure_ascii=False)[:800])
        # PENDING / RUNNING → 继续等

    raise GenError("等待超时（240 秒）", f"task_id={task_id}")


def _async_task_generate(pid: str, model: str, prompt: str, size: str, n: int,
                         image_urls: list[str] | None = None,
                         extra: dict | None = None) -> dict:
    """
    OpenAI 形状的提交 + 任务队列。

    实测 APIMart：
      提交 → {"code":200,"data":[{"status":"submitted","task_id":"task_..."}]}
      轮询 → {"code":200,"data":{"status":"completed","progress":100,
                "result":{"images":[{"url":["https://…"]}]}}}
    注意 url 是嵌套数组，各家不统一，这里都兼容掉。

    image_urls：参考图。APIMart 的 gpt-image / seedream / flux 都把参考图
      放在这个字段（公网 URL 或 data: base64 URI 都收），最多 10~16 张。
      这是「按这张图画」唯一能进 API 的口子 —— 提示词里写「图片1」它不认识。
    extra：resolution / quality 这类各模型自己的字段，原样并进 body。
    """
    base = resolve_base(pid).rstrip("/")
    key = resolve_key(pid)
    if not base:
        raise GenError("还没填 base URL")
    if not key:
        raise GenError(f"还没填 key（{PROVIDERS[pid]['key_env']}）")

    body = {"model": model, "prompt": prompt, "n": n, "size": size}
    if image_urls:
        body["image_urls"] = list(image_urls)
    for k, v in (extra or {}).items():
        if v not in (None, ""):
            body[str(k)] = v
    data = _post_json(base + "/images/generations", body, key)

    # 1) 有些站直接同步返回图 → 直接收
    b64s, urls = _collect_images(data)
    if b64s or urls:
        return {"b64": b64s, "url": urls,
                "raw": {"mode": "sync", "refs": len(image_urls or [])}}

    # 2) 否则找 task_id
    task_id = _find_task_id(data)
    if not task_id:
        raise GenError("既没图也没 task_id", json.dumps(data, ensure_ascii=False)[:800])

    # 钱已经花出去了，先把 task_id 落盘 —— 之后哪怕进程被杀也能补收
    pending_save(task_id, {
        "provider": pid, "model": model, "prompt": prompt,
        "size": size, "n": n, "task_id": task_id, "mode": "async-task",
        "started": time.strftime("%Y%m%d-%H%M%S"),
        "refs": len(image_urls or []),
    })

    poll = base + f"/tasks/{task_id}"
    deadline = time.time() + 300
    last = ""
    while time.time() < deadline:
        time.sleep(4)
        try:
            r = _get_json(poll, key)
        except GenError as e:
            # 报错里必须带 task_id，否则这张图再也找不回来
            raise GenError(f"{e}（轮询失败，任务 {task_id} 可能还在跑）",
                           f"{e.detail}\n补收：tools/recover_task.py {task_id}") from None
        d = r.get("data") if isinstance(r.get("data"), dict) else r
        status = str(d.get("status") or d.get("state") or "").lower()
        prog = d.get("progress")
        last = f"{status} {prog if prog is not None else ''}".strip()

        if status in ("completed", "succeeded", "success", "finished", "done"):
            got = _extract_result_urls(d)
            if not got:
                raise GenError("任务完成但没解析出图 URL",
                               json.dumps(d, ensure_ascii=False)[:900])
            pending_done(task_id)
            return {"b64": [], "url": got,
                    "raw": {"mode": "async", "task_id": task_id,
                            "refs": len(image_urls or []),
                            "cost": d.get("cost"), "credits": d.get("credits_cost"),
                            "actual_time": d.get("actual_time")}}
        if status in ("failed", "error", "canceled", "cancelled"):
            raise GenError(f"任务 {status}",
                           json.dumps(d, ensure_ascii=False)[:900])
        # pending / running / queued → 继续

    raise GenError(f"等待超时（300 秒，最后状态 {last}）", f"task_id={task_id}")


def _find_task_id(data: dict) -> str:
    """从各种形状里抠 task_id。"""
    if not isinstance(data, dict):
        return ""
    d = data.get("data")
    if isinstance(d, list) and d and isinstance(d[0], dict):
        if d[0].get("task_id"):
            return str(d[0]["task_id"])
    if isinstance(d, dict):
        for k in ("task_id", "taskId", "id"):
            if d.get(k):
                return str(d[k])
    for k in ("task_id", "taskId", "id"):
        if data.get(k):
            return str(data[k])
    out = data.get("output")
    if isinstance(out, dict) and out.get("task_id"):
        return str(out["task_id"])
    return ""


_IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp")
_VIDEO_EXTS = (".mp4", ".webm", ".mov", ".mkv")
_AUDIO_EXTS = (".mp3", ".wav", ".m4a", ".ogg", ".flac")


def _extract_result_urls(d: dict, exts: tuple = _IMAGE_EXTS) -> list[str]:
    """从完成的任务里取出所有结果 URL（兼容嵌套数组）。

    exts 决定认哪些后缀：视频任务回的是 .mp4，用图片那套白名单会一个都取不到。
    """
    urls: list[str] = []

    def walk(node):
        if isinstance(node, str):
            low = node.lower()
            if low.startswith("http") and any(
                    low.endswith(ext) or ext + "?" in low
                    for ext in exts):
                urls.append(node)
        elif isinstance(node, dict):
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)

    for key in ("result", "results", "images", "output", "data", "url", "urls"):
        if key in d:
            walk(d[key])
    if not urls:
        walk(d)

    # 去重保序
    seen, out = set(), []
    for u in urls:
        if u not in seen:
            seen.add(u)
            out.append(u)
    return out


# ══════════════════════════════════════════════════════════════════════
# 视频 / 音频通道
#
# APIMart（new-api 系）实测：
#   POST {base}/videos/generations   {model, prompt, size:"16:9",
#                                     duration: 4..30 或 -1, resolution: "720p"}
#     → 400 的错误信息会把允许值列出来，所以这些字段名是准的
#   POST {base}/audios/generations   {model, prompt, ...}
# 都是「提交 → task_id → GET {base}/tasks/{id} → 结果 URL」，
# 跟图片那条异步通道同一套轮询，只是结果发的是 mp4 / mp3。
# ══════════════════════════════════════════════════════════════════════
MEDIA_PATHS = {"video": "/videos/generations", "audio": "/audios/generations"}
MEDIA_EXTS = {"video": _VIDEO_EXTS, "audio": _AUDIO_EXTS}
MEDIA_SAVE_EXT = {"video": "mp4", "audio": "mp3"}


def _poll_task(base: str, key: str, task_id: str, exts: tuple,
               deadline_sec: int = 900) -> tuple[list[str], dict]:
    """等任务跑完，返回 (结果 URL, 完成时的原始 data)。

    视频比图片慢得多（实测 estimated_time 300s），所以默认给 15 分钟。
    """
    poll = base + f"/tasks/{task_id}"
    deadline = time.time() + deadline_sec
    last = ""
    while time.time() < deadline:
        time.sleep(4)
        try:
            r = _get_json(poll, key)
        except GenError as e:
            # 报错里必须带 task_id，否则这次生成再也找不回来（钱已经花了）
            raise GenError(f"{e}（轮询失败，任务 {task_id} 可能还在跑）",
                           f"{e.detail}\n补收：tools/recover_task.py {task_id}") from None
        d = r.get("data") if isinstance(r.get("data"), dict) else r
        status = str(d.get("status") or d.get("state") or "").lower()
        prog = d.get("progress")
        last = f"{status} {prog if prog is not None else ''}".strip()
        if status in ("completed", "succeeded", "success", "finished", "done"):
            got = _extract_result_urls(d, exts)
            if not got:
                raise GenError("任务完成但没解析出结果地址",
                               json.dumps(d, ensure_ascii=False)[:900])
            return got, d
        if status in ("failed", "error", "canceled", "cancelled"):
            raise GenError(f"任务 {status}", json.dumps(d, ensure_ascii=False)[:900])
    raise GenError(f"等待超时（{deadline_sec} 秒，最后状态 {last}）",
                   f"task_id={task_id}，钱可能已经花了，稍后可用 tools/recover_task.py 补收")


def _media_generate(pid: str, kind: str, model: str, prompt: str, size: str,
                    n: int = 1, extra: dict | None = None) -> dict:
    """视频 / 音频：提交 → 轮询 → 拿 URL。落盘由 generate() 统一做。"""
    base = resolve_base(pid).rstrip("/")
    key = resolve_key(pid)
    if not base:
        raise GenError("还没填 base URL")
    if not key:
        raise GenError(f"还没填 key（{PROVIDERS[pid]['key_env']}）")

    path = MEDIA_PATHS.get(kind)
    if not path:
        raise GenError(f"不认识的类型：{kind}")

    body = {"model": model, "prompt": prompt}
    if size:
        body["size"] = size            # 这家收的是比例写法（16:9），不是像素
    for k, v in (extra or {}).items():
        if v not in (None, ""):
            body[str(k)] = v

    data = _post_json(base + path, body, key)
    task_id = _find_task_id(data)
    if not task_id:
        raise GenError("没拿到任务号", json.dumps(data, ensure_ascii=False)[:800])
    pending_save(task_id, {
        "provider": pid, "model": model, "prompt": prompt, "size": size, "n": n,
        "task_id": task_id, "mode": kind,
        "started": time.strftime("%Y%m%d-%H%M%S"),
    })

    urls, done = _poll_task(base, key, task_id, MEDIA_EXTS.get(kind, _VIDEO_EXTS))
    pending_done(task_id)
    return {"b64": [], "url": urls, "ext": MEDIA_SAVE_EXT.get(kind, "mp4"),
            "raw": {"mode": kind, "task_id": task_id,
                    "cost": done.get("cost"), "credits": done.get("credits_cost")}}


GENERATORS = {
    "openai": _openai_generate,
    "async-task": _async_task_generate,
    "midjourney": None,          # 见下方，需要额外参数，单独调用
    "dashscope": _dashscope_generate,
}


# ══════════════════════════════════════════════════════════════════════
# Midjourney 专用通道
#
# 为什么单列一个：MJ 不是 OpenAI 兼容接口。
#   端点不同：/midjourney/generations（不是 /images/generations）
#   字段不同：size（不是 ar）、negative_prompt（不是 no）、personalize（情绪板）
#   产物不同：一次 4 张图
# 用错端点的表现是 model_price_error —— 看起来像"模型没开通"，其实走错门。
# ══════════════════════════════════════════════════════════════════════

# 我们的参数键 → MJ body 字段
#
# 注意 profile **不在**这个表里。
#   配方里的 profile: 3lm1lfj 是 MJ 网页版的 profile 编号，
#   只对"复制 --profile xxx 粘到 MJ 网页"有效；
#   塞进 API 的 personalize 字段会让 MJ 直接判"参数不支持"而失败（实测）。
#   真正要调 API 的个性化，请用独立的 personalize 字段，填 MJ /personalize 拿到的 code。
_MJ_FIELD = {
    "ar": "size",
    "stylize": "stylize",
    "chaos": "chaos",
    "weird": "weird",
    "quality": "quality",
    "seed": "seed",
    "no": "negative_prompt",
    "style": "style",
    "sref": "sref",
    "cref": "cref",
    "cw": "cw",
    "iw": "iw",
    "sw": "sw",
    "dref": "dref",
    "dw": "dw",
    "repeat": "repeat",
    "speed": "speed",
    "personalize": "personalize",
}
_MJ_INT = {"stylize", "chaos", "weird", "seed", "cw", "sw", "repeat", "stop"}
_MJ_FLOAT = {"iw", "dw"}


def _mj_body(params: dict, prompt: str) -> tuple[dict, str]:
    """
    把我们的参数键翻译成 MJ 的 body 字段。

    返回 (body, 纯描述) —— 参数走结构化字段，不再塞进 prompt。
    文档说 body 优先级高于 prompt，所以这样做更可靠。
    """
    body: dict = {}
    raw_prompt = prompt

    # 把 prompt 里可能残留的 --xxx 剥掉（参数应该只在字段里）
    m = re.search(r"\s--[a-zA-Z]", raw_prompt)
    if m:
        raw_prompt = raw_prompt[:m.start()].strip()

    body["prompt"] = raw_prompt

    p = params or {}

    # 版本：niji X → version=X + niji=True
    ver = str(p.get("version") or "").strip()
    if ver.lower().startswith("niji"):
        body["niji"] = True
        v = ver[4:].strip()
        if v:
            body["version"] = v
    elif ver:
        body["version"] = ver

    # style raw / 平铺 / 草稿 / 高清 → 布尔
    if str(p.get("style") or "").lower() == "raw":
        body["raw"] = True
    if str(p.get("tile") or "").lower() in ("on", "true", "1"):
        body["tile"] = True
    if str(p.get("draft") or "").lower() in ("on", "true", "1"):
        body["draft"] = True
    if str(p.get("hd") or "").lower() in ("on", "true", "1"):
        body["hd"] = True

    for k, v in p.items():
        if v in (None, "") or k in ("version", "style", "tile", "draft", "hd"):
            continue
        field = _MJ_FIELD.get(k)
        if not field:
            continue
        if k in _MJ_INT:
            try:
                body[field] = int(float(v))
            except (TypeError, ValueError):
                continue
        elif k in _MJ_FLOAT:
            try:
                body[field] = float(v)
            except (TypeError, ValueError):
                continue
        else:
            body[field] = str(v)

    return body, raw_prompt


def _midjourney_generate(pid: str, model: str, prompt: str, size: str,
                         n: int, options: dict | None = None) -> dict:
    base = resolve_base(pid).rstrip("/")
    key = resolve_key(pid)
    if not base:
        raise GenError("还没填 base URL")
    if not key:
        raise GenError(f"还没填 key（{PROVIDERS[pid]['key_env']}）")

    body, desc = _mj_body(options or {}, prompt)

    # 尺寸：body 里没有就用 size 参数换算成 MJ 的比例写法
    if "size" not in body and "version" not in body:
        pass
    if "size" not in body:
        wh = None
        m = re.match(r"^(\d+)[x*×](\d+)$", size or "")
        if m:
            wh = (int(m.group(1)), int(m.group(2)))
        body["size"] = _ratio_of(wh) if wh else "1:1"

    url = base + "/midjourney/generations"
    data = _post_json(url, body, key, timeout=120)

    task_id = _find_task_id(data)
    if not task_id:
        raise GenError("MJ 没返回 task_id", json.dumps(data, ensure_ascii=False)[:600])

    poll = base + f"/tasks/{task_id}"
    deadline = time.time() + 420          # MJ 慢，给足 7 分钟
    last = ""
    while time.time() < deadline:
        time.sleep(5)
        r = _get_json(poll, key)
        d = r.get("data") if isinstance(r.get("data"), dict) else r
        status = str(d.get("status") or "").lower()
        prog = d.get("progress")
        last = f"{status} {prog if prog is not None else ''}".strip()

        if status in ("completed", "succeeded", "success", "finished", "done"):
            urls = _extract_result_urls(d)
            if not urls:
                raise GenError("MJ 任务完成但没解析出图 URL",
                               json.dumps(d, ensure_ascii=False)[:900])
            return {"b64": [], "url": urls,
                    "raw": {"mode": "midjourney", "task_id": task_id,
                            "cost": d.get("cost"), "credits": d.get("credits_cost"),
                            "actual_time": d.get("actual_time"),
                            "prompt_body": body}}
        if status in ("failed", "failure", "error", "canceled", "cancelled"):
            err = d.get("error") or {}
            msg = str(err.get("message") or d.get("fail_reason") or "")
            hint = ""
            if "参数" in msg or "parameter" in msg.lower():
                # MJ 最常见的失败：某个参数当前版本不支持
                bad = []
                if body.get("personalize"):
                    bad.append(f"personalize={body['personalize']}"
                               "（MJ 网页版的 profile 编号 ≠ API 的 personalize code）")
                if body.get("raw") and body.get("style"):
                    bad.append("raw:true 与 style 同时传")
                if body.get("draft") and body.get("hd"):
                    bad.append("draft 与 hd 互斥")
                if body.get("version"):
                    bad.append(f"version={body['version']} 可能不支持某些参数")
                hint = ("\n\n可能是这些参数不接受：\n- " +
                        "\n- ".join(bad) if bad else "")
                hint += ("\n\n最快的验证办法：把参数区的 personalize 清空再试一次。"
                         "确认能出图后，再逐个加回来。")
            raise GenError(f"MJ 任务 {status}", msg + hint + "\n\n" +
                           json.dumps(d, ensure_ascii=False)[:500])

    raise GenError(f"MJ 等待超时（420 秒，最后 {last}）", f"task_id={task_id}")


# ── 补收：已提交但没取回的任务 ──────────────────────────────────────────
def fetch_task(pid: str, task_id: str) -> dict:
    """
    查一个已提交任务的状态。**不重新提交、不花钱**。
    补收时用它：任务可能早就完成了，只是当时断网没取到。
    """
    base = resolve_base(pid).rstrip("/")
    key = resolve_key(pid)
    if not base:
        raise GenError("还没填 base URL")
    if not key:
        raise GenError(f"还没填 key（{PROVIDERS[pid]['key_env']}）")
    r = _get_json(base + f"/tasks/{task_id}", key)
    d = r.get("data") if isinstance(r.get("data"), dict) else r
    status = str(d.get("status") or d.get("state") or "").lower()
    done = status in ("completed", "succeeded", "success", "finished", "done")
    return {"status": status, "done": done,
            "urls": _extract_result_urls(d) if done else [],
            "cost": d.get("cost"), "raw": d}


def save_urls(urls: list[str], stem: str) -> list[str]:
    """下载 URL 列表存成 png（补收用）。返回相对路径。"""
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    saved = []
    for i, u in enumerate(urls):
        name = f"{stem}.png" if len(urls) == 1 else f"{stem}_{i}.png"
        p = OUT_DIR / name
        try:
            with urllib.request.urlopen(u, timeout=120) as r:
                p.write_bytes(r.read())
        except Exception as e:                              # noqa: BLE001
            raise GenError("下载失败", f"{u}\n{type(e).__name__}: {e}") from None
        saved.append(str(p.relative_to(ROOT)).replace("\\", "/"))
    return saved


def _ratio_of(wh: tuple[int, int]) -> str:
    """1024x1792 → 9:16 这类近似比例，取 MJ 认的档位"""
    if not wh or not wh[1]:
        return "1:1"
    r = wh[0] / wh[1]
    table = [(1.0, "1:1"), (4/3, "4:3"), (3/4, "3:4"), (16/9, "16:9"),
             (9/16, "9:16"), (3/2, "3:2"), (2/3, "2:3"), (21/9, "21:9"),
             (1/2, "1:2"), (2/1, "2:1")]
    best, err = "1:1", 9e9
    for v, label in table:
        e = abs(r - v)
        if e < err:
            best, err = label, e
    return best


# ----------------------------------------------------------------------
def generate(pid: str, model: str, prompt: str, size: str, n: int = 1,
             recipe: str = "", preset: str = "",
             options: dict | None = None,
             image_urls: list[str] | None = None,
             extra: dict | None = None,
             kind: str = "image") -> dict:
    """
    跑一次生成，落盘，回档案。

    MJ 模型会自动走专用通道 —— 不看供应商声明的 kind，看**模型名**。
    因为同一家（APIMart）同时提供 OpenAI 兼容接口和 MJ 专用接口，
    决定走哪条的只有模型本身。

    kind = image / video / audio。**它优先于按模型名猜通道**：
    画布上的卡片已经声明了这次要出什么（图片/视频/音频），
    同名模型万一有两条路，用户的选择比名字可靠。

    image_urls = 参考图（data: URI 或公网 URL）。有它才是「按这张画」；
    没有它就是纯文生图。
    """
    if pid not in PROVIDERS:
        raise GenError(f"未知供应商 {pid}")

    # ── mock 模式：本地画占位图，不联网、不花钱 ──
    if mock_on():
        import mockgen
        OUT_DIR.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        stem = f"{(recipe or 'adhoc')}__{(preset or 'x')}__{stamp}"
        key = os.environ.get("YOUHUI_MOCK_FAIL", "").strip()
        fail = 1.0 if key in ("1", "always", "yes") else 0.0
        if kind == "audio":
            res = mockgen.audio(prompt, OUT_DIR / stem,
                                seconds=float((extra or {}).get("duration") or 2))
        elif kind == "video":
            res = mockgen.video(prompt, size, model, OUT_DIR / stem,
                                seconds=float((extra or {}).get("duration") or 2))
        else:
            res = mockgen.generate(prompt, size, model,
                                   OUT_DIR / stem, n=n, delay=2.0, fail_rate=fail)
        files = [str(p.relative_to(ROOT)).replace("\\", "/") for p in res["files"]]
        rec = {
            "recipe": recipe, "preset": preset, "provider": pid,
            "model": model, "size": size, "n": n, "kind": kind,
            "refs": len(image_urls or []),
            "prompt": prompt,
            "started_at": stamp,
            "elapsed_sec": 2.0,
            "files": files,
            "raw": res["raw"],
        }
        note = (res["raw"] or {}).get("note", "")
        if note:
            rec["note"] = note
        (OUT_DIR / f"{stem}.json").write_text(
            json.dumps(rec, ensure_ascii=False, indent=2), encoding="utf-8")
        return {"files": files, "record": rec, "note": note}

    if kind in ("video", "audio"):
        started = time.time()
        result = _media_generate(pid, kind, model, prompt, size, n, extra)
    elif config_is_mj(model):
        started = time.time()
        result = _midjourney_generate(pid, model, prompt, size, n, options)
    else:
        kind = PROVIDERS[pid]["kind"]
        fn = GENERATORS.get(kind)
        if not fn:
            raise GenError(f"没有适配器：{kind}")
        started = time.time()
        result = fn(pid, model, prompt, size, n,
                    image_urls=image_urls, extra=extra)

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    stem = f"{(recipe or 'adhoc')}__{(preset or 'x')}__{stamp}"
    saved: list[str] = []

    def _write(data: bytes, idx: int) -> None:
        ext = result.get("ext") or "png"
        one = (len(result["b64"]) + len(result["url"])) == 1
        name = f"{stem}.{ext}" if one else f"{stem}_{idx}.{ext}"
        p = OUT_DIR / name
        p.write_bytes(data)
        saved.append(str(p.relative_to(ROOT)).replace("\\", "/"))

    for i, b in enumerate(result["b64"]):
        _write(base64.b64decode(b), i)
    for j, u in enumerate(result["url"]):
        try:
            with urllib.request.urlopen(u, timeout=120) as r:
                _write(r.read(), len(result["b64"]) + j)
        except Exception as e:                                # noqa: BLE001
            raise GenError("图生成成功但下载失败", f"{u}\n{type(e).__name__}: {e}") from None

    record = {
        "recipe": recipe, "preset": preset, "provider": pid,
        "model": model, "size": size, "n": n, "kind": kind,
        "refs": len(image_urls or []),
        "prompt": prompt,
        "started_at": stamp,
        "elapsed_sec": round(time.time() - started, 1),
        "files": saved,
        "raw": result["raw"],
    }
    (OUT_DIR / f"{stem}.json").write_text(
        json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8")

    return {"files": saved, "record": record}
