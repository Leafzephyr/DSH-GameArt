"""第三方工具商店：收录、安装、更新、启动 / 关闭外部软件（PhotoCraft / Concat）。

边界（重要）：
  · 只收录原作者的官方 GitHub Releases 地址，从官方源下载；
  · 不打包、不修改、不分发软件本体；版权与许可证归原作者（卡片上写明）；
  · 下载文件会拿官方发布页的 sha256 校验（发布页没给就跳过校验）；
  · 安装 / 更新在后台线程跑，不阻塞常驻 worker，前端轮询 toolJob。

安装位置固定为 <数据根>/tools/<工具>/v<版本>/，下载包不会留在发布物里。
配置与最近一次检查结果存 <数据根>/config/tools.json。
"""
from __future__ import annotations

import concurrent.futures
import csv
import glob
import hashlib
import io
import json
import os
import re
import shutil
import stat as stat_mod
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from typing import Any, Callable


TOOLS: dict[str, dict[str, Any]] = {
    "photocraft": {
        "id": "photocraft",
        "title": "PhotoCraft",
        "icon": "🎨",
        "hint": "开源 PSD 编辑器。打开画布上的 PSD，用的时候才启动；改完保存回同一个 PSD，"
                "点「↻ 重做待机」就能重生成骨骼和预览。",
        "author": "storytold",
        "repo": "storytold/photocraft",
        "license": "MIT OR Apache-2.0",
        "license_url": "https://github.com/storytold/photocraft/blob/main/LICENSE-MIT",
        "exe_name": "photocraft.exe",
        "archive": "zip",
        "subdir": "photocraft",
        "env": "YOUHUI_PHOTOCRAFT",
        "asset_pattern": r"(?i)-windows-x64-portable\.zip$",
    },
    "concat": {
        "id": "concat",
        "title": "Concat",
        "icon": "🎬",
        "hint": "开源视频剪辑器（CapCut 替代）：字幕、配音、背景移除、特效、4K / 60fps 导出。"
                "全功能免费；本商店只负责安装 / 启动它。",
        "author": "Jareer Abdullah 与 Concat 贡献者",
        "repo": "jub0t/Concat",
        "license": "AGPL-3.0-or-later",
        "license_url": "https://github.com/jub0t/Concat/blob/main/LICENSE",
        "exe_name": "concat.exe",
        "archive": "msi",
        "subdir": "concat",
        "env": "YOUHUI_CONCAT",
        "asset_pattern": r"(?i)-windows-x86_64\.msi$",
    },
}
ORDER = ["photocraft", "concat"]
NOTICE = ("以上软件为第三方作品，由原作者通过 GitHub Releases 发布；本商店仅收录并调用其官方发布页，"
          "不打包、不修改软件本体，版权与许可证归原作者所有。")

_STATE_REL = ("config", "tools.json")
_UA = "dsh-youhui-toolstore/1.0"
_HEADERS = {"User-Agent": _UA, "Accept": "application/vnd.github+json, text/html;q=0.9, */*;q=0.5"}
_HTTP_TIMEOUT = 25
_CHUNK_BYTES = 2 * 1024 * 1024
_DOWNLOAD_THREADS = 8
_CHECK_HOURS = [6, 12, 24, 72, 168]

_JOBS: dict[str, dict] = {}
_JOBS_LOCK = threading.Lock()
_STATE_LOCK = threading.Lock()


# ----------------------------------------------------------------------
# 状态读写
# ----------------------------------------------------------------------
def _state_path(root: str) -> str:
    return os.path.join(str(root), *_STATE_REL)


def _load_state(root: str) -> dict:
    try:
        with open(_state_path(root), encoding="utf-8") as fh:
            d = json.load(fh)
        if not isinstance(d, dict):
            d = {}
    except Exception:                                           # noqa: BLE001
        d = {}
    if not isinstance(d.get("tools"), dict):
        d["tools"] = {}
    return d


def _mutate_state(root: str, fn: Callable[[dict], None]) -> None:
    with _STATE_LOCK:
        d = _load_state(root)
        fn(d)
        p = _state_path(root)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        tmp = p + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(d, fh, ensure_ascii=False, indent=2)
        os.replace(tmp, p)


def _tool_cfg(state: dict, tid: str) -> dict:
    ts = state["tools"].get(tid)
    return ts if isinstance(ts, dict) else {}


# ----------------------------------------------------------------------
# 版本
# ----------------------------------------------------------------------
def _ver_key(v: Any) -> tuple:
    nums = [int(x) for x in re.findall(r"\d+", str(v or ""))][:4]
    if not nums:
        return ()
    return tuple(nums + [0] * (4 - len(nums)))


def _ver_gt(a: Any, b: Any) -> bool:
    ka, kb = _ver_key(a), _ver_key(b)
    return bool(ka and kb and ka > kb)


_VER_DIR_RE = re.compile(r"^v?(\d+(?:\.\d+){1,3})$", re.I)


def _version_from_ancestors(path: str) -> str:
    cur = os.path.abspath(path)
    for _ in range(4):
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        m = _VER_DIR_RE.match(os.path.basename(parent))
        if m:
            return m.group(1)
        cur = parent
    return ""


# ----------------------------------------------------------------------
# 找已安装的可执行文件 / 运行状态
# ----------------------------------------------------------------------
def _system_exe_candidates(tid: str) -> list[str]:
    out: list[str] = []
    if tid == "concat" and os.name == "nt":
        local = os.environ.get("LOCALAPPDATA", "")
        if local:
            out.append(os.path.join(local, "Programs", "Concat", "concat.exe"))
        out.append(r"C:\Program Files\Concat\concat.exe")
    return out


