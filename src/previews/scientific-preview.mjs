import { documentJob } from '../shared/document-job.mjs';
import { nrrdDataLimit, nrrdProjectPaths, readNrrdHeader } from './volumes/nrrd-header.mjs';
import { colladaTextures } from './models/mesh-textures.mjs';

export const fitsFile = /\.(?:fits|fit|fts)$/i;
export const mrcFile = /\.(?:mrcs?|map|ccp4)$/i;
export const tiffFile = /\.tiff?$/i;
export const meshFile = /\.(?:obj|ply|stl|pcd|glb|3mf|dae)$/i;
export const arrayFile = /\.np[yz]$/i;
export const niftiFile = /\.(?:nii|hdr|img)(?:\.gz)?$/i;
export const nrrdFile = /\.(?:nrrd|nhdr)$/i;
export const nrrdDataFile = /\.(?:raw|dat|bin|gz|bz2)$/i;
export const meshImports = JSON.stringify({ imports: { three: '/mesh-assets/three.module.js' } });
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
let active = 0;

export async function readVoxelPreview(file, { plane = 'xy', slice, frame = 0, orientation = 'voxel', volume = false, signal, readLinked,
  pairedImage, requirePair, pairingError } = {}) {
  const nrrd = nrrdFile.test(file.name);
  const format = nrrd ? 'NRRD' : 'NIfTI';
  if (!['xy', 'xz', 'yz'].includes(plane) || !Number.isSafeInteger(frame) || frame < 0 ||
      (slice !== undefined && (!Number.isSafeInteger(slice) || slice < 0)) ||
      (!nrrd && !['voxel', 'ras'].includes(orientation))) {
    throw new Error(format + ' 切面、图层或帧无效。');
  }
  if (active >= 3) throw new Error('当前有三个科学图像文件正在读取，请稍后重试。');
  active++;
  try {
    const job = { timeout: 20_000, memory: 128, signal, label: format + ' 文件读取' };
    if (!nrrd) {
      const options = { plane, slice, frame, orientation, volume, pairingError };
      const data = pairedImage ? Buffer.concat([file.data, pairedImage.data]) : file.data;
      if (pairedImage) {
        options.headerLength = file.data.byteLength;
        options.compressedImage = /\.gz$/i.test(pairedImage.name);
        options.requirePair = requirePair;
      }
      return await documentJob(new URL('./volumes/nifti-preview-worker.mjs', import.meta.url), data, options, job);
    }
    signal?.throwIfAborted();
    const header = readNrrdHeader(file.data);
    let data = file.data.subarray(header.offset);
    let partSizes = [data.byteLength];
    if (header.names.length) {
      if (!readLinked) throw new Error('此预览无法读取分离的 NRRD 数据文件。');
      const paths = nrrdProjectPaths(file.folder, header.names);
      const parts = readLinked(paths, nrrdDataLimit);
      partSizes = parts.map(part => part.byteLength);
      data = parts.length === 1 ? parts[0] : Buffer.concat(parts);
    }
    return await documentJob(new URL('./volumes/nrrd-preview-worker.mjs', import.meta.url), data, { header, partSizes, plane, slice, frame, volume }, job);
  } finally { active--; }
}

