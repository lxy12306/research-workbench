import { parentPort, workerData } from 'node:worker_threads';
import { deflateSync } from 'node:zlib';
import { zipSync } from 'fflate';
import { DOMParser } from '@xmldom/xmldom';
import { Group, LineSegments, Mesh, Points } from 'three';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { PCDLoader } from 'three/addons/loaders/PCDLoader.js';
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { prepare3mfAssembly, prepare3mfColors, productionNamespace } from './3mf-assembly.mjs';
import { expandBasisTextures } from './glb-basis-textures.mjs';
import { expandDraco } from './glb-draco.mjs';
import { officeParts } from '../../documents/office-archive.mjs';

const vertexLimit = 500_000;
const maxGeometryBytes = 16 * 1024 * 1024;
const meshoptExtensions = ['EXT_meshopt_compression', 'KHR_meshopt_compression'];
const pack = values => deflateSync(Buffer.from(values.buffer, values.byteOffset, values.byteLength)).toString('base64');
const assetPayload = (format, bytes) => ({ asset: { format, bytes: pack(bytes) } });

function xmlText(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(text)) throw new Error('三维文件含有不支持的 XML 声明。');
  return text;
}

function colladaAsset(data) {
  const text = xmlText(data);
  const document = new DOMParser({ onError: () => { throw new Error('DAE 模型 XML 无效。'); } })
    .parseFromString(text, 'application/xml');
  const root = document.documentElement;
  if (root?.localName !== 'COLLADA') throw new Error('DAE 文件缺少 COLLADA 模型。');
  const references = new Set();
  for (const library of Array.from(root.childNodes).filter(node => node.localName === 'library_images')) {
    for (const image of Array.from(library.childNodes).filter(node => node.localName === 'image')) {
      const reference = Array.from(image.childNodes).find(node => node.localName === 'init_from')?.textContent;
      if (reference && reference.length <= 1024) references.add(reference);
      if (references.size >= 32) break;
    }
    if (references.size >= 32) break;
  }
  return { ...assetPayload('dae', data), references: [...references] };
}

function manufacturingAsset(data) {
  const entries = officeParts(data, () => true, undefined, { complete: true });
  const models = new Map(Object.entries(entries).filter(([name]) => /\.model$/i.test(name)).map(([name, bytes]) => [name, xmlText(bytes)]));
  if (!models.size || !entries['_rels/.rels']) {
    throw new Error('3MF 文件缺少模型或项目关系。');
  }
  let assembly = models.size > 1;
  let elements = 0;
  for (const [name, text] of models) {
    if (text.includes(productionNamespace) ||
        /<(?:[^\s:<>/]+:)?(?:multiproperties|(?:pb(?:metallic|specular)(?:texture)?|translucent)displayproperties)(?=[\s/>])/.test(text) ||
        !/^3D\/[^/]+\.model$/.test(name)) assembly = true;
    if (!/<(?:[\w.-]+:)?model(?:\s|>)/.test(text)) throw new Error('3MF 文件中的模型 XML 无效。');
    for (const _tag of text.matchAll(/<(?:[\w.-]+:)?(?:vertex|triangle)\b/g)) {
      if (++elements > vertexLimit) throw new Error('3MF 文件的顶点或三角形过多。');
    }
  }
  if (assembly) {
    const { archive, groups, metersPerModelUnit } = prepare3mfAssembly(entries, models);
    const result = assetPayload('3mf', zipSync(archive, { level: 0 }));
    if (groups.length) result.materialLayers = groups.map(({ values, ...group }) => ({ ...group, samples: pack(values) }));
    if (groups.some(group => group.optics?.kind === 'translucent')) result.metersPerModelUnit = metersPerModelUnit;
    return result;
  }
  for (const [name, text] of models) {
    const preview = prepare3mfColors(text);
    if (preview !== text) entries[name] = Buffer.from(preview);
  }
  return assetPayload('3mf', zipSync(entries, { level: 0 }));
}

