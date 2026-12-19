import * as THREE from "three";

/* ============================================================
 *  一、手势状态（由 ml5 HandPose 每帧更新）
 * ============================================================ */
const hand = {
  present: false,
  openness: 0, // 0 = 握拳, 1 = 完全张开
  x: 0.5, // 镜像后的归一化横向位置: 0 = 左, 1 = 右
  y: 0.5, // 归一化垂直位置: 0 = 上, 1 = 下
  pointing: false, // 只伸出单根手指（旋转模式）
  pinchActive: false, // 拇指+食指捏合姿态（无操作模式，避免误触发其他手势）
  smoothOpen: 0,
  smoothX: 0.5,
  smoothY: 0.5,
};

/* ---------- 手势动作：一次动作 = 一步，可叠加 ---------- */
// 进入"张开"区域 → 放大一步；进入"握拳"区域 → 缩小一步；
// 回到中立区域后重新武装，不连续触发。
const OPEN_T = 0.65; // 判定为"张开"的阈值
const FIST_T = 0.35; // 判定为"握拳"的阈值
const STABLE = 4; // 连续 N 帧稳定才确认动作，防误触
const gesture = { band: "neutral", pending: "neutral", count: 0 };

/* ---------- 模型状态（缩放只有两个层级：远景 / 近景） ---------- */
const ZOOM_OUT = 1.0; // 远景层级（默认）：宇宙缤纷明亮
const ZOOM_IN = 2.1; // 近景层级：照片完全展开
const MOVE_SENS = 3.0; // 手掌平移灵敏度
let modelScale = 1;
let modelX = 0;
let lastMoveX = null;
let zoomFx = 0; // 缩放瞬间的高亮反馈
let spinSpeed = 0.06; // 当前自转速度

/* ---------- 单指旋转 ---------- */
const ROT_Y_SENS = 6.28; // 水平拖过整个画面宽度 ≈ 旋转 360°
const ROT_X_SENS = 3.14; // 垂直拖过整个画面高度 ≈ 俯仰 180°
const PITCH_LIMIT = Math.PI * 0.49;
let rotY = 0;
let rotX = 0;
let lastPX = null;
let lastPY = null;
let rotVel = 0; // 松手惯性
let autoRot = 0; // 自动旋转累积角

/* ============================================================
 *  二、three.js 场景
 * ============================================================ */
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.domElement.id = "scene";
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x04060f);
scene.fog = new THREE.FogExp2(0x04060f, 0.05);

const camera = new THREE.PerspectiveCamera(
  55,
  window.innerWidth / window.innerHeight,
  0.1,
  100
);
camera.position.set(0, 0.9, 8.0);
camera.lookAt(0, 0, 0);

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// 柔光圆点贴图（用于神经元 / 脉冲 / 星空）
function makeGlowTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d");
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, "rgba(255,255,255,1)");
  grad.addColorStop(0.35, "rgba(255,255,255,0.55)");
  grad.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}
const glowTex = makeGlowTexture();

// 更"实心"的点贴图：用于照片粒子，完全打开时成像更清晰锐利
function makeSharpTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d");
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, "rgba(255,255,255,1)");
  grad.addColorStop(0.5, "rgba(255,255,255,1)");
  grad.addColorStop(0.8, "rgba(255,255,255,0.35)");
  grad.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}
const sharpTex = makeSharpTexture();

// 背景粒子的缓慢性闪烁：注入逐粒子相位 + 时间 uniform，
// 每颗粒子按自己的相位与频率明暗起伏——暗时几乎熄灭、亮时全开，非常夸张
const uTime = { value: 0 };
function makeTwinkle(mat) {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = uTime;
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        "#include <common>\nattribute float aPhase;\nuniform float uTime;"
      )
      .replace(
        "#include <color_vertex>",
        "#include <color_vertex>\n#ifdef USE_COLOR\n  float twFreq = 0.9 + fract(aPhase * 7.31) * 1.8;\n  vColor *= 0.15 + 0.85 * (0.5 + 0.5 * sin(uTime * twFreq + aPhase));\n#endif"
      );
  };
  mat.customProgramCacheKey = () => "dustTwinkle";
  return mat;
}

// 外层 tiltGroup 负责手势控制（平移/缩放），内层 spinGroup 负责自转与呼吸。
const tiltGroup = new THREE.Group();
const spinGroup = new THREE.Group();
tiltGroup.add(spinGroup);
scene.add(tiltGroup);

