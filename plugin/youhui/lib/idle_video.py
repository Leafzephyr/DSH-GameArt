"""
角色待机插件 · 实机预览（原创实现）

用 Godot 自己的 Movie Maker 渲染**真正跑着的工程**：窗口模式 + --write-movie 写 AVI，
再用 ffmpeg 转 MP4（H.264 / yuv420p，宽高补成偶数）。
（--headless 是 dummy 渲染器，录不出画面 —— 试过，不要用。）

找不到 Godot / ffmpeg 时不硬造预览：返回 warning，交付里如实列出。
"""
from __future__ import annotations

import glob
import os
import shutil
import subprocess
import time
from pathlib import Path


def find_godot(root=None):
    """按顺序找 Godot 4.5 可执行文件。找不到返回 ''。"""
    cands = []
    env = os.environ.get("YOUHUI_GODOT", "").strip()
    if env:
        cands.append(env)
    if root:
        cands += sorted(glob.glob(os.path.join(str(root), "tools", "godot", "Godot_v4.5*win64_console.exe")))
    # 开发仓库里的 .tools
    here = Path(__file__).resolve().parent
    repo = here.parent.parent.parent
    cands += sorted(glob.glob(str(repo / ".tools" / "godot" / "Godot_v4.5*win64_console.exe")))
    for c in cands:
        if c and os.path.isfile(c):
            return c
    w = shutil.which("godot") or shutil.which("godot4") or shutil.which("Godot")
    return w or ""


def find_ffmpeg():
    w = shutil.which("ffmpeg")
    if w:
        return w
    try:
        import imageio_ffmpeg
        p = imageio_ffmpeg.get_ffmpeg_exe()
        if p and os.path.isfile(p):
            return p
    except Exception:                                           # noqa: BLE001
        pass
    cands = sorted(glob.glob(os.path.join(os.environ.get("LOCALAPPDATA", ""),
                                         "imageio", "ffmpeg", "*", "ffmpeg*.exe")))
    for c in cands:
        if os.path.isfile(c):
            return c
    return ""


