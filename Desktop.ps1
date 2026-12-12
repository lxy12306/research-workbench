param([string]$WorkbenchRoot = $PSScriptRoot, [switch]$Status, [switch]$RemoveLoginOnly)

$ErrorActionPreference = 'Stop'
$WorkbenchRoot = [IO.Path]::GetFullPath($WorkbenchRoot)

$trayState = @{ Child = $null; Url = 'http://127.0.0.1:8765' }
if ($env:YANLU_PORT -match '^\d{1,5}$') {
    $port = [int]$env:YANLU_PORT
    if ($port -ge 1 -and $port -le 65535) { $trayState.Url = "http://127.0.0.1:$port" }
}

function Test-WorkbenchListener {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $port = ([uri]$trayState.Url).Port
        $connection = $client.ConnectAsync([System.Net.IPAddress]::Loopback, $port)
        return $connection.Wait(300) -and $client.Connected
    } catch {
        return $false
    } finally {
        $client.Dispose()
    }
}

function Get-WorkbenchStatus {
    try {
        $session = Invoke-RestMethod ($trayState.Url + '/api/auth/session') -TimeoutSec 2 -MaximumRedirection 0 -UseBasicParsing
        if ($session.hosted -is [bool]) {
            if ($session.product -ceq 'yanlu-research-workbench') { return 'running' }
            # Recognize a workbench that was started before the product id was added.
            if (-not $session.product -and $session.PSObject.Properties.Name -contains 'user') {
                $homePage = Invoke-WebRequest $trayState.Url -TimeoutSec 2 -MaximumRedirection 0 -UseBasicParsing
                if ($homePage.Content -cmatch '<title>研录 · 本地科研工作台</title>' -and
                    $homePage.Content -cmatch 'id="workspace-shell"') { return 'running' }
            }
        }
        return 'occupied'
    } catch {
        if ($_.Exception.Response) { return 'occupied' }
        if ($trayState.Child -and -not $trayState.Child.HasExited) { return 'starting' }
        if (Test-WorkbenchListener) { return 'occupied' }
        return 'stopped'
    }
}

if ($Status) {
    @{ status = (Get-WorkbenchStatus); url = $trayState.Url } | ConvertTo-Json -Compress
    exit
}

function Find-WorkbenchBrowser {
    $candidates = @($env:YANLU_BROWSER_BIN)
    foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LocalAppData)) {
        if ($base) {
            $candidates += Join-Path $base 'Google\Chrome\Application\chrome.exe'
            $candidates += Join-Path $base 'Microsoft\Edge\Application\msedge.exe'
        }
    }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            return [IO.Path]::GetFullPath($candidate)
        }
    }
}

function Get-WorkbenchNode {
    $bundled = Join-Path $WorkbenchRoot 'runtime\node.exe'
    if ([IO.File]::Exists($bundled)) { return $bundled }
    return (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source
}

function Get-WorkbenchDataDirectory {
    if ($env:YANLU_DATA_DIR) {
        if ([IO.Path]::IsPathRooted($env:YANLU_DATA_DIR)) { return [IO.Path]::GetFullPath($env:YANLU_DATA_DIR) }
        return [IO.Path]::GetFullPath((Join-Path $WorkbenchRoot $env:YANLU_DATA_DIR))
    }
    if ($env:YANLU_HOSTED -eq '1') { return (Join-Path $WorkbenchRoot 'data-hosted') }
    return (Join-Path $WorkbenchRoot 'data')
}

function Get-TrayPreferenceFile {
    if ($env:YANLU_TRAY_PREFERENCE) { return $env:YANLU_TRAY_PREFERENCE }
    # Older MSI launchers do not pass the preference location to an updated tray.
    $marker = Join-Path $WorkbenchRoot 'yanlu-install.json'
    if ([IO.File]::Exists($marker) -and [IO.File]::Exists((Join-Path $WorkbenchRoot 'runtime\node.exe'))) {
        try { $profileName = ([IO.File]::ReadAllText($marker) | ConvertFrom-Json).profile }
        catch { $profileName = $null }
        if ($profileName -is [string] -and $profileName -cmatch '^[a-z0-9][a-z0-9-]{0,59}$') {
            $local = $env:LOCALAPPDATA
            if (-not $local) { $local = Join-Path $env:USERPROFILE 'AppData\Local' }
            return (Join-Path $local "Yanlu\Workbench\$profileName\tray-preference.json")
        }
    }
    return (Join-Path (Get-WorkbenchDataDirectory) 'tray-preference.json')
}

function Read-TrayVisibility {
    param([string]$Path, [bool]$Previous)
    try {
        $share = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
        $file = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, $share)
        $text = [IO.StreamReader]::new($file)
        try { if ($file.Length -le 4096) { $serialized = $text.ReadToEnd() } }
        finally { $text.Dispose() }
    } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {
        return $true
    } catch { return $Previous }
    try {
        if ($serialized) {
            $value = $serialized | ConvertFrom-Json
            if ($value.showTrayIcon -is [bool]) { return $value.showTrayIcon }
        }
    } catch { }
    return $true
}

