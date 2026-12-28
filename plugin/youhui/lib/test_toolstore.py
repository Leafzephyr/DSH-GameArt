"""第三方工具商店（PhotoCraft / Concat）自测。

不联网、不真下载、不真的启动软件：网络 / 进程 / 外部解压用 monkeypatch 截住。
跑法：python -X utf8 plugin/youhui/lib/test_toolstore.py
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
sys.path.insert(0, os.path.join(ROOT, "src"))
sys.path.insert(0, HERE)

import toolstore            # noqa: E402
import studio               # noqa: E402

FAILS: list[str] = []


def check(cond, msg):
    if not cond:
        FAILS.append(msg)


def wait_job(jid, timeout=8.0):
    t0 = time.time()
    while time.time() - t0 < timeout:
        j = toolstore.get_job("", jid).get("job")
        if j and j.get("state") != "running":
            return j
        time.sleep(0.02)
    raise RuntimeError(f"后台任务超时：{jid}")


def tool_in(root, tid):
    r = toolstore.list_tools(root)
    return next(t for t in r["tools"] if t["id"] == tid)


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="youhui-toolstore-"))
    root = str(tmp)
    outside_dir = None
    saved = {
        "_latest_tag": toolstore._latest_tag,
        "_release_assets": toolstore._release_assets,
        "_running_images": toolstore._running_images,
        "_download": toolstore._download,
        "_resolve_latest": toolstore._resolve_latest,
        "_extract_msi": toolstore._extract_msi,
        "_popen_detached": toolstore._popen_detached,
        "_build_concat_project": toolstore._build_concat_project,
        "time_sleep": time.sleep,
        "popen": subprocess.Popen,
        "run": subprocess.run,
    }
    try:
        # ---- 1. 商店基础信息：两个工具、作者 / 许可证 / 来源、默认配置 ----
        toolstore._running_images = lambda: set()
        r = toolstore.list_tools(root)
        ids = [t["id"] for t in r.get("tools") or []]
        check(r.get("ok") and ids == ["photocraft", "concat"], f"商店工具列表不对：{ids}")
        pc = r["tools"][0]
        cc = r["tools"][1]
        check("PhotoCraft" == pc["title"] and "storytold" in pc["author"]
              and "MIT" in pc["license"] and pc["repo_url"] == "https://github.com/storytold/photocraft",
              f"PhotoCraft 作者/许可证/来源不对：{pc}")
        check("Concat" == cc["title"] and "AGPL" in cc["license"]
              and cc["repo_url"] == "https://github.com/jub0t/Concat", f"Concat 作者/许可证/来源不对：{cc}")
        check("第三方" in r.get("notice", "") and "不打包" in r.get("notice", ""), "商店应注明第三方版权声明")
        check(all((not t["installed"]) and t["auto_check"] and t["check_hours"] == 24 and t["check_due"]
                  for t in r["tools"]), "空数据根：应显示未安装 + 默认自动检查")
        check(set(r.get("check_hours_options") or []) == {6, 12, 24, 72, 168}, "检查间隔选项不对")

        # ---- 2. 配置保存 / 校验 ----
        r = toolstore.save_config(root, "photocraft", auto_check=False, check_hours=12)
        check(r.get("ok") is True, f"保存配置失败：{r}")
        pc = next(t for t in r["tools"] if t["id"] == "photocraft")
        check(pc["auto_check"] is False and pc["check_hours"] == 12 and pc["check_due"] is False,
              f"配置没保存/生效：{pc}")
        check(toolstore.save_config(root, "concat", check_hours=7).get("ok") is False,
              "不支持的间隔应该被拒绝")
        check(toolstore.save_config(root, "nope", auto_check=True).get("ok") is False,
              "不存在的工具应该被拒绝")
        toolstore.save_config(root, "photocraft", auto_check=True, check_hours=24)
        check(json.loads((tmp / "config" / "tools.json").read_text(encoding="utf-8"))["tools"]["photocraft"]["check_hours"] == 24,
              "配置没有写到 config/tools.json")

        # ---- 3. 找到已装的版本（vX.Y.Z 目录）----
        old_dir = tmp / "tools" / "photocraft" / "v0.24.6"
        old_dir.mkdir(parents=True, exist_ok=True)
        (old_dir / "photocraft.exe").write_bytes(b"MZ-fake")
        (old_dir / "photocraft-cli.exe").write_bytes(b"MZ-cli")
        exe, ver = toolstore.find_exe(root, "photocraft")
        check(ver == "0.24.6" and exe.lower().endswith("photocraft.exe"), f"版本/可执行文件识别不对：{exe} {ver}")
        pc = tool_in(root, "photocraft")
        check(pc["installed"] is True and pc["installed_version"] == "0.24.6"
              and pc["update_available"] is False and pc["exe"] == exe, f"已安装状态不对：{pc}")

        # ---- 4. 检查更新（假 GitHub 响应）----
        assets_pc = [{"name": "photocraft-0.25.0-windows-x64-portable.zip",
                      "url": "https://example.invalid/pc.zip", "sha256": ""},
                     {"name": "photocraft-0.25.0-windows-arm64-portable.zip",
                      "url": "https://example.invalid/pc-arm.zip", "sha256": ""}]
        assets_cc = [{"name": "Concat-0.3.0-windows-x86_64.msi",
                      "url": "https://example.invalid/cc.msi", "sha256": ""},
                     {"name": "Concat-0.3.0-windows-x86_64-setup.exe",
                      "url": "https://example.invalid/cc-setup.exe", "sha256": ""}]
        toolstore._latest_tag = lambda repo: "v0.25.0" if repo == "storytold/photocraft" else "v0.3.0"
        toolstore._release_assets = lambda repo, tag: assets_pc if repo == "storytold/photocraft" else assets_cc
        r = toolstore.start_check(root, ["photocraft"])
        check(r.get("ok") and r["job"]["kind"] == "check", f"start_check 应立刻返回 job：{r}")
        j = wait_job(r["job"]["id"])
        check(j["state"] == "done" and "photocraft" in [x.lower() for x in j.get("message", "").split("：")[-1].split("、")],
              f"检查更新任务不对：{j}")
        pc = tool_in(root, "photocraft")
        check(pc["latest_version"] == "0.25.0" and pc["update_available"] is True,
              f"应发现新版本 0.25.0：{pc}")
        check(pc["check_due"] is False and pc["check_error"] == "", f"检查后 should 不再 due：{pc}")
        cc = tool_in(root, "concat")
        check(cc["installed"] is False, "concat 未安装")
        # 检查失败：记 check_error，不崩溃，保留之前的最新版本
        saved_tag = toolstore._latest_tag
        toolstore._latest_tag = lambda repo: (_ for _ in ()).throw(RuntimeError("网络断了（测试）"))
        r = toolstore.start_check(root, ["concat"])
        j = wait_job(r["job"]["id"])
        check(j["state"] == "error" and "网络断了" in j.get("error", ""), f"检查失败任务不对：{j}")
        cc = tool_in(root, "concat")
        check("网络断了" in cc["check_error"], f"check_error 应记录失败原因：{cc}")
        toolstore._latest_tag = saved_tag

        # ---- 5. 安装 zip：假下载 → 解压 → 新版本目录 → 清理旧版 ----
        fake_zip = tmp / "fake_pc.zip"
        with zipfile.ZipFile(fake_zip, "w") as zf:
            zf.writestr("photocraft.exe", b"MZ-new")
            zf.writestr("LICENSE-MIT", "MIT test")
        dl_calls = []

        def fake_download(url, dest, jid):
            dl_calls.append(url)
            toolstore._job_set(jid, stage="下载中（测试）", percent=50.0)
            shutil.copyfile(fake_zip, dest)

        toolstore._download = fake_download
        r = toolstore.start_install(root, "photocraft")
        check(r.get("ok") is True, f"start_install 失败：{r}")
        j = wait_job(r["job"]["id"])
        check(j["state"] == "done" and j["version"] == "0.25.0", f"安装任务不对：{j}")
        new_exe = tmp / "tools" / "photocraft" / "v0.25.0" / "photocraft.exe"
        check(new_exe.is_file() and new_exe.read_bytes() == b"MZ-new", "新版本 exe 没解压到 v0.25.0")
        check(not old_dir.exists(), "更新成功后应清理旧版本目录")
        check(len(dl_calls) == 1 and dl_calls[0].endswith("pc.zip"), f"应下载 Windows x64 zip：{dl_calls}")
        pc = tool_in(root, "photocraft")
        check(pc["installed_version"] == "0.25.0" and pc["update_available"] is False,
              f"更新后状态不对：{pc}")
        # 已是最新 → 不再下载
        r = toolstore.start_install(root, "photocraft")
        j = wait_job(r["job"]["id"])
        check(j["state"] == "done" and "已是最新" in j.get("message", "") and len(dl_calls) == 1,
              f"已是最新时不应重复下载：{j}")

        # ---- 6. SHA-256 对不上 → 失败且不留下安装 ----
        bad_zip = tmp / "bad_pc.zip"
        with zipfile.ZipFile(bad_zip, "w") as zf:
            zf.writestr("photocraft.exe", b"MZ-bad")

        def bad_download(url, dest, jid):
            shutil.copyfile(bad_zip, dest)

        toolstore._download = bad_download
        saved_resolve = toolstore._resolve_latest
        toolstore._resolve_latest = lambda tool: (
            "0.26.0",
            {"name": "photocraft-0.26.0-windows-x64-portable.zip",
             "url": "https://example.invalid/pc026.zip", "sha256": "0" * 64},
        ) if tool["id"] == "photocraft" else saved_resolve(tool)
        r = toolstore.start_install(root, "photocraft")
        j = wait_job(r["job"]["id"])
        check(j["state"] == "error" and "SHA-256" in j.get("error", ""), f"哈希不符应失败：{j}")
        check(not (tmp / "tools" / "photocraft" / "v0.26.0").exists(), "哈希不符不应解压安装")
        check(tool_in(root, "photocraft")["installed_version"] == "0.25.0", "失败不应动已装的 0.25.0")
        toolstore._resolve_latest = saved_resolve

        # ---- 7. Concat msi 路径：假的 MSI 解压结果（PFiles64/Concat/concat.exe）----
        fake_msi = tmp / "fake_cc.msi"
        fake_msi.write_bytes(b"MSI-fake")

        def fake_dl_msi(url, dest, jid):
            shutil.copyfile(fake_msi, dest)

        def fake_extract_msi(archive, dest):
            d = Path(dest) / "PFiles64" / "Concat"
            d.mkdir(parents=True, exist_ok=True)
            (d / "concat.exe").write_bytes(b"MZ-concat")
            (d / "LICENSE").write_text("AGPL", encoding="utf-8")

        toolstore._download = fake_dl_msi
        toolstore._extract_msi = fake_extract_msi
        r = toolstore.start_install(root, "concat")
        j = wait_job(r["job"]["id"])
        check(j["state"] == "done" and j["version"] == "0.3.0", f"Concat 安装任务不对：{j}")
        cc_exe = tmp / "tools" / "concat" / "v0.3.0" / "PFiles64" / "Concat" / "concat.exe"
        check(cc_exe.is_file(), "Concat MSI 解压后的 exe 应保留在 v0.3.0 下")
        cc = tool_in(root, "concat")
        check(cc["installed"] is True and cc["installed_version"] == "0.3.0"
              and cc["update_available"] is False, f"Concat 安装后状态不对：{cc}")

        # ---- 8. 启动 / 已运行 / 礼貌关闭 ----
        class FakeProc:
            pid = 4242

        launched = []
        toolstore.subprocess.Popen = lambda *a, **k: (launched.append(a[0]), FakeProc())[1]
        r = toolstore.launch(root, "concat")
        check(r.get("ok") and r.get("pid") == 4242 and launched and launched[0][0] == str(cc_exe),
              f"启动 Concat 不对：{r} {launched}")
        toolstore._running_images = lambda: {"concat.exe"}
        r = toolstore.launch(root, "concat")
        check(r.get("ok") and r.get("already") is True and len(launched) == 1, f"已运行时不重复启动：{r}")
        seq = [{"concat.exe"}, {"concat.exe"}, set()]

        def fake_running():
            return seq.pop(0) if seq else set()

        toolstore._running_images = fake_running
        killed = []
        toolstore.subprocess.run = lambda *a, **k: (killed.append(a[0]), type("R", (), {"returncode": 0})())[1]
        time.sleep = lambda s: None
        r = toolstore.close(root, "concat")
        check(r.get("ok") and r.get("closed") and killed and killed[0][:2] == ["taskkill", "/IM"]
              and killed[0][2].lower() == "concat.exe", f"关闭 Concat 不对：{r} {killed}")
        # 没在运行
        toolstore._running_images = lambda: set()
        r = toolstore.close(root, "concat")
        check(r.get("ok") and r.get("running") is False, f"未运行时应直接返回：{r}")
        # 还有未保存提示：3 秒内没退出 → 报错但不强杀（命令里不应有 /F）
        toolstore._running_images = lambda: {"concat.exe"}
        killed.clear()
        r = toolstore.close(root, "concat")
        check(r.get("ok") is False and r.get("running") is True and "未保存" in r.get("error", ""),
              f"关不掉时应提示未保存：{r}")
        check(killed and "/F" not in killed[0], "关不掉时绝不能强杀（不应带 /F）")

        # 恢复真实函数，稍后测下载器
        toolstore.subprocess.Popen = saved["popen"]
        toolstore.subprocess.run = saved["run"]
        time.sleep = saved["time_sleep"]
        toolstore._download = saved["_download"]
        toolstore._resolve_latest = saved["_resolve_latest"]
        toolstore._extract_msi = saved["_extract_msi"]

        # ---- 9. 分段下载 + 回退单流（本机临时 HTTP 服务，不联网）----
        blob = bytes((i * 37 + 11) % 251 for i in range(2 * 1024 * 1024 + 123))

        class RangeHandler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_HEAD(self):
                self.send_response(200)
                self.send_header("Content-Length", str(len(blob)))
                self.send_header("Accept-Ranges", "bytes")
                self.end_headers()

            def do_GET(self):
                rng = self.headers.get("Range")
                if rng and rng.startswith("bytes="):
                    a, b = rng[6:].split("-", 1)
                    a, b = int(a), min(int(b), len(blob) - 1)
                    part = blob[a:b + 1]
                    self.send_response(206)
                    self.send_header("Content-Range", f"bytes {a}-{b}/{len(blob)}")
                    self.send_header("Content-Length", str(len(part)))
                    self.end_headers()
                    self.wfile.write(part)
                else:
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(blob)))
                    self.end_headers()
                    self.wfile.write(blob)

        class NoRangeHandler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_HEAD(self):
                self.send_response(200)
                self.send_header("Content-Length", str(len(blob)))
                self.end_headers()

            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Length", str(len(blob)))
                self.end_headers()
                self.wfile.write(blob)

        old_chunk = toolstore._CHUNK_BYTES
        toolstore._CHUNK_BYTES = 1024 * 1024
        try:
            for handler, label, expect_percent in ((RangeHandler, "分段", 97.0), (NoRangeHandler, "单流回退", 97.0)):
                srv = ThreadingHTTPServer(("127.0.0.1", 0), handler)
                thr = threading.Thread(target=srv.serve_forever, daemon=True)
                thr.start()
                try:
                    jid = toolstore._new_job(tool="photocraft", kind="test")
                    out = str(tmp / f"dl-{label}.bin")
                    toolstore._download(f"http://127.0.0.1:{srv.server_port}/blob", out, jid)
                    got = Path(out).read_bytes()
                    check(got == blob and hashlib.sha256(got).hexdigest() == hashlib.sha256(blob).hexdigest(),
                          f"{label}下载内容不对")
                    job = toolstore.get_job("", jid)["job"]
                    check(job["percent"] == expect_percent, f"{label}下载进度不对：{job}")
                finally:
                    srv.shutdown()
                    srv.server_close()
        finally:
            toolstore._CHUNK_BYTES = old_chunk

        # ---- 10. 双击视频 → 在 Concat 建工程 / 复用工程 / 失败兜底 ----
        no_root = tmp / "no-tools"
        (no_root / "assets" / "library").mkdir(parents=True, exist_ok=True)
        (no_root / "assets" / "library" / "a.mp4").write_bytes(b"fake-mp4")
        nv = toolstore.start_video_edit(str(no_root), "assets/library/a.mp4", "n1")
        check(nv.get("ok") is False and nv.get("not_installed") is True and nv.get("tool") == "concat",
              f"没装 Concat 时应返回 not_installed（前端好提示安装）：{nv}")
        video_dir = tmp / "assets" / "library"
        video_dir.mkdir(parents=True, exist_ok=True)
        (video_dir / "clip.mp4").write_bytes(b"fake-clip")
        (video_dir / "note.txt").write_text("x", encoding="utf-8")
        bad = toolstore.start_video_edit(root, "assets/library/note.txt", "n2")
        check(bad.get("ok") is False and "视频" in bad.get("error", ""), f"非视频应拒绝：{bad}")
        outside_dir = Path(tempfile.mkdtemp(prefix="youhui-outside-"))
        outside = outside_dir / "outside.mp4"
        outside.write_bytes(b"x")
        bad2 = toolstore.start_video_edit(root, str(outside), "n3")
        check(bad2.get("ok") is False and "数据根" in bad2.get("error", ""), f"数据根外的文件应拒绝：{bad2}")
        real_popen = toolstore._popen_detached
        real_build = toolstore._build_concat_project
        popens = []
        builds = []

        class FakeProc2:
            pid = 777

        def fake_popen(args, cwd=None):
            popens.append(list(args))
            return FakeProc2()

        def fake_build(exe, root_abs, projects_root, proj_name, proj_dir, full, jid=""):
            builds.append((proj_dir, full))
            os.makedirs(proj_dir, exist_ok=True)
            (Path(proj_dir) / "project.concat").write_text("{}", encoding="utf-8")

        toolstore._popen_detached = fake_popen
        toolstore._build_concat_project = fake_build
        r = toolstore.start_video_edit(root, "assets/library/clip.mp4", "n4")
        check(r.get("ok") is True and r.get("job", {}).get("kind") == "video"
              and r.get("job", {}).get("node_id") == "n4", f"videoEdit 应返回后台 job：{r}")
        j = wait_job(r["job"]["id"])
        proj1 = tmp / "data" / "concat_projects"
        folders = [p for p in proj1.iterdir() if p.is_dir()] if proj1.is_dir() else []
        check(j["state"] == "done" and j.get("fallback") is False and j.get("reused") is False
              and "建好工程并导入视频" in j.get("message", ""), f"视频工程任务不对：{j}")
        check(len(builds) == 1 and builds[0][1].endswith("clip.mp4")
              and (Path(builds[0][0]) / "project.concat").is_file(), f"应建工程并导入视频：{builds}")
        check(len(popens) == 1 and popens[0][-2:] == ["--project", str(builds[0][0])],
              f"应带 --project 打开 Concat：{popens}")
        # 再双击同一个视频 → 复用已有工程，不再重建
        r = toolstore.start_video_edit(root, "assets/library/clip.mp4", "n4")
        j = wait_job(r["job"]["id"])
        check(j["state"] == "done" and j.get("reused") is True and len(builds) == 1,
              f"同一个视频第二次应复用工程：{j} builds={len(builds)}")
        # 自动建工程失败 → 兜底打开 Concat 主界面并提示手动拖入
        (video_dir / "clip2.mp4").write_bytes(b"fake-clip2")

        bad_dirs = []

        def bad_build(exe, root_abs, projects_root, proj_name, proj_dir, full, jid=""):
            bad_dirs.append(proj_dir)
            os.makedirs(proj_dir, exist_ok=True)
            raise RuntimeError("boom")

        toolstore._build_concat_project = bad_build
        popens.clear()
        r = toolstore.start_video_edit(root, "assets/library/clip2.mp4", "n5")
        j = wait_job(r["job"]["id"])
        check(j["state"] == "done" and j.get("fallback") is True and "boom" in j.get("message", "")
              and "手动把视频拖进去" in j.get("message", ""), f"失败兜底不对：{j}")
        check(len(popens) == 1 and popens[0][-1].endswith("concat.exe") and "--project" not in popens[0],
              f"兜底应打开 Concat 主界面：{popens}")
        check(bad_dirs and not Path(bad_dirs[0]).exists(), "兜底后应清理失败的半成品工程目录")
        toolstore._popen_detached = real_popen
        toolstore._build_concat_project = real_build

        # ---- 11. studio 已注册这些 ops，dispatch 可调到 ----
        for op in ("toolList", "toolCheck", "toolInstall", "toolUpdate", "toolJob",
                   "toolConfigSave", "toolLaunch", "toolClose", "toolOpenDir", "videoEdit"):
            check(op in studio.OPS, f"studio.OPS 缺少 {op}")
        r = studio.dispatch({"project_root": root, "op": "toolList"})
        check(r.get("ok") and len(r.get("tools") or []) == 2, f"dispatch toolList 失败：{r}")
        r = studio.dispatch({"project_root": root, "op": "toolConfigSave",
                             "id": "concat", "autoCheck": True, "checkHours": 6})
        cc2 = next(t for t in r["tools"] if t["id"] == "concat")
        check(r.get("ok") and cc2["check_hours"] == 6, f"dispatch toolConfigSave 驼峰参数不对：{r}")
        # pack_npm 要把 toolstore.py 带进 npm 包
        pack = Path(ROOT, "tools", "pack_npm.py").read_text(encoding="utf-8")
        check('"toolstore.py"' in pack, "tools/pack_npm.py 的 PY_MODULES 没带上 toolstore.py")
    except Exception as e:                                      # noqa: BLE001
        import traceback
        FAILS.append(f"异常：{type(e).__name__}: {e}\n{traceback.format_exc()[-800:]}")
    finally:
        toolstore._latest_tag = saved["_latest_tag"]
        toolstore._release_assets = saved["_release_assets"]
        toolstore._running_images = saved["_running_images"]
        toolstore._download = saved["_download"]
        toolstore._resolve_latest = saved["_resolve_latest"]
        toolstore._extract_msi = saved["_extract_msi"]
        toolstore._popen_detached = saved["_popen_detached"]
        toolstore._build_concat_project = saved["_build_concat_project"]
        time.sleep = saved["time_sleep"]
        subprocess.Popen = saved["popen"]
        subprocess.run = saved["run"]
        shutil.rmtree(tmp, ignore_errors=True)
        if outside_dir is not None:
            shutil.rmtree(outside_dir, ignore_errors=True)

    if FAILS:
        print(f"FAIL 第三方工具商店 {len(FAILS)} 处：")
        for f in FAILS:
            print("  ✗", f)
        return 1
    print("PASS 第三方工具商店：配置 / 版本识别 / 检查更新 / zip+MSI 安装 / SHA-256 / "
          "启动关闭（不强杀）/ 分段下载回退 / 视频→Concat 工程 / ops 注册")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
