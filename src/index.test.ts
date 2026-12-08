import assert from 'node:assert/strict';
import {
	base64ToBytes,
	classifyTaggedLine,
	decodeMimeWords,
	htmlToText,
	imapQuote,
	LineReader,
	normalizeCharset,
	normalizePemChain,
	parseFetch,
	parseMail,
	qpToBytes,
	readLogicalLine,
	splitMultipart,
	toRanges,
} from './index.ts';

/** Minimal event emitter that stands in for a node:tls socket. */
class FakeSock {
	private h = new Map<string, Array<(...a: unknown[]) => void>>();
	on(ev: string, cb: (...a: unknown[]) => void) {
		(this.h.get(ev) ?? this.h.set(ev, []).get(ev)!).push(cb);
	}
	once(ev: string, cb: (...a: unknown[]) => void) {
		const w = (...a: unknown[]) => {
			this.removeListener(ev, w);
			cb(...a);
		};
		this.on(ev, w);
	}
	removeListener(ev: string, cb: (...a: unknown[]) => void) {
		this.h.set(ev, (this.h.get(ev) ?? []).filter((c) => c !== cb));
	}
	write() {
		return true;
	}
	destroy(err?: unknown) {
		if (err) this.emit('error', err);
	}
	emit(ev: string, ...a: unknown[]) {
		for (const cb of [...(this.h.get(ev) ?? [])]) cb(...a);
	}
}

function utf8(s: string): Uint8Array {
	return new TextEncoder().encode(s);
}

function b64Utf8(s: string): string {
	const bytes = utf8(s);
	let bin = '';
	for (const b of bytes) bin += String.fromCharCode(b);
	return btoa(bin);
}

Deno.test('imapQuote escapes quotes and backslashes', () => {
	assert.equal(imapQuote('plain'), '"plain"');
	assert.equal(imapQuote('a"b'), '"a\\"b"');
	assert.equal(imapQuote('c\\d'), '"c\\\\d"');
});

Deno.test('toRanges compresses sorted uids into ranges', () => {
	assert.equal(toRanges([]), '1:0');
	assert.equal(toRanges([1, 2, 3, 4, 5]), '1:5');
	assert.equal(toRanges([1, 2, 3, 7, 8, 11, 12]), '1:3,7:8,11:12');
});

Deno.test('base64ToBytes / qpToBytes decode ASCII round-trip', () => {
	assert.equal(new TextDecoder().decode(base64ToBytes('aGVsbG8=')), 'hello');
	// =20 is space; CRLF soft break should collapse.
	assert.equal(
		new TextDecoder().decode(qpToBytes('hi=20there=21')),
		'hi there!',
	);
});

Deno.test('qpToBytes: soft line break (=CRLF) collapses and does not hang', () => {
	// 旧实现遇到 "=\r\n" 会原地死循环（同步堵死事件循环），必须正常返回
	assert.equal(new TextDecoder().decode(qpToBytes('ab=\r\ncd')), 'abcd');
	assert.equal(new TextDecoder().decode(qpToBytes('a=\r\n\r\nb')), 'ab');
	assert.equal(new TextDecoder().decode(qpToBytes('end=')), 'end=');
	assert.equal(new TextDecoder().decode(qpToBytes('x=\r\n=41')), 'xA');
});

Deno.test('normalizeCharset maps aliases safely', () => {
	assert.equal(normalizeCharset('utf8'), 'utf-8');
	assert.equal(normalizeCharset('gb2312'), 'gbk');
	assert.equal(normalizeCharset('us-ascii'), 'iso-8859-1');
	assert.equal(normalizeCharset('  '), 'utf-8');
});

