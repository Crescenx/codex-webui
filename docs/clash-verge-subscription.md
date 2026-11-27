# 把 Clash 不认的订阅网址转换成 Mihomo YAML

## 1. 先从网址拿到节点

- **打开后是登录页、购买页或「一键导入 App」**。去订阅商后台找「复制订阅」「Clash / Mihomo」「通用 / V2Ray」或「导出节点」。短链接有时会跳到真正的订阅地址，可以跟随跳转查看最终返回的内容。报 401/403 就先确认链接有效期和订阅商要求的客户端。只打开 App 的链接，可以用原 App 导出节点，或请订阅商提供通用订阅。
- **网址返回了节点**。已经是完整 Clash/Mihomo YAML 就直接按远程订阅导入。返回 `vless://`、`ss://` 等链接、Base64 节点列表，或其他客户端的配置，就可以在本机尝试转换。手里只有单条节点链接也可以转换。节点的协议和传输方式仍需实际安装的 Mihomo 支持。 [Mihomo 节点源格式](https://wiki.metacubex.one/en/config/proxy-providers/content/)

## 2. 用本机 Sub-Store 转成 YAML

1. 在本机运行 Sub-Store，后端只监听本机。新建订阅，填刚才取得的订阅地址。如果手上是导出的节点文本，就用「本地」来源粘贴内容。订阅链接和节点都带访问凭据，只放在本机。 [Sub-Store 安装说明](https://github.com/sub-store-org/Sub-Store/wiki)
2. 将输出格式选为 **Clash.Meta / Mihomo**。本机后端可以请求 `/download/订阅名/ClashMeta`。结果应有非空的 `proxies:` 列表。转换后核对节点数。如果有节点丢失，检查原始协议和参数，例如 VLESS 的 Reality、SNI 和传输方式。 [Sub-Store 支持的格式](https://github.com/sub-store-org/Sub-Store#1-subscription-conversion) · [下载路径说明](https://github.com/sub-store-org/Sub-Store/wiki/链接参数说明)

## 3. 导入 Clash Verge Rev，设置更新

**只转一次**。把转换结果的 `proxies:` 段放进现有分流配置的副本，按节点名称加入策略组。没有现成配置就用下面的模板，把整个 `proxy-providers:` 段替换为 `proxies:` 节点列表，并把 `use: [converted]` 换成 `include-all: true`。把完整 YAML 拖进 Verge 的「订阅」页，点击新的本地配置卡片。以后换节点时重新转换，更新这张卡片里的节点列表。 [本地配置导入](https://www.clashverge.dev/guide/profile.html)

**订阅自动更新**。让 Sub-Store 在本机运行，保存原订阅地址，再用本地 YAML 引用它的 Mihomo 输出。下例中的端口、路径和订阅名按自己的设置替换。如果已有分流配置，在副本里添加 provider，再用 `use` 接进原策略组。 [Mihomo 节点源配置](https://wiki.metacubex.one/en/config/proxy-providers/)

```yaml
mode: rule

proxy-providers:
  converted:
    type: http
    url: "http://127.0.0.1:3001/download/my-subscription/ClashMeta?noCache=true"
    path: ./proxy_providers/my-subscription.yaml
    proxy: DIRECT
    interval: 3600

proxy-groups:
  - name: PROXY
    type: select
    use: [converted]

rules:
  - DOMAIN-SUFFIX,cn,DIRECT
  - MATCH,PROXY
```

导入并启用后，到「代理」页看 `PROXY` 有没有节点，选一个实际访问网站。Mihomo 每小时拉取转换结果，`noCache=true` 让 Sub-Store 当次重新请求原订阅。也可以手动刷新 provider，检查更新时间和节点数。以后改规则，在 Verge 编辑**已导入的本地配置**并重新应用。导入时 Verge 会复制一份 YAML，改下载目录里的原件需要重新导入。 [Sub-Store 缓存参数](https://github.com/sub-store-org/Sub-Store/wiki/链接参数说明) · [Mihomo 刷新 API](https://wiki.metacubex.one/en/api/#providersproxiesproviders_name) · [Verge 导入说明](https://www.clashverge.dev/guide/profile.html)

## 可以直接发给 Codex 的指令

> 我有一些 Clash Verge Rev 无法直接导入的网址，放在本机 `subscription-urls.txt`，每行一条。请跟随跳转并检查实际返回内容，识别订阅、单节点链接和登录页或 App 导入页。能取得完整 Clash/Mihomo 订阅时直接使用。能取得通用节点或其他客户端配置时，在本机用 Sub-Store 转成 Clash.Meta/Mihomo YAML。缺节点参数、链接过期或协议不兼容时，告诉我卡在哪一步。链接和节点凭据不要打印、提交 Git 或发给在线转换网站。
>
> 生成一份可导入的独立本地配置，保留现有订阅和分流规则。有原订阅地址时，让本机 Sub-Store 提供转换结果，通过 HTTP provider 每小时更新。只有导出节点时就生成静态配置。用本机 Mihomo 先跑 `-t -d <临时目录> -f <候选配置>`，再通过 Verge 导入。检查策略组有节点，手动刷新核对更新时间，再选一个节点实际访问网站。如果无法操作界面，就给我文件路径和需要点击的地方。