export function voxelPage(name, content, error) {
  let result;
  if (error) result = '<p role="status">' + escape(error) + '</p>';
  else {
    const { format = 'NIfTI', version, dtype, shape, little, spacing, units, qform, sform, affine, qformAffine,
      encoding, space, plane, slice, slices, frame, frames, png, values, complex, orientation, rasSource, resampled,
      volume, volumeAvailable = shape.length >= 3 } = content;
    const ras = orientation === 'ras';
    const planeLabels = ras ? { xy: '横断面', xz: '冠状面', yz: '矢状面' } : { xy: 'XY', xz: 'XZ', yz: 'YZ' };
    const url = changes => '?' + escape(new URLSearchParams({
      plane, frame, ...(ras && { orientation }), ...(volume && { view: 'volume' }), ...changes,
    }));
    const view = volumeAvailable ? '<nav class="fits-navigation" aria-label="显示方式">' +
      (volume ? '<a href="' + url({ view: 'slice', slice }) + '">切片</a><strong>三维体视图</strong>' :
        '<strong>切片</strong><a href="' + url({ view: 'volume', slice }) + '">三维体视图</a>') + '</nav>' : '';
    const mode = rasSource ? '<nav class="fits-navigation" aria-label="显示坐标系">' +
      (ras ? '<a href="' + url({ orientation: 'voxel' }) + '">体素坐标</a><strong>解剖坐标 RAS+</strong>' :
        '<strong>体素坐标</strong><a href="' + url({ orientation: 'ras' }) + '">解剖坐标 RAS+</a>') + '</nav>' : '';
    const directions = '<nav class="fits-navigation" aria-label="体素切面">' + ['xy', 'xz', 'yz'].map(axis =>
      axis === plane ? '<strong>' + planeLabels[axis] + '</strong>' : '<a href="' + url({ plane: axis }) + '">' +
        planeLabels[axis] + '</a>').join('') + '</nav>';
    const link = (label, changes) => '<a href="' + url({ slice, ...changes }) + '">' + label + '</a>';
    const steps = '<nav class="fits-navigation" aria-label="体素图层">' +
      (slice > 0 ? link('上一层', { slice: slice - 1 }) : '') + '<span>图层 ' + (slice + 1) + ' / ' + slices + '</span>' +
      (slice + 1 < slices ? link('下一层', { slice: slice + 1 }) : '') + '</nav>';
    const time = frames > 1 ? '<nav class="fits-navigation" aria-label="数据帧">' +
      (frame > 0 ? link('上一帧', { frame: frame - 1 }) : '') + '<span>数据帧 ' + (frame + 1) + ' / ' + frames + '</span>' +
      (frame + 1 < frames ? link('下一帧', { frame: frame + 1 }) : '') + '</nav>' : '';
    const unit = ['', ' m', ' mm', ' μm'][units] ?? '';
    const metadata = [
      ...(spacing.length ? ['体素间距 ' + spacing.map(v => Number.isFinite(v) ? Number(v.toPrecision(6)) : '无').join(' × ') + unit] : []),
      ...(little === undefined ? [] : ['字节序 ' + (little ? '小端' : '大端')]),
      ...(qform === undefined ? [] : ['qform_code ' + qform, 'sform_code ' + sform]),
      ...(encoding ? ['编码 ' + encoding] : []),
      ...(space ? ['坐标空间 ' + space] : []),
      ...(ras ? ['解剖坐标变换 ' + rasSource] : []),
      ...(affine ? ['sform 矩阵', ...affine.map(row => row.join(' '))] : []),
      ...(qformAffine ? ['qform 矩阵', ...qformAffine.map(row => row.join(' '))] : []),
    ];
    const directionText = { xy: '从左到右 L → R，从上到下 P → A', xz: '从左到右 L → R，从上到下 I → S',
      yz: '从左到右 P → A，从上到下 I → S' };
    const header = '<details><summary>文件头与体素间距</summary><pre>' + escape(metadata.join('\n')) + '</pre></details>';
    const resampling = resampled ? '<p>最近邻重采样，原图像范围外留空。</p>' : '';
    const plot = volume ?
      '<div class="fits-navigation"><label>渲染 <select id="volume-method" aria-label="渲染"><option value="0">最大强度投影</option>' +
        '<option value="1">透明体渲染</option></select></label>' +
        '<label>阈值 <input id="volume-threshold" type="range" min="0" max="1" step="0.01" value="0.08"></label>' +
        '<label>不透明度 <input id="volume-opacity" type="range" min="0.05" max="1" step="0.05" value="1"></label>' +
        '<button id="volume-reset" type="button">重置视角</button></div>' +
        '<div class="fits-navigation"><label>裁剪方向 <select id="volume-clip-axis" aria-label="裁剪方向">' +
        '<option value="-1">关闭裁剪</option><option value="0">' + (ras ? '左右' : 'X') +
        '</option><option value="1">' + (ras ? '前后' : 'Y') + '</option><option value="2">' + (ras ? '上下' : 'Z') +
        '</option></select></label><label>裁剪位置 <input id="volume-clip-position" type="range" min="0" max="1" step="0.01" value="0.5" disabled></label>' +
        '<label class="checkbox"><input id="volume-clip-reverse" type="checkbox" disabled> 反向裁剪</label></div>' +
        '<p id="volume-status" role="status">正在加载三维体视图…</p><div id="volume-stage" class="mesh-stage volume-stage"></div>' +
        '<template id="volume-data">' + JSON.stringify(volume) + '</template><script type="importmap">' + meshImports +
        '</script><script type="module" src="/mesh-assets/volume.js"></script>' :
      '<img class="fits-image" src="data:image/png;base64,' + png + '" alt="' + format + ' 数据切片">' + header +
        '<details><summary>切片左上角数值</summary><table><thead><tr><th scope="col">索引</th>' +
        values[0].map((_value, index) => '<th scope="col">' + index + '</th>').join('') + '</tr></thead><tbody>' +
        values.map((row, index) => '<tr><th scope="row">' + index + '</th>' +
          row.map(value => '<td>' + escape(value) + '</td>').join('') + '</tr>').join('') + '</tbody></table></details>';
    result = '<p>' + format + '-' + version + ' · ' + shape.join(' × ') + ' · ' + escape(dtype) + (complex ? ' · 复数幅值' : '') + '</p>' +
      view + mode + (volume ? '' : directions + steps) + time + (ras && !volume ? '<p>' + directionText[plane] + '</p>' : '') +
      resampling + plot + (volume ? header : '');
  }
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><title>' + escape(name) +
    '</title><main class="markdown-preview">' + result + '</main></html>';
}

