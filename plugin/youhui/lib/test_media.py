"""
视频 / 音频生成通道自测。

**不联网、不花钱**：真通道那部分把 HTTP 换成本地假函数，
只验「发到哪个端点、带了哪些字段、结果怎么收」；mock 那部分真的落文件，
但落在临时目录里，跑完删掉。

跑法：
    python -X utf8 plugin/youhui/lib/test_media.py

断言：
  1. mock 音频写出来的是**真 WAV**（能读回时长、声道数）
  2. mock 视频：没有 ffmpeg 时只出首帧占位，并且在 raw.note 里说清楚（不造假 mp4）
  3. 视频真通道：POST /videos/generations，body 带 model/prompt/size/duration/resolution
  4. 音频真通道：POST /audios/generations
  5. 结果 URL 抽取按类型认后缀（mp4 用图片白名单是取不到的）
  6. generate(kind=...) 落地扩展名跟着类型走（.mp4 / .wav），档案里记 kind
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import wave
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
sys.path.insert(0, os.path.join(ROOT, "src"))
sys.path.insert(0, os.path.join(ROOT, "plugin", "youhui", "lib"))

import genlib          # noqa: E402
import mockgen         # noqa: E402

FAILS: list[str] = []


def check(cond, msg):
    if not cond:
        FAILS.append(msg)


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="youhui-media-"))
    out = tmp / "assets" / "generated"
    out.mkdir(parents=True, exist_ok=True)
    old = (genlib.ROOT, genlib.OUT_DIR, genlib.mock_on)
    try:
        genlib.ROOT = tmp
        genlib.OUT_DIR = out

        # ---- 1. mock 音频是真 WAV ----
        res = mockgen.audio("测试音", out / "a1", seconds=1.0)
        p = res["files"][0]
        check(p.suffix == ".wav", f"mock 音频后缀不对：{p.suffix}")
        with wave.open(str(p), "rb") as w:
            check(w.getnchannels() == 1, "mock 音频不是单声道")
            check(abs(w.getnframes() / w.getframerate() - 1.0) < 0.05,
                  "mock 音频时长不对")
        check(res["raw"]["mode"] == "mock", "mock 音频没标成 mock")

        # ---- 2. mock 视频：没 ffmpeg 就只出首帧 + 说明 ----
        vres = mockgen.video("测试画面", "16:9", "seedance-2.5", out / "v1")
        vp = vres["files"][0]
        if shutil.which("ffmpeg"):
            check(vp.suffix == ".mp4", f"有 ffmpeg 时应当出 mp4，实际 {vp.suffix}")
        else:
            check(vp.suffix == ".png", f"没 ffmpeg 时应当退回首帧占位，实际 {vp.suffix}")
            check(vres["raw"].get("posterOnly") is True, "降级没标记 posterOnly")
            check("ffmpeg" in str(vres["raw"].get("note", "")), "降级原因没写清楚")

        # ---- 3/4. 真通道：换掉 HTTP，看发到哪、带什么 ----
        seen = {}

        def fake_post(url, body, key, timeout=300, **kw):
            seen["url"] = url
            seen["body"] = dict(body)
            return {"code": 200, "data": [{"status": "submitted", "task_id": "task_x"}]}

        def fake_poll(base, key, task_id, exts, deadline_sec=900):
            seen["exts"] = exts
            seen["task"] = task_id
            return ["https://x/y/clip.mp4"], {"cost": 1.08}

        def fake_pending_save(task_id, info):
            seen["saved"] = (task_id, info)

        real = (genlib._post_json, genlib._poll_task, genlib.pending_save,
                genlib.pending_done)
        try:
            genlib._post_json = fake_post
            genlib._poll_task = fake_poll
            genlib.pending_save = fake_pending_save
            genlib.pending_done = lambda tid: None

            r = genlib._media_generate(
                "apimart", "video", "seedance-2.5", "一只猫在跑", "16:9", 1,
                {"duration": "5", "resolution": "720p"})
            check(seen["url"].endswith("/videos/generations"),
                  f"视频端点不对：{seen['url']}")
            b = seen["body"]
            check(b.get("model") == "seedance-2.5" and b.get("prompt") == "一只猫在跑",
                  f"视频 body 缺字段：{b}")
            check(b.get("size") == "16:9", "视频 size 应当是比例写法")
            check(str(b.get("duration")) == "5" and b.get("resolution") == "720p",
                  f"视频时长/分辨率没带上：{b}")
            check(r.get("ext") == "mp4", f"视频落盘后缀不对：{r.get('ext')}")
            check(seen["saved"][1].get("mode") == "video", "任务号没落盘（钱花了要能补收）")
            check(".mp4" in seen["exts"], "轮询时没用视频后缀白名单")

            seen.clear()
            genlib._media_generate("apimart", "audio", "suno", "一段配乐", "", 1, {})
            check(seen["url"].endswith("/audios/generations"),
                  f"音频端点不对：{seen['url']}")
            check("size" not in seen["body"], "音频不该带 size")
        finally:
            (genlib._post_json, genlib._poll_task, genlib.pending_save,
             genlib.pending_done) = real

        # ---- 5. 结果 URL 抽取按后缀认 ----
        done = {"data": {"result": {"videos": [{"url": ["https://x/a.mp4"]}]}}}
        check(genlib._extract_result_urls(done, genlib._VIDEO_EXTS)
              == ["https://x/a.mp4"], "视频结果没抽出来")
        check(genlib._extract_result_urls(done) == [],
              "图片白名单不该认出 mp4（否则说明 exts 参数没生效）")

        # ---- 6. generate(kind=...) 端到端（mock）：后缀 + 档案 kind ----
        genlib.mock_on = lambda: True
        g = genlib.generate("apimart", "seedance-2.5", "一只猫在跑", "16:9", 1,
                            recipe="r", preset="p", extra={"duration": "4"}, kind="video")
        check(g["files"] and g["files"][0].endswith((".mp4", ".png")),
              f"视频 mock 没落文件：{g['files']}")
        check((g["record"] or {}).get("kind") == "video", "档案里没记 kind")
        check(bool(g.get("note")), "降级/说明没回传给调用方")

        g2 = genlib.generate("apimart", "suno", "一段配乐", "", 1,
                             recipe="r", preset="p", kind="audio")
        check(g2["files"] and g2["files"][0].endswith(".wav"),
              f"音频 mock 没落 wav：{g2['files']}")
        check((g2["record"] or {}).get("kind") == "audio", "音频档案里没记 kind")

    finally:
        genlib.ROOT, genlib.OUT_DIR, genlib.mock_on = old
        shutil.rmtree(tmp, ignore_errors=True)

    if FAILS:
        print(f"FAIL 视频/音频通道 {len(FAILS)} 处：")
        for f in FAILS:
            print("  ✗ " + f)
        return 1
    print("PASS 视频/音频通道：mock 真文件（WAV/首帧+说明） / 端点与字段正确 / "
          "结果后缀按类型认 / 档案记 kind")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
