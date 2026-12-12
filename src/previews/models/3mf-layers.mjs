const core = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';
const materials = 'http://schemas.microsoft.com/3dmanufacturing/material/2015/02';
const tileStyles = new Set(['wrap', 'mirror', 'clamp', 'none']);
const filters = new Set(['auto', 'linear', 'nearest']);
const translucent = 'translucentdisplayproperties';
const maxLayerBytes = 64 * 1024 * 1024;

const children = (parent, name, namespace = materials) => Array.from(parent?.childNodes ?? [])
  .filter(node => node.localName === name && node.namespaceURI === namespace);
const words = attribute => attribute?.trim().split(/\s+/).filter(Boolean) ?? [];
const error = detail => new Error('3MF 多属性材质' + detail + '。');

function index(value, minimum = 0) {
  const raw = value?.trim();
  const number = Number(raw);
  if (!/^\d{1,10}$/.test(raw ?? '') || number < minimum || number > 2147483647) throw error('的编号无效');
  return number;
}

function rgba(value) {
  if (!/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(value ?? '')) throw error('含有无效的颜色');
  return [1, 3, 5, 7].map(offset => offset < value.length ? Number.parseInt(value.slice(offset, offset + 2), 16) / 255 : 1);
}

function uv(node) {
  const result = ['u', 'v'].map(axis => {
    const raw = node.getAttribute(axis)?.trim();
    const value = Number(raw);
    if (!raw || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw) ||
        !Number.isFinite(Math.fround(value))) throw error('的纹理坐标无效');
    return value;
  });
  return [...result, 0, 1];
}

function textureImage(id, resources, archive, addressing) {
  const texture = resources.get(id);
  if (texture?.namespaceURI !== materials || texture.localName !== 'texture2d') throw error('引用了不存在的纹理');
  const path = texture.getAttribute('path')?.slice(1);
  const mime = texture.getAttribute('contenttype');
  const u = texture.getAttribute('tilestyleu') || 'wrap';
  const v = texture.getAttribute('tilestylev') || 'wrap';
  const filter = texture.getAttribute('filter') || 'auto';
  if (!path || !Object.hasOwn(archive, path) || !['image/png', 'image/jpeg'].includes(mime) ||
      !tileStyles.has(u) || !tileStyles.has(v) || !filters.has(filter)) throw error('的纹理设置无效');
  return { path, mime, u: addressing?.u ?? u, v: addressing?.v ?? v, filter: addressing?.filter ?? filter };
}

function layerSource(id, resources, palettes, archive) {
  const node = resources.get(id);
  if (node?.namespaceURI === core && node.localName === 'basematerials') {
    return { base: true, samples: children(node, 'base', core).map(base => rgba(base.getAttribute('displaycolor'))) };
  }
  if (palettes.has(id)) return { base: true, samples: palettes.get(id).colors };
  if (node?.namespaceURI === materials && node.localName === 'colorgroup') {
    return { samples: children(node, 'color').map(color => rgba(color.getAttribute('color'))) };
  }
  if (node?.namespaceURI === materials && node.localName === 'texture2dgroup') {
    return { image: textureImage(index(node.getAttribute('texid'), 1), resources, archive),
      samples: children(node, 'tex2coord').map(uv) };
  }
  throw error('引用了不受支持的材质层');
}

function opticalNumber(node, name, fallback, maximum = 1) {
  const raw = node.getAttribute(name);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw.trim()) ||
      !Number.isFinite(Math.fround(value)) || value < 0 || value > maximum) throw error('的光学材质数值无效');
  return value;
}

function opticalDefinition(source, resources) {
  const node = resources.get(source);
  const texture = node?.namespaceURI === materials && node.localName === 'texture2dgroup';
  const solid = node?.namespaceURI === core && node.localName === 'basematerials' ||
    node?.namespaceURI === materials && ['colorgroup', 'compositematerials'].includes(node.localName);
  if (!texture && !solid) return;
  const reference = node?.getAttributeNS(materials, 'displaypropertiesid') ?? node?.getAttribute('displaypropertiesid');
  if (reference == null) return;
  const definition = resources.get(index(reference, 1));
  if (definition?.namespaceURI !== materials) return;
  if (texture) {
    if (definition.localName === 'pbmetallictexturedisplayproperties' ||
        definition.localName === 'pbspeculartexturedisplayproperties') return definition;
  } else {
    if (definition.localName === 'pbmetallicdisplayproperties' ||
        definition.localName === 'pbspeculardisplayproperties' ||
        (node.localName !== 'colorgroup' && definition.localName === translucent)) return definition;
  }
}