function Start-Workbench {
    $status = Get-WorkbenchStatus
    if ($status -eq 'running') { return }
    if ($status -eq 'occupied') { throw '工作台端口被其它服务占用。' }
    if ($status -eq 'stopped') {
        $node = Get-WorkbenchNode
        $script = Join-Path $WorkbenchRoot 'launch.mjs'
        $start = @{ FilePath = $node; ArgumentList = ('"' + $script + '"')
            WorkingDirectory = $WorkbenchRoot; WindowStyle = 'Hidden'; PassThru = $true }
        $trayState.Child = Start-Process @start
    }
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        $status = Get-WorkbenchStatus
        if ($status -eq 'running') { return }
        if ($status -eq 'occupied') { throw '工作台端口被其它服务占用。' }
        if ($trayState.Child.HasExited) { throw '工作台启动失败。请运行 Start.cmd 查看启动信息。' }
        Start-Sleep -Milliseconds 300
    }
    throw '工作台尚未就绪。'
}

function Get-TrayWorkerStatus {
    $child = $desktopWorker.Child
    if ($child -and -not $child.HasExited) { return 'running' }
    if (-not [IO.File]::Exists($desktopWorker.Credentials)) { return 'unconfigured' }
    if (-not $child) { return 'idle' }
    if ($child.ExitCode -ne 0) { return 'failed' }
    return 'stopped'
}

function Start-TrayWorker {
    $status = Get-TrayWorkerStatus
    if ($status -eq 'running' -or $status -eq 'unconfigured') { return }
    if ($desktopWorker.Child) { $desktopWorker.Child.Dispose(); $desktopWorker.Child = $null }
    $script = Join-Path $WorkbenchRoot 'desktop-worker.mjs'
    $process = [Diagnostics.ProcessStartInfo]::new()
    $process.FileName = Get-WorkbenchNode
    $process.Arguments = '"{0}" run-tray "{1}" "{2}"' -f $script, $desktopWorker.Credentials, $desktopWorker.Settings
    $process.WorkingDirectory = $WorkbenchRoot
    $process.UseShellExecute = $false
    $process.RedirectStandardInput = $true
    $process.CreateNoWindow = $true
    $desktopWorker.Child = [Diagnostics.Process]::Start($process)
}

function Stop-TrayWorker {
    $child = $desktopWorker.Child
    if (-not $child) { return }
    try {
        if ($child.HasExited) { return }
        try {
            $child.StandardInput.WriteLine('shutdown')
            $child.StandardInput.Close()
        } catch [IO.IOException] {
            # The work process can close its input while the tray is exiting.
        }
        if (-not $child.WaitForExit(8000)) {
            try { $child.Kill() }
            catch [InvalidOperationException] { if (-not $child.HasExited) { throw } }
            [void]$child.WaitForExit(2000)
        }
    } finally {
        $child.Dispose()
        $desktopWorker.Child = $null
    }
}

function Update-TrayWorkerMenu {
    $status = Get-TrayWorkerStatus
    $workerItem.Visible = $status -ne 'unconfigured'
    $workerStartItem.Visible = $status -in @('idle', 'stopped', 'failed')
    $workerStartItem.Text = if ($status -eq 'idle') { '启动桌面工作进程' } else { '重新启动桌面工作进程' }
    $workerItem.Text = @{
        idle = '桌面工作进程未启动'; running = '桌面工作进程正在运行'; stopped = '桌面工作进程已退出'
        failed = '桌面工作进程启动失败或异常退出'; unconfigured = ''
    }[$status]
}

function Open-Workbench {
    param([switch]$DefaultBrowser)
    Start-Workbench
    if (-not $DefaultBrowser) {
        $browser = Find-WorkbenchBrowser
        if ($browser) {
            $port = ([uri]$trayState.Url).Port
            $profile = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) "Yanlu\Workbench\profiles\$port"
            $arguments = '--app="{0}" --user-data-dir="{1}" --no-first-run --no-default-browser-check --disable-sync' -f $trayState.Url, $profile
            Start-Process -FilePath $browser -ArgumentList $arguments
            return
        }
    }
    $open = New-Object System.Diagnostics.ProcessStartInfo
    $open.FileName = $trayState.Url
    $open.UseShellExecute = $true
    [void][System.Diagnostics.Process]::Start($open)
}

