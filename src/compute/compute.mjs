import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileName, requireText } from '../shared/validation.mjs';
import { parseCsv } from '../figures/csv.mjs';
import { createRemoteWorkspace } from '../workspace/remote-workspace.mjs';

const runner = String.raw`
import base64, codecs, hashlib, itertools, json, os, pathlib, signal, stat, subprocess, sys, threading, time

job = json.load(sys.stdin)
work = pathlib.Path("/work")
data = work / "data"
output = work / "results"
data.mkdir()
output.mkdir()
output_fd = None
if os.open in os.supports_dir_fd and os.scandir in os.supports_fd:
    output_fd = os.open(output, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)

def collect_results(max_files, max_bytes, previous=None):
    assets = []
    size = 0
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    try:
        directory = os.scandir(output_fd if output_fd is not None else output)
    except OSError:
        return assets, size
    with directory:
        entries = sorted(itertools.islice(directory, 8192), key=lambda entry: entry.name)
        for item in entries:
            if len(assets) >= max_files:
                break
            try:
                if not item.is_file(follow_symlinks=False):
                    continue
                path = item.name if output_fd is not None else item.path
                with os.fdopen(os.open(path, flags, dir_fd=output_fd), "rb") as stream:
                    before = os.fstat(stream.fileno())
                    if not stat.S_ISREG(before.st_mode) or size + before.st_size > max_bytes:
                        continue
                    fingerprint = (before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns)
                    known_fingerprint, known_digest = previous.get(item.name, (None, None)) if previous is not None else (None, None)
                    if fingerprint == known_fingerprint:
                        continue
                    body = stream.read(before.st_size + 1)
                    after = os.fstat(stream.fileno())
                if len(body) != before.st_size or (after.st_size, after.st_mtime_ns, after.st_ctime_ns) != fingerprint[1:]:
                    continue
                if previous is not None:
                    digest = hashlib.sha256(body).digest()
                    previous[item.name] = (fingerprint, digest)
                    if digest == known_digest:
                        continue
                assets.append({"name": item.name, "data": base64.b64encode(body).decode("ascii")})
                size += len(body)
            except OSError:
                continue
    return assets, size

for item in job["files"]:
    (data / item["name"]).write_bytes(base64.b64decode(item["data"], validate=True))
source = work / "task.py"
source.write_text(job["source"], encoding="utf-8")
process = subprocess.Popen(
    [sys.executable, "-I", "-u", str(source)], cwd=work, stdin=subprocess.DEVNULL,
    stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=os.name == "posix"
)
captures = {"stdout": bytearray(), "stderr": bytearray()}
truncated = {"stdout": False, "stderr": False}
capture_lock = threading.Lock()
def drain(pipe, name):
    capture = captures[name]
    with pipe:
        while True:
            chunk = pipe.read1(4096)
            if not chunk:
                return
            with capture_lock:
                remaining = 120000 - len(capture)
                if remaining > 0:
                    capture.extend(chunk[:remaining])
                if len(chunk) > remaining:
                    truncated[name] = True

threads = [
    threading.Thread(target=drain, args=(process.stdout, "stdout"), daemon=True),
    threading.Thread(target=drain, args=(process.stderr, "stderr"), daemon=True),
]
for thread in threads:
    thread.start()

decoders = {name: codecs.getincrementaldecoder("utf-8")("replace") for name in captures}
positions = {name: 0 for name in captures}
frames = 0
def publish_progress(final=False):
    global frames
    if frames >= 80:
        return
    update = {}
    for name, capture in captures.items():
        limit = min(24000, positions[name] + 4000)
        with capture_lock:
            piece = bytes(capture[positions[name]:limit])
            exhausted = positions[name] + len(piece) >= len(capture)
        positions[name] += len(piece)
        delta = decoders[name].decode(piece, final=final and exhausted and positions[name] < 24000)
        if delta:
            update[name] = delta
    if update:
        print(json.dumps({"event": "progress", **update}), flush=True)
        frames += 1

deadline = time.monotonic() + job["seconds"]
next_checkpoint = time.monotonic() + 1.2
checkpoints_left = 6 if job.get("checkpoints") is True else 0
observed_results = {}
while process.poll() is None and time.monotonic() < deadline:
    publish_progress()
    if checkpoints_left and time.monotonic() >= next_checkpoint:
        next_checkpoint = time.monotonic() + 1.2
        snapshot, _size = collect_results(8, 1024 * 1024, observed_results)
        if snapshot:
            print(json.dumps({"event": "checkpoint", "files": snapshot}), flush=True)
            checkpoints_left -= 1
    time.sleep(max(0, min(0.4, deadline - time.monotonic())))
timed_out = process.poll() is None
try:
    if os.name == "posix":
        os.killpg(process.pid, signal.SIGKILL)
    elif timed_out:
        process.kill()
except ProcessLookupError:
    pass
status = 124 if timed_out else process.wait()
if timed_out:
    process.wait()
for thread in threads:
    thread.join(timeout=1)
publish_progress(final=True)
def decoded_capture(name):
    decoder = codecs.getincrementaldecoder("utf-8")("replace")
    return decoder.decode(bytes(captures[name]), final=not truncated[name])

with capture_lock:
    stdout, stderr = decoded_capture("stdout"), decoded_capture("stderr")
if timed_out:
    stderr = stderr[:119967] + "\nExecution time limit reached."

try:
    assets, _size = collect_results(18, 6 * 1024 * 1024)
finally:
    if output_fd is not None:
        os.close(output_fd)
print(json.dumps({"status": status, "stdout": stdout, "stderr": stderr, "assets": assets}))
`;
const encoded = Buffer.from(runner).toString('base64');
const boot = `exec(__import__("base64").b64decode("${encoded}"))`;
const verifiedInput = `
import hashlib, io, signal, sys
def input_timeout(*_):
    raise SystemExit("Timed out receiving the job input")
signal.signal(signal.SIGALRM, input_timeout)
signal.alarm(120)
payload = sys.stdin.buffer.read(12000001)
signal.alarm(0)
if len(payload) > 12000000 or hashlib.sha256(payload).hexdigest() != sys.argv[1]:
    raise SystemExit("Incomplete job input")
sys.stdin = io.StringIO(payload.decode("utf-8"))
`;
const recoverableBoot = `exec(__import__("base64").b64decode("${Buffer.from(verifiedInput + runner).toString('base64')}"))`;
const shQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
const imagePattern = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,180}$/;
const sshAlias = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const containerId = /^[a-f0-9]{64}$/;
const jobId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const runLabel = 'org.yanlu.research.run';

