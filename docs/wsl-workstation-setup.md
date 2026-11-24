# 双机 Codex 工作台：迁移状态与安装记录

> 后续统一工作台与代理优先启动设计／操作见 [双机工作台](two-host-workstation.md)。本文继续保留原迁移快照；其中“手动启动”和未同步状态不代表后续安装结果。

最后核对：2026-11-06。本文沿用原第二台 WSL 安装指南，在同一文件记录实际迁移进度。先看“当前迁移状态”；后面的安装命令供排错和重建参考，已完成的步骤先检查，不重复覆盖。

本文按执行位置排列，代码块不能混着执行。Windows 命令使用 **PowerShell 7**；Ubuntu 安装完成后先使用默认 Bash，最后再切换 zsh。

目标结构：Windows 运行 Tailscale 和 Clash Verge Rev；Ubuntu 26.04 / WSL2 运行 SSH、zsh、Node、Codex 和 Viewer。项目放在 Linux 的 `~/projects`。

## 当前迁移状态

**运行环境和双机远程通路已落地；Codex 个人配置、skills、MCP 和记忆共享尚未迁移。** 两台电脑继续各自保留登录态、会话和项目，不同步正在使用的原生数据库。

| 层次 | 当前结果 | 已核对的范围 |
| --- | --- | --- |
| 第二台 Ubuntu | 沿用已有 `Ubuntu-26.04` / WSL2，没有重装发行版 | 用户、软件版本、zsh、临时目录与挂载 |
| 两台启动方式 | Windows PowerShell 7 均已配置 `rwsl`；两台 `Codex-WSL-Holder` 任务及其 `sleep infinity` 进程均已移除 | 配置加载、命令参数、失败后停止；没有实际重启 Ubuntu |
| SSH 远程访问 | `100.122.13.78` → `100.90.44.117:2222` → WSL `22222` | Windows/WSL TCP、主机指纹和当前电脑公钥免密登录均通过 |
| 第二台代理 | WSL 显式使用 Clash `127.0.0.1:7897`；provider 配置每 3600 秒更新 | 监听者确认为 `verge-mihomo`；代理请求返回 204。Clash 自启和 Windows 系统代理目前关闭 |
| 第二台 Viewer | `127.0.0.1:8788` 用户服务 active，桌面及开始菜单入口已创建 | 登录接口、9 个模型、`online=true`；目标仓库的安装修复见第 10.1 节 |
| 未同步的配置层 | 全局 Codex 指令／配置、个人 skills、MCP、记忆共享均未同步 | 第二台继续沿用原有登录和历史，默认模型仍为 `gpt-5.5 / high` |

这里的结果是最后一次现场核对的快照，不是持续监控。具体版本见第 0 节，已完成与待验收项目见第 12 节，残留文件与维护边界见第 13 节。

## 0. 两台已核对的配置

| 项目 | 当前电脑 | 第二台电脑 |
| --- | --- | --- |
| Windows 用户 | `cresc` | `Xiaoh` |
| Linux 用户 | `andantex` | `andantex` |
| Tailscale IPv4 | `100.122.13.78` | `100.90.44.117` |
| Ubuntu | 26.04 LTS，WSL2 | 已有的 Ubuntu 26.04 / WSL2 |
| 网络 | mirrored | mirrored；DNS 隧道、autoProxy、防火墙已配置 |
| 临时工作区 | `/var/scratch.img` → `/scratch` | 同结构，已挂载 |
| scratch 容量 | 30 GiB | 30 GiB |
| scratch inode | 2,000,640 | 2,000,640 |
| 临时目录 | `/scratch/tmp` | shell、Python、Viewer 均已验证该路径 |
| shell | zsh 5.9，自定义配置 | zsh 5.9，已迁入配置及三个插件，修正代理端口 |
| Node | 24.19.0，由 nvm 管理 | 26.13.0，由 nvm 管理 |
| npm | 12.0.2 | 12.2.2 |
| Codex CLI | 0.165.0 | 0.167.0，由 npm 安装 |
| 辅助 Python | `codex-only`，Python 3.14.7 | `codex-only`，Python 3.14.10；Miniconda 26.9.4 |
| WSL 启动 | 手动 `rwsl`，holder 任务已移除 | 手动 `rwsl`，holder 任务已移除 |
| Viewer | `127.0.0.1:8787`，原服务继续运行 | `127.0.0.1:8788`，用户服务 active |
| 代理端口 | Clash Verge Rev，mixed-port 7897 | Clash Verge Rev，mixed-port 7897 |
| 代理配置 | `LADNgaQl3719.yaml` | 已导入本地配置，生成配置包含相同 provider |
| 节点更新 | HTTP provider `upstream_subscription`，interval 3600 秒 | 已保留并核对 3600 秒配置；完整刷新周期待验收 |
| 自定义规则 | 独立的全局 `Script.js` | 已随迁移包提供并按界面步骤导入；规则效果尚未逐项验收 |

当前电脑的 zsh `proxy-on` 仍指向旧端口 12334；本文只在新电脑上将其修正到 7897，不修改当前电脑。

`/scratch` 的限制只覆盖这个文件系统。`~/projects`、项目内的 `node_modules`、Conda 环境和用户缓存不会因为设置 TMPDIR 自动纳入其中。不要把整个根文件系统设成只有 200 万 inode。