/* ---------- 背景星空 ---------- */
let starField = null;
{
  const n = 400;
  const pos = [];
  for (let i = 0; i < n; i++) {
    const v = new THREE.Vector3().randomDirection().multiplyScalar(14 + Math.random() * 16);
    pos.push(v.x, v.y * 0.6, v.z);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  const m = new THREE.PointsMaterial({
    size: 0.08,
    map: glowTex,
    color: 0x8899bb,
    transparent: true,
    opacity: 0.5,
    depthWrite: false,
  });
  starField = new THREE.Points(g, m);
  scene.add(starField);
}

/* ---------- 彩色粒子宇宙：远景星云团 + 星尘铺满整个背景 ---------- */
const dustLayers = [];
{
  // —— 彩色星云团：十几个高饱和星云团铺满远景天空 ——
  const npos = [];
  const ncol = [];
  const nphase = [];
  for (let nb = 0; nb < 24; nb++) {
    const center = new THREE.Vector3()
      .randomDirection()
      .multiplyScalar(30 + Math.random() * 26);
    const hue = Math.random();
    const count = 600 + ((Math.random() * 400) | 0);
    const spread = 5 + Math.random() * 5;
    for (let i = 0; i < count; i++) {
      const p = new THREE.Vector3(
        gaussian() * spread,
        gaussian() * spread * 0.8,
        gaussian() * spread
      ).add(center);
      npos.push(p.x, p.y, p.z);
      const c = new THREE.Color().setHSL(
        (hue + (Math.random() - 0.5) * 0.14 + 1) % 1,
        0.9,
        0.65 + Math.random() * 0.25
      );
      ncol.push(c.r, c.g, c.b);
      nphase.push(Math.random() * Math.PI * 2);
    }
  }
  const ng = new THREE.BufferGeometry();
  ng.setAttribute("position", new THREE.Float32BufferAttribute(npos, 3));
  ng.setAttribute("color", new THREE.Float32BufferAttribute(ncol, 3));
  ng.setAttribute("aPhase", new THREE.Float32BufferAttribute(nphase, 1));
  const nm = makeTwinkle(
    new THREE.PointsMaterial({
      size: 1.1,
      map: glowTex,
      vertexColors: true,
      transparent: true,
      opacity: 0.7,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      sizeAttenuation: true,
      fog: false, // 不受雾影响，远景依然缤纷
    })
  );
  const nebula = new THREE.Points(ng, nm);
  scene.add(nebula);
  dustLayers.push({ ptsObj: nebula, drift: 0.006, baseOpacity: 0.7, phase: 0 });

  // —— 星尘：细小彩粒均匀散布全世界 ——
  const spos = [];
  const scol = [];
  const sphase = [];
  for (let i = 0; i < 7000; i++) {
    const v = new THREE.Vector3()
      .randomDirection()
      .multiplyScalar(16 + Math.random() * 40);
    v.y *= 0.85;
    spos.push(v.x, v.y, v.z);
    const c = new THREE.Color().setHSL(
      Math.random(),
      0.85,
      0.65 + Math.random() * 0.2
    );
    scol.push(c.r, c.g, c.b);
    sphase.push(Math.random() * Math.PI * 2);
  }
  const sg = new THREE.BufferGeometry();
  sg.setAttribute("position", new THREE.Float32BufferAttribute(spos, 3));
  sg.setAttribute("color", new THREE.Float32BufferAttribute(scol, 3));
  sg.setAttribute("aPhase", new THREE.Float32BufferAttribute(sphase, 1));
  const sm = makeTwinkle(
    new THREE.PointsMaterial({
      size: 0.3,
      map: glowTex,
      vertexColors: true,
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      sizeAttenuation: true,
      fog: false,
    })
  );
  const stars = new THREE.Points(sg, sm);
  scene.add(stars);
  dustLayers.push({ ptsObj: stars, drift: -0.01, baseOpacity: 0.85, phase: 2.1 });

  // —— 近景尘埃：较近的两层彩色粒子，提供视差与穿行感 ——
  const layerSpec = [
    { n: 1600, rMin: 10, rMax: 26, size: 0.07, opacity: 0.6, drift: 0.012, phase: 0 },
    { n: 900, rMin: 14, rMax: 34, size: 0.12, opacity: 0.5, drift: -0.008, phase: 2.1 },
    { n: 380, rMin: 9, rMax: 24, size: 0.22, opacity: 0.7, drift: 0.018, phase: 4.2 },
  ];
  for (const spec of layerSpec) {
    const pos = [];
    const col = [];
    const phase = [];
    for (let i = 0; i < spec.n; i++) {
      const v = new THREE.Vector3()
        .randomDirection()
        .multiplyScalar(spec.rMin + Math.random() * (spec.rMax - spec.rMin));
      v.y *= 0.85;
      pos.push(v.x, v.y, v.z);
      const c = new THREE.Color().setHSL(
        Math.random(),
        0.65 + Math.random() * 0.25,
        0.55 + Math.random() * 0.2
      );
      col.push(c.r, c.g, c.b);
      phase.push(Math.random() * Math.PI * 2);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
    g.setAttribute("aPhase", new THREE.Float32BufferAttribute(phase, 1));
    const m = makeTwinkle(
      new THREE.PointsMaterial({
        size: spec.size,
        map: glowTex,
        vertexColors: true,
        transparent: true,
        opacity: spec.opacity,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        sizeAttenuation: true,
      })
    );
    const ptsObj = new THREE.Points(g, m);
    scene.add(ptsObj);
    dustLayers.push({ ptsObj, drift: spec.drift, baseOpacity: spec.opacity, phase: spec.phase });
  }
}

/* ============================================================
 *  三、神经网络模型：神经元簇 + 突触连线 + 信号脉冲
 * ============================================================ */
function gaussian() {
  let u = 0, v = 0;
  while (!u) u = Math.random();
  while (!v) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

const HUES = [0.52, 0.58, 0.75, 0.85, 0.45, 0.65, 0.9]; // 青/蓝/紫/粉系

// 1 个核心簇 + 6 个环绕簇（椭球分布），模拟"集中区域"
const CORE_COUNT = 130, OUTER_COUNT = 90; // 每个聚集区的神经元数量
const CORE_SPREAD = 0.55, OUTER_SPREAD = 0.38; // 散布范围（越小越集中）

const clusterCenters = [new THREE.Vector3(0, 0, 0)];
for (let i = 0; i < 6; i++) {
  const theta = (i / 6) * Math.PI * 2;
  clusterCenters.push(
    new THREE.Vector3(
      Math.cos(theta) * 3.0,
      Math.sin(theta * 2) * 1.1,
      Math.sin(theta) * 2.4
    )
  );
}

const neurons = []; // { base, phase }
const neuronColors = [];

clusterCenters.forEach((center, ci) => {
  const count = ci === 0 ? CORE_COUNT : OUTER_COUNT;
  const spread = ci === 0 ? CORE_SPREAD : OUTER_SPREAD;
  const hue = HUES[ci % HUES.length];
  for (let i = 0; i < count; i++) {
    const base = new THREE.Vector3(
      center.x + gaussian() * spread,
      center.y + gaussian() * spread * 0.8,
      center.z + gaussian() * spread
    );
    const color = new THREE.Color().setHSL(
      (hue + (Math.random() - 0.5) * 0.06 + 1) % 1,
      0.7,
      0.55 + Math.random() * 0.25
    );
    neurons.push({ base, phase: Math.random() * Math.PI * 2 });
    neuronColors.push(color.r, color.g, color.b);
  }
});

const neuronGeo = new THREE.BufferGeometry();
const posArr = new Float32Array(neurons.length * 3);
neurons.forEach((n, i) => {
  posArr[i * 3] = n.base.x;
  posArr[i * 3 + 1] = n.base.y;
  posArr[i * 3 + 2] = n.base.z;
});
neuronGeo.setAttribute("position", new THREE.BufferAttribute(posArr, 3));
neuronGeo.setAttribute("color", new THREE.Float32BufferAttribute(neuronColors, 3));
const neuronMat = new THREE.PointsMaterial({
  size: 0.14,
  map: glowTex,
  vertexColors: true,
  transparent: true,
  opacity: 0.95,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
  sizeAttenuation: true,
});
spinGroup.add(new THREE.Points(neuronGeo, neuronMat));

/* ---------- 照片光点：每张照片平时收拢为所在聚集区的一颗大光点，放大后"打开"成照片 ---------- */
const PHOTO_DIR = "photos";
const CORE_PHOTO = "IMG_0309.jpg"; // 核心聚集区的照片
const OUTER_PHOTOS = [ // 依次放入外围聚集区；多于照片数的聚集区保留普通光核
  "IMG_0256.jpg",
  "IMG_0717.jpg",
  "IMG_0781.jpg",
  "IMG_1586.jpg",
  "IMG_1752.jpg",
];
const PHOTO_SIZE = 2.0; // 打开后的照片点云最大边长
const PHOTO_WAVE_AMP = 0.45; // 曲面景深：波浪弯曲幅度（前后总跨度）
const PHOTO_WAVES = 1.25; // 沿对角线的起伏次数（前后穿越的层数感）
const PHOTO_DEPTH = 0.05; // 曲面上的轻微粒子散布
const PHOTO_FLOAT = 0.25; // 少量粒子飘出的深度尺度
const PHOTO_FLOAT_RATIO = 0.08; // 前后飘出粒子的比例
const PHOTO_RELIEF = 0.08; // 亮度浮雕：越亮的粒子越靠前
const PHOTO_EDGE_FADE = 0.6; // 边缘溶解：边缘粒子按概率丢弃的强度
const PHOTO_EDGE_FRAY = 0.35; // 边缘粒子向外飘散的最大距离
const PHOTO_CENTER_BRIGHT = 1.35; // 中心亮度增益（>1 提亮）
const PHOTO_EDGE_BRIGHT = 0.55; // 边缘亮度（渐暗）
const OUTER_SAMPLE = 440; // 外围照片采样分辨率（控制总粒子数与性能）
const PHOTO_OPEN_MIN = 1.3; // 模型缩放达到此值开始打开
const PHOTO_OPEN_MAX = 2.1; // 达到此值完全打开
let photoOpen = 0; // 0 = 收拢为一个光点, 1 = 完全展开为照片（所有照片共用）
const photos = []; // 每张照片: { center, base, posAttr, colAttr, colBase, mat, seedMat, seedSize }

// 外围聚集区中心的明亮"核"：已被照片占据的聚集区改用照片种子光点
const nucleusGeo = new THREE.BufferGeometry();
{
  const pos = [];
  const col = [];
  clusterCenters.forEach((c, ci) => {
    if (ci === 0) return; // 跳过核心区
    if (ci <= OUTER_PHOTOS.length) return; // 该聚集区由照片光点占据
    pos.push(c.x, c.y, c.z);
    const nc = new THREE.Color().setHSL(HUES[ci % HUES.length], 0.75, 0.72);
    col.push(nc.r, nc.g, nc.b);
  });
  nucleusGeo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  nucleusGeo.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
}
const nucleusMat = new THREE.PointsMaterial({
  size: 0.55,
  map: glowTex,
  vertexColors: true,
  transparent: true,
  opacity: 0.9,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
});
spinGroup.add(new THREE.Points(nucleusGeo, nucleusMat));

/* ---------- 突触连线：簇内近邻 + 簇间长连接 ---------- */
const clusterRanges = [];
{
  let idx = 0;
  clusterCenters.forEach((_, ci) => {
    const count = ci === 0 ? CORE_COUNT : OUTER_COUNT;
    clusterRanges.push({ start: idx, end: idx + count });
    idx += count;
  });
}

const segs = []; // [neuronIndexA, neuronIndexB]
const segKeys = new Set();
function addSeg(i, j) {
  const key = i < j ? `${i}-${j}` : `${j}-${i}`;
  if (i === j || segKeys.has(key)) return;
  segKeys.add(key);
  segs.push([i, j]);
}
const randIn = (r) => r.start + ((Math.random() * (r.end - r.start)) | 0);

clusterRanges.forEach(({ start, end }) => {
  for (let i = start; i < end; i++) {
    const near = [];
    for (let j = start; j < end; j++) {
      if (i === j) continue;
      near.push([neurons[i].base.distanceToSquared(neurons[j].base), j]);
    }
    near.sort((a, b) => a[0] - b[0]);
    addSeg(i, near[0][1]);
    addSeg(i, near[1][1]);
  }
});
for (let c = 1; c <= 6; c++) {
  for (let k = 0; k < 5; k++) addSeg(randIn(clusterRanges[0]), randIn(clusterRanges[c]));
}
for (let c = 1; c <= 6; c++) {
  const next = c === 6 ? 1 : c + 1;
  for (let k = 0; k < 4; k++) addSeg(randIn(clusterRanges[c]), randIn(clusterRanges[next]));
}

const lineGeo = new THREE.BufferGeometry();
const linePos = new Float32Array(segs.length * 6);
const lineCol = new Float32Array(segs.length * 6);
segs.forEach(([i, j], k) => {
  linePos.set([neurons[i].base.x, neurons[i].base.y, neurons[i].base.z,
               neurons[j].base.x, neurons[j].base.y, neurons[j].base.z], k * 6);
  for (let d = 0; d < 3; d++) {
    lineCol[k * 6 + d] = neuronColors[i * 3 + d] * 0.55;
    lineCol[k * 6 + 3 + d] = neuronColors[j * 3 + d] * 0.55;
  }
});
lineGeo.setAttribute("position", new THREE.BufferAttribute(linePos, 3));
lineGeo.setAttribute("color", new THREE.BufferAttribute(lineCol, 3));
const lineAttr = lineGeo.attributes.position;
const lineMat = new THREE.LineBasicMaterial({
  vertexColors: true,
  transparent: true,
  opacity: 0.35,
  blending: THREE.AdditiveBlending,
  depthWrite: false,
});
spinGroup.add(new THREE.LineSegments(lineGeo, lineMat));

/* ---------- 沿突触游走的信号脉冲 ---------- */
const PULSE_COUNT = 36;
const pulseGeo = new THREE.BufferGeometry();
const pulsePos = new Float32Array(PULSE_COUNT * 3);
pulseGeo.setAttribute("position", new THREE.BufferAttribute(pulsePos, 3));
spinGroup.add(
  new THREE.Points(
    pulseGeo,
    new THREE.PointsMaterial({
      size: 0.22,
      map: glowTex,
      color: 0xbfe8ff,
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    })
  )
);
const pulses = [];
function respawnPulse(p, randomT = false) {
  const [i, j] = segs[(Math.random() * segs.length) | 0];
  p.i = i;
  p.j = j;
  p.t = randomT ? Math.random() : 0;
  p.speed = 0.12 + Math.random() * 0.28;
}
for (let k = 0; k < PULSE_COUNT; k++) {
  const p = {};
  respawnPulse(p, true);
  pulses.push(p);
}

/* ---------- 缩放反馈光环（池化） ---------- */
const ringGeo = new THREE.RingGeometry(1.45, 1.52, 64);
const rings = [];
for (let i = 0; i < 6; i++) {
  const mat = new THREE.MeshBasicMaterial({
    color: 0x7fd8ff,
    transparent: true,
    opacity: 0,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const mesh = new THREE.Mesh(ringGeo, mat);
  mesh.visible = false;
  scene.add(mesh);
  rings.push({ mesh, t: 1 });
}
function spawnRing(center) {
  const r = rings.find((r) => r.t >= 1) || rings[0];
  r.t = 0;
  r.mesh.position.copy(center);
}

/* ---------- 照片点云采样与加载 ---------- */
async function sampleImage(url, MAX = 480) {
  const img = await new Promise((resolve, reject) => {
    const im = new Image();
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error("load failed: " + url));
    im.src = url;
  });
  const k = Math.min(1, MAX / Math.max(img.width, img.height));
  const w = Math.max(2, Math.round(img.width * k));
  const h = Math.max(2, Math.round(img.height * k));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  const pts = [];
  const STEP = 1; // 逐像素采样，保证照片可辨识
  for (let y = 0; y < h; y += STEP) {
    for (let x = 0; x < w; x += STEP) {
      const i = (y * w + x) * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
      if (a < 120) continue;
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      if (lum < 18) continue; // 仅剔除近黑像素
      // 色彩更鲜明：先做饱和度增强，再转线性空间存储。
      // three.js 输出端会把线性颜色转回 sRGB 显示，若直接存 sRGB 值
      // 会被二次提亮，显得发灰发白；线性化后色彩鲜艳且准确。
      const r0 = r / 255, g0 = g / 255, b0 = b / 255;
      const lum0 = 0.299 * r0 + 0.587 * g0 + 0.114 * b0;
      const SAT = 1.4;
      const satc = (c) => Math.min(1, Math.max(0, lum0 + (c - lum0) * SAT));
      const s2l = (c) =>
        c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      pts.push({
        x: x / w - 0.5,
        y: -(y / h - 0.5),
        r: s2l(satc(r0)),
        g: s2l(satc(g0)),
        b: s2l(satc(b0)),
      });
    }
  }
  return pts;
}

async function loadOnePhoto(url, center, sampleMax, stackBoost) {
  const pts = await sampleImage(url, sampleMax);
  if (pts.length < 40) throw new Error("photo too small: " + url);
  const SUBPIX = PHOTO_SIZE / sampleMax; // 一个像素格的世界尺寸

  // 照片带轻微随机姿态，收拢/展开均围绕所在聚集区中心
  const rot = new THREE.Euler(
    Math.random() * 0.5 - 0.25,
    Math.random() * Math.PI * 2,
    Math.random() * 0.4 - 0.2
  );
  const base = [];
  const positions = [];
  const colors = []; // 颜色属性初始为暖金色种子色（收拢形态）
  const colBaseList = []; // 照片原色，展开时渐变过去
  const sizes = []; // 逐粒子大小系数
  for (const p of pts) {
    const u = p.x * 2; // 归一化横向 -1..1
    const vv = p.y * 2; // 归一化纵向 -1..1

    // 边缘溶解：越靠边越不规则——按概率丢弃、向外飘散、景深加大，
    // 让照片四周逐渐散开成尘埃，而不是一条整齐的边界。
    const edge = Math.max(Math.abs(u), Math.abs(vv)); // 0 中心 → 1 边缘
    if (Math.random() < edge * edge * edge * PHOTO_EDGE_FADE) continue;

    const lum = 0.299 * p.r + 0.587 * p.g + 0.114 * p.b;
    // 曲面景深：照片弯成沿对角线起伏的波浪面，前后穿越多个深度层，
    // 侧面是曲线轮廓；叠加轻微散布、少量飘出尘埃与亮度浮雕。
    // 深度只沿平面法线方向，正对看时投影仍按像素对齐成完整照片。
    let dz = PHOTO_WAVE_AMP * Math.sin(Math.PI * (u + vv * 0.35) * PHOTO_WAVES);
    dz += gaussian() * PHOTO_DEPTH * (1 + edge * 2.5);
    const floater = Math.random() < PHOTO_FLOAT_RATIO;
    if (floater) {
      dz +=
        (Math.random() < 0.5 ? -1 : 1) *
        -Math.log(1 - Math.random()) *
        PHOTO_FLOAT;
    }
    dz += (lum - 0.5) * PHOTO_RELIEF;
    const fray = edge * edge * Math.random() * PHOTO_EDGE_FRAY;
    // 中心更清晰更亮：按到中心的距离预计算亮度（中心提亮、边缘渐暗）
    const rr = (u * u + vv * vv) / 2; // 0 = 正中, 1 = 角落
    const bri =
      PHOTO_CENTER_BRIGHT + (PHOTO_EDGE_BRIGHT - PHOTO_CENTER_BRIGHT) * rr;
    // 粒子大小错落极其夸张：多数是极细小的尘埃粒子（承载细节），
    // 少数是巨大的光斑粒子（强景深感），最大与最小相差可达数十倍
    const tSize = Math.random();
    const psize =
      (tSize < 0.6
        ? 0.12 + Math.random() * 0.33 // 细尘: 0.12~0.45
        : tSize < 0.85
          ? 0.5 + Math.random() * 0.6 // 中: 0.5~1.1
          : 2.5 + Math.random() * 3.0) * // 巨大光斑: 2.5~5.5
      (floater ? 0.5 : 1);
    // 越靠近中心粒子越集中：按中心距离概率化堆叠 1~3 颗
    //（带亚像素错位），密度向中心平滑递增、无生硬环带
    const stack =
      1 +
      (Math.random() < (1 - rr) * 1.5 * stackBoost ? 1 : 0) +
      (Math.random() < Math.max(0, 0.55 - rr) * 2.2 * stackBoost ? 1 : 0);
    for (let c = 0; c < stack; c++) {
      const jx = c === 0 ? 0 : (Math.random() - 0.5) * SUBPIX;
      const jy = c === 0 ? 0 : (Math.random() - 0.5) * SUBPIX;
      const jz = c === 0 ? 0 : (Math.random() - 0.5) * SUBPIX * 2;
      const pv = new THREE.Vector3(
        p.x * PHOTO_SIZE + u * fray + jx,
        p.y * PHOTO_SIZE + vv * fray + jy,
        dz + jz
      ).applyEuler(rot);
      positions.push(center.x, center.y, center.z); // 初始收拢在聚集区中心（光点形态）
      colors.push(1.0, 0.72, 0.38); // 初始为暖金色种子色
      colBaseList.push(p.r, p.g, p.b);
      sizes.push(psize);
      base.push({ base: pv.clone(), phase: Math.random() * Math.PI * 2, rr, bri });
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geo.setAttribute("aSize", new THREE.Float32BufferAttribute(sizes, 1));
  const mat = new THREE.PointsMaterial({
    size: 0.026,
    map: sharpTex,
    vertexColors: true,
    transparent: true,
    opacity: 0.95,
    alphaTest: 0.35,
    depthWrite: true,
    sizeAttenuation: true,
  });
  // 注入逐粒子大小：gl_PointSize = size * aSize
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nattribute float aSize;")
      .replace("gl_PointSize = size;", "gl_PointSize = size * aSize;");
  };
  mat.customProgramCacheKey = () => "photoPointsSized";
  spinGroup.add(new THREE.Points(geo, mat));

  // 大光点"种子"：照片平时收拢成该聚集区中央一颗又大又亮的光点，
  // 放大靠近后这颗光点淡出、照片从其中展开
  const isCore = center === clusterCenters[0];
  const seedSize = isCore ? 0.9 : 0.8;
  const seedGeo = new THREE.BufferGeometry();
  seedGeo.setAttribute(
    "position",
    new THREE.Float32BufferAttribute([center.x, center.y, center.z], 3)
  );
  const seedMat = new THREE.PointsMaterial({
    size: seedSize,
    map: glowTex,
    color: 0xffb861,
    transparent: true,
    opacity: 0.95,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    sizeAttenuation: true,
  });
  spinGroup.add(new THREE.Points(seedGeo, seedMat));

  return {
    center,
    base,
    posAttr: geo.attributes.position,
    colAttr: geo.attributes.color,
    colBase: Float32Array.from(colBaseList),
    mat,
    seedMat,
    seedSize,
  };
}

/* ---------- 照片之间的枢纽连线与游走粒子 ---------- */
// 有照片的聚集区中心彼此相连：核心连向各外围照片，外围照片之间成环；
// 连线用与聚集区同色系的暖色渐变，其上有明亮的粒子来回游走。
const HUB_LINKS = [];
for (let i = 1; i <= OUTER_PHOTOS.length; i++) HUB_LINKS.push([0, i]); // 核心辐射
for (let i = 1; i <= OUTER_PHOTOS.length; i++) {
  HUB_LINKS.push([i, i === OUTER_PHOTOS.length ? 1 : i + 1]); // 外围成环
}
const hubGeo = new THREE.BufferGeometry();
const hubPos = new Float32Array(HUB_LINKS.length * 6);
const hubCol = new Float32Array(HUB_LINKS.length * 6);
{
  const gold = new THREE.Color(0xffb861);
  HUB_LINKS.forEach(([a, b], k) => {
    const pa = clusterCenters[a];
    const pb = clusterCenters[b];
    hubPos.set([pa.x, pa.y, pa.z, pb.x, pb.y, pb.z], k * 6);
    const ca = a === 0 ? gold : new THREE.Color().setHSL(HUES[a % HUES.length], 0.75, 0.72);
    const cb = b === 0 ? gold : new THREE.Color().setHSL(HUES[b % HUES.length], 0.75, 0.72);
    hubCol.set([ca.r, ca.g, ca.b, cb.r, cb.g, cb.b], k * 6);
  });
}
hubGeo.setAttribute("position", new THREE.BufferAttribute(hubPos, 3));
hubGeo.setAttribute("color", new THREE.BufferAttribute(hubCol, 3));
const hubMat = new THREE.LineBasicMaterial({
  vertexColors: true,
  transparent: true,
  opacity: 0.45,
  blending: THREE.AdditiveBlending,
  depthWrite: false,
});
spinGroup.add(new THREE.LineSegments(hubGeo, hubMat));

// 沿照片连线游走的明亮粒子
const HUB_PULSE_COUNT = 14;
const hubPulseGeo = new THREE.BufferGeometry();
const hubPulsePos = new Float32Array(HUB_PULSE_COUNT * 3);
hubPulseGeo.setAttribute("position", new THREE.BufferAttribute(hubPulsePos, 3));
const hubPulseMat = new THREE.PointsMaterial({
  size: 0.3,
  map: glowTex,
  color: 0xffd9a0,
  transparent: true,
  opacity: 0.95,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
});
spinGroup.add(new THREE.Points(hubPulseGeo, hubPulseMat));
const hubPulses = [];
function respawnHubPulse(p, randomT = false) {
  const [a, b] = HUB_LINKS[(Math.random() * HUB_LINKS.length) | 0];
  p.a = a;
  p.b = b;
  p.t = randomT ? Math.random() : 0;
  p.speed = 0.1 + Math.random() * 0.25;
}
for (let k = 0; k < HUB_PULSE_COUNT; k++) {
  const p = {};
  respawnHubPulse(p, true);
  hubPulses.push(p);
}

async function loadPhotoClouds() {
  setStatus("Loading photos…");
  const jobs = [
    [CORE_PHOTO, clusterCenters[0], 560, 1],
    ...OUTER_PHOTOS.map((name, i) => [name, clusterCenters[i + 1], OUTER_SAMPLE, 0.55]),
  ];
  let ok = 0;
  await Promise.all(
    jobs.map(async ([name, center, sampleMax, stackBoost]) => {
      try {
        photos.push(
          await loadOnePhoto(`${PHOTO_DIR}/${name}`, center, sampleMax, stackBoost)
        );
        ok++;
      } catch (err) {
        console.warn("photo load failed:", name, err);
      }
    })
  );
  setStatus(`Ready ✓ (${ok} photo point${ok === 1 ? "" : "s"})`);
}

/* ============================================================
 *  四、ml5 HandPose 手势检测
 * ============================================================ */
const video = document.getElementById("video");
const camCanvas = document.getElementById("cam-canvas");
const camCtx = camCanvas.getContext("2d", { willReadFrequently: true });

const SKELETON = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
];
const TIPS = [8, 12, 16, 20]; // 四根手指指尖
const PALM = [0, 5, 9, 13, 17]; // 手腕 + 四个掌根
const FINGER_JOINTS = [
  [8, 6],
  [12, 10],
  [16, 14],
  [20, 18],
]; // [指尖, 第二关节]：用于判断手指是否伸直

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
function palmCenter(kps) {
  const c = { x: 0, y: 0 };
  for (const i of PALM) {
    c.x += kps[i].x / PALM.length;
    c.y += kps[i].y / PALM.length;
  }
  return c;
}

let lastHands = [];
let modelReady = false; // 手势模型是否加载完成（看门狗用）

function gotHands(results, error) {
  if (error) {
    setStatus("Detection error: " + (error.message || error));
    return;
  }
  if (!Array.isArray(results)) return;
  lastHands = results;
  if (results.length && video.videoWidth) {
    const kps = results[0].keypoints;
    const pc = palmCenter(kps);
    const handSize = dist(kps[0], kps[9]) || 1; // 手腕→中指根，作为尺度基准
    let sum = 0;
    for (const ti of TIPS) sum += dist(kps[ti], pc);
    const ratio = sum / TIPS.length / handSize; // 指尖离掌心越远 = 手张得越开
    hand.present = true;
    hand.y = kps[9].y / video.videoHeight;
    hand.openness = THREE.MathUtils.clamp((ratio - 0.55) / 0.5, 0, 1);
    hand.x = 1 - kps[9].x / video.videoWidth; // 镜像，符合直觉

    // 捏合姿态检测：拇指尖与食指尖真实相触、且捏合点远离掌心才判定。
    // 旧判定（拇指外张+食指松开）会把放松的手掌误判成捏合，
    // 导致移动/旋转/说明面板一直被吞掉，看起来像"检测不到手掌移动"。
    const pinchGap = dist(kps[4], kps[8]) / handSize;
    const pinchReach = dist(kps[4], pc) / handSize;
    hand.pinchActive = pinchGap < 0.4 && pinchReach > 0.75;

    // 单指判定：四指中仅一根伸直，且不在捏合模式（捏合优先）
    let extended = 0;
    for (const [tip, pip] of FINGER_JOINTS) {
      if (dist(kps[tip], kps[0]) > dist(kps[pip], kps[0]) * 1.15) extended++;
    }
    hand.pointing = extended === 1 && !hand.pinchActive;

    hand.smoothOpen = THREE.MathUtils.lerp(hand.smoothOpen, hand.openness, 0.25);
    hand.smoothX = THREE.MathUtils.lerp(hand.smoothX, hand.x, 0.15);
    hand.smoothY = THREE.MathUtils.lerp(hand.smoothY, hand.y, 0.15);
    setStatus(
      `Tracking · open ${hand.openness.toFixed(2)} · x ${hand.x.toFixed(2)} · y ${hand.y.toFixed(2)}`
    );
  } else {
    hand.present = false;
    hand.pointing = false;
    hand.pinchActive = false;
    setStatus("No hand detected — raise your hand to the camera");
  }
}

function drawCam(results) {
  const w = camCanvas.width;
  const h = camCanvas.height;
  camCtx.clearRect(0, 0, w, h); // 透明背景：不绘制视频画面，只画检测到的手
  if (!results.length || !video.videoWidth) return;

  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const sx = w / vw;
  const sy = h / vh;
  const kps = results[0].keypoints;
  // 镜像后的像素坐标
  const px = kps.map((kp) => ({ x: w - kp.x * sx, y: kp.y * sy }));

  // 包围盒 → 自动放大并居中，让手清晰可见
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of px) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  const bw = Math.max(40, maxX - minX);
  const bh = Math.max(40, maxY - minY);
  const scale = THREE.MathUtils.clamp(
    Math.min((w * 0.75) / bw, (h * 0.75) / bh),
    1,
    2.5
  );
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const T = (p) => ({
    x: w / 2 + (p.x - cx) * scale,
    y: h / 2 + (p.y - cy) * scale,
  });

  camCtx.shadowColor = "rgba(120,220,255,0.85)";
  camCtx.shadowBlur = 10;
  camCtx.strokeStyle = "rgba(130,225,255,0.85)";
  camCtx.lineWidth = 3;
  camCtx.lineCap = "round";
  camCtx.beginPath();
  for (const [a, b] of SKELETON) {
    const pa = T(px[a]);
    const pb = T(px[b]);
    camCtx.moveTo(pa.x, pa.y);
    camCtx.lineTo(pb.x, pb.y);
  }
  camCtx.stroke();

  camCtx.fillStyle = "#8ff7ff";
  for (const p of px) {
    const q = T(p);
    camCtx.beginPath();
    camCtx.arc(q.x, q.y, 3.5, 0, Math.PI * 2);
    camCtx.fill();
  }

  const pcRaw = palmCenter(kps);
  const pc = T({ x: w - pcRaw.x * sx, y: pcRaw.y * sy });
  camCtx.fillStyle = hand.pointing ? "#ffd970" : "#ffffff"; // 单指时掌心点变黄
  camCtx.beginPath();
  camCtx.arc(pc.x, pc.y, 5.5, 0, Math.PI * 2);
  camCtx.fill();
}

let lastStatus = "";
const statusEl = document.getElementById("cam-status");
function setStatus(s) {
  if (s === lastStatus) return;
  lastStatus = s;
  if (statusEl) {
    // 正在正常追踪时隐藏状态字，只在加载中/出错/未检测到手时显示
    if (s.startsWith("Tracking ·")) {
      statusEl.textContent = "";
    } else {
      statusEl.textContent = s;
      statusEl.classList.toggle(
        "error",
        /error|denied|failed|busy|ended|permission|timed out|ml5/i.test(s)
      );
    }
  }
  console.log("[status]", s);
}

async function init() {
  try {
    if (typeof ml5 === "undefined") throw new Error("Failed to load ml5 — check your network");
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Open via http://localhost (camera requires a secure context)");
    }
    setStatus("Requesting camera access…");
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: 640, height: 480, facingMode: "user" },
      audio: false,
    });
    video.srcObject = stream;
    // 摄像头被其他应用抢占 / 流中断时给出提示
    const track = stream.getVideoTracks()[0];
    track.addEventListener("mute", () =>
      setStatus("Camera busy — close other apps using the camera")
    );
    track.addEventListener("ended", () =>
      setStatus("Camera stream ended — reload the page")
    );
    await video.play();
    if (video.readyState < 2) {
      await new Promise((res) =>
        video.addEventListener("loadeddata", res, { once: true })
      );
    }
    setStatus("Loading hand model… (a few seconds on first run)");
    // 手势模型加载看门狗：超过 15 秒无响应则提示排查
    const modelWatchdog = setTimeout(() => {
      if (!modelReady) {
        setStatus(
          "Hand model is taking too long — check your network or disable ad-blockers, then reload"
        );
      }
    }, 15000);
    const handPose = await ml5.handPose({
      maxHands: 1,
      flipped: false,
      runtime: "mediapipe",
      modelType: "full",
    });
    handPose.detectStart(video, gotHands);
    modelReady = true;
    clearTimeout(modelWatchdog);
    setStatus(`Ready ✓ (${video.videoWidth}x${video.videoHeight}) — raise your hand`);
  } catch (err) {
    const msg = String(err?.message || err);
    let friendly = msg;
    if (/permission|denied|notallowed/i.test(msg)) {
      friendly =
        "Camera permission denied — click the camera icon in the address bar, choose Allow, then reload";
    } else if (/notfound|devicenotfound|nodevice/i.test(msg)) {
      friendly = "No camera found — connect a camera, then reload";
    } else if (/notreadable|trackstart|aborted|inuse|busy/i.test(msg)) {
      friendly = "Camera is busy — close other apps using it, then reload";
    }
    setStatus("Error: " + friendly);
    console.error(err);
  }
}
init();
loadPhotoClouds();

