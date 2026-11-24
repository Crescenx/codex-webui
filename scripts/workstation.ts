import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { powershell, psQuote } from './open.ts';
import { proxyCheckUrl } from '../server/proxy-ready.ts';

const { values } = parseArgs({ options: { clash: { type: 'string' }, replace: { type: 'boolean' } } });
const distro = process.env.WSL_DISTRO_NAME;
if (!distro) throw new Error('Install the workstation from its WSL distribution.');
const project = fileURLToPath(new URL('..', import.meta.url));
const windowsSource = execFileSync('wslpath', ['-w', fileURLToPath(new URL('./Start-CodexWorkstation.ps1', import.meta.url))], { encoding: 'utf8' }).trim();
const config = {
  distro, user: os.userInfo().username, shell: os.userInfo().shell || '/bin/sh',
  node: existsSync(path.join(os.homedir(), '.local/bin/node')) ? path.join(os.homedir(), '.local/bin/node') : process.execPath,
  openScript: path.join(project, 'scripts/open.ts'),
  proxyUrl: process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || 'http://127.0.0.1:7897',
  probeUrl: process.env.VIEWER_PROXY_CHECK_URL || proxyCheckUrl,
};
if (new URL(config.probeUrl).protocol !== 'https:') throw new Error('Windows proxy probe must use HTTPS.');
const unitQuote = (value: string) => '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('\n', '\\n') + '"';
const dropInDirectory = path.join(os.homedir(), '.config/systemd/user/codex-viewer.service.d');
const dropIn = path.join(dropInDirectory, 'proxy-first.conf');
const content = `[Service]\nEnvironment=VIEWER_REQUIRE_PROXY=1\nEnvironment=${unitQuote('HTTPS_PROXY=' + config.proxyUrl)}\nEnvironment=${unitQuote('VIEWER_PROXY_CHECK_URL=' + config.probeUrl)}\nEnvironmentFile=-%h/.config/workstation/environment\nExecStartPre=/usr/bin/mountpoint -q /scratch\nExecStartPre=${unitQuote(config.node)} ${unitQuote(path.join(project, 'scripts/wait-proxy.ts'))}\nTimeoutStartSec=infinity\n`;
const noProxy = [...new Set(['localhost', '127.0.0.1', '::1', ...(process.env.NO_PROXY || process.env.no_proxy || '').split(',')].filter(Boolean))].join(',');
const temporary = process.env.TMPDIR || '/scratch/tmp';
const managedEnvironment = { VIEWER_REQUIRE_PROXY: '1', VIEWER_PROXY_CHECK_URL: config.probeUrl, HTTPS_PROXY: config.proxyUrl, HTTP_PROXY: config.proxyUrl, https_proxy: config.proxyUrl, http_proxy: config.proxyUrl, NO_PROXY: noProxy, no_proxy: noProxy, TMPDIR: temporary, TMP: temporary, JOBLIB_TEMP_FOLDER: temporary, PYTEST_DEBUG_TEMPROOT: temporary, WSL_DISTRO_NAME: distro };
const dataDirectory = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'), 'codex-viewer');
if (existsSync(dropIn) && !values.replace && await readFile(dropIn, 'utf8') !== content) throw new Error('Workstation proxy drop-in already exists; inspect it, then use --replace.');

