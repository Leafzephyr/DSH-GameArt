"""
设定稿拆图 —— 纯几何，不调模型、不花钱。

为什么拆而不重画：
    重画 = 花钱，而且每个角色的画风会重新漂移；拆图是**同一批像素**，
    风格天然一致。设定稿本来就是"一次画准、后面切着用"。

原理（可复现）：
    1. 白底 → 非白像素就是内容
    2. 行投影先摸出"角色区"，把底部那条标签文字带排除
    3. 列投影找角色之间的缝 —— 关键是用**下半身**取样：
       道具基本都在上半身，脚与脚之间才是真空隙
    4. 每块求精确包围盒 → 裁切 → 清掉别处飘来的碎片 → 统一画布、底部对齐

依赖：只要求 Pillow。numpy/scipy 在时装了就用（清理碎片更干净），
没装就跳过那一步 —— 拆图本身仍然能跑。

这个文件是核心；tools/split_sheet.py 是它的命令行外壳。
"""

from __future__ import annotations

import os
import time

THR = 246              # 低于它算"有内容"（纯白 255）
MIN_GAP = 4            # 缝至少这么宽才算数
PAD = 8                # 裁切后四周留一点白


def load(path):
    from PIL import Image
    with Image.open(path) as im:
        return im.convert("RGB")


def find_band(im, thr: int = THR) -> tuple[int, int]:
    """找出角色所在的 y 区间（排除底部标签带）。"""
    w, h = im.size
    px = im.load()
    rows = []
    for y in range(h):
        c = 0
        for x in range(0, w, 3):
            r, g, b = px[x, y]
            if r < thr or g < thr or b < thr:
                c += 1
        rows.append(c)

    filled = [y for y in range(h) if rows[y] > 0]
    if not filled:
        return 0, h - 1

    bands = []
    run = None
    for y in range(h):
        if rows[y] > 0:
            if run is None:
                run = [y, y]
            else:
                run[1] = y
        else:
            if run is not None:
                bands.append(tuple(run))
                run = None
    if run is not None:
        bands.append(tuple(run))

    # 最高的那条带是角色区；比它矮很多的单独带视为标签
    if not bands:
        return 0, h - 1
    main = max(bands, key=lambda b: b[1] - b[0])
    return main[0], main[1]


def col_profile(im, y0: int, y1: int, thr: int = THR) -> list[int]:
    w, _ = im.size
    px = im.load()
    cols = []
    for x in range(w):
        c = 0
        for y in range(y0, y1, 2):
            r, g, b = px[x, y]
            if r < thr or g < thr or b < thr:
                c += 1
        cols.append(c)
    return cols


def split_blocks(im, y0: int, y1: int, want: int,
                 low_ratio: float = 0.55, high_ratio: float = 0.92,
                 thr: int = THR, max_thr: int = 10) -> tuple[list, int]:
    """
    在 [低段, 高段] 这条横带上做列投影切块。
    只在下半身取样：道具在上半身，脚与脚之间才是空隙。
    """
    by0 = y0 + int((y1 - y0) * low_ratio)
    by1 = y0 + int((y1 - y0) * high_ratio)
    cols = col_profile(im, by0, by1, thr)
    w = im.size[0]

    def cut(t):
        gaps, run = [], 0
        for x in range(w):
            if cols[x] <= t:
                run += 1
            else:
                if run >= MIN_GAP:
                    gaps.append((x - run, x - 1))
                run = 0
        if run >= MIN_GAP:
            gaps.append((w - run, w - 1))
        blocks, prev = [], 0
        for a, b in gaps:
            if a > prev:
                blocks.append((prev, a - 1))
            prev = b + 1
        if prev < w:
            blocks.append((prev, w - 1))
        # 去掉太窄的碎块（噪点、道具碎片）
        return [bl for bl in blocks if bl[1] - bl[0] + 1 >= w * 0.02]

    best = None
    for t in range(0, max_thr + 1):
        bl = cut(t)
        if best is None or abs(len(bl) - want) < abs(len(best) - want):
            best = bl
        if len(bl) == want:
            return bl, t
    return best or [], -1


