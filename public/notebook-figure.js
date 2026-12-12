const graph = document.getElementById('notebook-figure');
const image = document.getElementById('figure-fallback');
let closed = false;
document.addEventListener('click', event => {
  const link = event.target.closest?.('a');
  const href = link?.getAttribute('href') ?? link?.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
  if (href != null && !(link.hasAttribute('download') && /^(?:data:image\/|blob:)/i.test(href))) event.preventDefault();
}, true);
window.addEventListener('pagehide', () => {
  closed = true;
  window.Plotly?.purge(graph);
}, { once: true });

async function draw() {
  try {
    const figure = JSON.parse(document.getElementById('figure-data').content.textContent);
    const layout = { ...figure.layout };
    if (layout.width > window.innerWidth) delete layout.width;
    if (layout.height > window.innerHeight) delete layout.height;
    await window.Plotly.newPlot(graph, { ...figure, layout, config: { ...figure.config, responsive: true,
      displaylogo: false, showSendToCloud: false, showEditInChartStudio: false, showLink: false } });
    if (closed) window.Plotly.purge(graph);
    else if (image) image.hidden = true;
  } catch {
    graph.hidden = true;
    if (!image) document.getElementById('figure-error').hidden = false;
  }
}

void draw();
