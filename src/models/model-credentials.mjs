import { spawn } from 'node:child_process';
import { join } from 'node:path';

const retained = new Set(['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PATH']);

function transform(secret, operation) {
  const command = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Security',
    '$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())',
    '$protected = [Security.Cryptography.ProtectedData]::' + operation + '($bytes, $null, "CurrentUser")',
    '[Console]::Write([Convert]::ToBase64String($protected))',
  ].join('\n');
  const windows = process.env.SystemRoot || 'C:/Windows';
  const powershell = join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')];
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => retained.has(key.toUpperCase())));
  return new Promise((resolve, reject) => {
    const child = spawn(powershell, args, {
      windowsHide: true, env, signal: AbortSignal.timeout(8000), stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '';
    const fail = () => reject(new Error('Windows 无法保存或读取本机模型凭据。'));
    child.once('error', fail);
    child.stdin.on('error', fail);
    child.stdout.setEncoding('ascii').on('data', chunk => {
      output += chunk;
      if (output.length > 8192) child.kill();
    });
    child.once('close', code => {
      if (code !== 0 || !/^[a-z0-9+/]+={0,2}$/i.test(output)) fail();
      else resolve(output);
    });
    child.stdin.end(secret);
  });
}

export const protectModelKey = key => transform(Buffer.from(key).toString('base64'), 'Protect');
export const unprotectModelKey = async secret => Buffer.from(await transform(secret, 'Unprotect'), 'base64').toString('utf8');
