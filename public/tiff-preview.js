const image = document.getElementById('tiff-image');
const zoom = document.getElementById('tiff-zoom');
const pixel = document.getElementById('tiff-pixel');
const sampleData = document.getElementById('tiff-samples');
const kinds = { Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array, Float32Array, Float64Array };
let sampleAt;

async function readSamples() {
  await image.decode();
  const width = image.naturalWidth;
  const height = image.naturalHeight;
  if (!sampleData) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(image, 0, 0);
    sampleAt = (x, y) => context.getImageData(x, y, 1, 1).data.slice(0, 3);
    return;
  }
  const encoded = sampleData.content.textContent;
  const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(encoded) : Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  const buffer = await new Response(stream).arrayBuffer();
  const decoded = [];
  let offset = 0;
  for (const name of sampleData.dataset.types.split(' ')) {
    const Type = kinds[name];
    const end = offset + width * height * Type.BYTES_PER_ELEMENT;
    decoded.push(new Type(buffer.slice(offset, end)));
    offset = end;
  }
  sampleAt = (x, y) => decoded.map(channel => channel[y * width + x]);
}

function updateZoom() {
  if (zoom.value === 'fit') {
    delete image.dataset.zoom;
    image.removeAttribute('width');
  } else {
    image.dataset.zoom = zoom.value;
    image.width = Math.round(image.naturalWidth * Number(zoom.value));
  }
}

zoom.addEventListener('change', updateZoom);
image.addEventListener('load', updateZoom);
image.addEventListener('pointermove', event => {
  if (!sampleAt) return;
  const box = image.getBoundingClientRect();
  const width = image.naturalWidth;
  const height = image.naturalHeight;
  const x = Math.min(width - 1, Math.max(0, Math.floor((event.clientX - box.left) / box.width * width)));
  const y = Math.min(height - 1, Math.max(0, Math.floor((event.clientY - box.top) / box.height * height)));
  const sourceX = Math.floor((x + 0.5) * Number(image.dataset.width) / width);
  const sourceY = Math.floor((y + 0.5) * Number(image.dataset.height) / height);
  const sample = Array.from(sampleAt(x, y), value => Number.isInteger(value) || !Number.isFinite(value) ? String(value) : value.toPrecision(6));
  pixel.value = 'x ' + sourceX + ' · y ' + sourceY + ' · ' + sample.join('、');
});
image.addEventListener('pointerleave', () => { pixel.value = ''; });
void readSamples().catch(() => { pixel.value = '当前浏览器无法读取像素数值。'; });
