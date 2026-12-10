export const FAR_VERT = /* glsl */ `
  uniform vec2 uFarPadScale; // (padX, padY) overscan scale so far sky extends seamlessly past top/edges
  uniform float uFarShiftY;  // upward sky shift so starry sky / sunlit canopy fills top edge completely
  varying vec2 vUv;
  void main() {
    // Remap padded geometry UV back to exact [0..1] image UV in the core, clamping smoothly past top/sides
    vec2 centered = (uv - 0.5) * uFarPadScale + 0.5;
    vUv = vec2(centered.x, centered.y - uFarShiftY);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

export const FAR_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D uFarDay;
  uniform sampler2D uFarNight;
  uniform float uTimeOfDay;
  uniform float uTime;
  uniform int uViewMode; // 0=lit, 1=depth, 2=normals, 3=deltas

  varying vec2 vUv;

  vec3 srgbToLinear(vec3 c) {
    return pow(max(c, vec3(0.0)), vec3(2.2));
  }

  vec3 linearToSrgb(vec3 c) {
    return pow(max(c, vec3(0.0)), vec3(1.0 / 2.2));
  }

  vec3 acesFilm(vec3 x) {
    float a = 2.51;
    float b = 0.03;
    float c = 2.43;
    float d = 0.59;
    float e = 0.14;
    return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
  }

  void main() {
    if (uViewMode == 1) {
      gl_FragColor = vec4(vec3(0.05, 0.06, 0.09), 1.0);
      return;
    }
    if (uViewMode == 2) {
      gl_FragColor = vec4(0.5, 0.5, 1.0, 1.0);
      return;
    }
    if (uViewMode == 3) {
      gl_FragColor = vec4(0.01, 0.012, 0.02, 1.0);
      return;
    }

    // Subtle waterfall mist drift in the central-left valley opening
    float valleyMask = smoothstep(0.66, 0.54, vUv.y) * smoothstep(0.32, 0.44, vUv.y) * smoothstep(0.54, 0.38, vUv.x);
    vec2 sampleUv = vUv;
    sampleUv.y += sin(uTime * 1.4 + vUv.x * 28.0) * 0.0006 * valleyMask;

    vec3 dayLin = srgbToLinear(texture2D(uFarDay, sampleUv).rgb);
    vec3 nightLin = srgbToLinear(texture2D(uFarNight, sampleUv).rgb);

    // Smooth day -> golden hour -> twilight -> deep enchanted night progression
    float goldenBell = exp(-pow((uTimeOfDay - 0.30) / 0.24, 2.0));
    float twilightBell = exp(-pow((uTimeOfDay - 0.64) / 0.20, 2.0));
    float nightBlend = smoothstep(0.36, 0.90, uTimeOfDay);

    // Morning is crisp daylight; golden hour warms the sunlit sky & valley
    vec3 morningLift = dayLin * mix(vec3(0.98, 1.00, 1.04), vec3(1.10, 0.99, 0.88), goldenBell);
    vec3 nightDeep = nightLin * vec3(0.56, 0.66, 0.84);

    vec3 color = mix(morningLift, nightDeep, nightBlend);

    // Rose-violet dusk horizon glow at twilight
    vec3 twilightTint = vec3(1.06, 0.76, 0.90);
    color = mix(color, color * twilightTint + vec3(0.045, 0.018, 0.042) * smoothstep(0.25, 0.85, vUv.y), twilightBell * 0.55);

    // Gentle star twinkle in upper dark night sky
    float skyTop = smoothstep(0.68, 0.94, vUv.y);
    float nightLum = dot(nightLin, vec3(0.299, 0.587, 0.114));
    float starSpot = smoothstep(0.22, 0.50, nightLum) * skyTop * smoothstep(0.65, 0.98, uTimeOfDay);
    float twinkle = 0.70 + 0.55 * sin(uTime * 2.6 + vUv.x * 95.0 + vUv.y * 130.0);
    color += vec3(0.18, 0.24, 0.36) * starSpot * twinkle;

    // Preserve faithful saturation & dynamic range without crushing midtones
    color = mix(clamp(color, 0.0, 1.0), acesFilm(color * 1.18), 0.35);
    gl_FragColor = vec4(linearToSrgb(color), 1.0);
  }
`;