Deno.test('decodeMimeWords handles UTF-8 base64 and GBK Q-encoding', () => {
	// "?utf-8?B?..." = base64 of "你好"
	assert.equal(
		decodeMimeWords('=?utf-8?B?5L2g5aW9?='),
		'你好',
	);
	// Q-encoded ASCII with soft breaks.
	assert.equal(
		decodeMimeWords('Subject =?utf-8?Q?Hello_World?='),
		'Subject Hello World',
	);
	// Multiple adjacent encoded words with intervening whitespace collapse.
	assert.equal(
		decodeMimeWords('=?utf-8?B?5L2g?= =?utf-8?B?5aW9?='),
		'你好',
	);
	// Raw string with no encoded words is returned unchanged.
	assert.equal(decodeMimeWords('plain subject'), 'plain subject');
});

Deno.test('parseFetch reads UID + literal body from a FETCH response', () => {
	const body = utf8('Subject: hi\r\n\r\nbody');
	const fake: Parameters<typeof parseFetch>[0] = {
		text: `* 3 FETCH (UID 42 FLAGS (\\Seen) BODY[] <LITERAL:0>)`,
		literals: [body],
	};
	const r = parseFetch(fake);
	assert(r);
	assert.equal(r.uid, 42);
	assert.equal(new TextDecoder().decode(r.source), 'Subject: hi\r\n\r\nbody');
});

Deno.test('splitMultipart finds parts and stops at the closer', () => {
	const src = utf8(
		'preamble\r\n--B\r\nContent-Type: text/plain\r\n\r\nhello\r\n--B\r\n' +
			'Content-Type: text/html\r\n\r\n<b>hi</b>\r\n--B--\r\nepilogue',
	);
	const parts = splitMultipart(src, 'B');
	assert.equal(parts.length, 2);
	assert.equal(parts[0].headers['content-type'], 'text/plain');
	assert.equal(new TextDecoder().decode(parts[0].body), 'hello');
	assert.equal(parts[1].headers['content-type'], 'text/html');
});

Deno.test('htmlToText strips tags, preserves link URLs and entities', () => {
	const html =
		'<div><a href="https://x.test">link</a><br>one&amp;two <b>bold</b></div>';
	const text = htmlToText(html);
	assert(text.includes('link (https://x.test)'));
	assert(text.includes('one&two'));
	assert(text.includes('bold'));
	assert(!text.includes('<'));
});

Deno.test('htmlToText: unclosed <a> still yields URL; <abbr>/<article> not anchors', () => {
	const text = htmlToText(
		'<abbr title="t">ABBR</abbr><article>a<art>text<a href="u1">x',
	);
	assert(text.includes('u1'));
	assert(text.includes('x'));
});

Deno.test('htmlToText: large unclosed-<a> input is linear (no catastrophic hang)', () => {
	const html = '<a href="https://y.example/2">营销链接'.repeat(50000);
	const t0 = Date.now();
	const out = htmlToText(html);
	const ms = Date.now() - t0;
	assert(out.includes('https://y.example/2'));
	assert(ms < 3000, `expected linear processing, took ${ms}ms`);
});

Deno.test('parseMail decodes a NetEase-flavoured text/plain email', () => {
	const src = utf8(
		[
			'From: =?utf-8?B?5byg5LiJ?= <zhang@163.com>',
			'To: me@example.com',
			'Subject: =?utf-8?Q?=E4=BD=A0=E5=A5=BD=E4=B8=96=E7=95=8C?=',
			'Date: Wed, 26 Nov 2025 10:00:00 +0800',
			'Message-Id: <abc@163.com>',
			'Content-Type: text/plain; charset=utf-8',
			'Content-Transfer-Encoding: base64',
			'',
			b64Utf8('这是邮件正文'),
			'',
		].join('\r\n'),
	);
	const parsed = parseMail(src);
	assert.equal(parsed.subject, '你好世界');
	assert(parsed.from.includes('张三'));
	assert(parsed.from.includes('zhang@163.com'));
	assert.equal(parsed.messageId, 'abc@163.com');
	// 2025-11-26 10:00 +0800 == 02:00Z
	assert(parsed.date.startsWith('2025-11-26T02:00:00'));
	assert(parsed.body.includes('这是邮件正文'));
});

