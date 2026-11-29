#!/usr/bin/env python3
"""줍깅 땅따먹기 — 앱 아이콘 생성기

index.html 파비콘 SVG와 같은 그림(#0E1F19 둥근 사각형 · #12B886 나뭇잎 · #D8F5EA 줄기)을
Pillow로 그려 PNG 아이콘을 만든다.

    python3 tools/make-icons.py

만들어지는 파일 (assets/):
    icon-192.png           192x192  (any)      — 안드로이드 홈 화면·manifest
    icon-512.png           512x512  (any)      — 스플래시·스토어
    icon-maskable-512.png  512x512  (maskable) — 배경 꽉 채우고 그림은 안전 영역 안에
"""
import os

from PIL import Image, ImageDraw

BG = (14, 31, 25)        # #0E1F19
LEAF = (18, 184, 134)    # #12B886
STEM = (216, 245, 234)   # #D8F5EA

VIEW = 32.0              # SVG viewBox 기준 좌표계
SS = 8                   # 슈퍼샘플링 배율(계단 현상 방지)

# 파비콘 SVG의 path를 그대로 옮긴 베지어 곡선들 (viewBox 좌표)
LEAF_PATH = [
    # M25 7 c 0 10, -5.6 15.2, -12.6 15.2
    ((25, 7), (25, 17), (19.4, 22.2), (12.4, 22.2)),
    # c -1.7 0, -3.2 -0.4, -3.2 -0.4
    ((12.4, 22.2), (10.7, 22.2), (9.2, 21.8), (9.2, 21.8)),
    # S 9.4 14.3, 14.2 10.6  (앞 곡선의 대칭점 사용)
    ((9.2, 21.8), (9.2, 21.8), (9.4, 14.3), (14.2, 10.6)),
    # C 17.8 7.8, 25 7, 25 7 Z
    ((14.2, 10.6), (17.8, 7.8), (25, 7), (25, 7)),
]

STEM_PATH = ((7, 26), (9, 21.3), (12, 18.2), (16.2, 16))


def cubic(p0, p1, p2, p3, steps=140):
    pts = []
    for i in range(steps + 1):
        t = i / steps
        u = 1 - t
        x = u**3 * p0[0] + 3 * u**2 * t * p1[0] + 3 * u * t**2 * p2[0] + t**3 * p3[0]
        y = u**3 * p0[1] + 3 * u**2 * t * p1[1] + 3 * u * t**2 * p2[1] + t**3 * p3[1]
        pts.append((x, y))
    return pts


def leaf_points():
    pts = []
    for seg in LEAF_PATH:
        pts.extend(cubic(*seg)[:-1] if pts else cubic(*seg))
    return pts


def stem_points():
    return cubic(*STEM_PATH)


def render(size, full_bleed=False):
    """아이콘 한 장을 그린다. full_bleed=True면 maskable용(배경 꽉 채움, 그림 축소)."""
    px = size * SS
    img = Image.new("RGBA", (px, px), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    if full_bleed:
        d.rectangle([0, 0, px - 1, px - 1], fill=BG + (255,))
        # maskable 안전 영역(가운데 80% 원)을 넘지 않도록 그림을 62%로 줄인다
        scale = px / VIEW * 0.62
        offset = px * (1 - 0.62) / 2
    else:
        radius = px * (9 / VIEW)
        d.rounded_rectangle([0, 0, px - 1, px - 1], radius=radius, fill=BG + (255,))
        scale = px / VIEW
        offset = 0.0

    def pt(p):
        return (offset + p[0] * scale, offset + p[1] * scale)

    d.polygon([pt(p) for p in leaf_points()], fill=LEAF + (255,))

    # 줄기는 둥근 끝의 굵은 선 — 점마다 원을 찍어 이음매 없이 그린다
    r = max(1.0, 1.8 * scale / 2.0)
    for x, y in [pt(p) for p in stem_points()]:
        d.ellipse([x - r, y - r, x + r, y + r], fill=STEM + (255,))

    return img.resize((size, size), Image.LANCZOS)


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    out = os.path.join(here, "..", "assets")
    jobs = [
        ("icon-192.png", 192, False),
        ("icon-512.png", 512, False),
        ("icon-maskable-512.png", 512, True),
    ]
    for name, size, full in jobs:
        path = os.path.normpath(os.path.join(out, name))
        img = render(size, full_bleed=full)
        img.save(path, "PNG", optimize=True)
        print("저장:", path, "(%dx%d, %d bytes)" % (size, size, os.path.getsize(path)))


if __name__ == "__main__":
    main()
