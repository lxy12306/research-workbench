import { notebookFigureBudget, notebookRichOutputBudget } from './notebook-figure.mjs';
import { notebookInputName, notebookResultName, notebookPlotlyPython } from './notebook-run.mjs';
import { notebookImageBudget, notebookImageLimit, notebookImageTypes } from './notebook-image.mjs';
import { notebookWidgetStateLimit, notebookWidgetStateMime, notebookWidgetViewMime } from './notebook-widgets.mjs';

const jupyterSupport = String.raw`
import copy
import json
import os
import re
import tempfile
from pathlib import Path

try:
    import nbformat
    from jupyter_client.kernelspec import NoSuchKernel
    from nbclient import NotebookClient
    from nbclient.exceptions import CellExecutionError, CellTimeoutError, DeadKernelError
except ImportError as error:
    raise SystemExit('Jupyter runner requires NBClient and Jupyter Client in the selected image: ' + str(error))

work = Path('/work')
images = ${JSON.stringify(notebookImageTypes)}
base64_characters = re.compile(r'[A-Za-z0-9+/]+={0,2}')
widget_id = re.compile(r'[0-9A-Za-z_-]{1,80}')
widget_view_mime = '${notebookWidgetViewMime}'
widget_state_mime = '${notebookWidgetStateMime}'
widget_size_limit = ${notebookWidgetStateLimit}
${notebookPlotlyPython}

def limited(value, length):
    return value[:length] if isinstance(value, str) else ''

def error_output(ename, evalue, traceback):
    parts = []
    remaining = 6500
    for line in traceback:
        if remaining <= 0:
            break
        part = limited(line, remaining)
        parts.append(part)
        remaining -= len(part)
    return {'output_type': 'error', 'ename': limited(ename, 160), 'evalue': limited(evalue, 600), 'traceback': parts}

class OutputBudget:
    def __init__(self):
        self.remaining_text = 180_000
        self.remaining_image = ${notebookImageBudget}
        self.remaining_figure = ${notebookFigureBudget}
        self.remaining_rich = ${notebookRichOutputBudget}
        self.truncated_cells = set()

    def text(self, value, index):
        visible = limited(value, self.remaining_text)
        self.remaining_text -= len(visible)
        if isinstance(value, str) and len(value) > len(visible):
            self.truncated_cells.add(index)
        return visible

    def mime_bundle(self, content, index):
        output, metadata = {}, {}
        source = content.get('data', {})
        old_metadata = content.get('metadata', {})
        if 'text/plain' in source:
            text = self.text(source['text/plain'], index)
            if text:
                output['text/plain'] = text
        for mime in images:
            if mime not in source:
                continue
            payload = source[mime]
            if not (isinstance(payload, str) and len(payload) <= min(self.remaining_image, ${notebookImageLimit}, self.remaining_rich)
                    and base64_characters.fullmatch(payload)):
                self.truncated_cells.add(index)
                continue
            self.remaining_image -= len(payload)
            self.remaining_rich -= len(payload)
            output[mime] = payload
            details = old_metadata.get(mime)
            dimensions = {key: value for key, value in details.items()
                          if key in {'width', 'height'} and type(value) is int and 0 < value <= 4096} if isinstance(details, dict) else {}
            if dimensions:
                metadata[mime] = dimensions
        if figure_mime in source:
            chart = source[figure_mime]
            length = figure_length(chart, min(self.remaining_figure, self.remaining_rich))
            if length:
                self.remaining_figure -= length
                self.remaining_rich -= length
                output[figure_mime] = chart
            else:
                self.truncated_cells.add(index)
        view = source.get(widget_view_mime)
        if (isinstance(view, dict) and view.get('version_major') == 2 and
                type(view.get('version_minor')) is int and view['version_minor'] >= 0 and
                isinstance(view.get('model_id'), str) and widget_id.fullmatch(view['model_id'])):
            output[widget_view_mime] = {name: view[name] for name in ('version_major', 'version_minor', 'model_id')}
        content['data'], content['metadata'] = output, metadata

class BoundedNotebookClient(NotebookClient):
    def __init__(self, notebook, **kwargs):
        super().__init__(notebook, **kwargs)
        self.budget = OutputBudget()
        self.widget_sizes = {}
        self.widgets_total = 0

    def track_widget(self, msg, cell, index):
        kind, content = msg['msg_type'], msg['content']
        model = content.get('comm_id')
        if not isinstance(model, str) or not widget_id.fullmatch(model):
            return
        if kind == 'comm_close':
            self.widgets_total -= self.widget_sizes.pop(model, 0)
            self.widget_state.pop(model, None)
            self.widget_buffers.pop(model, None)
            self.comm_objects.pop(model, None)
            return
        opened = kind == 'comm_open' and content.get('target_name') == 'jupyter.widget'
        if not (opened or (kind == 'comm_msg' and model in self.widget_sizes)):
            return
        data = content.get('data')
        if not isinstance(data, dict):
            return
        update = data.get('state', {})
        if not isinstance(update, dict):
            return
        try:
            combined = {**self.widget_state.get(model, {}), **update}
            size = len(json.dumps(combined, ensure_ascii=True, separators=(',', ':'), allow_nan=False))
        except (TypeError, ValueError, RecursionError):
            return
        buffers = msg.get('buffers', [])
        paths = data.get('buffer_paths', [])
        if (not isinstance(paths, list) or len(paths) != len(buffers) or len(paths) > 64 or
                any(not isinstance(path, list) or len(path) > 16 or
                    not all(type(key) in (str, int) and len(str(key)) <= 100 for key in path) for path in paths)):
            return
        existing = self.widget_buffers.get(model, {})
        buffer_sizes = {path: len(value['data']) for path, value in existing.items()}
        buffer_sizes.update({tuple(path): ((len(value) + 2) // 3) * 4 for path, value in zip(paths, buffers)})
        size += sum(buffer_sizes.values()) + 256 + len(buffer_sizes) * 200
        total = self.widgets_total - self.widget_sizes.get(model, 0) + size
        if total > widget_size_limit or (model not in self.widget_sizes and len(self.widget_sizes) >= 240):
            self.budget.truncated_cells.add(index)
            return
        self.widgets_total = total
        self.widget_sizes[model] = size
        self.handle_comm_msg(cell.outputs, msg, index)

    def process_message(self, msg, cell, index):
        kind, content = msg['msg_type'], msg['content']
        if kind.startswith('comm_'):
            return self.track_widget(msg, cell, index)
        if kind in {'execute_result', 'display_data', 'stream'} and len(cell.outputs) >= 40 and not self.clear_before_next_output:
            self.budget.truncated_cells.add(index)
            return None
        if kind == 'stream':
            text = self.budget.text(content.get('text', ''), index)
            if not text:
                return None
            content['text'] = text
            if cell.outputs and not self.clear_before_next_output:
                previous = cell.outputs[-1]
                if previous['output_type'] == 'stream' and previous['name'] == content['name']:
                    previous['text'] += text
                    return None
        elif kind in {'execute_result', 'display_data', 'update_display_data'}:
            transient = content.get('transient')
            if transient and len(transient.get('display_id') or '') > 200:
                content['transient'] = {}
            self.budget.mime_bundle(content, index)
        elif kind == 'error':
            content.update(error_output(content.get('ename'), content.get('evalue'), content.get('traceback', [])))
        return super().process_message(msg, cell, index)

def setup_paths(directory):
    for setting, suffix in [('JUPYTER_RUNTIME_DIR', 'runtime'), ('JUPYTER_CONFIG_DIR', 'config'),
                            ('IPYTHONDIR', 'ipython'), ('MPLCONFIGDIR', 'matplotlib')]:
        path = Path(directory) / suffix
        path.mkdir(mode=0o700)
        os.environ[setting] = str(path)

def make_client(notebook, kernel, **settings):
    os.environ.setdefault('PLOTLY_RENDERER', 'plotly_mimetype')
    return BoundedNotebookClient(notebook, kernel_name=kernel, startup_timeout=25,
                                 resources={'metadata': {'path': str(work)}},
                                 record_timing=False, store_widget_state=True, coalesce_streams=False,
                                 force_raise_errors=True, **settings)

def export_cell(cell, index, count, budget, export_budget, failure=None, keep_errors=False):
    outputs = copy.deepcopy(list(cell.outputs))
    errors = [output for output in outputs if output['output_type'] == 'error']
    outputs = [output for output in outputs if output['output_type'] != 'error']
    for output in outputs:
        kind = output['output_type']
        if kind == 'stream':
            output['text'] = export_budget.text(output['text'], index)
        if kind in {'display_data', 'execute_result'}:
            export_budget.mime_bundle(output, index)
        if kind == 'execute_result':
            output['execution_count'] = count
    truncated = index in budget.truncated_cells or index in export_budget.truncated_cells
    if truncated:
        outputs.append({'output_type': 'stream', 'name': 'stderr', 'text': '输出已达 Notebook 容量上限，部分内容已省略。\n'})
    if failure is not None:
        outputs.append(errors[-1] if errors else error_output(
            getattr(failure, 'ename', type(failure).__name__), getattr(failure, 'evalue', str(failure)), []))
    elif keep_errors and errors:
        outputs.append(errors[-1])
    return {'index': index, 'count': count, 'outputs': outputs, 'truncated': truncated}

def with_widget_state(client, output, legacy_rows=False):
    client.set_widgets_metadata()
    widgets = client.nb.metadata.get('widgets', {}).get(widget_state_mime)
    if widgets and widgets.get('state'):
        packed = json.dumps({**output, 'widgets': widgets}, ensure_ascii=True, separators=(',', ':'))
        if len(packed) <= 6000000:
            return packed
    return json.dumps(output['rows'] if legacy_rows else output, ensure_ascii=True, separators=(',', ':'))
`;