Deno.test('parseMail falls back to HTML→text when no text/plain part', () => {
	const src = utf8(
		[
			'Subject: hi',
			'Content-Type: text/html; charset="utf-8"',
			'',
			'<div>Hello <b>world</b> &nbsp;!</div>',
		].join('\r\n'),
	);
	const parsed = parseMail(src);
	assert(parsed.body.includes('Hello'));
	assert(parsed.body.includes('world'));
	assert(!parsed.body.includes('<b>'));
});

Deno.test('parseMail yields a placeholder for attachment-only mail', () => {
	const src = utf8(
		[
			'Subject: attach',
			'Content-Type: multipart/mixed; boundary="X"',
			'',
			'--X',
			'Content-Type: application/pdf; name="doc.pdf"',
			'Content-Disposition: attachment; filename="doc.pdf"',
			'',
			'binary...',
			'--X--',
		].join('\r\n'),
	);
	const parsed = parseMail(src);
	assert.equal(parsed.body, '(无可读正文)');
});

Deno.test('LineReader.readLine returns a full CRLF line', async () => {
	const sock = new FakeSock();
	const r = new LineReader(sock as never);
	const p = r.readLine();
	sock.emit('data', utf8('hello world\r\nrest'));
	assert.equal(await p, 'hello world');
});

Deno.test('LineReader handles chunked delivery', async () => {
	const sock = new FakeSock();
	const r = new LineReader(sock as never);
	const p = r.readLine();
	// Split a CRLF across chunks to prove the buffer accumulates properly.
	sock.emit('data', utf8('ab\r'));
	await new Promise((res) => setTimeout(res, 0));
	sock.emit('data', utf8('\ncd\r\n'));
	assert.equal(await p, 'ab');
	assert.equal(await r.readLine(), 'cd');
});

Deno.test('readLogicalLine assembles a FETCH response with an inline literal', async () => {
	const sock = new FakeSock();
	const r = new LineReader(sock as never);
	const wire = '* 3 FETCH (UID 42 FLAGS (\\Seen) BODY[] {11}\r\n' +
		'Subject: hi' + // 11 bytes
		'\r\n)\r\n';
	const p = readLogicalLine(r);
	sock.emit('data', utf8(wire));
	const logical = await p;
	assert.ok(logical);
	assert.equal(logical!.literals.length, 1);
	assert.equal(new TextDecoder().decode(logical!.literals[0]), 'Subject: hi');
	assert.ok(logical!.text.includes('<LITERAL:0>'));
	const fetched = parseFetch(logical!);
	assert.ok(fetched);
	assert.equal(fetched!.uid, 42);
	assert.equal(new TextDecoder().decode(fetched!.source), 'Subject: hi');
});

const CERT_B64 =
	'MIIDpDCCAoygAwIBAgIUQ2FrZUJ5dGVTZXJpYWxXYXNIZXJlMTIzNDU2Nzg5MDEy' +
	'MzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDEyMzQ1Njc4OTAKBggqhkjOPQ';

function pemBlock(b64: string): string {
	const body = b64.replace(/(.{64})/g, '$1\n');
	return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
}

Deno.test('normalizePemChain: empty / whitespace input returns []', () => {
	assert.equal(normalizePemChain('').length, 0);
	assert.equal(normalizePemChain('   \n  ').length, 0);
});

Deno.test('normalizePemChain: multiline PEM re-wraps at 64 chars', () => {
	const out = normalizePemChain(pemBlock(CERT_B64));
	assert.equal(out.length, 1);
	assert.ok(out[0].startsWith('-----BEGIN CERTIFICATE-----\n'));
	assert.ok(out[0].endsWith('\n-----END CERTIFICATE-----'));
	const body = out[0]
		.replace('-----BEGIN CERTIFICATE-----\n', '')
		.replace('\n-----END CERTIFICATE-----', '');
	assert.equal(body.replace(/\n/g, ''), CERT_B64);
	for (const line of body.split('\n').slice(0, -1)) {
		assert.equal(line.length, 64);
	}
});