function Get-TrayInstallationId {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $path = $WorkbenchRoot.TrimEnd('\').ToUpperInvariant()
        $digest = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($path))
        return [BitConverter]::ToString($digest, 0, 12).Replace('-', '').ToLowerInvariant()
    } finally { $sha.Dispose() }
}

function Update-LoginShortcut {
    param([string]$Directory, [ValidateSet('status', 'enable', 'disable')][string]$Action = 'status')
    if (-not $Directory -or -not [IO.Directory]::Exists($Directory)) { throw '无法使用当前用户的启动文件夹。' }
    $installation = Get-TrayInstallationId
    $shortcutPath = Join-Path $Directory "Yanlu Workbench $installation.lnk"
    $label = "Yanlu Workbench login $installation"
    $hostPath = Join-Path $PSHOME 'powershell.exe'
    $launcher = Join-Path $WorkbenchRoot 'desktop-launcher.mjs'
    $quotedLauncher = $launcher.Replace("'", "''")
    $arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -Command "$env:YANLU_DESKTOP_LOGIN = ''1''; & ''{0}'' ''{1}''"'
    $installedEntry = Join-Path $WorkbenchRoot 'StartInstalled.ps1'
    $installedArguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command "$env:YANLU_DESKTOP_LOGIN = ''1''; & ''{0}''"' -f $installedEntry.Replace("'", "''")
    $existing = Get-Item -LiteralPath $shortcutPath -Force -ErrorAction SilentlyContinue
    if ($existing) {
        if ($existing.PSIsContainer -or ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw '该启动项名称已被使用。'
        }
        $shell = New-Object -ComObject WScript.Shell
        $link = $shell.CreateShortcut($shortcutPath)
        $template = [regex]::Escape(($arguments -f '<node-path>', $quotedLauncher))
        $pattern = '\A' + $template.Replace('<node-path>', '(?<node>(?:[^''"\r\n]|'''')+)') + '\z'
        $invocation = [regex]::Match($link.Arguments, $pattern)
        $executable = $invocation.Groups['node'].Value.Replace("''", "'")
        $recognizesEntry = $link.Arguments -ceq $installedArguments -or $executable -match '^(?:[a-z]:\\|\\\\)(?:.+\\)?node\.exe$'
        if ($link.Description -cne $label -or $link.TargetPath -ine $hostPath -or
            $link.WorkingDirectory.TrimEnd('\') -ine $WorkbenchRoot.TrimEnd('\') -or
            -not $recognizesEntry) { throw '该启动项名称已被使用。' }
        if ($Action -eq 'disable') { [IO.File]::Delete($shortcutPath); return $false }
        return $true
    }
    if ($Action -ne 'enable') { return $false }

    if (-not [IO.File]::Exists($launcher)) { throw '找不到工作台启动器。' }
    $shortcutArguments = if ([IO.File]::Exists($installedEntry) -and [IO.File]::Exists((Join-Path $WorkbenchRoot 'yanlu-install.json'))) {
        $installedArguments
    } else {
        $arguments -f (Get-WorkbenchNode).Replace("'", "''"), $quotedLauncher
    }
    $staged = Join-Path ([IO.Path]::GetTempPath()) ('yanlu-login-' + [guid]::NewGuid().ToString('N') + '.lnk')
    try {
        $shell = New-Object -ComObject WScript.Shell
        $link = $shell.CreateShortcut($staged)
        $link.Description = $label
        $link.TargetPath = $hostPath
        $link.Arguments = $shortcutArguments
        $link.WorkingDirectory = $WorkbenchRoot.TrimEnd('\')
        $link.WindowStyle = 7
        $link.Save()
        [IO.File]::Move($staged, $shortcutPath)
        return $true
    } finally { [IO.File]::Delete($staged) }
}

if ($RemoveLoginOnly) {
    $directory = [Environment]::GetFolderPath('Startup')
    if ($directory -and [IO.Directory]::Exists($directory)) {
        [void](Update-LoginShortcut -Directory $directory -Action disable)
    }
    return
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$startedAtLogin = $env:YANLU_DESKTOP_LOGIN -eq '1'
$startupDirectory = [Environment]::GetFolderPath('Startup')
$trayMutex = [Threading.Mutex]::new($false, ('Local\Yanlu.Tray.' + (Get-TrayInstallationId)))
try { $ownsTray = $trayMutex.WaitOne(0) }
catch [Threading.AbandonedMutexException] { $ownsTray = $true }
if (-not $ownsTray) {
    $trayMutex.Dispose()
    if (-not $startedAtLogin) { Open-Workbench }
    return
}

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = [System.Drawing.SystemIcons]::Application
$notify.Text = '研录科研工作台'
$trayPreferenceFile = Get-TrayPreferenceFile
$workerDirectory = $env:LOCALAPPDATA
if (-not $workerDirectory) { $workerDirectory = [Environment]::GetFolderPath('LocalApplicationData') }
$desktopWorker = @{
    Credentials = Join-Path $workerDirectory 'YanluDesktopDevice.json'
    Settings = Join-Path $workerDirectory 'YanluDesktopWorker.json'
    Child = $null
}
$trayPreferenceTimer = New-Object System.Windows.Forms.Timer
$trayPreferenceTimer.Interval = 600
$trayPreferenceTimer.Add_Tick({
    $visible = Read-TrayVisibility -Path $trayPreferenceFile -Previous $notify.Visible
    if ($notify.Visible -ne $visible) { $notify.Visible = $visible }
})
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$serviceItem = $menu.Items.Add('检查工作台状态')
$serviceItem.Enabled = $false
$startItem = $menu.Items.Add('启动工作台服务')
$workerItem = $menu.Items.Add('桌面工作进程')
$workerItem.Enabled = $false
$workerStartItem = $menu.Items.Add('启动桌面工作进程')
$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null
$openItem = $menu.Items.Add('打开研录')
$browserItem = $menu.Items.Add('在默认浏览器打开')
$dataItem = $menu.Items.Add('打开数据目录')
$loginItem = $menu.Items.Add('登录 Windows 时启动')
$exitItem = $menu.Items.Add('退出托盘')
$notify.ContextMenuStrip = $menu
$menu.Add_Opening({
    $status = Get-WorkbenchStatus
    $serviceItem.Text = @{
        running = '工作台已就绪'; starting = '工作台正在启动'
        stopped = '工作台未运行'; occupied = '工作台端口被占用'
    }[$status]
    $startItem.Visible = $status -eq 'stopped'
    Update-TrayWorkerMenu
    try {
        $loginItem.Checked = Update-LoginShortcut -Directory $startupDirectory
        $loginItem.Enabled = $true
    } catch {
        $loginItem.Checked = $false
        $loginItem.Enabled = $false
    }
})
$startItem.Add_Click({
    try { Start-Workbench }
    catch { [void][System.Windows.Forms.MessageBox]::Show($_.Exception.Message, '研录') }
})
$workerStartItem.Add_Click({
    try { Start-TrayWorker }
    catch { [void][System.Windows.Forms.MessageBox]::Show($_.Exception.Message, '研录') }
})
$openAction = {
    try { Open-Workbench }
    catch { [void][System.Windows.Forms.MessageBox]::Show($_.Exception.Message, '研录') }
}
$openItem.Add_Click($openAction)
$browserItem.Add_Click({
    try { Open-Workbench -DefaultBrowser }
    catch { [void][System.Windows.Forms.MessageBox]::Show($_.Exception.Message, '研录') }
})
$notify.Add_DoubleClick($openAction)
$dataItem.Add_Click({
    $folder = Get-WorkbenchDataDirectory
    if (Test-Path -LiteralPath $folder -PathType Container) {
        $open = New-Object System.Diagnostics.ProcessStartInfo
        $open.FileName = $folder
        $open.UseShellExecute = $true
        [void][System.Diagnostics.Process]::Start($open)
    }
})
$loginItem.Add_Click({
    try {
        $change = if ($loginItem.Checked) { 'disable' } else { 'enable' }
        $loginItem.Checked = Update-LoginShortcut -Directory $startupDirectory -Action $change
    } catch { [void][System.Windows.Forms.MessageBox]::Show($_.Exception.Message, '研录') }
})
$exitItem.Add_Click({
    $notify.Visible = $false
    [System.Windows.Forms.Application]::Exit()
})

$notify.Visible = Read-TrayVisibility -Path $trayPreferenceFile -Previous $true
try {
    if ([IO.File]::Exists($desktopWorker.Settings)) {
        try { Start-TrayWorker } catch { Write-Warning $_.Exception.Message }
    }
    if ($startedAtLogin) {
        try { Start-Workbench } catch { Write-Warning $_.Exception.Message }
    } else { & $openAction }
    $trayPreferenceTimer.Start()
    [System.Windows.Forms.Application]::Run()
} finally {
    Stop-TrayWorker
    $trayPreferenceTimer.Dispose()
    $notify.Dispose()
    $menu.Dispose()
    $trayMutex.ReleaseMutex()
    $trayMutex.Dispose()
}