export async function readArrayPreview(file, { array = 0, plane = 0, row = 0, column = 0, signal } = {}) {
  if (![array, plane, row, column].every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error('数组或切片位置无效。');
  }
  if (active >= 3) throw new Error('当前有三个科学图像文件正在读取，请稍后重试。');
  active++;
  try {
    return await documentJob(new URL('./arrays/array-preview-worker.mjs', import.meta.url), file.data, { archive: /\.npz$/i.test(file.name), array, plane, row, column },
      { timeout: 20_000, memory: 128, signal, label: 'NumPy 文件读取' });
  } finally { active--; }
}

export function arrayPage(name, content, error) {
  const units = content?.names.length > 1 ? '<nav class="fits-navigation" aria-label="归档数组">' + content.names.map((name, index) =>
    index === content.array ? '<strong>' + escape(name) + '</strong>' : '<a href="?array=' + index + '">' + escape(name) + '</a>').join('') + '</nav>' : '';
  let result;
  if (error || content.arrayError) result = units + '<p role="status">' + escape(error || content.arrayError) + '</p>';
  else {
    const { names, array, descriptor, shape, fortran, empty, width, height, plane, planes, planeIndices, row, column, rows, png } = content;
    const title = (names[array] ? escape(names[array]) + ' · ' : '') + escape(descriptor) + ' · ' +
      (shape.length ? shape.join(' × ') : '标量') + ' · ' + (fortran ? '列主序' : '行主序');
    result = units + '<p>' + title + '</p>';
    if (empty) result += '<p>空数组。</p>';
    else {
      const link = (label, changes) => '<a href="?' + escape(new URLSearchParams({ array, plane, row, column, ...changes })) + '">' + label + '</a>';
      if (planes > 1) {
        result += '<nav class="fits-navigation" aria-label="数组切片">' +
          (plane > 0 ? link('上一层', { plane: plane - 1 }) : '') +
          '<span>图层 ' + (plane + 1) + ' / ' + planes + ' · [' + planeIndices.join(', ') + ']</span>' +
          (plane + 1 < planes ? link('下一层', { plane: plane + 1 }) : '') + '</nav>';
      }
      if (png) result += '<img class="fits-image" src="data:image/png;base64,' + png + '" alt="' +
        (shape.length === 1 ? '数组数值曲线' : '数组灰度图') + '">';
      const directions = [
        row > 0 ? link('前一组行', { row: Math.max(0, row - 16) }) : '',
        row + rows.length < height ? link('后一组行', { row: row + rows.length }) : '',
        column > 0 ? link('前一组列', { column: Math.max(0, column - 16) }) : '',
        column + rows[0].length < width ? link('后一组列', { column: column + rows[0].length }) : '',
      ].filter(Boolean);
      if (directions.length) result += '<nav class="fits-navigation" aria-label="数值分页">' + directions.join('') + '</nav>';
      result += '<div class="spreadsheet-table"><table><caption>数组数值</caption><thead><tr><th scope="col">索引</th>' +
        rows[0].map((_item, index) => '<th scope="col">' + (column + index) + '</th>').join('') + '</tr></thead><tbody>' +
        rows.map((values, index) => '<tr><th scope="row">' + (row + index) + '</th>' +
          values.map(value => '<td>' + escape(value) + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>';
    }
  }
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><title>' + escape(name) +
    '</title><main class="markdown-preview">' + result + '</main></html>';
}

export async function readMesh(file, signal, textureOptions = {}) {
  if (active >= 3) throw new Error('当前有三个科学图像文件正在读取，请稍后重试。');
  active++;
  try {
    const { references, ...result } = await documentJob(new URL('./models/mesh-preview-worker.mjs', import.meta.url), file.data, { extension: file.name.split('.').at(-1).toLowerCase() },
      { timeout: 20_000, memory: 160, signal, label: '三维文件读取' });
    if (!references?.length) return result;
    const { textures, hasExternal } = await colladaTextures(file, references, { ...textureOptions, signal });
    return { ...result, textures, ...(hasExternal && { externalTextures: textureOptions.external === true }) };
  } finally { active--; }
}

export function meshPage(name, content, error) {
  const textureAction = content?.externalTextures === true ? '<a href="?">关闭外部纹理</a>' :
    content?.externalTextures === false ? '<a href="?textures=external">加载外部纹理</a>' : '';
  const result = error ? '<p role="status">' + escape(error) + '</p>' :
    '<div class="fits-navigation"><button type="button" id="mesh-reset">重置视角</button>' +
    '<button type="button" id="mesh-spin" aria-pressed="false">自动旋转</button>' + textureAction + '</div>' +
    '<p id="mesh-status" role="status">正在加载三维视图…</p><div id="mesh-stage" class="mesh-stage"></div>' +
    '<template id="mesh-data">' + JSON.stringify(content).replaceAll('<', '\\u003c').replaceAll('&', '\\u0026') +
    '</template><script type="importmap">' + meshImports + '</script>' +
    '<script type="module" src="/mesh-assets/preview.js"></script>';
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><title>' + escape(name) +
    '</title><main class="markdown-preview">' + result + '</main></html>';
}

export async function readTiff(file, { page = 1, signal } = {}) {
  if (!Number.isSafeInteger(page) || page < 1 || page > 128) throw new Error('TIFF 页码无效。');
  if (active >= 3) throw new Error('当前有三个科学图像文件正在读取，请稍后重试。');
  active++;
  try {
    return await documentJob(new URL('./tiff-preview-worker.mjs', import.meta.url), file.data, { page },
      { timeout: 20_000, memory: 128, signal, label: 'TIFF 文件读取' });
  } finally { active--; }
}

export function tiffPage(name, content, error) {
  let result;
  if (error) result = '<p role="status">' + escape(error) + '</p>';
  else {
    const { page, pages, width, height, depth, channels, png, probe } = content;
    const nav = pages > 1 ? '<nav class="fits-navigation" aria-label="TIFF 页码">' +
      (page > 1 ? '<a href="?page=' + (page - 1) + '">上一页</a>' : '') +
      '<span>第 ' + page + ' 页，共 ' + pages + ' 页</span>' +
      (page < pages ? '<a href="?page=' + (page + 1) + '">下一页</a>' : '') + '</nav>' : '';
    result = nav + '<p>' + width + ' × ' + height + ' · ' + depth + ' 位 · ' + channels + ' 通道</p>' +
      '<div class="fits-navigation"><label>缩放 <select id="tiff-zoom"><option value="fit">适合窗口</option>' +
      '<option value="1">1×</option><option value="2">2×</option><option value="4">4×</option></select></label>' +
      '<output id="tiff-pixel" aria-label="像素坐标及数值" aria-live="off"></output></div>' +
      '<div class="tiff-viewport"><img id="tiff-image" class="tiff-image" alt="TIFF 图像" data-width="' + width + '" data-height="' + height +
      '" src="data:image/png;base64,' + png + '"></div>' +
      (probe ? '<template id="tiff-samples" data-types="' + escape(probe.types) + '">' + probe.samples + '</template>' : '') +
      '<script src="/tiff-preview.js" defer></script>';
  }
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><title>' + escape(name) +
    '</title><main class="markdown-preview">' + result + '</main></html>';
}

export async function readVolume(file, { hdu, plane = 0, row = 0, column = 0, mode, signal } = {}) {
  const mrc = mrcFile.test(file.name);
  const format = mrc ? 'MRC' : 'FITS';
  if ((hdu !== undefined && (!Number.isSafeInteger(hdu) || hdu < 0 || hdu >= 64)) || !Number.isSafeInteger(plane) || plane < 0) {
    throw new Error(format + ' 数据单元或图像层编号无效。');
  }
  if (mrc && hdu > 0) throw new Error('MRC 文件通过图像层编号切换。');
  if (![row, column].every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error('FITS 表格位置无效。');
  }
  if (active >= 3) throw new Error('当前有三个科学图像文件正在读取，请稍后重试。');
  active++;
  try {
    return await documentJob(new URL(mrc ? './volumes/mrc-preview-worker.mjs' : './volumes/fits-preview-worker.mjs', import.meta.url), file.data, { hdu, plane, row, column, mode },
      { timeout: 20_000, memory: 128, signal, label: format + ' 文件读取' });
  } finally { active--; }
}

function fitsTableMarkup(id, table) {
  const { columns, rows, row, column, rowCount, columnCount, rowsPerPage, columnsPerPage } = table;
  if (!rowCount || !columnCount) return '<p>空表格。</p>';
  const link = (label, changes) => '<a href="?' +
    escape(new URLSearchParams({ hdu: id, row, column, ...changes })) + '">' + label + '</a>';
  const navigation = [
    row > 0 ? link('前一组行', { row: Math.max(0, row - rowsPerPage) }) : '',
    row + rows.length < rowCount ? link('后一组行', { row: row + rows.length }) : '',
    column > 0 ? link('前一组列', { column: Math.max(0, column - columnsPerPage) }) : '',
    column + columns.length < columnCount ? link('后一组列', { column: column + columns.length }) : '',
  ].filter(Boolean);
  const fields = columns.map(({ name, unit }) =>
    '<th scope="col">' + escape(name) + (unit ? ' (' + escape(unit) + ')' : '') + '</th>').join('');
  const records = rows.map((values, index) => '<tr><th scope="row">' + (row + index + 1) + '</th>' +
    values.map(value => '<td>' + escape(value) + '</td>').join('') + '</tr>').join('');
  return (navigation.length ? '<nav class="fits-navigation" aria-label="表格分页">' + navigation.join('') + '</nav>' : '') +
    '<div class="spreadsheet-table"><table><caption>FITS 表格 · ' + rowCount + ' 行 · ' + columnCount +
    ' 列</caption><thead><tr><th scope="col">行</th>' + fields + '</tr></thead><tbody>' + records + '</tbody></table></div>';
}

export function volumePage(name, content, error) {
  const format = mrcFile.test(name) ? 'MRC' : 'FITS';
  let result;
  if (error) result = '<p role="status">' + escape(error) + '</p>';
  else {
    const unitLinks = content.units.map(unit => {
      const name = 'HDU ' + unit.id + ' · ' + escape(unit.name);
      return unit.id === content.id ? '<strong>' + name + '</strong>' : '<a href="?hdu=' + unit.id + '">' + name + '</a>';
    });
    const selected = content.units.find(unit => unit.id === content.id);
    const dimensions = selected.axes.length && !content.table ? selected.axes.join(' × ') + ' · ' : '';
    let controls = '';
    if (content.planes > 1) {
      const link = (index, label) => '<a href="?hdu=' + content.id + '&amp;plane=' + index + '">' + label + '</a>';
      controls = '<nav class="fits-navigation" aria-label="图像层">' +
        (content.plane > 0 ? link(content.plane - 1, '上一层') : '') +
        '<span>图像层 ' + (content.plane + 1) + ' / ' + content.planes + '</span>' +
        (content.plane + 1 < content.planes ? link(content.plane + 1, '下一层') : '') + '</nav>';
    }
    const units = format === 'FITS' ? '<nav class="fits-navigation" aria-label="数据单元">' + unitLinks.join('') + '</nav>' : '';
    const kind = content.table ? selected.type : content.encoding ?? 'BITPIX ' + content.bits;
    const preview = content.table ? fitsTableMarkup(content.id, content.table) :
      content.png ? '<img class="fits-image" alt="' + format + ' 灰度图" src="data:image/png;base64,' + content.png + '">' : '<p>此数据单元可查看文件头。</p>';
    result = units + '<p>' + dimensions + kind + (content.complex ? ' · 复数幅值' : '') + '</p>' + controls + preview +
      '<details><summary>查看 ' + format + ' 文件头</summary><pre>' + escape(content.cards.join('\n')) + '</pre></details>';
  }
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><title>' + escape(name) +
    '</title><main class="markdown-preview">' + result + '</main></html>';
}
