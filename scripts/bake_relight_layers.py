#!/usr/bin/env python3
"""
Bake pixel-aligned AI relighting plates into runtime textures for Lumen 2.5D.

Expected files inside --input-dir:
  day_off.{png,jpg}         Daytime base with all artificial lights OFF
  night_off.{png,jpg}       Moonlit night base with all artificial lights OFF
  night_interior.{png,jpg}  Moonlit night with ONLY interior windows ON
  night_lamps.{png,jpg}     Moonlit night with ONLY exterior lamps ON
  depth.{png,jpg}           Grayscale Z-depth map (white = near, black = far)
  normal.{png,jpg}          Camera-space 3D surface normal map
  fg_flora.png              Native transparent RGBA foreground framing cutout
  far_day.{png,jpg}         Occlusion-inpainted far sky/backdrop (day)
  far_night.{png,jpg}       Occlusion-inpainted far sky/backdrop (night)

Usage:
  python3 scripts/bake_relight_layers.py --input-dir ./plates --output-dir ./public/assets
"""
from __future__ import annotations

import argparse
from collections import deque
from pathlib import Path
import numpy as np
from PIL import Image, ImageFilter


def find_plate(input_dir: Path, stem: str) -> Path:
    for ext in (".png", ".webp", ".jpg", ".jpeg"):
        p = input_dir / f"{stem}{ext}"
        if p.exists():
            return p
    raise FileNotFoundError(f"Missing plate '{stem}.(png|webp|jpg)' in {input_dir}")


def load_rgb(path: Path, size: tuple[int, int]) -> np.ndarray:
    im = Image.open(path).convert("RGB")
    if im.size != size:
        im = im.resize(size, Image.Resampling.LANCZOS)
    return np.asarray(im, dtype=np.float32) / 255.0


def load_rgba(path: Path, size: tuple[int, int]) -> np.ndarray:
    im = Image.open(path).convert("RGBA")
    if im.size != size:
        im = im.resize(size, Image.Resampling.LANCZOS)
    return np.asarray(im, dtype=np.float32) / 255.0


def srgb_to_linear(x: np.ndarray) -> np.ndarray:
    x = np.clip(x, 0.0, 1.0)
    return np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(x: np.ndarray) -> np.ndarray:
    x = np.clip(x, 0.0, 1.0)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * (x ** (1.0 / 2.4)) - 0.055)