function sshArguments(host, terminal = false) {
  if (typeof host.alias !== 'string' || !sshAlias.test(host.alias)) throw new Error('SSH 别名格式无效。');
  const mode = terminal ? ['-tt', '-e', 'none', '-a', '-x', '-S', 'none', '-o', 'ClearAllForwardings=yes',
    '-o', 'PermitLocalCommand=no'] : ['-T'];
  return [...(host.sshConfig ? ['-F', host.sshConfig] : []), ...mode,
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8', host.alias];
}

function hostCommand(host, command, args) {
  if (!host.alias) return [command, args];
  return ['ssh', [...sshArguments(host), [command, ...args].map(shQuote).join(' ')]];
}

export const commandFor = (host, args) => hostCommand(host, 'docker', args);

function transport(host, args, { input = '', signal, timeout = 135_000, outputLimit = 11_000_000, program = 'docker', onStdout } = {}) {
  const [command, parameters] = hostCommand(host, program, args);
  return new Promise((resolve, reject) => {
    const keep = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'PROGRAMDATA', 'USERPROFILE', 'HOME', 'LOCALAPPDATA', 'APPDATA', 'TMP', 'TEMP', 'SSH_AUTH_SOCK']);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.has(key.toUpperCase())));
    const output = [];
    const errors = [];
    let bytes = 0;
    let failure;
    const processChild = spawn(command, parameters, {
      windowsHide: true, signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
      stdio: ['pipe', 'pipe', 'pipe'], env,
    });
    processChild.once('error', error => { failure = error; });
    processChild.stdin.once('error', error => { if (error.code !== 'EPIPE') failure = error; });
    processChild.stdout.on('data', buffer => {
      bytes += buffer.length;
      if (bytes <= outputLimit) {
        output.push(buffer);
        try { onStdout?.(buffer); }
        catch (error) { failure = error; processChild.kill(); }
      } else {
        failure = new Error('计算输出超过限制。');
        processChild.kill();
      }
    });
    processChild.stderr.on('data', buffer => {
      if (errors.length < 15) errors.push(buffer.subarray(0, 1024));
    });
    processChild.once('close', status => {
      const message = Buffer.concat(errors).toString('utf8').trim().slice(0, 600) || '执行宿主返回了错误。';
      const beforeSshConnection = host.alias && status === 255 &&
        /^(?:ssh: (?:connect to host [^\r\n]+ port \d+:|could not resolve hostname [^\r\n]+:)|(?:banner exchange|kex_exchange_identification):)/i.test(message);
      if (failure?.code === 'ENOENT' || (!failure && beforeSshConnection)) {
        reject(new ComputeCommandNotDispatched(failure?.message ?? message));
      } else if (failure) reject(failure);
      else if (status !== 0) reject(new Error(message));
      else resolve(Buffer.concat(output).toString('utf8'));
    });
    processChild.stdin.end(input);
  });
}