def find_exe(root: str, tid: str) -> tuple[str, str]:
    """返回 (exe 绝对路径, 版本字符串)。找不到 → ("", "")。环境变量优先，其次数据根 tools/。"""
    tool = TOOLS.get(tid)
    if not tool:
        return "", ""
    exe_name = tool["exe_name"].lower()
    env = os.environ.get(tool["env"], "").strip()
    if env and os.path.isfile(env) and os.path.basename(env).lower() == exe_name:
        return os.path.abspath(env), _version_from_ancestors(env)
    base = os.path.join(str(root), "tools", tool["subdir"])
    cands: list[tuple[str, str]] = []
    if os.path.isdir(base):
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = [d for d in dirnames
                           if d != ".downloads" and not d.startswith(".staging-") and not d.startswith(".old-")]
            for fn in filenames:
                if fn.lower() == exe_name:
                    p = os.path.join(dirpath, fn)
                    cands.append((_version_from_ancestors(p), p))
    if cands:
        cands.sort(key=lambda vp: (_ver_key(vp[0]), -len(vp[1])), reverse=True)
        return os.path.abspath(cands[0][1]), cands[0][0]
    for p in _system_exe_candidates(tid):
        if os.path.isfile(p):
            return os.path.abspath(p), _version_from_ancestors(p)
    return "", ""


def _running_images() -> set[str]:
    """当前进程名（小写）集合。tasklist 在非 Windows 上不可用 → 返回空集。"""
    if os.name != "nt":
        return set()
    try:
        r = subprocess.run(["tasklist", "/FO", "CSV", "/NH"], capture_output=True, text=True,
                           timeout=10, errors="replace")
        names = set()
        for row in csv.reader(io.StringIO(r.stdout or "")):
            if row and row[0].strip():
                names.add(row[0].strip().lower())
        return names
    except Exception:                                           # noqa: BLE001
        return set()


def _is_running(tool: dict, exe: str = "") -> bool:
    image = (os.path.basename(exe) if exe else tool["exe_name"]).lower()
    return image in _running_images()


