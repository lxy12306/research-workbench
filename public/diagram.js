const status = document.getElementById('diagram-status');
const source = document.getElementById('diagram-source');

async function showDiagram() {
  try {
    const mermaid = window.mermaid;
    mermaid.initialize({
      startOnLoad: false, securityLevel: 'strict', htmlLabels: false,
      maxTextSize: 20_000, maxEdges: 250, suppressErrorRendering: true,
      secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'suppressErrorRendering', 'htmlLabels', 'themeCSS'],
    });
    const { svg } = await mermaid.render('workbench-figure', source.textContent);
    const figure = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
    if (figure.localName !== 'svg') throw new Error('无有效图像');
    figure.querySelectorAll('script, iframe, foreignObject, a, image').forEach(node => node.remove());
    status.replaceWith(document.importNode(figure, true));
  } catch {
    status.textContent = '无法渲染 Mermaid 图。请检查语法与图的大小。';
  }
}

void showDiagram();