const workLine = /^\{"event":\s*"(progress|checkpoint)",/;
export function computeText(value, length) {
  return String(value ?? '').slice(0, length).replace(/[\ud800-\udbff]$/, '').toWellFormed();
}

function checkpointFiles(entries) {
  if (!Array.isArray(entries) || entries.length > 8) throw new Error('计算检查点文件列表无效。');
  const names = new Set();
  let size = 0;
  return entries.flatMap(entry => {
    let name;
    try { name = fileName(entry?.name); } catch { return []; }
    if (names.has(name)) return [];
    if (typeof entry.data !== 'string' || entry.data.length > 1_398_104) {
      throw new Error('计算检查点文件无效。');
    }
    const data = Buffer.from(entry.data, 'base64');
    if (data.toString('base64') !== entry.data || size + data.length > 1024 * 1024) throw new Error('计算检查点数据无效。');
    names.add(name);
    size += data.length;
    return [{ name, data }];
  });
}

function progressReader(publish, checkpoints) {
  const decoder = new StringDecoder('utf8');
  let tail = '';
  let skippingLongLine = false;
  let frames = 0;
  let snapshots = 0;
  const lineLimit = checkpoints ? 1_430_000 : 50_000;
  return chunk => {
    const lines = (tail + decoder.write(chunk)).split('\n');
    tail = lines.pop();
    if (skippingLongLine && lines.length) {
      lines.shift();
      skippingLongLine = false;
    }
    if (skippingLongLine || tail.length > lineLimit) {
      tail = '';
      skippingLongLine = true;
    }
    for (const line of lines) {
      const kind = workLine.exec(line)?.[1];
      if (!kind || line.length > lineLimit) continue;
      if (kind === 'checkpoint') {
        if (checkpoints && snapshots++ < 6) {
          const files = checkpointFiles(JSON.parse(line).files);
          if (files.length) publish({ checkpointFiles: files });
        }
        continue;
      }
      if (frames >= 80 || line.length > 50_000) continue;
      const record = JSON.parse(line);
      const stdout = typeof record.stdout === 'string' ? computeText(record.stdout, 4000) : '';
      const stderr = typeof record.stderr === 'string' ? computeText(record.stderr, 4000) : '';
      if (stdout || stderr) {
        publish({ stdout, stderr });
        frames++;
      }
    }
  };
}

function computeResult(raw) {
  const finished = raw.trim();
  const result = JSON.parse(workLine.test(finished) ? finished.slice(finished.lastIndexOf('\n') + 1) : finished);
  if (!Number.isInteger(result.status) || !Array.isArray(result.assets)) throw new Error('计算结果格式无效。');
  return {
    status: result.status, stdout: computeText(result.stdout, 100_000), stderr: computeText(result.stderr, 100_000),
    files: result.assets.flatMap(item => {
      try { return [{ name: fileName(item.name), data: Buffer.from(item.data, 'base64') }]; }
      catch { return []; }
    }),
  };
}

export class ComputeResultPending extends Error {}
export class ComputeCommandNotDispatched extends Error {}

function gpuSamples(output) {
  const { records } = parseCsv('index,name,driver,total,used,utilization\n' + output);
  if (records.length > 64) throw new Error('GPU 数量超出探测范围。');
  const number = (value, max = Number.MAX_SAFE_INTEGER) =>
    /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) <= max ? Number(value) : null;
  const indices = new Set();
  return records.map(([device, name, driver, total, used, utilization]) => {
    const index = number(device);
    if (index === null || indices.has(index) || !name || /[\x00-\x1f\x7f]/.test(name + driver)) {
      throw new Error('GPU 探测返回了无法识别的设备。');
    }
    indices.add(index);
    return { index, name: name.slice(0, 160), driver: driver.slice(0, 48),
      totalMiB: number(total), usedMiB: number(used), utilization: number(utilization, 100) };
  }).sort((left, right) => left.index - right.index);
}

