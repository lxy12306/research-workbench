import { readFile } from 'node:fs/promises';
import { applicationUrl } from '../shared/paths.mjs';

const staticFiles = {
  '/': ['./public/index.html', 'text/html'],
  '/style.css': ['./public/style.css', 'text/css'],
  '/app.js': ['./public/app.js', 'text/javascript'],
  '/regions.js': ['./public/regions.js', 'text/javascript'],
  '/passkey-browser.js': ['./node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js', 'text/javascript'],
  '/chart.js': ['./public/chart.js', 'text/javascript'],
  '/latex-sync.js': ['./public/latex-sync.js', 'text/javascript'],
  '/native-sync.js': ['./public/native-sync.js', 'text/javascript'],
  '/terminal.js': ['./public/terminal.js', 'text/javascript'],
  '/xterm.mjs': ['./node_modules/@xterm/xterm/lib/xterm.mjs', 'text/javascript'],
  '/xterm-fit.mjs': ['./node_modules/@xterm/addon-fit/lib/addon-fit.mjs', 'text/javascript'],
  '/xterm.css': ['./node_modules/@xterm/xterm/css/xterm.css', 'text/css'],
  '/pdf.mjs': ['./node_modules/pdfjs-dist/build/pdf.mjs', 'text/javascript'],
  '/pdf.worker.mjs': ['./node_modules/pdfjs-dist/build/pdf.worker.mjs', 'text/javascript'],
  '/mermaid.bundle.js': ['./node_modules/mermaid/dist/mermaid.min.js', 'text/javascript'],
  '/diagram.js': ['./public/diagram.js', 'text/javascript'],
  '/notebook-plotly.js': ['./node_modules/plotly.js-strict-dist-min/plotly-strict.min.js', 'text/javascript'],
  '/notebook-figure.js': ['./public/notebook-figure.js', 'text/javascript'],
  '/notebook-widget.js': ['./public/notebook-widget.js', 'text/javascript'],
  '/notebook-widgets.js': ['./public/notebook-widgets.js', 'text/javascript'],
  '/tiff-preview.js': ['./public/tiff-preview.js', 'text/javascript'],
};
const meshModules = {
  '/mesh-assets/preview.js': './public/mesh-preview.js',
  '/mesh-assets/3mf-volume-preview.js': './public/3mf-volume-preview.js',
  '/mesh-assets/three-mesh-bvh.js': './node_modules/three-mesh-bvh/build/index.module.js',
  '/mesh-assets/3mf-layer-preview.js': './public/3mf-layer-preview.js',
  '/mesh-assets/volume.js': './public/voxel-preview.js',
  '/mesh-assets/three.module.js': './node_modules/three/build/three.module.js',
  '/mesh-assets/three.core.js': './node_modules/three/build/three.core.js',
  '/mesh-assets/OrbitControls.js': './node_modules/three/examples/jsm/controls/OrbitControls.js',
  '/mesh-assets/loaders/GLTFLoader.js': './node_modules/three/examples/jsm/loaders/GLTFLoader.js',
  '/mesh-assets/loaders/ColladaLoader.js': './node_modules/three/examples/jsm/loaders/ColladaLoader.js',
  '/mesh-assets/loaders/collada/ColladaParser.js': './node_modules/three/examples/jsm/loaders/collada/ColladaParser.js',
  '/mesh-assets/loaders/collada/ColladaComposer.js': './node_modules/three/examples/jsm/loaders/collada/ColladaComposer.js',
  '/mesh-assets/loaders/TGALoader.js': './node_modules/three/examples/jsm/loaders/TGALoader.js',
  '/mesh-assets/loaders/3MFLoader.js': './node_modules/three/examples/jsm/loaders/3MFLoader.js',
  '/mesh-assets/libs/fflate.module.js': './node_modules/three/examples/jsm/libs/fflate.module.js',
  '/mesh-assets/utils/BufferGeometryUtils.js': './node_modules/three/examples/jsm/utils/BufferGeometryUtils.js',
  '/mesh-assets/utils/SkeletonUtils.js': './node_modules/three/examples/jsm/utils/SkeletonUtils.js',
};

export function isMeshAsset(req) {
  return req.method === 'GET' && Object.hasOwn(meshModules, req.url);
}

export async function serveStaticAsset(req, res, path, meshModule) {
  if (meshModule) {
    const file = await readFile(new URL(meshModules[req.url], applicationUrl));
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Access-Control-Allow-Origin': 'null' });
    res.end(file);
    return true;
  }
  if (Object.hasOwn(staticFiles, path) && req.method === 'GET') {
    const [name, contentType] = staticFiles[path];
    const file = await readFile(new URL(name, applicationUrl));
    res.writeHead(200, { 'Content-Type': `${contentType}; charset=utf-8` });
    res.end(file);
    return true;
  }
  return false;
}