def _has_visible_window(image: str) -> bool:
    """这个进程名现在有没有可见的顶层窗口。

    礼貌关闭后窗口已经关掉、进程却还残留时（Concat 0.2.15 实测），可以安全收尾；
    有可见窗口（比如未保存提示弹窗）就返回 True，不能强杀。非 Windows 一律 True（不冒险）。
    """
    if os.name != "nt":
        return True
    try:
        import ctypes
        from ctypes import wintypes
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
        user32.IsWindowVisible.argtypes = [wintypes.HWND]
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.QueryFullProcessImageNameW.argtypes = [
            wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        want = image.lower()
        found = [False]
        seen_pids: set[int] = set()

        def image_of(pid: int) -> str:
            h = kernel32.OpenProcess(0x1000, False, pid)        # PROCESS_QUERY_LIMITED_INFORMATION
            if not h:
                return ""
            try:
                buf = ctypes.create_unicode_buffer(1024)
                size = wintypes.DWORD(1024)
                if kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
                    return os.path.basename(buf.value).lower()
                return ""
            finally:
                kernel32.CloseHandle(h)

        @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        def cb(hwnd, _lparam):
            if not user32.IsWindowVisible(hwnd):
                return True
            pid = wintypes.DWORD()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            if pid.value and pid.value not in seen_pids:
                seen_pids.add(pid.value)
                if image_of(pid.value) == want:
                    found[0] = True
                    return False
            return True

        user32.EnumWindows(cb, 0)
        return found[0]
    except Exception:                                           # noqa: BLE001
        return True


# ----------------------------------------------------------------------
# GitHub：最新版本 + 官方资产
# ----------------------------------------------------------------------
def _open(url: str, method: str = "GET", timeout: int = _HTTP_TIMEOUT):
    req = urllib.request.Request(url, method=method, headers=_HEADERS)
    return urllib.request.urlopen(req, timeout=timeout)


def _latest_tag(repo: str) -> str:
    url = f"https://github.com/{repo}/releases/latest"
    final = ""
    try:
        with _open(url, "HEAD") as r:
            final = r.geturl()
    except Exception:                                           # noqa: BLE001
        with _open(url, "GET") as r:
            final = r.geturl()
    m = re.search(r"/releases/tag/([^/?#]+)", final or "")
    if not m:
        raise RuntimeError("没从 GitHub 发布页拿到最新版本号")
    return urllib.parse.unquote(m.group(1))


def _release_assets(repo: str, tag: str) -> list[dict]:
    """从官方 Releases 的资产列表页解析下载地址与 sha256（页面自带）。"""
    url = f"https://github.com/{repo}/releases/expanded_assets/{urllib.parse.quote(tag)}"
    with _open(url, "GET") as r:
        html = r.read(4 * 1024 * 1024).decode("utf-8", "replace")
    assets: list[dict] = []
    seen: set[str] = set()
    for m in re.finditer(r'href="(/[^"]+/releases/download/[^"]+)"', html):
        href = m.group(1)
        name = urllib.parse.unquote(href.rsplit("/", 1)[-1].split("?")[0].split("#")[0])
        if name in seen:
            continue
        seen.add(name)
        tail = html[m.end(): m.end() + 4000]
        nxt = tail.find("/releases/download/")
        if nxt > 0:
            tail = tail[:nxt]
        dm = re.search(r"sha256:([0-9a-fA-F]{64})", tail)
        assets.append({"name": name, "url": "https://github.com" + href,
                       "sha256": dm.group(1).lower() if dm else ""})
    return assets


def _resolve_latest(tool: dict) -> tuple[str, dict]:
    tag = _latest_tag(tool["repo"])
    version = tag[1:] if tag[:1] in ("v", "V") else tag
    assets = _release_assets(tool["repo"], tag)
    pat = re.compile(tool["asset_pattern"])
    picked = next((a for a in assets if pat.search(a["name"])), None)
    if not picked:
        raise RuntimeError(f"官方发布 {tag} 里没找到 Windows 安装包（可能改了资产名）")
    out = dict(picked)
    out["version"] = version
    out["tag"] = tag
    return version, out


def _record_check(root: str, tid: str, version: str | None, asset: dict | None,
                  error: str = "") -> None:
    now = time.time()

    def upd(d: dict) -> None:
        ts = d["tools"].setdefault(tid, {})
        ts["latest_checked_at"] = now
        ts["check_error"] = error or ""
        if version:
            ts["latest_version"] = version
        if asset:
            ts["latest_asset"] = {"name": asset.get("name") or "",
                                  "url": asset.get("url") or "",
                                  "sha256": asset.get("sha256") or ""}

    _mutate_state(root, upd)


# ----------------------------------------------------------------------
# 后台任务（下载 / 更新检查）
# ----------------------------------------------------------------------
def _prune_jobs_locked() -> None:
    done = sorted(((float(j.get("finished_at") or 0), jid) for jid, j in _JOBS.items()
                   if j.get("state") != "running"), reverse=True)
    for _, jid in done[20:]:
        _JOBS.pop(jid, None)


def _new_job(tool: str = "", kind: str = "", tools: list[str] | None = None) -> str:
    now = time.time()
    jid = f"tj{int(now * 1000)}{uuid.uuid4().hex[:6]}"
    with _JOBS_LOCK:
        _prune_jobs_locked()
        _JOBS[jid] = {"id": jid, "tool": tool, "kind": kind, "tools": tools or [],
                      "state": "running", "stage": "准备中…", "message": "", "error": "",
                      "percent": 0.0, "downloaded": 0, "total": 0, "version": "",
                      "started_at": now, "finished_at": 0.0}
    return jid


def _job_set(jid: str, **kw: Any) -> None:
    with _JOBS_LOCK:
        j = _JOBS.get(jid)
        if j is not None:
            j.update(kw)


def _job_snap(jid: str) -> dict | None:
    with _JOBS_LOCK:
        j = _JOBS.get(jid)
        return dict(j) if j is not None else None


def _active_install_job(tid: str) -> dict | None:
    with _JOBS_LOCK:
        for j in _JOBS.values():
            if j.get("tool") == tid and j.get("kind") in ("install", "update") and j.get("state") == "running":
                return dict(j)
    return None


def _fail_job(jid: str, msg: str) -> None:
    _job_set(jid, state="error", stage="失败", error=msg, message=msg,
             finished_at=time.time())


def get_job(root: str = "", jid: str = "") -> dict:
    snap = _job_snap(str(jid))
    if snap is None:
        return {"ok": False, "error": "任务不存在（可能 worker 已重启，请重试）"}
    return {"ok": True, "job": snap}


def start_check(root: str, ids: Any = None) -> dict:
    if isinstance(ids, str):
        ids = [ids]
    wanted = set(ids) if isinstance(ids, list) and ids else None
    check_ids = [i for i in ORDER if (wanted is None or i in wanted)]
    if not check_ids:
        return {"ok": False, "error": "没有可检查的工具"}
    jid = _new_job(tool="", kind="check", tools=check_ids)
    threading.Thread(target=_check_worker, args=(str(root), check_ids, jid), daemon=True).start()
    return {"ok": True, "job": _job_snap(jid)}


def _check_worker(root: str, ids: list[str], jid: str) -> None:
    errors: list[str] = []
    try:
        for idx, tid in enumerate(ids):
            tool = TOOLS[tid]
            _job_set(jid, stage=f"正在检查 {tool['title']} 更新…",
                     percent=round(idx / len(ids) * 100, 1))
            try:
                version, asset = _resolve_latest(tool)
                _record_check(root, tid, version, asset, error="")
            except Exception as e:                              # noqa: BLE001
                errors.append(f"{tool['title']}：{e}")
                _record_check(root, tid, None, None, error=str(e))
        msg = ("已检查更新：" + "、".join(TOOLS[i]["title"] for i in ids)) if not errors else "；".join(errors)
        _job_set(jid, state="done" if len(errors) < len(ids) else "error",
                 stage="检查完成" if not errors else "检查失败",
                 message=msg, error="；".join(errors), percent=100.0,
                 finished_at=time.time())
    except Exception as e:                                      # noqa: BLE001
        _fail_job(jid, f"检查更新失败：{e}")


# ----------------------------------------------------------------------
# 下载（分段并行，失败回退单流）
# ----------------------------------------------------------------------
class _NoRange(Exception):
    pass


def _sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for b in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(b)
    return h.hexdigest()


def _download_segmented(final_url: str, dest: str, jid: str, total: int) -> None:
    n = (total + _CHUNK_BYTES - 1) // _CHUNK_BYTES
    parts = [dest + f".part{i:03d}" for i in range(n)]
    stop = threading.Event()
    lock = threading.Lock()
    got = [0] * n
    last_t = [0.0]

    def worker(i: int) -> int:
        start = i * _CHUNK_BYTES
        end = min(start + _CHUNK_BYTES - 1, total - 1)
        want = end - start + 1
        path = parts[i]
        last_err: Exception | None = None
        for attempt in range(4):
            if stop.is_set():
                raise RuntimeError("下载已中止")
            try:
                req = urllib.request.Request(final_url,
                                             headers={**_HEADERS, "Range": f"bytes={start}-{end}"})
                with urllib.request.urlopen(req, timeout=60) as r:
                    if getattr(r, "status", 200) != 206:
                        raise _NoRange("服务器没有按分段返回")
                    done = 0
                    with open(path, "wb") as fh:
                        while True:
                            c = r.read(128 * 1024)
                            if not c:
                                break
                            fh.write(c)
                            done += len(c)
                            with lock:
                                got[i] += len(c)
                                now = time.time()
                                if now - last_t[0] >= 0.4:
                                    last_t[0] = now
                                    sum_got = sum(got)
                                    _job_set(jid, downloaded=sum_got, total=total,
                                             percent=round(min(97.0, sum_got / total * 97.0), 1),
                                             stage=f"下载中 {sum_got / 1048576:.1f} / {total / 1048576:.1f} MB")
                    if done != want:
                        raise RuntimeError(f"分段长度不对（{done}/{want}）")
                    return done
            except _NoRange:
                raise
            except Exception as e:                              # noqa: BLE001
                last_err = e
                with lock:
                    got[i] = 0
                if attempt < 3:
                    time.sleep(1.5 * (attempt + 1))
        raise RuntimeError(f"分段下载失败：{last_err}")

    ex = concurrent.futures.ThreadPoolExecutor(max_workers=min(_DOWNLOAD_THREADS, n))
    try:
        futs = [ex.submit(worker, i) for i in range(n)]
        for f in concurrent.futures.as_completed(futs):
            f.result()
    except Exception:
        stop.set()
        for f in futs:
            f.cancel()
        raise
    finally:
        ex.shutdown(wait=False, cancel_futures=True)
    with open(dest, "wb") as out:
        for p in parts:
            with open(p, "rb") as fh:
                shutil.copyfileobj(fh, out, 1024 * 1024)
    for p in parts:
        try:
            os.remove(p)
        except OSError:
            pass
    if os.path.getsize(dest) != total:
        raise RuntimeError("合并后的文件大小不对")


def _download_stream(url: str, dest: str, jid: str) -> None:
    with _open(url, "GET", timeout=60) as r, open(dest, "wb") as fh:
        total = int(r.headers.get("Content-Length") or 0)
        got = 0
        last_t = 0.0
        while True:
            c = r.read(256 * 1024)
            if not c:
                break
            fh.write(c)
            got += len(c)
            now = time.time()
            if now - last_t >= 0.4:
                last_t = now
                _job_set(jid, downloaded=got, total=total,
                         percent=round(min(97.0, got / total * 97.0), 1) if total else 0,
                         stage=(f"下载中 {got / 1048576:.1f} / {total / 1048576:.1f} MB"
                                if total else f"下载中 {got / 1048576:.1f} MB"))


def _download(url: str, dest: str, jid: str) -> None:
    _job_set(jid, stage="连接官方发布页…", percent=0.0, downloaded=0, total=0)
    total = 0
    final = url
    accept = ""
    try:
        req = urllib.request.Request(url, method="HEAD", headers=_HEADERS)
        with urllib.request.urlopen(req, timeout=_HTTP_TIMEOUT) as r:
            final = r.geturl() or url
            total = int(r.headers.get("Content-Length") or 0)
            accept = (r.headers.get("Accept-Ranges") or "").lower()
    except Exception:                                           # noqa: BLE001
        total = 0
    if total >= _CHUNK_BYTES * 2 and (accept in ("", "bytes") or "bytes" in accept):
        try:
            _download_segmented(final, dest, jid, total)
            size = os.path.getsize(dest)
            _job_set(jid, downloaded=size, total=total or size, percent=97.0,
                     stage=f"下载完成 {size / 1048576:.1f} MB")
            return
        except _NoRange:
            for p in glob.glob(dest + ".part*"):
                try:
                    os.remove(p)
                except OSError:
                    pass
        except Exception:
            try:
                os.remove(dest)
            except OSError:
                pass
            for p in glob.glob(dest + ".part*"):
                try:
                    os.remove(p)
                except OSError:
                    pass
            raise
    _download_stream(url, dest, jid)
    size = os.path.getsize(dest)
    _job_set(jid, downloaded=size, total=total or size, percent=97.0,
             stage=f"下载完成 {size / 1048576:.1f} MB")


# ----------------------------------------------------------------------
# 解压 / 安装
# ----------------------------------------------------------------------
def _safe_extract_zip(zf: zipfile.ZipFile, dest: str) -> None:
    dest_abs = os.path.abspath(dest)
    for info in zf.infolist():
        target = os.path.abspath(os.path.join(dest_abs, info.filename))
        if target != dest_abs and not target.startswith(dest_abs + os.sep):
            raise RuntimeError(f"压缩包里有危险路径：{info.filename}")
        mode = info.external_attr >> 16
        if mode and stat_mod.S_ISLNK(mode):
            raise RuntimeError(f"压缩包里有符号链接：{info.filename}")
    zf.extractall(dest_abs)


def _extract_msi(archive: str, dest: str) -> None:
    if os.name != "nt":
        raise RuntimeError("Windows 安装包（MSI）只能在 Windows 上解压")
    cmd = ["msiexec", "/a", os.path.abspath(archive), "/qn",
           f"TARGETDIR={os.path.abspath(dest)}"]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=900, errors="replace")
    except Exception as e:                                      # noqa: BLE001
        raise RuntimeError(f"解压 MSI 失败：{type(e).__name__}: {e}") from e
    if r.returncode != 0:
        raise RuntimeError(f"解压 MSI 失败（msiexec 退出码 {r.returncode}）")