export const MID_VERT = /* glsl */ `
  uniform sampler2D uAuxMap; // R = smooth depth, G = raw depth, B = water mask
  uniform float uReliefScale;
  uniform float uCamZ;

  varying vec2 vUv;
  varying float vDepthSmooth;
  varying vec3 vWorldPos;

  void main() {
    vUv = uv;
    float dSmooth = texture2D(uAuxMap, uv).r;
    vDepthSmooth = dSmooth;

    // Place depth smoothly around z = 0 (midground courtyard)
    float z = (dSmooth - 0.50) * uReliefScale;

    // Exact projective XY compensation around (0, 0, uCamZ):
    // guarantees 1:1 zero-distortion pixel alignment at center mouse while giving true 3D perspective parallax!
    float projScale = (uCamZ - z) / uCamZ;
    vec3 displaced = vec3(position.x * projScale, position.y * projScale, z);

    vec4 worldPos = modelMatrix * vec4(displaced, 1.0);
    vWorldPos = worldPos.xyz;
    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

export const MID_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D uDayOff;      // RGBA: RGB = day lights off, A = midground cutout alpha
  uniform sampler2D uNightOff;    // RGB: moonlit night all lights off
  uniform sampler2D uDeltaInt;    // RGB: isolated linear interior windows light delta
  uniform sampler2D uDeltaLamps;  // RGB: isolated linear exterior lamps light delta
  uniform sampler2D uNormalMap;   // RGB: camera-space 3D normal map (+x teal, -x red, +y green, +z blue)
  uniform sampler2D uAuxMap;      // R = smooth depth, G = raw depth, B = water mask

  uniform float uTimeOfDay;       // 0=morning, 0.28=golden, 0.65=twilight, 1.0=night
  uniform float uInterior;        // 0..1.4
  uniform float uLamps;           // 0..1.4
  uniform float uTime;
  uniform float uCursorLight;     // 0 or 1
  uniform vec2 uCursorUv;         // normalized [0..1] over courtyard plane
  uniform int uViewMode;          // 0=lit, 1=depth, 2=normals, 3=deltas

  varying vec2 vUv;
  varying float vDepthSmooth;
  varying vec3 vWorldPos;

  vec3 srgbToLinear(vec3 c) {
    return pow(max(c, vec3(0.0)), vec3(2.2));
  }

  vec3 linearToSrgb(vec3 c) {
    return pow(max(c, vec3(0.0)), vec3(1.0 / 2.2));
  }

  vec3 acesFilm(vec3 x) {
    float a = 2.51;
    float b = 0.03;
    float c = 2.43;
    float d = 0.59;
    float e = 0.14;
    return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
  }

  vec3 decodeNormal(vec3 enc) {
    // Nano Banana 3 camera-space normal convention:
    // +x right = teal (0, 0.5, 0.5) => nx = -(r*2 - 1)
    // +y up    = light green (0.5, 1, 0.5) => ny = g*2 - 1
    // +z view  = light blue (0.5, 0.5, 1) => nz = b*2 - 1
    vec3 n = vec3(-(enc.r * 2.0 - 1.0), enc.g * 2.0 - 1.0, enc.b * 2.0 - 1.0);
    float len = length(n);
    return len > 0.001 ? n / len : vec3(0.0, 0.0, 1.0);
  }

  void main() {
    vec4 daySample = texture2D(uDayOff, vUv);
    float alpha = daySample.a;
    if (alpha < 0.02) discard;

    vec3 aux = texture2D(uAuxMap, vUv).rgb;
    float rawDepth = aux.g;
    float waterMask = aux.b;
    vec3 normEnc = texture2D(uNormalMap, vUv).rgb;

    if (uViewMode == 1) {
      // Depth inspector with subtle contour bands
      float bands = smoothstep(0.92, 0.99, abs(sin(rawDepth * 3.14159 * 18.0))) * 0.08;
      vec3 dCol = mix(vec3(0.06, 0.10, 0.22), vec3(0.96, 0.98, 1.0), rawDepth) + vec3(bands * 0.6, bands * 0.85, bands);
      gl_FragColor = vec4(dCol, alpha);
      return;
    }

    if (uViewMode == 2) {
      gl_FragColor = vec4(normEnc, alpha);
      return;
    }

    // Subtle live canal water ripple UV perturbation (strictly inside waterMask!)
    vec2 lightUv = vUv;
    float rippleWave = 0.0;
    if (waterMask > 0.01) {
      float w1 = sin(vUv.y * 135.0 - uTime * 2.2 + vUv.x * 24.0);
      float w2 = sin(vUv.y * 78.0 + uTime * 1.65 - vUv.x * 38.0);
      rippleWave = (w1 * 0.6 + w2 * 0.4);
      lightUv.x += rippleWave * 0.0022 * waterMask;
      lightUv.y += w2 * 0.0007 * waterMask;
    }

    vec3 dInt = srgbToLinear(texture2D(uDeltaInt, lightUv).rgb);
    vec3 dLmp = srgbToLinear(texture2D(uDeltaLamps, lightUv).rgb);

    // Organic subtle flame/hearth breathing so lamps & library feel alive
    float lampFlicker = 1.0
      + 0.035 * sin(uTime * 3.7 + vUv.x * 23.0 + vUv.y * 14.0)
      + 0.022 * sin(uTime * 6.3 - vUv.x * 41.0);
    float interiorBreath = 1.0 + 0.018 * sin(uTime * 1.8 + vUv.x * 9.0 + vUv.y * 7.0);

    // Warm calibrated light transport gains (brighter contrast at night, natural balanced lift by day)
    float nightBlend = smoothstep(0.36, 0.90, uTimeOfDay);
    float goldenBell = exp(-pow((uTimeOfDay - 0.30) / 0.24, 2.0));
    float twilightBell = exp(-pow((uTimeOfDay - 0.64) / 0.20, 2.0));

    float intGain = mix(1.22, 1.50, nightBlend) * interiorBreath;
    float lmpGain = mix(1.25, 1.62, nightBlend) * lampFlicker;

    // Slight shimmering sparkle on water reflections when lamps/interior are on
    float waterSparkle = 1.0 + waterMask * (0.16 * rippleWave + 0.10 * sin(uTime * 4.5 + vUv.x * 65.0));

    vec3 interiorAdd = dInt * uInterior * intGain * vec3(1.08, 0.97, 0.82) * waterSparkle;
    vec3 lampsAdd = dLmp * uLamps * lmpGain * vec3(1.12, 0.96, 0.78) * waterSparkle;

    if (uViewMode == 3) {
      vec3 vis = mix(clamp((interiorAdd + lampsAdd) * 1.25, 0.0, 1.0), acesFilm((interiorAdd + lampsAdd) * 1.65), 0.45);
      gl_FragColor = vec4(linearToSrgb(vis), alpha);
      return;
    }

    vec3 dayLin = srgbToLinear(texture2D(uDayOff, mix(vUv, lightUv, waterMask * 0.45)).rgb);
    vec3 nightLin = srgbToLinear(texture2D(uNightOff, mix(vUv, lightUv, waterMask * 0.45)).rgb);

    vec3 N = decodeNormal(normEnc);
    if (waterMask > 0.02) {
      N = normalize(N + vec3(rippleWave * 0.14 * waterMask, 0.0, rippleWave * 0.08 * waterMask));
    }

    // Time-of-Day directional key light grazing via our 3D normal map!
    vec3 sunDir = normalize(vec3(-0.62, mix(0.68, 0.38, goldenBell), 0.45));
    vec3 moonDir = normalize(vec3(-0.55, 0.65, 0.52));
    float ndlSun = max(0.0, dot(N, sunDir));
    float ndlMoon = max(0.0, dot(N, moonDir));

    // Morning: crisp airy daylight matching day_lights_off. Golden Hour: luminous sunlit warmth matching original!
    vec3 morningBase = dayLin * vec3(0.97, 1.00, 1.04) * (0.96 + 0.08 * ndlSun);
    vec3 goldenBase = dayLin * vec3(1.09, 0.98, 0.87) * (0.95 + 0.14 * ndlSun);
    vec3 dayGraded = mix(morningBase, goldenBase, goldenBell);

    // Enchanted Moonlit Night: dramatic velvety midnight blue so turning lamps & windows ON transforms the scene!
    float nightAmbient = mix(0.38, 0.58, ndlMoon);
    vec3 nightGraded = nightLin * vec3(0.46, 0.60, 0.84) * (nightAmbient / 0.48);
    // Subtle silver moonlight specular glint on wet cobblestones & canal water (+y upward normal)
    float upFacing = smoothstep(0.55, 0.95, N.y);
    float wetGlint = pow(max(0.0, dot(N, normalize(moonDir + vec3(0.0, 0.0, 1.0)))), 14.0);
    nightGraded += vec3(0.04, 0.075, 0.13) * wetGlint * (0.35 * upFacing + 0.85 * waterMask);

    vec3 baseColor = mix(dayGraded, nightGraded, nightBlend);

    // Romantic twilight violet-amber crossfade
    vec3 duskShift = mix(vec3(0.88, 0.68, 0.88), vec3(1.10, 0.78, 0.72), ndlSun);
    baseColor = mix(baseColor, baseColor * duskShift, twilightBell * 0.48);

    // Combine linear base + physically isolated interior & exterior lights
    vec3 litColor = baseColor + interiorAdd + lampsAdd;

    // Gentle warm highlight roll-off / bloom lift on peak glowing lamp filaments & windows
    float emLum = dot(interiorAdd + lampsAdd, vec3(0.299, 0.587, 0.114));
    litColor += (interiorAdd + lampsAdd) * smoothstep(0.28, 0.95, emLum) * 0.24;

    // Optional Interactive 3D Cursor Lantern driven by real depth + 3D normal map!
    // Generous cozy handheld lantern pool: bright golden flame core smoothly fading through amber
    if (uCursorLight > 0.01) {
      float cursorDepth = texture2D(uAuxMap, clamp(uCursorUv, 0.02, 0.98)).r;
      vec3 fragP = vec3(vUv.x * 0.5625, vUv.y, rawDepth * 0.38);
      vec3 lightP = vec3(uCursorUv.x * 0.5625, uCursorUv.y, cursorDepth * 0.38 + 0.12);
      vec3 L = lightP - fragP;
      float dist = length(L);
      float dist2d = length((vUv - uCursorUv) * vec2(0.5625, 1.0));
      vec3 Ldir = L / max(dist, 0.001);

      // Smooth radial gradient: brightest right around the lantern, wider warm halo, fading cleanly to zero
      float radialEnv = smoothstep(0.47, 0.0, dist2d);
      radialEnv = pow(radialEnv, 1.55);
      float hotCore = exp(-dist2d * dist2d * 72.0) * 1.18;
      float invSq = 1.0 / (1.0 + dist * dist * 58.0);
      float atten = (invSq * 0.92 + hotCore) * radialEnv;

      float ndl = max(0.0, dot(N, Ldir)) * 0.85 + 0.15;
      vec3 H = normalize(Ldir + vec3(0.0, 0.0, 1.0));
      float spec = pow(max(0.0, dot(N, H)), 28.0) * (0.24 + 0.80 * upFacing + 1.0 * waterMask);
      vec3 albedoEst = clamp(dayLin * 1.08, 0.05, 0.94);

      // Warm cream-gold right at the flame core, transitioning smoothly into rich golden amber
      vec3 lanternTint = mix(vec3(1.25, 0.64, 0.22), vec3(1.48, 1.12, 0.68), smoothstep(0.24, 0.0, dist2d));
      float cursorFlicker = 0.96 + 0.04 * sin(uTime * 7.2) + 0.025 * sin(uTime * 13.4);
      float cursorBoost = mix(0.65, 1.55, nightBlend) * cursorFlicker;
      litColor += (albedoEst * ndl + vec3(spec * 0.52)) * lanternTint * atten * cursorBoost * uCursorLight;
    }

    // Soft highlight compression (keeps painted midtones 1:1 faithful while preventing bright lamps from clipping harshly)
    vec3 mapped = litColor / (1.0 + max(vec3(0.0), litColor - 0.82) * 0.52);
    mapped = mix(clamp(mapped, 0.0, 1.0), acesFilm(litColor * 1.15), 0.24);
    float vig = 1.0 - smoothstep(0.62, 1.18, length((vUv - 0.5) * vec2(1.05, 0.95))) * 0.08;
    mapped *= vig;

    gl_FragColor = vec4(linearToSrgb(mapped), alpha);
  }
`;

