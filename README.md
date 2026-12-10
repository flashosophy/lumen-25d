# Lumen 2.5D

**Interactive 2.5D multi-layer relighting, depth-relief parallax, and 3D normal-mapped lantern studio built with Three.js & custom GLSL shaders.**

Turn a single 2D illustration into a living, relightable 2.5D diorama where you can smoothly scrub from morning daylight to moonlit midnight, independently switch interior windows and exterior streetlamps on and off with physically accurate wet-surface reflections, explore the scene with a swinging 3D normal-mapped cursor lantern, and shift perspective with subtle, artifact-free mouse parallax.

<p align="center">
  <img src="./docs/preview-night-lantern.webp" alt="Lumen 2.5D — Moonlit Night with Swinging Cursor Lantern" width="680" />
</p>

---

## Features

- **Physically Additive Linear Relighting**
  - Instead of slapping fake additive circles over a dimmed daytime image, Lumen 2.5D subtracts pixel-aligned lighting states in linear RGB (`delta = max(0, linear(lit) - linear(dark))`) to isolate true global illumination, window spill, stair bounce, and wet cobblestone/canal reflections.
  - **Continuous Time of Day** (`Morning` · `Golden Hour` · `Twilight` · `Moonlit Night` + smooth slider).
  - **Independent Light Channels** with smooth dimmers: **Interior Windows** and **Street & Stair Lamps** (with subtle organic flame flicker and animated canal water ripples).
- **Swinging 3D Normal-Mapped Cursor Lantern**
  - Replaces the OS cursor with an ornate hanging wrought-iron lantern driven by damped pendulum swing physics.
  - Uses a **camera-space 3D surface normal map + depth map** in GLSL to cast a real 3D point light with a warm cream-gold core, smooth radial gradient falloff, and wet cobblestone/canal Blinn-Phong specular glints.
- **Artifact-Free 3-Layer + Depth-Relief 2.5D Mouse Parallax**
  - **Layer 0 (Far Backdrop):** Occlusion-inpainted day & starry-night sky + distant valley gliding behind architectural openings.
  - **Layer 1 (Midground Relief Mesh):** `168×296` subdivided Three.js mesh displaced by a conditioned Z-depth map using exact projective XY compensation `(camZ - z) / camZ` — guarantees **1:1 pixel alignment at rest** and smooth perspective shift on pointer movement without depth-cliff tearing.
  - **Layer 2 (Foreground Framing):** Native transparent RGBA botanical framing layer with gentle vertex-shader breeze sway.
- **Built-In Layer & Map Inspector**
  - Switch live between **Lit Scene**, **3D Layers** (interactive drag-to-orbit diorama separating all 3 planes in 3D space), **Depth Map**, **3D Normals**, and **Light Deltas**.
  - Press **`H`** anytime to toggle the UI dock for clean full-screen viewing.

<p align="center">
  <img src="./docs/preview-lighting-grid.webp" alt="8-State Interactive Relighting Matrix" width="820" />
</p>

<p align="center">
  <img src="./docs/preview-inspector.webp" alt="Parallax Extremes, 3D Layers Diorama, Depth, Normals, and Light Deltas" width="820" />
</p>

---

## Quick Start

```bash
npm install
npm run dev
```

Open the local URL printed by Vite (default `http://localhost:5173`).

### Production Build

```bash
npm run build
npm run preview
```

---

## How the Relighting Pipeline Works

To recreate this effect on your own illustration (for example with Gemini Nano Banana 3 or any pixel-consistent image-to-image model):

1. **Generate 1:1 pixel-aligned light states** (`FREEZE LIST` locking camera, framing, and geometry):
   - `day_off` — natural daylight with all interior windows and exterior lamps extinguished.
   - `night_off` — moonlit night with all interior windows and exterior lamps extinguished.
   - `night_interior` — edit of `night_off` with **only** interior windows/doorways lit.
   - `night_lamps` — edit of `night_off` with **only** exterior lamps/lanterns lit.
2. **Generate 1:1 geometry & parallax layers:**
   - `depth` — smooth continuous grayscale Z-depth map (white = near, black = far).
   - `normal` — camera-space 3D surface normal map (`+x` teal, `-x` pink-red, `+y` green, `-y` purple, `+z` light blue).
   - `fg_flora.png` — native 4-channel transparent RGBA cutout of closest foreground framing elements.
   - `far_day` & `far_night` — occlusion-inpainted far sky & distant background behind archways/canopies.
3. **Bake runtime WebP assets** using the included Python pipeline:
   ```bash
   python3 scripts/bake_relight_layers.py --input-dir ./plates --output-dir ./public/assets
   ```
   This extracts noise-gated linear light-delta maps (`delta_interior.webp`, `delta_lamps.webp`), runs edge-preserving bilateral cleaning + unit-length renormalization on the normal map, inpaints disocclusion margins behind foreground cutouts, and packs smooth/raw depth & water masks into `depth_water_aux.webp`.

---

## URL Parameters (for Captures & Embedding)

| Parameter | Values | Description |
|---|---|---|
| `tod` | `0.0` – `1.0` | Initial Time of Day (`0` Morning, `0.28` Golden Hour, `0.65` Twilight, `1` Night) |
| `interior` | `0.0` – `1.4` | Interior window brightness |
| `lamps` | `0.0` – `1.4` | Exterior street & stair lamp brightness |
| `cursorLight` | `0` / `1` | Start with swinging Cursor Lantern active |
| `parallax` | `0` / `1` / `1.65` | 2.5D mouse parallax strength (`Off` / `Subtle` / `Gentle`) |
| `view` | `lit` / `layers3d` / `depth` / `normals` / `deltas` | Initial view mode |
| `hud` | `0` / `1` | Hide or show the control dock on load |

---

## Project Structure

```text
lumen-25d/
├── index.html                  # App shell & glass control dock
├── src/
│   ├── main.ts                 # Three.js scene, projective framing, swinging lantern physics & UI
│   ├── shaders.ts              # Linear light-transport, water ripple, normal-map & beam GLSL shaders
│   └── styles.css              # Responsive gallery & 1080x1080 side-by-side styling
├── public/assets/              # Baked WebP light states, linear deltas, depth, normals & RGBA layers
├── scripts/
│   └── bake_relight_layers.py  # Reference Python pipeline to bake your own plates
└── docs/                       # README preview renders
```

---

## License

Released under the [MIT License](./LICENSE).