export const notebookJupyterRunner = jupyterSupport + String.raw`
payload = json.loads((work / 'data' / '${notebookInputName}').read_text(encoding='utf-8'))
program = payload['program']
notebook = nbformat.v4.new_notebook(cells=[nbformat.v4.new_code_cell(item['source']) for item in program])
started = []
def mark_attempt(cell, cell_index):
    started.append(cell_index)

with tempfile.TemporaryDirectory(prefix='yanlu-jupyter-', dir='/tmp') as directory:
    setup_paths(directory)
    client = make_client(notebook, payload['kernel'], on_cell_execute=mark_attempt)
    failure = None
    try:
        client.execute()
    except NoSuchKernel:
        raise SystemExit('Jupyter kernel is missing from the selected image: ' + payload['kernel'])
    except (CellExecutionError, CellTimeoutError, DeadKernelError) as error:
        if not started:
            raise
        failure = error

results = []
export_budget = OutputBudget()
for count, index in enumerate(started, 1):
    row = export_cell(notebook.cells[index], index, count, client.budget, export_budget, failure if index == started[-1] else None)
    row['index'] = program[index]['index']
    results.append(row)

(work / 'results' / '${notebookResultName}').write_text(with_widget_state(client, {'rows': results}, legacy_rows=True), encoding='utf-8')
`;

