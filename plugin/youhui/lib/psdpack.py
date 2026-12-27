"""
极简 PSD 写入器（原创实现）—— 只做一件事：把若干张同画布的 RGBA 图层写成
Photoshop / 常见 PSD 阅读器能打开的分层 PSD（RGB 8bit，40 字节文件头 v1）。

用到的 PSD 规范知识：
  · 文件头 26 字节（8BPS, version=1, channels=3, height, width, depth=8, mode=3 RGB）
  · 颜色模式数据 / 图像资源：长度 0
  · Layer and Mask Information：layer info（层数 + 每层记录 + 每层通道数据）
    + global layer mask info（空）
  · 合并图像：compression=0（raw）的 RGB 平面
图层记录里带透明通道（id=-1）；额外信息块 'luni' 存 Unicode 层名（中文层名不乱码）。
"""
from __future__ import annotations

import struct


def _be(fmt, *a):
    return struct.pack(">" + fmt, *a)


def write_psd(path, width, height, layers, composite=None):
    """layers: [(name, PIL RGBA Image, 同画布大小)]，**从底到顶**。
    composite: 可选的合并效果 RGBA（默认按顺序叠）。返回 path。
    """
    from PIL import Image
    if not layers:
        raise ValueError("没有图层")
    w, h = int(width), int(height)
    if composite is None:
        comp = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        for _, im in layers:
            comp.alpha_composite(im.convert("RGBA"))
    else:
        comp = composite.convert("RGBA")

    recs = b""
    chan_data = b""
    for name, im in layers:
        rgba = im.convert("RGBA")
        if rgba.size != (w, h):
            raise ValueError(f"图层尺寸不一致：{name} {rgba.size} != {(w, h)}")
        box = rgba.getbbox() or (0, 0, 1, 1)
        l, t, r, b = box
        crop = rgba.crop(box)
        bands = [(-1, crop.getchannel("A").tobytes()),
                 (0, crop.getchannel("R").tobytes()),
                 (1, crop.getchannel("G").tobytes()),
                 (2, crop.getchannel("B").tobytes())]
        rec = _be("iiii", t, l, b, r)              # top, left, bottom, right
        rec += _be("H", len(bands))
        for cid, data in bands:
            # 每个通道：2 字节压缩方式（0=raw）+ 数据
            rec += _be("hI", cid, len(data) + 2)
        rec += b"8BIM" + b"norm"
        rec += bytes([255, 0, 0, 0])                # opacity, clipping, flags, filler
        # --- extra data ---
        extra = _be("I", 0) + _be("I", 0)           # layer mask data len=0; blending ranges len=0
        ascii_name = "".join(ch for ch in str(name) if 32 <= ord(ch) < 127)[:255].encode("ascii")
        if not ascii_name:
            ascii_name = f"layer{len(recs) % 97}".encode("ascii")
        pascal = bytes([len(ascii_name)]) + ascii_name
        pascal += b"\0" * ((4 - len(pascal) % 4) % 4)
        extra += pascal
        # luni：Unicode 层名
        u16 = str(name).encode("utf-16-be")
        luni_body = _be("I", len(str(name))) + u16
        if len(luni_body) % 2:
            luni_body += b"\0"
        extra += b"8BIM" + b"luni" + _be("I", len(luni_body)) + luni_body
        rec += _be("I", len(extra)) + extra
        recs += rec
        for _cid, data in bands:
            chan_data += _be("H", 0) + data         # compression=0 raw

    layer_info = _be("h", len(layers)) + recs + chan_data
    if len(layer_info) % 2:
        layer_info += b"\0"
    layer_and_mask = _be("I", len(layer_info)) + layer_info + _be("I", 0)  # global layer mask info empty

    header = b"8BPS" + _be("H", 1) + b"\0" * 6 + _be("H", 3) + _be("II", h, w) + _be("HH", 8, 3)
    out = header + _be("I", 0) + _be("I", 0)
    out += _be("I", len(layer_and_mask)) + layer_and_mask
    # 合并图像：compression=0 + R 平面 + G 平面 + B 平面
    rgb = comp.convert("RGB")
    out += _be("H", 0) + rgb.getchannel("R").tobytes() + rgb.getchannel("G").tobytes() + rgb.getchannel("B").tobytes()

    with open(path, "wb") as fh:
        fh.write(out)
    return str(path)