function glbBuffers(bytes, jsonEnd, buffers) {
  const sources = new Map();
  const binaryLength = jsonEnd + 8 <= bytes.length && bytes.toString('ascii', jsonEnd + 4, jsonEnd + 8) === 'BIN\0' ?
    bytes.readUInt32LE(jsonEnd) : 0;
  return index => {
    const stored = sources.get(index);
    if (stored) return stored;
    const original = buffers[index];
    let source;
    if (original.uri) {
      const match = /^data:application\/(?:octet-stream|gltf-buffer);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(original.uri);
      if (match) source = Buffer.from(match[1], 'base64');
      if (source?.length !== original.byteLength) throw new Error('GLB 内嵌缓冲区长度无效。');
    } else if (index === 0 && binaryLength >= original.byteLength && binaryLength - original.byteLength <= 3 &&
        jsonEnd + 8 + binaryLength <= bytes.length) {
      source = bytes.subarray(jsonEnd + 8, jsonEnd + 8 + original.byteLength);
    }
    if (!source) throw new Error('GLB 缺少压缩几何所引用的缓冲区。');
    sources.set(index, source);
    return source;
  };
}

async function expandMeshopt(gltf, sourceBuffer, maxBytes) {
  const { bufferViews, buffers } = gltf;
  const jobs = [];
  let length = 0;
  for (const view of bufferViews) {
    const extensions = meshoptExtensions.filter(name => Object.hasOwn(view.extensions ?? {}, name));
    if (!extensions.length) continue;
    if (extensions.length !== 1 || !view.extensions[extensions[0]]) throw new Error('GLB 的 Meshopt 数据布局无效。');
    const [extension] = extensions;
    const { buffer, byteOffset = 0, byteLength, byteStride, count, mode, filter = 'NONE' } = view.extensions[extension];
    const parent = buffers[view.buffer];
    const source = buffers[buffer];
    const decodedLength = byteStride * count;
    const viewStart = view.byteOffset ?? 0;
    if (!Number.isSafeInteger(buffer) || !source || !Number.isSafeInteger(view.buffer) || !parent ||
        ![byteOffset, byteLength, byteStride, count, viewStart, decodedLength].every(Number.isSafeInteger) ||
        byteOffset < 0 || byteLength <= 0 || byteOffset + byteLength > source.byteLength ||
        count <= 0 || byteStride <= 0 || view.byteLength !== decodedLength || viewStart < 0 ||
        viewStart + decodedLength > parent.byteLength || (view.byteStride !== undefined && view.byteStride !== byteStride)) {
      throw new Error('GLB 的 Meshopt 数据布局无效。');
    }
    const boundedFilter = filter === 'NONE' || (filter === 'OCTAHEDRAL' && [4, 8].includes(byteStride)) ||
      (filter === 'QUATERNION' && byteStride === 8) || (filter === 'EXPONENTIAL' && byteStride % 4 === 0) ||
      (filter === 'COLOR' && extension === 'KHR_meshopt_compression' && [4, 8].includes(byteStride));
    const validMode = mode === 'ATTRIBUTES' ? byteStride % 4 === 0 && byteStride <= 256 :
      (mode === 'INDICES' || (mode === 'TRIANGLES' && count % 3 === 0)) && [2, 4].includes(byteStride) && filter === 'NONE';
    if (!boundedFilter || !validMode) throw new Error('GLB 的 Meshopt 压缩模式或滤波器无效。');
    const start = Math.ceil(length / 4) * 4;
    length = start + decodedLength;
    if (length > maxBytes) throw new Error('GLB Meshopt 解压后的数据超出预览限制。');
    jobs.push({ view, extension, buffer, byteOffset, byteLength, byteStride, count, mode, filter, start, decodedLength });
  }
  if (!jobs.length) return 0;
  const { MeshoptDecoder } = await import('three/addons/libs/meshopt_decoder.module.js');
  await MeshoptDecoder.ready;
  const output = Buffer.alloc(length);
  for (const job of jobs) {
    const source = sourceBuffer(job.buffer).subarray(job.byteOffset, job.byteOffset + job.byteLength);
    const target = output.subarray(job.start, job.start + job.decodedLength);
    try { MeshoptDecoder.decodeGltfBuffer(target, job.count, job.byteStride, source, job.mode, job.filter); }
    catch { throw new Error('GLB 的 Meshopt 几何数据无法解压。'); }
    job.view.buffer = buffers.length;
    job.view.byteOffset = job.start;
    delete job.view.extensions[job.extension];
    if (!Object.keys(job.view.extensions).length) delete job.view.extensions;
  }
  buffers.push({ byteLength: length, uri: 'data:application/octet-stream;base64,' + output.toString('base64') });
  for (const field of ['extensionsUsed', 'extensionsRequired']) {
    if (Array.isArray(gltf[field])) gltf[field] = gltf[field].filter(name => !meshoptExtensions.includes(name));
  }
  return length;
}

