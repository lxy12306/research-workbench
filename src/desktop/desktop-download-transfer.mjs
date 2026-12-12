import { toNamespacedPath } from 'node:path';
import { desktopHelper } from '../workspace/workspace-folders.mjs';

const transferScript = Buffer.from(String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class YanluDownload {
    public const uint NamedStreams = 0x00040000, HardLinks = 0x00400000;

    [StructLayout(LayoutKind.Sequential)]
    private struct FileInformation {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security,
        uint creation, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInformation information);

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, uint capacity, uint flags);

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    private static extern bool GetVolumeInformationByHandleW(SafeFileHandle handle, IntPtr name, uint nameLength,
        IntPtr serial, IntPtr componentLength, out uint flags, IntPtr fileSystem, uint fileSystemLength);

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    private static extern bool CreateHardLinkW(string target, string source, IntPtr security);

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    private static extern bool MoveFileW(string source, string target);

    private static string FinalPath(SafeFileHandle handle, uint flags) {
        var path = new StringBuilder(32768);
        uint length = GetFinalPathNameByHandleW(handle, path, (uint)path.Capacity, flags);
        return length > 0 && length < path.Capacity ? path.ToString() : null;
    }

    public static SafeFileHandle PinFolder(string folder, string identity) {
        const uint listAndReadAttributes = 0x81, shareReadAndWrite = 3, openExisting = 3, backupSemantics = 0x02000000;
        const uint directoryAttribute = 0x10;
        // Omitting FILE_SHARE_DELETE prevents the selected directory from being renamed during publication.
        var handle = CreateFileW(folder, listAndReadAttributes, shareReadAndWrite, IntPtr.Zero,
            openExisting, backupSemantics, IntPtr.Zero);
        FileInformation info;
        if (!handle.IsInvalid && GetFileInformationByHandle(handle, out info) && (info.Attributes & directoryAttribute) != 0) {
            ulong index = ((ulong)info.IndexHigh << 32) | info.IndexLow;
            string actual = info.Volume.ToString(CultureInfo.InvariantCulture) + ":" + index.ToString(CultureInfo.InvariantCulture);
            if (actual == identity && String.Equals(folder, FinalPath(handle, 0), StringComparison.OrdinalIgnoreCase))
                return handle;
        }
        handle.Dispose();
        return null;
    }

    // Use the physical volume path when available so a drive letter change cannot redirect a write.
    public static string VolumePath(SafeFileHandle handle) {
        return FinalPath(handle, 1);
    }

    public static uint? ReadVolumeFeatures(SafeFileHandle handle) {
        uint flags;
        return GetVolumeInformationByHandleW(handle, IntPtr.Zero, 0, IntPtr.Zero, IntPtr.Zero,
            out flags, IntPtr.Zero, 0) ? (uint?)flags : null;
    }

    public static FileStream OpenDiscardableStage(string path) {
        const uint writeAndDelete = 0x40010000, createNew = 1, deleteOnClose = 0x04000000, normalAttribute = 0x80;
        var handle = CreateFileW(path, writeAndDelete, 0, IntPtr.Zero, createNew, deleteOnClose | normalAttribute, IntPtr.Zero);
        if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        try { return new FileStream(handle, FileAccess.Write); }
        catch {
            handle.Dispose();
            throw;
        }
    }

    public static int Publish(string stage, string target, bool discardStageOnClose) {
        // A hard link keeps the completed file when Windows removes the temporary name.
        bool accepted = discardStageOnClose ? CreateHardLinkW(target, stage, IntPtr.Zero) : MoveFileW(stage, target);
        return accepted ? 0 : Marshal.GetLastWin32Error();
    }

    public static void CopyDownload(Stream output, int length) {
        using (Stream input = Console.OpenStandardInput()) {
            var buffer = new byte[64 * 1024];
            while (length > 0) {
                int count = input.Read(buffer, 0, Math.Min(length, buffer.Length));
                if (count == 0) throw new EndOfStreamException("Incomplete download payload");
                output.Write(buffer, 0, count);
                length -= count;
            }
            if (input.ReadByte() != -1) throw new IOException("Unexpected download payload length");
        }
    }

    public static void MarkDownload(string path) {
        const uint genericWrite = 0x40000000, shareWithStage = 7, createNew = 1, normalAttribute = 0x80;
        using (SafeFileHandle stream = CreateFileW(path + ":Zone.Identifier", genericWrite, shareWithStage, IntPtr.Zero,
            createNew, normalAttribute, IntPtr.Zero)) {
            if (stream.IsInvalid) {
                int error = Marshal.GetLastWin32Error();
                if (error == 1 || error == 2 || error == 50 || error == 87 || error == 120 || error == 123) return;
                throw new Win32Exception(error);
            }
            byte[] marker = Encoding.ASCII.GetBytes("[ZoneTransfer]\r\nZoneId=3\r\n");
            using (var output = new FileStream(stream, FileAccess.Write)) output.Write(marker, 0, marker.Length);
        }
    }
}
'@
$pin=[YanluDownload]::PinFolder($env:YANLU_SAVE_FOLDER,$env:YANLU_SAVE_IDENTITY)
if($null -eq $pin){exit 4}
$ownsPending=$false
$writer=$null
try {
  $folder=[YanluDownload]::VolumePath($pin)
  if(!$folder){$folder=$env:YANLU_SAVE_FOLDER}
  $pending=[IO.Path]::Combine($folder, '.yanlu-download-'+[Guid]::NewGuid().ToString('D')+'.tmp')
  $features=[YanluDownload]::ReadVolumeFeatures($pin)
  $discardOnClose=$null -ne $features -and ($features -band [YanluDownload]::HardLinks)
  if($discardOnClose) {
    $writer=[YanluDownload]::OpenDiscardableStage($pending)
  } else {
    $writer=[IO.FileStream]::new($pending,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    $ownsPending=$true
  }
  [YanluDownload]::CopyDownload($writer,[int]$env:YANLU_SAVE_SIZE)
  if($discardOnClose) {
    $writer.Flush()
  } else {
    $writer.Dispose()
    $writer=$null
  }
  if($null -eq $features -or ($features -band [YanluDownload]::NamedStreams)){
    [YanluDownload]::MarkDownload($pending)
  }
  $stem=$env:YANLU_SAVE_STEM
  $extension=$env:YANLU_SAVE_EXTENSION
  for($i=1;$i -le 1000;$i++){
    $suffix=if($i -eq 1){''}else{' ('+$i+')'}
    $limit=160-$extension.Length-$suffix.Length
    $base=$stem.Substring(0,[Math]::Min($stem.Length,$limit))
    if($base.Length -gt 0 -and [char]::IsHighSurrogate($base[$base.Length-1])){$base=$base.Substring(0,$base.Length-1)}
    $name=$base+$suffix+$extension
    $target=[IO.Path]::Combine($folder,$name)
    $errorCode=[YanluDownload]::Publish($pending,$target,$discardOnClose)
    if($errorCode -eq 0) {
      $ownsPending=$false
      if($null -ne $writer) {
        $writer.Dispose()
        $writer=$null
      }
      [Console]::WriteLine($name)
      exit 0
    }
    if($errorCode -notin (80,183) -and ![IO.Directory]::Exists($target)){
      throw [ComponentModel.Win32Exception]::new($errorCode)
    }
  }
  exit 3
} finally {
  try { if($null -ne $writer){$writer.Dispose()} }
  finally {
    try { if($ownsPending){[IO.File]::Delete($pending)} }
    finally { $pin.Dispose() }
  }
}
`, 'utf16le').toString('base64');

export function startDesktopDownload({ folder, identity }, name, size) {
  const ending = name.lastIndexOf('.');
  const dot = name.length - ending <= 24 ? ending : -1;
  return desktopHelper(transferScript, {
    YANLU_SAVE_FOLDER: toNamespacedPath(folder), YANLU_SAVE_IDENTITY: identity, YANLU_SAVE_SIZE: String(size),
    YANLU_SAVE_STEM: dot > 0 ? name.slice(0, dot) : name,
    YANLU_SAVE_EXTENSION: dot > 0 ? name.slice(dot) : '',
  }, { timeout: 120_000 });
}
