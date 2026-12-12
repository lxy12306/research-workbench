import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { loopbackModelEndpoint } from '../models/endpoint.mjs';

export const localCodexKind = 'local-codex';

export function localCodexConfiguration(env) {
  const { YANLU_CODEX_BIN: binary, YANLU_CODEX_BASE_URL: address, YANLU_CODEX_MODEL: model } = env;
  if (!binary && !address && !model) return null;
  if (!binary || !isAbsolute(binary) || (process.platform === 'win32' && !/\.exe$/i.test(binary)) ||
      !model || !/^[a-z0-9][a-z0-9._:/-]{0,149}$/i.test(model)) {
    throw new Error('本机 Codex 需要可执行文件的绝对路径和本地模型 ID。');
  }
  const base = loopbackModelEndpoint(address, '本机 Codex 模型地址');
  const id = createHash('sha256').update(JSON.stringify([binary, base, model])).digest('hex');
  return { binary, base, model, id };
}

const processKeys = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'USERPROFILE', 'APPDATA',
  'LOCALAPPDATA', 'TEMP', 'TMP', 'HOME', 'LANG']);
const outputLimit = 8 * 1024 * 1024;
const timeout = 20 * 60 * 1000;
const instructions = [
  'You are the local research assistant in a workbench. Follow the current user request and answer directly.',
  'Selected documents, listings, previous tasks, and skills are supplied as reference data in the request.',
  'Use the selected context for evidence. State explicitly when the available evidence is insufficient.',
  'Do not repeat raw context unless requested. Return only a readable final answer.',
].join('\n');

function runChild(config, directory, prompt, signal, log) {
  const provider = 'yanlu_local';
  const flags = ['exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
    '--sandbox', 'read-only', '--color', 'never', '--model', config.model,
    '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'hooks', '--disable', 'plugins',
    '--disable', 'apps', '--disable', 'browser_use', '--disable', 'computer_use', '--disable', 'image_generation',
    '--disable', 'multi_agent', '--disable', 'goals', '--disable', 'view_image',
    '-c', 'approval_policy="never"', '-c', 'web_search="disabled"', '-c', `model_provider="${provider}"`,
    '-c', `model_instructions_file=${JSON.stringify(join(directory, 'research-instructions.txt'))}`,
    '-c', `model_providers.${provider}.name="Yanlu local"`,
    '-c', `model_providers.${provider}.base_url=${JSON.stringify(config.base)}`,
    '-c', `model_providers.${provider}.requires_openai_auth=false`,
    '-c', `model_providers.${provider}.wire_api="responses"`,
    '-c', `model_providers.${provider}.supports_websockets=false`,
    '-c', `model_providers.${provider}.request_max_retries=0`,
    '-c', `model_providers.${provider}.stream_max_retries=0`, '-'];
  return new Promise((resolveTask, rejectTask) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => processKeys.has(key.toUpperCase())));
    const child = spawn(config.binary, flags, { cwd: directory, env, signal, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const decoder = new StringDecoder('utf8');
    let unparsed = '', answer = '', received = 0, completed = false, failure;
    function eventLine(line) {
      if (!line.trim()) return;
      const event = JSON.parse(line);
      if (event.type === 'thread.started') log('本机 Codex 已创建任务会话');
      else if (event.type === 'turn.started') log('本机模型正在分析已选资料');
      else if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
        answer = event.item.text.replace(/^\s*<\/think>[ \t]*\r?\n\s*/i, '').slice(0, 100_000);
      } else if (event.type === 'turn.completed') completed = true;
    }
    child.stdout.on('data', bytes => {
      if (failure) return;
      try {
        received += bytes.length;
        if (received > outputLimit) throw new Error('本机 Codex 任务输出超过限制。');
        const lines = (unparsed + decoder.write(bytes)).split('\n');
        unparsed = lines.pop();
        for (const line of lines) eventLine(line);
      } catch (error) {
        failure = error instanceof SyntaxError ? new Error('本机 Codex 返回了无法读取的任务事件。') : error;
        child.kill();
      }
    });
    child.on('error', error => {
      failure ??= signal.aborted ? signal.reason : new Error('无法启动本机 Codex，请检查已配置的可执行文件。');
    });
    child.stdin.on('error', () => { /* The exit status handles an early stdin close. */ });
    child.stdin.end(prompt);
    child.on('close', code => {
      if (signal.aborted) return rejectTask(signal.reason);
      if (!failure) {
        try { eventLine(unparsed + decoder.end()); }
        catch { failure = new Error('本机 Codex 返回了无法读取的最终事件。'); }
      }
      if (failure) return rejectTask(failure);
      if (code !== 0 || !completed || !answer.trim()) {
        return rejectTask(new Error('本机 Codex 未返回完成的答案，请检查本地模型支持 Responses 流式接口。'));
      }
      resolveTask(answer);
    });
  });
}

export async function runLocalCodex(config, prompt, signal, log) {
  signal.throwIfAborted();
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'yanlu-local-codex-'));
  const deadline = AbortSignal.timeout(timeout);
  try {
    await writeFile(join(directory, 'research-instructions.txt'), instructions, { flag: 'wx' });
    return await runChild(config, directory, prompt, AbortSignal.any([signal, deadline]), log);
  } catch (error) {
    if (deadline.aborted && !signal.aborted) throw new Error('本机 Codex 任务已超过运行时限。');
    throw error;
  } finally {
    const found = await realpath(directory);
    if (dirname(found) === temp && basename(found).startsWith('yanlu-local-codex-')) {
      await rm(found, { recursive: true, force: true, maxRetries: 4 });
    }
  }
}
