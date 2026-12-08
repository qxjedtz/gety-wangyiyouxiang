# Gety 网易邮箱连接器 (qxjedtz-netease-mail)

通过 **IMAP** 把网易邮箱（`@163.com` / `@126.com` / `@yeah.net` / 自定义企业邮）
收件箱（INBOX）的最新邮件索引为可搜索的 Gety 文档。

本连接器**零运行时第三方依赖**：直接用 `node:tls` 说一段精简的 IMAP4rev1 协议，
并自带 RFC 822 / MIME 解码，因此能被 `deno task build` 干净地打进沙箱入口
`dist/main.js`，符合 Gety 自定义连接器的沙箱约束。

## 索引内容

- **范围**：仅 INBOX；首次同步最近 N 封（默认 200），之后按 IMAP **UID 增量**。
- **每封邮件 → 一个文档**
  - `id` = `uidvalidity:uid`（稳定，支持增量与删除）
  - `title` = 解码后的主题（RFC 2047 encoded-word，支持 UTF-8 / GBK）
  - `content` = 纯文本正文（优先 `text/plain`，无则把 `text/html` 转纯文本）
  - `doc_type` = `netease-mail:email`
  - `doc_updated_at` / `metadata.created_at` = 邮件 `Date` 头（RFC 3339）
  - `metadata`：`from`、`message_id`、`uid`
- **不索引附件**（二进制提取超出当前连接器能力范围）。
- **无「在浏览器打开」链接**：IMAP 邮件没有可靠的 per-mail 网页 URL， manifest
  不设 `doc_link`。
- **删除处理**：每次同步对比服务器当前 UID 与上次索引缓存（存于 `dataDir`），
  对已消失的邮件发 `del`。`UIDVALIDITY` 变化时视为重建，`lastUid` 自动失效。

## 权限

```json
"permissions": { "net": [{ "config_field": "imap_host" }] }
```

只申请网络访问你填写的 IMAP 主机（任何端口，通常为 993）。不读本地文件、
不跑外部程序、不读环境变量。风险等级：`network_only`。

## 前置条件

- `deno`（构建/测试/本地 runner 全用它，不需要 Node）。
- 目标邮箱已在网页版 **设置 → POP3/SMTP/IMAP** 中**开启 IMAP 服务**，
  并已生成**客户端授权码**（网易要求用授权码登录，而非邮箱密码）。

## 配置字段

| 字段                  | 类型     | 说明                                                                                |
| --------------------- | -------- | ----------------------------------------------------------------------------------- |
| `email`               | text     | 完整邮箱地址（IMAP 登录用户名）                                                     |
| `auth_code`           | password | 客户端授权码（**不是**登录密码）                                                    |
| `imap_host`           | text     | 如 `imap.163.com` / `imap.126.com` / `imap.yeah.net` / 企业邮主机；仅主机名不带端口 |
| `imap_port`           | number   | 默认 993（SSL）                                                                     |
| `initial_fetch_limit` | number   | 首次同步最近 N 封，默认 200                                                         |
| `verify_tls`          | checkbox | 是否校验 TLS 证书，默认开启                                                         |
| `ca_pem`              | text     | 可选：追加受信任的代理根证书（PEM 文本），配合 `verify_tls` 开启使用                |

常用主机：`@163.com → imap.163.com`、`@126.com → imap.126.com`、
`@yeah.net → imap.yeah.net`。企业邮请填服务商给出的 IMAP 主机。

### 关于 TLS 拦截代理（`verify_tls` 与 `ca_pem`）

默认严格校验。若你的网络存在 **TLS 拦截代理**（公司/学校内网网关、杀毒软件的
HTTPS 扫描、或抓包工具），证书链会报
`self-signed certificate in certificate chain` /
`UnknownIssuer`。这是因为连接器运行在 Node 运行时里，默认只信任内置根证书，
**不读取 Windows 系统受信任根存储**。两种处理方式：

1. **推荐（保持校验）**：把代理的**根证书**以 PEM 文本填进
   `ca_pem`。连接器会把它 追加到内置受信任根（本机 runner 环境），在 Gety
   沙箱里则仅额外信任这一个 CA， 校验始终开启，安全性不降级。`verify_tls` 保持
   `true`。
2. **兜底（关闭校验）**：把 `verify_tls` 设为 `false`
   直接绕过链校验。这会**削弱安全性**，
   仅在你完全信任当前网络时启用；网络恢复正常后请改回 `true`。

#### `ca_pem` 里的 PEM 从哪复制

代理根证书通常已被 IT/软件装进你的系统证书库（所以浏览器才信任它）。取法任选：