/* ============================================================
 *  五、手势 → 模型动作（全部为增量叠加，可自由探索）
 * ============================================================ */
const clock = new THREE.Clock();

// 进入"张开"/"握拳"区域 = 一步缩放；回到中立后重新武装（一次动作 = 一步）
function updateGestureActions() {
  const raw = !hand.present
    ? "neutral"
    : hand.pinchActive
      ? "neutral" // 捏合期间不触发缩放动作
      : hand.smoothOpen > OPEN_T
        ? "open"
        : hand.smoothOpen < FIST_T
          ? "fist"
          : "neutral";
  if (raw === gesture.pending) {
    gesture.count++;
  } else {
    gesture.pending = raw;
    gesture.count = 1;
  }
  if (gesture.count < STABLE || gesture.pending === gesture.band) return;
  gesture.band = gesture.pending;
  if (gesture.band === "open") zoomStep(+1);
  else if (gesture.band === "fist") zoomStep(-1);
}

function zoomStep(dir) {
  // 两个层级：张开手掌 → 近景；握拳 → 远景
  modelScale = dir > 0 ? ZOOM_IN : ZOOM_OUT;
  zoomFx = 1;
  spawnRing(new THREE.Vector3(0, 0, 0));
}

// 远景层级下：手掌左右移动 → 模型平移（增量叠加，停手即停，位置保持）
// 非握拳、非指向、非捏合的手掌都可平移：半开/张开手掌均能移动
function updateMove() {
  const active =
    hand.present &&
    !hand.pointing &&
    !hand.pinchActive &&
    hand.smoothOpen > FIST_T &&
    modelScale === ZOOM_OUT; // 仅远景层级平移；近景下移动=旋转
  if (active) {
    if (lastMoveX === null) lastMoveX = hand.smoothX;
    modelX = THREE.MathUtils.clamp(
      modelX + (hand.smoothX - lastMoveX) * MOVE_SENS,
      -3,
      3
    );
    lastMoveX = hand.smoothX;
  } else {
    lastMoveX = null;
  }
}

