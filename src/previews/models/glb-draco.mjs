import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { limitWasmMemory } from './wasm-memory-limit.mjs';

export const dracoExtension = 'KHR_draco_mesh_compression';
const require = createRequire(import.meta.url);
const attributeTypes = {
  5120: [Int8Array, 'DT_INT8'], 5121: [Uint8Array, 'DT_UINT8'],
  5122: [Int16Array, 'DT_INT16'], 5123: [Uint16Array, 'DT_UINT16'],
  5125: [Uint32Array, 'DT_UINT32'], 5126: [Float32Array, 'DT_FLOAT32'],
};
const vectorSize = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const indexMaximum = { 5121: 255, 5123: 65535, 5125: 4294967295 };
const integerIndex = value => Number.isSafeInteger(value) && value >= 0;
const invalidLayout = () => new Error('GLB 的 Draco 几何布局无效。');

async function boundedDecoder() {
  const { default: draco } = await import('draco3dgltf');
  const wasm = await readFile(require.resolve('draco3dgltf/draco_decoder_gltf.wasm'));
  return draco.createDecoderModule({ wasmBinary: limitWasmMemory(wasm, 1024) });
}

function decodeBytes(module, length, read, consume) {
  const pointer = module._malloc(length);
  if (!pointer) throw new Error('Draco 解码器超出内存限制。');
  try {
    if (!read(pointer)) throw new Error('GLB 的 Draco 几何数据无法解压。');
    return consume(pointer);
  } finally { module._free(pointer); }
}

