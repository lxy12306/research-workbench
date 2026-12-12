import { getDocument, GlobalWorkerOptions } from '/pdf.mjs';

GlobalWorkerOptions.workerSrc = '/pdf.worker.mjs';

async function sourceHash(text) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export function syncedPdf(url, mapping, source, nodes, report) {
  const { canvas, status, prev, next, jump, linked, selector, snapshot } = nodes;
  const documents = mapping.documents ?? [];
  selector.replaceChildren(new Option(mapping.draft || '主稿', '0'),
    ...documents.map((item, index) => new Option(item.path, String(index + 1))));
  linked.hidden = !documents.length;
  snapshot.hidden = true;
  const loading = getDocument({ url, isEvalSupported: false, useWasm: false, useSystemFonts: true });
  let pageNumber = 1;
  let viewport;
  let render;
  let request = 0;
  let closed = false;

  function selectDocument(index) {
    selector.value = String(index);
    snapshot.hidden = index === 0;
    snapshot.value = documents[index - 1]?.text ?? '';
    return index ? snapshot : source;
  }
  selector.onchange = () => selectDocument(Number(selector.value));

  async function show(number, point) {
    const drawing = ++request;
    const pdf = await loading.promise;
    if (closed || drawing !== request) return;
    const page = await pdf.getPage(number);
    if (closed || drawing !== request) return;
    if (render) {
      render.cancel();
      await render.promise.catch(() => {});
    }
    if (closed || drawing !== request) return;
    pageNumber = number;
    viewport = page.getViewport({ scale: 1.25 });
    delete canvas.dataset.line;
    delete canvas.dataset.document;
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    canvas.dataset.page = number;
    status.textContent = number + ' / ' + pdf.numPages;
    prev.disabled = number === 1;
    next.disabled = number === pdf.numPages;
    const drawingTask = page.render({ canvas, viewport });
    render = drawingTask;
    try {
      await drawingTask.promise;
      if (closed || drawing !== request || !point) return;
      const [x1, y] = viewport.convertToViewportPoint(point[2], viewport.viewBox[3] - point[3]);
      const [x2] = viewport.convertToViewportPoint(point[4], viewport.viewBox[3] - point[3]);
      const context = canvas.getContext('2d');
      context.fillStyle = 'rgba(243, 205, 93, 0.36)';
      context.fillRect(x1 - 5, y - 13, Math.max(18, x2 - x1 + 10), 18);
      canvas.dataset.line = point[1];
      canvas.dataset.document = documents[(point[5] ?? 0) - 1]?.path || '';
      const visible = canvas.getBoundingClientRect();
      const targetY = visible.top + y / viewport.height * visible.height;
      if (targetY < 100 || targetY > window.innerHeight - 80) {
        window.scrollTo({ top: window.scrollY + targetY - window.innerHeight * 0.4 });
      }
    }
    catch (error) { if (error.name !== 'RenderingCancelledException') throw error; }
    finally { if (render === drawingTask) render = null; }
  }

  async function checkSource() {
    if (!crypto.subtle || await sourceHash(source.value) !== mapping.sourceHash) {
      throw new Error('源码已改动，请重新编译后定位。');
    }
  }

  const run = operation => async event => {
    try { await operation(event); }
    catch (error) { if (!closed) report(error.message); }
  };
  prev.onclick = run(() => show(pageNumber - 1));
  next.onclick = run(() => show(pageNumber + 1));
  jump.onclick = run(async () => {
    const active = Number(selector.value);
    if (!active) await checkSource();
    if (closed) return;
    const current = active ? snapshot : source;
    const line = current.value.slice(0, current.selectionStart).split('\n').length;
    const point = mapping.points.reduce((best, item) => {
      if ((item[5] ?? 0) !== active) return best;
      const delta = Math.abs(item[1] - line);
      return delta < best.distance ? { item, distance: delta } : best;
    }, { distance: Infinity }).item;
    if (point) await show(point[0], point);
  });
  canvas.onclick = run(async event => {
    if (!viewport) return;
    const box = canvas.getBoundingClientRect();
    const [x, y] = viewport.convertToPdfPoint((event.clientX - box.left) / box.width * viewport.width,
      (event.clientY - box.top) / box.height * viewport.height);
    const pageY = viewport.viewBox[3] - y;
    const point = mapping.points.reduce((best, item) => {
      if (item[0] !== pageNumber) return best;
      const horizontal = Math.max(item[2] - x, x - item[4], 0);
      const distance = Math.abs(pageY - item[3]) + horizontal * 0.08;
      return distance < best.distance ? { item, distance } : best;
    }, { distance: Infinity }).item;
    if (!point) return;
    const index = point[5] ?? 0;
    if (!index) await checkSource();
    if (closed) return;
    const target = selectDocument(index);
    const lines = target.value.split('\n');
    const first = lines.slice(0, point[1] - 1).join('\n').length + (point[1] > 1 ? 1 : 0);
    target.focus({ preventScroll: true });
    target.setSelectionRange(first, first + lines[point[1] - 1].length);
    target.scrollTop = Math.max(0, (point[1] - 4) * 21);
  });
  return {
    ready: show(1),
    close() {
      closed = true;
      render?.cancel();
      for (const element of [prev, next, jump, canvas]) element.onclick = null;
      selector.onchange = null;
      linked.hidden = true;
      void loading.destroy().catch(() => {});
    },
  };
}