function volumeVector(node, name, fallback, allowZero) {
  const raw = words(node.getAttribute(name) ?? fallback);
  const values = raw.map(Number);
  if (values.length !== 3 || raw.some(value => !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) ||
      values.some(value => !Number.isFinite(Math.fround(value)) || value < 0 || (!allowZero && Math.fround(value) === 0))) {
    throw error('的透射材质数值无效');
  }
  return values.map(Math.fround);
}

function opticalPlan(definition, source, layer, resources, archive) {
  if (definition.localName === translucent) {
    const values = children(definition, 'translucent').map(row => [
      ...volumeVector(row, 'attenuation', '', true), opticalNumber(row, 'roughness', 0),
      ...volumeVector(row, 'refractiveindex', '1 1 1', false), 0,
    ]);
    if (values.length !== source.samples.length) throw error('的透射材质条目数与关联颜色数不符');
    return { descriptor: { kind: 'translucent', flat: true, layer, texels: 2 }, values };
  }
  const metallic = definition.localName.startsWith('pbmetallic');
  const kind = metallic ? 'metallic' : 'specular';
  if (!source.image) {
    const values = children(definition, 'pb' + kind).map(row => metallic
      ? [opticalNumber(row, 'metallicness', 0), opticalNumber(row, 'roughness', 1), 0, 0]
      : [...rgba(row.getAttribute('specularcolor') ?? '#383838').slice(0, 3), 1 - opticalNumber(row, 'glossiness', 0)]);
    if (values.length !== source.samples.length) throw error('的光学材质条目数与关联颜色数不符');
    return { descriptor: { kind, flat: true, layer }, values };
  }
  const primaryId = index(definition.getAttribute(metallic ? 'metallictextureid' : 'speculartextureid'), 1);
  const secondaryId = index(definition.getAttribute(metallic ? 'roughnesstextureid' : 'glossinesstextureid'), 1);
  const primary = textureImage(primaryId, resources, archive, source.image);
  const secondary = textureImage(secondaryId, resources, archive, source.image);
  const tint = rgba(definition.getAttribute(metallic ? 'basecolorfactor' : 'diffusefactor') ?? '#FFFFFF').slice(0, 3);
  const strength = metallic ? opticalNumber(definition, 'metallicfactor', 1, Infinity)
    : rgba(definition.getAttribute('specularfactor') ?? '#FFFFFF').slice(0, 3);
  const smoothness = opticalNumber(definition, metallic ? 'roughnessfactor' : 'glossinessfactor', 1, Infinity);
  return { descriptor: { kind, layer, primary, secondary, shared: primaryId === secondaryId, tint, strength, smoothness } };
}

function readPlan(node, resources, palettes, archive) {
  const ids = words(node.getAttribute('pids')).map(value => index(value, 1));
  const sources = ids.map(id => layerSource(id, resources, palettes, archive));
  const overlays = sources.slice(1);
  if (!sources.length || overlays.some(source => source.base) ||
      sources.filter(source => !source.image && !source.base).length > 1) throw error('的材质层顺序或类型无效');
  const blends = words(node.getAttribute('blendmethods'));
  if (blends.length >= sources.length || blends.some(blend => blend !== 'mix' && blend !== 'multiply')) {
    throw error('的混合方式无效');
  }
  const rows = children(node, 'multi');
  const cache = new Map();
  const opticalLayer = ids.findIndex(id => opticalDefinition(id, resources));
  const optics = opticalLayer < 0 ? undefined
    : opticalPlan(opticalDefinition(ids[opticalLayer], resources), sources[opticalLayer], opticalLayer, resources, archive);
  return {
    optics: optics?.descriptor,
    hasBase: sources[0].base === true,
    layers: sources.map(({ image }, layer) => ({ image, blend: blends[layer - 1] ?? 'mix' })),
    read(rowIndex) {
      if (cache.has(rowIndex)) return cache.get(rowIndex);
      const row = rows[rowIndex];
      if (!row || !row.hasAttribute('pindices')) throw error('引用了不存在的层属性');
      const indices = words(row.getAttribute('pindices'));
      const values = sources.flatMap((source, layer) => {
        const sample = source.samples[indices[layer] === undefined ? 0 : index(indices[layer])];
        if (!sample) throw error('的层属性索引无效');
        return sample;
      });
      if (optics?.values) values.push(...optics.values[index(indices[opticalLayer] ?? '0')]);
      cache.set(rowIndex, values);
      return values;
    },
  };
}