function compressedView(gltf, index, sourceBuffer) {
  const view = integerIndex(index) ? gltf.bufferViews[index] : undefined;
  const start = view?.byteOffset ?? 0;
  if (!view || ![view.buffer, start, view.byteLength].every(integerIndex) || !view.byteLength ||
      start + view.byteLength > (gltf.buffers[view.buffer]?.byteLength ?? 0)) throw invalidLayout();
  const bytes = sourceBuffer(view.buffer).subarray(start, start + view.byteLength);
  return new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export async function expandDraco(gltf, sourceBuffer, maxBytes, maxVertices) {
  const jobs = (gltf.meshes ?? []).flatMap(mesh => mesh.primitives)
    .filter(primitive => Object.hasOwn(primitive?.extensions ?? {}, dracoExtension));
  if (!jobs.length) return 0;
  if (jobs.length > 4096) throw invalidLayout();
  const module = await boundedDecoder();
  const decoder = new module.Decoder();
  const parts = [];
  const buffer = gltf.buffers.length;
  let byteLength = 0;
  let faces = 0;
  const addAccessor = (accessor, length, decode, byteStride) => {
    const start = Math.ceil(byteLength / 4) * 4;
    if (!integerIndex(length) || !length || start + length > maxBytes ||
        gltf.accessors.length >= 4096 || gltf.bufferViews.length >= 4096) {
      throw new Error('GLB Draco 解压后的几何数据超出预览限制。');
    }
    const data = decode();
    parts.push({ start, data });
    byteLength = start + length;
    const { byteOffset: _offset, bufferView: _view, sparse: _sparse, ...metadata } = accessor;
    const index = gltf.accessors.length;
    gltf.accessors.push({ ...metadata, bufferView: gltf.bufferViews.length });
    gltf.bufferViews.push({ buffer, byteOffset: start, byteLength: length, ...(byteStride && { byteStride }) });
    return index;
  };
  try {
    for (const primitive of jobs) {
      const extension = primitive.extensions[dracoExtension];
      const mode = primitive.mode ?? 4;
      if (![4, 5].includes(mode) || !extension?.attributes || !Object.hasOwn(extension.attributes, 'POSITION')) throw invalidLayout();
      const compressed = compressedView(gltf, extension.bufferView, sourceBuffer);
      const mesh = new module.Mesh();
      try {
        const status = decoder.DecodeArrayToMesh(compressed, compressed.byteLength, mesh);
        if (!status.ok()) throw new Error('GLB 的 Draco 几何数据无法解压。');
        const points = mesh.num_points();
        const faceCount = mesh.num_faces();
        faces += faceCount;
        if (!points || !faceCount || points > maxVertices || faces > maxVertices) throw invalidLayout();
        for (const [name, id] of Object.entries(extension.attributes)) {
          const accessorIndex = Object.hasOwn(primitive.attributes ?? {}, name) ? primitive.attributes[name] : undefined;
          const accessor = integerIndex(accessorIndex) ? gltf.accessors[accessorIndex] : undefined;
          const format = Object.hasOwn(attributeTypes, accessor?.componentType) && attributeTypes[accessor.componentType];
          const components = Object.hasOwn(vectorSize, accessor?.type) && vectorSize[accessor.type];
          if (!integerIndex(id) || id > 0xffffffff || !format || !components || accessor.count !== points) throw invalidLayout();
          const attribute = decoder.GetAttributeByUniqueId(mesh, id);
          if (!attribute?.ptr || attribute.num_components() !== components) throw invalidLayout();
          const [Type, dataType] = format;
          const itemBytes = components * Type.BYTES_PER_ELEMENT;
          const stride = Math.ceil(itemBytes / 4) * 4;
          primitive.attributes[name] = addAccessor(accessor, stride * points, () => {
            const length = itemBytes * points;
            return decodeBytes(module, length,
              pointer => decoder.GetAttributeDataArrayForAllPoints(mesh, attribute, module[dataType], length, pointer), pointer => {
                if (Type === Float32Array && !new Float32Array(module.HEAPU8.buffer, pointer, length / 4).every(Number.isFinite)) {
                  throw invalidLayout();
                }
                const source = Buffer.from(module.HEAPU8.buffer, pointer, length);
                if (stride === itemBytes) return Buffer.from(source);
                const padded = Buffer.alloc(stride * points);
                for (let index = 0; index < points; index++) source.copy(padded, index * stride, index * itemBytes, (index + 1) * itemBytes);
                return padded;
              });
          }, stride !== itemBytes ? stride : undefined);
        }
        const count = faceCount * 3;
        const original = primitive.indices === undefined ? { type: 'SCALAR', componentType: 5125, count } :
          integerIndex(primitive.indices) ? gltf.accessors[primitive.indices] : undefined;
        const maximum = Object.hasOwn(indexMaximum, original?.componentType) && indexMaximum[original.componentType];
        if (!original || original.type !== 'SCALAR' || !maximum || original.normalized ||
            (mode === 4 && original.count !== count)) throw invalidLayout();
        const [IndexType] = attributeTypes[original.componentType];
        primitive.indices = addAccessor({ ...original, count }, count * IndexType.BYTES_PER_ELEMENT, () =>
          decodeBytes(module, count * 4, pointer => decoder.GetTrianglesUInt32Array(mesh, count * 4, pointer), pointer => {
            const indices = new Uint32Array(module.HEAPU8.buffer, pointer, count);
            if (!indices.every(index => index < points && index <= maximum)) throw invalidLayout();
            const converted = IndexType.from(indices);
            return Buffer.from(converted.buffer);
          }));
        // Draco builds a triangle mesh; write its explicit triangles even when the source used a strip.
        primitive.mode = 4;
        delete primitive.extensions[dracoExtension];
        if (!Object.keys(primitive.extensions).length) delete primitive.extensions;
      } finally { module.destroy(mesh); }
    }
  } finally { module.destroy(decoder); }
  const output = Buffer.alloc(byteLength);
  for (const { start, data } of parts) data.copy(output, start);
  gltf.buffers.push({ byteLength, uri: 'data:application/octet-stream;base64,' + output.toString('base64') });
  for (const field of ['extensionsUsed', 'extensionsRequired']) {
    if (Array.isArray(gltf[field])) gltf[field] = gltf[field].filter(name => name !== dracoExtension);
  }
  return byteLength;
}