def _find_exe_under(base: str, exe_name: str) -> str:
    want = exe_name.lower()
    for dirpath, _dirnames, filenames in os.walk(base):
        for fn in filenames:
            if fn.lower() == want:
                return os.path.join(dirpath, fn)
    return ""


def _install_worker(root: str, tid: str, jid: str, force: bool) -> None:
    tool = TOOLS[tid]
    title = tool["title"]
    dest_base = os.path.join(str(root), "tools", tool["subdir"])
    downloads = os.path.join(dest_base, ".downloads")
    part = ""
    staging = ""
    archive = ""
    try:
        exe, installed_ver = find_exe(root, tid)
        _job_set(jid, stage="检查最新版本…", percent=0.0)
        version, asset = _resolve_latest(tool)
        _record_check(root, tid, version, asset, error="")
        if not force and installed_ver and not _ver_gt(version, installed_ver):
            _job_set(jid, state="done", stage="已是最新版本", percent=100.0,
                     version=installed_ver,
                     message=f"{title} 已是最新版本 v{installed_ver}",
                     finished_at=time.time())
            return
        if _is_running(tool, exe):
            raise RuntimeError(f"请先关闭 {title}，再安装或更新")
        os.makedirs(downloads, exist_ok=True)
        archive = os.path.join(downloads, os.path.basename(asset["name"]) or "download.bin")
        part = archive + f".{jid}.part"
        _job_set(jid, version=version, stage="连接官方下载…", percent=0.0)
        _download(asset["url"], part, jid)
        expect = (asset.get("sha256") or "").lower()
        if expect:
            _job_set(jid, stage="校验文件完整性…", percent=97.5)
            actual = _sha256_file(part)
            if actual != expect:
                raise RuntimeError("下载文件的 SHA-256 与官方发布页不一致（文件已删除，请重试）")
        try:
            os.replace(part, archive)
            part = ""
        except OSError:
            archive = part          # 挪不过去就直接用临时文件名解压
        os.makedirs(dest_base, exist_ok=True)
        staging = os.path.join(dest_base, f".staging-{jid}")
        if os.path.exists(staging):
            shutil.rmtree(staging, ignore_errors=True)
        os.makedirs(staging)
        _job_set(jid, stage="解压安装中…", percent=98.5)
        if tool["archive"] == "zip":
            with zipfile.ZipFile(archive) as zf:
                _safe_extract_zip(zf, staging)
        elif tool["archive"] == "msi":
            _extract_msi(archive, staging)
        else:
            raise RuntimeError("不支持的安装包类型")
        found = _find_exe_under(staging, tool["exe_name"])
        if not found:
            raise RuntimeError(f"安装包里没找到 {tool['exe_name']}")
        target = os.path.join(dest_base, "v" + version)
        if os.path.exists(target):
            old = target + f".old-{jid}"
            os.replace(target, old)
            shutil.rmtree(old, ignore_errors=True)
        os.replace(staging, target)
        staging = ""
        # 清理旧版本（正在用的会删不掉，忽略）
        for name in os.listdir(dest_base):
            if name == os.path.basename(target):
                continue
            if _VER_DIR_RE.match(name) or name.startswith(".old-"):
                shutil.rmtree(os.path.join(dest_base, name), ignore_errors=True)
        try:
            os.remove(archive if archive != part else "")
        except OSError:
            pass
        _job_set(jid, state="done", stage="安装完成", percent=100.0, version=version,
                 message=f"已安装 {title} v{version}", finished_at=time.time())
    except Exception as e:                                      # noqa: BLE001
        for p in (part,):
            if p:
                try:
                    os.remove(p)
                except OSError:
                    pass
        if staging and os.path.isdir(staging):
            shutil.rmtree(staging, ignore_errors=True)
        if not part and archive and os.path.isfile(archive):
            try:
                os.remove(archive)
            except OSError:
                pass
        _fail_job(jid, f"安装失败：{e}")


