"""
识图模型（角色待机「AI 识图规划」）配置与解析自测 —— 不联网、不花钱。
跑法：python -X utf8 plugin/youhui/lib/test_vision.py
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
sys.path.insert(0, os.path.join(ROOT, "src"))
sys.path.insert(0, os.path.join(ROOT, "plugin", "youhui", "lib"))

import idle_vision   # noqa: E402

FAILS: list[str] = []


def check(cond, msg):
    if not cond:
        FAILS.append(msg)


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="youhui-vision-"))
    try:
        # 1) 默认：DeepSeek，没配 key
        p = idle_vision.public_config(tmp)
        c = p["config"]
        check(c["provider"] == "deepseek" and c["base"] == "https://api.deepseek.com"
              and c["model"] == "deepseek-flash", f"默认配置不对：{c}")
        check(c["hasKey"] is False and c["configured"] is False, "默认不该有 key")
        check(p["providers"][0]["id"] == "deepseek", "tel 应列 DeepSeek")
        check(idle_vision.plan(tmp, "nope.png").get("need_config") is True, "没 key 时应提示要配置")

        # 2) 保存 key：返回/界面里绝不出现原文
        p = idle_vision.save_config(tmp, api_key="sk-test-SECRET-123")
        dump = json.dumps(p, ensure_ascii=False)
        check(p["config"]["hasKey"] is True and p["config"]["configured"] is True, "保存 key 后 hasKey 应 True")
        check("sk-test-SECRET-123" not in dump, "public_config 泄露了 key！")
        disk = json.loads((tmp / "config" / "vision.json").read_text(encoding="utf-8"))
        check(disk.get("key") == "sk-test-SECRET-123", "key 没写到本机 config/vision.json")
        check(disk.get("model") == "deepseek-flash", "默认 model 没落盘")

        # 3) 改模型但不填 key → 旧 key 保留
        p = idle_vision.save_config(tmp, model="deepseek-flash-x", base="https://api.deepseek.com/")
        c = p["config"]
        check(c["model"] == "deepseek-flash-x" and c["hasKey"] is True, f"改 model 不应丢 key：{c}")
        check(c["base"] == "https://api.deepseek.com", "base 末尾斜杠应去掉")
        disk = json.loads((tmp / "config" / "vision.json").read_text(encoding="utf-8"))
        check(disk.get("key") == "sk-test-SECRET-123", "旧 key 被抹了")

        # 4) 清除 key
        p = idle_vision.clear_key(tmp)
        check(p["config"]["hasKey"] is False, "clear_key 没清掉")

        # 5) 解析模型的回复：code fence / 前后废话 / 字符串层
        raw = '```json\n{"character":"幽灵船夫","layers":[{"name":"后披风","note":"背面"},{"name":"头部","note":"帽"}],"order_note":"从底到顶"}\n```'
        obj = idle_vision._parse_plan(raw)
        names = idle_vision._extract_names(obj)
        check(names == ["后披风", "头部"], f"解析 layers 不对：{names}")
        obj2 = idle_vision._parse_plan('这是方案：{"layers":["双腿与脚","躯干"]} 谢谢')
        check(idle_vision._extract_names(obj2) == ["双腿与脚", "躯干"], "带前后废话的 JSON 没解析出来")
        check(idle_vision._extract_names({"layers": [{"name": "a"}, {"name": "a"}, "b,c"]}) == ["a", "b c"],
              "去重/去逗号不对")
        check(idle_vision._extract_names({"layers": [{"name": f"层{i}"} for i in range(20)]}).__len__() == 10,
              "应该截到 10 层")
        check(idle_vision._parse_plan("not json") is None, "非 JSON 应返回 None")
        # 6) 规划提示词要点
        for kw in ("从底到顶", "JSON", "画面", "武器", "4-10"):
            check(kw in idle_vision.PLAN_PROMPT, f"规划提示词缺 {kw}")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    if FAILS:
        print(f"FAIL 识图模型 {len(FAILS)} 处：")
        for f in FAILS:
            print("  ✗", f)
        return 1
    print("PASS 识图模型：默认 DeepSeek/deepseek-flash / 没 key 提示配置 / 保存 key 不回显不泄露 / 改模型不丢 key / 清 key / 解析 layers（code fence·前后废话·去重·截 10 层）/ 提示词要点")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
