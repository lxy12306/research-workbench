import {
  ClampToEdgeWrapping, DataTexture, FloatType, LinearFilter, LinearMipmapLinearFilter,
  MeshStandardMaterial, MirroredRepeatWrapping, NearestFilter, NoColorSpace, RepeatWrapping, RGBAFormat, Texture,
} from 'three';
import { unzipSync } from '/mesh-assets/libs/fflate.module.js';

const wrapping = { wrap: RepeatWrapping, mirror: MirroredRepeatWrapping, clamp: ClampToEdgeWrapping, none: ClampToEdgeWrapping };
const channels = 4;
const texelStride = group => group.layers.length + (group.optics?.texels ?? Number(group.optics?.flat === true));
const opticsAreVolumetric = group => group.optics?.kind === 'translucent';

function sampleTexture(layer, slot) {
  if (!layer.image) return '';
  const outside = [layer.image.u === 'none' && '(uv.x < 0.0 || uv.x > 1.0)',
    layer.image.v === 'none' && '(uv.y < 0.0 || uv.y > 1.0)'].filter(Boolean);
  return 'vec2 uv = value.xy; value = texture(yanluTexture' + slot + ', uv);' +
    (outside.length ? ' if (' + outside.join(' || ') + ') value.a = 0.0;' : '');
}

function opticalCode(group, slots) {
  const { optics } = group;
  if (!optics) return '';
  if (optics.flat) return [
    'vec4 yanluOptical() {',
    '  return yanluRead(yanluFace * ' + (3 * texelStride(group)) + ' + ' + group.layers.length + ');',
    '}',
    opticsAreVolumetric(group) ? 'vec3 yanluIor() { return yanluRead(yanluFace * ' +
      (3 * texelStride(group)) + ' + ' + (group.layers.length + 1) + ').rgb; }' : '',
  ].join('\n');
  const metallic = optics.kind === 'metallic';
  const read = slot => 'texture(yanluTexture' + slot + ', uv)';
  const primary = read(slots[0]);
  const secondary = read(slots[1]);
  const reflectance = metallic ? 'primary.' + (optics.shared ? 'g' : 'r') + ' * yanluStrength'
    : 'yanluLinear(primary.rgb) * yanluLinear(yanluStrength)';
  const roughness = metallic ? 'secondary.r * yanluSmoothness'
    : '1.0 - clamp(secondary.' + (optics.shared ? 'a' : 'r') + ' * yanluSmoothness, 0.0, 1.0)';
  return [
    'uniform vec3 yanluTint;',
    'uniform ' + (metallic ? 'float' : 'vec3') + ' yanluStrength;',
    'uniform float yanluSmoothness;',
    'vec4 yanluOptical() {',
    '  vec2 uv = yanluCoordinates(' + optics.layer + ').xy;',
    '  vec4 primary = ' + primary + ';',
    '  vec4 secondary = ' + (slots[0] === slots[1] ? 'primary' : secondary) + ';',
    '  return vec4(' + reflectance + ', ' + roughness + (metallic ? ', 0.0, 0.0' : '') + ');',
    '}',
  ].join('\n');
}