def start_install(root: str, tid: str = "", force: bool = False) -> dict:
    tool = TOOLS.get(str(tid or ""))
    if not tool:
        return {"ok": False, "error": f"商店里没有这个工具：{tid}", "available": ORDER}
    exe, _ver = find_exe(root, tid)
    if _is_running(tool, exe):
        return {"ok": False, "running": True,
                "error": f"请先关闭 {tool['title']}，再安装或更新"}
    existing = _active_install_job(tid)
    if existing:
        return {"ok": True, "job": existing, "already": True}
    jid = _new_job(tool=tid, kind="install")
    threading.Thread(target=_install_worker, args=(str(root), tid, jid, bool(force)),
                     daemon=True).start()
    return {"ok": True, "job": _job_snap(jid)}


# ----------------------------------------------------------------------
# 列表 / 配置 / 启动 / 关闭
# ----------------------------------------------------------------------
def list_tools(root: str) -> dict:
    now = time.time()
    state = _load_state(root)
    running = _running_images()
    tools: list[dict] = []
    for tid in ORDER:
        tool = TOOLS[tid]
        exe, iv = find_exe(root, tid)
        ts = _tool_cfg(state, tid)
        latest = str(ts.get("latest_version") or "")
        checked = float(ts.get("latest_checked_at") or 0)
        auto = bool(ts.get("auto_check", True))
        hours = int(ts.get("check_hours") or 24)
        asset = ts.get("latest_asset") if isinstance(ts.get("latest_asset"), dict) else {}
        image = (os.path.basename(exe) if exe else tool["exe_name"]).lower()
        installed = bool(exe)
        tools.append({
            "id": tid, "title": tool["title"], "icon": tool["icon"], "hint": tool["hint"],
            "author": tool["author"], "repo": tool["repo"],
            "repo_url": "https://github.com/" + tool["repo"],
            "license": tool["license"], "license_url": tool["license_url"],
            "installed": installed, "installed_version": iv, "exe": exe,
            "installed_unknown_version": bool(installed and not iv),
            "running": image in running,
            "latest_version": latest, "latest_checked_at": checked,
            "check_error": str(ts.get("check_error") or ""),
            "update_available": bool(installed and iv and latest and _ver_gt(latest, iv)),
            "auto_check": auto, "check_hours": hours,
            "check_due": bool(auto and (checked <= 0 or now - checked >= hours * 3600)),
            "asset_name": str(asset.get("name") or ""),
            "install_dir": os.path.join(str(root), "tools", tool["subdir"]),
            "job": _active_install_job(tid),
        })
    return {"ok": True, "tools": tools, "notice": NOTICE, "check_hours_options": _CHECK_HOURS}


