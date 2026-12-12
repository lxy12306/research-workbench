import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { inflateSync } from 'node:zlib';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { unzipSync, zipSync } from 'fflate';
import { chromium } from 'playwright-core';
import { installedChromium } from '../src/workspace/browser-workspace.mjs';
import { createWorkbench } from '../server.mjs';

function binaryStl() {
  const file = Buffer.alloc(134);
  file.writeUInt32LE(1, 80);
  file.writeFloatLE(1, 92);
  file.writeFloatLE(1, 108);
  file.writeFloatLE(1, 124);
  return file;
}

const obj = 'v 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 0 1\nf 1 2 3\nf 1 4 2\nf 2 4 3\nf 3 4 1\n';
const ply = 'ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\n' +
  'element face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n0 1 0\n3 0 1 2\n';
const pcdHeader = 'VERSION .7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nCOUNT 1 1 1\nWIDTH 3\nHEIGHT 1\nPOINTS 3\n';
const pcd = pcdHeader + 'DATA ascii\n0 0 0\n1 0 0\n0 1 0\n';

function compressedPcd() {
  const positions = Buffer.alloc(36);
  positions.writeFloatLE(1, 4);
  positions.writeFloatLE(1, 20);
  const ranges = Buffer.alloc(8);
  ranges.writeUInt32LE(38, 0);
  ranges.writeUInt32LE(36, 4);
  return Buffer.concat([Buffer.from(pcdHeader + 'DATA binary_compressed\n'), ranges,
    Buffer.from([31]), positions.subarray(0, 32), Buffer.from([3]), positions.subarray(32)]);
}

function texturedGlb({ external = false, cycle = false } = {}) {
  const canvas = createCanvas(2, 2);
  const context = canvas.getContext('2d');
  context.fillStyle = '#f42518';
  context.fillRect(0, 0, 2, 2);
  const texture = canvas.toBuffer('image/png');
  const positions = [0, 0, 0, 1, 0, 0, 0, 1, 0];
  const texcoords = [0, 0, 1, 0, 0, 1];
  const mesh = Buffer.alloc(60 + Math.ceil(texture.length / 4) * 4);
  [...positions, ...texcoords].forEach((value, index) => mesh.writeFloatLE(value, index * 4));
  texture.copy(mesh, 60);
  const model = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, ...(cycle && { children: [0] }) }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
    buffers: [{ byteLength: mesh.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 24 },
      { buffer: 0, byteOffset: 60, byteLength: texture.length }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC2' }],
    images: [external ? { uri: 'https://unregistered.example/texture.png' } : { bufferView: 2, mimeType: 'image/png' }],
    textures: [{ source: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0 } }],
  };
  return buildGlb(model, mesh);
}

function buildGlb(model, mesh) {
  const json = Buffer.from(JSON.stringify(model));
  const aligned = Math.ceil(json.length / 4) * 4;
  const jsonChunk = Buffer.alloc(8 + aligned, 0x20);
  jsonChunk.writeUInt32LE(aligned, 0);
  jsonChunk.write('JSON', 4);
  json.copy(jsonChunk, 8);
  const header = Buffer.alloc(12);
  header.write('glTF');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + jsonChunk.length + (mesh ? 8 + mesh.length : 0), 8);
  if (!mesh) return Buffer.concat([header, jsonChunk]);
  const binaryHeader = Buffer.alloc(8);
  binaryHeader.writeUInt32LE(mesh.length, 0);
  binaryHeader.write('BIN', 4);
  return Buffer.concat([header, jsonChunk, binaryHeader, mesh]);
}

// Copyright 2015-2022 The Khronos Group Inc. Apache-2.0, see KTX-Software-LICENSE.txt.
// Khronos KTX-Software revision 8a7324de7d5739591fbe3804ac62bcf94a53bf12.
// alpha_simple_blze.ktx2 (original); ktx_document_uastc_rdo_4_zstd_5.ktx2 (level 7 repacked as base level).
const etc1s = Buffer.from('q0tUWCAyMLsNChoKAAAAAAEAAAAIAAAACAAAAAAAAAAAAAAAAQAAAAEAAAABAAAAaAAAADwAAACkAAAARAAAAOgAAAAAAAAAjAAAAAAAAAB0AQAAAAAAAAMAAAAAAAAAAAAAAAAAAAA8AAAAAAAAAAIAOACjAQIAAwMAAAgIAAAAAAAAAAA/AAAAAAAAAAAA/////0AAPw8AAAAAAAAAAP////9AAAAAS1RYd3JpdGVyAGt0eCBjcmVhdGUgdjUuMC5fX2RlZmF1bHRfXyAvIGxpYmt0eCB2NS4wLl9fZGVmYXVsdF9fAAIAAgAtAAAACQAAAC4AAAAAAAAAAAAAAAAAAAABAAAAAQAAAAIAAAABwAQAAAAAAAACBJgbIAAAAAjDNpE+kQBgAgAAAAAAAIEATAEQAAAAACBZwD2sqqqqUlVVVQUUwEQAAAAAAAASQQCYAAAAAAAAQBgCogQMAAAAg3Z7SQSiIABMAAgAAAAAIAIBBkwO', 'base64');
const uastc = Buffer.from('q0tUWCAyMLsNChoKAAAAAAEAAAAIAAAACAAAAAAAAAAAAAAAAQAAAAEAAAACAAAAaAAAACwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACUAAAAAAAAAEkAAAAAAAAAQAAAAAAAAAAsAAAAAAAAAAIAKACmAQIAAwMAABAAAAAAAAAAAAB/AwAAAAAAAAAA/////yi1L/0gQAECAA88jw6goaGBf3+fvz0GBk5Kjw4AQkJCAnLvEPgA0RPB8o89ICEgICDQ3tD/4P+wzcK6zLPCwsICJuEB4QDgNPQ=', 'base64');

function basisGlb(texture, { uri = false, fallback = false, fallbackUri } = {}) {
  const reference = texturedGlb();
  const jsonEnd = 20 + reference.readUInt32LE(12);
  const model = JSON.parse(reference.toString('utf8', 20, jsonEnd));
  let binary = reference.subarray(jsonEnd + 8);
  const basis = 'KHR_texture_basisu';
  model.extensionsUsed = [basis, 'KHR_materials_unlit'];
  if (!fallback) model.extensionsRequired = [basis];
  model.materials[0].extensions = { KHR_materials_unlit: {} };
  model.textures = [0, 1].map(sampler => ({ sampler, ...(fallback && { source: 0 }), extensions: { [basis]: { source: 1 } } }));
  model.samplers = [{ wrapS: 33071 }, { wrapS: 10497 }];
  if (fallbackUri) model.images[0] = { uri: fallbackUri };
  if (uri) model.images.push({ uri: 'data:image/ktx2;base64,' + texture.toString('base64') });
  else {
    model.bufferViews.push({ buffer: 0, byteOffset: binary.length, byteLength: texture.length });
    model.images.push({ mimeType: 'image/ktx2', bufferView: model.bufferViews.length - 1 });
    binary = Buffer.concat([binary, texture, Buffer.alloc((4 - texture.length % 4) % 4)]);
    model.buffers[0].byteLength = binary.length;
  }
  return buildGlb(model, binary);
}

test('GLB Basis textures preserve the base level and original project bytes', { timeout: 25_000 }, async t => {
  const temporary = await realpath(tmpdir());
  const directory = await mkdtemp(join(temporary, 'yanlu-basis-test-'));
  const app = createWorkbench({ directory, env: {} });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    const path = await realpath(directory);
    if (dirname(path) === temporary && basename(path).startsWith('yanlu-basis-test-')) await rm(path, { recursive: true, force: true });
  });
  const origin = await app.listen(0);
  const files = origin + '/api/projects/research/files';
  async function upload(name, body) {
    const response = await fetch(files + '?' + new URLSearchParams({ name }), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
    });
    assert.equal(response.status, 201);
    return files + '/' + (await response.json()).id;
  }
  async function preview(path) {
    const response = await fetch(path + '/mesh');
    assert.equal(response.status, 200, await response.clone().text());
    assert.match(response.headers.get('content-security-policy'), /sandbox allow-scripts$/);
    const payload = JSON.parse(/<template id="mesh-data">(.*?)<\/template>/s.exec(await response.text())[1]);
    const glb = inflateSync(Buffer.from(payload.asset.bytes, 'base64'));
    return JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));
  }
  for (const [name, source, expected] of [
    ['basis-alpha.glb', basisGlb(etc1s, { fallback: true }), 'b7836c6d0f67df60fb4dc58e26f59c1cb61b58bd9430914bc0264cb868c2777f'],
    ['basis-uastc.glb', basisGlb(uastc, { uri: true }), '099c3432f8de9b226108e7d5e6bb338c1b76878a80d1aef24df70357729d75a4'],
  ]) {
    const path = await upload(name, source);
    const model = await preview(path);
    assert.deepEqual(model.extensionsUsed, ['KHR_materials_unlit']);
    assert.deepEqual(model.textures, [{ sampler: 0, source: 1 }, { sampler: 1, source: 1 }]);
    const png = Buffer.from(model.images[1].uri.split(',')[1], 'base64');
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [8, 8]);
    const scanlines = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
    assert.equal(createHash('sha256').update(scanlines).digest('hex'), expected);
    assert.deepEqual(Buffer.from(await fetch(path).then(response => response.arrayBuffer())), source);
  }
  const corrupt = Buffer.from(etc1s);
  corrupt.writeBigUInt64LE(2n ** 54n, 80);
  const optional = await upload('basis-fallback.glb', basisGlb(corrupt, { fallback: true }));
  assert.deepEqual((await preview(optional)).textures, [{ sampler: 0, source: 0 }, { sampler: 1, source: 0 }]);
  const jpeg = createCanvas(2, 2).toBuffer('image/jpeg');
  const optionalJpeg = await upload('basis-jpeg-fallback.glb', basisGlb(corrupt, {
    fallback: true, fallbackUri: 'data:image/jpeg;base64,' + jpeg.toString('base64'),
  }));
  assert.equal((await preview(optionalJpeg)).textures[0].source, 0);
  const oversized = Buffer.from(etc1s);
  oversized.writeUInt32LE(8192, 20);
  for (const [name, data] of [
    ['basis-invalid.glb', basisGlb(corrupt)],
    ['basis-oversized.glb', basisGlb(oversized)],
    ['basis-invalid-fallback.glb', basisGlb(corrupt, { fallback: true, fallbackUri: 'data:image/png;base64,AAAA' })],
  ]) assert.equal((await fetch((await upload(name, data)) + '/mesh')).status, 400);

  const executablePath = installedChromium(process.env);
  if (!executablePath) return;
  browser = await chromium.launch({ executablePath, chromiumSandbox: true });
  const page = await browser.newPage();
  const remote = [];
  page.on('request', request => {
    if (/^https?:/.test(request.url()) && new URL(request.url()).origin !== origin) remote.push(request.url());
  });
  await page.goto(origin);
  await page.getByRole('button', { name: 'basis-alpha.glb', exact: true }).click();
  const frame = page.frameLocator('#preview-media');
  await frame.getByText('三角形 1', { exact: true }).waitFor({ timeout: 7000 });
  const snapshot = await loadImage(await frame.locator('canvas').screenshot());
  const canvas = createCanvas(snapshot.width, snapshot.height);
  const context = canvas.getContext('2d');
  context.drawImage(snapshot, 0, 0);
  const { data } = context.getImageData(0, 0, snapshot.width, snapshot.height);
  let colored = 0;
  for (let index = 0; index < data.length; index += 4) {
    if (data[index + 2] > data[index] + 15 && data[index + 1] > data[index] + 7) colored++;
  }
  assert.ok(colored > 250, 'Converted ETC1S texture was not rendered');
  await page.locator('[data-close="preview-dialog"]').click();
  await page.getByRole('button', { name: 'basis-uastc.glb', exact: true }).click();
  await frame.getByText('三角形 1', { exact: true }).waitFor({ timeout: 7000 });
  assert.ok((await frame.locator('canvas').boundingBox()).width > 0);
  assert.deepEqual(remote, []);
});