const kernelSocket = '/tmp/yanlu-notebook.sock';
const requestLimit = 12_800_000;

export const notebookKernelClient = String.raw`
import socket
import sys
import time

data = sys.stdin.buffer.read(${requestLimit} + 1)
if len(data) > ${requestLimit}:
    raise SystemExit('Notebook request exceeds its limit.')
with socket.socket(socket.AF_UNIX) as link:
    for attempt in range(40):
        try:
            link.connect('${kernelSocket}')
            break
        except (ConnectionRefusedError, FileNotFoundError):
            time.sleep(0.1)
    else:
        raise SystemExit('Notebook kernel container is unavailable.')
    link.sendall(data + b'\n')
    with link.makefile('rb') as incoming:
        response = incoming.readline(6200001)
        if not response or len(response) > 6200000:
            raise SystemExit('Notebook kernel returned an incomplete or oversized result.')
        sys.stdout.buffer.write(response)
`;

export const notebookKernelSupervisor = jupyterSupport + String.raw`
import base64
import socket
import time
from contextlib import ExitStack
from queue import Empty
from jupyter_core.utils import ensure_async, run_sync

def install_inputs(files):
    for item in files:
        name = item['name']
        if not name or name in {'.', '..'} or Path(name).name != name:
            raise ValueError('Invalid project input name.')
        (work / 'data' / name).write_bytes(base64.b64decode(item['data'], validate=True))

def execute_cell(request, client, counts, count):
    index = request['index']
    before = {prior: copy.deepcopy(client.nb.cells[prior].outputs) for prior in counts if prior != index}
    client.clear_display_id_mapping(index)
    cell = nbformat.v4.new_code_cell(request['source'])
    client.nb.cells[index] = cell
    client.budget = OutputBudget()
    error = None
    try:
        client.execute_cell(cell, index, execution_count=count)
    except CellExecutionError as failure:
        error = failure
    counts[index] = count
    budget = OutputBudget()
    rows = [export_cell(cell, index, count, client.budget, budget, error, keep_errors=True)]
    for prior, outputs in before.items():
        old = client.nb.cells[prior]
        if old.outputs != outputs:
            rows.append(export_cell(old, prior, counts[prior], client.budget, budget, keep_errors=True))
    return rows

async def update_widget(client, request):
    model = request['model']
    state = client.widget_state.get(model)
    if state is None:
        raise ValueError('Unknown widget model.')
    if request.get('event') == 'click':
        if state.get('_model_name') != 'ButtonModel':
            raise ValueError('Widget does not support button events.')
        data = {'method': 'custom', 'content': {'event': 'click'}}
    else:
        trait = request.get('trait')
        if trait not in {'value', 'index', 'selected_index'} or trait not in state:
            raise ValueError('Unknown widget trait.')
        data = {'method': 'update', 'state': {trait: request['value']}, 'buffer_paths': []}
    client.budget = OutputBudget()
    message = client.kc.session.msg('comm_msg', {'comm_id': model, 'data': data})
    await ensure_async(client.kc.shell_channel.send(message))
    cell = nbformat.v4.new_code_cell()
    reference = message['header']['msg_id']
    error = None
    observed_outputs = 0
    deadline = time.monotonic() + 15
    try:
        while time.monotonic() < deadline:
            try:
                incoming = await ensure_async(client.kc.get_iopub_msg(timeout=max(0.1, deadline - time.monotonic())))
            except (Empty, TimeoutError):
                break
            if incoming.get('parent_header', {}).get('msg_id') != reference:
                continue
            kind = incoming['msg_type']
            if kind.startswith('comm_'):
                client.track_widget(incoming, cell, 0)
            elif kind == 'status' and incoming['content'].get('execution_state') == 'idle':
                return error
            else:
                if kind == 'error':
                    content = incoming['content']
                    error = limited(content.get('ename'), 160) + ': ' + limited(content.get('evalue'), 500)
                if client.output_hook_stack.get(reference) and observed_outputs < 44:
                    incoming['content'].pop('transient', None)
                    client.process_message(incoming, cell, 0)
                    observed_outputs += 1
    finally:
        client.output_hook_stack.pop(reference, None)
    raise TimeoutError('Widget callback did not return an idle status.')

apply_widget = run_sync(update_widget)

os.umask(0o077)
(work / 'data').mkdir()
(work / 'results').mkdir()
with ExitStack() as stack:
    home = stack.enter_context(tempfile.TemporaryDirectory(prefix='yanlu-jupyter-', dir='/tmp'))
    setup_paths(home)
    listener = stack.enter_context(socket.socket(socket.AF_UNIX))
    listener.bind('${kernelSocket}')
    listener.listen(1)
    listener.settimeout(1)
    lifetime = time.monotonic() + 7200
    idle = time.monotonic() + 610
    client = None
    count = 0
    counts = {}
    last = None
    while time.monotonic() < min(idle, lifetime):
        try:
            peer, _ = listener.accept()
        except TimeoutError:
            continue
        with peer:
            peer.settimeout(12)
            fatal = False
            try:
                with peer.makefile('rb') as input_stream:
                    line = input_stream.readline(${requestLimit} + 2)
                if len(line) > ${requestLimit} + 1:
                    raise ValueError('Notebook request exceeds its limit.')
                request = json.loads(line)
                operation = request['operation']
                if last is not None and operation == last[0]:
                    response = last[1]
                elif request.get('action') == 'widget':
                    if client is None:
                        raise ValueError('Widget kernel is not open.')
                    failure = apply_widget(client, request)
                    output = {'operation': operation}
                    if failure:
                        output['widgetError'] = failure
                    response = with_widget_state(client, output).encode('ascii')
                    last = (operation, response)
                else:
                    if client is None:
                        install_inputs(request['files'])
                        notebook = nbformat.v4.new_notebook(cells=[nbformat.v4.new_code_cell() for _ in range(150)])
                        client = make_client(notebook, request['kernel'], timeout=request['seconds'])
                        stack.enter_context(client.setup_kernel())
                    count += 1
                    rows = execute_cell(request, client, counts, count)
                    response = with_widget_state(client, {'operation': operation, 'rows': rows}).encode('ascii')
                    if len(response) > 6200000:
                        raise ValueError('Notebook kernel output exceeds its limit.')
                    last = (operation, response)
            except (NoSuchKernel, DeadKernelError, CellTimeoutError, RuntimeError, OSError, ValueError, KeyError) as error:
                fatal = True
                response = json.dumps({'error': str(error)[:700]}, ensure_ascii=True).encode('ascii')
            try:
                peer.sendall(response + b'\n')
            except OSError:
                pass
            if fatal:
                break
            idle = time.monotonic() + 610
`;