function fragmentCode(group, slots, imageCount, opticalSlots) {
  const start = group.hasBase && group.layers.length > 1 ? 1 : 0;
  const samplers = Array.from({ length: imageCount }, (_entry, slot) => 'uniform sampler2D yanluTexture' + slot + ';').join('\n');
  const sample = group.layers.map((spec, layer) => [
    'vec4 yanluSample' + layer + '() {',
    '  vec4 value = yanluCoordinates(' + layer + ');',
    '  ' + sampleTexture(spec, slots[layer]),
    '  return vec4(yanluLinear(value.rgb)' +
      (group.optics && !group.optics.flat && layer === group.optics.layer ? ' * yanluLinear(yanluTint)' : '') +
      (group.standalone && !group.hasBase ? ', 1.0);' : ', value.a);'),
    '}',
  ].join('\n')).join('\n');
  const compose = group.layers.slice(start + 1).map(({ blend }, offset) => {
    const read = '  layer = yanluSample' + (start + offset + 1) + '();\n';
    return read + (blend === 'multiply' ? '  coating *= layer;' :
      '  coating.rgb = mix(coating.rgb, layer.rgb, layer.a);\n  coating.a = layer.a + coating.a * (1.0 - layer.a);');
  }).join('\n');
  return [
    'flat in int yanluFace;',
    'in vec3 yanluBary;',
    'uniform highp sampler2D yanluValues;',
    'uniform int yanluWidth;',
    samplers,
    'vec4 yanluRead(int offset) {',
    '  return texelFetch(yanluValues, ivec2(offset % yanluWidth, offset / yanluWidth), 0);',
    '}',
    'vec4 yanluCoordinates(int layer) {',
    '  int stride = ' + texelStride(group) + ';',
    '  int entry = yanluFace * 3 * stride + layer;',
    '  return yanluRead(entry) * yanluBary.x + yanluRead(entry + stride) * yanluBary.y + yanluRead(entry + 2 * stride) * yanluBary.z;',
    '}',
    'vec3 yanluLinear(vec3 rgb) {',
    '  return mix(pow((rgb + vec3(0.055)) / 1.055, vec3(2.4)), rgb / 12.92, lessThanEqual(rgb, vec3(0.04045)));',
    '}',
    opticalCode(group, opticalSlots),
    sample,
    'vec4 yanluCoating() {',
    '  vec4 coating = yanluSample' + start + '();',
    group.hasBase || group.standalone ? '' : '  coating.a = 1.0;',
    '  vec4 layer;',
    compose,
    '  return coating;',
    '}',
    'vec4 yanluStack(vec4 coating) {',
    start ? [
      '  vec4 base = yanluSample0();',
      '  float visibleBase = base.a * (1.0 - coating.a);',
      '  float alpha = coating.a + visibleBase;',
      '  return vec4(alpha > 0.0 ? (coating.rgb * coating.a + base.rgb * visibleBase) / alpha : vec3(0.0), alpha);',
    ].join('\n') : '  return coating;',
    '}',
  ].join('\n');
}

function hasTransparency(group, values) {
  const stride = channels * texelStride(group);
  const alphaVaries = layer => {
    for (let offset = layer * channels + 3; offset < values.length; offset += stride) {
      if (values[offset] < 1) return true;
    }
    return false;
  };
  if (group.hasBase) return alphaVaries(0);
  if (group.standalone) return false;
  return group.layers.some(({ image, blend }, layer) => layer && blend === 'multiply' &&
    (image ? image.mime === 'image/png' || image.u === 'none' || image.v === 'none' : alphaVaries(layer)));
}

