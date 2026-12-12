import {
  AmbientLight, Box3, BufferAttribute, BufferGeometry, DirectionalLight, DoubleSide, Group, LineBasicMaterial, LineSegments,
  LoadingManager, Mesh, MeshStandardMaterial, PerspectiveCamera, Points, PointsMaterial, Scene, Sphere, WebGLRenderer,
} from 'three';
import { OrbitControls } from '/mesh-assets/OrbitControls.js';

const stage = document.getElementById('mesh-stage');
const status = document.getElementById('mesh-status');
const reset = document.getElementById('mesh-reset');
const spin = document.getElementById('mesh-spin');
const whitePixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAG7buVgAAAABJRU5ErkJggg==';
const whiteTga = 'data:image/x-tga;base64,' + btoa(String.fromCharCode(0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 24, 32, 255, 255, 255));

async function unpack(encoded, Type) {
  const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(encoded) : Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
  return new Type(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
}

async function shape(record) {
  const [positions, colors, indices] = await Promise.all([
    unpack(record.position, Float32Array),
    record.color ? unpack(record.color, Float32Array) : null,
    record.index ? unpack(record.index, Uint32Array) : null,
  ]);
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(positions, 3));
  if (colors) geometry.setAttribute('color', new BufferAttribute(colors, 3));
  if (indices) geometry.setIndex(new BufferAttribute(indices, 1));
  const paint = { color: colors ? 0xffffff : 0x417b62, vertexColors: Boolean(colors) };
  if (record.kind === 'points') return new Points(geometry, new PointsMaterial({ ...paint, size: 0.035 }));
  if (record.kind === 'lines') return new LineSegments(geometry, new LineBasicMaterial(paint));
  geometry.computeVertexNormals();
  return new Mesh(geometry, new MeshStandardMaterial({ ...paint, roughness: 0.65, side: DoubleSide }));
}

async function loadModel(content, redraw) {
  if (!content.asset) return { content: await Promise.all(content.meshes.map(shape)), triangles: content.triangles, points: content.points };
  const { format } = content.asset;
  const textures = new Map(content.textures ?? []);
  let missingResources = 0;
  const manager = new LoadingManager(redraw).setURLModifier(url => {
    if (/^(data|blob):/.test(url)) return url;
    if (format === 'dae') {
      if (textures.has(url)) return textures.get(url);
      missingResources++;
      return /\.tga$/i.test(url) ? whiteTga : whitePixel;
    }
    throw new Error('External model resource');
  });
  const data = await unpack(content.asset.bytes, Uint8Array);
  let scene;
  let configureLayers;
  if (format === '3mf') {
    const { ThreeMFLoader } = await import('/mesh-assets/loaders/3MFLoader.js');
    scene = new ThreeMFLoader(manager).parse(data.buffer);
    if (content.materialLayers?.length) {
      const { bind3mfLayers } = await import('/mesh-assets/3mf-layer-preview.js');
      configureLayers = (renderer, radius) => bind3mfLayers(scene, data, content.materialLayers, renderer, unpack,
        radius * (content.metersPerModelUnit ?? 0));
    }
  } else if (format === 'dae') {
    const { ColladaLoader } = await import('/mesh-assets/loaders/ColladaLoader.js');
    scene = new ColladaLoader(manager).parse(new TextDecoder().decode(data), '')?.scene;
  } else {
    const { GLTFLoader } = await import('/mesh-assets/loaders/GLTFLoader.js');
    ({ scene } = await new GLTFLoader(manager).parseAsync(data.buffer, ''));
  }
  if (!scene) throw new Error('Model scene unavailable');
  let triangles = 0;
  let points = 0;
  scene.traverse(item => {
    const vertices = item.geometry?.getAttribute('position')?.count ?? 0;
    if (item.isMesh) triangles += (item.geometry.index?.count ?? vertices) * (item.isInstancedMesh ? item.count : 1) / 3;
    if (item.isPoints) points += vertices;
  });
  return { content: [scene], triangles, points, missingResources, configureLayers,
    volume: content.metersPerModelUnit > 0 };
}

