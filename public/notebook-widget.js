const area = document.getElementById('widget-output');
const models = new Map();
const traits = ['value', 'index', 'selected_index'];
let linking = false;

document.addEventListener('click', event => {
  const link = event.target.closest?.('a');
  const href = link?.getAttribute('href') ?? link?.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
  if (href != null) event.preventDefault();
}, true);

function send(message) {
  window.parent.postMessage({ ...message, notebookWidget: true }, '*');
}

new ResizeObserver(() => send({ height: Math.ceil(area.getBoundingClientRect().height) })).observe(area);

window.addEventListener('notebook-models', event => {
  for (const model of event.detail) {
    models.set(model.model_id, model);
    for (const trait of traits) {
      model.on('change:' + trait, (_model, value) => {
        if (linking) return;
        try {
          const encoded = JSON.stringify(value);
          if (encoded && encoded.length <= 16_000) send({ model: model.model_id, trait, value: JSON.parse(encoded) });
        } catch { /* Some locally rendered values are widget references. */ }
      });
    }
    if (model.get('_model_name') === 'ButtonModel') {
      const sendModel = model.send.bind(model);
      model.send = (content, ...args) => {
        if (content?.event === 'click') send({ model: model.model_id, event: 'click' });
        else return sendModel(content, ...args);
      };
    }
  }
  send({ ready: [...models.keys()] });
});

window.addEventListener('message', event => {
  const message = event.data;
  if (event.source !== window.parent || !message?.notebookWidget) return;
  const model = models.get(message.model);
  if (!model || (!traits.includes(message.trait) &&
      !(message.trait === 'outputs' && model.get('_model_name') === 'OutputModel'))) return;
  linking = true;
  try { model.set(message.trait, message.value); }
  finally { linking = false; }
});