function useLayerProgram(material, group, values, uniforms, slots, imageCount, opticalSlots, withVolume) {
  material.transparent = opticsAreVolumetric(group) ? false : hasTransparency(group, values);
  material.depthWrite = !material.transparent;
  const layout = group.layers.map(({ image, blend }, layer) => [slots[layer], blend, image?.u === 'none', image?.v === 'none']);
  const { optics } = group;
  const opticalLayout = optics && [optics.kind, optics.flat, optics.layer, optics.shared, opticalSlots];
  const programKey = '3mf-layers:' + JSON.stringify([group.hasBase, group.standalone, layout, opticalLayout]);
  material.customProgramCacheKey = () => programKey;
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms);
    const vertex = 'flat out int yanluFace; out vec3 yanluBary;\n';
    shader.vertexShader = vertex + shader.vertexShader.replace('#include <begin_vertex>', [
      '#include <begin_vertex>',
      'yanluFace = gl_VertexID / 3;',
      'int corner = gl_VertexID % 3;',
      'yanluBary = vec3(float(corner == 0), float(corner == 1), float(corner == 2));',
    ].join('\n'));
    shader.fragmentShader = fragmentCode(group, slots, imageCount, opticalSlots) + '\n' + shader.fragmentShader.replace(
      '#include <color_fragment>', [
        '#include <color_fragment>',
        'vec4 yanluTop = yanluCoating();',
        'diffuseColor *= yanluStack(yanluTop);',
        withVolume ? 'float yanluCoverage = ' + (group.hasBase && group.layers.length > 1 ? 'yanluTop.a' : '0.0') + ';' : '',
      ].join('\n'));
    if (optics) {
      const metallic = optics.kind === 'metallic';
      shader.fragmentShader = shader.fragmentShader.replace('#include <roughnessmap_fragment>',
        '#include <roughnessmap_fragment>\nvec4 yanluSurface = yanluOptical();\nroughnessFactor = clamp(yanluSurface.' +
        (metallic ? 'g' : 'a') + ', 0.0, 1.0);');
      if (metallic) {
        shader.fragmentShader = shader.fragmentShader.replace('#include <metalnessmap_fragment>',
          '#include <metalnessmap_fragment>\nmetalnessFactor = clamp(yanluSurface.r, 0.0, 1.0);');
      } else if (withVolume) {
        shader.fragmentShader = withVolume(shader.fragmentShader);
      } else {
        shader.fragmentShader = shader.fragmentShader.replace('#include <lights_physical_fragment>',
          '#include <lights_physical_fragment>\nmaterial.specularColor = ' +
          (optics.flat ? 'yanluLinear(yanluSurface.rgb)' : 'yanluSurface.rgb') +
          ';\nmaterial.specularColorBlended = material.specularColor;');
      }
    }
  };
  material.needsUpdate = true;
}