export function computeInput(source, files) {
  requireText(source, 'Python 代码', 60_000);
  if (!Array.isArray(files) || files.length > 16) throw new Error('计算输入文件最多 16 个。');
  let total = 0;
  const names = new Set();
  const assets = files.map(file => {
    const name = fileName(file.name);
    if (names.has(name)) throw new Error('输入文件同名，请先重命名。');
    names.add(name);
    const data = Buffer.from(file.data);
    total += data.length;
    if (total > 8 * 1024 * 1024) throw new Error('计算输入文件合计超过 8 MB。');
    return { name, data: data.toString('base64') };
  });
  return { source: source.replace(/\r\n?/g, '\n'), files: assets };
}

export function createCompute(env, execute = transport, registeredHosts = () => []) {
  const local = env.YANLU_COMPUTE === '1';
  const sshConfig = env.YANLU_SSH_CONFIG ? resolve(env.YANLU_SSH_CONFIG) : '';
  const configured = env.YANLU_SSH_HOSTS ? JSON.parse(env.YANLU_SSH_HOSTS) : [];
  if (!Array.isArray(configured) || configured.length > 20) throw new Error('SSH 宿主须通过 JSON 数组配置。');
  const terminalAliases = env.YANLU_SSH_TERMINAL_HOSTS ? JSON.parse(env.YANLU_SSH_TERMINAL_HOSTS) : [];
  if (!Array.isArray(terminalAliases) || terminalAliases.length > 20 ||
      terminalAliases.some(alias => typeof alias !== 'string' || !sshAlias.test(alias))) {
    throw new Error('SSH 终端须通过 JSON 数组指定已授权的宿主别名。');
  }
  const allowedTerminals = new Set(terminalAliases.map(alias => alias.toLowerCase()));
  const offersTerminal = host => Boolean(host.alias && allowedTerminals.has(host.alias.toLowerCase()));
  const hosts = new Map();
  const timeLimit = value => {
    const seconds = Number(value || env.YANLU_COMPUTE_SECONDS || 900);
    if (!Number.isSafeInteger(seconds) || seconds < 15 || seconds > 86_400) throw new Error('作业时限须在 15 秒至 24 小时内。');
    return seconds;
  };
  function notebookKernels(items = []) {
    if (!Array.isArray(items) || items.length > 12 || items.some(item =>
      typeof item !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(item))) {
      throw new Error('请输入最多 12 个已安装的 Jupyter 内核名称。');
    }
    return [...new Set(items)];
  }
  if (local) hosts.set('local', { id: 'local', name: '本机容器', alias: '', gpu: false,
    image: env.YANLU_PYTHON_IMAGE || 'python:3.12-slim', seconds: timeLimit(),
    notebookKernels: notebookKernels(env.YANLU_JUPYTER_KERNELS ? JSON.parse(env.YANLU_JUPYTER_KERNELS) : []) });
  function sshHost(item) {
    if (!item || typeof item.alias !== 'string' || !sshAlias.test(item.alias)) {
      throw new Error('SSH 宿主须使用已配置的 SSH 别名。');
    }
    const image = item.image || 'python:3.12-slim';
    if (typeof image !== 'string' || !imagePattern.test(image)) throw new Error('计算镜像名格式无效。');
    return { name: requireText(item.name || item.alias, '宿主名', 80), alias: item.alias, sshConfig,
      gpu: item.gpu === true, image, seconds: timeLimit(item.seconds), notebookKernels: notebookKernels(item.notebookKernels) };
  }
  for (const item of configured) {
    const host = sshHost(item);
    const id = 'ssh-' + host.alias.toLowerCase().replace(/[_.]/g, '-');
    if (hosts.has(id)) throw new Error('SSH 宿主别名存在冲突。');
    hosts.set(id, { id, ...host });
  }
  for (const { image } of hosts.values()) if (!imagePattern.test(image)) throw new Error('计算镜像名格式无效。');

  const managed = () => registeredHosts().map(host => ({ ...host, gpu: Boolean(host.gpu), sshConfig, managed: true }));
  const describe = ({ id, name, alias, gpu, image, seconds, managed, notebookKernels }) => ({
    id, name, type: alias ? 'ssh' : 'local', gpu, image, seconds,
    ...(managed && { managed: true }), ...(notebookKernels?.length && { notebookKernels }),
  });
  const getHost = id => {
    const host = hosts.get(id) ?? managed().find(item => item.id === id);
    if (!host) throw new Error('请选择已登记的计算宿主。');
    return host;
  };
  const sandbox = (name, gpu) => [
    '--name', name, '--pull=never', '--network=none', '--read-only',
    '--cap-drop=ALL', '--security-opt', 'no-new-privileges=true', '--pids-limit=64', '--memory=512m',
    '--cpus=1', '--user=65532:65532', '--tmpfs', '/work:rw,nosuid,nodev,mode=1777,size=32m',
    '--tmpfs', '/tmp:rw,nosuid,nodev,mode=1777,size=16m', '--workdir', '/work',
    ...(gpu ? ['--gpus', 'all'] : []),
  ];
  const remoteFiles = createRemoteWorkspace(env, id => {
    const host = hosts.get(id) ?? managed().find(item => item.id === id);
    return host?.alias ? host : null;
  }, execute);
  const activeProbes = new Map();
  async function probe(host) {
    try {
      const version = await execute(host, ['version', '--format', '{{.Server.Version}}'], { timeout: 10_000, outputLimit: 4000 });
      const image = await execute(host, ['image', 'inspect', '--format', '{{.Id}}', host.image], { timeout: 10_000, outputLimit: 4000 });
      const result = { ready: true, engine: version.trim(), image: image.trim(), gpu: host.gpu };
      if (host.gpu) {
        try {
          const output = await execute(host, [
            '--query-gpu=index,name,driver_version,memory.total,memory.used,utilization.gpu',
            '--format=csv,noheader,nounits',
          ], { program: 'nvidia-smi', timeout: 8000, outputLimit: 16_000 });
          const devices = gpuSamples(output);
          result.gpuProbe = { status: devices.length ? 'ready' : 'empty', devices };
        } catch {
          result.gpuProbe = { status: 'unavailable', devices: [] };
        }
      }
      return result;
    } catch (error) { return { ready: false, error: error.message }; }
  }

  async function findJob(host, id, signal, prefix = 'yanlu-job-') {
    if (!jobId.test(id)) throw new Error('计算作业标识无效。');
    const result = (await execute(host, [
      'ps', '-aq', '--no-trunc', '--filter', 'name=^/' + prefix + id + '$', '--filter', 'label=' + runLabel + '=' + id,
    ], { signal, timeout: 18_000, outputLimit: 1000 })).trim();
    if (!result) return null;
    if (!containerId.test(result)) throw new Error('计算宿主返回了无效的容器标识。');
    return result;
  }

  async function removeContainer(id, run, { container: expected, engine }, prefix) {
    const host = getHost(id);
    if (engine) await confirmEngine(host, engine);
    const found = await findJob(host, run, undefined, prefix);
    if (!found) return;
    if (expected && found !== expected) throw new Error('原计算容器已变更。');
    await execute(host, ['rm', '-f', found], { timeout: 18_000, outputLimit: 1000 });
  }

  async function confirmEngine(host, expected, signal) {
    const found = (await execute(host, ['info', '--format', '{{.ID}}'], { signal, timeout: 18_000, outputLimit: 1000 })).trim();
    if (!/^[\w:-]{12,100}$/.test(found) || (expected && expected !== found)) {
      throw new ComputeResultPending('等待恢复原 Docker 宿主。已保存的检查点仍可下载。');
    }
    return found;
  }

  async function followJob(host, tracked, { signal, read, timeout }) {
    if (tracked.progress.engine) await confirmEngine(host, tracked.progress.engine, signal);
    const id = await findJob(host, tracked.id, signal);
    if (!id || id !== tracked.progress.container) {
      throw new ComputeResultPending('原计算容器暂不可用。已保存的检查点仍可下载。');
    }
    const state = JSON.parse(await execute(host, ['inspect', '--format', '{{json .State}}', id], {
      signal, timeout: 18_000, outputLimit: 8000,
    }));
    if (state.Status === 'created') {
      if (state.Error) return { status: state.ExitCode || 125, stdout: '', stderr: computeText(state.Error, 700), files: [] };
      throw new ComputeResultPending('宿主尚未确认原计算容器已启动。已保存的检查点仍可下载。');
    }
    const raw = await execute(host, ['logs', '--follow', id], {
      signal, timeout, outputLimit: 20_000_000, onStdout: read(),
    });
    signal?.throwIfAborted();
    try { return computeResult(raw); }
    catch {
      const finished = JSON.parse(await execute(host, ['inspect', '--format', '{{json .State}}', id], {
        signal, timeout: 18_000, outputLimit: 8000,
      }));
      if (finished.Status !== 'exited' && finished.Status !== 'dead') {
        throw new ComputeResultPending('正在等待原计算容器完成。已保存的检查点仍可下载。');
      }
      const stderr = finished.OOMKilled ? '计算容器超出内存限制。' :
        computeText(finished.Error, 700) || '原计算容器已退出，未能写入完整结果。';
      return { status: finished.ExitCode || 125, stdout: '', stderr, files: [] };
    }
  }

  async function trackedJob(host, tracked, args, payload, { signal, onProgress, checkpoints }) {
    const timeout = (host.seconds + 135) * 1000;
    const read = () => {
      let sequence = 0;
      return progressReader(frame => {
        sequence++;
        if (sequence > (tracked.progress.frames ?? 0)) onProgress?.(frame, sequence);
      }, checkpoints);
    };
    try {
      if (!tracked.progress.started) {
        const engine = await confirmEngine(host, tracked.progress.engine, signal);
        const existing = await findJob(host, tracked.id, signal);
        if (tracked.progress.container && existing !== tracked.progress.container) {
          throw new ComputeResultPending('等待恢复原计算容器。已保存的检查点仍可下载。');
        }
        let id = existing;
        if (!id) {
          tracked.save({ engine, createRequestedAt: Date.now(), dispatched: true });
          id = (await execute(host, [
            'create', '--label', runLabel + '=' + tracked.id, '--log-driver', 'local', '--log-opt', 'max-size=32m',
            '--log-opt', 'max-file=1', '--log-opt', 'compress=false',
            ...args, recoverableBoot, createHash('sha256').update(payload).digest('hex'),
          ], { signal, timeout: 30_000, outputLimit: 1000 })).trim();
        }
        if (!containerId.test(id)) throw new Error('计算宿主返回了无效的容器标识。');
        signal?.throwIfAborted();
        tracked.save({ container: id, engine, started: true, dispatched: true });
        try {
          const raw = await execute(host, ['start', '--attach', '--interactive', id], {
            input: payload, signal, timeout, outputLimit: 20_000_000, onStdout: read(),
          });
          signal?.throwIfAborted();
          return computeResult(raw);
        } catch (error) {
          if (error instanceof ComputeCommandNotDispatched) {
            tracked.save({ started: false });
            throw new ComputeResultPending('启动命令尚未送达。原计算容器将在宿主可用时启动。', { cause: error });
          }
          signal?.throwIfAborted();
        }
      }
      return await followJob(host, tracked, { signal, read, timeout });
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof ComputeResultPending) throw error;
      throw new ComputeResultPending('等待重新连接原计算宿主。已保存的检查点仍可下载。', { cause: error });
    }
  }

  return {
    hosts: () => [...hosts.values(), ...managed()].map(describe),
    remoteFiles,
    remoteTerminalEnabled: allowedTerminals.size > 0,
    terminalHost(id) {
      const host = hosts.get(id) ?? managed().find(item => item.id === id);
      if (!host || !offersTerminal(host)) return null;
      return { id, label: host.name, args: sshArguments(host, true) };
    },
    registration(input) {
      const host = sshHost(input);
      if ([...hosts.values(), ...managed()].some(item => item.alias.toLowerCase() === host.alias.toLowerCase())) {
        throw new Error('这个 SSH 别名已登记。');
      }
      return host;
    },
    async status(id) {
      const host = getHost(id);
      if (!activeProbes.has(id)) activeProbes.set(id, probe(host).finally(() => activeProbes.delete(id)));
      return activeProbes.get(id);
    },
    removeJob: (id, run, details) => removeContainer(id, run, details ?? {}, 'yanlu-job-'),
    removeNotebookKernel: (id, session, details) => removeContainer(id, session, details, 'yanlu-kernel-'),
    async openNotebookKernel(id, session, source, { gpu = false, signal, creating } = {}) {
      const host = getHost(id);
      if (!jobId.test(session) || gpu && !host.gpu) throw new Error('Notebook 内核计算环境无效。');
      const engine = await confirmEngine(host, undefined, signal);
      signal?.throwIfAborted();
      creating?.(engine);
      const container = (await execute(host, [
        'run', '--detach', '--rm', '--init', '--label', runLabel + '=' + session,
        '--log-driver', 'local', '--log-opt', 'max-size=1m', '--log-opt', 'max-file=1', '--log-opt', 'compress=false',
        ...sandbox('yanlu-kernel-' + session, gpu), '--entrypoint', 'python', host.image, '-I', '-u', '-c', source,
      ], { signal, timeout: 25_000, outputLimit: 2000 })).trim();
      if (!containerId.test(container)) throw new Error('计算宿主返回了无效的 Notebook 内核容器。');
      return { container, engine };
    },
    async notebookKernelRequest(id, session, source, payload, { signal } = {}) {
      const host = getHost(id);
      if (!containerId.test(session.container)) throw new Error('Notebook 内核容器标识无效。');
      await confirmEngine(host, session.engine, signal);
      const raw = await execute(host, ['exec', '-i', session.container, 'python', '-I', '-c', source], {
        input: JSON.stringify(payload), signal, outputLimit: 6_200_000, timeout: Math.min(host.seconds, 100) * 1000 + 8000,
      });
      signal?.throwIfAborted();
      return JSON.parse(raw);
    },
    async run(id, source, files, { gpu = false, signal, onProgress, checkpoints = false, tracked } = {}) {
      const host = getHost(id);
      if (gpu && !host.gpu) throw new Error('此宿主未配置 GPU。');
      signal?.throwIfAborted();
      const input = tracked?.progress.started ? null : computeInput(source, files);
      const payload = input && JSON.stringify({ ...input, seconds: host.seconds, ...(checkpoints && { checkpoints: true }) });
      const name = 'yanlu-job-' + (tracked?.id ?? randomUUID());
      const args = ['-i', ...sandbox(name, gpu), '--entrypoint', 'python', host.image, '-I', '-c'];
      if (tracked) return trackedJob(host, tracked, args, payload, { signal, onProgress, checkpoints });
      try {
        const raw = await execute(host, ['run', '--rm', ...args, boot], {
          input: payload,
          timeout: (host.seconds + 15) * 1000, signal,
          onStdout: onProgress && progressReader(onProgress, checkpoints),
          ...(checkpoints && { outputLimit: 20_000_000 }),
        });
        signal?.throwIfAborted();
        return computeResult(raw);
      } catch (error) {
        await execute(host, ['rm', '-f', name], { timeout: 8000 }).catch(() => {});
        throw error;
      }
    },
  };
}
