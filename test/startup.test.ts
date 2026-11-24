import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { launchUrl, psQuote, waitForViewer, powershell, holderCommand } from '../scripts/open.ts';
import { readFile } from 'node:fs/promises';
import timers from 'node:timers/promises';
import { serve } from '../server/main.ts';
import { AppServer } from '../server/adapter.ts';

test('Windows launcher uses PowerShell 7 from PATH or the explicit installation path', t => {
  const saved = process.env.VIEWER_PWSH;
  let command = '';
  t.mock.method(childProcess, 'execFileSync', (file: string, args: string[]) => {
    command = file;
    assert.deepEqual(args.slice(0, 4), ['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand']);
    assert.ok(Buffer.from(args[4], 'base64').toString('utf16le').endsWith('Write-Output VIEWER_OK'));
    return 'VIEWER_OK\r\n';
  });
  syncBuiltinESMExports();
  try {
    delete process.env.VIEWER_PWSH;
    assert.equal(powershell('Write-Output VIEWER_OK'), 'VIEWER_OK'); assert.equal(command, 'pwsh.exe');
    process.env.VIEWER_PWSH = '/mnt/c/Program Files/PowerShell/7/pwsh.exe';
    powershell('Write-Output VIEWER_OK'); assert.equal(command, process.env.VIEWER_PWSH);
  } finally {
    if (saved === undefined) delete process.env.VIEWER_PWSH; else process.env.VIEWER_PWSH = saved;
    t.mock.restoreAll(); syncBuiltinESMExports();
  }
});

test('shortcut installation persists the resolved PowerShell command instead of its versioned process path', async t => {
  const distro = process.env.WSL_DISTRO_NAME;
  const argv = process.argv;
  let installation = '';
  try {
    process.env.WSL_DISTRO_NAME = 'Test Ubuntu';
    process.argv = [process.execPath, path.resolve('scripts/shortcut.ts'), '--replace'];
    t.mock.method(childProcess, 'execFileSync', (file: string, args: string[]) => {
      if (file === 'wslpath') return 'C:\\viewer\\icon.ico';
      assert.equal(args[3], '-EncodedCommand');
      const script = Buffer.from(args[4], 'base64').toString('utf16le');
      if (script.includes('$entry=Join-Path')) return 'C:\\Users\\test\\AppData\\Local\\CodexWorkstation\\Start-CodexWorkstation.ps1';
      installation = script;
      return 'installed';
    });
    syncBuiltinESMExports();
    await import('../scripts/shortcut.ts');
    assert.ok(installation.includes('$pwsh = (Get-Command pwsh.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source'));
    assert.ok(installation.includes('$shortcut.TargetPath = $pwsh'));
    assert.doesNotMatch(installation, /Get-Process -Id \$PID/);
    assert.ok(installation.includes("GetFolderPath('Desktop')"));
    assert.ok(installation.includes("GetFolderPath('Programs')"));
  } finally {
    process.argv = argv;
    if (distro === undefined) delete process.env.WSL_DISTRO_NAME; else process.env.WSL_DISTRO_NAME = distro;
    t.mock.restoreAll(); syncBuiltinESMExports();
  }
});