function disposeModel(model) {
  const geometry = new Set();
  const materials = new Set();
  const textures = new Set();
  const images = new Set();
  model.traverse(item => {
    if (item.geometry) geometry.add(item.geometry);
    for (const material of [item.material].flat().filter(Boolean)) materials.add(material);
  });
  for (const item of geometry) item.dispose();
  for (const material of materials) {
    for (const value of Object.values(material)) if (value?.isTexture) textures.add(value);
    material.dispose();
  }
  for (const texture of textures) {
    if (texture.source?.data?.close) images.add(texture.source.data);
    texture.dispose();
  }
  for (const image of images) image.close();
}

async function display() {
  let redraw = () => {};
  const { content, triangles, points, missingResources, configureLayers, volume } =
    await loadModel(JSON.parse(document.getElementById('mesh-data').content.textContent), () => redraw());
  const model = new Group();
  model.add(...content);
  const bounds = new Box3().setFromObject(model).getBoundingSphere(new Sphere());
  if (!Number.isFinite(bounds.radius) || ![bounds.center.x, bounds.center.y, bounds.center.z].every(Number.isFinite)) {
    throw new Error('Invalid model bounds');
  }
  const radius = Math.max(bounds.radius, 1e-9);
  const camera = new PerspectiveCamera(43, 1, 0.02, 100);
  camera.position.set(3.0, 2.4, 3.5);
  model.scale.setScalar(1 / radius);
  model.position.copy(bounds.center).multiplyScalar(-1 / radius);

  const scene = new Scene();
  let renderer;
  try { renderer = new WebGLRenderer({ alpha: true, antialias: true }); }
  catch { throw new Error('浏览器无法创建 WebGL 三维视图。'); }
  let disposeLayers;
  try { disposeLayers = await configureLayers?.(renderer, radius); }
  catch (error) {
    disposeModel(model);
    renderer.dispose();
    renderer.forceContextLoss();
    throw error;
  }
  if (volume) renderer.setClearColor(getComputedStyle(stage).backgroundColor, 1);
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.domElement.tabIndex = 0;
  renderer.domElement.setAttribute('aria-label', '交互三维视图');
  stage.append(renderer.domElement);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.minDistance = 0.45;
  controls.maxDistance = 18;
  controls.listenToKeyEvents(renderer.domElement);
  controls.update();
  controls.saveState();
  const light = new DirectionalLight(0xffffff, 2.15);
  light.position.set(3, 4, 5);
  scene.add(model, new AmbientLight(0xffffff, 1.35), light);

  const render = () => renderer.render(scene, camera);
  redraw = render;
  const resize = () => {
    if (!stage.clientWidth || !stage.clientHeight) return;
    renderer.setSize(stage.clientWidth, stage.clientHeight, false);
    camera.aspect = stage.clientWidth / stage.clientHeight;
    camera.updateProjectionMatrix();
    render();
  };
  const observer = new ResizeObserver(resize);
  observer.observe(stage);
  controls.addEventListener('change', render);
  reset.addEventListener('click', () => controls.reset());
  spin.addEventListener('click', () => {
    controls.autoRotate = !controls.autoRotate;
    spin.setAttribute('aria-pressed', String(controls.autoRotate));
    renderer.setAnimationLoop(controls.autoRotate ? () => controls.update() : null);
  });
  window.addEventListener('pagehide', () => {
    redraw = () => {};
    observer.disconnect();
    controls.dispose();
    renderer.setAnimationLoop(null);
    disposeLayers?.();
    disposeModel(model);
    renderer.dispose();
    renderer.forceContextLoss();
  }, { once: true });
  const details = [triangles && ('三角形 ' + triangles.toLocaleString()), points && ('点 ' + points.toLocaleString())].filter(Boolean);
  status.textContent = details.join(' · ') || '三维线框';
  if (missingResources) status.textContent += ' · 外部纹理以纯色显示';
  resize();
}

void display().catch(error => {
  status.textContent = /[\u4e00-\u9fff]/u.test(error.message) ? error.message : '无法读取此模型或嵌入资源。';
  reset.disabled = spin.disabled = true;
});
