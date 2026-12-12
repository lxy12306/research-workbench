import { createHash } from 'node:crypto';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { Color, SRGBColorSpace } from 'three';
import { prepare3mfLayers } from './3mf-layers.mjs';
import { rasterSize } from '../../shared/raster-size.mjs';

const core = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';
const material = 'http://schemas.microsoft.com/3dmanufacturing/material/2015/02';
export const productionNamespace = 'http://schemas.microsoft.com/3dmanufacturing/production/2015/06';
const relationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
const modelRelationship = 'http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel';
const textureRelationship = 'http://schemas.microsoft.com/3dmanufacturing/2013/01/3dtexture';
const millimeters = { micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000 };
const previewRoot = '3D/preview.model';
const maxInstances = 40_000;
const maxFaces = 500_000;
const maxDepth = 64;
const decimal = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i;
const children = (node, name, namespace = core) => Array.from(node?.childNodes ?? [])
  .filter(child => child.namespaceURI === namespace && child.localName === name);

function parseXml(text) {
  return new DOMParser({ onError: () => { throw new Error('3MF 文件中的模型或关系 XML 无效。'); } })
    .parseFromString(text, 'application/xml');
}

function resolvePart(origin, target, absolute = false) {
  if (!target || (absolute && !target.startsWith('/'))) throw new Error('3MF 部件路径无效。');
  const segments = target.startsWith('/') ? [] : origin.split('/').slice(0, -1);
  const relative = !target.startsWith('/');
  for (const part of (relative ? target : target.slice(1)).split('/')) {
    let name;
    try { name = decodeURIComponent(part); }
    catch { throw new Error('3MF 部件路径编码无效。'); }
    if (!name || /[\/\\:?#\x00-\x1f\x7f]/.test(name)) throw new Error('3MF 部件路径无效。');
    if (name === '.' || name === '..') {
      if (!relative || name !== part || (name === '..' && !segments.length)) throw new Error('3MF 部件路径越过归档边界。');
      if (name === '..') segments.pop();
    } else segments.push(name);
  }
  if (!segments.length) throw new Error('3MF 部件路径无效。');
  return segments.join('/');
}

function partLinks(bytes, origin) {
  if (!bytes) return [];
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const root = parseXml(text).documentElement;
  if (root?.namespaceURI !== relationships || root.localName !== 'Relationships') {
    throw new Error('3MF 关系文件缺少有效的 Relationships 根节点。');
  }
  return children(root, 'Relationship', relationships)
    .filter(node => node.getAttribute('TargetMode') !== 'External')
    .filter(node => [modelRelationship, textureRelationship].includes(node.getAttribute('Type')))
    .map(node => ({ type: node.getAttribute('Type'), path: resolvePart(origin, node.getAttribute('Target')) }));
}

function resourceId(node, attribute) {
  const raw = node.getAttribute(attribute)?.trim();
  const number = Number(raw);
  if (!/^\d{1,10}$/.test(raw ?? '') || number < 1 || number > 2147483647) {
    throw new Error('3MF 模型资源编号无效。');
  }
  return number;
}

function weightedColor(colors, weights, total) {
  const mixed = new Color(0, 0, 0);
  let alpha = 0;
  for (const [index, weight] of weights.entries()) {
    const { color, opacity } = colors[index];
    const proportion = weight / total;
    mixed.r += color.r * proportion;
    mixed.g += color.g * proportion;
    mixed.b += color.b * proportion;
    alpha += opacity * proportion;
  }
  const { r, g, b } = mixed.getRGB({}, SRGBColorSpace);
  return [r, g, b, Math.min(alpha, 1)];
}

function mixtureColor(composite, colors, equalMix) {
  const values = composite.getAttribute('values')?.trim();
  if (!values) throw new Error('3MF 复合材质缺少配比。');
  const weights = values.split(/\s+/, colors.length).map(token => {
    const weight = Number(token);
    if (!decimal.test(token) || weight < 0 || weight > 1) throw new Error('3MF 复合材质配比无效。');
    return weight;
  });
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return total ? weightedColor(colors, weights, total) : equalMix;
}

function compositePalettes(resources) {
  const groups = children(resources, 'compositematerials', material);
  const palettes = new Map();
  if (!groups.length) return palettes;
  const properties = new Map();
  for (const node of Array.from(resources.childNodes)) {
    if (node.nodeType !== 1 || !node.hasAttribute('id')) continue;
    const id = Number(node.getAttribute('id'));
    if (!Number.isInteger(id) || id < 1 || id > 2147483647) continue;
    if (properties.has(id)) throw new Error('3MF 模型部件含有重复的资源编号。');
    properties.set(id, node);
  }
  for (const group of groups) {
    const id = resourceId(group, 'id');
    const base = properties.get(resourceId(group, 'matid'));
    if (base?.namespaceURI !== core || base.localName !== 'basematerials') throw new Error('3MF 复合材质引用了不存在的基础材质组。');
    const entries = children(base, 'base');
    const indices = group.getAttribute('matindices')?.trim().split(/\s+/) ?? [];
    if (indices.length < 2) throw new Error('3MF 复合材质缺少基础材质成分。');
    const colors = indices.map(index => {
      if (!/^\d+$/.test(index) || Number(index) >= entries.length) throw new Error('3MF 复合材质的基础材质索引无效。');
      const display = entries[Number(index)].getAttribute('displaycolor');
      if (!/^#[\da-f]{6}(?:[\da-f]{2})?$/i.test(display ?? '')) throw new Error('3MF 复合材质的基础显示颜色无效。');
      return { color: new Color(display.slice(0, 7)), opacity: display.length === 9 ? Number.parseInt(display.slice(7), 16) / 255 : 1 };
    });
    const equalMix = weightedColor(colors, colors.map(() => 1), colors.length);
    const mixtures = children(group, 'composite', material);
    if (!mixtures.length) throw new Error('3MF 复合材质组缺少配比。');
    palettes.set(id, { group, colors: mixtures.map(composite => mixtureColor(composite, colors, equalMix)) });
  }
  return palettes;
}

function writeCompositeColors(resources, palettes) {
  const document = resources.ownerDocument;
  for (const { group, colors } of palettes.values()) {
    // The renderer uses the same property ID and indices through its vertex color path.
    const prefix = group.prefix ? group.prefix + ':' : '';
    const colorGroup = document.createElementNS(material, prefix + 'colorgroup');
    colorGroup.setAttribute('id', group.getAttribute('id'));
    const display = new Color();
    for (const [r, g, b] of colors) {
      const colorNode = document.createElementNS(material, prefix + 'color');
      colorNode.setAttribute('color', '#' + display.setRGB(r, g, b, SRGBColorSpace).getHexString(SRGBColorSpace));
      colorGroup.appendChild(colorNode);
    }
    resources.replaceChild(colorGroup, group);
  }
}

export function prepare3mfColors(text) {
  if (!text.includes('compositematerials')) return text;
  const document = parseXml(text);
  const root = document.documentElement;
  if (root?.namespaceURI !== core || root.localName !== 'model') return text;
  const resources = children(root, 'resources')[0];
  const palettes = compositePalettes(resources);
  if (!palettes.size) return text;
  writeCompositeColors(resources, palettes);
  return new XMLSerializer().serializeToString(document);
}

function modelPart(text, path, links) {
  if (!text) throw new Error('3MF 缺少关系指向的模型部件。');
  const document = parseXml(text);
  const node = document.documentElement;
  const resources = children(node, 'resources')[0];
  if (node?.namespaceURI !== core || node.localName !== 'model' || !resources) throw new Error('3MF 模型部件的结构无效。');
  const unit = node.getAttribute('unit') || 'millimeter';
  if (!Object.hasOwn(millimeters, unit)) throw new Error('3MF 模型单位无效。');
  const objects = new Map();
  for (const object of children(resources, 'object')) {
    const id = resourceId(object, 'id');
    if (objects.has(id)) throw new Error('3MF 模型部件含有重复的对象编号。');
    const mesh = children(object, 'mesh')[0];
    const components = children(children(object, 'components')[0], 'component');
    const faces = children(children(mesh, 'triangles')[0], 'triangle').length;
    objects.set(id, { node: object, components, faces, references: [], uses: [] });
  }
  return { path, node, links, resources, unit: millimeters[unit], objects, build: children(node, 'build')[0],
    textures: children(resources, 'texture2d', material) };
}

function scaleReference(node, factor) {
  const raw = node.getAttribute('transform');
  if (!raw && factor === 1) return;
  const values = raw ? raw.trim().split(/\s+/).map(Number) : [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
  if (values.length !== 12 || !values.every(Number.isFinite)) throw new Error('3MF 组件变换无效。');
  const matrix = values.map((value, index) => index < 9 ? value * factor : value);
  if (!matrix.every(Number.isFinite)) throw new Error('3MF 组件变换无效。');
  node.setAttribute('transform', matrix.join(' '));
}

function checkAssembly(parts, buildObjects) {
  const visiting = new Set();
  const checked = new Map();
  const validate = (instances, faces, depth) => {
    if (instances > maxInstances || faces > maxFaces || depth > maxDepth) throw new Error('3MF 装配展开后超过预览限制。');
  };
  const measure = (object, stackDepth = 1) => {
    if (visiting.has(object)) throw new Error('3MF 组件包含循环引用。');
    validate(0, 0, stackDepth);
    if (checked.has(object)) return checked.get(object);
    visiting.add(object);
    const size = { instances: 1, faces: object.faces, depth: 1 };
    for (const reference of object.references) {
      const child = measure(reference, stackDepth + 1);
      size.instances += child.instances;
      size.faces += child.faces;
      size.depth = Math.max(size.depth, child.depth + 1);
      validate(size.instances, size.faces, size.depth);
    }
    visiting.delete(object);
    checked.set(object, size);
    return size;
  };

  // The browser loader builds every declared object, then clones the objects in the root build.
  let constructed = 0;
  for (const part of parts) {
    for (const object of part.objects.values()) {
      constructed += measure(object).instances;
      validate(constructed, 0, 0);
    }
  }
  let instances = 0;
  let faces = 0;
  for (const object of buildObjects) {
    const size = measure(object);
    instances += size.instances;
    faces += size.faces;
    validate(constructed + instances, faces, size.depth);
  }
}

function linkXml(type, parts) {
  return Buffer.from('<Relationships xmlns="' + relationships + '">' + parts.map((path, index) =>
    '<Relationship Id="part' + index + '" Type="' + type + '" Target="/' + path + '"/>').join('') + '</Relationships>');
}

export function prepare3mfAssembly(entries, models) {
  const lookup = new Map();
  for (const name of Object.keys(entries)) {
    if (name.endsWith('/')) continue;
    const path = resolvePart('', '/' + name);
    if (lookup.has(path)) throw new Error('3MF 归档包含重复的部件路径。');
    lookup.set(path, name);
  }
  const partBytes = path => entries[lookup.get(path)];
  const rootModels = partLinks(entries['_rels/.rels'], '').filter(link => link.type === modelRelationship);
  if (rootModels.length !== 1) throw new Error('3MF 文件需要一个根模型关系。');
  const rootPath = rootModels[0].path;
  const read = path => {
    const separator = path.lastIndexOf('/') + 1;
    const directory = path.slice(0, separator);
    const relationsPath = directory + '_rels/' + path.slice(separator) + '.rels';
    const links = partLinks(partBytes(relationsPath), path);
    return modelPart(models.get(lookup.get(path)), path, links);
  };
  const root = read(rootPath);
  const linked = new Set(root.links.filter(link => link.type === modelRelationship).map(link => link.path));
  const modelsByPath = new Map([[rootPath, root]]);
  const bind = (reference, part) => {
    let target = part;
    if (reference.hasAttributeNS(productionNamespace, 'path')) {
      if (part !== root) throw new Error('3MF 子模型组件不能引用其它模型部件。');
      const path = resolvePart(rootPath, reference.getAttributeNS(productionNamespace, 'path'), true);
      if (path === rootPath || !linked.has(path)) throw new Error('3MF 模型部件未登记在根模型关系中。');
      if (!modelsByPath.has(path)) modelsByPath.set(path, read(path));
      target = modelsByPath.get(path);
      reference.removeAttributeNS(productionNamespace, 'path');
    }
    const object = target.objects.get(resourceId(reference, 'objectid'));
    if (!object) throw new Error('3MF 组件引用了不存在的对象。');
    scaleReference(reference, target.unit / part.unit);
    object.uses.push(reference);
    return object;
  };
  const items = children(root.build, 'item');
  if (!items.length) throw new Error('3MF 根模型没有可预览的构建项。');
  const result = items.map(item => bind(item, root));
  for (const part of modelsByPath.values()) {
    if (part !== root && part.build) part.node.removeChild(part.build);
    for (const object of part.objects.values()) {
      for (const component of object.components) object.references.push(bind(component, part));
    }
  }
  checkAssembly(modelsByPath.values(), result);
  const preview = { '_rels/.rels': linkXml(modelRelationship, [previewRoot]) };
  const texturePaths = new Map();
  const textureContent = new Map();
  const layers = { groups: [], bytes: 0, nextName: 0, names: new Set() };
  for (const part of modelsByPath.values()) {
    for (const group of children(part.resources, 'basematerials')) {
      for (const base of children(group, 'base')) layers.names.add(base.getAttribute('name'));
    }
  }
  let totalPixels = 0;
  for (const part of modelsByPath.values()) {
    const linkedTextures = new Set(part.links.filter(link => link.type === textureRelationship).map(link => link.path));
    for (const texture of part.textures) {
      const path = resolvePart(part.path, texture.getAttribute('path'), true);
      const contentType = texture.getAttribute('contenttype');
      const key = path + '\0' + contentType;
      if (!linkedTextures.has(path) || !partBytes(path)) throw new Error('3MF 模型部件缺少有效的纹理关系。');
      if (!texturePaths.has(key)) {
        const extension = contentType === 'image/png' ? 'png' : contentType === 'image/jpeg' ? 'jpg' : '';
        const data = Buffer.from(partBytes(path));
        const [width, height] = extension ? rasterSize(data, contentType) : [];
        if (!width || !height || width > 4096 || height > 4096) {
          throw new Error('3MF 模型纹理的格式或尺寸超过预览限制。');
        }
        const digest = extension + ':' + createHash('sha256').update(data).digest('hex');
        if (!textureContent.has(digest)) {
          totalPixels += width * height;
          if (totalPixels > 16_777_216) throw new Error('3MF 模型纹理的格式或尺寸超过预览限制。');
          const previewPath = '3D/Textures/' + (textureContent.size + 1) + '.' + extension;
          textureContent.set(digest, previewPath);
          preview[previewPath] = data;
        }
        texturePaths.set(key, textureContent.get(digest));
      }
      texture.setAttribute('path', '/' + texturePaths.get(key));
    }
    const palettes = compositePalettes(part.resources);
    prepare3mfLayers(part.resources, palettes, layers, preview);
    writeCompositeColors(part.resources, palettes);
  }
  const occupied = new Set();
  for (const part of modelsByPath.values()) {
    for (const node of Array.from(part.resources.childNodes)) {
      if (node.nodeType === 1 && node.hasAttribute('id')) occupied.add(Number(node.getAttribute('id')));
    }
  }
  let nextId = 0;
  for (const part of modelsByPath.values()) {
    for (const object of part.objects.values()) {
      do { nextId++; } while (occupied.has(nextId));
      object.node.setAttribute('id', String(nextId));
      for (const reference of object.uses) reference.setAttribute('objectid', String(nextId));
    }
  }
  const serializer = new XMLSerializer();
  let nextPart = 0;
  for (const part of modelsByPath.values()) {
    const path = part === root ? previewRoot : '3D/Parts/' + (++nextPart) + '.model';
    preview[path] = Buffer.from(serializer.serializeToString(part.node));
  }
  if (textureContent.size) preview['3D/_rels/preview.model.rels'] = linkXml(textureRelationship, [...textureContent.values()]);
  return { archive: preview, groups: layers.groups, metersPerModelUnit: root.unit / 1000 };
}
