import * as THREE from 'three';
import {
  BEAM_FRAG,
  BEAM_VERT,
  FAR_FRAG,
  FAR_VERT,
  FG_FRAG,
  FG_VERT,
  MID_FRAG,
  MID_VERT,
  PARTICLE_FRAG,
  PARTICLE_VERT,
} from './shaders.js';

type ViewModeId = 'lit' | 'layers3d' | 'depth' | 'normals' | 'deltas';

interface AppState {
  timeOfDay: number; // 0 = morning, 0.28 = golden hour, 0.65 = twilight, 1.0 = night
  interiorOn: boolean;
  interiorLevel: number;
  lampsOn: boolean;
  lampsLevel: number;
  beamsOn: boolean;
  firefliesOn: boolean;
  cursorLightOn: boolean;
  parallaxScale: number; // 0 = off, 1 = subtle, 1.65 = gentle
  viewMode: ViewModeId;
  hudHidden: boolean;
}

interface CourtyardDemoController {
  setState: (patch: Partial<AppState>) => void;
  setPointer: (nx: number, ny: number) => void;
  setLanternUv: (u: number, v: number, swingDeg?: number) => void;
  setLayersOrbit: (yawDeg: number, pitchDeg: number) => void;
  stepRender: (simTimeSec?: number) => void;
  isReady: () => boolean;
  getState: () => AppState;
}

declare global {
  interface Window {
    __courtyardDemo?: CourtyardDemoController;
  }
}

const IMAGE_ASPECT = 756 / 1344; // 9:16
const PLANE_H = 2.0;
const PLANE_W = PLANE_H * IMAGE_ASPECT;
const CAM_FOV_DEG = 34;
const CAM_Z = 4.2;
const FAR_Z = -0.92;
const FG_Z = 0.28;
const BASE_RELIEF = 0.34;
const FAR_PAD_X = 1.08;
const FAR_PAD_Y = 1.24;

function parseParams(): { state: Partial<AppState>; manualClock: boolean; mx: number; my: number } {
  const sp = new URLSearchParams(window.location.search);
  const patch: Partial<AppState> = {};

  if (sp.has('tod')) {
    const v = Number(sp.get('tod'));
    if (Number.isFinite(v)) patch.timeOfDay = Math.max(0, Math.min(1, v));
  }
  if (sp.has('interior')) {
    const v = Number(sp.get('interior'));
    if (Number.isFinite(v)) {
      patch.interiorOn = v > 0.01;
      patch.interiorLevel = Math.max(0, Math.min(1.4, v));
    }
  }
  if (sp.has('lamps')) {
    const v = Number(sp.get('lamps'));
    if (Number.isFinite(v)) {
      patch.lampsOn = v > 0.01;
      patch.lampsLevel = Math.max(0, Math.min(1.4, v));
    }
  }
  if (sp.has('beams')) patch.beamsOn = sp.get('beams') !== '0';
  if (sp.has('fireflies')) patch.firefliesOn = sp.get('fireflies') !== '0';
  if (sp.has('cursorLight')) patch.cursorLightOn = sp.get('cursorLight') === '1';
  if (sp.has('parallax')) {
    const v = Number(sp.get('parallax'));
    if (Number.isFinite(v)) patch.parallaxScale = Math.max(0, Math.min(2, v));
  }
  if (sp.has('view')) {
    const v = sp.get('view') as ViewModeId;
    if (['lit', 'layers3d', 'depth', 'normals', 'deltas'].includes(v)) patch.viewMode = v;
  }
  if (sp.has('hud')) patch.hudHidden = sp.get('hud') === '0';

  const manualClock = sp.get('manualClock') === '1';
  const mx = Number(sp.get('mx') ?? '0');
  const my = Number(sp.get('my') ?? '0');

  return {
    state: patch,
    manualClock,
    mx: Number.isFinite(mx) ? Math.max(-1, Math.min(1, mx)) : 0,
    my: Number.isFinite(my) ? Math.max(-1, Math.min(1, my)) : 0,
  };
}

function formatTodLabel(tod: number): string {
  if (tod < 0.14) return 'Morning';
  if (tod < 0.45) return 'Golden Hour';
  if (tod < 0.80) return 'Twilight';
  return 'Moonlit Night';
}

