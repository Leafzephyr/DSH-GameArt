#!/usr/bin/env python3
"""
配方运行器 —— 最小可用版（v0）

一个配方 = 一个 YAML 文件。它能：
  1. 被任何人读懂
  2. 被改（forked_from 继承，只改想改的）
  3. 一键跑（选预设 → 填槽 → 出完整提示词 + 参数）
  4. 自动产出「档案」（跑过什么，一字不落）

用法：
    python src/recipe.py                          # 列出所有配方
    python src/recipe.py example-hero --all      # 渲染全部预设
    python src/recipe.py example-hero -p 示例角色A   # 渲染一个预设
    python src/recipe.py --verify                 # 跟原始提示词对账
"""

from __future__ import annotations

import argparse
import re
import sys
from copy import deepcopy
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
RECIPE_DIR = ROOT / "recipes"

SLOT_RE = re.compile(r"\{([a-z][a-z0-9_]*)\}")


# ----------------------------------------------------------------------
# 加载
# ----------------------------------------------------------------------
# 这些键「整体替换」，不做深合并。
#
# 规则：结构可以继承，内容不能继承。
#   slots    —— 是结构，继承
#   prompt   —— 是字符串，天然替换
#   presets  —— 是内容。预设是写给某一种风格的具体词，
#               风格一换，旧预设就全是废话（甚至会拼出「幽灵船夫站在赛博贫民窟」这种怪东西）
#   refs     —— 同理，情绪板是风格专属的
REPLACE_WHOLE = {"presets", "refs"}


def deep_merge(base: dict, overlay: dict) -> dict:
    """覆盖式合并：overlay 里有的盖掉，没有的继承。"""
    out = deepcopy(base)
    for k, v in overlay.items():
        if k in REPLACE_WHOLE:
            out[k] = deepcopy(v)
        elif k in out and isinstance(out[k], dict) and isinstance(v, dict):
            out[k] = deep_merge(out[k], v)
        else:
            out[k] = deepcopy(v)
    return out


def load_recipe(path: Path) -> dict:
    """读一个配方，若声明了 forked_from 就先加载底座再合并。"""
    raw = yaml.safe_load(path.read_text(encoding="utf-8"))

    base_id = raw.get("forked_from")
    if base_id:
        base_path = RECIPE_DIR / f"{base_id}.yaml"
        if not base_path.exists():
            raise SystemExit(f"找不到底座配方：{base_path}")
        return deep_merge(load_recipe(base_path), raw)

    return raw


def all_recipes() -> dict[str, Path]:
    return {p.stem: p for p in sorted(RECIPE_DIR.glob("*.yaml"))}


# ----------------------------------------------------------------------
# 渲染
# ----------------------------------------------------------------------
def normalize(text: str) -> str:
    """清理空槽造成的标点垃圾。"""
    text = re.sub(r"\s+", " ", text)              # 连续空白
    text = re.sub(r"\s+([.,;:])", r"\1", text)    # 标点前空格
    text = re.sub(r"\.\s*\.", ".", text)          # 双句点
    text = re.sub(r"\.\s*,", ",", text)
    text = re.sub(r",\s*\.", ".", text)
    return text.strip()


def render_prompt(recipe: dict, preset_name: str) -> str:
    preset = recipe.get("presets", {}).get(preset_name)
    if preset is None:
        raise SystemExit(f"没有这个预设：{preset_name}")

    used: set[str] = set()

    def sub(m: re.Match) -> str:
        key = m.group(1)
        value = preset.get(key)
        if value is None:
            raise SystemExit(
                f"预设「{preset_name}」缺槽位：{key}\n"
                f"  这个配方需要：{', '.join(sorted(recipe.get('slots', {})))}\n"
                f"  这个预设有：  {', '.join(sorted(preset))}"
            )
        used.add(key)
        return str(value)

    prompt = normalize(SLOT_RE.sub(sub, recipe["prompt"]))

    declared = set(recipe.get("slots", {}))
    unused = declared - used
    if unused:
        print(f"  ⚠ 槽位 {sorted(unused)} 已声明但模板没用到", file=sys.stderr)

    return prompt


def render_model_cli(recipe: dict) -> str:
    model = recipe.get("model", {})
    cli = model.get("cli", "")
    params = model.get("params", {}) or {}
    try:
        return normalize(cli.format(**params))
    except KeyError as e:
        raise SystemExit(f"model.cli 引用了不存在的参数：{e}") from None