def smoothstep(e0: float, e1: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def blur_gray(img01: np.ndarray, radius: float) -> np.ndarray:
    u8 = np.clip(img01 * 255.0 + 0.5, 0, 255).astype(np.uint8)
    b = Image.fromarray(u8, mode="L").filter(ImageFilter.GaussianBlur(radius=radius))
    return np.asarray(b, dtype=np.float32) / 255.0


def median_gray(img01: np.ndarray, size: int = 3) -> np.ndarray:
    u8 = np.clip(img01 * 255.0 + 0.5, 0, 255).astype(np.uint8)
    b = Image.fromarray(u8, mode="L").filter(ImageFilter.MedianFilter(size=size))
    return np.asarray(b, dtype=np.float32) / 255.0


def clean_normal_map(norm_rgb: np.ndarray) -> np.ndarray:
    """Edge-preserving bilateral clean + unit-length renormalization."""
    h, w, _ = norm_rgb.shape
    nx = -(norm_rgb[..., 0] * 2.0 - 1.0)
    ny = norm_rgb[..., 1] * 2.0 - 1.0
    nz = norm_rgb[..., 2] * 2.0 - 1.0
    vec = np.stack([nx, ny, nz], axis=-1)
    vec = vec / (np.linalg.norm(vec, axis=-1, keepdims=True) + 1e-6)

    acc = np.zeros_like(vec)
    wsum = np.zeros((h, w, 1), dtype=np.float32)
    inv_2sr2 = 1.0 / (2.0 * 0.24 * 0.24)
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            sw = 1.0 if (dx == 0 and dy == 0) else (0.65 if (dx == 0 or dy == 0) else 0.45)
            sy = np.clip(np.arange(h) + dy, 0, h - 1)
            sx = np.clip(np.arange(w) + dx, 0, w - 1)
            nb = vec[np.ix_(sy, sx)]
            diff2 = np.sum((nb - vec) ** 2, axis=-1, keepdims=True)
            rw = np.exp(-diff2 * inv_2sr2) * sw
            acc += nb * rw
            wsum += rw

    clean = acc / (wsum + 1e-6)
    clean[..., 2] = np.maximum(clean[..., 2], 0.08)
    clean = clean / (np.linalg.norm(clean, axis=-1, keepdims=True) + 1e-6)

    return np.stack(
        [
            np.clip((-clean[..., 0] + 1.0) * 0.5, 0.0, 1.0),
            np.clip((clean[..., 1] + 1.0) * 0.5, 0.0, 1.0),
            np.clip((clean[..., 2] + 1.0) * 0.5, 0.0, 1.0),
        ],
        axis=-1,
    )


def inpaint_masked_roi(arr: np.ndarray, mask_bool: np.ndarray, iterations: int = 180) -> np.ndarray:
    """Fast ROI-cropped iterative propagation inward from valid pixels into mask_bool."""
    h, w = mask_bool.shape
    ys_m, xs_m = np.nonzero(mask_bool)
    if ys_m.size == 0:
        return arr.copy()
    pad = 8
    y0, y1 = max(0, int(ys_m.min()) - pad), min(h, int(ys_m.max()) + pad + 1)
    x0, x1 = max(0, int(xs_m.min()) - pad), min(w, int(xs_m.max()) + pad + 1)

    sub = arr[y0:y1, x0:x1].copy()
    sub_mask = mask_bool[y0:y1, x0:x1]
    sh, sw = sub_mask.shape
    cur_valid = ~sub_mask

    for _ in range(iterations):
        if not np.any(~cur_valid):
            break
        acc = np.zeros_like(sub)
        cnt = np.zeros((sh, sw), dtype=np.float32)
        for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (-1, 1), (1, -1), (1, 1)):
            sy = np.clip(np.arange(sh) + dy, 0, sh - 1)
            sx = np.clip(np.arange(sw) + dx, 0, sw - 1)
            nv = cur_valid[np.ix_(sy, sx)]
            weight = 1.0 if (dy == 0 or dx == 0) else 0.7
            if sub.ndim == 3:
                acc += sub[np.ix_(sy, sx)] * (nv[..., None] * weight)
            else:
                acc += sub[np.ix_(sy, sx)] * (nv * weight)
            cnt += nv * weight
        fill = (~cur_valid) & (cnt > 0.01)
        if not np.any(fill):
            break
        if sub.ndim == 3:
            sub[fill] = acc[fill] / cnt[fill, None]
        else:
            sub[fill] = acc[fill] / cnt[fill]
        cur_valid[fill] = True

    for _ in range(10):
        nb = (
            np.roll(sub, 1, axis=0)
            + np.roll(sub, -1, axis=0)
            + np.roll(sub, 1, axis=1)
            + np.roll(sub, -1, axis=1)
        ) * 0.25
        sub[sub_mask] = nb[sub_mask]

    out = arr.copy()
    out[y0:y1, x0:x1] = sub
    return out


def remove_small_specks(bin_mask: np.ndarray, min_area: int = 90) -> np.ndarray:
    h, w = bin_mask.shape
    visited = np.zeros((h, w), dtype=np.uint8)
    out = bin_mask.copy()
    ys, xs = np.nonzero(bin_mask)
    for sy, sx in zip(ys.tolist(), xs.tolist()):
        if visited[sy, sx]:
            continue
        q = deque([(sy, sx)])
        visited[sy, sx] = 1
        comp = []
        while q:
            cy, cx = q.popleft()
            comp.append((cy, cx))
            for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                ny, nx = cy + dy, cx + dx
                if 0 <= ny < h and 0 <= nx < w and bin_mask[ny, nx] and not visited[ny, nx]:
                    visited[ny, nx] = 1
                    q.append((ny, nx))
        if len(comp) < min_area:
            for cy, cx in comp:
                out[cy, cx] = False
    return out


def save_webp(arr01: np.ndarray, path: Path, quality: int = 93, lossless: bool = False) -> None:
    u8 = np.clip(arr01 * 255.0 + 0.5, 0, 255).astype(np.uint8)
    mode = "L" if arr01.ndim == 2 else ("RGBA" if arr01.shape[2] == 4 else "RGB")
    Image.fromarray(u8, mode=mode).save(path, format="WEBP", quality=quality, lossless=lossless, method=6)