function repackGlb(bytes, jsonEnd, gltf) {
  const json = Buffer.from(JSON.stringify(gltf));
  const paddedLength = Math.ceil(json.length / 4) * 4;
  const packed = Buffer.alloc(20 + paddedLength, 32);
  bytes.copy(packed, 0, 0, 20);
  packed.writeUInt32LE(packed.length + bytes.length - jsonEnd, 8);
  packed.writeUInt32LE(paddedLength, 12);
  json.copy(packed, 20);
  return Buffer.concat([packed, bytes.subarray(jsonEnd)]);
}

async function glbAsset(data) {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (bytes.length < 20 || bytes.toString('ascii', 0, 4) !== 'glTF' || bytes.readUInt32LE(4) !== 2 ||
      bytes.readUInt32LE(8) !== bytes.length || bytes.toString('ascii', 16, 20) !== 'JSON') {
    throw new Error('GLB 文件头无效。');
  }
  const jsonEnd = 20 + bytes.readUInt32LE(12);
  if (jsonEnd > bytes.length || jsonEnd % 4) throw new Error('GLB 场景目录长度无效。');
  const gltf = JSON.parse(bytes.toString('utf8', 20, jsonEnd));
  const { asset, accessors = [], buffers = [], images = [], nodes = [], bufferViews = [] } = gltf;
  if (!/^2\./.test(asset?.version ?? '')) throw new Error('GLB 预览需要 glTF 2.x 资产。');
  if ([...buffers, ...images].some(resource => resource.uri !== undefined &&
      (typeof resource.uri !== 'string' || !resource.uri.startsWith('data:')))) {
    throw new Error('GLB 预览仅加载嵌入模型的资源。');
  }
  if (buffers.some(({ byteLength }) => !Number.isSafeInteger(byteLength) || byteLength < 1) ||
      buffers.reduce((total, buffer) => total + buffer.byteLength, 0) > maxGeometryBytes) {
    throw new Error('GLB 二进制数组超出预览限制。');
  }
  if (nodes.length > 4096 || accessors.length > 4096 || bufferViews.length > 4096 ||
      accessors.some(({ count }) => !Number.isSafeInteger(count) || count < 1 || count > vertexLimit * 3)) {
    throw new Error('GLB 场景的节点或几何数组超出预览限制。');
  }
  const visits = new Uint8Array(nodes.length);
  function visit(index, depth) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= nodes.length || depth > 128 || visits[index] === 1) {
      throw new Error('GLB 场景的节点层级无效。');
    }
    if (visits[index] === 2) return;
    visits[index] = 1;
    for (const child of nodes[index].children ?? []) visit(child, depth + 1);
    visits[index] = 2;
  }
  nodes.forEach((_node, index) => visit(index, 1));
  const preview = { ...gltf, buffers, bufferViews, accessors };
  const sourceBuffer = glbBuffers(bytes, jsonEnd, buffers);
  const maxBytes = maxGeometryBytes - bytes.length;
  const meshopt = await expandMeshopt(preview, sourceBuffer, maxBytes);
  const draco = await expandDraco(preview, sourceBuffer, maxBytes - meshopt, vertexLimit);
  const textures = await expandBasisTextures(preview, sourceBuffer, maxBytes - meshopt - draco);
  return assetPayload('glb', meshopt || draco || textures ? repackGlb(bytes, jsonEnd, preview) : bytes);
}

function inspectPcd(bytes, header) {
  const data = /^DATA[ \t]+(ascii|binary|binary_compressed)\r?$/im.exec(header);
  if (!data) throw new Error('PCD 文件缺少可用的数据声明。');
  const field = name => new RegExp('^' + name + '[ \\t]+([^\\r\\n]+)', 'mi').exec(header.slice(0, data.index))?.[1]?.trim();
  const points = Number(field('POINTS') ?? Number(field('WIDTH')) * Number(field('HEIGHT')));
  if (!Number.isSafeInteger(points) || points < 1 || points > vertexLimit) throw new Error('PCD 点数无效或过多。');
  if (data[1].toLowerCase() === 'ascii') return;
  const sizes = field('SIZE')?.split(/\s+/).map(Number) ?? [];
  const counts = field('COUNT')?.split(/\s+/).map(Number) ?? sizes.map(() => 1);
  const width = sizes.reduce((sum, size, index) => sum + size * counts[index], 0);
  if (!sizes.length || sizes.length !== counts.length || sizes.some(size => ![1, 2, 4, 8].includes(size)) ||
      counts.some(count => !Number.isSafeInteger(count) || count < 1) ||
      !Number.isSafeInteger(width) || width * points > maxGeometryBytes) throw new Error('PCD 字段布局超出预览限制。');
  const start = data.index + data[0].length + 1;
  if (data[1].toLowerCase() === 'binary') {
    if (bytes.length - start < width * points) throw new Error('PCD 数据不完整。');
  } else {
    if (bytes.length - start < 8 || bytes.readUInt32LE(start + 4) !== width * points ||
        bytes.readUInt32LE(start) > bytes.length - start - 8) throw new Error('PCD 压缩数据长度无效。');
  }
}