async function dracoFixture() {
  const { default: draco } = await import('draco3dgltf');
  const module = await draco.createEncoderModule();
  const builder = new module.MeshBuilder();
  const encoder = new module.Encoder();
  const mesh = new module.Mesh();
  const compressed = new module.DracoInt8Array();
  try {
    const position = builder.AddFloatAttributeToMesh(mesh, module.POSITION, 3, 3,
      Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0));
    const color = builder.AddUInt8Attribute(mesh, module.COLOR, 3, 3, Uint8Array.of(255, 0, 0, 250, 5, 0, 245, 10, 0));
    builder.AddFacesToMesh(mesh, 1, Uint32Array.of(0, 1, 2));
    encoder.SetEncodingMethod(module.MESH_SEQUENTIAL_ENCODING);
    const length = encoder.EncodeMeshToDracoBuffer(mesh, compressed);
    assert.ok(length > 0);
    const bytes = Buffer.from(Array.from({ length }, (_value, index) => compressed.GetValue(index)));
    return { bytes, position, color };
  } finally {
    for (const item of [compressed, mesh, encoder, builder]) module.destroy(item);
  }
}

function dracoGlb({ bytes, position, color }, { embedded = false, strip = false, invalid } = {}) {
  const extension = 'KHR_draco_mesh_compression';
  const source = Buffer.alloc(Math.ceil(bytes.length / 4) * 4);
  bytes.copy(source);
  if (invalid === 'header') source[0] = 0;
  return buildGlb({
    asset: { version: '2.0' }, scenes: [{ nodes: [0] }], scene: 0, nodes: [{ mesh: 0 }],
    extensionsUsed: [extension], extensionsRequired: [extension],
    meshes: [{ primitives: [{ mode: strip ? 5 : 4, attributes: { POSITION: 0, COLOR_0: 1 }, indices: 2,
      extensions: { [extension]: { bufferView: 0, attributes: { POSITION: position, COLOR_0: invalid === 'id' ? 900 : color } } } }] }],
    buffers: [{ byteLength: bytes.length, ...(embedded && { uri: 'data:application/gltf-buffer;base64,' + bytes.toString('base64') }) }],
    bufferViews: [{ buffer: 0, byteOffset: invalid === 'bounds' ? bytes.length : 0, byteLength: bytes.length }],
    accessors: [
      { componentType: 5126, count: invalid === 'count' ? 2 : 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { componentType: 5121, normalized: true, count: 3, type: 'VEC3' },
      { componentType: 5123, count: 3, type: 'SCALAR' },
    ],
  }, embedded ? null : source);
}

function meshoptGlb({ khr = false, embedded = false, outside = false } = {}) {
  const extension = khr ? 'KHR_meshopt_compression' : 'EXT_meshopt_compression';
  // Original streams encoded by meshoptimizer 1.3.0, bitstream versions 0 and 1.
  const position = Buffer.from(khr ? 'ofrqqgAA/wB/fgAAfwAAAAAAAAAAAAAAAAAAAAAAAAAAAAEBAA==' :
    'oAAAATwAAAD//wE8AAAAfn0AAAEMAAAA/wEMAAAAfgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==', 'base64');
  const indices = Buffer.from('4fAAdodWZ3iphmWJaJgBaQAA', 'base64');
  const rgba = Buffer.from('ob8Afn0A/f0Ag4IAAAAAAAAAAAAAAAAAAAAAAAAAQH/B/wA=', 'base64');
  const parts = [position, indices, ...(khr ? [rgba] : [])];
  const storageLength = parts.reduce((total, bytes) => total + bytes.length, 0);
  const source = Buffer.alloc(Math.ceil(storageLength / 4) * 4);
  let inputOffset = 0;
  for (const part of parts) {
    part.copy(source, inputOffset);
    inputOffset += part.length;
  }
  function compressedView(byteOffset, part, byteStride, mode, unpackedOffset, filter) {
    return { buffer: 1, byteOffset: unpackedOffset, byteLength: byteStride * 3,
      ...(mode === 'ATTRIBUTES' && { byteStride }),
      extensions: { [extension]: {
        buffer: 0, byteOffset, byteLength: part.length, byteStride, mode, count: 3, ...(filter && { filter }),
      } } };
  }
  return buildGlb({
    asset: { version: '2.0' }, scenes: [{ nodes: [0] }], scene: 0, nodes: [{ mesh: 0 }],
    extensionsUsed: [extension], extensionsRequired: [extension],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, ...(khr && { COLOR_0: 2 }) }, indices: 1 }] }],
    buffers: [
      { byteLength: storageLength, ...(embedded && { uri: 'data:application/octet-stream;base64,' +
        source.subarray(0, storageLength).toString('base64') }) },
      { byteLength: khr ? 56 : 42, extensions: { [extension]: { fallback: true } } },
    ],
    bufferViews: [
      compressedView(outside ? source.length : 0, position, 12, 'ATTRIBUTES', 0),
      compressedView(position.length, indices, 2, 'TRIANGLES', 36),
      ...(khr ? [compressedView(position.length + indices.length, rgba, 4, 'ATTRIBUTES', 44, 'COLOR')] : []),
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
      ...(khr ? [{ bufferView: 2, componentType: 5121, normalized: true, count: 3, type: 'VEC4' }] : []),
    ],
  }, embedded ? null : source);
}

const collada = `<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">
  <asset><unit meter="1" name="meter"/><up_axis>Y_UP</up_axis></asset>
  <library_geometries><geometry id="triangle"><mesh>
    <source id="vertices"><float_array id="position-array" count="9">0 0 0 1 0 0 0 1 0</float_array>
      <technique_common><accessor source="#position-array" count="3" stride="3"><param name="X" type="float"/>
        <param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
    <vertices id="positions"><input semantic="POSITION" source="#vertices"/></vertices>
    <triangles count="1"><input semantic="VERTEX" source="#positions" offset="0"/><p>0 1 2</p></triangles>
  </mesh></geometry></library_geometries>
  <library_visual_scenes><visual_scene id="scene"><node id="part"><instance_geometry url="#triangle"/></node></visual_scene></library_visual_scenes>
  <scene><instance_visual_scene url="#scene"/></scene>
</COLLADA>`;
const externalCollada = collada
  .replace('<library_geometries>', `<library_images><image id="image"><init_from>https://unregistered.example/map.png</init_from></image></library_images>
    <library_effects><effect id="effect"><profile_COMMON>
      <newparam sid="surface"><surface type="2D"><init_from>image</init_from></surface></newparam>
      <newparam sid="sampler"><sampler2D><source>surface</source></sampler2D></newparam>
      <technique sid="common"><phong><diffuse><texture texture="sampler" texcoord="UVSET0"/></diffuse></phong></technique>
    </profile_COMMON></effect></library_effects>
    <library_materials><material id="material"><instance_effect url="#effect"/></material></library_materials>
    <library_geometries>`)
  .replace('<triangles count="1">', '<triangles count="1" material="surface-material">')
  .replace('<instance_geometry url="#triangle"/>', `<instance_geometry url="#triangle"><bind_material><technique_common>
    <instance_material symbol="surface-material" target="#material"/>
  </technique_common></bind_material></instance_geometry>`);

const relationships = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/3dmodel.model"/>
</Relationships>`;
const manufacturing = `<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources><object id="1" type="model"><mesh>
    <vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>
    <triangles><triangle v1="0" v2="1" v3="2"/></triangles>
  </mesh></object></resources>
  <build><item objectid="1"/></build>
