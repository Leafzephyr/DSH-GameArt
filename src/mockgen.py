"""
本地假生图 —— 不联网、不花钱、不出真图

为什么要有这个：
  验证代码不该花用户的钱。整条链路（提交 → 轮询 → 落盘 → 档案 → 放画布）
  在这里全部能跑，只有"图"是本地画的占位图。

设计要点：
  1. 生成的图上有明显标记（"MOCK" + 模型名 + 提示词摘要），
     不会被误当成真作品
  2. 尺寸、张数、耗时、档案字段，跟真生成完全一致 —— 这样测出来的
     问题才是真问题
  3. 可配置失败率，方便测错误处理路径
"""

from __future__ import annotations

import hashlib
import math
import random
import shutil
import struct
import subprocess
import time
import wave
from pathlib import Path

from PIL import Image, ImageDraw

# 不同模型出图张数（跟真实行为对齐）
MOCK_COUNT = {
    "midjourney": 4,
    "niji": 4,
}
DEFAULT_COUNT = 1


def fake_image(prompt: str, size: str, model: str, idx: int,
               path: Path) -> Path:
    """画一张带标记的占位图。同一个 prompt 颜色一致，方便肉眼区分不同请求。"""
    m = __import__("re").match(r"^(\d+)[x*×](\d+)$", size or "")
    if m:
        w, h = int(m.group(1)), int(m.group(2))
    else:
        # MJ 的比例写法
        ar = {"1:1": (1024, 1024), "16:9": (1792, 1024), "9:16": (1024, 1792),
              "4:3": (1280, 960), "3:4": (960, 1280), "3:2": (1536, 1024),
              "2:3": (1024, 1536), "21:9": (1792, 768)}
        w, h = ar.get(size or "1:1", (1024, 1024))

    # 最大 1024 边，省内存
    scale = min(1.0, 1024 / max(w, h))
    w, h = max(64, int(w * scale)), max(64, int(h * scale))

    # 颜色由 prompt 决定，同一个请求每次同色
    seed = hashlib.md5(prompt.encode("utf-8")).hexdigest()
    rnd = random.Random(seed)
    base = (rnd.randint(30, 70), rnd.randint(35, 75), rnd.randint(45, 90))

    img = Image.new("RGB", (w, h), base)
    d = ImageDraw.Draw(img)

    # 斜条纹，一眼看出是占位图
    step = max(24, w // 22)
    for x in range(-h, w + h, step * 2):
        d.line([(x, 0), (x + h, h)], fill=(base[0] + 12, base[1] + 14, base[2] + 18),
               width=step // 2)

    # 四角标记
    c = (240, 90, 90)
    L = max(18, w // 18)
    for (cx, cy, dx, dy) in [(0, 0, 1, 1), (w - 1, 0, -1, 1),
                             (0, h - 1, 1, -1), (w - 1, h - 1, -1, -1)]:
        d.line([(cx, cy), (cx + dx * L, cy)], fill=c, width=3)
        d.line([(cx, cy), (cx, cy + dy * L)], fill=c, width=3)

    # 文字（全用 ASCII —— PIL 默认字体没有中文字形，写中文会变成方框）
    try:
        from PIL import ImageFont
        fs = max(11, w // 42)
        font = ImageFont.load_default(size=fs)
        font_b = ImageFont.load_default(size=int(fs * 1.8))
    except Exception:
        font = font_b = None

    lines = [
        "MOCK - NOT GENERATED",
        f"{model or '?'}  |  {size or '1:1'}  |  #{idx + 1}",
        "",
        prompt.strip()[:210] + ("..." if len(prompt.strip()) > 210 else ""),
    ]
    y = h // 2 - fs * 3
    for i, ln in enumerate(lines):
        f = font_b if i == 0 else font
        color = (240, 120, 120) if i == 0 else (235, 235, 240)
        d.text((max(16, w // 28), y), ln, fill=color, font=f)
        y += fs * (2.6 if i == 0 else 1.9)

    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path, "PNG")
    return path


def generate(prompt: str, size: str, model: str, out_stem: Path,
             n: int = 1, delay: float = 2.0,
             fail_rate: float = 0.0) -> dict:
    """
    走一遍跟真生成一样的输出形状。

    返回 {"b64": [], "url": [], "files": [Path], "raw": {...}}
    调用方（genlib.generate）会照常用 files 落盘。
    """
    from genlib import GenError

    if fail_rate and random.random() < fail_rate:
        # 模拟过一次"任务失败"，好测错误路径
        raise GenError("MOCK 模拟失败（fail_rate 生效）",
                       "这是 mock 模式故意触发的错误，用来验证失败提示。")

    if delay:
        time.sleep(delay)          # 模拟等待，好测占位框上的计时

    cnt = n if n and n > 1 else MOCK_COUNT.get(
        (model or "").lower(), DEFAULT_COUNT)
    files = []
    for i in range(cnt):
        p = out_stem.parent / (f"{out_stem.name}.png" if cnt == 1
                               else f"{out_stem.name}_{i}.png")
        files.append(fake_image(prompt, size, model, i, p))

    return {
        "b64": [], "url": [],
        "files": files,
        "raw": {"mode": "mock", "count": cnt,
                "note": "本地占位图，没花钱"},
    }


def audio(prompt: str, out_stem: Path, seconds: float = 2.0) -> dict:
    """
    MOCK 音频：写一个**真能播**的 WAV（纯正弦，音量很小）。

    为什么不假装：音频不需要编码器，标准库就能写 —— 造一个假文件反而不如真的。
    音高由提示词决定，不同请求听起来不一样，方便确认"确实是这一条的结果"。
    """
    seconds = max(0.5, min(10.0, float(seconds or 2.0)))
    rate = 16000
    total = int(rate * seconds)
    seed = hashlib.md5(prompt.encode("utf-8")).hexdigest()
    f0 = 220 + (int(seed[:4], 16) % 220)

    p = out_stem.parent / f"{out_stem.name}.wav"
    p.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(p), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        buf = bytearray()
        fade = max(1, int(rate * 0.05))
        for i in range(total):
            env = min(1.0, i / fade, (total - i) / fade)
            buf += struct.pack("<h", int(3000 * env * math.sin(2 * math.pi * f0 * i / rate)))
        w.writeframes(bytes(buf))

    return {"b64": [], "url": [], "files": [p],
            "raw": {"mode": "mock", "count": 1, "kind": "audio",
                    "note": "本地占位音（纯正弦，没花钱）"}}


def video(prompt: str, size: str, model: str, out_stem: Path,
          seconds: float = 2.0) -> dict:
    """
    MOCK 视频：装了 ffmpeg 就出**真的能播**的 mp4（静止占位画面），
    没装就只出首帧占位图，并在 raw 里说清楚。

    为什么不塞一个假 mp4 当占位：播不出来的文件会让卡片显示「打不开」，
    比没有更糟。宁可降级 + 说明。
    """
    poster = out_stem.parent / f"{out_stem.name}.png"
    fake_image(prompt, size, model, 0, poster)

    ff = shutil.which("ffmpeg")
    if ff:
        mp4 = out_stem.parent / f"{out_stem.name}.mp4"
        try:
            subprocess.run(
                [ff, "-y", "-loop", "1", "-i", str(poster),
                 "-t", str(max(1.0, seconds)), "-r", "24",
                 "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
                 "-pix_fmt", "yuv420p", str(mp4)],
                check=True, capture_output=True, timeout=60)
            poster.unlink(missing_ok=True)
            return {"b64": [], "url": [], "files": [mp4],
                    "raw": {"mode": "mock", "count": 1, "kind": "video",
                            "note": "本地占位视频（ffmpeg 合成，没花钱）"}}
        except Exception:                                     # noqa: BLE001
            pass                                              # 失败就退回只给首帧

    return {"b64": [], "url": [], "files": [poster],
            "raw": {"mode": "mock", "count": 1, "kind": "video", "posterOnly": True,
                    "note": "MOCK 视频只出首帧占位（这台机器没有 ffmpeg）；"
                            "真跑会落 mp4"}}