def save_config(root: str, tid: str = "", auto_check: Any = None, check_hours: Any = None) -> dict:
    tool = TOOLS.get(str(tid or ""))
    if not tool:
        return {"ok": False, "error": f"商店里没有这个工具：{tid}", "available": ORDER}
    upd_fields: dict[str, Any] = {}
    if auto_check is not None:
        upd_fields["auto_check"] = bool(auto_check)
    if check_hours is not None:
        try:
            hours = int(check_hours)
        except (TypeError, ValueError):
            return {"ok": False, "error": "检查间隔必须是数字（小时）"}
        if hours not in _CHECK_HOURS:
            return {"ok": False, "error": f"检查间隔只能选：{_CHECK_HOURS}"}
        upd_fields["check_hours"] = hours

    def upd(d: dict) -> None:
        ts = d["tools"].setdefault(tid, {})
        ts.update(upd_fields)

    _mutate_state(root, upd)
    res = list_tools(root)
    res["id"] = tid
    return res


def launch(root: str, tid: str = "") -> dict:
    tool = TOOLS.get(str(tid or ""))
    if not tool:
        return {"ok": False, "error": f"商店里没有这个工具：{tid}", "available": ORDER}
    exe, ver = find_exe(root, tid)
    if not exe:
        return {"ok": False, "not_installed": True,
                "error": f"还没安装 {tool['title']} —— 先在插件商店点「下载并安装」"}
    if _is_running(tool, exe):
        return {"ok": True, "already": True, "running": True, "exe": exe, "version": ver}
    try:
        if os.name == "nt":
            flags = (getattr(subprocess, "DETACHED_PROCESS", 0)
                     | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0))
            proc = subprocess.Popen([exe], cwd=os.path.dirname(exe) or None,
                                    creationflags=flags, stdin=subprocess.DEVNULL,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            proc = subprocess.Popen([exe], cwd=os.path.dirname(exe) or None,
                                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL, start_new_session=True)
        return {"ok": True, "pid": proc.pid, "exe": exe, "version": ver, "launching": True}
    except Exception as e:                                      # noqa: BLE001
        return {"ok": False, "error": f"启动 {tool['title']} 失败：{type(e).__name__}: {e}"}


def close(root: str, tid: str = "") -> dict:
    tool = TOOLS.get(str(tid or ""))
    if not tool:
        return {"ok": False, "error": f"商店里没有这个工具：{tid}", "available": ORDER}
    exe, _ver = find_exe(root, tid)
    image = (os.path.basename(exe) if exe else tool["exe_name"]).lower()
    if image not in _running_images():
        return {"ok": True, "closed": True, "running": False, "message": f"{tool['title']} 本来就没在运行"}
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/IM", image], capture_output=True, text=True,
                           timeout=15, errors="replace")
        else:
            subprocess.run(["pkill", "-TERM", "-x", image], capture_output=True, timeout=15)
    except Exception as e:                                      # noqa: BLE001
        return {"ok": False, "running": True, "error": f"关闭 {tool['title']} 失败：{e}"}
    for _ in range(24):
        time.sleep(0.2)
        if image not in _running_images():
            return {"ok": True, "closed": True, "running": False,
                    "message": f"已关闭 {tool['title']}"}
    # 窗口已经关掉但进程还残留（Concat 载入工程后关闭会这样）：没有可见窗口就安全地收尾
    if os.name == "nt" and not _has_visible_window(image):
        try:
            subprocess.run(["taskkill", "/F", "/IM", image], capture_output=True, text=True,
                           timeout=15, errors="replace")
        except Exception:                                       # noqa: BLE001
            pass
        time.sleep(0.4)
        if image not in _running_images():
            return {"ok": True, "closed": True, "running": False,
                    "message": f"已关闭 {tool['title']}"}
    return {"ok": False, "running": True,
            "error": f"没能关掉 {tool['title']}：可能弹出了未保存提示，请先在软件里保存/处理，再点关闭"}


