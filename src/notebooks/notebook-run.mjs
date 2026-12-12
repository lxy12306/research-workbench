import { notebookFigure, notebookFigureBudget, notebookFigureLimit, notebookFigureMime,
  notebookRichOutputBudget } from './notebook-figure.mjs';
import { notebookImage, notebookImageBudget, notebookImageLimit, notebookImageTypes } from './notebook-image.mjs';
import { notebookWidgetState, notebookWidgetView, notebookWidgetViewMime } from './notebook-widgets.mjs';

export const notebookInputName = '.yanlu-notebook-program.json';
export const notebookResultName = '.yanlu-notebook-outputs.json';

export const notebookPlotlyPython = String.raw`
figure_mime = '${notebookFigureMime}'

def figure_length(payload, remaining_figures):
    if not isinstance(payload, dict) or not isinstance(payload.get('data'), list):
        return 0
    try:
        size = len(json.dumps(payload, ensure_ascii=True, separators=(',', ':'), allow_nan=False))
    except (TypeError, ValueError, RecursionError):
        return 0
    return size if size <= min(remaining_figures, ${notebookFigureLimit}) else 0
`;

export const notebookRunner = String.raw`
import ast
import base64
import codeop
import io
import json
import os
import re
import sys
import tokenize
import traceback
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from types import ModuleType

work = Path('/work')
result_file = work / 'results' / '${notebookResultName}'
program = json.loads((work / 'data' / '${notebookInputName}').read_text(encoding='utf-8'))
scope = {'__name__': '__main__'}
compiler = codeop.Compile()
remaining = 180_000
image_remaining = ${notebookImageBudget}
image_limit = ${notebookImageLimit}
figure_remaining = ${notebookFigureBudget}
rich_remaining = ${notebookRichOutputBudget}
${notebookPlotlyPython}
formats = {'image/png': '_repr_png_', 'image/jpeg': '_repr_jpeg_'}
base64_characters = re.compile(r'[A-Za-z0-9+/]+={0,2}')

def visible_text(value):
    global remaining, truncated
    visible = value[:remaining]
    truncated |= len(visible) < len(value)
    remaining -= len(visible)
    return visible

def image_output(mime, payload, bundle, metadata):
    global image_remaining, rich_remaining, truncated
    if isinstance(payload, tuple) and len(payload) == 2:
        payload, details = payload
    else:
        details = metadata.get(mime)
    limit = min(image_remaining, image_limit, rich_remaining)
    if isinstance(payload, bytes) and ((len(payload) + 2) // 3) * 4 <= limit:
        payload = base64.b64encode(payload).decode('ascii')
    if isinstance(payload, str) and len(payload) <= limit and base64_characters.fullmatch(payload):
        bundle[mime] = payload
        image_remaining -= len(payload)
        rich_remaining -= len(payload)
        return {key: val for key, val in details.items() if key in {'width', 'height'} and type(val) is int and 0 < val <= 4096} if isinstance(details, dict) else {}
    if isinstance(payload, (bytes, str)) and payload:
        truncated = True
    return {}

def figure_png(figure):
    global truncated
    width, height = (int(inches * figure.dpi) for inches in figure.get_size_inches())
    if min(image_remaining, rich_remaining) < 128 or not (0 < width <= 4096 and 0 < height <= 4096 and width * height <= 12_000_000):
        truncated = True
        return None
    with io.BytesIO() as buffer:
        figure.savefig(buffer, format='png', dpi='figure', bbox_inches=None)
        return buffer.getvalue()

def display_output(obj, count=None, raw=False):
    global truncated, figure_remaining, rich_remaining
    if len(outputs) >= 40:
        truncated = True
        return
    method = getattr(obj, '_repr_mimebundle_', None) if not raw else None
    raw_bundle = obj if raw else method(include=['text/plain', *formats, figure_mime], exclude=None) if callable(method) else None
    source, metadata = raw_bundle if isinstance(raw_bundle, tuple) and len(raw_bundle) == 2 else (raw_bundle, {})
    source = source if isinstance(source, dict) else {}
    metadata = metadata if isinstance(metadata, dict) else {}
    bundle, image_metadata = {}, {}
    if isinstance(source.get('text/plain'), str):
        fallback = source['text/plain']
    else:
        fallback = None if raw else repr(obj)
    if fallback is not None:
        text = visible_text(fallback)
        if text:
            bundle['text/plain'] = text
    figure_type = getattr(sys.modules.get('matplotlib.figure'), 'Figure', None)
    for mime, name in formats.items():
        payload = source.get(mime)
        formatter = getattr(obj, name, None) if not raw else None
        if payload is None and not raw:
            if callable(formatter):
                payload = formatter()
            elif mime == 'image/png' and figure_type and isinstance(obj, figure_type):
                payload = figure_png(obj)
                if payload is not None:
                    obj.stale = False
        details = image_output(mime, payload, bundle, metadata)
        if details:
            image_metadata[mime] = details
    chart = source.get(figure_mime)
    plotly_figure = getattr(sys.modules.get('plotly.basedatatypes'), 'BaseFigure', None)
    if chart is None and not raw and plotly_figure and isinstance(obj, plotly_figure):
        chart = json.loads(obj.to_json())
    if chart is not None:
        length = figure_length(chart, min(figure_remaining, rich_remaining))
        if length:
            bundle[figure_mime] = chart
            figure_remaining -= length
            rich_remaining -= length
        else:
            truncated = True
    if not bundle:
        return
    output = {'output_type': 'display_data' if count is None else 'execute_result', 'data': bundle, 'metadata': image_metadata}
    if count is not None:
        output['execution_count'] = count
    outputs.append(output)

def display(*objects, raw=False):
    for obj in objects:
        display_output(obj, raw=raw)

def show_figures(*, block=None, only_changed=False):
    helpers = sys.modules.get('matplotlib._pylab_helpers')
    if helpers is None:
        return
    for manager in helpers.Gcf.get_all_fig_managers():
        figure = manager.canvas.figure
        if only_changed and not figure.stale:
            continue
        png = figure_png(figure)
        if png is not None:
            display_output({'image/png': png}, raw=True)
            figure.stale = False

def backend_attribute(name):
    if name == 'FigureCanvas':
        from matplotlib.backends.backend_agg import FigureCanvasAgg
        backend.FigureCanvas = FigureCanvasAgg
        return FigureCanvasAgg
    raise AttributeError(name)

backend = ModuleType('_yanlu_notebook_inline')
backend.__getattr__ = backend_attribute
backend.show = show_figures
sys.modules[backend.__name__] = backend
os.environ.setdefault('MPLBACKEND', 'module://' + backend.__name__)
os.environ.setdefault('MPLCONFIGDIR', '/tmp/yanlu-matplotlib')
scope['display'] = display

def suppress_echo(source):
    ignored = {tokenize.NEWLINE, tokenize.NL, tokenize.COMMENT, tokenize.INDENT, tokenize.DEDENT, tokenize.ENDMARKER}
    tokens = tokenize.generate_tokens(io.StringIO(source).readline)
    last = None
    for token in tokens:
        if token.type not in ignored:
            last = token
    return last is not None and last.type == tokenize.OP and last.string == ';'

class Stream(io.TextIOBase):
    def __init__(self, name, outputs):
        self.name = name
        self.outputs = outputs

    @property
    def encoding(self):
        return 'utf-8'

    def writable(self):
        return True

    def write(self, value):
        global remaining, truncated
        count = len(value)
        if not value:
            return count
        last = self.outputs[-1] if self.outputs else {}
        if remaining <= 0:
            truncated = True
            return count
        if last.get('name') != self.name:
            if len(self.outputs) >= 40:
                truncated = True
                return count
            last = {'output_type': 'stream', 'name': self.name, 'text': []}
            self.outputs.append(last)
        piece = visible_text(value)
        last['text'].append(piece)
        return count

results = []
for count, cell in enumerate(program, 1):
    outputs = []
    truncated = False
    failure = None
    filename = '<Notebook cell %s>' % (cell['index'] + 1)
    try:
        with redirect_stdout(Stream('stdout', outputs)), redirect_stderr(Stream('stderr', outputs)):
            module = ast.parse(cell['source'], filename)
            expression = module.body.pop().value if module.body and isinstance(module.body[-1], ast.Expr) else None
            statements = compiler(module, filename, 'exec', incomplete_input=False)
            final = compiler(ast.Expression(expression), filename, 'eval', incomplete_input=False) if expression is not None else None
            exec(statements, scope)
            if final is not None:
                value = eval(final, scope)
                if value is not None and not suppress_echo(cell['source']):
                    scope['_'] = value
                    display_output(value, count)
            show_figures(only_changed=True)
    except BaseException as error:
        frames = traceback.format_exception(type(error), error, error.__traceback__.tb_next)
        summary, stack = str(error), ''.join(frames)
        truncated |= len(summary) > 600 or len(stack) > 6500
        failure = {'output_type': 'error', 'ename': type(error).__name__[:160], 'evalue': summary[:600],
                   'traceback': stack[:6500].splitlines(keepends=True)}
    for output in outputs:
        if output['output_type'] == 'stream':
            output['text'] = ''.join(output['text'])
    if truncated:
        outputs.append({'output_type': 'stream', 'name': 'stderr', 'text': '输出已达 Notebook 容量上限，部分内容已省略。\n'})
    if failure is not None:
        outputs.append(failure)
    results.append({'index': cell['index'], 'count': count, 'outputs': outputs, 'truncated': truncated})
    if failure is not None:
        break

result_file.write_text(json.dumps(results, ensure_ascii=True, separators=(',', ':')), encoding='utf-8')
`;

