param(
    [ValidateSet('Background', 'Viewer', 'Terminal', 'Status', 'Cancel')]
    [string]$Mode = 'Viewer',
    [string]$Config = (Join-Path $PSScriptRoot 'config.json')
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

function Write-WorkstationStatus([string]$Phase, [string]$Message) {
    $state = @{ phase = $Phase; message = $Message; updatedAt = [DateTime]::UtcNow.ToString('o'); pid = $PID }
    $temporary = $script:statePath + '.' + $PID + '.tmp'
    [IO.File]::WriteAllText($temporary, ($state | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath $temporary -Destination $script:statePath -Force
    Write-Host $Message
}

function Test-WorkstationCancelled {
    if (Test-Path -LiteralPath $script:cancelPath) {
        $cancelledAt = [long][IO.File]::ReadAllText($script:cancelPath)
        if ($cancelledAt -ge $script:startedAt) { throw [OperationCanceledException]::new('Workstation startup cancelled; running WSL and tasks were left alone.') }
    }
}

function Test-WorkstationProxy($Settings) {
    $code = & "$env:WINDIR\System32\curl.exe" --silent --output NUL --write-out '%{http_code}' --proxy $Settings.proxyUrl --noproxy '' --connect-timeout 10 --max-time 20 $Settings.probeUrl 2>$null
    return $LASTEXITCODE -eq 0 -and $code -eq '204'
}

function Wait-WorkstationProxy($Settings) {
    for (;;) {
        Test-WorkstationCancelled
        $name = [IO.Path]::GetFileNameWithoutExtension($Settings.clashExecutable)
        $running = Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Settings.clashExecutable }
        if (!$running) { Start-Process -FilePath $Settings.clashExecutable | Out-Null }
        if (Test-WorkstationProxy $Settings) {
            Test-WorkstationCancelled
            Write-WorkstationStatus 'proxy-ready' 'Windows proxy check passed; WSL may now start.'
            return
        }
        Write-WorkstationStatus 'waiting-proxy' 'Waiting for a successful HTTPS request through the proxy; WSL has not been started by this launcher.'
        Start-Sleep -Seconds 2
    }
}

function Quote-WorkstationShell([string]$Value) {
    return "'" + $Value.Replace("'", [string]::Concat("'", [char]34, "'", [char]34, "'")) + "'"
}

function Start-WorkstationWsl($Settings, [string]$OpenMode) {
    Test-WorkstationCancelled
    $command = 'exec ' + (Quote-WorkstationShell $Settings.node) + ' ' + (Quote-WorkstationShell $Settings.openScript) + ' ' + $OpenMode
    Write-WorkstationStatus 'starting-wsl' 'Windows proxy is ready; waiting for the Linux proxy check and Viewer.'
    & "$env:WINDIR\System32\wsl.exe" -d $Settings.distro -u $Settings.user -e $Settings.shell -lc $command | ForEach-Object {
        if ($_ -eq 'Codex Viewer is ready.') { Write-WorkstationStatus 'ready' 'Codex Viewer is ready.' }
        else { Write-Host $_ }
    }
    if ($LASTEXITCODE -ne 0) { throw 'WSL or Viewer startup failed. Check the user-service journal in WSL.' }
}

function Start-CodexWorkstation {
    if ($Config.StartsWith('\\') -or ![IO.Path]::IsPathRooted($Config)) { throw 'Workstation configuration must be on a local Windows drive.' }
    $script:statePath = Join-Path (Split-Path -Parent $Config) 'status.json'
    $script:cancelPath = Join-Path (Split-Path -Parent $Config) 'cancel.txt'
    $script:startedAt = [DateTime]::UtcNow.Ticks
    if ($Mode -eq 'Status') { if (Test-Path -LiteralPath $script:statePath) { Get-Content -LiteralPath $script:statePath }; return }
    if ($Mode -eq 'Cancel') { [IO.File]::WriteAllText($script:cancelPath, [DateTime]::UtcNow.Ticks.ToString()); Write-Host 'Pending startup cancellation requested; running work is unchanged.'; return }
    $settings = Get-Content -LiteralPath $Config -Raw | ConvertFrom-Json
    foreach ($name in @('distro', 'user', 'shell', 'node', 'openScript', 'clashExecutable', 'proxyUrl', 'probeUrl')) {
        if ($settings.$name -isnot [string] -or [string]::IsNullOrWhiteSpace($settings.$name) -or $settings.$name -match '[\r\n]') { throw "Missing or invalid workstation setting: $name" }
    }
    if ($settings.clashExecutable.StartsWith('\\') -or ![IO.Path]::IsPathRooted($settings.clashExecutable) -or !(Test-Path -LiteralPath $settings.clashExecutable -PathType Leaf)) { throw 'Clash executable must exist on a local Windows drive.' }
    if (([uri]$settings.probeUrl).Scheme -ne 'https') { throw 'The Windows proxy probe must use HTTPS.' }
    if (([uri]$settings.proxyUrl).Scheme -notin @('http', 'https', 'socks5', 'socks5h')) { throw 'Invalid proxy URL.' }
    $identity = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($Config)))
    $mutex = [Threading.Mutex]::new($false, ('Local\CodexWorkstation-' + $identity))
    $locked = $false
    try {
        while (!$locked) {
            Test-WorkstationCancelled
            try { $locked = $mutex.WaitOne(500) } catch [Threading.AbandonedMutexException] { $locked = $true }
        }
        Wait-WorkstationProxy $settings
    } finally { if ($locked) { $mutex.ReleaseMutex() }; $mutex.Dispose() }
    # Initialization is finished before the long-running holder takes ownership.
    if ($Mode -ne 'Background') {
        $body = '& ' + "'" + $PSCommandPath.Replace("'", "''") + "' -Mode Background -Config '" + $Config.Replace("'", "''") + "'"
        $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($body))
        Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList @('-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', $encoded) -WindowStyle Hidden | Out-Null
    }
    if ($Mode -eq 'Terminal') {
        Start-WorkstationWsl $settings '--ready-only'
        & "$env:WINDIR\System32\wsl.exe" -d $settings.distro -u $settings.user --cd '~' -e $settings.shell -l
        if ($LASTEXITCODE -ne 0) { throw 'WSL terminal failed.' }
    } elseif ($Mode -eq 'Background') { Start-WorkstationWsl $settings '--background' }
    else { Start-WorkstationWsl $settings '--open-only' }
}

if ($MyInvocation.InvocationName -ne '.') {
    try { Start-CodexWorkstation }
    catch {
        if ($script:statePath) { Write-WorkstationStatus $(if ($_.Exception -is [OperationCanceledException]) { 'cancelled' } else { 'failed' }) $_.Exception.Message }
        Write-Error $_ -ErrorAction Continue
        exit 1
    }
}