export const FG_VERT = /* glsl */ `
  uniform float uTime;
  uniform float uLayerZ;
  uniform float uCamZ;

  varying vec2 vUv;

  void main() {
    vUv = uv;
    // Gentle organic breeze sway anchored near left canvas border so stems never detach!
    float swayReach = smoothstep(0.0, 0.42, uv.x);
    float topCluster = smoothstep(0.65, 0.85, uv.y);
    float botCluster = smoothstep(0.45, 0.25, uv.y);
    float breeze = sin(uTime * 1.35 + uv.y * 5.2 + uv.x * 4.0) * 0.0042
                 + sin(uTime * 2.45 - uv.y * 7.8) * 0.0018;

    vec3 pos = position;
    pos.x += breeze * swayReach * (topCluster * 1.15 + botCluster * 0.85);
    pos.y += breeze * 0.55 * swayReach * topCluster;

    float projScale = (uCamZ - uLayerZ) / uCamZ;
    vec3 displaced = vec3(pos.x * projScale, pos.y * projScale, uLayerZ);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(displaced, 1.0);
  }
`;

export const FG_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D uFgDay;
  uniform sampler2D uFgNight;
  uniform sampler2D uFgLamps;
  uniform float uTimeOfDay;
  uniform float uLamps;
  uniform float uTime;
  uniform float uCursorLight;
  uniform vec2 uCursorUv;
  uniform int uViewMode;

  varying vec2 vUv;

  vec3 srgbToLinear(vec3 c) {
    return pow(max(c, vec3(0.0)), vec3(2.2));
  }

  vec3 linearToSrgb(vec3 c) {
    return pow(max(c, vec3(0.0)), vec3(1.0 / 2.2));
  }

  vec3 acesFilm(vec3 x) {
    float a = 2.51;
    float b = 0.03;
    float c = 2.43;
    float d = 0.59;
    float e = 0.14;
    return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
  }

  void main() {
    vec4 daySample = texture2D(uFgDay, vUv);
    float alpha = daySample.a;
    if (alpha < 0.03) discard;

    if (uViewMode == 1) {
      gl_FragColor = vec4(vec3(0.95, 0.97, 1.0), alpha);
      return;
    }
    if (uViewMode == 2) {
      gl_FragColor = vec4(0.45, 0.72, 0.90, alpha);
      return;
    }

    vec3 lmpDelta = srgbToLinear(texture2D(uFgLamps, vUv).rgb);
    float nightBlend = smoothstep(0.36, 0.90, uTimeOfDay);
    float goldenBell = exp(-pow((uTimeOfDay - 0.30) / 0.24, 2.0));
    float twilightBell = exp(-pow((uTimeOfDay - 0.64) / 0.20, 2.0));
    float lampFlicker = 1.0 + 0.03 * sin(uTime * 3.7 + vUv.y * 12.0);
    vec3 lampRim = lmpDelta * uLamps * mix(0.85, 1.35, nightBlend) * lampFlicker * vec3(1.10, 0.95, 0.78);

    if (uViewMode == 3) {
      gl_FragColor = vec4(linearToSrgb(acesFilm(lampRim * 1.45)), alpha);
      return;
    }

    vec3 dayLin = srgbToLinear(daySample.rgb);
    vec3 nightLin = srgbToLinear(texture2D(uFgNight, vUv).rgb);

    vec3 dayGraded = mix(dayLin * vec3(0.98, 1.00, 1.03), dayLin * vec3(1.08, 0.98, 0.88), goldenBell);
    vec3 nightGraded = nightLin * vec3(0.45, 0.58, 0.82);
    vec3 col = mix(dayGraded, nightGraded, nightBlend);
    col = mix(col, col * vec3(0.94, 0.72, 0.86), twilightBell * 0.46);

    col += lampRim;

    // Warm edge rim on bottom-left flowers when exterior lamps are on at night
    float botFlower = smoothstep(0.45, 0.12, vUv.y) * smoothstep(0.05, 0.28, vUv.x);
    col += dayLin * vec3(0.32, 0.18, 0.05) * botFlower * uLamps * nightBlend * 0.38;

    if (uCursorLight > 0.01) {
      float d = length((vUv - uCursorUv) * vec2(0.5625, 1.0));
      float radialEnv = smoothstep(0.45, 0.0, d);
      radialEnv = pow(radialEnv, 1.55);
      float hotCore = exp(-d * d * 70.0) * 1.12;
      float atten = (0.90 / (1.0 + d * d * 56.0) + hotCore) * radialEnv;
      vec3 lanternTint = mix(vec3(1.24, 0.64, 0.22), vec3(1.45, 1.10, 0.66), smoothstep(0.22, 0.0, d));
      col += dayLin * lanternTint * atten * mix(0.60, 1.40, nightBlend) * uCursorLight;
    }

    vec3 mapped = col / (1.0 + max(vec3(0.0), col - 0.82) * 0.52);
    mapped = mix(clamp(mapped, 0.0, 1.0), acesFilm(col * 1.15), 0.24);
    gl_FragColor = vec4(linearToSrgb(mapped), alpha);
  }