export async function bind3mfLayers(scene, data, groups, renderer, unpack, metersPerSceneUnit) {
  const byName = new Map(groups.map(group => [group.name, { group, meshes: [] }]));
  scene.traverse(mesh => byName.get(mesh.material?.name)?.meshes.push(mesh));
  const visible = [...byName.values()].filter(({ meshes }) => meshes.length);
  const wanted = new Set(visible.flatMap(({ group }) => [
    ...group.layers.map(({ image }) => image), group.optics?.primary, group.optics?.secondary,
  ].filter(Boolean).map(image => image.path)));
  const archive = wanted.size ? unzipSync(data, { filter: ({ name }) => wanted.has(name) }) : {};
  const bitmaps = new Map();
  const textureCache = new Map();
  const textures = new Set();
  const replacements = new Map();
  const opticalMaterials = new Set();
  const volumeModule = visible.some(({ group }) => opticsAreVolumetric(group))
    ? await import('/mesh-assets/3mf-volume-preview.js') : null;
  const volume = volumeModule?.volumeProgram(metersPerSceneUnit, renderer.capabilities.maxTextureSize);
  const cleanup = () => {
    for (const [mesh, original] of replacements) mesh.material = original;
    replacements.clear();
    volume?.dispose();
    for (const material of opticalMaterials) material.dispose();
    opticalMaterials.clear();
    for (const texture of textures) texture.dispose();
    for (const bitmap of bitmaps.values()) bitmap.close();
    textures.clear();
    bitmaps.clear();
    textureCache.clear();
  };
  async function imageTexture(spec) {
    const key = JSON.stringify(spec);
    if (textureCache.has(key)) return textureCache.get(key);
    if (!bitmaps.has(spec.path)) {
      const file = archive[spec.path];
      if (!file) throw new Error('3MF 分层材质缺少包内纹理。');
      const bitmap = await createImageBitmap(new Blob([file], { type: spec.mime }),
        { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      if (Math.max(bitmap.width, bitmap.height) > renderer.capabilities.maxTextureSize) {
        bitmap.close();
        throw new Error('3MF 分层材质的纹理尺寸超过当前图形设备的预览容量。');
      }
      bitmaps.set(spec.path, bitmap);
    }
    const texture = new Texture(bitmaps.get(spec.path));
    texture.flipY = false;
    texture.colorSpace = NoColorSpace;
    texture.wrapS = wrapping[spec.u];
    texture.wrapT = wrapping[spec.v];
    texture.magFilter = spec.filter === 'nearest' ? NearestFilter : LinearFilter;
    texture.minFilter = spec.filter === 'auto' ? LinearMipmapLinearFilter : texture.magFilter;
    texture.generateMipmaps = spec.filter === 'auto';
    texture.needsUpdate = true;
    textures.add(texture);
    textureCache.set(key, texture);
    return texture;
  }
  try {
    for (const { group, meshes } of visible) {
      const images = new Map();
      const imageSlot = image => {
        if (!image) return null;
        const key = JSON.stringify(image);
        if (!images.has(key)) images.set(key, { slot: images.size, image });
        return images.get(key).slot;
      };
      const slots = group.layers.map(({ image }) => imageSlot(image));
      const opticalSlots = [imageSlot(group.optics?.primary), imageSlot(group.optics?.secondary)];
      const volumetric = opticsAreVolumetric(group);
      if (images.size + 1 + (volumetric ? 5 : 0) > renderer.capabilities.maxTextures) {
        throw new Error('3MF 多属性材质的纹理层数超过当前图形设备的预览容量。');
      }
      const values = await unpack(group.samples, Float32Array);
      if (!values.length || values.length !== group.vertices * texelStride(group) * channels ||
          meshes.some(mesh => !mesh.isMesh || mesh.geometry.index || mesh.geometry.attributes.position.count !== group.vertices)) {
        throw new Error('3MF 分层材质的几何与属性索引不一致。');
      }
      const texels = values.length / channels;
      const width = Math.min(texels, renderer.capabilities.maxTextureSize);
      const height = Math.ceil(texels / width);
      if (height > renderer.capabilities.maxTextureSize) throw new Error('3MF 分层材质的属性数据超过当前图形设备的预览容量。');
      const padding = width * height * channels;
      const storage = padding === values.length ? values : new Float32Array(padding);
      if (storage !== values) storage.set(values);
      const attributes = new DataTexture(storage, width, height, RGBAFormat, FloatType);
      attributes.needsUpdate = true;
      textures.add(attributes);
      const uniforms = { yanluValues: { value: attributes }, yanluWidth: { value: width } };
      for (const { slot, image } of images.values()) {
        uniforms['yanluTexture' + slot] = { value: await imageTexture(image) };
      }
      const { optics } = group;
      if (optics && !optics.flat) {
        uniforms.yanluTint = { value: optics.tint };
        uniforms.yanluStrength = { value: optics.strength };
        uniforms.yanluSmoothness = { value: optics.smoothness };
      }
      if (optics) {
        const materials = new Map();
        for (const mesh of meshes) {
          const original = mesh.material;
          const shell = volumetric ? volume.uniforms(mesh) : undefined;
          const materialKey = shell?.yanluBvh.value ?? original;
          if (!materials.has(materialKey)) {
            const material = volumetric ? volume.material(original) : new MeshStandardMaterial({
              name: original.name, side: original.side, flatShading: original.flatShading,
            });
            opticalMaterials.add(material);
            materials.set(materialKey, material);
            useLayerProgram(material, group, values, { ...uniforms, ...shell }, slots, images.size, opticalSlots,
              volumetric ? volumeModule.opticalVolumeShader : undefined);
          }
          replacements.set(mesh, original);
          mesh.material = materials.get(materialKey);
        }
      } else {
        for (const material of new Set(meshes.map(mesh => mesh.material))) {
          useLayerProgram(material, group, values, uniforms, slots, images.size, opticalSlots);
        }
      }
    }
  } catch (error) {
    cleanup();
    throw error;
  }
  return cleanup;
}