// 近景层级下：张开手掌移动 → 旋转模型（水平=偏航，垂直=俯仰），松手带惯性
let lastPRX = null;
let lastPRY = null;
let palmRotActive = false;
function updatePalmRotate() {
  palmRotActive = false;
  if (
    hand.present &&
    !hand.pointing &&
    !hand.pinchActive &&
    hand.smoothOpen > FIST_T &&
    modelScale === ZOOM_IN
  ) {
    if (lastPRX === null) {
      lastPRX = hand.smoothX;
      lastPRY = hand.smoothY;
    }
    const dx = hand.smoothX - lastPRX;
    const dy = hand.smoothY - lastPRY;
    lastPRX = hand.smoothX;
    lastPRY = hand.smoothY;
    rotY += dx * ROT_Y_SENS;
    rotVel = THREE.MathUtils.lerp(rotVel, dx * ROT_Y_SENS, 0.25);
    rotX = THREE.MathUtils.clamp(
      rotX + dy * ROT_X_SENS,
      -PITCH_LIMIT,
      PITCH_LIMIT
    );
    palmRotActive = dx !== 0 || dy !== 0;
  } else {
    lastPRX = null;
    lastPRY = null;
  }
}

// 单指拖拽 → 旋转模型（水平=偏航，垂直=俯仰），松手带惯性
function updateRotation() {
  if (hand.present && hand.pointing) {
    if (lastPX === null) {
      lastPX = hand.smoothX;
      lastPY = hand.smoothY;
    }
    const dx = hand.smoothX - lastPX;
    const dy = hand.smoothY - lastPY;
    lastPX = hand.smoothX;
    lastPY = hand.smoothY;
    rotY += dx * ROT_Y_SENS;
    rotVel = THREE.MathUtils.lerp(rotVel, dx * ROT_Y_SENS, 0.25);
    rotX = THREE.MathUtils.clamp(rotX + dy * ROT_X_SENS, -PITCH_LIMIT, PITCH_LIMIT);
  } else {
    lastPX = null;
    lastPY = null;
  }
}