# ----------------------------------------------------------------------
# 双击视频卡片 → 在 Concat 里建工程并导入（headless MCP 准备 → 桌面窗口打开）
# ----------------------------------------------------------------------
_VIDEO_EXTS = {"mp4", "mov", "mkv", "webm", "avi", "m4v", "flv", "wmv",
               "mpg", "mpeg", "ts", "mts", "m2ts", "3gp"}
_VIDEO_LOCK = threading.Lock()


def _popen_detached(args: list[str], cwd: str | None = None):
    if os.name == "nt":
        flags = (getattr(subprocess, "DETACHED_PROCESS", 0)
                 | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0))
        return subprocess.Popen(args, cwd=cwd, creationflags=flags,
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL)
    return subprocess.Popen(args, cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, start_new_session=True)


class _McpClient:
    """最小的 MCP stdio 客户端：驱动 Concat 的 `--mcp headless`（一行一条 JSON-RPC 2.0）。"""

    def __init__(self, exe: str, roots: str):
        import queue
        self._queue = queue.Queue()
        env = os.environ.copy()
        env["CONCAT_MCP_ROOTS"] = roots
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        self.proc = subprocess.Popen(
            [exe, "--mcp", "headless"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, cwd=os.path.dirname(exe) or None, env=env,
            text=True, encoding="utf-8", errors="replace", bufsize=1, creationflags=creationflags)
        self._seq = 0

        def reader():
            try:
                for line in self.proc.stdout:
                    line = line.strip()
                    if line:
                        self._queue.put(line)
            except Exception:                                   # noqa: BLE001
                pass

        threading.Thread(target=reader, daemon=True).start()

    def _send(self, obj: dict) -> None:
        self.proc.stdin.write(json.dumps(obj, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()

    def request(self, method: str, params: dict | None = None, timeout: float = 30.0) -> dict:
        self._seq += 1
        rid = self._seq
        self._send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params or {}})
        deadline = time.time() + timeout
        while True:
            left = deadline - time.time()
            if left <= 0:
                raise RuntimeError(f"Concat 自动化接口超时（{method}）")
            try:
                line = self._queue.get(timeout=min(left, 1.0))
            except Exception:                                   # noqa: BLE001
                if self.proc.poll() is not None:
                    raise RuntimeError(f"Concat 自动化接口提前退出（退出码 {self.proc.returncode}）")
                continue
            try:
                r = json.loads(line)
            except Exception:                                   # noqa: BLE001
                continue
            if r.get("id") != rid:
                continue
            if "error" in r:
                err = r.get("error") or {}
                raise RuntimeError(str(err.get("message") if isinstance(err, dict) else err))
            return r.get("result") or {}

    def handshake(self) -> None:
        self.request("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                    "clientInfo": {"name": "youhui", "version": "1.0"}}, timeout=25)
        self._send({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}})

    def call(self, name: str, arguments: dict, timeout: float = 120.0) -> dict:
        result = self.request("tools/call", {"name": name, "arguments": arguments}, timeout=timeout)
        texts = [str(c.get("text") or "") for c in (result.get("content") or [])
                 if c.get("type") == "text"]
        if result.get("isError"):
            raise RuntimeError((texts[0] if texts else f"{name} 失败").strip())
        sc = result.get("structuredContent")
        if isinstance(sc, dict):
            return sc
        text = texts[0] if texts else ""
        try:
            d = json.loads(text)
            return d if isinstance(d, dict) else {"_text": text}
        except Exception:                                       # noqa: BLE001
            return {"_text": text}

    def close(self) -> None:
        try:
            if self.proc.stdin:
                self.proc.stdin.close()
        except Exception:                                       # noqa: BLE001
            pass
        try:
            self.proc.wait(timeout=3)
        except Exception:                                       # noqa: BLE001
            try:
                self.proc.terminate()
                self.proc.wait(timeout=2)
            except Exception:                                   # noqa: BLE001
                try:
                    self.proc.kill()
                except Exception:                               # noqa: BLE001
                    pass


def _concat_project_name(full: str) -> str:
    digest = hashlib.sha1(os.path.normcase(full).encode("utf-8")).hexdigest()[:10]
    stem = os.path.splitext(os.path.basename(full))[0]
    safe = re.sub(r"[^\w\-. \u4e00-\u9fff]+", "_", stem, flags=re.UNICODE).strip(" ._-")[:36] or "clip"
    return f"{safe}_{digest}"


def _build_concat_project(exe: str, root_abs: str, projects_root: str, proj_name: str,
                          proj_dir: str, full: str, jid: str = "") -> None:
    """无窗口 MCP：建工程 → 导入视频 → 放上第一条轨道起点 → 保存 → 关闭会话。"""
    client = _McpClient(exe, root_abs)
    try:
        _job_set(jid, stage="启动 Concat 自动化接口…")
        client.handshake()
        _job_set(jid, stage="新建 Concat 工程…")
        client.call("project_create", {"location": projects_root, "name": proj_name}, timeout=60)
        _job_set(jid, stage="导入视频到工程…")
        media = client.call("media_import", {"path": proj_dir, "file": full}, timeout=180)
        media_id = str(media.get("createdId") or "")
        if not media_id:
            for m in media.get("media") or []:
                if os.path.normcase(os.path.abspath(str(m.get("path") or ""))) == os.path.normcase(full):
                    media_id = str(m.get("id") or "")
                    break
        if not media_id:
            raise RuntimeError("导入视频后没拿到媒体 id")
        tracks = ((media.get("timeline") or {}).get("tracks") or [])
        if not tracks:
            tl = client.call("timeline_read", {"path": proj_dir}, timeout=30)
            tracks = ((tl.get("timeline") or {}).get("tracks") or [])
        if not tracks:
            raise RuntimeError("工程里没有可用的轨道")
        track = sorted(tracks, key=lambda t: int(t.get("index") or 0))[0]
        track_id = str(track.get("id") or "")
        if not track_id:
            raise RuntimeError("没拿到轨道 id")
        _job_set(jid, stage="把视频放上时间线…")
        client.call("clip_add", {"path": proj_dir, "mediaId": media_id,
                                 "trackId": track_id, "start": 0}, timeout=60)
        _job_set(jid, stage="保存工程…")
        client.call("project_save", {"path": proj_dir}, timeout=60)
        _job_set(jid, stage="关闭自动化会话…")
        client.call("project_close", {"path": proj_dir, "save": True}, timeout=30)
    finally:
        client.close()


def _video_worker_impl(root_abs: str, full: str, jid: str) -> None:
    try:
        exe, ver = find_exe(root_abs, "concat")
        if not exe:
            _job_set(jid, state="error", stage="失败", not_installed=True, tool="concat",
                     error="本机还没装 Concat 剪辑器", message="", finished_at=time.time())
            return
        projects_root = os.path.join(root_abs, "data", "concat_projects")
        proj_name = _concat_project_name(full)
        proj_dir = os.path.join(projects_root, proj_name)
        reused = os.path.isdir(proj_dir) and (
            os.path.isfile(os.path.join(proj_dir, "project.concat"))
            or os.path.isfile(os.path.join(proj_dir, "concat.json")))
        if not reused:
            os.makedirs(projects_root, exist_ok=True)
            if os.path.isdir(proj_dir):
                shutil.rmtree(proj_dir, ignore_errors=True)
            try:
                _build_concat_project(exe, root_abs, projects_root, proj_name, proj_dir, full, jid)
            except Exception as e:                              # noqa: BLE001
                shutil.rmtree(proj_dir, ignore_errors=True)
                _job_set(jid, stage="自动建工程失败，打开 Concat 主界面…")
                proc = _popen_detached([exe], os.path.dirname(exe) or None)
                _job_set(jid, state="done", stage="已打开 Concat", percent=100.0,
                         fallback=True, reused=False,
                         message=f"没能自动把视频放进工程（{e}）；已打开 Concat，请手动把视频拖进去",
                         pid=proc.pid, project=proj_dir, file=full, version=ver,
                         finished_at=time.time())
                return
        _job_set(jid, stage="打开 Concat 窗口…")
        proc = _popen_detached([exe, "--project", proj_dir], os.path.dirname(exe) or None)
        _job_set(jid, state="done", stage="完成", percent=100.0, reused=bool(reused),
                 fallback=False,
                 message=("已在 Concat 打开这个视频的工程 · 窗口稍后出现" if reused
                          else "已在 Concat 建好工程并导入视频 · 窗口稍后出现"),
                 project=proj_dir, file=full, pid=proc.pid, version=ver,
                 finished_at=time.time())
    except Exception as e:                                      # noqa: BLE001
        _job_set(jid, state="error", stage="失败", error=f"{type(e).__name__}: {e}",
                 message=f"自动建 Concat 工程失败：{e}", finished_at=time.time())


def _video_worker(root_abs: str, full: str, jid: str) -> None:
    # 两个视频同时双击时串行准备工程（避免同一工程的目录竞态）；窗口本身各自打开
    with _VIDEO_LOCK:
        _video_worker_impl(root_abs, full, jid)


def start_video_edit(root: str, path: str = "", node_id: str = "") -> dict:
    """双击视频卡片：在后台为这个视频准备 Concat 工程（已有则复用），然后启动窗口。"""
    exe, _ver = find_exe(root, "concat")
    if not exe:
        return {"ok": False, "not_installed": True, "tool": "concat",
                "error": "本机还没装 Concat 剪辑器",
                "hint": "打开 🧩 插件 → 插件商店，一键安装 Concat 后再试"}
    rel = str(path or "").replace("\\", "/").lstrip("/")
    full = os.path.abspath(rel if os.path.isabs(rel) else os.path.join(str(root), *rel.split("/")))
    ext = os.path.splitext(full)[1].lower().lstrip(".")
    if ext not in _VIDEO_EXTS:
        return {"ok": False, "error": "只能对视频文件用 Concat 剪辑"}
    if not os.path.isfile(full):
        return {"ok": False, "error": f"找不到这个视频文件：{rel}"}
    root_abs = os.path.abspath(str(root))
    try:
        inside = os.path.commonpath([os.path.normcase(root_abs), os.path.normcase(full)]) \
            == os.path.normcase(root_abs)
    except ValueError:
        inside = False
    if not inside:
        return {"ok": False, "error": "只能对数据根里的视频使用 Concat 剪辑"}
    jid = _new_job(tool="concat", kind="video")
    _job_set(jid, node_id=str(node_id or ""))
    threading.Thread(target=_video_worker, args=(root_abs, full, jid), daemon=True).start()
    return {"ok": True, "job": _job_snap(jid)}
