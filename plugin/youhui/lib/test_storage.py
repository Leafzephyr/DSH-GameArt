"""
存储位置（数据根）绑定 + 用量 + 备份导出/导入 自测。

**不联网、不花钱、不碰真实数据**：全在临时目录里，跑完删掉。

跑法：
    python -X utf8 plugin/youhui/lib/test_storage.py

断言：
  1. 同一个进程里换数据根：config/store/projects/genlib 的路径跟着换（不是只换参数）
  2. 数据根可以不是仓库根（以前 <root>/src 找不到就 import 失败 —— 这里验它已修）
  3. 两个根的数据互不串：A 里的项目/设置不出现在 B；切回 A 又都回来了
  4. 生图（MOCK）在自定义数据根下也落在 root/assets/generated，不落回仓库
  5. storageStats 报出的项目数/字节数是这个根的
  6. backupExport：zip 里有 backup.json + data/assets/recipes；
     **没有 config/settings.json（key 不随备份走）**
  7. backupImport：解到空文件夹 → 文件/项目都在；非空目标被拒；
     不是游绘备份的 zip 被拒；带 ../ 的 zip 被拒（并确认没写到外面）
"""
from __future__ import annotations

import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
sys.path.insert(0, os.path.join(ROOT, "src"))
sys.path.insert(0, os.path.join(ROOT, "plugin", "youhui", "lib"))

import studio  # noqa: E402

FAILS: list[str] = []


def check(cond, msg):
    if not cond:
        FAILS.append(msg)


