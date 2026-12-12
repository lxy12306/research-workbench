import {
  BackSide, BoxGeometry, Data3DTexture, GLSL3, Mesh, NearestFilter, PerspectiveCamera, RGBAFormat, RGFormat,
  Scene, ShaderMaterial, UnsignedByteType, Vector3, WebGLRenderer,
} from 'three';
import { OrbitControls } from '/mesh-assets/OrbitControls.js';

const vertexShader = `
out vec3 backPoint;
out vec3 localCamera;
void main() {
  backPoint = position + vec3(0.5);
  localCamera = (inverse(modelMatrix) * vec4(cameraPosition, 1.0)).xyz + vec3(0.5);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const fragmentShader = `
precision highp float;
precision mediump sampler3D;
uniform sampler3D voxels;
uniform bool colorVolume;
uniform int method;
uniform float threshold;
uniform float opacity;
uniform int clipAxis;
uniform float clipPosition;
uniform bool clipReverse;
in vec3 backPoint;
in vec3 localCamera;
out vec4 fragmentColor;

void main() {
  if (clipAxis >= 0 && (clipReverse ? clipPosition <= 0.0 : clipPosition >= 1.0)) discard;
  vec3 direction = normalize(localCamera - backPoint);
  vec3 signOfDirection = mix(vec3(-1.0), vec3(1.0), greaterThanEqual(direction, vec3(0.0)));
  vec3 denominator = signOfDirection * max(abs(direction), vec3(0.00001));
  vec3 front = max(-backPoint / denominator, (vec3(1.0) - backPoint) / denominator);
  float distance = min(min(front.x, front.y), front.z);
  if (distance <= 0.0) discard;
  const int samples = 128;
  vec3 stepSize = direction * distance / float(samples);
  vec3 cursor = backPoint + direction * distance - stepSize * 0.5;
  ivec3 dimensions = textureSize(voxels, 0);
  float highest = -1.0;
  vec4 result = vec4(0.0);
  for (int step = 0; step < samples; step++) {
    ivec3 voxel = clamp(ivec3(floor(cursor * vec3(dimensions))), ivec3(0), dimensions - 1);
    cursor -= stepSize;
    if (clipAxis >= 0) {
      float center = (float(voxel[clipAxis]) + 0.5) / float(dimensions[clipAxis]);
      if (clipReverse ? center >= clipPosition : center < clipPosition) continue;
    }
    vec4 sampleValue = texelFetch(voxels, voxel, 0);
    float intensity = colorVolume ? dot(sampleValue.rgb, vec3(0.2126, 0.7152, 0.0722)) : sampleValue.r;
    float mask = colorVolume ? sampleValue.a : sampleValue.g;
    if (mask <= 0.0 || intensity < threshold) continue;
    vec3 shade = colorVolume ? sampleValue.rgb : vec3(intensity);
    if (method == 0) {
      if (intensity > highest) {
        highest = intensity;
        result = vec4(shade, mask * opacity);
      }
    } else {
      float alpha = (1.0 - result.a) * mask * opacity * max(intensity, 0.04) * 0.13;
      result += vec4(shade * alpha, alpha);
      if (result.a >= 0.99) break;
    }
  }
  if (result.a <= 0.0) discard;
  fragmentColor = method == 0 ? result : vec4(result.rgb / result.a, result.a);
}
`;

const stage = document.getElementById('volume-stage');
const status = document.getElementById('volume-status');
const method = document.getElementById('volume-method');
const threshold = document.getElementById('volume-threshold');
const opacity = document.getElementById('volume-opacity');
const reset = document.getElementById('volume-reset');
const clipAxis = document.getElementById('volume-clip-axis');
const clipPosition = document.getElementById('volume-clip-position');
const clipReverse = document.getElementById('volume-clip-reverse');

async function renderVolume() {
  const { preview, dimensions, extent, color } = JSON.parse(document.getElementById('volume-data').content.textContent);
  const packed = Uint8Array.from(atob(preview), character => character.charCodeAt(0));
  const inflated = await new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer();
  const bytes = new Uint8Array(inflated);
  if (bytes.byteLength !== dimensions.reduce((size, axis) => size * axis, color ? 4 : 2)) {
    throw new Error('三维体数据不完整。');
  }
  let renderer;
  try { renderer = new WebGLRenderer({ antialias: false }); }
  catch { throw new Error('浏览器无法创建 WebGL 三维体视图。'); }
  renderer.setClearColor(0x111b18);
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
  const canvas = renderer.domElement;
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label', '三维体视图，可拖动或用方向键旋转');
  stage.append(canvas);

  const texture = new Data3DTexture(bytes, ...dimensions);
  texture.format = color ? RGBAFormat : RGFormat;
  texture.type = UnsignedByteType;
  texture.magFilter = NearestFilter;
  texture.minFilter = NearestFilter;
  texture.unpackAlignment = 1;
  texture.needsUpdate = true;
  const geometry = new BoxGeometry(1, 1, 1);
  const material = new ShaderMaterial({
    glslVersion: GLSL3, side: BackSide, transparent: true, vertexShader, fragmentShader,
    uniforms: {
      voxels: { value: texture }, colorVolume: { value: color }, method: { value: 0 },
      threshold: { value: 0.08 }, opacity: { value: 1 },
      clipAxis: { value: -1 }, clipPosition: { value: 0.5 }, clipReverse: { value: false },
    },
  });
  const scene = new Scene();
  const cube = new Mesh(geometry, material);
  cube.scale.set(...extent);
  scene.add(cube);

  const camera = new PerspectiveCamera(38, 1, 0.04, 30);
  camera.up.set(0, 0, 1);
  camera.position.set(1.65, 1.12, 1.07);
  const controls = new OrbitControls(camera, canvas);
  controls.enablePan = false;
  controls.minDistance = 1;
  controls.maxDistance = 8;
  controls.update();
  controls.saveState();

  let frame = 0;
  let shaderFailed = false;
  renderer.debug.onShaderError = () => {
    shaderFailed = true;
    status.textContent = '浏览器无法绘制此三维体视图。';
    status.hidden = false;
  };
  function draw() {
    frame = 0;
    renderer.render(scene, camera);
    if (!shaderFailed) status.hidden = true;
  }
  function requestDraw() {
    if (!frame) frame = requestAnimationFrame(draw);
  }
  function resize() {
    const width = Math.max(stage.clientWidth, 1);
    const height = Math.max(stage.clientHeight, 1);
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    requestDraw();
  }
  for (const input of [method, threshold, opacity, clipAxis, clipPosition, clipReverse].filter(Boolean)) {
    input.addEventListener('input', () => {
      const { uniforms } = material;
      uniforms.method.value = Number(method.value);
      uniforms.threshold.value = Number(threshold.value);
      uniforms.opacity.value = Number(opacity.value);
      uniforms.clipAxis.value = Number(clipAxis?.value ?? -1);
      uniforms.clipPosition.value = Number(clipPosition?.value ?? 0.5);
      uniforms.clipReverse.value = clipReverse?.checked ?? false;
      if (clipPosition && clipReverse) clipPosition.disabled = clipReverse.disabled = uniforms.clipAxis.value < 0;
      requestDraw();
    });
  }
  canvas.addEventListener('keydown', event => {
    const sign = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? 1 : -1;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      camera.position.applyAxisAngle(camera.up, sign * 0.13);
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      const axis = new Vector3().crossVectors(camera.position, camera.up).normalize();
      camera.position.applyAxisAngle(axis, sign * 0.13);
    } else return;
    event.preventDefault();
    controls.update();
    requestDraw();
  });
  reset.addEventListener('click', () => controls.reset());
  controls.addEventListener('change', requestDraw);
  const observer = new ResizeObserver(resize);
  observer.observe(stage);
  resize();
  window.addEventListener('pagehide', () => {
    observer.disconnect();
    if (frame) cancelAnimationFrame(frame);
    controls.dispose();
    geometry.dispose();
    material.dispose();
    texture.dispose();
    renderer.dispose();
  }, { once: true });
}

renderVolume().catch(error => {
  status.textContent = /[\u4e00-\u9fff]/u.test(error.message) ? error.message : '无法加载此三维体视图。';
});
