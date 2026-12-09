# Changelog

本文件遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## 0.2.8

### 变更

- 补充 **MIT LICENSE** 文件，并在 `package.json` 增加 `license: "MIT"`
  字段，随新 npm 版本发布（连接器会访问用户邮箱，明确开源许可）。
- 无功能性改动，仅许可与版本元数据。

## 0.2.7

### 修复（根因）

- **`qpToBytes` 软换行死循环**：quoted-printable 解码遇到 `=\r\n`（QP
  软换行，中文/HTML 邮件极常见） 时，内层
  `while (input[i] === '\r' || input[i] === '\n') i++;` 从 `=`
  处开始、条件立即为假不前进， 随后 `i--` 又回退，与外层 `i++` 抵消 →
  **无限循环**。它发生在 `parseMail` 的同步阶段（命令返回后、
  不受任何看门狗保护），堵死事件循环 → 表现为「拉取 1-10
  之后彻底静默、既不报错也不产出、直到被 Gety 600s 看门狗强杀」。改为从 `i+1`
  起扫描并正确跳过软换行。
- 已用真实邮箱端到端验证：200 封邮件一秒内索引完成、增量 poll 正常。

## 0.2.6

### 诊断 / 修复

- 0.2.5 后日志仍停在 `拉取 1-10/200`、且 90s 看门狗不触发 → 推断 `readResponse`
  在已缓冲 数据上形成微任务链，饿死了 `setTimeout`
  定时器（既不报错也不产出的典型表现）。
- `readResponse` 每读一行前 `await setTimeout(0)` 让出宏任务，保证看门狗与 Gety
  心跳可触发； 每 5 行打印 `[tag] 已读 N 行响应…`；`UID FETCH`
  返回后打印收到条数；poll 起始打印 `netease-mail build 0.2.6-diag`
  以便确认真在跑新代码。

## 0.2.5

### 修复

- **真正的"同步中 0/0 一小时无输出"根因**：连接器执行日志显示卡在
  `拉取 1-10/200 封` 之后、 且 90s 命令看门狗未触发——因为看门狗在 `UID FETCH`
  命令返回后即被 `clearTimeout`， 而**命令返回之后的同步 `parseMail`
  阶段没有任何超时**。`htmlToText` 的 `<a>` 正则 `([\s\S]*?)</a>` 在大量未闭合
  `<a>`（营销/通知邮件常见）上呈 O(n²) 灾难性回溯：实测 1.7MB 输入旧版约 15
  秒、并随大小平方增长，足以堵死事件循环 → 无 yield、无报错、 直到被 Gety 600s
  看门狗强杀（`deno poll idle timeout ... no frames`）。
- 改为**线性 `rewriteAnchors`**（单向前进扫描），并对单封 HTML 正文加
  `HTML_MAX_CHARS=2MB` 截断兜底。实测同一 1.7MB 病态输入现 **12ms** 完成。新增 3
  项测试（含线性回归守卫）。

## 0.2.4

### 改进 / 加固

- **每命令响应超时**：`command()` 增加 90s 看门狗，若某条 IMAP
  命令（LOGIN/ID/SELECT/
  SEARCH/FETCH）在该时间内无任何数据返回，主动断开并抛出带命令名的明确错误，
  不再静默挂死到被 Gety 的 600s
  看门狗强杀（`deno poll idle timeout ... no frames`）。
- **更快产出第一帧**：`FETCH_CHUNK` 与 `BATCH_SIZE` 由 25/20 降到
  10，首批文档更早出现， 持续给出进度日志与心跳。
- 新增测试：验证 socket 被超时打断时，阻塞中的读会抛出该错误（看门狗路径）。

## 0.2.3

### 修复

- **大邮箱同步长时间停在「0/0 同步中」**：`LineReader` 旧实现每收到一个 TCP
  分片都会 重新分配并把整个缓冲全量拷贝一遍，读取大 `BODY[]`
  字面量时拷贝量随缓冲增长呈 O(n²)。 经 TLS 拦截代理、含较大邮件的收件箱会因此
  CPU 空转数分钟且期间无任何输出，看起来像卡死。 现改为几何增长缓冲 +
  惰性压缩（摊还 O(分片长)）。新增 300KB 字面量分 4096 片测试，实测 2ms 完成。
- 已用真实 imap.163.com 探针验证：连接、问候、LOGIN
  往返与状态判定均正常（排除网络因素）。

## 0.2.2

### 修复 / 改进

- **首次同步长时间停在「0/0 同步中」**：`fetchSources` 之前把所有目标 UID
  拼成单条
  `UID FETCH 1:N (UID BODY.PEEK[])`，必须等服务器把全部邮件全文传完并缓冲后才产出第一批，
  大邮箱（尤其含大附件）下首批文档迟迟不出现，且容易触发 Gety「10 分钟无输出判
  hung 取消」。 现改为按 `FETCH_CHUNK=25`
  分块拉取、每块取完即产出，并每块打印「拉取 x-y/z 封」进度日志，
  既让首批文档尽快可见、内存可控，也持续重置心跳计时。

## 0.2.1

### 修复

- **响应状态判定大小写 bug**：`readResponse` 之前用大写的响应行去匹配小写 tag
  拼出的 `a0001 OK` 前缀，永远匹配不上，导致服务器返回
  `a0001 OK LOGIN completed`（登录成功） 也被判为 `BAD`，抛出「登录失败」。该
  bug 影响所有命令（LOGIN / SELECT / SEARCH / FETCH）。 现抽出纯函数
  `classifyTaggedLine`：tag 前缀按原始大小写匹配、状态词按大写不敏感匹配， 并补
  6 项回归测试。
- 说明：此 bug 自 0.1.0 即存在，只是此前 TLS
  拦截问题先挡住，未走到登录步骤才暴露。

## 0.2.0

### 新增

- `ca_pem` 配置字段：粘贴 TLS 拦截代理的根证书（PEM），在**保持 `verify_tls`
  校验开启** 的前提下仅额外信任该 CA，替代「关闭校验」这一削弱安全的兜底方案。
- PEM 归一化：自动按 64
  字符重新折行，兼容被输入框压成一行的粘贴，支持单个根证书或整条链。
- 沙箱兼容：Gety 沙箱不授予 `sys:ca` 时自动退化为「仅信任用户提供的 CA」，本机
  runner 则合并内置根证书。

### 变更

- `verify_tls` 字段描述补充推荐改用 `ca_pem` 的说明。

> 注意：新增 `ca_pem` 属于 manifest 变更，需
> `gety connector remove netease-mail` 后重新安装才会生效。

## 0.1.0

### 新增

- 首个版本：通过 IMAP（163 / 126 / yeah / 自定义主机）索引 INBOX。
- 首次同步最近 N 封邮件（默认 200），之后按 UID 增量。
- 零运行时第三方依赖：`node:tls` + 自研 IMAP4rev1 客户端 + 自研 MIME/RFC 2047 /
  QP / base64 解码，支持 UTF-8 / GBK / GB2312 / Big5。
- 邮件正文优先 `text/plain`，无则把 `text/html` 转纯文本；不含附件。
- `verify_tls` 开关，应对 TLS 拦截代理。
- 基于 UIDVALIDITY + `dataDir` uid 集合的删除检测。
