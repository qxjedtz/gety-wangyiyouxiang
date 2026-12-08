const message = [
	'网易邮箱连接器 (netease-mail) — 准备提示',
	'',
	'1. 在网页版邮箱「设置 → POP3/SMTP/IMAP」中开启 IMAP 服务，',
	'   并生成「客户端授权码」（不是登录密码）。',
	'2. 复制 .env.example 为 .env，填写 EMAIL / AUTH_CODE / IMAP_HOST 等；',
	'   本地验证：',
	'     deno task verify',
	'     deno task runner -- --reset-state',
	'3. 安装进 Gety：',
	'     gety connector install . --dry-run',
	'     gety connector install --yes --secret auth_code',
	'     gety connector poll netease-mail',
	'',
	'详见 README.md。',
].join('\n');

console.log(message);