function loadTexture(loader: THREE.TextureLoader, url: string): Promise<THREE.Texture> {
  return new Promise((resolve, reject) => {
    loader.load(
      url,
      (tex) => {
        // Keep raw encoded bytes so GLSL performs exactly ONE deterministic srgbToLinear pass
        tex.colorSpace = THREE.NoColorSpace;
        tex.minFilter = THREE.LinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.wrapS = THREE.ClampToEdgeWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.generateMipmaps = false;
        tex.needsUpdate = true;
        resolve(tex);
      },
      undefined,
      (err) => {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    );
  });
}

function createFireflies(): {
  points: THREE.Points;
  uniforms: {
    uTime: { value: number };
    uPixelRatio: { value: number };
    uTimeOfDay: { value: number };
    uLamps: { value: number };
    uEnabled: { value: number };
  };
} {
  const count = 48;
  const positions = new Float32Array(count * 3);
  const phases = new Float32Array(count);
  const sizes = new Float32Array(count);

  // Deterministic pseudo-random placement favoring courtyard canal, flowers & stairs
  let seed = 4219;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  for (let i = 0; i < count; i++) {
    const rx = (rand() - 0.5) * PLANE_W * 0.92;
    const ry = (rand() - 0.54) * PLANE_H * 0.86;
    const rz = 0.04 + rand() * 0.32;
    positions[i * 3] = rx;
    positions[i * 3 + 1] = ry;
    positions[i * 3 + 2] = rz;
    phases[i] = rand();
    sizes[i] = 5.5 + rand() * 9.5;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aPhase', new THREE.BufferAttribute(phases, 1));
  geo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));

  const fireflyUniforms = {
    uTime: { value: 0 },
    uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 2) },
    uTimeOfDay: { value: 0.28 },
    uLamps: { value: 1.0 },
    uEnabled: { value: 1.0 },
  };

  const material = new THREE.ShaderMaterial({
    vertexShader: PARTICLE_VERT,
    fragmentShader: PARTICLE_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: fireflyUniforms,
  });

  return { points: new THREE.Points(geo, material), uniforms: fireflyUniforms };
}

const LANTERN_SIZE_PX = 42;
const LANTERN_FLAME_OFFSET_Y = 21;