Deno.test('normalizePemChain: collapsed single-line PEM matches multiline form', () => {
	const collapsed =
		`-----BEGIN CERTIFICATE-----${CERT_B64}-----END CERTIFICATE-----`;
	assert.equal(
		normalizePemChain(collapsed)[0],
		normalizePemChain(pemBlock(CERT_B64))[0],
	);
});

Deno.test('normalizePemChain: certificate chain yields every cert', () => {
	const chain = pemBlock(CERT_B64) + pemBlock('QUJDRA==');
	const out = normalizePemChain(chain);
	assert.equal(out.length, 2);
});

Deno.test('normalizePemChain: non-empty input without PEM markers throws', () => {
	assert.throws(() => normalizePemChain('not a pem at all'), /ca_pem/);
});

Deno.test('classifyTaggedLine: lowercase tag + uppercase status word is OK', () => {
	// 回归：真实服务器回显 `a0001 OK LOGIN completed`，曾因大小写误判为 BAD
	assert.equal(classifyTaggedLine('a0001 OK LOGIN completed', 'a0001'), 'OK');
});

Deno.test('classifyTaggedLine: NO / BAD / BYE statuses', () => {
	assert.equal(
		classifyTaggedLine('a0002 NO [AUTHENTICATIONFAILED] Login error', 'a0002'),
		'NO',
	);
	assert.equal(classifyTaggedLine('a0003 BAD syntax error', 'a0003'), 'BAD');
	assert.equal(classifyTaggedLine('a0004 BYE server closing', 'a0004'), 'BYE');
});

Deno.test('classifyTaggedLine: status word is case-insensitive', () => {
	assert.equal(classifyTaggedLine('a0001 ok hi there', 'a0001'), 'OK');
});

Deno.test('classifyTaggedLine: non-matching tag returns null', () => {
	assert.equal(classifyTaggedLine('* 3 EXISTS', 'a0001'), null);
	assert.equal(classifyTaggedLine('a0002 OK done', 'a0001'), null);
});

Deno.test('classifyTaggedLine: tagged line with unknown status is BAD', () => {
	assert.equal(classifyTaggedLine('a0001 WAT whatever', 'a0001'), 'BAD');
});

Deno.test('LineReader: large literal delivered in many small chunks', async () => {
	const sock = new FakeSock();
	const r = new LineReader(sock as never);
	const N = 300_000;
	const body = new Uint8Array(N);
	for (let i = 0; i < N; i++) body[i] = (i * 31 + 7) & 0xff;
	const head = utf8(`* 9 FETCH (UID 42 BODY[] {${N}}\r\n`);
	const tail = utf8('\r\n)\r\n');
	const wire = new Uint8Array(head.length + N + tail.length);
	wire.set(head, 0);
	wire.set(body, head.length);
	wire.set(tail, head.length + N);

	const p = readLogicalLine(r);
	const CH = 4096;
	for (let i = 0; i < wire.length; i += CH) {
		sock.emit('data', wire.subarray(i, Math.min(i + CH, wire.length)));
	}
	const logical = await p;
	assert.ok(logical);
	assert.equal(logical!.literals.length, 1);
	assert.equal(logical!.literals[0].length, N);
	assert.equal(logical!.literals[0][0], body[0]);
	assert.equal(logical!.literals[0][N - 1], body[N - 1]);
	assert.ok(logical!.text.includes('UID 42'));
	assert.ok(logical!.text.includes('<LITERAL:0>'));
});

Deno.test('LineReader: socket error unblocks a pending read (watchdog path)', async () => {
	const sock = new FakeSock();
	const r = new LineReader(sock as never);
	const p = r.readLine(); // 无数据 → 挂起等待
	setTimeout(() => sock.destroy(new Error('IMAP 响应超时')), 10);
	await assert.rejects(() => p, /响应超时/);
});