</model>`;
const threeMf = zipSync({ '_rels/.rels': Buffer.from(relationships), '3D/3dmodel.model': Buffer.from(manufacturing) });
function texturedThreeMf(png) {
  const model = manufacturing.replace('unit="millimeter"', 'unit="millimeter" requiredextensions="m" ' +
    'xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02"')
    .replace('<resources>', '<resources><m:texture2d id="2" path="/3D/Textures/pattern.png" contenttype="image/png"/>' +
      '<m:texture2dgroup id="3" texid="2"><m:tex2coord u="0" v="0"/><m:tex2coord u="1" v="0"/>' +
      '<m:tex2coord u="0" v="1"/></m:texture2dgroup>')
    .replace('<triangle v1="0" v2="1" v3="2"/>', '<triangle v1="0" v2="1" v3="2" pid="3" p1="0" p2="1" p3="2"/>')
    .replace('</object></resources>', '</object><object id="4" type="model"><components><component objectid="1"/>' +
      '<component objectid="1" transform="1 0 0 0 1 0 0 0 1 1.4 0 0"/>' +
      '</components></object><object id="5" type="model"><components><component objectid="4"/></components></object></resources>')
    .replace('<item objectid="1"/>', '<item objectid="5"/>');
  const materialLinks = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="texture" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dtexture" Target="/3D/Textures/pattern.png"/>' +
    '</Relationships>';
  const types = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>' +
    '<Default Extension="png" ContentType="image/png"/></Types>';
  return zipSync({ '[Content_Types].xml': Buffer.from(types), '_rels/.rels': Buffer.from(relationships),
    '3D/3dmodel.model': Buffer.from(model), '3D/_rels/3dmodel.model.rels': Buffer.from(materialLinks),
    '3D/Textures/pattern.png': png });
}

function productionThreeMf(png, invalid) {
  const original = unzipSync(texturedThreeMf(png));
  const production = 'http://schemas.microsoft.com/3dmanufacturing/production/2015/06';
  const partName = '3D/Sub/Textured Part.model';
  const path = '/3D/Sub/Textured%20Part.model';
  let root = manufacturing.replace('<model ', '<model xmlns:q="' + production + '" requiredextensions="q" ')
    .replace('</resources>', '<object id="2" type="model"><components><component objectid="1"/>' +
      '<component q:path="' + path + '" objectid="5" transform="1  0 0 0 1 0 0 0 1 4 0 0"/>' +
      '</components></object></resources>')
    .replace('<item objectid="1"/>', '<item objectid="2"/><item q:path="' + path +
      '" objectid="1" transform="1 0 0 0 1 0 0 0 1 1 0 0"/>');
  let child = Buffer.from(original['3D/3dmodel.model']).toString('utf8').replace('unit="millimeter"', 'unit="centimeter"');
  const modelLinks = relationships.replace('/3D/3dmodel.model', 'Sub/Textured%20Part.model');
  const textureLinks = Buffer.from(original['3D/_rels/3dmodel.model.rels']).toString('utf8')
    .replace('/3D/Textures/pattern.png', '../Textures/pattern.png');
  if (invalid === 'cycle') root = root.replace('<component objectid="1"/>', '<component objectid="2"/>');
  if (invalid === 'absolute') root = root.replace(path, '/3D/Sub/%2e%2e/Textured%20Part.model');
  if (invalid === 'childpath') child = child.replace('<model ', '<model xmlns:q="' + production + '" ')
    .replace('<component objectid="1"/>', '<component q:path="/3D/3dmodel.model" objectid="1"/>');
  if (invalid === 'expansion') {
    const objects = Array.from({ length: 16 }, (_, offset) => {
      const id = 20 + offset;
      const target = offset ? id - 1 : 2;
      return '<object id="' + id + '"><components><component objectid="' + target + '"/>' +
        '<component objectid="' + target + '"/></components></object>';
    }).join('');
    root = root.replace('</resources>', objects + '</resources>').replace('<item objectid="2"/>', '<item objectid="35"/>');
  }
  return zipSync({
    '[Content_Types].xml': original['[Content_Types].xml'],
    '_rels/.rels': original['_rels/.rels'],
    '3D/3dmodel.model': Buffer.from(root),
    ...(invalid !== 'missinglink' && { '3D/_rels/3dmodel.model.rels': Buffer.from(modelLinks) }),
    [partName]: Buffer.from(child),
    '3D/Sub/_rels/Textured Part.model.rels': Buffer.from(textureLinks),
    '3D/Textures/pattern.png': png,
  });
}

function compositeModel(first = '#ff0000', second = '#0000ff80') {
  return '<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" ' +
    'xmlns:mix="http://schemas.microsoft.com/3dmanufacturing/material/2015/02" requiredextensions="mix" unit="millimeter">' +
    '<resources><basematerials id="2"><base name="first" displaycolor="' + first + '"/><base name="second" displaycolor="' + second + '"/></basematerials>' +
    '<mix:compositematerials id="3" matid="2" matindices="0 1"><mix:composite values=".25 .75"/><mix:composite values="0 0"/>' +
    '<mix:composite values=".25 .25"/><mix:composite values="+5e-1"/><mix:composite values="0 1 1"/>' +
    '<mix:composite values="5e-324 0"/></mix:compositematerials>' +
    '<object id="1" type="model" pid="3" pindex="0"><mesh>' +
    '<vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/><vertex x="0" y="0" z="10"/></vertices>' +
    '<triangles><triangle v1="0" v2="2" v3="1" pid="2" p1="0"/><triangle v1="0" v2="1" v3="3"/>' +
    '<triangle v1="0" v2="3" v3="2" pid="2" p1="0"/><triangle v1="1" v2="2" v3="3" pid="3" p1="0" p2="0" p3="0"/></triangles>' +
    '</mesh></object></resources><build><item objectid="1"/></build></model>';
}

function compositeThreeMf(model = compositeModel(), production = false) {
  const types = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>';
  const files = { '[Content_Types].xml': Buffer.from(types), '_rels/.rels': Buffer.from(relationships),
    '3D/3dmodel.model': Buffer.from(model) };
  if (production) {
    const child = '3D/Parts/Composite.model';
    const root = model.replace('<model ', '<model xmlns:q="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" ')
      .replace('requiredextensions="mix"', 'requiredextensions="mix q"')
      .replace('</resources>', '<object id="4" type="model"><components><component objectid="1"/>' +
        '<component q:path="/' + child + '" objectid="1" transform="1 0 0 0 1 0 0 0 1 18 0 0"/>' +
        '</components></object></resources>')
      .replace('<item objectid="1"/>', '<item objectid="4"/>');
    files['3D/3dmodel.model'] = Buffer.from(root);
    files['3D/_rels/3dmodel.model.rels'] = Buffer.from(relationships.replace('/3D/3dmodel.model', 'Parts/Composite.model'));
    files[child] = Buffer.from(compositeModel('#00ff00', '#0000ff'));
  }
  return zipSync(files);
}

test('3MF composite materials retain mixed colors and all faces in single models and assemblies',
  { timeout: 30_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const directory = await mkdtemp(join(temporary, 'yanlu-mesh-composite-test-'));
    const app = createWorkbench({ directory, env: {} });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const actual = await realpath(directory);
      if (dirname(actual) === temporary && basename(actual).startsWith('yanlu-mesh-composite-test-')) {
        await rm(actual, { recursive: true, force: true });
      }
    });
    const origin = await app.listen(0);
    const files = origin + '/api/projects/research/files';
    async function upload(name, data) {
      const response = await fetch(files + '?' + new URLSearchParams({ name }), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: data,
      });
      assert.equal(response.status, 201);
      return files + '/' + (await response.json()).id;
    }
    async function preview(path) {
      const response = await fetch(path + '/mesh');
      assert.equal(response.status, 200, await response.clone().text());
      const asset = JSON.parse(/<template id="mesh-data">(.*?)<\/template>/s.exec(await response.text())[1]).asset;
      return unzipSync(inflateSync(Buffer.from(asset.bytes, 'base64')));
    }
    function previewColors(bytes) {
      const xml = Buffer.from(bytes).toString('utf8');
      assert.doesNotMatch(xml, /<mix:compositematerials/);
      assert.match(xml, /<mix:colorgroup id="3">/);
      return [...xml.matchAll(/<mix:color color="(#[\da-f]+)"/g)].map(match => match[1]);
    }
    const standalone = compositeThreeMf();
    const assembly = compositeThreeMf(compositeModel(), true);
    const simplePath = await upload('composite.3mf', standalone);
    const assemblyPath = await upload('composite-assembly.3mf', assembly);
    const singleParts = await preview(simplePath);
    const assemblyParts = await preview(assemblyPath);
    const redMix = ['#8900e1', '#bc00bc', '#bc00bc', '#ff0000', '#0000ff', '#ff0000'];
    assert.deepEqual(previewColors(singleParts['3D/3dmodel.model']), redMix);
    assert.deepEqual(previewColors(assemblyParts['3D/preview.model']), redMix);
    assert.deepEqual(previewColors(assemblyParts['3D/Parts/1.model']),
      ['#0089e1', '#00bcbc', '#00bcbc', '#00ff00', '#0000ff', '#00ff00']);
    assert.deepEqual(Buffer.from(await (await fetch(simplePath)).arrayBuffer()), Buffer.from(standalone));
    assert.deepEqual(Buffer.from(await (await fetch(assemblyPath)).arrayBuffer()), Buffer.from(assembly));

    for (const [from, to, reason] of [
      ['matid="2"', 'matid="9"', /不存在的基础材质组/],
      ['matindices="0 1"', 'matindices="0 3"', /索引无效/],
      ['values=".25 .75"', 'values="1.01 0"', /配比无效/],
    ]) {
      const path = await upload('invalid-composite.3mf', compositeThreeMf(compositeModel().replace(from, to)));
      const response = await fetch(path + '/mesh');
      assert.equal(response.status, 400);
      assert.match(await response.text(), reason);
    }

    const executablePath = installedChromium(process.env);
    if (!executablePath) return;
    browser = await chromium.launch({ executablePath, chromiumSandbox: true });
    const page = await browser.newPage({ viewport: { width: 1200, height: 840 } });
    await page.goto(origin);
    const frame = page.frameLocator('#preview-media');
    for (const [name, faces] of [['composite.3mf', 4], ['composite-assembly.3mf', 8]]) {
      await page.getByRole('button', { name, exact: true }).click();
      await frame.getByText('三角形 ' + faces, { exact: true }).waitFor({ timeout: 8_000 });
      const image = await loadImage(await frame.locator('canvas').screenshot());
      const context = createCanvas(image.width, image.height).getContext('2d');
      context.drawImage(image, 0, 0);
      const data = context.getImageData(0, 0, image.width, image.height).data;
      let purple = 0;
      let cyan = 0;
      for (let i = 0; i < data.length; i += 4) {
        const [r, g, b] = data.subarray(i, i + 3);
        if (r > 65 && g < 80 && b > r + 25) purple++;
        if (r < 80 && g > 65 && b > g + 25) cyan++;
      }
      assert.ok(purple > 150, name + ' lost its red-blue composite');
      if (faces > 4) assert.ok(cyan > 150, name + ' lost its green-blue child composite');
      await page.locator('[data-close="preview-dialog"]').click();
    }
  });

const layerPixels = [
  [[255, 0, 0, 128], [0, 255, 0, 64], [255, 255, 0, 255], [255, 0, 255, 128]],
  [[0, 255, 255, 80], [0, 0, 255, 160], [0, 255, 0, 224], [255, 255, 255, 255]],
];

function layeredThreeMf(hasBase, blend, reversePixels = false) {
  const tiles = layerPixels.map(pixels => {
    const canvas = createCanvas(2, 2);
    const context = canvas.getContext('2d');
    const image = context.createImageData(2, 2);
    image.data.set((reversePixels ? pixels.slice().reverse() : pixels).flat());
    context.putImageData(image, 0, 0);
    return canvas.toBuffer('image/png');
  });
  const pids = hasBase ? '2 5 7' : '5 7';
  const modes = hasBase ? 'multiply ' + blend : blend;
  const rows = hasBase ? ['0', '0 1 1 999', '0 2 2'] : ['0', '1 1 999', '2 2'];
  const model = '<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" ' +
    'xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02" requiredextensions="m">' +
    '<resources><basematerials id="2"><base name="substrate" displaycolor="#4678b480"/></basematerials>' +
    '<m:texture2d id="4" path="/3D/A.png" contenttype="image/png" tilestylev="clamp" filter="nearest"/>' +
    '<m:texture2dgroup id="5" texid="4"><m:tex2coord u="0" v="0"/><m:tex2coord u="2" v="0"/><m:tex2coord u="0" v="2"/></m:texture2dgroup>' +
    '<m:texture2d id="6" path="/3D/B.png" contenttype="image/png" tilestyleu="none" tilestylev="mirror" filter="nearest"/>' +
    '<m:texture2dgroup id="7" texid="6"><m:tex2coord u="1.25" v="1.3"/><m:tex2coord u="-0.75" v="1.3"/>' +
    '<m:tex2coord u="1.25" v="-0.7"/></m:texture2dgroup>' +
    '<m:multiproperties id="8" pids="' + pids + '" blendmethods="' + modes + '">' +
    rows.map(row => '<m:multi pindices="' + row + '"/>').join('') + '</m:multiproperties>' +
    '<object id="1" type="model" pid="8" pindex="0"><mesh><vertices>' +
    '<vertex x="-1" y="-1" z="0"/><vertex x="3" y="-1" z="0"/><vertex x="-1" y="3" z="0"/></vertices>' +
    '<triangles><triangle v1="0" v2="1" v3="2" p2="1" p3="2"/></triangles></mesh></object></resources>' +
    '<build><item objectid="1"/></build></model>';
  const textureLinks = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    ['A', 'B'].map(name => '<Relationship Id="' + name + '" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dtexture" Target="/3D/' + name + '.png"/>')
      .join('') + '</Relationships>';
  return zipSync({ '_rels/.rels': Buffer.from(relationships),
    '3D/3dmodel.model': Buffer.from(model), '3D/_rels/3dmodel.model.rels': Buffer.from(textureLinks),
    '3D/A.png': tiles[0], '3D/B.png': tiles[1] });
}

function layeredAssembly(distinctPixels = true) {
  const root = unzipSync(layeredThreeMf(false, 'mix'));
  const child = unzipSync(layeredThreeMf(true, 'multiply', distinctPixels));
  const production = 'http://schemas.microsoft.com/3dmanufacturing/production/2015/06';
  root['3D/3dmodel.model'] = Buffer.from(Buffer.from(root['3D/3dmodel.model']).toString('utf8')
    .replace('<model ', '<model xmlns:q="' + production + '" ')
    .replace('requiredextensions="m"', 'requiredextensions="m q"')
    .replace('</resources>', '<object id="10" type="model"><components><component objectid="1"/>' +
      '<component q:path="/3D/Parts/coat.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 5 0 0"/>' +
      '</components></object></resources>')
    .replace('<item objectid="1"/>', '<item objectid="10"/>'));
  root['3D/_rels/3dmodel.model.rels'] = Buffer.from(Buffer.from(root['3D/_rels/3dmodel.model.rels']).toString('utf8')
    .replace('</Relationships>', '<Relationship Id="child" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" ' +
      'Target="/3D/Parts/coat.model"/></Relationships>'));
  for (const [from, to] of [['3D/3dmodel.model', '3D/Parts/coat.model'], ['3D/_rels/3dmodel.model.rels', '3D/Parts/_rels/coat.model.rels']]) {
    root[to] = Buffer.from(Buffer.from(child[from]).toString('utf8').replaceAll('/3D/A.png', '/3D/Parts/A.png')
      .replaceAll('/3D/B.png', '/3D/Parts/B.png'));
  }
  root['3D/Parts/A.png'] = child['3D/A.png'];
  root['3D/Parts/B.png'] = child['3D/B.png'];
  return zipSync(root);
}

test('3MF layered textures use independent coordinates and linear RGB composition in Chromium',
  { timeout: 35_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const directory = await mkdtemp(join(temporary, 'yanlu-mesh-layered-test-'));
    const app = createWorkbench({ directory, env: {} });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const actual = await realpath(directory);
      if (dirname(actual) === temporary && basename(actual).startsWith('yanlu-mesh-layered-test-')) {
        await rm(actual, { recursive: true, force: true });
      }
    });
    const origin = await app.listen(0);
    const files = origin + '/api/projects/research/files';
    async function upload(name, archive) {
      const response = await fetch(files + '?' + new URLSearchParams({ name }), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: archive,
      });
      assert.equal(response.status, 201);
      return files + '/' + (await response.json()).id;
    }
    async function preview(file) {
      const response = await fetch(file + '/mesh');
      assert.equal(response.status, 200, await response.clone().text());
      return JSON.parse(/<template id="mesh-data">(.*?)<\/template>/s.exec(await response.text())[1]);
    }
    const cases = [];
    for (const hasBase of [false, true]) {
      for (const blend of ['mix', 'multiply']) {
        const name = (hasBase ? 'base-' : 'surface-') + blend + '.3mf';
        const archive = layeredThreeMf(hasBase, blend);
        const file = await upload(name, archive);
        const payload = await preview(file);
        const [group] = payload.materialLayers;
        assert.equal(group.vertices, 3);
        assert.equal(group.hasBase, hasBase);
        assert.equal(group.layers.at(-1).blend, blend);
        assert.equal(group.layers.at(-2).image.u, 'wrap');
        assert.equal(group.layers.at(-1).image.u, 'none');
        assert.deepEqual(Buffer.from(await (await fetch(file)).arrayBuffer()), Buffer.from(archive));
        cases.push({ name, hasBase, blend, payload });
      }
    }
    const assembly = layeredAssembly();
    const assemblyFile = await upload('layered-assembly.3mf', assembly);
    const assemblyPayload = await preview(assemblyFile);
    assert.deepEqual(assemblyPayload.materialLayers.map(group => group.hasBase), [false, true]);
    assert.equal(new Set(assemblyPayload.materialLayers.flatMap(group => group.layers.filter(layer => layer.image)
      .map(layer => layer.image.path))).size, 4);
    assert.deepEqual(Buffer.from(await (await fetch(assemblyFile)).arrayBuffer()), Buffer.from(assembly));
    const aliases = await preview(await upload('layered-texture-aliases.3mf', layeredAssembly(false)));
    assert.equal(aliases.materialLayers.length, 2);
    const aliasPaths = aliases.materialLayers.map(group => group.layers.flatMap(({ image }) => image ? [image.path] : []));
    assert.deepEqual(aliasPaths[0], aliasPaths[1]);
    for (const [from, to, reason] of [
      ['p2="1"', 'p2="99"', /不存在的层属性/],
      ['pids="2 5 7"', 'pids="5 2 7"', /层顺序或类型无效/],
      ['path="/3D/A.png"', 'path="https://example.invalid/A.png"', /部件路径无效/],
    ]) {
      const invalid = unzipSync(layeredThreeMf(true, 'mix'));
      invalid['3D/3dmodel.model'] = Buffer.from(Buffer.from(invalid['3D/3dmodel.model']).toString('utf8').replace(from, to));
      const file = await upload('invalid-layers.3mf', zipSync(invalid));
      const response = await fetch(file + '/mesh');
      assert.equal(response.status, 400);
      assert.match(await response.text(), reason);
    }
    const executablePath = installedChromium(process.env);
    if (!executablePath) return;
    browser = await chromium.launch({ executablePath, chromiumSandbox: true });
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error' && message.location().url !== origin + '/favicon.ico') errors.push(message.text());
    });
    await page.goto(origin);
    const shown = [...cases.map(({ name }) => ({ name, faces: 1 })), { name: 'layered-assembly.3mf', faces: 2 }];
    for (const [index, { name, faces }] of shown.entries()) {
      await page.getByRole('button', { name, exact: true }).click();
      const viewer = page.frameLocator('#preview-media');
      await viewer.getByText('三角形 ' + faces, { exact: true }).waitFor({ timeout: 8_000 });
      await viewer.locator('canvas').waitFor();
      if (index < shown.length - 1) await page.locator('[data-close="preview-dialog"]').click();
    }
    const points = [[1, 1], [6, 6], [4, 2]];
    const evaluationFrame = await (await page.locator('#preview-media').elementHandle()).contentFrame();
    const rendered = await evaluationFrame.evaluate(async ({ cases, points }) => {
      const T = await import('/mesh-assets/three.module.js');
      const { bind3mfLayers } = await import('/mesh-assets/3mf-layer-preview.js');
      async function unpack(encoded, Type) {
        const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
        return new Type(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
      }
      const renderer = new T.WebGLRenderer({ alpha: true, antialias: false, premultipliedAlpha: false });
      renderer.setClearColor(0, 0);
      const target = new T.WebGLRenderTarget(8, 8);
      const camera = new T.OrthographicCamera(-1, 1, 1, -1, 0, 2);
      camera.position.z = 1;
      const results = [];
      try {
        for (const { payload } of cases) {
          const scene = new T.Scene();
          const geometry = new T.BufferGeometry();
          geometry.setAttribute('position', new T.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
          const material = new T.MeshBasicMaterial({ color: 0xffffff, toneMapped: false, blending: T.NoBlending });
          material.name = payload.materialLayers[0].name;
          scene.add(new T.Mesh(geometry, material));
          const archive = await unpack(payload.asset.bytes, Uint8Array);
          const dispose = await bind3mfLayers(scene, archive, payload.materialLayers, renderer, unpack);
          renderer.setRenderTarget(target);
          renderer.render(scene, camera);
          results.push(points.map(([x, y]) => {
            const output = new Uint8Array(4);
            renderer.readRenderTargetPixels(target, x, y, 1, 1, output);
            return [...output];
          }));
          dispose();
          geometry.dispose();
          material.dispose();
        }
      } finally {
        target.dispose();
        renderer.dispose();
      }
      return results;
    }, { cases, points });
    const linear = value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    const sample = (tile, u, v) => {
      const texel = coord => Math.max(0, Math.min(1, Math.floor(coord * 2)));
      return layerPixels[tile][2 * (1 - texel(v)) + texel(u)].map(value => value / 255);
    };
    for (const [caseIndex, { name, hasBase, blend }] of cases.entries()) {
      for (const [pointIndex, [x, y]] of points.entries()) {
        const u = (x + 0.5) / 8;
        const v = (y + 0.5) / 8;
        const first = sample(0, u, v);
        const secondU = 1.25 - u;
        const second = sample(1, secondU, 1 - Math.abs(1.3 - v - 1));
        if (secondU < 0 || secondU > 1) second[3] = 0;
        let opacity = hasBase ? first[3] : 1;
        let rgb = first.slice(0, 3).map((value, i) => blend === 'multiply'
          ? linear(value) * linear(second[i]) : linear(value) * (1 - second[3]) + linear(second[i]) * second[3]);
        opacity = blend === 'multiply' ? opacity * second[3] : second[3] + opacity * (1 - second[3]);
        if (hasBase) {
          const substrate = 128 / 255 * (1 - opacity);
          rgb = rgb.map((value, i) => (value * opacity + linear([70, 120, 180][i] / 255) * substrate) / (opacity + substrate));
          opacity += substrate;
        }
        const want = [...rgb, opacity].map(value => Math.round(value * 255));
        const actual = rendered[caseIndex][pointIndex];
        assert.ok(actual.every((value, i) => Math.abs(value - want[i]) <= 2), JSON.stringify({ name, x, y, actual, want, errors }));
      }
    }
    assert.deepEqual(errors, []);
  });

function opticalThreeMf({ metallic, textured, shared }) {
  const archive = unzipSync(layeredThreeMf(false, 'mix'));
  const source = Buffer.from(archive['3D/3dmodel.model']).toString('utf8');
  const secondary = shared ? 6 : 7;
  let resources;
  if (textured) {
    const optical = metallic
      ? '<m:pbmetallictexturedisplayproperties id="21" name="metal" metallictextureid="6" roughnesstextureid="' +
        secondary + '" metallicfactor="0.8" roughnessfactor="0.6" basecolorfactor="#808080"/>'
      : '<m:pbspeculartexturedisplayproperties id="21" name="specular" speculartextureid="6" glossinesstextureid="' +
        secondary + '" glossinessfactor="0.75" specularfactor="#d0d0d0" diffusefactor="#808080"/>';
    resources = '<m:texture2d id="4" path="/3D/A.png" contenttype="image/png" filter="nearest" tilestyleu="none"/>' +
      '<m:texture2d id="6" path="/3D/B.png" contenttype="image/png"/>' +
      '<m:texture2d id="7" path="/3D/B.png" contenttype="image/png"/>' +
      '<m:texture2dgroup id="8" texid="4" displaypropertiesid="21"><m:tex2coord u="1.25" v="0.5"/>' +
      '<m:tex2coord u="1.25" v="0.5"/><m:tex2coord u="1.25" v="0.5"/></m:texture2dgroup>' + optical;
  } else {
    const optical = metallic
      ? '<m:pbmetallicdisplayproperties id="21"><m:pbmetallic name="first" metallicness="0.8" roughness="0.2"/>' +
        '<m:pbmetallic name="other" metallicness="0.15" roughness="0.95"/></m:pbmetallicdisplayproperties>'
      : '<m:pbspeculardisplayproperties id="21"><m:pbspecular name="first" specularcolor="#cc6633" glossiness="0.7"/>' +
        '<m:pbspecular name="other" specularcolor="#444499" glossiness="0.1"/></m:pbspeculardisplayproperties>';
    resources = '<basematerials id="8" m:displaypropertiesid="21"><base name="first" displaycolor="#6699cc"/>' +
      '<base name="other" displaycolor="#111111"/></basematerials>' + optical;
  }
  const model = source.replace(/<resources>.*?(?=<object)/, '<resources>' + resources)
    .replace('p2="1" p3="2"', 'p2="1" p3="' + (textured ? '2' : '1') + '"');
  archive['3D/3dmodel.model'] = Buffer.from(model);
  for (const [path, color] of [['3D/A.png', 'rgba(200,160,40,0.5)'], ['3D/B.png', 'rgba(64,192,128,0.5)']]) {
    const canvas = createCanvas(1, 1);
    const context = canvas.getContext('2d');
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    archive[path] = canvas.toBuffer('image/png');
  }
  return zipSync(archive);
}

test('3MF surface optics sample p1 and the correct optical texture channels in WebGL', { timeout: 35_000 }, async t => {
  const temporary = await realpath(tmpdir());
  const directory = await mkdtemp(join(temporary, 'yanlu-mesh-optics-test-'));
  const app = createWorkbench({ directory, env: {} });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    const actual = await realpath(directory);
    if (dirname(actual) === temporary && basename(actual).startsWith('yanlu-mesh-optics-test-')) {
      await rm(actual, { recursive: true, force: true });
    }
  });
  const origin = await app.listen(0);
  const files = origin + '/api/projects/research/files';
  const cases = [];
  for (const metallic of [true, false]) {
    for (const format of ['flat', 'shared', 'split']) {
      const name = (metallic ? 'metallic-' : 'specular-') + format + '.3mf';
      const bytes = opticalThreeMf({ metallic, textured: format !== 'flat', shared: format === 'shared' });
      const upload = await fetch(files + '?name=' + name, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes,
      });
      assert.equal(upload.status, 201);
      const file = files + '/' + (await upload.json()).id;
      const preview = await fetch(file + '/mesh');
      assert.equal(preview.status, 200, await preview.clone().text());
      const payload = JSON.parse(/<template id="mesh-data">(.*?)<\/template>/s.exec(await preview.text())[1]);
      const [group] = payload.materialLayers;
      assert.equal(group.optics.kind, metallic ? 'metallic' : 'specular');
      assert.equal(group.vertices, 3);
      if (format !== 'flat') {
        assert.equal(group.optics.shared, format === 'shared');
        assert.equal(group.optics.primary.path, group.optics.secondary.path);
        assert.equal(group.optics.secondary.filter, 'nearest');
        assert.equal(group.optics.secondary.u, 'none');
      }
      assert.deepEqual(Buffer.from(await (await fetch(file)).arrayBuffer()), Buffer.from(bytes));
      cases.push({ name, payload, metallic, format });
    }
  }
  const executablePath = installedChromium(process.env);
  if (!executablePath) return;
  browser = await chromium.launch({ executablePath, chromiumSandbox: true });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' && message.location().url !== origin + '/favicon.ico') errors.push(message.text());
  });
  await page.goto(origin);
  await page.getByRole('button', { name: cases[0].name, exact: true }).click();
  const viewer = page.frameLocator('#preview-media');
  await viewer.getByText('三角形 1', { exact: true }).waitFor({ timeout: 8_000 });
  await viewer.locator('canvas').waitFor();
  const frame = await (await page.locator('#preview-media').elementHandle()).contentFrame();
  const samples = await frame.evaluate(async cases => {
    const T = await import('three');
    const { ThreeMFLoader } = await import('/mesh-assets/loaders/3MFLoader.js');
    const { bind3mfLayers } = await import('/mesh-assets/3mf-layer-preview.js');
    async function unpack(encoded, Type) {
      const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
      return new Type(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
    }
    const renderer = new T.WebGLRenderer({ antialias: false });
    const target = new T.WebGLRenderTarget(8, 8);
    const camera = new T.OrthographicCamera(-1, 1, 1, -1, 0, 2);
    camera.position.z = 1;
    const results = [];
    try {
      for (const { payload, metallic } of cases) {
        const bytes = await unpack(payload.asset.bytes, Uint8Array);
        const model = new ThreeMFLoader().parse(bytes.buffer);
        const restore = await bind3mfLayers(model, bytes, payload.materialLayers, renderer, unpack);
        const scene = new T.Scene();
        scene.add(model);
        try {
          model.traverse(mesh => {
            if (!mesh.isMesh) return;
            const material = mesh.material;
            const compile = material.onBeforeCompile;
            material.onBeforeCompile = shader => {
              compile(shader);
              const reflectance = metallic ? 'metalnessFactor' : 'material.specularColor.r';
              shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>',
                'gl_FragColor = vec4(' + reflectance + ', roughnessFactor, diffuseColor.r, diffuseColor.a);');
            };
          });
          renderer.setRenderTarget(target);
          renderer.render(scene, camera);
          const pixel = new Uint8Array(4);
          renderer.readRenderTargetPixels(target, 4, 4, 1, 1, pixel);
          results.push([...pixel]);
        } finally {
          restore();
          model.traverse(mesh => {
            if (!mesh.isMesh) return;
            mesh.geometry.dispose();
            mesh.material.dispose();
          });
        }
      }
    } finally {
      target.dispose();
      renderer.dispose();
    }
    return results;
  }, cases);
  const linear = value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  for (const [index, { name, metallic, format }] of cases.entries()) {
    const textured = format !== 'flat';
    const shared = format === 'shared';
    const reflectance = metallic ? (textured ? (shared ? 192 : 64) / 255 * 0.8 : 0.8)
      : (textured ? linear(64 / 255) * linear(208 / 255) : linear(204 / 255));
    const roughness = metallic ? (textured ? (64 / 255) * 0.6 : 0.2)
      : (textured ? 1 - (shared ? 128 : 64) / 255 * 0.75 : 0.3);
    const red = textured ? linear(200 / 255) * linear(128 / 255) : linear(102 / 255);
    const want = [reflectance, roughness, red, 1].map(value => Math.round(value * 255));
    assert.ok(samples[index].every((value, channel) => Math.abs(value - want[channel]) <= 3),
      JSON.stringify({ name, actual: samples[index], want, errors }));
  }
  assert.deepEqual(errors, []);
});

function translucentThreeMf({ open = false, assembly = false } = {}) {
  const core = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';
  const material = 'http://schemas.microsoft.com/3dmanufacturing/material/2015/02';
  const production = 'http://schemas.microsoft.com/3dmanufacturing/production/2015/06';
  const points = [[10, 10, 5], [10, -10, 5], [10, 10, 0], [-10, 10, 0], [10, -10, 0],
    [-10, -10, 0], [-10, -10, 5], [-10, 10, 5]];
  const faces = [[0, 1, 2], [3, 0, 2], [4, 3, 2], [5, 3, 4], [4, 6, 5], [6, 7, 5],
    [7, 6, 0], [1, 6, 4], [5, 7, 3], [7, 0, 3], [2, 1, 4], [0, 6, 1]];
  const unit = assembly ? 'centimeter' : 'millimeter';
  const child = '<model xmlns="' + core + '" xmlns:m="' + material + '" unit="' + unit + '"><resources>' +
    '<basematerials id="2" m:displaypropertiesid="3"><base name="substrate" displaycolor="#ffffff"/></basematerials>' +
    '<m:translucentdisplayproperties id="3"><m:translucent name="substrate" attenuation="34.1142 162.265 114.938"' +
    ' refractiveindex="1 1 1" roughness="0.37"/></m:translucentdisplayproperties>' +
    '<object id="1" type="model" pid="2" pindex="0"><mesh><vertices>' +
    points.map(values => '<vertex ' + values.map((value, i) => 'xyz'[i] + '="' + value / (assembly ? 10 : 1) + '"').join(' ') +
      '/>').join('') + '</vertices><triangles>' +
    faces.filter((_face, index) => !open || index !== 6 && index !== 11)
      .map(([a, b, c]) => '<triangle v1="' + a + '" v2="' + b + '" v3="' + c + '"/>').join('') +
    '</triangles></mesh></object></resources>' +
    (assembly ? '' : '<build><item objectid="1"/></build>') + '</model>';
  const archive = { '_rels/.rels': Buffer.from(relationships), '3D/3dmodel.model': Buffer.from(child) };
  if (assembly) {
    archive['3D/part.model'] = Buffer.from(child);
    archive['3D/_rels/3dmodel.model.rels'] = Buffer.from(relationships.replace('/3D/3dmodel.model', '/3D/part.model'));
    archive['3D/3dmodel.model'] = Buffer.from('<model xmlns="' + core + '" xmlns:p="' + production +
      '" unit="millimeter"><resources><object id="1" type="model"><components>' +
      '<component objectid="1" p:path="/3D/part.model" transform="1 0 0 0 1 0 0 0 1 -15 0 0"/>' +
      '<component objectid="1" p:path="/3D/part.model" transform="1 0 0 0 1 0 0 0 2 15 0 0"/>' +
      '</components></object></resources><build><item objectid="1"/></build></model>');
  }
  return zipSync(archive);
}

test('3MF volume preview uses physical assembly units, exits and releases shared BVH textures',
  { timeout: 35_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const directory = await mkdtemp(join(temporary, 'yanlu-mesh-volume-test-'));
    const app = createWorkbench({ directory, env: {} });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const actual = await realpath(directory);
      if (dirname(actual) === temporary && basename(actual).startsWith('yanlu-mesh-volume-test-')) {
        await rm(actual, { recursive: true, force: true });
      }
    });
    const origin = await app.listen(0);
    const cases = [];
    for (const [name, options, faces] of [
      ['closed.3mf', {}, 12], ['open.3mf', { open: true }, 10], ['assembly.3mf', { assembly: true }, 24],
    ]) {
      const bytes = translucentThreeMf(options);
      const files = origin + '/api/projects/research/files';
      const upload = await fetch(files + '?name=' + name, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes,
      });
      assert.equal(upload.status, 201);
      const file = files + '/' + (await upload.json()).id;
      const preview = await fetch(file + '/mesh');
      assert.equal(preview.status, 200, await preview.clone().text());
      const payload = JSON.parse(/<template id="mesh-data">(.*?)<\/template>/s.exec(await preview.text())[1]);
      assert.equal(payload.metersPerModelUnit, 0.001);
      assert.equal(payload.materialLayers[0].optics.kind, 'translucent');
      assert.deepEqual(Buffer.from(await (await fetch(file)).arrayBuffer()), Buffer.from(bytes));
      cases.push({ name, faces, payload });
    }
    const executablePath = installedChromium(process.env);
    if (!executablePath) return;
    browser = await chromium.launch({ executablePath, chromiumSandbox: true });
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error' && message.location().url !== origin + '/favicon.ico') errors.push(message.text());
    });
    await page.goto(origin);
    for (const [index, { name, faces }] of cases.entries()) {
      await page.getByRole('button', { name, exact: true }).click();
      const viewer = page.frameLocator('#preview-media');
      await viewer.getByText('三角形 ' + faces, { exact: true }).waitFor({ timeout: 8_000 });
      await viewer.locator('canvas').waitFor();
      if (index < cases.length - 1) await page.locator('[data-close="preview-dialog"]').click();
    }
    const frame = await (await page.locator('#preview-media').elementHandle()).contentFrame();
    const samples = await frame.evaluate(async cases => {
      const T = await import('three');
      const { ThreeMFLoader } = await import('/mesh-assets/loaders/3MFLoader.js');
      const { bind3mfLayers } = await import('/mesh-assets/3mf-layer-preview.js');
      async function unpack(encoded, Type) {
        const input = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
        return new Type(await new Response(new Blob([input]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
      }
      const renderer = new T.WebGLRenderer({ antialias: false });
      renderer.setSize(32, 16, false);
      const target = new T.WebGLRenderTarget(32, 16);
      const camera = new T.OrthographicCamera(-32, 32, 16, -16, 0.1, 120);
      camera.position.set(0, 0, -60);
      camera.lookAt(0, 0, 0);
      const results = [];
      try {
        for (const { name, payload } of cases) {
          const bytes = await unpack(payload.asset.bytes, Uint8Array);
          const model = new ThreeMFLoader().parse(bytes.buffer);
          const scene = new T.Scene();
          scene.add(model);
          const meshes = [];
          model.traverse(node => { if (node.isMesh) meshes.push(node); });
          const originals = meshes.map(mesh => mesh.material);
          const release = await bind3mfLayers(model, bytes, payload.materialLayers, renderer, unpack, payload.metersPerModelUnit);
          const seen = new Set();
          const disposed = new Set();
          const materials = new Set(meshes.map(mesh => mesh.material));
          for (const material of materials) {
            const compile = material.onBeforeCompile;
            material.onBeforeCompile = shader => {
              compile(shader);
              const { index, position, bvhBounds, bvhContents } = shader.uniforms.yanluBvh.value;
              for (const texture of [index, position, bvhBounds, bvhContents, shader.uniforms.yanluValues.value]) {
                seen.add(texture.id);
                texture.addEventListener('dispose', () => disposed.add(texture.id));
              }
            };
          }
          const columns = name === 'assembly.3mf' ? [23, 8] : [16];
          let backgrounds;
          try {
            backgrounds = [0xffffff, 0].map(color => {
              scene.background = new T.Color(color);
              renderer.setRenderTarget(target);
              renderer.render(scene, camera);
              return columns.map(column => {
                const pixel = new Uint8Array(4);
                renderer.readRenderTargetPixels(target, column, 8, 1, 1, pixel);
                return [...pixel.subarray(0, 3)];
              });
            });
          } finally {
            release();
          }
          const delta = backgrounds[0].map((pixel, i) => pixel.map((value, channel) => value - backgrounds[1][i][channel]));
          results.push({ name, delta, seen: seen.size, disposed: disposed.size, materials: materials.size,
            restored: meshes.every((mesh, index) => mesh.material === originals[index]) });
          for (const mesh of meshes) {
            mesh.geometry.dispose();
            mesh.material.dispose();
          }
        }
      } finally {
        target.dispose();
        renderer.dispose();
      }
      return results;
    }, cases);
    for (const { name, delta, seen, disposed, materials, restored } of samples) {
      const thicknesses = name === 'assembly.3mf' ? [0.005, 0.010] : [0.005];
      const expected = thicknesses.map(thickness => [34.1142, 162.265, 114.938]
        .map(coefficient => name === 'open.3mf' ? 0 : Math.round(255 * Math.exp(-coefficient * thickness))));
      assert.ok(delta.every((pixel, index) => pixel.every((value, channel) => Math.abs(value - expected[index][channel]) <= 2)),
        JSON.stringify({ name, delta, expected, errors }));
      assert.equal(seen, 5, name);
      assert.equal(disposed, seen, name);
      assert.equal(materials, 1, name);
      assert.equal(restored, true, name);
    }
    assert.deepEqual(errors, []);
  });

async function redPixels(canvas) {
  const screenshot = await loadImage(await canvas.screenshot());
  const context = createCanvas(screenshot.width, screenshot.height).getContext('2d');
  context.drawImage(screenshot, 0, 0);
  const pixels = context.getImageData(0, 0, screenshot.width, screenshot.height).data;
  let count = 0;
  for (let index = 0; index < pixels.length; index += 4) {
    if (pixels[index] > pixels[index + 1] + 55 && pixels[index] > pixels[index + 2] + 55) count++;
  }
  return count;
}

const linkedCollada = reference => externalCollada.replace('https://unregistered.example/map.png', reference)
  .replace('<vertices id="positions">', '<source id="uv"><float_array id="uv-array" count="6">0 0 1 0 0 1</float_array>' +
    '<technique_common><accessor source="#uv-array" count="3" stride="2"><param name="S" type="float"/>' +
    '<param name="T" type="float"/></accessor></technique_common></source><vertices id="positions">')
  .replace('<p>0 1 2</p>', '<input semantic="TEXCOORD" source="#uv" offset="1" set="0"/><p>0 0 1 1 2 2</p>');

test('DAE loads approved external textures on demand and preserves its original project file',
  { timeout: 35_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const directory = await mkdtemp(join(temporary, 'yanlu-mesh-remote-test-'));
    const calls = [];
    const rejectedCalls = [];
    const pattern = createCanvas(4, 4);
    const paint = pattern.getContext('2d');
    paint.fillStyle = '#f52311';
    paint.fillRect(0, 0, 4, 4);
    const png = pattern.toBuffer('image/png');
    const tooWide = Buffer.from(png);
    tooWide.writeUInt32BE(4_097, 16);
    const denied = createServer((req, res) => {
      rejectedCalls.push(req.url);
      res.end(png);
    });
    const approved = createServer((req, res) => {
      calls.push({ path: req.url, cookie: req.headers.cookie, authorization: req.headers.authorization, referer: req.headers.referer });
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: host(denied) + '/forwarded' });
        res.end();
      } else if (req.url === '/oversized') {
        res.write(Buffer.alloc(2 * 1024 * 1024));
        res.end(Buffer.alloc(1));
      } else if (req.url === '/dimensions') {
        res.end(tooWide);
      } else if (req.url === '/html') {
        res.end('<svg xmlns="http://www.w3.org/2000/svg"/>');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(png);
      }
    });
    const host = server => 'http://127.0.0.1:' + server.address().port;
    let app;
    let browser;
    t.after(async () => {
      await browser?.close();
      await app?.close();
      await Promise.all([approved, denied].map(server => new Promise(resolve => server.close(resolve))));
      const actual = await realpath(directory);
      if (dirname(actual) === temporary && basename(actual).startsWith('yanlu-mesh-remote-test-')) {
        await rm(actual, { recursive: true, force: true });
      }
    });
    for (const server of [denied, approved]) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    app = createWorkbench({ directory, env: { YANLU_MESH_TEXTURE_ORIGINS: host(approved) } });
    const origin = await app.listen(0);
    const projects = origin + '/api/projects';
    const project = projects + '/research';
    const actualTextureUrl = host(approved) + '/assets/map?color=red&index=2';
    const original = linkedCollada(actualTextureUrl.replaceAll('&', '&amp;'));
    async function upload(name, body) {
      const response = await fetch(project + '/files?' + new URLSearchParams({ name }), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
      });
      assert.equal(response.status, 201);
      return (await response.json()).id;
    }
    async function preview(file, external) {
      const response = await fetch(project + '/files/' + file + '/mesh' + (external ? '?textures=external' : ''), {
        headers: { Cookie: 'isolated-workbench=source-only', Referer: origin + '/private-page' },
      });
      assert.equal(response.status, 200, await response.clone().text());
      const html = await response.text();
      return { html, data: JSON.parse(/<template id="mesh-data">(.*?)<\/template>/s.exec(html)[1]) };
    }
    const model = await upload('approved-texture.dae', original);
    const initial = await preview(model, false);
    assert.deepEqual(initial.data.textures, []);
    assert.match(initial.html, /加载外部纹理/);
    assert.deepEqual(calls, []);
    const loaded = await preview(model, true);
    assert.deepEqual(loaded.data.textures, [[actualTextureUrl, 'data:image/png;base64,' + png.toString('base64')]]);
    assert.match(loaded.html, /关闭外部纹理/);
    assert.deepEqual(calls, [{
      path: '/assets/map?color=red&index=2', cookie: undefined, authorization: undefined, referer: undefined,
    }]);

    const other = await fetch(projects, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Separate texture project' }) });
    assert.equal(other.status, 201);
    const wrongProject = projects + '/' + (await other.json()).id;
    assert.equal((await fetch(wrongProject + '/files/' + model + '/mesh?textures=external')).status, 404);
    assert.equal(calls.length, 1);
    for (const [name, ref] of [
      ['denied', host(denied) + '/not-allowed'],
      ['credentials', host(approved).replace('://', '://user:pass@') + '/must-not-send'],
      ...['redirect', 'oversized', 'dimensions', 'html'].map(name => [name, host(approved) + '/' + name]),
    ]) {
      const file = await upload(name + '.dae', linkedCollada(ref));
      const response = await preview(file, true);
      assert.deepEqual(response.data.textures, [], name);
      if (['denied', 'credentials'].includes(name)) assert.doesNotMatch(response.html, /关闭外部纹理/);
    }
    assert.deepEqual(rejectedCalls, []);
    assert.deepEqual(calls.slice(1).map(call => call.path), ['/redirect', '/oversized', '/dimensions', '/html']);
    assert.deepEqual(Buffer.from(await fetch(project + '/files/' + model).then(response => response.arrayBuffer())), Buffer.from(original));

    const executablePath = installedChromium(process.env);
    if (!executablePath) return;
    browser = await chromium.launch({ executablePath, chromiumSandbox: true });
    const page = await browser.newPage();
    const browserRequests = [];
    page.on('request', request => {
      if (/^https?:/.test(request.url()) && new URL(request.url()).origin !== origin) browserRequests.push(request.url());
    });
    await page.goto(origin);
    await page.getByRole('button', { name: 'approved-texture.dae', exact: true }).click();
    const frame = page.frameLocator('#preview-media');
    const fallback = frame.getByText('三角形 1 · 外部纹理以纯色显示', { exact: true });
    await fallback.waitFor({ timeout: 8_000 });
    assert.equal(calls.length, 5);
    await frame.getByRole('link', { name: '加载外部纹理' }).click();
    await frame.getByText('三角形 1', { exact: true }).waitFor({ timeout: 8_000 });
    const stage = frame.locator('canvas');
    let count = 0;
    for (let attempt = 0; attempt < 5 && count < 250; attempt++) count = await redPixels(stage);
    assert.ok(count > 250, 'Remote texture was not rendered');
    await frame.getByRole('link', { name: '关闭外部纹理' }).click();
    await fallback.waitFor({ timeout: 8_000 });
    assert.equal(calls.length, 6);
    assert.deepEqual(browserRequests, []);
  });

test('mesh preview decodes local formats, point clouds and embedded GLB textures in Chromium',
  { timeout: 30_000 }, async t => {
    const temporary = await realpath(tmpdir());
    const directory = await mkdtemp(join(temporary, 'yanlu-mesh-test-'));
    const app = createWorkbench({ directory, env: {} });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      const path = await realpath(directory);
      if (dirname(path) === temporary && basename(path).startsWith('yanlu-mesh-test-')) {
        await rm(path, { recursive: true, force: true });
      }
    });
    const origin = await app.listen(0);
    const project = origin + '/api/projects/research';
    async function upload(name, body, folder = '', destination = project) {
      const response = await fetch(destination + '/files?' + new URLSearchParams({ name, folder }), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
      });
      assert.equal(response.status, 201);
      return destination + '/files/' + (await response.json()).id;
    }
    for (const [name, source, triangles, points] of [
      ['simple.obj', obj, 4, 0], ['triangle.stl', binaryStl(), 1, 0], ['triangle.ply', ply, 1, 0],
      ['cloud.pcd', pcd, 0, 3], ['compressed.pcd', compressedPcd(), 0, 3],
    ]) {
      const path = await upload(name, source);
      const response = await fetch(path + '/mesh');
      assert.equal(response.status, 200, await response.clone().text());
      assert.match(response.headers.get('content-security-policy'), /sandbox allow-scripts$/);
      const html = await response.text();
      const figure = JSON.parse(/<template id="mesh-data">(.*?)<\/template>/s.exec(html)[1]);
      assert.deepEqual([figure.triangles, figure.points], [triangles, points]);
      const coords = inflateSync(Buffer.from(figure.meshes[0].position, 'base64'));
      assert.equal(coords.readFloatLE(0), 0);
      if (name.endsWith('.pcd')) {
        assert.deepEqual(Array.from({ length: 9 }, (_, index) => coords.readFloatLE(index * 4)), [0, 0, 0, 1, 0, 0, 0, 1, 0]);
      }
      assert.deepEqual(Buffer.from(await fetch(path).then(response => response.arrayBuffer())), Buffer.from(source));
    }
    const badSize = Buffer.alloc(9);
    badSize.writeUInt32LE(1, 0);
    badSize.writeUInt32LE(100_000_000, 4);
    const bad = await upload('bad.pcd', Buffer.concat([Buffer.from(pcdHeader + 'DATA binary_compressed\n'), badSize]));
    assert.equal((await fetch(bad + '/mesh')).status, 400);
    const glb = texturedGlb();
    const textured = await upload('surface.glb', glb);
    const payload = await fetch(textured + '/mesh');
    assert.equal(payload.status, 200, await payload.clone().text());
    assert.match(await payload.text(), /"format":"glb"/);
    assert.deepEqual(Buffer.from(await fetch(textured).then(response => response.arrayBuffer())), glb);
    for (const [name, geometry] of [['meshopt-ext.glb', meshoptGlb()], ['meshopt-khr.glb', meshoptGlb({ khr: true, embedded: true })]]) {
      const path = await upload(name, geometry);
      const response = await fetch(path + '/mesh');
      assert.equal(response.status, 200, await response.clone().text());
      const output = JSON.parse(/<template id="mesh-data">([^<]+)<\/template>/.exec(await response.text())[1]);
      const previewBytes = inflateSync(Buffer.from(output.asset.bytes, 'base64'));
      const rewritten = JSON.parse(previewBytes.toString('utf8', 20, 20 + previewBytes.readUInt32LE(12)));
      assert.deepEqual(rewritten.extensionsRequired, []);
      const decoded = Buffer.from(rewritten.buffers.at(-1).uri.split(',')[1], 'base64');
      assert.deepEqual(Array.from({ length: 9 }, (_, index) => decoded.readFloatLE(index * 4)), [0, 0, 0, 1, 0, 0, 0, 1, 0]);
      assert.deepEqual(Array.from({ length: 3 }, (_, index) => decoded.readUInt16LE(36 + index * 2)), [0, 1, 2]);
      assert.deepEqual(Buffer.from(await fetch(path).then(res => res.arrayBuffer())), geometry);
    }
    for (const [name, geometry] of [['external.glb', texturedGlb({ external: true })], ['cyclic.glb', texturedGlb({ cycle: true })],
      ['meshopt-outside.glb', meshoptGlb({ outside: true })]]) {
      const invalid = await upload(name, geometry);
      assert.equal((await fetch(invalid + '/mesh')).status, 400);
    }
    for (const [name, source] of [['triangle.dae', collada], ['triangle.3mf', threeMf]]) {
      const path = await upload(name, source);
      const result = await fetch(path + '/mesh');
      assert.equal(result.status, 200, await result.clone().text());
      assert.match(await result.text(), new RegExp('"format":"' + name.split('.').at(-1) + '"'));
      assert.deepEqual(Buffer.from(await fetch(path).then(response => response.arrayBuffer())), Buffer.from(source));
    }
    await upload('external.dae', externalCollada);
    const pattern = createCanvas(4, 4);
    const paint = pattern.getContext('2d');
    paint.fillStyle = '#f52311';
    paint.fillRect(0, 0, 4, 4);
    const red = pattern.toBuffer('image/png');
    const jpeg = pattern.toBuffer('image/jpeg');
    const webp = pattern.toBuffer('image/webp');
    const assembly = texturedThreeMf(red);
    const texturedAssembly = await upload('textured-assembly.3mf', assembly);
    assert.deepEqual(Buffer.from(await fetch(texturedAssembly).then(response => response.arrayBuffer())), Buffer.from(assembly));
    const rasterInputs = [['accent.png', 'image/png', red], ['accent.jpg', 'image/jpeg', jpeg], ['accent.webp', 'image/webp', webp]];
    async function meshPayload(path) {
      const response = await fetch(path + '/mesh');
      assert.equal(response.status, 200, await response.clone().text());
      return JSON.parse(/<template id="mesh-data">(.*?)<\/template>/s.exec(await response.text())[1]);
    }
    const draco = await dracoFixture();
    for (const [label, options] of [['draco-bin.glb', {}], ['draco-strip.glb', { embedded: true, strip: true }]]) {
      const original = dracoGlb(draco, options);
      const path = await upload(label, original);
      const output = await meshPayload(path);
      const rewritten = inflateSync(Buffer.from(output.asset.bytes, 'base64'));
      const model = JSON.parse(rewritten.toString('utf8', 20, 20 + rewritten.readUInt32LE(12)));
      const primitive = model.meshes[0].primitives[0];
      assert.equal(primitive.mode, 4);
      assert.deepEqual(model.extensionsRequired, []);
      const payload = Buffer.from(model.buffers.at(-1).uri.split(',')[1], 'base64');
      const [vertices, colors, faces] = [primitive.attributes.POSITION, primitive.attributes.COLOR_0, primitive.indices]
        .map(index => model.bufferViews[model.accessors[index].bufferView]);
      assert.deepEqual(Array.from({ length: 9 }, (_, index) => payload.readFloatLE(vertices.byteOffset + index * 4)),
        [0, 0, 0, 1, 0, 0, 0, 1, 0]);
      assert.equal(colors.byteStride, 4);
      assert.equal(model.accessors[primitive.attributes.COLOR_0].normalized, true);
      assert.deepEqual([...payload.subarray(colors.byteOffset, colors.byteOffset + colors.byteLength)],
        [255, 0, 0, 0, 250, 5, 0, 0, 245, 10, 0, 0]);
      assert.deepEqual(Array.from({ length: 3 }, (_, index) => payload.readUInt16LE(faces.byteOffset + index * 2)), [0, 1, 2]);
      assert.deepEqual(Buffer.from(await fetch(path).then(response => response.arrayBuffer())), original);
    }
    for (const problem of ['header', 'id', 'bounds', 'count']) {
      const invalid = await upload('draco-' + problem + '.glb', dracoGlb(draco, { invalid: problem }));
      assert.equal((await fetch(invalid + '/mesh')).status, 400, problem);
    }
    const production = productionThreeMf(red);
    const productionPath = await upload('production-assembly.3mf', production);
    const converted = await meshPayload(productionPath);
    const parts = unzipSync(inflateSync(Buffer.from(converted.asset.bytes, 'base64')));
    const convertedRoot = Buffer.from(parts['3D/preview.model']).toString('utf8');
    const convertedChild = Buffer.from(parts['3D/Parts/1.model']).toString('utf8');
    assert.match(convertedRoot, /transform="10 0 0 0 10 0 0 0 10 4 0 0"/);
    assert.match(convertedRoot, /transform="10 0 0 0 10 0 0 0 10 1 0 0"/);
    assert.doesNotMatch(convertedRoot, /\bq:path=/);
    assert.doesNotMatch(convertedChild, /<build\b/);
    assert.deepEqual(Buffer.from(parts['3D/Textures/1.png']), red);
    assert.deepEqual(Buffer.from(await fetch(productionPath).then(response => response.arrayBuffer())), Buffer.from(production));
    for (const problem of ['cycle', 'absolute', 'childpath', 'missinglink', 'expansion']) {
      const invalid = await upload('production-' + problem + '.3mf', productionThreeMf(red, problem));
      assert.equal((await fetch(invalid + '/mesh')).status, 400, problem);
    }
    for (const [texture, type, raster] of rasterInputs) {
      await upload(texture.replace('accent', 'red & accent'), raster, 'textures');
      const relative = '../textures/red%20%26%20' + texture;
      const model = await upload('linked-' + texture.split('.').at(-1) + '.dae', linkedCollada(relative), 'models');
      assert.deepEqual((await meshPayload(model)).textures, [[relative, 'data:' + type + ';base64,' + raster.toString('base64')]]);
    }
    const largeRaster = createCanvas(3_000, 3_000).toBuffer('image/png');
    await upload('large.png', largeRaster, 'textures');
    const localReferences = ['../textures/large.png', '../textures/./large.png'];
    const aliasModel = linkedCollada(localReferences[0]).replace('</library_images>',
      '<image id="alias"><init_from>' + localReferences[1] + '</init_from></image></library_images>');
    const alias = await upload('linked-aliases.dae', aliasModel, 'models');
    assert.deepEqual((await meshPayload(alias)).textures,
      localReferences.map(reference => [reference, 'data:image/png;base64,' + largeRaster.toString('base64')]));
    const unrelated = await fetch(origin + '/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Other Collada Project' }) });
    assert.equal(unrelated.status, 201);
    const separateProject = origin + '/api/projects/' + (await unrelated.json()).id;
    await upload('foreign.png', red, 'textures', separateProject);
    const separate = await upload('foreign.dae', linkedCollada('../textures/foreign.png'), 'models');
    const traversal = await upload('traversal.dae', linkedCollada('../../textures/red%20%26%20accent.png'), 'models');
    const oversized = Buffer.from(red);
    oversized.writeUInt32BE(20_000, 16);
    await upload('oversized.png', oversized, 'textures');
    const tooLarge = await upload('oversized.dae', linkedCollada('../textures/oversized.png'), 'models');
    for (const rejected of [separate, traversal, tooLarge]) assert.deepEqual((await meshPayload(rejected)).textures, []);
    const malformedDae = await upload('doctype.dae', '<!DOCTYPE COLLADA>' + collada);
    assert.equal((await fetch(malformedDae + '/mesh')).status, 400);
    const malformed3mf = await upload('no-model.3mf', zipSync({ '_rels/.rels': Buffer.from(relationships) }));
    assert.equal((await fetch(malformed3mf + '/mesh')).status, 400);
    const unprivileged = { headers: { Origin: 'null' } };
    assert.equal((await fetch(project, unprivileged)).status, 403);
    const module = await fetch(origin + '/mesh-assets/preview.js', unprivileged);
    assert.equal(module.status, 200);
    assert.equal(module.headers.get('access-control-allow-origin'), 'null');

    const executablePath = installedChromium(process.env);
    if (!executablePath) return;
    browser = await chromium.launch({ executablePath, chromiumSandbox: true });
    const page = await browser.newPage();
    const scripts = [];
    const remote = [];
    page.on('console', message => { if (message.type() === 'error') scripts.push(message.text()); });
    page.on('pageerror', error => scripts.push(error.message));
    page.on('request', request => {
      if (/^https?:/.test(request.url()) && new URL(request.url()).origin !== origin) remote.push(request.url());
    });
    await page.goto(origin);
    await page.getByRole('button', { name: 'simple.obj', exact: true }).click();
    const preview = page.frameLocator('#preview-media');
    try { await preview.getByText('三角形 4', { exact: true }).waitFor({ timeout: 7000 }); }
    catch (error) { throw new Error(scripts.join('\n') || error.message); }
    const stage = preview.locator('canvas');
    assert.ok((await stage.boundingBox()).width > 0);
    const spin = preview.getByRole('button', { name: '自动旋转' });
    await spin.click();
    assert.equal(await spin.getAttribute('aria-pressed'), 'true');
    await spin.click();
    await preview.getByRole('button', { name: '重置视角' }).click();
    assert.equal(await spin.getAttribute('aria-pressed'), 'false');
    await page.locator('[data-close="preview-dialog"]').click();
    await page.getByRole('button', { name: 'surface.glb', exact: true }).click();
    try { await preview.getByText('三角形 1', { exact: true }).waitFor({ timeout: 7000 }); }
    catch (error) { throw new Error(scripts.join('\n') || error.message); }
    assert.ok(await redPixels(stage) > 250, 'GLB embedded texture was not painted');
    for (const [label, faces] of [['models/linked-png.dae', 1], ['textured-assembly.3mf', 2], ['production-assembly.3mf', 4], ['draco-bin.glb', 1]]) {
      await page.locator('[data-close="preview-dialog"]').click();
      await page.getByRole('button', { name: label, exact: true }).click();
      await preview.getByText('三角形 ' + faces, { exact: true }).waitFor({ timeout: 7000 });
      let redCount = 0;
      for (let attempt = 0; attempt < 5 && redCount < 250; attempt++) redCount = await redPixels(stage);
      assert.ok(redCount > 250, 'Texture was not painted: ' + label);
    }
    for (const name of ['triangle.dae', 'triangle.3mf', 'meshopt-ext.glb', 'meshopt-khr.glb', 'draco-strip.glb']) {
      await page.locator('[data-close="preview-dialog"]').click();
      await page.getByRole('button', { name, exact: true }).click();
      try { await preview.getByText('三角形 1', { exact: true }).waitFor({ timeout: 7000 }); }
      catch (error) { throw new Error(name + '\n' + (scripts.join('\n') || error.message)); }
    }
    await page.locator('[data-close="preview-dialog"]').click();
    await page.getByRole('button', { name: 'external.dae', exact: true }).click();
    await preview.getByText('三角形 1 · 外部纹理以纯色显示', { exact: true }).waitFor({ timeout: 7000 });
    assert.deepEqual(remote, []);
  });
