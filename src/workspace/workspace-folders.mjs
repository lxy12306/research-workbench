import { applicationUrl } from '../shared/paths.mjs';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const startsWithin = (root, path) => {
  const value = relative(root, path);
  return value !== '..' && !value.startsWith('..' + sep) && !isAbsolute(value);
};
const overlaps = (left, right) => startsWithin(left, right) || startsWithin(right, left);

function localPath(value) {
  if (typeof value !== 'string' || !isAbsolute(value) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(value))) {
    throw new Error('项目本机目录需要本机绝对路径。');
  }
  return resolve(value);
}

export function createWorkspaceFolders(directory, configured, bindings = () => []) {
  const roots = new Map();
  if (configured) {
    let input;
    try { input = JSON.parse(configured); }
    catch { throw new Error('项目本机目录配置须使用 JSON。'); }
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('项目本机目录配置须按项目 ID 指定。');
    for (const [project, value] of Object.entries(input)) {
      if (!/^[a-z0-9-]{1,80}$/.test(project)) throw new Error('项目本机目录需要有效的项目 ID。');
      const path = localPath(value);
      checkIsolation(project, path, directory, roots);
      roots.set(project, path);
    }
  }

  function checkIsolation(project, path, data, external) {
    if (dirname(path) === path || overlaps(data, path) || [...external].some(([id, other]) => id !== project && overlaps(other, path))) {
      throw new Error('项目本机目录必须独立，不能与数据目录或其它项目目录重叠。');
    }
  }

  function details(project) {
    if (roots.has(project)) return { path: roots.get(project), source: 'configured' };
    const selected = new Map(bindings()).get(project);
    return selected ? { path: selected, source: 'selected' } : { path: join(directory, 'terminals', project), source: 'managed' };
  }

  async function open(project) {
    const { path: selected, source } = details(project);
    const named = source !== 'managed';
    if (!named) await mkdir(selected, { recursive: true });
    const root = await realpath(selected);
    const data = await realpath(directory);
    const expected = named ? selected : join(data, 'terminals', project);
    if (relative(expected, root) !== '' || !(await lstat(selected)).isDirectory() || (named && overlaps(data, root))) {
      throw new Error('本机目录路径与项目不符。');
    }
    if (named) checkIsolation(project, root, data, new Map([...bindings(), ...roots]));
    return { root, binding: named ? 'external:' + root : 'managed' };
  }

  async function select(project, choice, commit) {
    const selected = localPath(choice);
    const data = await realpath(directory);
    const root = await realpath(selected);
    if (relative(selected, root) !== '' || !(await lstat(selected)).isDirectory()) {
      throw new Error('请选择实际目录，当前路径指向其它位置。');
    }
    checkIsolation(project, root, data, new Map([...bindings(), ...roots]));
    commit(root);
  }

  return { open, details, select };
}