console.log(powershell(`
$ErrorActionPreference = 'Stop'
# Store upgrades replace the process's versioned path; persist its execution alias instead.
$pwsh = (Get-Command pwsh.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$directory = Join-Path $env:LOCALAPPDATA 'CodexWorkstation'
$scriptPath = Join-Path $directory 'Start-CodexWorkstation.ps1'
$configPath = Join-Path $directory 'config.json'
$replace = ${values.replace ? '$true' : '$false'}
if (((Test-Path -LiteralPath $scriptPath) -or (Test-Path -LiteralPath $configPath)) -and !$replace) { throw 'Workstation already installed; inspect its configuration and use --replace to update.' }
$settings = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(JSON.stringify(config)).toString('base64')}')) | ConvertFrom-Json
if (Test-Path -LiteralPath $configPath) {
    $old = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
    if ($old.distro -ne $settings.distro -or $old.user -ne $settings.user) { throw 'Existing workstation belongs to another WSL distribution or user.' }
}
$clash = ${values.clash ? psQuote(values.clash) : '$null'}
if (!$clash -and $old) { $clash = $old.clashExecutable }
if (!$clash) { $clash = (Get-Process -Name 'clash-verge' -ErrorAction SilentlyContinue | Select-Object -First 1).Path }
if (!$clash) {
    $clash = @((Join-Path $env:ProgramFiles 'Clash Verge\\clash-verge.exe'), (Join-Path $env:LOCALAPPDATA 'Programs\\Clash Verge\\clash-verge.exe')) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
}
if (!$clash -or $clash.StartsWith('\\\\') -or !(Test-Path -LiteralPath $clash -PathType Leaf)) { throw 'Cannot locate Clash. Pass --clash with its Windows executable path.' }
$settings | Add-Member -NotePropertyName clashExecutable -NotePropertyValue $clash
$taskName = 'Codex-Workstation'
$description = 'Prepare proxy before WSL and keep the Codex workstation ready'
$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing -and (!$replace -or $existing.Description -ne $description)) { throw 'Existing startup task was not replaced; inspect it first.' }
$shell = New-Object -ComObject WScript.Shell
$terminalPath = Join-Path ([Environment]::GetFolderPath('Programs')) 'Codex Workstation Terminal.lnk'
$statusPath = Join-Path ([Environment]::GetFolderPath('Programs')) 'Codex Workstation Status.lnk'
foreach ($link in @($terminalPath, $statusPath)) {
    if ((Test-Path -LiteralPath $link) -and (!$replace -or $shell.CreateShortcut($link).Description -ne $description)) { throw ('Existing workstation shortcut was not replaced: ' + $link) }
}
[void](New-Item -ItemType Directory -Force -Path $directory)
# Installation runs from an already-active WSL. Runtime only reads the resulting Windows-local copy.
Copy-Item -LiteralPath ${psQuote(windowsSource)} -Destination $scriptPath -Force
[IO.File]::WriteAllText($configPath, ($settings | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
$body = "& '" + $scriptPath.Replace("'", "''") + "' -Mode Background -Config '" + $configPath.Replace("'", "''") + "'"
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($body))
$action = New-ScheduledTaskAction -Execute $pwsh -Argument ('-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ' + $encoded)
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$taskSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$task = New-ScheduledTask -Action $action -Trigger $trigger -Principal $principal -Settings $taskSettings -Description $description
Register-ScheduledTask -TaskName $taskName -InputObject $task -Force | Out-Null
foreach ($entry in @(@{path=$terminalPath;mode='Terminal'}, @{path=$statusPath;mode='Status'})) {
    $shortcut = $shell.CreateShortcut($entry.path)
    $shortcut.TargetPath = $pwsh
    $actionBody = "& '" + $scriptPath.Replace("'", "''") + "' -Mode " + $entry.mode
    $actionEncoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($actionBody))
    $shortcut.Arguments = '-NoLogo -NoProfile ' + $(if ($entry.mode -eq 'Status') { '-NoExit ' } else { '' }) + '-EncodedCommand ' + $actionEncoded
    $shortcut.WorkingDirectory = $env:USERPROFILE
    $shortcut.Description = $description
    $shortcut.Save()
}
Write-Output ('Installed proxy-first Windows launcher: ' + $scriptPath)
Write-Output 'Login task installed, not started. Existing WSL and tasks were left running.'
`));
await mkdir(dropInDirectory, { recursive: true });
await writeFile(dropIn, content, { mode: 0o600 });
await mkdir(dataDirectory, { recursive: true });
await writeFile(path.join(dataDirectory, 'workstation.json'), JSON.stringify({ env: managedEnvironment }, null, 2) + '\n', { mode: 0o600 });
execFileSync('/usr/bin/systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
execFileSync(process.execPath, [path.join(project, 'scripts/shortcut.ts'), ...(values.replace ? ['--replace'] : [])], { stdio: 'inherit' });
console.log('Proxy gate installed for the next service start; the active service was not restarted.');