test('launcher authenticates the node and rereads its URL without allocating browser sessions', async () => {
  const token = 'a'.repeat(43);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-startup-'));
  const file = path.join(dir, 'url');
  let requests = 0, browserLogins = 0;
  const peerToken = 'c'.repeat(43);
  const server = createServer(async (req, res) => {
    if (req.url?.startsWith('/?token=')) { browserLogins++; res.writeHead(303, { Location: '/' }).end(); return; }
    requests++;
    assert.equal(req.url, '/api/host');
    if (req.headers.authorization === 'Bearer ' + peerToken) res.end(JSON.stringify({ id: 'node-a', protocolVersion: 1 }));
    else {
      await writeFile(file, url);
      await writeFile(dir + '/peer.json', JSON.stringify({ id: 'node-a', protocolVersion: 1, origin, token: peerToken }), { mode: 0o600 });
      res.writeHead(401).end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`, url = `${origin}/?token=${token}`;
  try {
    assert.equal(launchUrl(url + '\n'), url);
    for (const bad of [url.replace('127.0.0.1', 'example.com'), url.replace('http:', 'https:'), url + "'; calc.exe", url + '&redirect=https://example.com', url.replace(/:\d+\//, ':0/'), url.replace(/:\d+\//, ':65536/')]) {
      assert.throws(() => launchUrl(bad));
    }
    assert.equal(psQuote("a'b$(calc.exe)"), "'a''b$(calc.exe)'");
    await writeFile(file, url.replace(token, 'b'.repeat(43)));
    await writeFile(dir + '/peer.json', JSON.stringify({ id: 'node-a', protocolVersion: 1, origin, token: 'b'.repeat(43) }), { mode: 0o600 });
    assert.equal(await waitForViewer(file, 3000), url);
    assert.equal(requests, 2);
    assert.equal(browserLogins, 0);
    await assert.rejects(waitForViewer(path.join(dir, 'missing'), 10), /did not become ready/);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('readiness can poll beyond the browser session limit without consuming a login', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-startup-poll-'));
  const origin = 'http://127.0.0.1:8787', token = 'p'.repeat(43), url = origin + '/?token=' + 'a'.repeat(43);
  let probes = 0, logins = 0;
  await writeFile(dir + '/url', url);
  await writeFile(dir + '/peer.json', JSON.stringify({ id: 'node-a', protocolVersion: 1, origin, token }), { mode: 0o600 });
  t.mock.method(globalThis, 'fetch', async (target: string | URL | Request, init?: RequestInit) => {
    if (String(target).includes('?token=')) { logins++; return new Response(null, { status: 303, headers: { location: '/' } }); }
    assert.equal(String(target), origin + '/api/host');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + token);
    probes++;
    return Response.json({ id: 'node-a', protocolVersion: 1 }, { status: probes > 40 ? 200 : 503 });
  });
  t.mock.method(timers, 'setTimeout', async () => {}); syncBuiltinESMExports();
  try {
    const ready = await waitForViewer(dir + '/url');
    assert.equal(ready, url); assert.equal(probes, 41); assert.equal(logins, 0);
    await writeFile(dir + '/peer.json', '{}');
    await assert.rejects(waitForViewer(dir + '/url'), /Invalid peer credentials/);
    assert.equal(logins, 0, 'a broken private credential file must never fall back to browser authentication');
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(dir, { recursive: true, force: true }); }
});

test('pre-peer-auth readiness uses only the health endpoint', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-startup-legacy-'));
  let logins = 0;
  const server = createServer((req, res) => {
    if (req.url === '/healthz') { res.end('{"ok":true}'); return; }
    logins++; res.writeHead(401).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/?token=` + 'a'.repeat(43);
  try {
    await writeFile(dir + '/url', url);
    assert.equal(await waitForViewer(dir + '/url', 2000), url); assert.equal(logins, 0);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await rm(dir, { recursive: true, force: true }); }
});

test('repeated real readiness checks preserve an existing browser login', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'viewer-startup-sessions-'));
  const app = await serve({ roots: [dir], dataDir: dir + '/data', runtimeDir: dir + '/run', port: 0, adapter: new AppServer({ command: process.execPath, args: [path.resolve('test/fake-codex.ts')] }) });
  let logins = 0;
  app.server.on('request', req => { if (req.url?.startsWith('/?token=')) logins++; });
  try {
    const login = await fetch(app.launchUrl, { redirect: 'manual' });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]; await login.body?.cancel();
    for (let i = 0; i < 41; i++) assert.equal(await waitForViewer(dir + '/run/url', 2000), app.launchUrl);
    assert.equal(logins, 1, 'only the browser itself allocated a browser session');
    const stillSignedIn = await fetch(app.origin + '/api/watchdogs', { headers: { cookie } });
    assert.equal(stillSignedIn.status, 200); await stillSignedIn.body?.cancel();
  } finally { await app.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('normal readiness waiting can be cancelled without an overall startup deadline', async () => {
  const controller = new AbortController();
  const waiting = waitForViewer('/nonexistent/viewer-url', undefined, controller.signal);
  controller.abort();
  await assert.rejects(waiting, /abort/i);
});

test('WSL holder survives activation and reload, then releases on an explicit service stop', () => {
  const command = holderCommand.replaceAll('/usr/bin/systemctl', 'viewer_test_systemctl').replaceAll('/usr/bin/sleep', 'viewer_test_sleep');
  const setup = 'viewer_step=0; viewer_test_systemctl(){ case "$viewer_step" in 0) echo active;;1) echo activating;;2) echo reloading;;*) echo inactive;;esac; }; viewer_test_sleep(){ echo "held:$viewer_step"; viewer_step=$((viewer_step+1)); }; ';
  const result = childProcess.spawnSync('/bin/sh', ['-c', setup + command], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'held:0\nheld:1\nheld:2\n');
  for (const state of ['inactive', 'failed', 'deactivating']) {
    const stopped = childProcess.spawnSync('/bin/sh', ['-c', `viewer_test_systemctl(){ echo ${state}; }; viewer_test_sleep(){ exit 99; }; ` + command], { encoding: 'utf8' });
    assert.equal(stopped.status, 0, state);
  }
});

test('Windows startup checks HTTPS before invoking WSL and can cancel a pending preparation', async t => {
  const binary = process.env.VIEWER_PWSH || 'pwsh.exe';
  const available = childProcess.spawnSync(binary, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' });
  if (available.error || available.status !== 0) { t.skip('Windows PowerShell 7 is unavailable'); return; }
  const source = await readFile(new URL('../scripts/Start-CodexWorkstation.ps1', import.meta.url), 'utf8');
  const curlCommand = '& "$env:WINDIR\\System32\\curl.exe"';
  assert.ok(source.includes(curlCommand), 'Windows curl must remain reachable when the launcher inherits a WSL-only PATH');
  const mockedSource = source.replace(curlCommand, '& Test-WorkstationCurl');
  const body = `
$ErrorActionPreference = 'Stop'
$source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(mockedSource).toString('base64')}'))
$parseErrors = $null; $tokens = $null
[void][Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw ($parseErrors | Out-String) }
$directory = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
[void](New-Item -ItemType Directory -Path $directory)
try {
    $entry = Join-Path $directory 'startup.ps1'
    [IO.File]::WriteAllText($entry, $source)
    . $entry
    $script:events = [Collections.Generic.List[string]]::new()
    $script:attempts = 0
    $clash = Join-Path $directory 'clash.exe'; [IO.File]::WriteAllText($clash, '')
    $settings = @{distro='Test';user='test';shell='/bin/sh';node='/usr/bin/node';openScript='/viewer/open.ts';clashExecutable=$clash;proxyUrl='http://127.0.0.1:7897';probeUrl='https://www.gstatic.com/generate_204'}
    function Test-WorkstationCurl {
        param([Parameter(ValueFromRemainingArguments)] [string[]]$Arguments)
        $script:curlArguments = $Arguments
        $global:LASTEXITCODE = $script:curlExitCode
        return $script:curlStatus
    }
    $script:curlExitCode = 0; $script:curlStatus = '204'
    if (!(Test-WorkstationProxy $settings)) { throw 'Successful proxy response was rejected' }
    if (($script:curlArguments -join '|') -ne ('--silent|--output|NUL|--write-out|%{http_code}|--proxy|' + $settings.proxyUrl + '|--noproxy||--connect-timeout|10|--max-time|20|' + $settings.probeUrl)) { throw 'Proxy probe arguments changed' }
    $script:curlStatus = '200'
    if (Test-WorkstationProxy $settings) { throw 'Unexpected HTTP status was accepted' }
    $script:curlExitCode = 7; $script:curlStatus = '204'
    if (Test-WorkstationProxy $settings) { throw 'Failed curl invocation was accepted' }
    $Config = Join-Path $directory 'config.json'; $settings | ConvertTo-Json | Set-Content -LiteralPath $Config
    $Mode = 'Background'
    function Get-Process { param($Name, $ErrorAction) [pscustomobject]@{Path=$clash} }
    function Test-WorkstationProxy { param($Settings) $script:attempts++; $script:events.Add('probe'); return $script:attempts -eq 3 }
    function Start-Sleep { param($Seconds) }
    function Start-WorkstationWsl { param($Settings, $OpenMode) $script:events.Add('wsl'); if ($script:attempts -ne 3) { throw 'WSL started before proxy readiness' } }
    Start-CodexWorkstation
    if (($script:events -join ',') -ne 'probe,probe,probe,wsl') { throw ('Unexpected startup sequence: ' + ($script:events -join ',')) }
    $script:startedAt = [DateTime]::UtcNow.Ticks - 100
    [IO.File]::WriteAllText($script:cancelPath, [DateTime]::UtcNow.Ticks.ToString())
    $cancelled = $false
    try { Test-WorkstationCancelled } catch [OperationCanceledException] { $cancelled = $true }
    if (!$cancelled) { throw 'Pending startup was not cancelled' }
    Write-Output 'STARTUP_ORDER_OK'
} finally { Remove-Item -LiteralPath $directory -Recurse -Force }
`;
  const result = childProcess.spawnSync(binary, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(body, 'utf16le').toString('base64')], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /STARTUP_ORDER_OK/);
});

test('workstation installation prepares a proxy gate without starting or restarting the live service', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'viewer-workstation-install-'));
  const distro = process.env.WSL_DISTRO_NAME;
  const xdgData = process.env.XDG_DATA_HOME;
  const argv = process.argv;
  const calls: string[] = [];
  let installation = '';
  try {
    process.env.WSL_DISTRO_NAME = 'Test Ubuntu';
    process.env.XDG_DATA_HOME = directory + '/data';
    process.argv = [process.execPath, path.resolve('scripts/workstation.ts'), '--replace', '--clash', 'C:\\Clash\\clash-verge.exe'];
    t.mock.method(os, 'homedir', () => directory);
    t.mock.method(childProcess, 'execFileSync', (file: string, args: string[]) => {
      calls.push(file + ' ' + args.slice(0, 2).join(' '));
      if (args[3] === '-EncodedCommand') { installation = Buffer.from(args[4], 'base64').toString('utf16le'); return 'installed'; }
      if (file === 'wslpath') return '\\\\wsl.localhost\\Test Ubuntu\\viewer\\Start-CodexWorkstation.ps1';
      if (file === '/usr/bin/systemctl') assert.deepEqual(args, ['--user', 'daemon-reload']);
      else assert.deepEqual(args, [path.resolve('scripts/shortcut.ts'), '--replace']);
      return '';
    });
    syncBuiltinESMExports();
    await import('../scripts/workstation.ts');
    const unit = await readFile(path.join(directory, '.config/systemd/user/codex-viewer.service.d/proxy-first.conf'), 'utf8');
    assert.match(unit, /VIEWER_REQUIRE_PROXY=1/); assert.match(unit, /TimeoutStartSec=infinity/); assert.match(unit, /scripts\/wait-proxy.ts/);
    const managed = JSON.parse(await readFile(path.join(directory, 'data/codex-viewer/workstation.json'), 'utf8'));
    assert.equal(managed.env.VIEWER_REQUIRE_PROXY, '1'); assert.equal(managed.env.https_proxy, managed.env.HTTPS_PROXY);
    assert.ok(calls.some(call => call.startsWith('/usr/bin/systemctl --user daemon-reload')));
    assert.ok(installation.includes('$pwsh = (Get-Command pwsh.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source'));
    assert.ok(installation.includes('New-ScheduledTaskAction -Execute $pwsh'));
    assert.ok(installation.includes('$shortcut.TargetPath = $pwsh'));
    assert.doesNotMatch(installation, /Get-Process -Id \$PID/);
    assert.doesNotMatch(installation, /Start-ScheduledTask|Restart-Service|wsl\.exe\s+--terminate/);
  } finally {
    process.argv = argv;
    if (distro === undefined) delete process.env.WSL_DISTRO_NAME; else process.env.WSL_DISTRO_NAME = distro;
    if (xdgData === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = xdgData;
    t.mock.restoreAll(); syncBuiltinESMExports();
    await rm(directory, { recursive: true, force: true });
  }
  const binary = process.env.VIEWER_PWSH || 'pwsh.exe';
  const available = childProcess.spawnSync(binary, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' });
  if (available.error || available.status !== 0) return;
  const body = `$errors=$null;$tokens=$null;[void][Management.Automation.Language.Parser]::ParseInput([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(installation).toString('base64')}')),[ref]$tokens,[ref]$errors);if($errors.Count){throw($errors|Out-String)}`;
  const parsed = childProcess.spawnSync(binary, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(body, 'utf16le').toString('base64')], { encoding: 'utf8' });
  assert.equal(parsed.status, 0, parsed.stderr || parsed.stdout);
});