`;

export const BEAM_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

export const BEAM_FRAG = /* glsl */ `
  precision highp float;

  uniform float uTimeOfDay;
  uniform float uTime;
  uniform float uEnabled;

  varying vec2 vUv;

  void main() {
    if (uEnabled < 0.01) discard;

    // Radiate from upper-left sun / moon gap in canopy
    vec2 origin = vec2(0.24, 0.90);
    vec2 dir = vUv - origin;
    float dist = length(dir);
    float angle = atan(dir.y, dir.x);

    // Focus beams down-right into the courtyard
    float cone = smoothstep(-2.45, -1.65, angle) * smoothstep(-0.08, -0.55, angle);
    float radial = smoothstep(0.02, 0.14, dist) * (1.0 - smoothstep(0.36, 0.98, dist));

    float rays = 0.0;
    rays += pow(0.5 + 0.5 * sin(angle * 19.0 + uTime * 0.22), 3.0) * 0.55;
    rays += pow(0.5 + 0.5 * sin(angle * 31.0 - uTime * 0.17 + 1.4), 4.0) * 0.35;
    rays += pow(0.5 + 0.5 * sin(angle * 11.0 + uTime * 0.11 + 2.8), 2.0) * 0.30;

    float nightBlend = smoothstep(0.40, 0.88, uTimeOfDay);
    float goldenBell = exp(-pow((uTimeOfDay - 0.28) / 0.25, 2.0));

    vec3 dayBeam = mix(vec3(1.0, 0.95, 0.82), vec3(1.0, 0.78, 0.42), goldenBell);
    vec3 nightBeam = vec3(0.46, 0.68, 1.0);
    vec3 beamColor = mix(dayBeam, nightBeam, nightBlend);

    float strength = mix(0.20 + 0.12 * goldenBell, 0.16, nightBlend);
    float intensity = cone * radial * rays * strength * uEnabled;
    if (intensity < 0.002) discard;

    gl_FragColor = vec4(beamColor * intensity, intensity);
  }