function parse(data, extension) {
  const bytes = Buffer.from(data.buffer);
  const header = bytes.subarray(0, 65_536).toString('latin1');
  if (extension === 'obj') return new OBJLoader().parse(new TextDecoder('utf-8').decode(data));
  if (extension === 'pcd') {
    inspectPcd(bytes, header);
    return new PCDLoader().parse(data.buffer);
  }
  if (extension === 'ply') {
    const end = /^end_header\r?$/m.exec(header);
    if (!end || !/^ply\r?\n/.test(header)) throw new Error('PLY 文件头无效。');
    const counts = [...header.slice(0, end.index).matchAll(/^element[ \t]+\S+[ \t]+(\S+)/gm)].map(match => Number(match[1]));
    if (!counts.length || counts.some(count => !Number.isSafeInteger(count) || count < 0 || count > vertexLimit)) {
      throw new Error('PLY 几何元素数量无效或过多。');
    }
    const geometry = new PLYLoader().parse(data.buffer);
    return geometry.index ? new Mesh(geometry) : new Points(geometry);
  }
  return new Mesh(new STLLoader().parse(data.buffer));
}

function floatAttributes(attribute) {
  const values = new Float32Array(attribute.count * 3);
  for (let i = 0; i < attribute.count; i++) {
    values[i * 3] = attribute.getX(i);
    values[i * 3 + 1] = attribute.getY(i);
    values[i * 3 + 2] = attribute.getZ(i);
  }
  if (!values.every(Number.isFinite)) throw new Error('几何坐标包含非有限值。');
  return values;
}

function geometryData(model) {
  const scene = new Group();
  scene.add(model);
  scene.updateMatrixWorld(true);
  const meshes = [];
  let vertices = 0;
  let points = 0;
  let triangles = 0;
  let bytes = 0;
  scene.traverse(item => {
    if (!item.isMesh && !item.isPoints && !item.isLineSegments) return;
    const geometry = item.geometry;
    const position = geometry?.getAttribute('position');
    if (!position?.count) return;
    const color = geometry.getAttribute('color');
    const index = geometry.index;
    if (index && !index.array.every(value => Number.isSafeInteger(value) && value >= 0 && value < position.count)) {
      throw new Error('网格索引指向不存在的顶点。');
    }
    vertices += position.count;
    bytes += position.count * (color ? 24 : 12) + (index?.count ?? 0) * 4;
    if (vertices > vertexLimit || bytes > maxGeometryBytes || meshes.length >= 192) {
      throw new Error('模型几何数据超过预览限制。');
    }
    const kind = item.isMesh ? 'triangles' : item.isPoints ? 'points' : 'lines';
    if (kind === 'points') points += position.count;
    if (kind === 'triangles') {
      const count = index?.count ?? position.count;
      if (count % 3) throw new Error('网格三角形没有完整的顶点。');
      triangles += count / 3;
    }
    geometry.applyMatrix4(item.matrixWorld);
    meshes.push({
      kind, position: pack(floatAttributes(position)),
      ...(color?.count === position.count && { color: pack(floatAttributes(color)) }),
      ...(index && { index: pack(Uint32Array.from(index.array)) }),
    });
  });
  if (!meshes.length) throw new Error('模型中没有可预览的顶点。');
  return { vertices, triangles, points, meshes };
}

try {
  const { data, extension } = workerData;
  const packaged = { glb: glbAsset, dae: colladaAsset, '3mf': manufacturingAsset };
  parentPort.postMessage(Object.hasOwn(packaged, extension) ? await packaged[extension](data) : geometryData(parse(data, extension)));
} catch (error) {
  parentPort.postMessage({ error: /[\u4e00-\u9fff]/u.test(error.message) ? error.message : '无法读取此三维文件。' });
}