/* ---------- 鼠标操作：滚轮=缩放，左键拖拽=旋转，右键/Shift拖拽=平移 ---------- */
const mouse = { rotating: false, panning: false, lastX: 0, lastY: 0 };

window.addEventListener("wheel", (e) => {
  e.preventDefault();
  // 两个层级：滚轮向上 → 近景，向下 → 远景
  modelScale = e.deltaY < 0 ? ZOOM_IN : ZOOM_OUT;
}, { passive: false });

window.addEventListener("mousedown", (e) => {
  if (e.button === 0 && !e.shiftKey) {
    mouse.rotating = true;
  } else if (e.button === 2 || e.button === 1 || (e.button === 0 && e.shiftKey)) {
    mouse.panning = true;
    e.preventDefault();
  }
  mouse.lastX = e.clientX;
  mouse.lastY = e.clientY;
});

window.addEventListener("mousemove", (e) => {
  if (!mouse.rotating && !mouse.panning) return;
  const dx = (e.clientX - mouse.lastX) / window.innerWidth;
  const dy = (e.clientY - mouse.lastY) / window.innerHeight;
  mouse.lastX = e.clientX;
  mouse.lastY = e.clientY;
  if (mouse.rotating) {
    rotY += dx * ROT_Y_SENS;
    rotVel = THREE.MathUtils.lerp(rotVel, dx * ROT_Y_SENS, 0.25);
    rotX = THREE.MathUtils.clamp(rotX + dy * ROT_X_SENS, -PITCH_LIMIT, PITCH_LIMIT);
  } else {
    modelX = THREE.MathUtils.clamp(modelX + dx * MOVE_SENS * 2, -3, 3);
  }
});