async function bootstrap(): Promise<void> {
  const canvas = document.getElementById('scene-canvas') as HTMLCanvasElement;
  const loadingOverlay = document.getElementById('loading-overlay') as HTMLDivElement;
  const lanternEl = document.getElementById('lantern-cursor') as HTMLDivElement;
  const dockEl = document.getElementById('control-dock') as HTMLElement;

  const parsed = parseParams();
  const state: AppState = {
    timeOfDay: 0.28,
    interiorOn: true,
    interiorLevel: 1.0,
    lampsOn: true,
    lampsLevel: 1.0,
    beamsOn: true,
    firefliesOn: true,
    cursorLightOn: false,
    parallaxScale: 1.0,
    viewMode: 'lit',
    hudHidden: false,
    ...parsed.state,
  };

  // Smooth animated values so toggling lights & time-of-day feels like real dimmers
  const smooth = {
    timeOfDay: state.timeOfDay,
    interior: state.interiorOn ? state.interiorLevel : 0,
    lamps: state.lampsOn ? state.lampsLevel : 0,
    beams: state.beamsOn ? 1 : 0,
    fireflies: state.firefliesOn ? 1 : 0,
    cursorLight: state.cursorLightOn ? 1 : 0,
    layers3dBlend: state.viewMode === 'layers3d' ? 1 : 0,
    pointerX: parsed.mx,
    pointerY: parsed.my,
    targetPointerX: parsed.mx,
    targetPointerY: parsed.my,
    cursorUvX: 0.5,
    cursorUvY: 0.5,
    lanternClientX: window.innerWidth * 0.5,
    lanternClientY: window.innerHeight * 0.5,
    lanternVisible: false,
    lanternSwingDeg: 0,
    lanternSwingVel: 0,
    prevLanternX: window.innerWidth * 0.5,
    orbitYawDeg: 24,
    orbitPitchDeg: -6,
  };

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: false,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: parsed.manualClock,
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0x07090f, 1);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(CAM_FOV_DEG, window.innerWidth / window.innerHeight, 0.1, 30);
  camera.position.set(0, 0, CAM_Z);

  const loader = new THREE.TextureLoader();
  const [
    midDayOff,
    midNightOff,
    deltaInt,
    deltaLamps,
    normalMap,
    auxMap,
    farDay,
    farNight,
    fgDay,
    fgNight,
    fgLamps,
  ] = await Promise.all([
    loadTexture(loader, './assets/mid_day_off.webp'),
    loadTexture(loader, './assets/mid_night_off.webp'),
    loadTexture(loader, './assets/delta_interior.webp'),
    loadTexture(loader, './assets/delta_lamps.webp'),
    loadTexture(loader, './assets/normal_map.webp'),
    loadTexture(loader, './assets/depth_water_aux.webp'),
    loadTexture(loader, './assets/far_day.webp'),
    loadTexture(loader, './assets/far_night.webp'),
    loadTexture(loader, './assets/fg_day_rgba.webp'),
    loadTexture(loader, './assets/fg_night_rgba.webp'),
    loadTexture(loader, './assets/fg_lamps_delta.webp'),
  ]);

  const stageGroup = new THREE.Group();
  scene.add(stageGroup);

  // Layer 0: Far Sky & Occlusion-Inpainted Waterfall Valley (padded overscan so sky ALWAYS fills top edge!)
  const farScale = (CAM_Z - FAR_Z) / CAM_Z;
  const farCoreGeo = new THREE.PlaneGeometry(PLANE_W * farScale, PLANE_H * farScale, 1, 1);
  const farGeo = new THREE.PlaneGeometry(
    PLANE_W * farScale * FAR_PAD_X,
    PLANE_H * farScale * FAR_PAD_Y,
    1,
    1
  );
  const farUniforms = {
    uFarDay: { value: farDay },
    uFarNight: { value: farNight },
    uFarPadScale: { value: new THREE.Vector2(FAR_PAD_X, FAR_PAD_Y) },
    uFarShiftY: { value: 0.012 },
    uTimeOfDay: { value: smooth.timeOfDay },
    uTime: { value: 0 },
    uViewMode: { value: 0 },
  };
  const farMat = new THREE.ShaderMaterial({
    vertexShader: FAR_VERT,
    fragmentShader: FAR_FRAG,
    depthWrite: false,
    uniforms: farUniforms,
  });
  const farMesh = new THREE.Mesh(farGeo, farMat);
  farMesh.position.z = FAR_Z;
  farMesh.renderOrder = 0;
  stageGroup.add(farMesh);

  // Layer 1: Main 2.5D Depth-Displaced Courtyard Relief Mesh (168x296 smooth grid)
  const midGeo = new THREE.PlaneGeometry(PLANE_W, PLANE_H, 168, 296);
  const midUniforms = {
    uDayOff: { value: midDayOff },
    uNightOff: { value: midNightOff },
    uDeltaInt: { value: deltaInt },
    uDeltaLamps: { value: deltaLamps },
    uNormalMap: { value: normalMap },
    uAuxMap: { value: auxMap },
    uReliefScale: { value: BASE_RELIEF },
    uCamZ: { value: CAM_Z },
    uTimeOfDay: { value: smooth.timeOfDay },
    uInterior: { value: smooth.interior },
    uLamps: { value: smooth.lamps },
    uTime: { value: 0 },
    uCursorLight: { value: smooth.cursorLight },
    uCursorUv: { value: new THREE.Vector2(0.5, 0.5) },
    uViewMode: { value: 0 },
  };
  const midMat = new THREE.ShaderMaterial({
    vertexShader: MID_VERT,
    fragmentShader: MID_FRAG,
    transparent: true,
    depthWrite: true,
    uniforms: midUniforms,
  });
  const midMesh = new THREE.Mesh(midGeo, midMat);
  midMesh.renderOrder = 2;
  stageGroup.add(midMesh);

  // Subtle wireframe helper for 3D Layers inspector mode
  const wireMat = new THREE.LineBasicMaterial({
    color: 0x7ab8ff,
    transparent: true,
    opacity: 0,
    depthWrite: false,
  });
  const farFrame = new THREE.LineSegments(new THREE.EdgesGeometry(farCoreGeo), wireMat);
  farFrame.position.z = FAR_Z;
  farFrame.renderOrder = 8;
  stageGroup.add(farFrame);

  // Layer 1.5: Volumetric Sunbeams / Moonlight Shafts
  const beamGeo = new THREE.PlaneGeometry(PLANE_W * 1.02, PLANE_H * 1.02, 1, 1);
  const beamUniforms = {
    uTimeOfDay: { value: smooth.timeOfDay },
    uTime: { value: 0 },
    uEnabled: { value: smooth.beams },
  };
  const beamMat = new THREE.ShaderMaterial({
    vertexShader: BEAM_VERT,
    fragmentShader: BEAM_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: beamUniforms,
  });
  const beamMesh = new THREE.Mesh(beamGeo, beamMat);
  beamMesh.position.z = 0.20;
  beamMesh.renderOrder = 4;
  stageGroup.add(beamMesh);

  // Layer 2: Foreground Framing Botanical Flora (native RGBA + breeze sway!)
  const fgGeo = new THREE.PlaneGeometry(PLANE_W, PLANE_H, 28, 48);
  const fgUniforms = {
    uFgDay: { value: fgDay },
    uFgNight: { value: fgNight },
    uFgLamps: { value: fgLamps },
    uTime: { value: 0 },
    uLayerZ: { value: FG_Z },
    uCamZ: { value: CAM_Z },
    uTimeOfDay: { value: smooth.timeOfDay },
    uLamps: { value: smooth.lamps },
    uCursorLight: { value: smooth.cursorLight },
    uCursorUv: { value: new THREE.Vector2(0.5, 0.5) },
    uViewMode: { value: 0 },
  };
  const fgMat = new THREE.ShaderMaterial({
    vertexShader: FG_VERT,
    fragmentShader: FG_FRAG,
    transparent: true,
    depthWrite: false,
    uniforms: fgUniforms,
  });
  const fgMesh = new THREE.Mesh(fgGeo, fgMat);
  fgMesh.renderOrder = 6;
  stageGroup.add(fgMesh);

  const fgScale = (CAM_Z - FG_Z) / CAM_Z;
  const fgFrame = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.PlaneGeometry(PLANE_W * fgScale, PLANE_H * fgScale)),
    wireMat
  );
  fgFrame.position.z = FG_Z;
  fgFrame.renderOrder = 9;
  stageGroup.add(fgFrame);

  // Layer 3: Drifting Golden Motes / Enchanted Night Fireflies
  const { points: fireflyPoints, uniforms: fireflyUniforms } = createFireflies();
  fireflyPoints.renderOrder = 7;
  stageGroup.add(fireflyPoints);

  // Framing helper: fit 9:16 portrait cleanly in any viewport with subtle overscan so parallax never shows edges
  let stageRect = { left: 0, top: 0, width: 1, height: 1 };

  function updateLayout(): void {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    renderer.setSize(vw, vh, false);
    camera.aspect = vw / Math.max(1, vh);

    // Compute exact 9:16 gallery rectangle & balance side-by-side when HUD dock is open on square-ish screens
    const layersT = smooth.layers3dBlend;
    const dockOpenDesktop = !state.hudHidden && vw > 780;
    const dockW = dockOpenDesktop ? dockEl.getBoundingClientRect().width || 308 : 0;
    const dockRightGap = dockOpenDesktop ? (vw / Math.max(1, vh) <= 4 / 3 ? 24 : 18) : 0;
    const frameH = Math.min(vh, vw / IMAGE_ASPECT);
    const frameW = frameH * IMAGE_ASPECT;

    // If centered artwork would leave unused space on the left or crowd the right dock, center it cleanly in the left slot!
    const centeredLeft = (vw - frameW) * 0.5;
    const availableLeftWidth = vw - dockW - dockRightGap;
    const slottedLeft = Math.max(0, (availableLeftWidth - frameW) * 0.5);
    const needsSlot = dockOpenDesktop && (centeredLeft + frameW > availableLeftWidth - 12 || vw / Math.max(1, vh) <= 1.35);
    const targetFrameLeft = needsSlot ? slottedLeft : centeredLeft;

    // Shift frustum cleanly via setViewOffset (zero perspective distortion!) so both Lit AND 3D Layers sit cleanly beside the dock!
    const stageCenterX = targetFrameLeft + frameW * 0.5;
    const offsetX = vw * 0.5 - stageCenterX;
    if (Math.abs(offsetX) > 0.5) {
      camera.setViewOffset(vw, vh, offsetX, 0, vw, vh);
    } else {
      camera.clearViewOffset();
    }
    camera.updateProjectionMatrix();

    // Compute visible height at z = 0
    const visibleH = 2 * Math.tan(THREE.MathUtils.degToRad(CAM_FOV_DEG * 0.5)) * CAM_Z;
    const visibleW = visibleH * camera.aspect;

    // Fit 9:16 courtyard cleanly edge-to-edge vertically in Lit mode, with breathing room in 3D Layers mode
    const margin = THREE.MathUtils.lerp(1.0, 0.78, layersT);
    const overscan = THREE.MathUtils.lerp(1.055, 1.0, layersT);
    const scaleByH = (visibleH * margin * overscan) / PLANE_H;
    const scaleByW = (visibleW * margin * overscan) / PLANE_W;
    const s = Math.min(scaleByH, scaleByW);
    stageGroup.scale.setScalar(s);

    // Keep far backdrop projectively locked to world Z even when stageGroup is scaled!
    const worldFarZ = farMesh.position.z * s;
    const worldFarScale = (CAM_Z - worldFarZ) / CAM_Z;
    const farCorr = worldFarScale / farScale;
    farFrame.scale.set(farCorr, farCorr, 1);
    const padX = THREE.MathUtils.lerp(FAR_PAD_X, 1.0, layersT);
    const padY = THREE.MathUtils.lerp(FAR_PAD_Y, 1.0, layersT);
    farMesh.scale.set((farCorr * padX) / FAR_PAD_X, (farCorr * padY) / FAR_PAD_Y, 1);
    farUniforms.uFarPadScale.value.set(padX, padY);
    farUniforms.uFarShiftY.value = THREE.MathUtils.lerp(0.012, 0.0, layersT);

    stageRect = {
      left: targetFrameLeft,
      top: (vh - frameH) * 0.5,
      width: Math.max(1, frameW),
      height: Math.max(1, frameH),
    };

    if (layersT < 0.99) {
      const sx = Math.round(THREE.MathUtils.lerp(stageRect.left, 0, layersT));
      const sw = Math.round(THREE.MathUtils.lerp(stageRect.width, vw, layersT));
      const sy = Math.round(THREE.MathUtils.lerp(vh - (stageRect.top + stageRect.height), 0, layersT));
      const sh = Math.round(THREE.MathUtils.lerp(stageRect.height, vh, layersT));
      renderer.setScissorTest(true);
      renderer.setScissor(sx, sy, Math.max(1, sw), Math.max(1, sh));
    } else {
      renderer.setScissorTest(false);
    }
  }

  window.addEventListener('resize', updateLayout);

  // Pointer tracking for subtle 2.5D parallax & drag-orbit in 3D Layers mode
  let isDragging3D = false;
  let lastDragX = 0;
  let lastDragY = 0;

  window.addEventListener('pointermove', (e) => {
    const nx = ((e.clientX - stageRect.left) / stageRect.width) * 2 - 1;
    const ny = ((e.clientY - stageRect.top) / stageRect.height) * 2 - 1;
    smooth.targetPointerX = Math.max(-1, Math.min(1, nx));
    smooth.targetPointerY = Math.max(-1, Math.min(1, ny));

    const overDock = (e.target as HTMLElement | null)?.closest('#control-dock, #toggle-hud-btn') !== null;
    smooth.lanternVisible = state.cursorLightOn && !overDock;
    smooth.lanternClientX = e.clientX;
    smooth.lanternClientY = e.clientY;

    // Flame inside the petite hanging lantern sits ~21px below the top ring cursor point
    const flameY = e.clientY + LANTERN_FLAME_OFFSET_Y;
    smooth.cursorUvX = Math.max(0, Math.min(1, (e.clientX - stageRect.left) / stageRect.width));
    smooth.cursorUvY = Math.max(0, Math.min(1, 1 - (flameY - stageRect.top) / stageRect.height));

    if (isDragging3D && state.viewMode === 'layers3d') {
      const dx = e.clientX - lastDragX;
      const dy = e.clientY - lastDragY;
      lastDragX = e.clientX;
      lastDragY = e.clientY;
      smooth.orbitYawDeg = Math.max(-48, Math.min(48, smooth.orbitYawDeg + dx * 0.28));
      smooth.orbitPitchDeg = Math.max(-24, Math.min(24, smooth.orbitPitchDeg + dy * 0.22));
    }
  });

  canvas.addEventListener('pointerdown', (e) => {
    if (state.viewMode === 'layers3d') {
      isDragging3D = true;
      lastDragX = e.clientX;
      lastDragY = e.clientY;
    }
  });
  window.addEventListener('pointerup', () => {
    isDragging3D = false;
  });
  window.addEventListener('pointerleave', () => {
    smooth.targetPointerX = 0;
    smooth.targetPointerY = 0;
    smooth.lanternVisible = false;
  });

  // Wire UI Controls
  const todReadout = document.getElementById('tod-readout') as HTMLSpanElement;
  const todSlider = document.getElementById('tod-slider') as HTMLInputElement;
  const todButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('#tod-presets .preset-btn'));
  const btnInterior = document.getElementById('btn-interior') as HTMLButtonElement;
  const sliderInterior = document.getElementById('slider-interior') as HTMLInputElement;
  const interiorVal = document.getElementById('interior-val') as HTMLSpanElement;
  const btnLamps = document.getElementById('btn-lamps') as HTMLButtonElement;
  const sliderLamps = document.getElementById('slider-lamps') as HTMLInputElement;
  const lampsVal = document.getElementById('lamps-val') as HTMLSpanElement;
  const btnBeams = document.getElementById('btn-beams') as HTMLButtonElement;
  const btnFireflies = document.getElementById('btn-fireflies') as HTMLButtonElement;
  const btnCursorLight = document.getElementById('btn-cursor-light') as HTMLButtonElement;
  const parallaxReadout = document.getElementById('parallax-readout') as HTMLSpanElement;
  const parallaxButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('#parallax-modes .seg-btn'));
  const viewButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('#view-modes .seg-btn'));
  const collapseBtn = document.getElementById('collapse-btn') as HTMLButtonElement;
  const toggleHudBtn = document.getElementById('toggle-hud-btn') as HTMLButtonElement;

  function syncUi(): void {
    document.body.classList.toggle('hud-hidden', state.hudHidden);

    todSlider.value = String(state.timeOfDay);
    todReadout.textContent = formatTodLabel(state.timeOfDay);
    for (const btn of todButtons) {
      const target = Number(btn.dataset.tod);
      btn.classList.toggle('active', Math.abs(state.timeOfDay - target) < 0.08);
    }

    btnInterior.classList.toggle('active', state.interiorOn && state.interiorLevel > 0.01);
    sliderInterior.value = String(state.interiorOn ? state.interiorLevel : 0);
    interiorVal.textContent = `${String(Math.round((state.interiorOn ? state.interiorLevel : 0) * 100))}%`;

    btnLamps.classList.toggle('active', state.lampsOn && state.lampsLevel > 0.01);
    sliderLamps.value = String(state.lampsOn ? state.lampsLevel : 0);
    lampsVal.textContent = `${String(Math.round((state.lampsOn ? state.lampsLevel : 0) * 100))}%`;

    btnBeams.classList.toggle('active', state.beamsOn);
    btnFireflies.classList.toggle('active', state.firefliesOn);
    btnCursorLight.classList.toggle('active', state.cursorLightOn);
    document.body.classList.toggle('lantern-cursor-active', state.cursorLightOn);
    if (!state.cursorLightOn) {
      smooth.lanternVisible = false;
      lanternEl.classList.remove('visible');
    }

    parallaxReadout.textContent =
      state.parallaxScale < 0.05 ? 'Off' : state.parallaxScale < 1.25 ? 'Subtle' : 'Gentle';
    for (const btn of parallaxButtons) {
      const target = Number(btn.dataset.parallax);
      btn.classList.toggle('active', Math.abs(state.parallaxScale - target) < 0.15);
    }

    for (const btn of viewButtons) {
      btn.classList.toggle('active', btn.dataset.view === state.viewMode);
    }
  }

  for (const btn of todButtons) {
    btn.addEventListener('click', () => {
      state.timeOfDay = Number(btn.dataset.tod);
      syncUi();
    });
  }

  todSlider.addEventListener('input', () => {
    state.timeOfDay = Number(todSlider.value);
    syncUi();
  });

  btnInterior.addEventListener('click', () => {
    state.interiorOn = !state.interiorOn;
    if (state.interiorOn && state.interiorLevel < 0.05) state.interiorLevel = 1.0;
    syncUi();
  });

  sliderInterior.addEventListener('input', () => {
    const v = Number(sliderInterior.value);
    state.interiorLevel = v;
    state.interiorOn = v > 0.01;
    syncUi();
  });

  btnLamps.addEventListener('click', () => {
    state.lampsOn = !state.lampsOn;
    if (state.lampsOn && state.lampsLevel < 0.05) state.lampsLevel = 1.0;
    syncUi();
  });

  sliderLamps.addEventListener('input', () => {
    const v = Number(sliderLamps.value);
    state.lampsLevel = v;
    state.lampsOn = v > 0.01;
    syncUi();
  });

  btnBeams.addEventListener('click', () => {
    state.beamsOn = !state.beamsOn;
    syncUi();
  });

  btnFireflies.addEventListener('click', () => {
    state.firefliesOn = !state.firefliesOn;
    syncUi();
  });

  btnCursorLight.addEventListener('click', () => {
    state.cursorLightOn = !state.cursorLightOn;
    syncUi();
  });

  for (const btn of parallaxButtons) {
    btn.addEventListener('click', () => {
      state.parallaxScale = Number(btn.dataset.parallax);
      syncUi();
    });
  }

  for (const btn of viewButtons) {
    btn.addEventListener('click', () => {
      const next = btn.dataset.view;
      if (next === 'lit' || next === 'layers3d' || next === 'depth' || next === 'normals' || next === 'deltas') {
        state.viewMode = next;
        syncUi();
      }
    });
  }

  collapseBtn.addEventListener('click', () => {
    state.hudHidden = true;
    syncUi();
  });

  toggleHudBtn.addEventListener('click', () => {
    state.hudHidden = false;
    syncUi();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'h' || e.key === 'H') {
      state.hudHidden = !state.hudHidden;
      syncUi();
    }
  });

  syncUi();
  updateLayout();
  loadingOverlay.classList.add('hidden');

  let simTime = 0;
  let lastNow = performance.now();

  function renderFrame(dt: number, instant = false): void {
    simTime += dt;
    const rate = instant ? 1 : 1 - Math.exp(-dt * 8.5);
    const ptrRate = instant ? 1 : 1 - Math.exp(-dt * 7.0);

    smooth.timeOfDay += (state.timeOfDay - smooth.timeOfDay) * rate;
    const targetInt = state.interiorOn ? state.interiorLevel : 0;
    const targetLmp = state.lampsOn ? state.lampsLevel : 0;
    smooth.interior += (targetInt - smooth.interior) * rate;
    smooth.lamps += (targetLmp - smooth.lamps) * rate;
    smooth.beams += ((state.beamsOn ? 1 : 0) - smooth.beams) * rate;
    smooth.fireflies += ((state.firefliesOn ? 1 : 0) - smooth.fireflies) * rate;
    smooth.cursorLight += ((state.cursorLightOn ? 1 : 0) - smooth.cursorLight) * rate;
    smooth.layers3dBlend += ((state.viewMode === 'layers3d' ? 1 : 0) - smooth.layers3dBlend) * rate;

    smooth.pointerX += (smooth.targetPointerX - smooth.pointerX) * ptrRate;
    smooth.pointerY += (smooth.targetPointerY - smooth.pointerY) * ptrRate;

    // Soft cubic clamp on pointer so edge motion eases smoothly and NEVER tears depth!
    const px = Math.tanh(smooth.pointerX * 1.15) / Math.tanh(1.15);
    const py = Math.tanh(smooth.pointerY * 1.15) / Math.tanh(1.15);

    const layersT = smooth.layers3dBlend;
    updateLayout();

    // Normal 2.5D subtle mouse parallax vs angled 3D Layers diorama inspection
    const maxShiftX = 0.14 * state.parallaxScale;
    const maxShiftY = 0.085 * state.parallaxScale;
    const normCamX = px * maxShiftX;
    const normCamY = -py * maxShiftY;
    const normCamZ = CAM_Z;

    const orbitYaw = THREE.MathUtils.degToRad(smooth.orbitYawDeg + px * 8.0);
    const orbitPitch = THREE.MathUtils.degToRad(smooth.orbitPitchDeg - py * 5.0);
    const orbitDist = CAM_Z * 1.12;
    const dCamX = Math.sin(orbitYaw) * Math.cos(orbitPitch) * orbitDist;
    const dCamY = Math.sin(orbitPitch) * orbitDist;
    const dCamZ = Math.cos(orbitYaw) * Math.cos(orbitPitch) * orbitDist;

    camera.position.set(
      THREE.MathUtils.lerp(normCamX, dCamX, layersT),
      THREE.MathUtils.lerp(normCamY, dCamY, layersT),
      THREE.MathUtils.lerp(normCamZ, dCamZ, layersT)
    );
    camera.lookAt(0, 0, 0);

    // Slightly expand layer separation in 3D Layers mode so Jun can inspect the 3 planes & depth relief!
    const farZ = THREE.MathUtils.lerp(FAR_Z, FAR_Z * 1.38, layersT);
    const fgZ = THREE.MathUtils.lerp(FG_Z, FG_Z * 1.9, layersT);
    const relief = THREE.MathUtils.lerp(BASE_RELIEF, BASE_RELIEF * 1.6, layersT);

    farMesh.position.z = farZ;
    farFrame.position.z = farZ;
    fgUniforms.uLayerZ.value = fgZ;
    fgFrame.position.z = fgZ;
    midUniforms.uReliefScale.value = relief;
    wireMat.opacity = layersT * 0.42;

    const modeInt =
      state.viewMode === 'depth'
        ? 1
        : state.viewMode === 'normals'
          ? 2
          : state.viewMode === 'deltas'
            ? 3
            : 0;

    farUniforms.uTimeOfDay.value = smooth.timeOfDay;
    farUniforms.uTime.value = simTime;
    farUniforms.uViewMode.value = modeInt;

    midUniforms.uTimeOfDay.value = smooth.timeOfDay;
    midUniforms.uInterior.value = smooth.interior;
    midUniforms.uLamps.value = smooth.lamps;
    midUniforms.uTime.value = simTime;
    midUniforms.uCursorLight.value = smooth.cursorLight;
    midUniforms.uCursorUv.value.set(smooth.cursorUvX, smooth.cursorUvY);
    midUniforms.uViewMode.value = modeInt;

    fgUniforms.uTimeOfDay.value = smooth.timeOfDay;
    fgUniforms.uLamps.value = smooth.lamps;
    fgUniforms.uTime.value = simTime;
    fgUniforms.uCursorLight.value = smooth.cursorLight;
    fgUniforms.uCursorUv.value.set(smooth.cursorUvX, smooth.cursorUvY);
    fgUniforms.uViewMode.value = modeInt;

    const showAtmosphere = modeInt === 0 ? 1 : 0;
    beamUniforms.uTimeOfDay.value = smooth.timeOfDay;
    beamUniforms.uTime.value = simTime;
    beamUniforms.uEnabled.value = smooth.beams * showAtmosphere;

    fireflyUniforms.uTime.value = simTime;
    fireflyUniforms.uTimeOfDay.value = smooth.timeOfDay;
    fireflyUniforms.uLamps.value = smooth.lamps;
    fireflyUniforms.uEnabled.value = smooth.fireflies * showAtmosphere;

    // Update hanging wrought-iron lantern cursor transform & pendulum swing physics
    if (!instant && dt > 0) {
      const vx = (smooth.lanternClientX - smooth.prevLanternX) / Math.max(dt, 0.008);
      smooth.prevLanternX = smooth.lanternClientX;
      const targetSwing = Math.max(-24, Math.min(24, -vx * 0.018));
      const acc = (targetSwing - smooth.lanternSwingDeg) * 42 - smooth.lanternSwingVel * 6.8;
      smooth.lanternSwingVel += acc * dt;
      smooth.lanternSwingDeg += smooth.lanternSwingVel * dt;
    }
    const idleSway = Math.sin(simTime * 1.9) * 1.8;
    const showLantern = state.cursorLightOn && smooth.lanternVisible && state.viewMode === 'lit';
    lanternEl.classList.toggle('visible', showLantern);
    if (showLantern) {
      const tx = smooth.lanternClientX - LANTERN_SIZE_PX * 0.5;
      const ty = smooth.lanternClientY - 4;
      const rot = smooth.lanternSwingDeg + idleSway;
      lanternEl.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) rotate(${rot.toFixed(2)}deg)`;
    }

    // Clear full canvas background cleanly before scissored gallery render
    renderer.setScissorTest(false);
    renderer.clear();
    updateLayout();

    renderer.render(scene, camera);
  }

  window.__courtyardDemo = {
    setState(patch) {
      Object.assign(state, patch);
      syncUi();
      renderFrame(0, true);
    },
    setPointer(nx, ny) {
      smooth.targetPointerX = nx;
      smooth.targetPointerY = ny;
      smooth.pointerX = nx;
      smooth.pointerY = ny;
      smooth.cursorUvX = nx * 0.5 + 0.5;
      smooth.cursorUvY = 0.5 - ny * 0.5;
      renderFrame(0, true);
    },
    setLanternUv(u, v, swingDeg = 0) {
      smooth.cursorUvX = Math.max(0, Math.min(1, u));
      smooth.cursorUvY = Math.max(0, Math.min(1, v));
      // Position the hanging ring above the flame UV coordinate
      smooth.lanternClientX = stageRect.left + smooth.cursorUvX * stageRect.width;
      smooth.lanternClientY = stageRect.top + (1 - smooth.cursorUvY) * stageRect.height - LANTERN_FLAME_OFFSET_Y;
      smooth.prevLanternX = smooth.lanternClientX;
      smooth.lanternSwingDeg = swingDeg;
      smooth.lanternSwingVel = 0;
      smooth.lanternVisible = state.cursorLightOn;
      renderFrame(0, true);
    },
    setLayersOrbit(yawDeg, pitchDeg) {
      smooth.orbitYawDeg = yawDeg;
      smooth.orbitPitchDeg = pitchDeg;
      renderFrame(0, true);
    },
    stepRender(simTimeSec) {
      if (typeof simTimeSec === 'number') simTime = simTimeSec;
      renderFrame(0, true);
    },
    isReady: () => true,
    getState: () => ({ ...state }),
  };

  renderFrame(0, true);

  if (!parsed.manualClock) {
    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - lastNow) * 0.001));
      lastNow = now;
      renderFrame(dt, false);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
}

void bootstrap();