# ----------------------------------------------------------------------
# 输出
# ----------------------------------------------------------------------
def show(recipe_path: Path, preset_name: str | None) -> None:
    recipe = load_recipe(recipe_path)
    presets = recipe.get("presets", {})
    names = [preset_name] if preset_name else sorted(presets)

    print("=" * 72)
    print(f"{recipe['name']}   v{recipe.get('version', '?')}   by {recipe.get('author', '?')}")
    if recipe.get("forked_from"):
        print(f"底座：{recipe['forked_from']}（继承后覆盖）")
    print("=" * 72)

    for name in names:
        print(f"\n── 预设：{name} " + "─" * 40)
        prompt = render_prompt(recipe, name)
        params = render_model_cli(recipe)
        print(f"\n提示词（{len(prompt)} 字符）：\n")
        print(f"  {prompt}")
        if params:
            print(f"\n参数：{params}")
        print(
            f"\n档案：配方={recipe['id']} v{recipe.get('version')} | "
            f"预设={name} | 模型={recipe.get('model', {}).get('name')} | "
            f"槽位={len(recipe.get('slots', {}))} 个"
        )


def list_recipes() -> None:
    recipes = all_recipes()
    print(f"配方目录：{RECIPE_DIR}\n")
    for stem, path in recipes.items():
        try:
            r = load_recipe(path)
        except SystemExit:
            print(f"  {stem:28} (读不了)")
            continue
        fork = f"  ← 继承自 {r['forked_from']}" if r.get("forked_from") else ""
        presets = len(r.get("presets", {}))
        print(f"  {stem:28} v{r.get('version', '?'):<3} {presets} 个预设   {r.get('name', '')}{fork}")


# ----------------------------------------------------------------------
# 对账：渲染结果 vs 原始手写提示词
# ----------------------------------------------------------------------
def verify(recipe_id: str = "example-hero") -> int:
    originals_path = ROOT / "tests" / "originals.yaml"
    if not originals_path.exists():
        print(f"没有对账文件：{originals_path}", file=sys.stderr)
        return 1

    originals = yaml.safe_load(originals_path.read_text(encoding="utf-8"))
    recipe = load_recipe(RECIPE_DIR / f"{recipe_id}.yaml")

    print("=" * 72)
    print(f"对账：配方渲染结果  vs  飞书原文手写提示词")
    print("=" * 72)

    exact = same = differ = 0
    for name, original in originals.items():
        if name not in recipe.get("presets", {}):
            print(f"\n── {name}：配方里没有这个预设，跳过")
            continue
        rendered = render_prompt(recipe, name)
        original = normalize(original)

        if rendered == original:
            exact += 1
            print(f"\n✓ {name}：完全一致")
            continue

        # 找第一处分歧
        i = next((k for k in range(min(len(rendered), len(original)))
                  if rendered[k] != original[k]), min(len(rendered), len(original)))
        if abs(len(rendered) - len(original)) < 40:
            same += 1
            tag = "≈"
        else:
            differ += 1
            tag = "✗"
        print(f"\n{tag} {name}：从第 {i} 个字符开始不同")
        print(f"    原：…{original[max(0,i-40):i+90]}…")
        print(f"    渲：…{rendered[max(0,i-40):i+90]}…")

    print("\n" + "=" * 72)
    print(f"完全一致 {exact} | 措辞有出入 {same} | 结构不同 {differ}")
    print("说明：「措辞有出入」正是手写模板的漂移——每次重打，必然会改几个词。")
    print("      配方锁死这部分，漂移就消失了。")
    return 0


# ----------------------------------------------------------------------
def main() -> int:
    ap = argparse.ArgumentParser(description="配方运行器")
    ap.add_argument("recipe", nargs="?", help="配方 id（不带 .yaml）")
    ap.add_argument("-p", "--preset", help="只渲染一个预设")
    ap.add_argument("-a", "--all", action="store_true", help="渲染全部预设")
    ap.add_argument("--verify", action="store_true", help="跟原始提示词对账")
    ap.add_argument("--list", action="store_true", help="列出所有配方")
    args = ap.parse_args()

    if args.verify:
        return verify()
    if not args.recipe or args.list:
        list_recipes()
        return 0

    path = RECIPE_DIR / f"{args.recipe}.yaml"
    if not path.exists():
        print(f"没有这个配方：{path}", file=sys.stderr)
        print(f"已有的：{', '.join(all_recipes())}", file=sys.stderr)
        return 1

    show(path, None if args.all else args.preset)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
