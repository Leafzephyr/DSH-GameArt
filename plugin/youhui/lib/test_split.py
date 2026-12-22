"""
拆图核心自测（不联网、不花钱、不碰用户项目）。

跑法：
    python -X utf8 plugin/youhui/lib/test_split.py

它做两件事：
  1. 造一张合成的"设定稿"（白底 + 3 个角色 + 底部一条标签带）
  2. 断言拆出 3 块、底部对齐一致、底部标签带没被当成角色
"""
from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))   # lib → youhui → plugin → 仓库根
sys.path.insert(0, os.path.join(ROOT, "src"))

import split as splitlib  # noqa: E402


def make_sheet(w=1200, h=600):
    from PIL import Image, ImageDraw
    im = Image.new("RGB", (w, h), (255, 255, 255))
    d = ImageDraw.Draw(im)
    # 3 个"角色"：躯干窄、脚在下方 —— 夸张比例（头大身小）
    for i, cx in enumerate((200, 600, 1000)):
        d.ellipse([cx - 70, 120, cx + 70, 260], fill=(40 + i * 60, 60, 90))     # 头
        d.rectangle([cx - 26, 260, cx + 26, 470], fill=(30, 40 + i * 50, 70))  # 身
        d.rectangle([cx - 34, 470, cx + 34, 500], fill=(20, 20, 20))           # 脚
    # 底部标签带（应被 find_band 排除）
    d.rectangle([150, 560, 1050, 585], fill=(120, 120, 120))
    return im


def main() -> int:
    fails = []

    im = make_sheet()
    y0, y1 = splitlib.find_band(im)
    if y1 >= 550:
        fails.append(f"find_band 没排除底部标签带：y1={y1}")
    if y0 > 130 or y1 < 490:
        fails.append(f"find_band 角色区不对：{y0}..{y1}")

    r = splitlib.split_pieces(im, skip=0, want_total=3)
    if not r.get("ok"):
        fails.append(f"split_pieces 失败：{r}")
    else:
        n = len(r.get("pieces") or [])
        if n != 3:
            fails.append(f"应该拆 3 块，实际 {n}")
        cw, ch = r.get("canvas")
        for p in r.get("pieces") or []:
            if p["image"].size != (cw, ch):
                fails.append(f"第 {p['index']} 块尺寸不统一：{p['image'].size} != {(cw, ch)}")

    # skip：跳过第 0 个（设定稿里常是参照角色）
    r2 = splitlib.split_pieces(im, skip=1, want_total=3)
    if r2.get("ok") and len(r2.get("pieces") or []) != 2:
        fails.append(f"skip=1 应该剩 2 块，实际 {len(r2.get('pieces') or [])}")

    # 空白图：不该炸，应该明确失败
    from PIL import Image
    r3 = splitlib.split_pieces(Image.new("RGB", (400, 400), (255, 255, 255)))
    if r3.get("ok"):
        fails.append("纯白图应该拆不出来，却返回了 ok")

    if fails:
        print("FAIL")
        for f in fails:
            print("  ✗ " + f)
        return 1
    print("PASS  拆图：3 块 / 尺寸统一 / 标签带已排除 / skip 生效 / 空白图明确失败")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