## 1. 当前电脑：准备一个配置迁移包

在**当前电脑 WSL**执行。只生成一个传输包，不复制登录凭据、shell 历史、代理缓存、旧备份和插件 Git 历史。

```bash
bash <<'BASH'
set -euo pipefail
umask 077
windows_downloads=$(pwsh.exe -NoLogo -NoProfile -NonInteractive -Command \
    '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); [Console]::Write((Join-Path $env:USERPROFILE "Downloads"))')
bundle_path="$(wslpath -u "$windows_downloads")/codex-workstation-config.zip"
clash_profiles='/mnt/c/Users/cresc/AppData/Roaming/io.github.clash-verge-rev.clash-verge-rev/profiles'

if [[ -e "$bundle_path" ]]; then
    echo "迁移包已存在，请先确认它的用途，不覆盖。"
    exit 1
fi

conda run --no-capture-output -n codex-only python - "$bundle_path" "$clash_profiles" <<'PY'
from pathlib import Path
import sys
import zipfile

root = Path.home()
target = Path(sys.argv[1])
profiles = Path(sys.argv[2])
entries = [(root / ".zshrc", ".zshrc")]
for source in sorted((root / ".zsh/plugins").rglob("*")):
    if source.is_file() and ".git" not in source.parts and ".bak" not in source.name:
        entries.append((source, source.relative_to(root).as_posix()))
entries += [
    (profiles / "LADNgaQl3719.yaml", "workstation-import/clash.yaml"),
    (profiles / "Script.js", "workstation-import/Script.js"),
]
for source, name in entries:
    assert source.is_file(), str(source)
with zipfile.ZipFile(target, "x", compression=zipfile.ZIP_DEFLATED) as bundle:
    for source, name in entries:
        bundle.write(source, name)
with zipfile.ZipFile(target) as bundle:
    assert bundle.testzip() is None
print("ZIP 完整性检查通过。")
PY

sha256sum "$bundle_path"
printf '迁移包：%s\n' "$bundle_path"
BASH
```

