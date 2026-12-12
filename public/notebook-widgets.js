const widgetFrames = [...document.querySelectorAll('iframe[data-notebook-widget]')];
const values = new Map();
const traits = new Set(['value', 'index', 'selected_index']);
const modelId = /^[0-9a-zA-Z_-]{1,80}$/;
const session = document.getElementById('widget-session');
const save = document.getElementById('widget-save');
const status = document.getElementById('widget-status');
const frameModels = new Map();
let tasks = Promise.resolve();
let latest = 0;

function publish(record, source) {
  if (!values.has(record.model)) values.set(record.model, new Map());
  values.get(record.model).set(record.trait, record);
  for (const frame of widgetFrames) {
    if (frame !== source && frameModels.get(frame)?.has(record.model)) frame.contentWindow?.postMessage(record, '*');
  }
}

async function post(body) {
  const response = await fetch(session.dataset.url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: session.dataset.session, ...body }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Notebook 控件操作失败。');
  return result;
}

function run(action) {
  save.disabled = true;
  const turn = ++latest;
  tasks = tasks.then(() => action(turn)).catch(error => { status.textContent = error.message; }).finally(() => {
    if (turn === latest) save.disabled = false;
  });
}

window.addEventListener('message', event => {
  if (event.origin !== 'null' || !event.data?.notebookWidget) return;
  const frame = widgetFrames.find(item => item.contentWindow === event.source);
  if (!frame) return;
  const message = event.data;
  if (Number.isSafeInteger(message.height)) {
    frame.style.height = Math.max(42, Math.min(message.height, 520)) + 'px';
  }
  if (Array.isArray(message.ready) && message.ready.length <= 240) {
    const ready = new Set(message.ready.filter(model => typeof model === 'string' && modelId.test(model)));
    frameModels.set(frame, ready);
    for (const model of ready) {
      for (const record of values.get(model)?.values() ?? []) event.source.postMessage(record, '*');
    }
    return;
  }
  if (!frameModels.get(frame)?.has(message.model)) return;
  const change = message.event === 'click' ? { model: message.model, event: 'click' }
    : { model: message.model, trait: message.trait, value: message.value };
  if (change.trait) {
    const encoded = JSON.stringify(change.value);
    if (!traits.has(change.trait) || !encoded || encoded.length > 16_000) return;
    publish({ ...change, notebookWidget: true }, frame);
  }
  if (!session || !frame.hasAttribute('data-widget-live')) return;
  run(async turn => {
    const result = await post({ action: 'widget', operation: crypto.randomUUID(), ...change });
    if (turn !== latest) return;
    for (const [model, record] of Object.entries(result.widgets.state)) {
      const outputs = record.model_name === 'OutputModel' ? ['outputs'] : [];
      for (const trait of [...traits, ...outputs]) {
        if (Object.hasOwn(record.state, trait)) publish({ notebookWidget: true, model, trait, value: record.state[trait] });
      }
    }
    status.textContent = result.error || '内核已更新。';
  });
});

save?.addEventListener('click', () => run(async () => {
  const file = await post({ action: 'savewidgets' });
  status.textContent = '控件状态已保存。';
  window.parent.postMessage({ notebookWidgetSaved: file.id }, location.origin);
}));