window.addEventListener("mouseup", () => {
  mouse.rotating = false;
  mouse.panning = false;
});
window.addEventListener("blur", () => {
  mouse.rotating = false;
  mouse.panning = false;
});
window.addEventListener("contextmenu", (e) => e.preventDefault());

/* ---------- 隐藏说明：手掌向下移动显示，向上移动隐藏 ---------- */
const overlayEl = document.getElementById("overlay");
const INSTR_ENABLED = false; // 改为 true 可恢复"手掌下移显示说明"功能
const INSTR_DELTA = 0.15; // 需要累计的纵向位移（占画面高度比例）
let instrAnchorY = null;
let instrShown = false;

// 与平移相同的门限：非握拳、非指向、非捏合的手掌即可控制说明面板
function updateInstruction() {
  if (!INSTR_ENABLED) {
    if (instrShown) {
      instrShown = false;
      overlayEl.classList.remove("show");
    }
    return;
  }
  const neutral =
    hand.present &&
    !hand.pointing &&
    !hand.pinchActive &&
    hand.smoothOpen > FIST_T;
  if (!neutral) {
    instrAnchorY = null;
    return;
  }
  const y = hand.smoothY;
  if (instrAnchorY === null) {
    instrAnchorY = y;
    return;
  }
  if (y - instrAnchorY > INSTR_DELTA) {
    instrShown = true;
    instrAnchorY = y;
  } else if (instrAnchorY - y > INSTR_DELTA) {
    instrShown = false;
    instrAnchorY = y;
  }
  overlayEl.classList.toggle("show", instrShown);
}

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.05);
  const t = clock.elapsedTime;
  uTime.value = t; // 驱动背景粒子缓慢性闪烁

  updateGestureActions();
  updateMove();
  updateRotation();
  updatePalmRotate();
  updateInstruction();

  // 模型变换（平滑跟随）
  tiltGroup.scale.setScalar(THREE.MathUtils.lerp(tiltGroup.scale.x, modelScale, 0.1));
  tiltGroup.position.x = THREE.MathUtils.lerp(tiltGroup.position.x, modelX, 0.15);

  // 手部骨架预览（不依赖检测回调，始终刷新）
  drawCam(lastHands);

  // 神经元呼吸（围绕原点轻微胀缩，节奏缓慢）
  for (let i = 0; i < neurons.length; i++) {
    const s = 1 + Math.sin(t * 0.55 + neurons[i].phase) * 0.03;
    posArr[i * 3] = neurons[i].base.x * s;
    posArr[i * 3 + 1] = neurons[i].base.y * s;
    posArr[i * 3 + 2] = neurons[i].base.z * s;
  }
  neuronGeo.attributes.position.needsUpdate = true;

  // 照片光点：随缩放逐渐"打开"；收拢时每张照片叠成所在聚集区的大光点
  if (photos.length) {
    const target = THREE.MathUtils.clamp(
      (modelScale - PHOTO_OPEN_MIN) / (PHOTO_OPEN_MAX - PHOTO_OPEN_MIN),
      0,
      1
    );
    photoOpen = THREE.MathUtils.lerp(photoOpen, target, 0.06);
    // 完全收拢/完全打开后点阵静止，不再逐帧重写上百万粒子；
    // 打开过程中呼吸微动随 photoOpen 衰减，完全打开时照片几乎静止 → 最清晰
    const frozen =
      (target <= 0 && photoOpen < 0.003) || (target >= 1 && photoOpen > 0.995);
    for (const ph of photos) {
      const pArr = ph.posAttr.array;
      const cArr = ph.colAttr.array;
      if (!frozen) {
        for (let i = 0; i < ph.base.length; i++) {
          const pt = ph.base[i];
          // 呼吸微动随打开程度衰减，且中心比边缘更平静（中心更清晰）
          const breath =
            1 +
            Math.sin(t * 0.45 + pt.phase) *
              0.03 *
              (1 - photoOpen * 0.9) *
              (0.35 + 0.65 * pt.rr);
          const s = breath * photoOpen;
          pArr[i * 3] = ph.center.x + pt.base.x * s;
          pArr[i * 3 + 1] = ph.center.y + pt.base.y * s;
          pArr[i * 3 + 2] = ph.center.z + pt.base.z * s;
          // 收拢 → 暖金色"照片种子"；打开 → 照片原色 × 中心亮度增益
          const o = photoOpen;
          const bri = pt.bri;
          cArr[i * 3] = (1.0 + (ph.colBase[i * 3] - 1.0) * o) * bri;
          cArr[i * 3 + 1] = (0.72 + (ph.colBase[i * 3 + 1] - 0.72) * o) * bri;
          cArr[i * 3 + 2] = (0.38 + (ph.colBase[i * 3 + 2] - 0.38) * o) * bri;
        }
        ph.posAttr.needsUpdate = true;
        ph.colAttr.needsUpdate = true;
      }
      // 打开后用更小的实心粒子呈现密集清晰的照片
      ph.mat.size = 0.026 + (1 - photoOpen) * (0.02 + 0.008 * Math.sin(t * 2.2));
      // 照片打开过程中点云渐显，避免与种子光点叠加过曝
      ph.mat.opacity = 0.95 * (0.35 + 0.65 * photoOpen);

      // 大光点种子：收拢时明亮呼吸，照片完全打开后淡出消失。
      // 模型缩得越小，光点越亮；尺寸按 1/modelScale 抵消模型缩放，
      // 因此最小缩放时光点保持最大最亮，成为全场最醒目的一点。
      if (ph.seedMat) {
        const zoomDim = THREE.MathUtils.clamp(
          (modelScale - ZOOM_OUT) / (ZOOM_IN - ZOOM_OUT),
          0,
          1
        ); // 0 = 最小缩放, 1 = 即将打开
        const boost = 1.15 - 0.25 * zoomDim; // 最小缩放时最亮
        ph.seedMat.opacity = Math.min(
          1,
          (1 - photoOpen) * boost * (0.88 + 0.14 * Math.sin(t * 2.2))
        );
        ph.seedMat.size =
          ph.seedSize * (1 + (0.1 * (1 - photoOpen) * Math.sin(t * 2.2)) / 0.9) /
          modelScale;
      }
    }
  }

  // 连线与脉冲跟随神经元当前位置
  segs.forEach(([i, j], k) => {
    linePos[k * 6] = posArr[i * 3];
    linePos[k * 6 + 1] = posArr[i * 3 + 1];
    linePos[k * 6 + 2] = posArr[i * 3 + 2];
    linePos[k * 6 + 3] = posArr[j * 3];
    linePos[k * 6 + 4] = posArr[j * 3 + 1];
    linePos[k * 6 + 5] = posArr[j * 3 + 2];
  });
  lineAttr.needsUpdate = true;

  pulses.forEach((p, k) => {
    p.t += p.speed * dt;
    if (p.t >= 1) respawnPulse(p);
    pulsePos[k * 3] = THREE.MathUtils.lerp(posArr[p.i * 3], posArr[p.j * 3], p.t);
    pulsePos[k * 3 + 1] = THREE.MathUtils.lerp(posArr[p.i * 3 + 1], posArr[p.j * 3 + 1], p.t);
    pulsePos[k * 3 + 2] = THREE.MathUtils.lerp(posArr[p.i * 3 + 2], posArr[p.j * 3 + 2], p.t);
  });
  pulseGeo.attributes.position.needsUpdate = true;

  // 照片枢纽连线上游走的明亮粒子
  hubPulses.forEach((p, k) => {
    p.t += p.speed * dt;
    if (p.t >= 1) respawnHubPulse(p);
    const pa = clusterCenters[p.a];
    const pb = clusterCenters[p.b];
    hubPulsePos[k * 3] = THREE.MathUtils.lerp(pa.x, pb.x, p.t);
    hubPulsePos[k * 3 + 1] = THREE.MathUtils.lerp(pa.y, pb.y, p.t);
    hubPulsePos[k * 3 + 2] = THREE.MathUtils.lerp(pa.z, pb.z, p.t);
  });
  hubPulseGeo.attributes.position.needsUpdate = true;
  hubPulseMat.opacity = 0.75 + 0.25 * Math.sin(t * 1.7);
  hubMat.opacity = 0.4 + 0.15 * Math.sin(t * 1.3);

  // 自转：单指拖拽/鼠标拖拽/近景手掌旋转时暂停自动旋转，松手带惯性滑行
  const dragging =
    (hand.present && hand.pointing) || mouse.rotating || palmRotActive;
  spinSpeed = THREE.MathUtils.lerp(spinSpeed, dragging ? 0 : 0.06, 0.1);
  autoRot += spinSpeed * dt;
  if (!dragging) {
    rotY += rotVel * dt * 6;
    rotVel = THREE.MathUtils.lerp(rotVel, 0, 0.04);
  }
  spinGroup.rotation.y = autoRot + rotY;
  spinGroup.rotation.x = THREE.MathUtils.lerp(
    spinGroup.rotation.x,
    Math.sin(t * 0.25) * 0.05 + rotX,
    0.15
  );

  // 全空间尘埃：双层反向缓慢漂移 + 轻微明暗呼吸，远处粒子被雾自然压暗
  // 放大时背景变暗：视野聚焦于模型与照片，缩小则宇宙恢复缤纷
  const bgDim = THREE.MathUtils.lerp(
    1,
    0.3,
    THREE.MathUtils.clamp((modelScale - ZOOM_OUT) / (ZOOM_IN - ZOOM_OUT), 0, 1)
  );
  starField.material.opacity = 0.5 * bgDim;
  for (const l of dustLayers) {
    l.ptsObj.rotation.y += l.drift * dt;
    l.ptsObj.material.opacity =
      l.baseOpacity * bgDim * (0.85 + 0.15 * Math.sin(t * 0.7 + l.phase));
  }

  // 反馈：光环扩散 + 连线/神经元短暂增亮
  for (const r of rings) {
    if (r.t < 1) {
      r.t = Math.min(1, r.t + dt * 1.1);
      r.mesh.visible = true;
      r.mesh.lookAt(camera.position);
      r.mesh.scale.setScalar(THREE.MathUtils.lerp(0.6, 2.6, r.t));
      r.mesh.material.opacity = 0.5 * (1 - r.t);
    } else if (r.mesh.visible) {
      r.mesh.visible = false;
    }
  }
  zoomFx = Math.max(0, zoomFx - dt * 0.8);
  lineMat.opacity = 0.35 + zoomFx * 0.3;
  neuronMat.size = 0.14 + zoomFx * 0.05;

  renderer.render(scene, camera);
}
animate();