def render_preview(job_dir, godot_exe="", fps=24, timeout=240):
    """渲染一个完整周期的预览。返回 {ok, preview_mp4?, frames, fps, seconds?, warning?}。"""
    job = Path(job_dir)
    proj = job / "godot"
    if not proj.is_dir():
        return {"ok": False, "warning": "没有 Godot 工程"}
    import json as _json
    period = 3.6
    try:
        period = float(_json.loads((proj / "rig_motion.json").read_text(encoding="utf-8")).get("period", 3.6))
    except Exception:                                           # noqa: BLE001
        pass
    godot_exe = godot_exe or find_godot()
    if not godot_exe:
        return {"ok": False, "warning": "没找到 Godot（4.5.1）—— 工程已生成，可自己用 Godot 打开预览"}
    frames = max(1, int(round(period * fps)))
    avi = job / "preview_movie.avi"
    for p in (avi,):
        try:
            if p.exists():
                p.unlink()
        except OSError:
            pass
    t0 = time.time()
    # 先让 Godot 把头一次 import 做完（否则新生成的工程直接录，纹理会是空的 → 黑帧）
    try:
        subprocess.run([godot_exe, "--headless", "--path", str(proj), "--import"],
                       capture_output=True, text=True, encoding="utf-8",
                       errors="replace", timeout=180)
    except Exception:                                           # noqa: BLE001
        pass
    try:
        r = subprocess.run(
            [godot_exe, "--path", str(proj), "--write-movie", str(avi),
             "--fixed-fps", str(int(fps)), "--quit-after", str(frames)],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "warning": f"Godot 渲染超时（{timeout}s）", "frames": frames}
    except Exception as e:                                      # noqa: BLE001
        return {"ok": False, "warning": f"启动 Godot 失败：{e}", "frames": frames}
    if not avi.exists() or avi.stat().st_size == 0:
        tail = (r.stdout or "")[-500:] + (r.stderr or "")[-500:]
        return {"ok": False, "warning": "Godot 没写出影片：" + " ".join(tail.split())[-300:],
                "frames": frames}
    ff = find_ffmpeg()
    mp4 = job / "preview.mp4"
    if not ff:
        return {"ok": False, "warning": "没有 ffmpeg：已录 AVI，没转 MP4", "avi": str(avi),
                "frames": frames, "fps": fps, "seconds": round(frames / float(fps), 2)}
    try:
        rr = subprocess.run(
            [ff, "-y", "-loglevel", "error", "-i", str(avi),
             "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", "-c:v", "libx264", "-preset", "medium",
             "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(mp4)],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180,
        )
    except Exception as e:                                      # noqa: BLE001
        return {"ok": False, "warning": f"ffmpeg 转 MP4 失败：{e}", "avi": str(avi),
                "frames": frames, "fps": fps}
    if rr.returncode != 0 or not mp4.exists():
        return {"ok": False, "warning": "ffmpeg 转 MP4 失败：" + " ".join((rr.stderr or "").split())[-200:],
                "avi": str(avi), "frames": frames, "fps": fps}
    # 纯色黑帧压出来很小（< 15KB）；正常有内容的 420×630 预览约 180KB+
    if mp4.stat().st_size < 15000:
        return {"ok": False, "warning": f"预览画面是空的（每帧纯色？mp4 只有 {mp4.stat().st_size} 字节）"
                                       " —— 多半是 Godot 还没 import 完；先 --headless --import 再录",
                "frames": frames, "fps": fps, "avi": str(avi)}
    return {"ok": True, "preview_mp4": str(mp4), "frames": frames, "fps": fps,
            "seconds": round(frames / float(fps), 2), "render_sec": round(time.time() - t0, 1)}


def render_project(project_dir, out_mp4, period=None, fps=24, timeout=240, godot_exe=""):
    """给任意 Godot 4.5.1 呼吸待机工程（如 gameart-godot-idle 的 build_idle.py 生成的目录）录一个完整周期 MP4。
    需要工程里有 project.godot；period 默认读工程内 rig_motion.json 的 period，否则 3.6。"""
    import json as _json
    proj = Path(project_dir)
    if not (proj / "project.godot").is_file():
        return {"ok": False, "warning": f"这个目录不是 Godot 工程（没有 project.godot）：{proj}"}
    out = Path(out_mp4)
    if period is None:
        period = 3.6
        try:
            period = float(_json.loads((proj / "rig_motion.json").read_text(encoding="utf-8")).get("period", 3.6))
        except Exception:                                       # noqa: BLE001
            pass
    try:
        period = float(period)
        if not (0.2 <= period <= 30):
            period = 3.6
    except Exception:                                           # noqa: BLE001
        period = 3.6
    fps = max(1, int(round(float(fps or 24))))
    godot_exe = godot_exe or find_godot()
    if not godot_exe:
        return {"ok": False, "warning": "没找到 Godot（4.5.1）—— 无法真实录制实机预览"}
    frames = max(1, int(round(period * fps)))
    out.parent.mkdir(parents=True, exist_ok=True)
    avi = out.parent / (out.stem + "_movie.avi")
    try:
        if avi.exists():
            avi.unlink()
    except OSError:
        pass
    t0 = time.time()
    try:
        subprocess.run([godot_exe, "--headless", "--path", str(proj), "--import"],
                       capture_output=True, text=True, encoding="utf-8",
                       errors="replace", timeout=180)
    except Exception:                                           # noqa: BLE001
        pass
    try:
        r = subprocess.run(
            [godot_exe, "--path", str(proj), "--write-movie", str(avi),
             "--fixed-fps", str(fps), "--quit-after", str(frames)],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "warning": f"Godot 渲染超时（{timeout}s）", "frames": frames}
    except Exception as e:                                      # noqa: BLE001
        return {"ok": False, "warning": f"启动 Godot 失败：{e}", "frames": frames}
    if not avi.exists() or avi.stat().st_size == 0:
        tail = (r.stdout or "")[-500:] + (r.stderr or "")[-500:]
        return {"ok": False, "warning": "Godot 没写出影片：" + " ".join(tail.split())[-300:],
                "frames": frames}
    ff = find_ffmpeg()
    if not ff:
        return {"ok": False, "warning": "没有 ffmpeg：已录 AVI，没转 MP4", "avi": str(avi),
                "frames": frames, "fps": fps, "seconds": round(frames / float(fps), 2)}
    try:
        rr = subprocess.run(
            [ff, "-y", "-loglevel", "error", "-i", str(avi),
             "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", "-c:v", "libx264", "-preset", "medium",
             "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(out)],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180,
        )
    except Exception as e:                                      # noqa: BLE001
        return {"ok": False, "warning": f"ffmpeg 转 MP4 失败：{e}", "avi": str(avi),
                "frames": frames, "fps": fps}
    if rr.returncode != 0 or not out.exists():
        return {"ok": False, "warning": "ffmpeg 转 MP4 失败：" + " ".join((rr.stderr or "").split())[-200:],
                "avi": str(avi), "frames": frames, "fps": fps}
    if out.stat().st_size < 15000:
        return {"ok": False, "warning": f"预览画面可能为空（mp4 只有 {out.stat().st_size} 字节）",
                "frames": frames, "fps": fps, "avi": str(avi)}
    return {"ok": True, "preview_mp4": str(out), "out": str(out), "frames": frames, "fps": fps,
            "seconds": round(frames / float(fps), 2), "render_sec": round(time.time() - t0, 1)}