`;

export const PARTICLE_VERT = /* glsl */ `
  attribute float aPhase;
  attribute float aSize;

  uniform float uTime;
  uniform float uPixelRatio;
  uniform float uEnabled;

  varying float vTwinkle;
  varying float vPhase;

  void main() {
    vPhase = aPhase;
    vec3 p = position;
    p.x += sin(uTime * (0.45 + fract(aPhase) * 0.4) + aPhase * 6.28) * 0.045;
    p.y += cos(uTime * (0.38 + fract(aPhase * 1.7) * 0.35) + aPhase * 9.1) * 0.055;

    vTwinkle = 0.35 + 0.65 * pow(0.5 + 0.5 * sin(uTime * (1.8 + fract(aPhase * 2.3) * 1.6) + aPhase * 12.56), 2.0);

    vec4 mvPos = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mvPos;
    gl_PointSize = aSize * uPixelRatio * uEnabled * (4.0 / max(1.0, -mvPos.z));
  }
`;

export const PARTICLE_FRAG = /* glsl */ `
  precision highp float;

  uniform float uTimeOfDay;
  uniform float uLamps;
  uniform float uEnabled;

  varying float vTwinkle;
  varying float vPhase;

  void main() {
    if (uEnabled < 0.01) discard;
    float d = length(gl_PointCoord - 0.5) * 2.0;
    if (d > 1.0) discard;
    float core = exp(-d * d * 5.2);

    float nightBlend = smoothstep(0.35, 0.85, uTimeOfDay);
    vec3 dayMote = vec3(1.0, 0.94, 0.72);
    vec3 firefly = mix(vec3(1.0, 0.80, 0.34), vec3(0.68, 0.96, 0.58), fract(vPhase * 3.7));
    vec3 col = mix(dayMote, firefly, nightBlend);

    float alpha = core * vTwinkle * mix(0.28, 0.88, nightBlend) * (0.75 + 0.25 * clamp(uLamps, 0.0, 1.0)) * uEnabled;
    gl_FragColor = vec4(col * alpha, alpha);
  }
`;