function readOpticalMaterial(id, definition, resources, palettes, archive) {
  const source = layerSource(id, resources, palettes, archive);
  const optics = opticalPlan(definition, source, 0, resources, archive);
  return {
    standalone: true,
    hasBase: source.base === true,
    layers: [{ image: source.image, blend: 'mix' }],
    optics: optics.descriptor,
    read(property) {
      const sample = source.samples[property];
      if (!sample) throw error('的光学材质索引无效');
      return optics.values ? [...sample, ...optics.values[property]] : sample;
    },
  };
}

export function prepare3mfLayers(resources, palettes, state, archive) {
  const multi = children(resources, 'multiproperties');
  if (!multi.length && !Array.from(resources.childNodes).some(node => node.nodeType === 1 &&
      /^(?:pb(?:metallic|specular)(?:texture)?|translucent)displayproperties$/.test(node.localName) && node.namespaceURI === materials)) return;
  const definitions = new Map(multi.map(node => [index(node.getAttribute('id'), 1), node]));
  const properties = new Map();
  for (const node of Array.from(resources.childNodes)) {
    const id = node.nodeType === 1 && node.getAttribute('id');
    if (!/^\d{1,10}$/.test(id ?? '')) continue;
    const number = index(id);
    if (properties.has(number)) throw error('所在部件含有重复的资源编号');
    properties.set(number, node);
  }
  const optical = new Map();
  for (const id of properties.keys()) {
    const definition = opticalDefinition(id, properties);
    if (definition) optical.set(id, definition);
  }
  const plans = new Map();
  const document = resources.ownerDocument;
  let freeId = 0;
  for (const object of children(resources, 'object', core)) {
    const mesh = children(object, 'mesh', core)[0];
    const byProperty = new Map();
    for (const face of children(children(mesh, 'triangles', core)[0], 'triangle', core)) {
      const key = Number(face.getAttribute('pid') ?? object.getAttribute('pid'));
      if (!definitions.has(key) && !optical.has(key)) continue;
      if (!byProperty.has(key)) byProperty.set(key, []);
      byProperty.get(key).push(face);
    }
    for (const [key, faces] of byProperty) {
      if (!plans.has(key)) {
        plans.set(key, definitions.has(key) ? readPlan(definitions.get(key), properties, palettes, archive)
          : readOpticalMaterial(key, optical.get(key), properties, palettes, archive));
      }
      const plan = plans.get(key);
      const stride = (plan.layers.length + (plan.optics?.texels ?? Number(plan.optics?.flat === true))) * 4;
      const length = stride * faces.length * 3;
      state.bytes += length * Float32Array.BYTES_PER_ELEMENT;
      if (state.bytes > maxLayerBytes) throw error('的数据超过预览容量');
      const values = new Float32Array(length);
      let name;
      do { name = 'yanlu-layered-' + state.nextName++; } while (state.names.has(name));
      state.names.add(name);
      do { freeId++; } while (properties.has(freeId));
      const id = String(freeId);
      const prefix = resources.prefix ? resources.prefix + ':' : '';
      const materialsGroup = document.createElementNS(core, prefix + 'basematerials');
      const placeholder = document.createElementNS(core, prefix + 'base');
      materialsGroup.setAttribute('id', id);
      placeholder.setAttribute('name', name);
      placeholder.setAttribute('displaycolor', '#FFFFFF');
      materialsGroup.appendChild(placeholder);
      resources.appendChild(materialsGroup);
      let offset = 0;
      for (const face of faces) {
        const p1 = index(face.getAttribute('p1') ?? object.getAttribute('pindex') ?? '0');
        const flat = plan.standalone && plan.optics.flat;
        const p2 = !flat && face.hasAttribute('p2') ? index(face.getAttribute('p2')) : p1;
        const p3 = !flat && face.hasAttribute('p3') ? index(face.getAttribute('p3')) : p1;
        const first = plan.read(p1);
        const flatLayer = plan.optics?.flat ? plan.optics.layer * 4 : undefined;
        const flatColor = flatLayer === undefined ? undefined : first.slice(flatLayer, flatLayer + 4);
        for (const property of [p1, p2, p3]) {
          values.set(property === p1 ? first : plan.read(property), offset);
          if (flatColor && property !== p1) values.set(flatColor, offset + flatLayer);
          offset += stride;
        }
        face.setAttribute('pid', id);
        for (const attribute of ['p1', 'p2', 'p3']) face.setAttribute(attribute, '0');
      }
      state.groups.push({ name, vertices: faces.length * 3, hasBase: plan.hasBase, standalone: plan.standalone,
        layers: plan.layers, optics: plan.optics, values });
    }
  }
}