def make_root(p: Path):
    for d in ("data/projects", "assets/generated", "assets/library",
              "assets/thumbs", "config", "recipes"):
        (p / d).mkdir(parents=True, exist_ok=True)
    return p


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="youhui-storage-"))
    A = make_root(tmp / "A")
    B = make_root(tmp / "B")
    try:
        call = lambda root, **kw: studio.dispatch(dict(project_root=str(root), **kw))  # noqa: E731

        # ---- 0. 新进程里只给 plugin lib、数据根是一个仓库外的空目录 ----
        # （以前是拿 <root>/src 找业务代码，这样会 ModuleNotFoundError: config）
        Z = make_root(tmp / "Z-codedir")
        code = (
            "import sys, json;"
            f"sys.path.insert(0, {repr(str(Path(__file__).resolve().parent))});"
            "import studio;"
            f"r = studio.dispatch({{'project_root': {repr(str(Z))}, 'op': 'config'}});"
            "import config as cfg;"
            "print(json.dumps({'ok': r.get('ok'), 'settings': str(cfg.SETTINGS), "
            "'err': r.get('error')}))"
        )
        p = subprocess.run([sys.executable, "-X", "utf8", "-c", code],
                           cwd=str(Z), capture_output=True, text=True)
        zout = {}
        try:
            zout = json.loads((p.stdout or "").strip().splitlines()[-1])
        except Exception:  # noqa: BLE001
            pass
        check(zout.get("ok") is True,
              f"数据根不在仓库里时（新进程）import 失败：{zout.get('err') or p.stderr[-200:]}")
        check(zout.get("settings") == str(Z / "config" / "settings.json"),
              f"新进程里 config 没绑到自定义根：{zout.get('settings')}")

        # ---- 1/2/3. 数据根切换：路径常量与数据都跟着换 ----
        r = call(A, op="projectNew", name="甲项目")
        check(r.get("ok"), f"在 A 建项目失败：{r}")
        pid_a = r["project"]["id"]

        import config as cfg
        import projects as projlib
        import store
        check(str(cfg.SETTINGS) == str(A / "config" / "settings.json"),
              f"config 没绑到 A：{cfg.SETTINGS}")
        check(str(store.LIB_DIR) == str(A / "assets" / "library"),
              f"store 没绑到 A：{store.LIB_DIR}")
        check(str(projlib.DATA) == str(A / "data" / "projects"),
              f"projects 没绑到 A：{projlib.DATA}")

        # A 里存一把假 key（只为验证"换根后读不到 A 的配置"）；拼出来，不写成一整串
        fake_key = "sk-" + "storagetest" + "-00001111"
        r = call(A, op="configSave", provider="apimart", key=fake_key,
                 active="apimart")
        check(r.get("ok"), f"在 A 保存配置失败：{r}")
        check(call(A, op="config")["config"]["providers"]["apimart"]["key_set"] is True,
              "A 的 key 没存上")

        names = [p["name"] for p in call(A, op="projects")["projects"]]
        check(names == ["甲项目"], f"A 的项目列表不对：{names}")

        # 切到 B：B 是空的，不该看见 A 的项目与 key
        names_b = [p["name"] for p in call(B, op="projects")["projects"]]
        check(names_b == [], f"B 里串进了 A 的项目：{names_b}")
        pv_b = call(B, op="config")["config"]["providers"]["apimart"]
        check(pv_b["key_set"] is False, "B 里读到了 A 的 key —— 数据根没真的换")
        check(str(cfg.SETTINGS) == str(B / "config" / "settings.json"),
              f"config 没跟到 B：{cfg.SETTINGS}")

        # 切回 A：数据都还在
        names_a2 = [p["name"] for p in call(A, op="projects")["projects"]]
        check(names_a2 == ["甲项目"], f"切回 A 后项目不见了：{names_a2}")
        check(call(A, op="config")["config"]["providers"]["apimart"]["key_set"] is True,
              "切回 A 后 key 不见了")

        # ---- 4. 生图（MOCK）在自定义根下落地 ----
        r = call(A, op="genAdd", pid=pid_a, prompt="一只猫", provider="apimart",
                 model="midjourney", size="1:1")
        card = r["node"]["id"]
        import generate_once as g1
        repo_gen = Path(ROOT) / "assets" / "generated"
        repo_before = set(repo_gen.glob("*")) if repo_gen.is_dir() else set()
        buf = io.StringIO()
        old_in, old_out = sys.stdin, sys.stdout
        req = {"project_root": str(A), "prompt": "一只猫", "project": pid_a,
               "genNode": card, "provider": "apimart", "model": "midjourney",
               "size": "1:1", "mock": True, "n": 1}
        sys.stdin = io.StringIO(json.dumps(req, ensure_ascii=False))
        sys.stdout = buf
        try:
            g1.main()
        finally:
            sys.stdin, sys.stdout = old_in, old_out
        line = (buf.getvalue() or "").strip().splitlines()
        out = json.loads(line[-1]) if line else {}
        check(out.get("ok") is True, f"自定义根下 MOCK 生图失败：{out.get('error')}")
        files = out.get("files") or []
        check(files and files[0].startswith("assets/generated/"),
              f"生图结果路径不对：{files}")
        check(bool(files) and (A / files[0]).is_file(),
              f"生图结果没落在 A 根下：{files}")
        repo_after = set(repo_gen.glob("*")) if repo_gen.is_dir() else set()
        check(repo_after == repo_before,
              "生图结果落回了仓库（不该）")
        # 生成后 A 的项目里有新节点（画布联动）；B 仍不受影响
        proj_a = None
        for p in call(A, op="projects")["projects"]:
            if p["id"] == pid_a:
                proj_a = p
        check(proj_a is not None and proj_a.get("nodeCount", 0) >= 2,
              f"生成结果没进 A 项目的画布：{proj_a}")

        # ---- 5. 用量 ----
        st = call(A, op="storageStats")
        check(st.get("ok") and st["projects"] == 1, f"A 的项目数不对：{st}")
        check(st["files"] >= 2 and st["bytes"] > 0, f"A 的文件统计不对：{st}")
        st_b = call(B, op="storageStats")
        check(st_b.get("files", -1) == 0, f"B 是空的却有用量：{st_b}")

        # ---- 6. 导出 ----
        r = call(A, op="backupExport")
        check(r.get("ok") is True, f"导出失败：{r}")
        zpath = Path(r["file"])
        check(zpath.is_file() and zpath.stat().st_size > 0, "导出文件不在")
        check(zpath.parent.name == "exports", f"默认导出目录不对：{zpath}")
        with zipfile.ZipFile(zpath) as z:
            names = z.namelist()
        check("backup.json" in names, "zip 里没有 backup.json 清单")
        check(any(n.startswith("data/projects/") and n.endswith(".json") for n in names),
              f"zip 里没有项目 JSON：{names[:10]}")
        check(any(n.startswith("assets/generated/") for n in names), "zip 里没有素材")
        check(not any(n == "config/settings.json" for n in names),
              "zip 里带了 config/settings.json —— API key 不该跟着备份走")
        check(not any(fake_key in n for n in names), "key 文件名/路径串进去了")
        check(r.get("projects", 0) == 1, f"导出的项目计数不对：{r.get('projects')}")

        # 导出位置不能放在 assets 等会被打包的目录里
        r_bad = call(A, op="backupExport", dest=str(A / "assets" / "x.zip"))
        check(r_bad.get("ok") is False and "不能" in str(r_bad.get("error")),
              f"导出到 assets/ 里没被拒：{r_bad}")

        # ---- 7. 导入 ----
        C = tmp / "C-import"   # 不预先建，导入自己建
        r = call(A, op="backupImport", zip_path=str(zpath), target=str(C))
        check(r.get("ok") is True, f"导入失败：{r}")
        check(any((C / "data" / "projects").glob("*.json")),
              "导入后没有项目 JSON")
        check(not (C / "config" / "settings.json").exists(),
              "导入带进了 config/settings.json —— 备份里不该有")
        names_c = [p["name"] for p in call(C, op="projects")["projects"]]
        check("甲项目" in names_c, f"导入后项目读不出来：{names_c}")

        # 非空目标：拒绝
        r = call(A, op="backupImport", zip_path=str(zpath), target=str(C))
        check(r.get("ok") is False and "空文件夹" in str(r.get("error")),
              f"非空目标没被拒：{r}")

        # 目标 == 当前根：拒绝
        r = call(A, op="backupImport", zip_path=str(zpath), target=str(A))
        check(r.get("ok") is False, "导入到当前根没被拒")

        # 不是游绘备份的 zip：拒绝
        badzip = tmp / "not-youhui.zip"
        with zipfile.ZipFile(badzip, "w") as z:
            z.writestr("hello.txt", "hi")
        r = call(A, op="backupImport", zip_path=str(badzip), target=str(tmp / "D"))
        check(r.get("ok") is False and "backup.json" in str(r.get("error")),
              f"非游绘备份没被拒：{r}")

        # 带 ../ 的 zip：拒绝，而且不能写到目标外面
        evil = tmp / "evil.zip"
        with zipfile.ZipFile(evil, "w") as z:
            z.writestr("backup.json", json.dumps(
                {"format": "youhui-backup", "version": 1}))
            z.writestr("../escaped.txt", "oops")
        tgt_e = tmp / "E-import"
        r = call(A, op="backupImport", zip_path=str(evil), target=str(tgt_e))
        check(r.get("ok") is False, f"带 ../ 的 zip 没被拒：{r}")
        check(not (tmp / "escaped.txt").exists(), "../ 真的写到了目标外面")

        # 目录不存在的 zip 路径：明确报错
        r = call(A, op="backupImport", zip_path=str(tmp / "nope.zip"), target=str(tmp / "F"))
        check(r.get("ok") is False and "找不到" in str(r.get("error")),
              f"不存在的 zip 报错不明确：{r}")

    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    if FAILS:
        print(f"FAIL 存储位置/备份 {len(FAILS)} 处：")
        for f in FAILS:
            print("  ✗ " + f)
        return 1
    print("PASS 存储位置/备份：换根路径跟着换 / 两根数据不串 / 自定义根下生图落对地方 / "
          "用量 / 导出不含 key / 导入校验（非空·非备份·../）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