export function notebookRunInput(program, kernel = '') {
  const cells = program.filter(cell => cell.source.trim());
  return { name: notebookInputName, data: Buffer.from(JSON.stringify(kernel ? { kernel, program: cells } : cells)) };
}

export function notebookRunResults(program, manifest, firstCount = 1) {
  const invalid = () => new Error('计算环境未返回有效的 Notebook 输出。');
  if (!manifest || manifest.length > 6_000_000) throw invalid();
  let results;
  try { results = JSON.parse(manifest.toString('utf8')); }
  catch { throw invalid(); }
  const widgets = Array.isArray(results) ? undefined : notebookWidgetState(results?.widgets);
  results = Array.isArray(results) ? results : results?.rows;
  const expected = program.filter(cell => cell.source.trim());
  if (!Array.isArray(results) || !results.length || results.length > expected.length) throw invalid();
  let failure;
  let imageRemaining = notebookImageBudget;
  let figureRemaining = notebookFigureBudget;
  let richRemaining = notebookRichOutputBudget;
  const validated = results.map((cell, offset) => {
    const count = offset + firstCount;
    if (failure || cell?.index !== expected[offset].index || cell.count !== count ||
      typeof cell.truncated !== 'boolean' || !Array.isArray(cell.outputs) || cell.outputs.length > 42) throw invalid();
    let discardedImage = false;
    let discardedFigure = false;
    const outputs = cell.outputs.flatMap((output, index) => {
      switch (output?.output_type) {
        case 'stream':
          if (['stdout', 'stderr'].includes(output.name) && typeof output.text === 'string') {
            return { output_type: 'stream', name: output.name, text: output.text };
          }
          break;
        case 'execute_result':
          if (output.execution_count !== count) break;
          // Both rich output types use the same MIME bundle format.
        case 'display_data': {
          if (!output.data || typeof output.data !== 'object' || Array.isArray(output.data)) break;
          const data = {};
          const metadata = {};
          if (typeof output.data['text/plain'] === 'string') data['text/plain'] = output.data['text/plain'];
          const widget = notebookWidgetView(output.data[notebookWidgetViewMime]);
          if (widget) data[notebookWidgetViewMime] = widget;
          for (const mime of notebookImageTypes) {
            if (!Object.hasOwn(output.data, mime)) continue;
            const remaining = Math.min(imageRemaining, notebookImageLimit, richRemaining);
            const image = notebookImage(mime, output.data[mime], remaining);
            if (!image || image.length > remaining) {
              discardedImage = true;
              continue;
            }
            data[mime] = image;
            imageRemaining -= image.length;
            richRemaining -= image.length;
            const dimensions = Object.fromEntries(['width', 'height'].flatMap(key => {
              const value = output.metadata?.[mime]?.[key];
              return Number.isInteger(value) && value > 0 && value <= 4096 ? [[key, value]] : [];
            }));
            if (Object.keys(dimensions).length) metadata[mime] = dimensions;
          }
          if (Object.hasOwn(output.data, notebookFigureMime)) {
            const figure = notebookFigure(output.data[notebookFigureMime], Math.min(figureRemaining, richRemaining));
            if (figure) {
              data[notebookFigureMime] = figure.figure;
              figureRemaining -= figure.bytes;
              richRemaining -= figure.bytes;
            } else discardedFigure = true;
          }
          return Object.keys(data).length ? { output_type: output.output_type, data, metadata,
            ...(output.output_type === 'execute_result' && { execution_count: count }) } : [];
        }
        case 'error':
          if (index === cell.outputs.length - 1 && offset === results.length - 1 && typeof output.ename === 'string' &&
            typeof output.evalue === 'string' && Array.isArray(output.traceback) && output.traceback.every(line => typeof line === 'string')) {
            failure = { index: cell.index, name: output.ename, value: output.evalue };
            return { output_type: 'error', ename: output.ename, evalue: output.evalue, traceback: output.traceback };
          }
          break;
      }
      throw invalid();
    });
    if (discardedImage) {
      outputs.splice(outputs.length - Number(Boolean(failure)), 0,
        { output_type: 'stream', name: 'stderr', text: '有图片格式异常或超出预览限制，已省略。\n' });
    }
    if (discardedFigure) {
      outputs.splice(outputs.length - Number(Boolean(failure)), 0,
        { output_type: 'stream', name: 'stderr', text: '有交互图格式异常或超出预览限制，已省略。\n' });
    }
    return { index: cell.index, count, outputs, truncated: cell.truncated, discardedImage };
  });
  if (!failure && results.length !== expected.length) throw invalid();
  return { results: validated, failure, widgets,
    truncatedCells: validated.filter(cell => cell.truncated).map(cell => cell.index + 1),
    discardedImageCells: validated.filter(cell => cell.discardedImage).map(cell => cell.index + 1) };
}