def main() -> None:
    parser = argparse.ArgumentParser(description="Bake Lumen 2.5D relighting & parallax assets.")
    parser.add_argument("--input-dir", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--far-depth-threshold", type=float, default=0.18)
    args = parser.parse_args()

    args.output_dir.mkdir(parents=True, exist_ok=True)
    day_path = find_plate(args.input_dir, "day_off")
    size = Image.open(day_path).size
    w, h = size

    day_off = load_rgb(day_path, size)
    night_off = load_rgb(find_plate(args.input_dir, "night_off"), size)
    night_int = load_rgb(find_plate(args.input_dir, "night_interior"), size)
    night_lmp = load_rgb(find_plate(args.input_dir, "night_lamps"), size)
    depth_raw = np.mean(load_rgb(find_plate(args.input_dir, "depth"), size), axis=2)
    normal_clean = clean_normal_map(load_rgb(find_plate(args.input_dir, "normal"), size))
    fg_rgba = load_rgba(find_plate(args.input_dir, "fg_flora"), size)
    far_day = load_rgb(find_plate(args.input_dir, "far_day"), size)
    far_night = load_rgb(find_plate(args.input_dir, "far_night"), size)

    fg_alpha = fg_rgba[..., 3]
    far_bin = depth_raw < args.far_depth_threshold
    mid_solid = remove_small_specks(~far_bin, min_area=2000)
    far_clean = remove_small_specks(~mid_solid, min_area=80)
    midground_alpha = smoothstep(0.18, 0.82, blur_gray((~far_clean).astype(np.float32), radius=1.1))

    # Linear light-delta extraction with noise-floor & warm-purity gating
    lin_off = srgb_to_linear(night_off)
    raw_int = np.maximum(0.0, srgb_to_linear(night_int) - lin_off)
    raw_lmp = np.maximum(0.0, srgb_to_linear(night_lmp) - lin_off)

    def clean_delta(raw: np.ndarray) -> np.ndarray:
        lum = 0.2126 * raw[..., 0] + 0.7152 * raw[..., 1] + 0.0722 * raw[..., 2]
        warm = np.clip((raw[..., 0] - raw[..., 2] * 0.75) / (lum + 0.03), 0.0, 1.0)
        lum_med = median_gray(np.clip(lum * 3.0, 0.0, 1.0), size=3) / 3.0
        gate = smoothstep(0.015, 0.048, lum_med) * smoothstep(0.18, 0.48, warm) * smoothstep(0.35, 0.85, midground_alpha)
        return raw * gate[..., None]

    delta_int_srgb = linear_to_srgb(np.clip(clean_delta(raw_int), 0.0, 1.0))
    delta_lmp_srgb = linear_to_srgb(np.clip(clean_delta(raw_lmp), 0.0, 1.0))

    fg_mask = blur_gray((fg_alpha > 0.14).astype(np.float32), radius=3.5) > 0.10
    day_mid = inpaint_masked_roi(day_off, fg_mask)
    night_mid = inpaint_masked_roi(night_off, fg_mask)
    int_mid = inpaint_masked_roi(delta_int_srgb, fg_mask)
    lmp_mid = inpaint_masked_roi(delta_lmp_srgb, fg_mask)
    norm_mid = clean_normal_map(inpaint_masked_roi(normal_clean, fg_mask))

    depth_vis = depth_raw.copy()
    depth_vis[far_clean] = 0.0
    depth_vis = median_gray(depth_vis, size=3)
    depth_relief = inpaint_masked_roi(depth_vis, fg_mask)
    depth_smooth = 0.38 * blur_gray(depth_relief, radius=3.0) + 0.62 * blur_gray(depth_relief, radius=10.0)
    water_mask = np.zeros((h, w), dtype=np.float32)

    save_webp(np.dstack([day_mid, midground_alpha]), args.output_dir / "mid_day_off.webp")
    save_webp(night_mid, args.output_dir / "mid_night_off.webp")
    save_webp(int_mid, args.output_dir / "delta_interior.webp")
    save_webp(lmp_mid, args.output_dir / "delta_lamps.webp")
    save_webp(norm_mid, args.output_dir / "normal_map.webp", lossless=True)
    save_webp(np.dstack([depth_smooth, depth_vis, water_mask]), args.output_dir / "depth_water_aux.webp", lossless=True)
    save_webp(far_day, args.output_dir / "far_day.webp")
    save_webp(far_night, args.output_dir / "far_night.webp")
    save_webp(np.dstack([day_off, fg_alpha]), args.output_dir / "fg_day_rgba.webp")
    save_webp(np.dstack([night_off, fg_alpha]), args.output_dir / "fg_night_rgba.webp")
    save_webp(delta_lmp_srgb * (fg_alpha > 0.01)[..., None], args.output_dir / "fg_lamps_delta.webp")
    print(f"Baked all Lumen 2.5D runtime assets into {args.output_dir}")


if __name__ == "__main__":
    main()