- **Windows 证书管理器**：`Win+R` → `certlm.msc`（或 `certmgr.msc`）→
  「受信任的根证书颁发机构 → 证书」→ 找到代理 CA（常见名称含
  `Fiddly`/`Charles`/`mitmproxy`/杀软名/公司名）→ 右键「所有任务 → 导出」→
  选「Base-64 编码 X.509 (.CER)」保存 → 用记事本打开，复制
  `-----BEGIN CERTIFICATE-----` 到 `-----END CERTIFICATE-----` 的全部内容。
- **抓包/代理工具自带导出**：Fiddler「Tools → Options → HTTPS → Export Root
  Certificate」；Charles「Help → SSL Proxying → Save Charles Root
  Certificate」； mitmproxy 直接取 `~/.mitmproxy/mitmproxy-ca-cert.pem`。
- **命令行（Git 自带
  openssl）**：`openssl s_client -connect imap.163.com:993
  -showcerts`，复制服务端返回链里**最顶端那张自签根证书**的
  PEM 块。

连接器会自动把粘贴内容按 64
字符重新折行，因此即使输入框把多行压成一行也能正确解析；
可粘贴单个根证书，也可粘贴整条链。注意要含**根证书**（自签的那张），只贴中间证书无法锚定。

> 提示：`ca_pem` 属于 manifest 字段。改动 manifest 后必须
> `gety connector remove` 再重装（不是 restart）才会生效。

## 本地验证

```bash
cp .env.example .env      # 填入真实邮箱与授权码（勿提交 .env）
deno task verify          # fmt + lint + check + test + build（无网络依赖）
deno task runner -- --reset-state   # 真连 IMAP 跑一次，输出写入 dev/runs/<时间戳>/
```

runner 会在独立进程里按 manifest 的 `permissions` 启动连接器，是真实的权限沙箱
测试。跑完检查 `dev/runs/<时间戳>/` 里的 `updates.json`、`docs/` 与
`state.after.json`，确认稳定 id、纯文本正文、RFC 3339 时间戳与增量行为。

> runner 用 `deno task build` 的产物，改代码后自动重建；若单独改 manifest， 需
> `deno task generate` 重生成 `src/gen/manifest.d.ts`。

## 安装进 Gety

```bash
gety connector install . --dry-run   # 先看权限摘要（无 `!` 高风险行）
gety connector install --yes --secret auth_code   # auth_code 是 password 字段，必须用 --secret
gety connector poll qxjedtz-netease-mail
gety connector show qxjedtz-netease-mail
gety search "关键词" -c "网易邮箱"
```

或在 **Gety → 设置 → 连接器 → 从本地文件夹安装**，在权限审阅后填写配置。

改代码后 `deno task build` 再 `gety connector restart qxjedtz-netease-mail`； 改
id / 字段 / 游标语义后用 `gety connector rebuild qxjedtz-netease-mail`
清旧文档； 改 `manifest.json`（含权限）后需 `gety connector remove` 再装。

## 发布（需要时再做）

- manifest `id` 已设为带你前缀的唯一值 `qxjedtz-netease-mail`（id
  一经发布不可更改）。 `package.json` 顶层 `name` / `homepage` / `repository`
  请替换为你自己的仓库地址。
- 若 id、字段或游标跳过逻辑变更过，升级时把 manifest `sync_version` +1，
  让老用户自动重建。
- GitHub Releases：`deno task build && deno task package` 产出
  `release/manifest.json` 与 `<id>-<version>.zip`；打 `v*` tag 触发发布流。
- npm：`package.json.gety` 由 `deno task sync` 从 manifest 生成；`files` 需含
  `icon.svg`；`homepage` 指向本文档。

## 已知限制 / 取舍

- 仅 INBOX，仅正文文本，不含附件、不含邮件内嵌图片。
- 不跟踪 `FLAGS`（已读/未读/星标）变化——只按 UID 抓取**新邮件**。
- 首次只索引最近 N 封历史邮件；更早的历史需调大 `initial_fetch_limit` 或重建。
- 未实现 OAuth / 邮箱大师客户端本地缓存文件读取（走标准 IMAP
  即可覆盖网易邮箱）。

## 目录

```
manifest.json          连接器清单（含 config、permissions、icon）
src/index.ts           IMAP 客户端 + MIME 解码 + poll()
src/index.test.ts      纯函数单测（reader / literal / parseMail / 解码）
src/gen/manifest.d.ts  由 manifest 生成的 ManifestConfig 类型（勿手改）
dev/                   本地 runner 与沙箱派生
vendor/gety-deno/      SDK 与 host runner（来自样本）
dist/main.js           构建产物（manifest.entry 指向它）
```