迁移包直接生成在当前电脑的 **Windows 下载目录**。在 UU 远程的文件传输窗口中从本地 C 盘选择它，传到另一台 Windows 的“下载”目录；不用进入 WSL 网络路径。也可以使用 Tailscale Taildrop 或自己的移动存储：[Taildrop 说明](https://tailscale.com/docs/features/taildrop?tab=windows)。

文件可以在 Windows 资源管理器的“下载”中找到：

```text
C:\Users\你的Windows用户名\Downloads\codex-workstation-config.zip
```

包内的 `clash.yaml` 包含原有订阅凭据，只在自己的两台电脑之间传输，不提交 Git。

## 2. 另一台 Windows：先把代理准备好

### 2.1 安装 Windows 应用

安装 PowerShell 7、Tailscale 和 Clash Verge Rev。已有的不用重装。

- PowerShell 7：从 Microsoft Store 安装微软的 PowerShell。
- Tailscale：Windows 版，登录当前电脑使用的同一账号；WSL 内不再重复安装。
- Clash Verge Rev：使用[项目官方网站](https://www.clashverge.dev/)链接到的发行版。

### 2.2 提取两份代理文件

在**另一台 PowerShell 7**执行。解压目录中只提取代理配置和全局脚本：

```powershell
& {
$ErrorActionPreference = 'Stop'
$bundlePath = Join-Path $env:USERPROFILE 'Downloads\codex-workstation-config.zip'
$importDirectory = Join-Path $env:LOCALAPPDATA 'CodexWorkstationImport'

Get-FileHash -LiteralPath $bundlePath -Algorithm SHA256
if (Test-Path $importDirectory) {
    throw '导入目录已存在，请先核对，不重复解压覆盖。'
}

New-Item -ItemType Directory -Path $importDirectory | Out-Null
tar.exe -xf $bundlePath -C $importDirectory `
    workstation-import/clash.yaml workstation-import/Script.js
if ($LASTEXITCODE -ne 0) { throw '配置包解压失败。' }

Get-ChildItem (Join-Path $importDirectory 'workstation-import')
}
```

将显示的 SHA256 与第 1 步比较。

### 2.3 导入配置，保留自动更新

在 Clash Verge Rev 中：

1. 将刚提取的 `clash.yaml` 导入为**本地配置**并选中。
2. 打开全局扩展脚本，把 `Script.js` 的内容放入。新装默认脚本可以替换；已有自定义脚本则先合并。
3. mixed-port 设置为 **7897**，模式使用 **规则 / Rule**。
4. WSL 通过环境变量显式使用 7897；Windows 系统代理按需开启，第二台当前保持关闭。TUN 和允许局域网访问均保持关闭。
5. Clash Verge Rev 随 Windows 登录启动按需设置，第二台当前关闭。使用 WSL 代理前先手动启动 Clash；这与两台 WSL 手动启动的策略一致。
6. 在 provider / 代理集合中手动更新一次 `upstream_subscription`，确认有节点且没有更新错误。

自动更新由导入配置中的 `proxy-providers.upstream_subscription` 负责，`interval: 3600` 的单位是秒，即每小时更新。**本地配置文件本身不需要转换成远程配置。** Mihomo 必须保持运行，电脑休眠期间不会持续执行更新。[provider 文档](https://wiki.metacubex.one/config/proxy-providers/)

全局 `Script.js` 与订阅节点数据分开保存，因此节点更新后仍会应用已有的国内、SenseCore、Bilibili 等直连规则。[Clash 扩展说明](https://www.clashverge.dev/guide/extend.html)

在 PowerShell 7 验证代理：

```powershell
curl.exe --fail --proxy http://127.0.0.1:7897 `
    --output NUL --write-out "%{http_code}\n" `
    https://www.gstatic.com/generate_204
```

预期为 `204`。这证明当前代理请求可用，不等于已经验证过一整轮定时更新；随后在 provider 页面核对更新时间和日志。

## 3. 另一台 Windows：安装 WSL 和镜像网络

要求 Windows 11 22H2 或更新版本。以下使用**管理员 PowerShell 7**，并且使用自己的 Windows 账号提权，不切换到另一个管理员账号。

```powershell
wsl --install --no-distribution
```

如果提示需要重启，先重启。然后再次打开管理员 PowerShell 7：

```powershell
& {
$ErrorActionPreference = 'Stop'
wsl --update
if ($LASTEXITCODE -ne 0) { throw 'WSL 更新失败。' }
wsl --set-default-version 2

$wslConfigPath = Join-Path $env:USERPROFILE '.wslconfig'
if (Test-Path $wslConfigPath) {
    throw '已有 .wslconfig，请查看并合并下面的网络配置，不覆盖原文件。'
}

@'
[wsl2]
networkingMode=mirrored
dnsTunneling=true
autoProxy=true
firewall=true
'@ | Set-Content -LiteralPath $wslConfigPath -Encoding utf8NoBOM

$ubuntuInstallPath = Read-Host 'Ubuntu 安装目录，例如 D:\WSL\Ubuntu-26.04'
wsl --install -d Ubuntu-26.04 --version 2 --location $ubuntuInstallPath --no-launch
if ($LASTEXITCODE -ne 0) { throw 'Ubuntu 安装失败，先处理上述错误。' }

wsl -d Ubuntu-26.04
}
```

首次创建 Linux 用户，建议使用 `andantex`，密码自行设置。后面的手动启动命令以这个用户名为例。

内存和 CPU 先使用 WSL 默认策略。另一台硬件信息未确认，不照搬当前电脑的 24 GiB / 30 核。虚拟磁盘默认逻辑容量也不代表立即占用同等 Windows 空间；需要自定磁盘上限时，在安装前根据该机空闲空间选择本机 WSL 帮助中支持的 `--vhd-size`。

依据：[WSL 安装](https://learn.microsoft.com/en-us/windows/wsl/install)、[高级设置](https://learn.microsoft.com/en-us/windows/wsl/wsl-config)、[镜像网络](https://learn.microsoft.com/en-us/windows/wsl/networking)。

## 4. Ubuntu：基础工具和 scratch

从这里开始，在**另一台 Ubuntu 的默认 Bash**中执行。

### 4.1 代理和基础依赖

```bash
bash <<'BASH'
set -euo pipefail
export HTTP_PROXY=http://127.0.0.1:7897
export HTTPS_PROXY="$HTTP_PROXY"
export http_proxy="$HTTP_PROXY"
export https_proxy="$HTTP_PROXY"
export NO_PROXY=localhost,127.0.0.1,::1,100.122.13.78,100.90.44.117
export no_proxy="$NO_PROXY"
unset ALL_PROXY all_proxy

sudo --preserve-env=http_proxy,https_proxy,no_proxy apt-get update
sudo --preserve-env=http_proxy,https_proxy,no_proxy apt-get install \
    --yes --no-install-recommends \
    openssh-server e2fsprogs git curl ca-certificates \
    zsh fzf zoxide less ripgrep unzip

curl --fail --proxy http://127.0.0.1:7897 \
    --output /dev/null --write-out '%{http_code}\n' \
    https://www.gstatic.com/generate_204
BASH
```

最后一条预期 `204`。若 Windows 成功而 WSL 失败，先解决 Windows→WSL 网络/代理路径，不通过反复安装软件规避问题。

### 4.2 建立 30 GiB、约 200 万 inode 的 scratch

这段只用于新建区域；已有镜像、挂载或非空目录时停止。

```bash
sudo bash <<'SH'
set -euo pipefail

if [[ -e /var/scratch.img || -L /var/scratch.img ||
      -e /scratch || -L /scratch ]] ||
   findmnt --fstab --mountpoint /scratch >/dev/null; then
    echo '已有 scratch 路径或配置，停止，避免覆盖。'
    exit 1
fi

umask 077
truncate -s 30G /var/scratch.img
mkfs.ext4 -F -b 4096 -I 256 -N 2000000 /var/scratch.img
install -d -m 0755 /scratch
mount -t ext4 -o loop,noatime /var/scratch.img /scratch
chmod 0755 /scratch
install -d -m 1777 /scratch/tmp
printf '%s\n' '/var/scratch.img /scratch ext4 loop,noatime,nofail 0 0' >> /etc/fstab
mountpoint -q /scratch
df -h /scratch
df -i /scratch
findmnt /scratch
SH
```

本机同参数的无写入格式化模拟得到 2,000,640 inode；最终以新机器 `df -i` 为准。它不是开机清空的内存盘，也不是文件数量精确等于 2,000,000 的配额。[格式化参数](https://man7.org/linux/man-pages/man8/mke2fs.8.html)

### 4.3 一个环境文件供 shell 和 Viewer 服务共用

```bash
install -d -m 0700 "$HOME/.config/workstation"
if test -e "$HOME/.config/workstation/environment"; then
    echo '环境文件已存在，请合并而非重复覆盖。'
else
    (umask 077; cat > "$HOME/.config/workstation/environment" <<'ENV'
TMPDIR=/scratch/tmp
TMP=/scratch/tmp
JOBLIB_TEMP_FOLDER=/scratch/tmp
PYTEST_DEBUG_TEMPROOT=/scratch/tmp
WSL_DISTRO_NAME=Ubuntu-26.04
HTTP_PROXY=http://127.0.0.1:7897
HTTPS_PROXY=http://127.0.0.1:7897
http_proxy=http://127.0.0.1:7897
https_proxy=http://127.0.0.1:7897
NO_PROXY=localhost,127.0.0.1,::1,100.122.13.78,100.90.44.117
no_proxy=localhost,127.0.0.1,::1,100.122.13.78,100.90.44.117
ENV
    )
fi

set -a
. "$HOME/.config/workstation/environment"
set +a
```

这里仅包含固定的本地环境参数，不放订阅链接、API key 或密码。Tailscale 地址改变时要同步修改 NO_PROXY。

## 5. Ubuntu：迁移 zsh，适配 Windows 路径

### 5.1 获取另一台 Windows 的目录并导入 shell 配置

这一段要在还没有关闭 Windows PATH 自动追加时执行。`pwsh.exe` 必须是 PowerShell 7；如果找不到，先在 Windows 正常安装 PowerShell 7，再重开 Ubuntu。

```bash
bash <<'BASH'
set -euo pipefail
command -v pwsh.exe >/dev/null

windows_bundle=$(pwsh.exe -NoLogo -NoProfile -NonInteractive -Command \
    '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); [Console]::Write((Join-Path $env:USERPROFILE "Downloads\codex-workstation-config.zip"))')
archive_path=$(wslpath -u "$windows_bundle")
test -f "$archive_path"

if [[ -e "$HOME/.zshrc" || -e "$HOME/.zshenv" || -e "$HOME/.zsh/plugins" ]]; then
    echo '目标已有 zsh 配置或插件，请先合并，不覆盖。'
    exit 1
fi

unzip -q "$archive_path" '.zshrc' '.zsh/plugins/*' -d "$HOME"

windows_apps=$(pwsh.exe -NoLogo -NoProfile -NonInteractive -Command \
    '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); [Console]::Write((Join-Path $env:LOCALAPPDATA "Microsoft\WindowsApps"))')
windows_apps_linux=$(wslpath -u "$windows_apps")
pwsh_linux=$(command -v pwsh.exe)

cat > "$HOME/.zshenv" <<'ZSH'
typeset -U path PATH
[[ -r "$HOME/.cargo/env" ]] && source "$HOME/.cargo/env"
path=("$HOME/.local/bin" "$HOME/.elan/bin" $path)
if [[ -r "$HOME/.config/workstation/environment" ]]; then
    set -a
    source "$HOME/.config/workstation/environment"
    set +a
fi
unset ALL_PROXY all_proxy
ZSH

# printf %q 为新机器的 Windows 路径生成 shell 转义。
printf 'path+=(%q)\nexport PATH\n' "$windows_apps_linux" >> "$HOME/.zshenv"
install -d "$HOME/.local/bin"
if [[ ! -e "$HOME/.local/bin/pwsh.exe" && ! -L "$HOME/.local/bin/pwsh.exe" ]]; then
    ln -s "$pwsh_linux" "$HOME/.local/bin/pwsh.exe"
fi
zsh -n "$HOME/.zshenv"
zsh -n "$HOME/.zshrc"
BASH
```

保留原来的提示符、别名、历史策略、fzf-tab、autosuggestions、syntax-highlighting、zoxide 和 Conda/nvm 初始化。不开启 Oh My Zsh，也不迁移 `.zsh_history`。

### 5.2 配置 WSL 内部设置

下列内容对应新安装环境；如果已经自己修改了 `/etc/wsl.conf`，只合并对应段落。

```bash
linux_user=$(id -un)
sudo tee /etc/wsl.conf >/dev/null <<EOF
[boot]
systemd=true

[user]
default=$linux_user

[automount]
enabled=true
mountFsTab=true

[interop]
enabled=true
appendWindowsPath=false
EOF
```

这与当前电脑管理 Windows PATH 的方式一致。WindowsApps 和 `pwsh.exe` 入口已在上一步适配，不能直接复制旧机器的 `cresc` 路径。

## 6. Ubuntu：安装 Node、Codex 和 Conda

### 6.1 nvm、Node 和 Codex

使用当前 Node LTS 和该版本支持的最新 npm，再通过 npm 安装最新版 Codex。当前第二台实测版本为 Node 26.13.0、npm 12.2.2、Codex 0.167.0。nvm 不兼容脚本全局的 `set -e`；这里逐条检查退出状态。

```bash
bash <<'BASH'
set -o pipefail
export NVM_DIR="$HOME/.nvm"
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh |
    PROFILE=/dev/null bash || exit
. "$NVM_DIR/nvm.sh" || exit
nvm install --lts || exit
nvm install-latest-npm || exit
nvm alias default "$(nvm current)" || exit

for tool in node npm npx codex; do
    if [[ -e "$HOME/.local/bin/$tool" && ! -L "$HOME/.local/bin/$tool" ]]; then
        echo "已有普通文件或目录，先核对：$HOME/.local/bin/$tool"
        exit 1
    fi
done
npm install --global @openai/codex@latest || exit
install -d "$HOME/.local/bin"
for tool in node npm npx codex; do
    ln -sfnT "$NVM_BIN/$tool" "$HOME/.local/bin/$tool" || exit
done
nvm cache clear || exit
npm cache clean --force || exit
env PATH=/usr/bin:/bin /usr/bin/zsh -c \
    'node --version && npm --version && codex --version' || exit
BASH
```

这些链接供非交互 zsh、SSH 和 Viewer 使用；以后切换 Node 版本时需要一起刷新四个链接。已有独立版 Codex 时先核对入口和实际包路径；本次旧版程序树是 `~/.codex/packages/standalone`，配置、登录态和会话保留。不要删除整个 `~/.codex`。[nvm 说明](https://github.com/nvm-sh/nvm)

检查 `codex login status`；没有登录信息时执行 `codex login`。无法自动打开浏览器时，用 `codex login --device-auth` 按提示完成。新电脑独立登录，不复制旧 `auth.json`。[认证说明](https://learn.chatgpt.com/docs/auth)
### 6.2 修正迁移过来的旧代理端口

```bash
node --input-type=commonjs -e '
const fs = require("node:fs");
const p = require("node:path").join(require("node:os").homedir(), ".zshrc");
const text = fs.readFileSync(p, "utf8");
fs.writeFileSync(p, text.replaceAll("127.0.0.1:12334", "127.0.0.1:7897"));
'
zsh -n "$HOME/.zshrc"
```

只修改新电脑的迁移副本，不影响当前电脑。

### 6.3 Miniconda 和辅助 Python 环境

这一步创建一个下载临时文件，执行结束自动删除；不复制当前电脑的整个 Conda 安装和包缓存。

```bash
bash <<'BASH'
set -euo pipefail
if [[ -e "$HOME/miniconda3" || -L "$HOME/miniconda3" ]]; then
    echo 'Miniconda 已存在，先核对，不覆盖。'
    exit 1
fi
installer_path=$(mktemp /scratch/tmp/miniconda-install.XXXXXX.sh)
trap 'rm -f -- "$installer_path"' EXIT
curl --fail --location \
    https://repo.anaconda.com/miniconda/Miniconda3-py314_26.9.4-0-Linux-x86_64.sh \
    --output "$installer_path"
printf '%s  %s\n' 4ecd6f5ced565b02ef2fd5992fca4244b5e695ef5bff2beffbf03c7da5686e35 "$installer_path" | sha256sum -c -
bash "$installer_path" -b -p "$HOME/miniconda3"
"$HOME/miniconda3/bin/conda" create --yes --name codex-only \
    --override-channels --channel conda-forge python=3.14 pip
"$HOME/miniconda3/bin/conda" clean --yes --tarballs --index-cache
"$HOME/miniconda3/bin/conda" run -n codex-only python -c \
    'import sys,tempfile; assert sys.version_info[:2] == (3,14); assert tempfile.gettempdir() == "/scratch/tmp"; print(sys.version); print(tempfile.gettempdir())'
BASH
```

Conda 将由已有 `.zshrc` 的 hook 加载。辅助 Python 使用 `conda run -n codex-only ...`，项目另有环境时优先使用项目环境。[Conda 安装说明](https://docs.conda.io/projects/conda/en/stable/user-guide/install/)

### 6.4 切换默认 shell

```bash
bash <<'BASH' && exec zsh
set -euo pipefail
zsh -n "$HOME/.zshenv"
zsh -n "$HOME/.zshrc"
zsh -lic 'command -v node codex fzf zoxide pwsh.exe; print -r -- "$TMPDIR"'
sudo chsh -s "$(command -v zsh)" "$(id -un)"
BASH
```

预期临时目录是 `/scratch/tmp`。首次补全初始化会生成正常的 `.zcompdump` 缓存。Rust、Lean、SCO 等按需要安装；当前迁移配置在它们缺失时不会因为加载 `.cargo/env` 而报错，但不意味着这些工具已经安装。

## 7. Ubuntu：SSH 服务

内部 SSH 使用 **22222**；Windows 的 Tailscale 入口使用 **2222**。两个端口分开，避免与可能已经安装的 Windows SSH 或镜像网络端口映射冲突。

```bash
sudo install -d /etc/ssh/sshd_config.d
sudo tee /etc/ssh/sshd_config.d/20-workstation-port.conf >/dev/null <<'SSH'
Port 22222
SSH
sudo /usr/sbin/sshd -t
sudo systemctl disable --now ssh.socket
sudo systemctl daemon-reload
sudo systemctl enable ssh.service
sudo systemctl restart ssh.service
systemctl is-active ssh.service
ss -ltn 'sport = :22222'
```

预期服务 active，22222 正在监听。此时 Linux 用户密码用于首次登录；不把密码发给其他人。公钥免密在入口验证后配置，不关闭密码登录来跳过密钥验收。

## 8. 两台 Windows：手动启动和重启 WSL

两台 Ubuntu 均由用户手动启动。Windows PowerShell 7 的短命令 `rwsl` 终止该机的 `Ubuntu-26.04` 后，以 `andantex` 用户进入主目录和 zsh。两台都已经配置完成，下面仅保留配置方法。

需要重建时，在对应电脑的 PowerShell 7 配置一次。整段复制，包括外层 `& { ... }`，以便出错后停止后续写入：

```powershell
& {
    $ErrorActionPreference = 'Stop'
    $profilePath = $PROFILE.CurrentUserAllHosts
    $body = @'
function global:rwsl {
    wsl.exe --terminate Ubuntu-26.04
    if ($LASTEXITCODE -ne 0) { throw 'Ubuntu 停止失败，未继续启动。' }
    wsl.exe -d Ubuntu-26.04 -u andantex --cd '~'
}
'@
    if ((Test-Path -LiteralPath $profilePath) -and
        ([IO.File]::ReadAllText($profilePath) -match '(?im)function\s+(?:global:)?rwsl\b|Set-Alias[^\r\n]*\brwsl\b')) {
        throw '已有 rwsl 定义，先核对，不重复追加。'
    }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $profilePath) | Out-Null
    Add-Content -LiteralPath $profilePath -Value ([Environment]::NewLine + $body) -Encoding utf8NoBOM
    . $profilePath
    Get-Command rwsl
}
```

新开 PowerShell 7 后，用时执行：

```powershell
rwsl
```

这会中断该 Ubuntu 中的进程与 SSH 连接，正在安装或运行任务时先完成工作再重启。Docker 发行版由自己的启动流程管理。只需进入已有环境时，可运行 `wsl -d Ubuntu-26.04 -u andantex --cd '~'`。

当前配置文件分别为 `C:\Users\cresc\Documents\PowerShell\profile.ps1` 和 `C:\Users\Xiaoh\Documents\PowerShell\profile.ps1`。

两台电脑的 `Codex-WSL-Holder` 登录任务及其 `sleep infinity` 进程均已移除。两台短命令均已验证配置加载、参数和错误停止行为，没有为了测试而实际终止 Ubuntu。本机修改前后 Viewer 的 MainPID 均为 327，healthz 返回正常。

## 9. 另一台 Windows：把 Tailscale SSH 入口转到 WSL

以下使用目前已确认的地址：当前电脑 `100.122.13.78`，另一台 `100.90.44.117`。先在 Tailscale 中核对仍然相同。

在**另一台管理员 PowerShell 7**执行：

```powershell
& {
$ErrorActionPreference = 'Stop'

if (!(Test-NetConnection 127.0.0.1 -Port 22222 -InformationLevel Quiet)) {
    throw 'Windows 尚不能访问 WSL SSH。先检查 WSL、ssh.service 和 Hyper-V 防火墙，不继续添加转发。'
}

Set-Service iphlpsvc -StartupType Automatic
Start-Service iphlpsvc
netsh interface portproxy show v4tov4
}
```

确认没有已有的 `100.90.44.117:2222` 转发，继续：

```powershell
& {
$ErrorActionPreference = 'Stop'
netsh interface portproxy add v4tov4 `
    listenaddress=100.90.44.117 listenport=2222 `
    connectaddress=127.0.0.1 connectport=22222
if ($LASTEXITCODE -ne 0) { throw '端口转发创建失败。' }

if (!(Get-NetFirewallRule -Name 'WSL-SSH-Tailscale-2222' -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -Name 'WSL-SSH-Tailscale-2222' `
        -DisplayName 'WSL SSH over Tailscale' -Direction Inbound `
        -Action Allow -Protocol TCP -LocalPort 2222 `
        -LocalAddress 100.90.44.117 -RemoteAddress 100.122.13.78 | Out-Null
}
}
```

这里仅建立 Windows TCP 入口，认证和命令执行仍由 WSL 中的 sshd 完成，不需要安装 Windows OpenSSH Server。

先在**当前电脑 PowerShell 7**测试 TCP：

```powershell
Test-NetConnection 100.90.44.117 -Port 2222
```

然后在**当前电脑 WSL**连接：

```bash
ssh -p 2222 andantex@100.90.44.117
```

首次主机指纹可在另一台 Ubuntu 用 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` 核对。成功后应直接进入另一台 Ubuntu，验证 `hostname`、`pwd`、`uname -s`。

若 Windows 能连而当前 WSL 不能连，检查当前 WSL 的 Tailscale 路由和 Windows VPN 路径；不要据此判断远端 sshd 没安装。镜像网络与 VPN 的实际组合仍需上述实测。[WSL 网络说明](https://learn.microsoft.com/en-us/windows/wsl/networking)

## 10. 另一台 Ubuntu：安装 Codex Viewer

当前第二台已经完成本节安装。用户服务、Linux linger 和 Windows 登录时启动 WSL 是不同层次：本次只让用户服务在 Ubuntu 已运行时可用，两台均没有保留 `Codex-WSL-Holder` 登录任务。

在新机器的 zsh 登录终端中执行，确认 `node --version` 和 `proxy-on` 使用 7897。

```bash
mkdir -p "$HOME/projects"
git clone https://github.com/Crescenx/codex-webui.git "$HOME/projects/codex-viewer"
cd "$HOME/projects/codex-viewer"
export WSL_DISTRO_NAME=Ubuntu-26.04
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
export VIEWER_PWSH="$(command -v pwsh.exe)"
npm ci
npm run build
codex login status
npm run service:install -- "$HOME/projects"
```

当前仓库 `service:install` 会保存 PATH 和代理，但**不会保存 TMPDIR 等临时目录变量**。因此明确加一个新机专用 drop-in，同时把新机 Viewer 端口设为 **8788**：

```bash
mkdir -p "$HOME/.config/systemd/user/codex-viewer.service.d"
if test -e "$HOME/.config/systemd/user/codex-viewer.service.d/workstation.conf"; then
    echo '工作台 drop-in 已存在，请核对，不覆盖。'
else
    cat > "$HOME/.config/systemd/user/codex-viewer.service.d/workstation.conf" <<EOF
[Service]
EnvironmentFile=%h/.config/workstation/environment
ExecStartPre=/usr/bin/mountpoint -q /scratch
ExecStart=
ExecStart=$HOME/.local/bin/node $HOME/projects/codex-viewer/server/main.ts --root $HOME/projects --port 8788
EOF
fi

systemctl --user daemon-reload
loginctl --no-ask-password enable-linger "$(id -un)"
systemctl --user enable --now codex-viewer.service
node scripts/open.ts --check
npm run shortcut:install
```

drop-in 以上面的无空格 Linux 家目录为前提。端口 8788 为另一台固定使用，当前电脑仍用 8787。

`ExecStartPre` 检查 `/scratch` 确实是挂载点；挂载失败时不启动 Viewer，避免因为空目录存在就继续运行。

确认完成后，点击新的 Codex Viewer 快捷方式在另一台本地打开。当前项目源码与具体命令也见仓库 [README](../README.md)。

### 10.1 当前目标安装与代码修复

目标仓库为 `/home/andantex/projects/codex-viewer`，基于公共提交 `5c0b8ef92096199201562627b171db3682ca18a8`。当前有以下五个未提交改动，未 commit、未 push，也未回流到本机应用源码：

| 目标文件 | 改动 |
| --- | --- |
| `scripts/shortcut.ts` | 复用本机已有的登录 shell 启动及 `--replace` 修复 |
| `server/runtimes.ts` | 只有双后端才使用目录读取 fallback，修复单 Codex 被 2 秒阈值误判不可用 |
| `server/main.ts` | 登录、读取、续期一致使用 `viewer_<端口>` Cookie，避免本机 8787 与远端隧道 8788 互相覆盖登录态 |
| `test/runtimes.test.ts` | 延迟模型目录的回归测试 |
| `test/server.test.ts` | 双端口 Cookie、顺序、旧 Cookie 并存及隔离回归测试 |

两项运行时回归均先复现失败再修复；目标完整 Node 测试套件、类型检查和 diff 检查通过。重新克隆公共提交不会自动带上这些本地修复，重建时需保留或迁回这五个文件的差异。

用户服务文件位于 `~/.config/systemd/user/codex-viewer.service`，drop-in 位于 `~/.config/systemd/user/codex-viewer.service.d/workstation.conf`。实际进程已核对 `TMPDIR=/scratch/tmp`、`HTTPS_PROXY=http://127.0.0.1:7897`、`WSL_DISTRO_NAME=Ubuntu-26.04`。

Windows 入口为 `C:\Users\Xiaoh\Desktop\Codex Viewer.lnk` 和 `C:\Users\Xiaoh\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Codex Viewer.lnk`；两处均已核对 PowerShell 7、登录 shell 和图标。没有将这些入口加入 Windows 启动项。

## 11. 当前电脑：访问另一台 WebUI

在**当前电脑 WSL**保持这个 SSH 命令运行：

```bash
ssh -p 2222 -N -o ExitOnForwardFailure=yes \
    -L 127.0.0.1:8788:127.0.0.1:8788 \
    andantex@100.90.44.117
```

当前电脑浏览器使用另一台 Viewer 的启动链接，地址保持 `http://127.0.0.1:8788`。在另一台 Ubuntu 读取最新链接：

```bash
cat "/run/user/$(id -u)/codex-viewer-$(id -u)/url"
```

链接只交给自己的浏览器，不放入 Git。端口保持一致，可继续使用现有 Host / Origin 检查。SSH 隧道结束后，本地入口关闭；另一台 Viewer 仅在该 Ubuntu 仍运行时可用。当前没有 Windows 登录保活任务，全部终端和 SSH 会话结束后 WSL 可能自动停止，见第 8 节。

当前电脑如果已有占用 8788 的服务，要先核对用途，不结束未知进程，也不换一个浏览器端口绕过 Origin 校验。

## 12. 最终验收

### 12.1 已完成的实际检查

- 两台 `rwsl` 配置加载、参数及失败停止模拟检查；两台 holder 任务已移除，未实际执行重启。
- 第二台软件版本、默认 zsh、30 GiB scratch 挂载、2,000,640 inode、临时目录可写；Python `tempfile` 断言通过。
- Windows 到 WSL 的 22222 端口，以及当前电脑到目标 2222 端口连通；主机指纹一致，公钥免密 SSH 登录通过。
- 目标 Viewer 用户服务 active / enabled，`Linger=yes`；服务中的代理、TMPDIR、WSL 变量已从实际进程核对。
- 实际 HTTP/RPC 检查：启动链接返回 303，Cookie 为 `viewer_8788`；与旧 `viewer` Cookie 并存时仍返回 9 个模型，线程接口 `online=true`，未发起模型推理任务。
- 目标完整 Node 回归日志为 182 个通过标记，类型检查和 `git diff --check` 通过；两处快捷方式及 systemd 用户服务调用 Windows PowerShell 已核对。

### 12.2 尚未完成的验收

- `rwsl` 的真实终止／重启、Windows 冷启动或重新登录后的完整使用流程。
- 当前电脑浏览器经 SSH 隧道的完整渲染、刷新与流式输出；现有双端口 Cookie 验收为回归测试及真实 HTTP 请求。
- 实际模型任务与工具调用。
- provider 完整一小时定时刷新周期，以及迁入全局规则的逐项效果。

### 12.3 手工复查命令

在另一台 Ubuntu 执行：

```bash
cat /etc/os-release
getent passwd "$USER"
df -h /scratch
df -i /scratch
findmnt /scratch
zsh -lc 'command -v node codex pwsh.exe; print -r -- "$TMPDIR"'
node --version
codex --version
conda run -n codex-only python --version
systemctl is-active ssh.service
systemctl --user is-active codex-viewer.service
systemctl --user show codex-viewer.service -p EnvironmentFiles
curl --fail --noproxy '*' http://127.0.0.1:8788/healthz
```

在另一台 Windows PowerShell 7 执行：

```powershell
wsl --list --verbose
Get-Command rwsl
Test-NetConnection 127.0.0.1 -Port 22222
netsh interface portproxy show v4tov4
```

已完成与未完成的边界以上面两节为准。后续改变 Node、代理、服务、项目路径或目标代码时，应重新检查受影响的运行链路。两台分别使用自己的项目、登录态和活动数据库。

## 13. 文件管理和后续维护

### 13.1 当前仍保留的传输和研究文件

以下是最后核对时仍存在的文件；本次文档更新没有执行清理：

| 所在位置 | 当前残留 |
| --- | --- |
| 本机 Windows 下载目录 | `codex-workstation-config.zip`，622,815 字节 |
| 本机项目 `.tmp/codex-config-research` | 前期机制调查的约 555 个文件、13 MiB，包括手册、schema、probe 和 fixture |
| 第二台 Windows 下载目录 | 相同的迁移 ZIP |
| 第二台 `%LOCALAPPDATA%\CodexWorkstationImport\workstation-import` | `clash.yaml` 和 `Script.js` 两份导入源 |

ZIP 及代理导入源包含订阅信息，保留在自己的设备上。本次临时 SSH 主机公钥校验文件已删除，最后核对未发现中断留下的验证进程。第二台 Miniconda 下载器已删除，旧 Codex 独立程序及 npm/nvm 下载缓存、Conda 下载归档和索引已清理。

本流程的传输产物只有一个 `codex-workstation-config.zip`；Windows 另提取两份代理导入源。验证 Clash 已将配置和全局脚本保存到自己的配置目录后，可删除自己这次创建的迁移包及 `CodexWorkstationImport` 导入目录；先保留原电脑原始配置。

scratch 镜像、zsh 插件、环境文件、服务 drop-in 和 PowerShell 中的 `rwsl` 配置都是正式安装内容，不作为临时文件清除。不要用批量删除 `/tmp`、`.cache`、`.nvm`、Conda 包目录或项目目录的方式“控制数量”。包缓存可能正常累积；若希望将特定缓存也纳入 scratch，需要按工具逐项设置并验证。

### 13.2 后续维护及尚未同步的层次

本流程保留**代理订阅自动更新配置**，两台 WSL 均改为**用户手动启动**。Node、Codex 和 Viewer 的软件版本仍由用户择机升级，没有安排强制重启或 Windows 登录时自动启动 WSL。

- 切换 Node 版本后，刷新 `~/.local/bin` 的 node/npm/npx/codex 四个链接。目标 Viewer 服务使用该统一入口；Windows 快捷方式仍记录安装时的 Node 路径，需在目标仓库运行 `npm run shortcut:install -- --replace` 重新生成。
- 更新目标 Viewer 前，先保留第 10.1 节的五个未提交修改并处理合并，不能用清空工作树代替迁移这些修复。
- Codex 的通用配置／全局指令、个人 skills、MCP 和记忆共享尚未同步。本机 `proxy-on` 的旧端口问题也仍保留，见第 0 节。
- 登录凭据、会话与运行数据库继续由各机器独立管理；不能直接复制含旧绝对路径的整个 `config.toml`，也不能双向同步正在使用的 DB/WAL/锁文件。

这份文档目前位于本机工作区，尚未提交 Git；本次只更新同一份文件，没有另建迁移状态文档。

排错时首先保留现有可用路径：查看 `systemctl --user status codex-viewer`、`journalctl --user -u codex-viewer`、scratch 挂载、代理 204 和 SSH 端口。日志、界面在线和“更新已配置”分别是不同证据，不能互相替代。