const desktopEnvironment = new Set(['SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'USERNAME']);
const invoke = promisify(execFile);
const desktopEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => desktopEnvironment.has(key.toUpperCase())));
export function desktopHelper(script, fields, { timeout, signal }) {
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return invoke(powershell, ['-NoProfile', '-NoLogo', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', script],
    { env: { ...desktopEnv(), ...fields }, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024, timeout, signal });
}

const pickerSource = String.raw`
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class WorkbenchFolderPicker {
    private const string ExtendedPrefix = @"\\?\";
    private const int LegacyPathLimit = 260;

    [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7"), ClassInterface(ClassInterfaceType.None)]
    private class FileOpenDialog { }

    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItem {
        void BindToHandler(IntPtr context, ref Guid handler, ref Guid iid, out IntPtr result);
        void GetParent(out IShellItem parent);
        void GetDisplayName(uint format, out IntPtr displayName);
    }

    // Keep the native IFileDialog vtable order, including methods not called by this picker.
    [ComImport, Guid("42F85136-DB7E-439C-85F1-E4075D135FC8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IFileDialog {
        [PreserveSig] int Show(IntPtr owner);
        void SetFileTypes(uint count, IntPtr types);
        void SetFileTypeIndex(uint index);
        void GetFileTypeIndex(out uint index);
        void Advise(IntPtr events, out uint cookie);
        void Unadvise(uint cookie);
        void SetOptions(uint options);
        void GetOptions(out uint options);
        void SetDefaultFolder(IShellItem folder);
        [PreserveSig] int SetFolder(IShellItem folder);
        void GetFolder(out IShellItem folder);
        void GetCurrentSelection(out IShellItem selection);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
        void GetFileName(out IntPtr name);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        void GetResult(out IShellItem item);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int SHCreateItemFromParsingName(string path, IntPtr context, ref Guid iid, out IShellItem item);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int SHCreateItemFromRelativeName(IShellItem parent, string name, IntPtr context,
        ref Guid iid, out IShellItem item);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint GetLongPathNameW(string path, StringBuilder result, uint capacity);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint GetFileAttributesW(string path);

    private static bool IsDrivePath(string path) {
        return path.Length >= 3 && path[1] == ':' && path[2] == '\\';
    }

    private static string ExpandLocalPath(string path) {
        if (String.IsNullOrEmpty(path)) return path;
        string local = path.StartsWith(ExtendedPrefix, StringComparison.Ordinal) ? path.Substring(ExtendedPrefix.Length) : path;
        if (!IsDrivePath(local)) return path;
        string namespaced = ExtendedPrefix + local;
        uint capacity = GetLongPathNameW(namespaced, null, 0);
        if (capacity == 0 || capacity > 32768) return path;
        var buffer = new StringBuilder((int)capacity);
        uint length = GetLongPathNameW(namespaced, buffer, capacity);
        if (length == 0 || length >= capacity) return path;
        string expanded = buffer.ToString();
        return expanded.StartsWith(ExtendedPrefix, StringComparison.Ordinal) ? expanded.Substring(ExtendedPrefix.Length) : expanded;
    }

    private static IShellItem BindLongFolder(string path, Guid itemId) {
        const uint directoryAttribute = 0x10;
        uint attributes = GetFileAttributesW(ExtendedPrefix + path);
        if (attributes == UInt32.MaxValue || (attributes & directoryAttribute) == 0) return null;

        // The Shell can navigate a long folder when each component is bound relative to its parent.
        IShellItem current = null;
        try {
            if (SHCreateItemFromParsingName(path.Substring(0, 3), IntPtr.Zero, ref itemId, out current) < 0 || current == null)
                return null;
            foreach (string component in path.Substring(3).Split(new[] {'\\'}, StringSplitOptions.RemoveEmptyEntries)) {
                IShellItem next;
                if (SHCreateItemFromRelativeName(current, component, IntPtr.Zero, ref itemId, out next) < 0 || next == null) {
                    if (next != null) Marshal.ReleaseComObject(next);
                    return null;
                }
                Marshal.ReleaseComObject(current);
                current = next;
            }
            IShellItem result = current;
            current = null;
            return result;
        } finally {
            if (current != null) Marshal.ReleaseComObject(current);
        }
    }

    private static IShellItem InitialFolder(string path, bool longPath) {
        Guid itemId = typeof(IShellItem).GUID;
        if (longPath) return BindLongFolder(path, itemId);
        if (!Directory.Exists(path)) return null;
        IShellItem item;
        Marshal.ThrowExceptionForHR(SHCreateItemFromParsingName(path, IntPtr.Zero, ref itemId, out item));
        return item;
    }

    [STAThread]
    public static int Main(string[] args) {
        try {
            string result = Choose(args.Length < 2 ? "" : args[1], args.Length < 3 ? "选择项目的本机工作目录" : args[2]);
            if (result != null) File.WriteAllText(args[0], result, new UTF8Encoding(false));
            return 0;
        } catch (Exception error) {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }

    private static string Choose(string initialPath, string title) {
        const uint noChangeDirectory = 0x8, pickFolders = 0x20, forceFileSystem = 0x40;
        const uint pathMustExist = 0x800, dontAddToRecent = 0x2000000, fileSystemPath = 0x80058000;
        const int canceled = unchecked((int)0x800704C7);
        var dialog = (IFileDialog)new FileOpenDialog();
        IShellItem initial = null;
        IShellItem selected = null;
        IntPtr name = IntPtr.Zero;
        try {
            uint options;
            dialog.GetOptions(out options);
            dialog.SetOptions(options | noChangeDirectory | pickFolders | forceFileSystem | pathMustExist | dontAddToRecent);
            dialog.SetTitle(title);
            bool longPath = initialPath.Length >= LegacyPathLimit && IsDrivePath(initialPath);
            initial = InitialFolder(initialPath, longPath);
            if (initial != null) {
                int navigation = dialog.SetFolder(initial);
                if (!longPath) Marshal.ThrowExceptionForHR(navigation);
            }
            int result = dialog.Show(IntPtr.Zero);
            if (result == canceled) return null;
            Marshal.ThrowExceptionForHR(result);
            dialog.GetResult(out selected);
            selected.GetDisplayName(fileSystemPath, out name);
            // The shell can return an 8.3 alias when the display path exceeds MAX_PATH.
            return ExpandLocalPath(Marshal.PtrToStringUni(name));
        } finally {
            Marshal.FreeCoTaskMem(name);
            if (selected != null) Marshal.ReleaseComObject(selected);
            if (initial != null) Marshal.ReleaseComObject(initial);
            Marshal.ReleaseComObject(dialog);
        }
    }
}
`;

async function runPickerStep(command, args, options) {
  const execution = invoke(command, args, options);
  const closed = new Promise(resolve => execution.child.once('close', resolve));
  try { await execution; }
  finally { await closed; }
}

const pickerName = 'YanluFolderPicker.exe';
const installedPicker = fileURLToPath(new URL('./tools/' + pickerName, applicationUrl));
const installedNode = fileURLToPath(new URL('./runtime/node.exe', applicationUrl));

export async function compileFolderPicker(executable, signal) {
  const scratch = await mkdtemp(join(tmpdir(), 'yanlu-folder-picker-'));
  const source = join(scratch, 'FolderPicker.cs');
  try {
    const framework = process.arch === 'ia32' ? 'Framework' : 'Framework64';
    const compiler = join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe');
    await writeFile(source, pickerSource);
    await runPickerStep(compiler, ['/nologo', '/target:winexe', '/codepage:65001', '/out:' + executable, source], {
      env: desktopEnv(), windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024, signal,
    });
  } finally {
    await rm(source, { force: true }).catch(() => {});
    await rmdir(scratch).catch(() => {});
  }
}

export async function pickWorkspaceDirectory(signal, initialPath, title) {
  const scratch = await mkdtemp(join(tmpdir(), 'yanlu-folder-picker-'));
  // A verified update can run beside an older installation. Use its own source if this module is outside the installed runtime.
  const packaged = process.execPath.toLowerCase() === installedNode.toLowerCase() && existsSync(installedPicker);
  const executable = packaged ? installedPicker : join(scratch, pickerName);
  const result = join(scratch, 'selection.txt');
  try {
    if (!packaged) await compileFolderPicker(executable, signal);
    await runPickerStep(executable, [result, initialPath ?? '', ...(title ? [title] : [])], {
      env: desktopEnv(), windowsHide: true, encoding: 'utf8', timeout: 180_000, maxBuffer: 64 * 1024, signal,
    });
    try { return await readFile(result, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error.killed) throw new Error('目录选择窗口已超时。');
    throw new Error('无法打开 Windows 目录选择窗口。');
  } finally {
    await Promise.allSettled((packaged ? [result] : [executable, result]).map(path => rm(path, { force: true })));
    await rmdir(scratch).catch(() => {});
  }
}

const explorerScript = Buffer.from(`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class WorkbenchExplorer {
    [DllImport("shell32.dll", CharSet=CharSet.Unicode)]
    public static extern IntPtr ILCreateFromPath(string path);
    [DllImport("shell32.dll")]
    public static extern void ILFree(IntPtr item);
    [DllImport("shell32.dll")]
    public static extern int SHOpenFolderAndSelectItems(IntPtr folder, uint count, IntPtr items, uint flags);
    [DllImport("shell32.dll", CharSet=CharSet.Unicode)]
    public static extern IntPtr ShellExecute(IntPtr owner, string operation, string target,
        string parameters, string directory, int show);
}
'@
$target = $env:YANLU_EXPLORER_TARGET
if ($env:YANLU_EXPLORER_SELECT -eq '1') {
  $item = [WorkbenchExplorer]::ILCreateFromPath($target)
  if ($item -eq [IntPtr]::Zero) { throw 'File not found' }
  try {
    $result = [WorkbenchExplorer]::SHOpenFolderAndSelectItems($item, 0, [IntPtr]::Zero, 0)
    if ($result -ne 0) { throw 'Explorer selection failed' }
  } finally {
    [WorkbenchExplorer]::ILFree($item)
  }
} else {
  $result = [WorkbenchExplorer]::ShellExecute([IntPtr]::Zero, 'open', $target, $null, $null, 1)
  if ($result.ToInt64() -le 32) { throw 'Explorer open failed' }
}
`, 'utf16le').toString('base64');

export async function revealWorkspaceTarget(target, select, signal) {
  try {
    await desktopHelper(explorerScript, { YANLU_EXPLORER_TARGET: target, YANLU_EXPLORER_SELECT: select ? '1' : '0' },
      { timeout: 10_000, signal });
  } catch {
    signal.throwIfAborted();
    throw new Error('无法在 Windows 资源管理器中显示。');
  }
}