def tight_bbox(im, x0: int, x1: int, y0: int, y1: int, thr: int = THR):
    """
    在给定列范围里求真正的包围盒（粗定位，碎片清理交给 clean_pieces）。

    难点：相邻角色的道具会飘过来，它们和主体在竖直方向上**不连续**。
    直接取 min/max 会把悬空碎片框进来，切出来的图顶上多一块飘着的牌子。
    做法：按行统计内容量切成连续"行段"，把明显偏矮（< 总高 15%）的段当碎片丢掉，
    再用剩下的段定上下边界；左右边界只在保留的段里求。
    """
    px = im.load()
    w, h = im.size
    x0, x1 = max(0, x0), min(w - 1, x1)
    y0, y1 = max(0, y0), min(h - 1, y1)

    rowcnt = []
    for y in range(y0, y1 + 1):
        c = 0
        for x in range(x0, x1 + 1):
            r, g, b = px[x, y]
            if r < thr or g < thr or b < thr:
                c += 1
        rowcnt.append(c)

    segs, run = [], None
    for i, c in enumerate(rowcnt):
        y = y0 + i
        if c >= 2:
            if run is None:
                run = [y, y]
            else:
                run[1] = y
        else:
            if run:
                segs.append(tuple(run))
                run = None
    if run:
        segs.append(tuple(run))
    if not segs:
        return None

    total = max(1, y1 - y0)
    keep = [s for s in segs if (s[1] - s[0]) >= total * 0.15] or segs
    top, bot = keep[0][0], keep[-1][1]

    height = bot - top + 1
    colcnt = []
    for x in range(x0, x1 + 1):
        c = 0
        for y in range(top, bot + 1, 2):
            r, g, b = px[x, y]
            if r < thr or g < thr or b < thr:
                c += 1
        colcnt.append(c)

    # 从哪里出发往外扩：内容量最大那一列（一定是主体的躯干/道具根部）
    peak = max(range(len(colcnt)), key=lambda i: colcnt[i])

    # 遇到"连续 GAP 列都很空"就停 —— 这正好挡住飘过来但中间有空白带的道具
    GAP = max(12, int((x1 - x0) * 0.05))
    min_density = max(2, height * 0.04)

    left = peak
    blank = 0
    i = peak
    while i >= 0:
        if colcnt[i] >= min_density:
            left = i
            blank = 0
        else:
            blank += 1
            if blank >= GAP:
                break
        i -= 1

    right = peak
    blank = 0
    i = peak
    while i < len(colcnt):
        if colcnt[i] >= min_density:
            right = i
            blank = 0
        else:
            blank += 1
            if blank >= GAP:
                break
        i += 1

    return x0 + left, top, x0 + right, bot


def clean_pieces(im, keep_ratio: float = 0.02, thr: int = THR):
    """
    把不属于本角色的小碎片涂白（需要 numpy+scipy；没装就原样返回）。

    为什么：相邻角色的道具会飘进这个角色的框里，它们和主体**二维不连通**。
    用连通域分拣最可靠 —— 比猜列密度稳，也不会误伤连在身上的飘带。
    规则：保留最大那块，以及面积 >= 它 2% 的块，其余涂白。
    """
    try:
        import numpy as np
        from scipy import ndimage
        from PIL import Image
    except ImportError:
        return im

    arr = np.asarray(im.convert("RGB")).astype(np.int16)
    mask = (arr < thr).any(axis=2)
    lab, n = ndimage.label(mask, structure=np.ones((3, 3), dtype=int))
    if n <= 1:
        return im

    sizes = ndimage.sum(mask, lab, range(1, n + 1))
    biggest = float(sizes.max())
    keep = {i + 1 for i, s in enumerate(sizes) if s >= biggest * keep_ratio}
    if len(keep) == n:
        return im

    out = arr.copy()
    drop = [i for i in range(1, n + 1) if i not in keep]
    out[np.isin(lab, drop)] = 255
    return Image.fromarray(out.astype(np.uint8))


def trim(im, thr: int = THR):
    """把四周白边裁掉（清理碎片之后用）。"""
    try:
        import numpy as np
    except ImportError:
        return im
    arr = np.asarray(im.convert("RGB")).astype(np.int16)
    mask = (arr < thr).any(axis=2)
    ys, xs = np.where(mask)
    if len(ys) == 0:
        return im
    return im.crop((int(xs.min()), int(ys.min()),
                    int(xs.max()) + 1, int(ys.max()) + 1))


def split_pieces(im, skip: int = 0, want_total: int = 0) -> dict:
    """
    返回拆好的图块（还没落盘）。

    want_total: 期望切出的**总块数**（含要跳过的）。0 = 自动按 7 试。
    skip: 最后不输出前 N 个（设定稿里第 0 个常是"参照角色"）。
    """
    from PIL import Image

    W, H = im.size
    y0, y1 = find_band(im)
    want = int(want_total or 0) or 7
    blocks, thr_used = split_blocks(im, y0, y1, want)

    boxes = []
    for (a, b) in blocks:
        bb = tight_bbox(im, a, b, y0, y1)
        if bb:
            boxes.append(bb)
    if not boxes:
        return {"ok": False, "error": "一块都没切出来", "band": [y0, y1]}

    pieces = []
    for (l, t, r, b) in boxes:
        pc = im.crop((l, t, r + 1, b + 1))
        pc = clean_pieces(pc)
        pc = trim(pc)
        pieces.append(pc)

    # 统一画布：最大宽高 + 留白；所有角色站同一条地平线
    cw = max(p.size[0] for p in pieces) + PAD * 2
    ch = max(p.size[1] for p in pieces) + PAD * 2

    out = []
    kept = 0
    for i, piece in enumerate(pieces):
        if i < int(skip or 0):
            continue
        canvas = Image.new("RGB", (cw, ch), (255, 255, 255))
        pw, ph = piece.size
        canvas.paste(piece, ((cw - pw) // 2, ch - PAD - ph))
        out.append({"index": i, "image": canvas, "kept": kept})
        kept += 1

    return {"ok": True, "pieces": out, "canvas": [cw, ch],
            "band": [y0, y1], "blocks": len(boxes), "thr": thr_used,
            "source_size": [W, H]}


def save_piece(canvas, out_dir: str, tag: str, name: str, stamp: str) -> str:
    os.makedirs(out_dir, exist_ok=True)
    stem = "%s__%s__%s" % (tag, name, stamp)
    fp = os.path.join(out_dir, stem + ".png")
    canvas.save(fp, format="PNG", optimize=True)
    return fp
