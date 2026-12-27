"""
角色待机 · 回图自动对齐 / 层名去重 自测 —— 不联网、不花钱。
跑法：python -X utf8 plugin/youhui/lib/test_idle_align.py

背景（2026-12-27 深夜）：新角色（背巨石的壮汉）的「头部」层被图像模型自己放大 2.1 倍、
偏离原位 (260,192) —— 拼出来头和兜帽盖住整个躯干、比例与原画对不上。
现在每层收到后都用 SIFT + RANSAC 估计相似变换，把层反变换回原画布。
"""
from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
sys.path.insert(0, os.path.join(ROOT, "src"))
sys.path.insert(0, os.path.join(ROOT, "plugin", "youhui", "lib"))

import numpy as np   # noqa: E402

import idle_kit      # noqa: E402

FAILS: list[str] = []


def check(cond, msg):
    if not cond:
        FAILS.append(msg)


def _feature_image(w=500, h=520, seed=11):
    """合成的「有特征」的原画：多尺度噪声纹理 + 散布的小图形（SIFT 能匹配）。"""
    import cv2
    from PIL import Image, ImageDraw
    rng = np.random.default_rng(seed)
    tex = np.zeros((h, w), np.float32)
    for s, wt in ((1.2, 1.0), (4, 1.5), (12, 2.0)):
        tex += cv2.GaussianBlur(rng.normal(0, 1, (h, w)).astype(np.float32), (0, 0), s) * wt
    tex = (tex - tex.min()) / (tex.max() - tex.min()) * 255
    img = np.stack([tex, tex * 0.9, tex * 0.8], axis=2).clip(0, 255).astype(np.uint8)
    im = Image.fromarray(img, "RGB")
    d = ImageDraw.Draw(im)
    for _ in range(120):
        x, y = int(rng.integers(0, w - 10)), int(rng.integers(0, h - 10))
        col = (int(rng.integers(0, 80)), int(rng.integers(0, 80)), int(rng.integers(0, 100)))
        if rng.random() < 0.5:
            d.rectangle([x, y, x + int(rng.integers(3, 14)), y + int(rng.integers(3, 14))], outline=col)
        else:
            d.ellipse([x, y, x + int(rng.integers(4, 16)), y + int(rng.integers(4, 16))], outline=col)
    return im


def _warp_layer(src_rgb, mask_l, scale, dx, dy):
    """把原画的某块区域按 scale 放大、平移 (dx,dy)（模拟模型没守住原画布的回图）。"""
    import cv2
    from PIL import Image
    h, w = src_rgb.shape[:2]
    layer = Image.fromarray(src_rgb, "RGB").convert("RGBA")
    layer.putalpha(mask_l)
    arr = np.array(layer).astype(np.float32)
    a = arr[:, :, 3:4] / 255.0
    prem = np.concatenate([arr[:, :, :3] * a, arr[:, :, 3:4]], axis=2)
    M = np.float32([[scale, 0, dx], [0, scale, dy]])
    wv = cv2.warpAffine(prem, M, (w, h))
    aw = wv[:, :, 3:4]
    rgb = np.where(aw > 0.5, wv[:, :, :3] * 255.0 / np.maximum(aw, 1e-6), 0.0)
    out = np.concatenate([np.clip(rgb, 0, 255), np.clip(aw, 0, 255)], axis=2).astype(np.uint8)
    return Image.fromarray(out, "RGBA")


def main() -> int:
    from PIL import Image, ImageDraw
    src_im = _feature_image()
    src_rgb = np.array(src_im)
    h, w = src_rgb.shape[:2]
    mask = Image.new("L", (w, h), 0)
    ImageDraw.Draw(mask).ellipse([120, 120, 320, 360], fill=255)
    m = np.array(mask) > 128
    # 模型把这一层放大了 1.6 倍、还挪到了 (-80,-60)（仍在画布内，不截断）
    zoomed = _warp_layer(src_rgb, mask, 1.6, -80, -60)
    out, info = idle_kit.align_layer_to_source(zoomed, src_rgb)
    check(info.get("applied") is True, f"应识别并纠正放大/挪位：{info}")
    if info.get("applied"):
        check(abs(info["scale"] - 1 / 1.6) < 0.03, f"缩放估计不对：{info}")
        check(abs(info["dx"] - 50.0) < 3.0 and abs(info["dy"] - 37.5) < 3.0, f"平移估计不对：{info}")
        a = np.array(out)
        vis = a[:, :, 3] > 128
        check((vis & m).sum() / max(1, m.sum()) > 0.9, "对齐后应回到原区域")
        diff = np.abs(a[:, :, :3].astype(int) - src_rgb.astype(int)).max(axis=2)
        same = ((diff <= 20) & vis & m).sum() / max(1, m.sum())
        check(same > 0.9, f"对齐后像素应和原画同位置一致：{same:.2f}")
    # 本来就在原位的层不应该被动
    same_pos = _warp_layer(src_rgb, mask, 1.0, 0, 0)
    out2, info2 = idle_kit.align_layer_to_source(same_pos, src_rgb)
    check(info2.get("applied") is False, f"原位层不该被变换：{info2}")
    check(np.abs(np.array(out2)[:, :, 3].astype(int) - np.array(same_pos)[:, :, 3].astype(int)).max() == 0,
          "原位层不该被改动")
    # 层名撞车 → 自动加后缀
    cs = idle_kit.layer_canons(["前裳垂布", "前垂布", "后披风", "头部"])
    check(cs == ["tabard", "tabard_2", "cape", "head"], f"层名去重不对：{cs}")
    # Godot 骨骼不能重名（之前两个 tabard → 两根 b_tabard）
    import godot_idle
    man = {"canvas": [400, 400], "layers": [
        {"index": 1, "role": "foreground", "name": "tabard", "label": "前裳垂布",
         "file": "layers_png/00_tabard.png", "bbox": [100, 100, 200, 300]},
        {"index": 2, "role": "foreground", "name": "tabard_2", "label": "前垂布",
         "file": "layers_png/01_tabard_2.png", "bbox": [150, 80, 220, 260]},
        {"index": 3, "role": "foreground", "name": "head", "label": "头部",
         "file": "layers_png/02_head.png", "bbox": [140, 40, 230, 130]},
    ]}
    rig = godot_idle.build_rig(man)
    names = [b["name"] for b in rig["bones"]]
    check(len(names) == len(set(names)), f"骨骼重名：{names}")
    check("b_tabard" in names and "b_tabard_2" in names, f"骨头名不对：{names}")
    # 提示词强调「保持完整原画布、不许放大/裁切」
    pr = idle_kit.build_layer_prompt("head", "头部")
    check("keep the FULL original canvas framing" in pr and "do NOT zoom" in pr,
          "提示词缺原画布约束")

    if FAILS:
        print(f"FAIL 回图对齐 {len(FAILS)} 处：")
        for f in FAILS:
            print("  ✗", f)
        return 1
    print("PASS 回图自动对齐：放大 1.6 倍+平移的层能被 SIFT 找回原位置；原位层不动；"
          "重名层 tabard/tabard_2；Godot 骨骼不重名；提示词带 FULL canvas 约束")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
