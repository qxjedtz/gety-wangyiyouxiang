import {
	Connector,
	del,
	type PollResult,
	upsert,
} from '@gety-ai/connector-sdk';
import type { ManifestConfig } from './gen/manifest.d.ts';
import tls from 'node:tls';

/**
 * Zero-dependency Gety connector for NetEase mail (163 / 126 / yeah / custom
 * IMAP hosts). It speaks a small, well-defined subset of IMAP4rev1 over a TLS
 * socket and parses RFC 822 messages into Gety documents.
 *
 * Scope (confirmed with the user):
 *  - INBOX only
 *  - First sync: the most recent N mails (default 200), then incremental by UID
 *  - Body -> plain text (prefer text/plain, fall back to stripped text/html)
 *  - Attachments ignored (binary extraction is out of scope)
 *  - No browser link per mail (IMAP mail has no stable web URL)
 */

const DOC_TYPE = 'netease-mail:email';
const MAX_CONTENT_CHARS = 9_000_000; // under Gety's 10 MB per-doc content cap
const BATCH_SIZE = 10;
const FETCH_CHUNK = 10; // 每次 UID FETCH 拉取的封数，边取边产出，避免首包前长时间无输出
const CMD_TIMEOUT_MS = 90_000; // 单条 IMAP 命令无响应超时，远小于 Gety 的 600s 看门狗

type MailState = {
	uidValidity: number;
	lastUid: number;
};

// ---------------------------------------------------------------------------
// Minimal event-driven line/literal reader over a Node TLS socket
// ---------------------------------------------------------------------------

type Emitter = {
	on(ev: string, cb: (...a: unknown[]) => void): void;
	once(ev: string, cb: (...a: unknown[]) => void): void;
	removeListener(ev: string, cb: (...a: unknown[]) => void): void;
	write(data: string): boolean;
	destroy(err?: Error): void;
};

export class LineReader {
	private buf = new Uint8Array(1 << 16); // 初始 64 KiB，按需几何增长
	private len = 0; // buf[0..len) 为有效字节
	private pos = 0; // 读游标，已消费字节到此为止
	private closed = false;
	private err: Error | null = null;
	private waiters: (() => void)[] = [];
	private onData: (...a: unknown[]) => void;
	private onEnd: (...a: unknown[]) => void;
	private onError: (...a: unknown[]) => void;

	constructor(private readonly socket: Emitter) {
		this.onData = (c) => {
			this.append(c as Uint8Array);
			this.wake();
		};
		this.onEnd = () => {
			this.closed = true;
			this.wake();
		};
		this.onError = (e) => {
			this.err = e instanceof Error ? e : new Error(String(e));
			this.closed = true;
			this.wake();
		};
		socket.on('data', this.onData);
		socket.on('end', this.onEnd);
		socket.on('close', this.onEnd);
		socket.on('error', this.onError);
	}

	dispose() {
		this.socket.removeListener('data', this.onData);
		this.socket.removeListener('end', this.onEnd);
		this.socket.removeListener('close', this.onEnd);
		this.socket.removeListener('error', this.onError);
	}

	/**
	 * 把分片追加到缓冲区。已消费字节足够多、或剩余空间不足时才压缩/扩容，
	 * 因此追加分片是摊还 O(分片长)，避免旧实现每片全量重拷导致的 O(n²)。
	 */
	private append(chunk: Uint8Array) {
		if (chunk.length === 0) return;
		const unread = this.len - this.pos;
		if (
			this.pos > 0 &&
			(this.pos >= (this.buf.length >> 1) ||
				unread + chunk.length > this.buf.length)
		) {
			this.buf.copyWithin(0, this.pos, this.len);
			this.len = unread;
			this.pos = 0;
		}
		if (this.len + chunk.length > this.buf.length) {
			let cap = this.buf.length;
			const need = this.len + chunk.length;
			while (cap < need) cap <<= 1;
			const nb = new Uint8Array(cap);
			nb.set(this.buf.subarray(0, this.len));
			this.buf = nb;
		}
		this.buf.set(chunk, this.len);
		this.len += chunk.length;
	}

	private wake() {
		const w = this.waiters;
		this.waiters = [];
		for (const f of w) f();
	}

	private async ensure(cond: () => boolean) {
		while (!cond()) {
			if (this.err) throw this.err;
			if (this.closed) return;
			await new Promise<void>((res) => {
				this.waiters.push(res);
			});
		}
		if (this.err) throw this.err;
	}

	async readLine(): Promise<string | null> {
		await this.ensure(() => this.indexOfCRLF() >= 0 || this.closed);
		const idx = this.indexOfCRLF();
		if (idx < 0) return this.len > this.pos ? this.takeRest() : null;
		const line = new TextDecoder('utf-8').decode(
			this.buf.subarray(this.pos, idx),
		);
		this.pos = idx + 2;
		return line;
	}

	async readBytes(n: number): Promise<Uint8Array> {
		await this.ensure(() => this.len - this.pos >= n || this.closed);
		if (this.len - this.pos < n) {
			throw new Error('connection closed while reading literal');
		}
		const out = this.buf.slice(this.pos, this.pos + n);
		this.pos += n;
		return out;
	}

	private indexOfCRLF(): number {
		for (let i = this.pos; i + 1 < this.len; i++) {
			if (this.buf[i] === 13 && this.buf[i + 1] === 10) return i;
		}
		return -1;
	}

	private takeRest(): string {
		const line = new TextDecoder('utf-8').decode(
			this.buf.subarray(this.pos, this.len),
		);
		this.pos = this.len;
		return line;
	}
}

// ---------------------------------------------------------------------------
// IMAP4rev1 client subset
// ---------------------------------------------------------------------------

/**
 * Assemble one IMAP logical response line, resolving every `{N}` literal to
 * its raw bytes and inserting `<LITERAL:i>` placeholders into `text`. After
 * consuming the literal bytes the reader continues on the next physical line
 * until it encounters a line without a trailing literal marker.
 */
export async function readLogicalLine(
	reader: LineReader,
): Promise<ImapUntagged | null> {
	const literals: Uint8Array[] = [];
	let text = '';
	let sawAny = false;
	while (true) {
		const raw = await reader.readLine();
		if (raw === null) {
			if (!sawAny && literals.length === 0) return null;
			break;
		}
		sawAny = true;
		const m = raw.match(/\{(\d+)\+?\}$/);
		if (!m) {
			// A lone CRLF right after a literal terminates the literal block;
			// skip it and keep reading the response continuation.
			if (raw === '' && literals.length > 0 && text.endsWith('>')) {
				continue;
			}
			text += text ? ' ' + raw : raw;
			break;
		}
		const n = Number(m[1]);
		const head = raw.slice(0, raw.length - m[0].length).trimEnd();
		text += text ? ' ' + head : head;
		const data = await reader.readBytes(n);
		text += ` <LITERAL:${literals.length}>`;
		literals.push(data);
	}
	return { text, literals };
}

export interface ImapResponse {
	tag: string;
	status: 'OK' | 'NO' | 'BAD' | 'BYE';
	line: string;
	untagged: ImapUntagged[];
}

export interface ImapUntagged {
	text: string;
	literals: Uint8Array[];
}

/**
 * 把用户粘贴的 PEM 文本归一化为证书数组。兼容三种粘贴形态：
 * 标准多行、被 UI 压成一行的 base64、以及整条证书链。每个证书按 64 字符
 * 重新折行，返回可直接传给 `tls` 的 `ca` 的 PEM 字符串数组。
 * 输入为空返回空数组；非空但解析不到任何证书块则抛错。
 */
export function normalizePemChain(input: string): string[] {
	const text = (input || '').trim();
	if (!text) return [];
	const out: string[] = [];
	const re = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text)) !== null) {
		const b64 = m[1].replace(/[^A-Za-z0-9+/=]/g, '');
		if (!b64) continue;
		const body = b64.replace(/(.{64})/g, '$1\n').replace(/\n+$/, '');
		out.push(
			`-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----`,
		);
	}
	if (out.length === 0) {
		throw new Error(
			'ca_pem 未包含有效的 PEM 证书块（需 -----BEGIN CERTIFICATE----- 包裹）',
		);
	}
	return out;
}

/**
 * 判定一条带标签（tagged）完成行的状态。服务器会原样回显我们发送的 tag，
 * 但状态词（OK/NO/BAD/BYE）大小写不敏感，因此 tag 前缀用原始大小写匹配、
 * 状态词用大写匹配。非本 tag 的行返回 `null`；本 tag 但状态词无法识别返回
 * `'BAD'`（与历史行为一致）。
 */
export function classifyTaggedLine(
	text: string,
	tag: string,
): ImapResponse['status'] | null {
	if (!text.startsWith(`${tag} `)) return null;
	const tu = text.toUpperCase();
	const tagU = tag.toUpperCase();
	if (tu.startsWith(`${tagU} OK`)) return 'OK';
	if (tu.startsWith(`${tagU} NO`)) return 'NO';
	if (tu.startsWith(`${tagU} BAD`)) return 'BAD';
	if (tu.startsWith(`${tagU} BYE`)) return 'BYE';
	return 'BAD';
}

class ImapClient {
	private seq = 0;
	private reader: LineReader | null = null;
	private socket: Emitter | null = null;

	private constructor(
		private readonly host: string,
		private readonly port: number,
		private readonly verifyTls: boolean,
		private readonly ca: string[] | undefined,
		private readonly signal: AbortSignal,
	) {}

	static async connect(
		host: string,
		port: number,
		verifyTls: boolean,
		ca: string[] | undefined,
		signal: AbortSignal,
	): Promise<ImapClient> {
		const client = new ImapClient(host, port, verifyTls, ca, signal);
		await client.open();
		return client;
	}

	private async open() {
		const socket = tls.connect({
			host: this.host,
			port: this.port,
			servername: this.host,
			rejectUnauthorized: this.verifyTls,
			ca: this.ca,
		}) as unknown as Emitter;

		await new Promise<void>((resolve, reject) => {
			const onReady = () => {
				socket.removeListener('error', onError);
				resolve();
			};
			const onError = (e?: unknown) =>
				reject(e instanceof Error ? e : new Error(String(e)));
			socket.once('secureConnect', onReady);
			socket.once('error', onError);
			this.signal.addEventListener(
				'abort',
				() => socket.destroy(new Error('aborted')),
				{ once: true },
			);
		});

		this.socket = socket;
		this.reader = new LineReader(socket);
		const greeting = await this.reader.readLine();
		if (greeting && greeting.toUpperCase().startsWith('* BYE')) {
			throw new Error(`服务器拒绝连接：${greeting}`);
		}
	}

	close() {
		try {
			this.socket?.destroy();
		} catch { /* ignore */ }
	}

	private nextTag(): string {
		this.seq += 1;
		return `a${this.seq.toString().padStart(4, '0')}`;
	}

	async command(args: string): Promise<ImapResponse> {
		if (!this.reader || !this.socket) throw new Error('not connected');
		if (this.signal.aborted) throw new Error('aborted');
		const tag = this.nextTag();
		const socket = this.socket;
		// 看门狗：若该命令在 CMD_TIMEOUT_MS 内无任何数据返回，主动断开并抛出带
		// 命令名的错误，避免静默挂死直到被 Gety 600s 看门狗强杀。
		const timer = setTimeout(() => {
			try {
				socket.destroy(
					new Error(
						`IMAP 响应超时：${
							CMD_TIMEOUT_MS / 1000
						}s 内无数据（命令：${args}）`,
					),
				);
			} catch { /* ignore */ }
		}, CMD_TIMEOUT_MS);
		try {
			socket.write(`${tag} ${args}\r\n`);
			return await this.readResponse(tag);
		} finally {
			clearTimeout(timer);
		}
	}

	private async readResponse(tag: string): Promise<ImapResponse> {
		const untagged: ImapUntagged[] = [];
		let status: ImapResponse['status'] = 'BAD';
		let line = '';
		let count = 0;
		while (true) {
			if (this.signal.aborted) throw new Error('aborted');
			// 让出宏任务：避免在已缓冲数据上形成的微任务链饿死 setTimeout 看门狗
			// 与 Gety 心跳计时（这正是"卡住但既不报错也不产出"的根因之一）。
			await new Promise<void>((r) => setTimeout(r, 0));
			const parsed = await this.readLogicalLine();
			if (parsed === null) {
				throw new Error(`连接在 ${tag} 完成前被关闭`);
			}
			count++;
			if (count % 5 === 0) {
				console.info(`[${tag}] 已读 ${count} 行响应…`);
			}
			const t = parsed.text;
			const tu = t.toUpperCase();
			const tagged = classifyTaggedLine(t, tag);
			if (tagged !== null) {
				line = t;
				status = tagged;
				return { tag, status, line, untagged };
			} else if (tu === '* BYE' || tu.startsWith('* BYE ')) {
				status = 'BYE';
				untagged.push(parsed);
			} else if (t.startsWith('* ')) {
				untagged.push(parsed);
			}
			// "+ ..." continuations are ignored.
		}
	}

	private readLogicalLine(): Promise<ImapUntagged | null> {
		return readLogicalLine(this.reader!);
	}

	async login(user: string, authCode: string) {
		const res = await this.command(
			`LOGIN ${imapQuote(user)} ${imapQuote(authCode)}`,
		);
		if (res.status !== 'OK') {
			throw new Error(
				`登录失败（请确认已开启 IMAP 服务并使用客户端授权码）：${res.line}`,
			);
		}
	}

	async sendId() {
		await this.command(
			'ID ("name" "Gety" "version" "1" "vendor" "gety-ai")',
		).catch(() => {/* best-effort */});
	}

	async select(
		mailbox: string,
	): Promise<{ uidValidity: number; exists: number }> {
		const res = await this.command(`SELECT ${imapQuote(mailbox)}`);
		if (res.status !== 'OK') {
			throw new Error(`无法打开邮箱 ${mailbox}：${res.line}`);
		}
		let uidValidity = 0;
		let exists = 0;
		for (const u of res.untagged) {
			const uv = u.text.match(/\[UIDVALIDITY (\d+)\]/i);
			if (uv) uidValidity = Number(uv[1]);
			const ex = u.text.match(/^\*\s+(\d+)\s+EXISTS\b/i);
			if (ex) exists = Number(ex[1]);
		}
		if (!uidValidity) throw new Error('服务器未返回 UIDVALIDITY');
		return { uidValidity, exists };
	}

	async searchAll(): Promise<number[]> {
		const res = await this.command('UID SEARCH ALL');
		if (res.status !== 'OK') throw new Error(`UID SEARCH 失败：${res.line}`);
		const uids: number[] = [];
		for (const u of res.untagged) {
			const m = u.text.match(/^\*\s+SEARCH\b(.*)$/i);
			if (m) {
				for (const tok of m[1].trim().split(/\s+/)) {
					if (/^\d+$/.test(tok)) uids.push(Number(tok));
				}
			}
		}
		return uids;
	}

	async *fetchSources(
		uids: number[],
		chunkSize = FETCH_CHUNK,
	): AsyncGenerator<{ uid: number; source: Uint8Array }, void, unknown> {
		if (uids.length === 0) return;
		const sorted = [...uids].sort((a, b) => a - b);
		for (let i = 0; i < sorted.length; i += chunkSize) {
			this.signal.throwIfAborted();
			const slice = sorted.slice(i, i + chunkSize);
			const ranges = toRanges(slice);
			console.info(`拉取 ${i + 1}-${i + slice.length}/${sorted.length} 封 …`);
			const res = await this.command(
				`UID FETCH ${ranges} (UID BODY.PEEK[])`,
			);
			console.info(
				`UID FETCH 完成，收到 ${res.untagged.length} 条 untagged`,
			);
			if (res.status !== 'OK') {
				throw new Error(`UID FETCH 失败：${res.line}`);
			}
			for (const u of res.untagged) {
				const p = parseFetch(u);
				if (p) yield p;
			}
		}
	}

	async logout() {
		await this.command('LOGOUT').catch(() => {});
	}
}

export function toRanges(sorted: number[]): string {
	if (sorted.length === 0) return '1:0';
	const parts: string[] = [];
	let start = sorted[0];
	let prev = sorted[0];
	for (let i = 1; i < sorted.length; i++) {
		const v = sorted[i];
		if (v === prev + 1) {
			prev = v;
			continue;
		}
		parts.push(start === prev ? `${start}` : `${start}:${prev}`);
		start = v;
		prev = v;
	}
	parts.push(start === prev ? `${start}` : `${start}:${prev}`);
	return parts.join(',');
}

export function parseFetch(
	u: ImapUntagged,
): { uid: number; source: Uint8Array } | null {
	const m = u.text.match(/^\*\s+\d+\s+FETCH\s+\((.*)\)\s*$/is);
	if (!m) return null;
	const inner = m[1];
	const uidM = inner.match(/\bUID\s+(\d+)\b/i);
	if (!uidM) return null;
	const bodyIdx = inner.search(/\bBODY(?:\.PEEK)?\[\]/i);
	if (bodyIdx < 0) return null;
	const marker = inner.slice(bodyIdx).match(/<LITERAL:(\d+)>/);
	if (!marker) return null;
	const source = u.literals[Number(marker[1])];
	if (!source) return null;
	return { uid: Number(uidM[1]), source };
}

export function imapQuote(s: string): string {
	return '"' + s.replace(/([\\"])/g, '\\$1') + '"';
}

// ---------------------------------------------------------------------------
// RFC 822 / MIME -> plain text
// ---------------------------------------------------------------------------

export interface ParsedMail {
	subject: string;
	from: string;
	date: string;
	messageId: string;
	body: string;
}

export function splitHeaders(
	raw: Uint8Array,
): { headerText: string; body: Uint8Array } {
	// Blank line separator: \r\n\r\n or \n\n.
	for (let i = 0; i + 3 < raw.length; i++) {
		if (
			raw[i] === 13 && raw[i + 1] === 10 && raw[i + 2] === 13 &&
			raw[i + 3] === 10
		) {
			const headerText = new TextDecoder('iso-8859-1').decode(
				raw.subarray(0, i),
			);
			return { headerText, body: raw.subarray(i + 4) };
		}
	}
	for (let i = 0; i + 1 < raw.length; i++) {
		if (raw[i] === 10 && raw[i + 1] === 10) {
			const headerText = new TextDecoder('iso-8859-1').decode(
				raw.subarray(0, i),
			);
			return { headerText, body: raw.subarray(i + 2) };
		}
	}
	return {
		headerText: new TextDecoder('iso-8859-1').decode(raw),
		body: new Uint8Array(0),
	};
}

export function parseHeaderBlock(block: string): Record<string, string> {
	const headers: Record<string, string> = {};
	const lines = block.replace(/\r\n/g, '\n').split('\n');
	let key = '';
	for (const line of lines) {
		if (line === '') continue;
		if (/^[ \t]/.test(line) && key) {
			headers[key] += ' ' + line.trim();
		} else {
			const idx = line.indexOf(':');
			if (idx > 0) {
				key = line.slice(0, idx).trim().toLowerCase();
				headers[key] = line.slice(idx + 1).trim();
			}
		}
	}
	return headers;
}

export function normalizeCharset(cs: string): string {
	const c = (cs || 'utf-8').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
	if (!c) return 'utf-8';
	if (c === 'utf8') return 'utf-8';
	if (
		c === 'gb2312' || c === 'gb_2312' || c === 'gb-2312' ||
		c === 'ks-c-5601-1987'
	) {
		return 'gbk';
	}
	if (c === 'ascii' || c === 'us-ascii' || c === 'latin1') return 'iso-8859-1';
	if (c === 'latin-1' || c === 'iso8859-1') return 'iso-8859-1';
	return c;
}

function decodeCharsetBytes(charset: string, bytes: Uint8Array): string {
	for (const label of [normalizeCharset(charset), 'gb18030', 'utf-8']) {
		try {
			return new TextDecoder(label, { fatal: false }).decode(bytes);
		} catch { /* try next */ }
	}
	return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

export function base64ToBytes(input: string): Uint8Array {
	const clean = input.replace(/[^A-Za-z0-9+/=]/g, '');
	let bin: string;
	try {
		bin = atob(clean);
	} catch {
		return new Uint8Array(0);
	}
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

export function qpToBytes(input: string): Uint8Array {
	const out: number[] = [];
	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		if (ch !== '=') {
			out.push(ch.charCodeAt(0));
			continue;
		}
		const hex = input.slice(i + 1, i + 3);
		if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
			out.push(parseInt(hex, 16));
			i += 2;
			continue;
		}
		// 软换行：'=' 紧跟 CRLF/LF 表示折行，跳过 '=' 与后续换行，不产出字节。
		// 关键：从 i+1 起扫描，避免在 '=' 处原地打转导致死循环。
		if (input[i + 1] === '\r' || input[i + 1] === '\n') {
			let j = i + 1;
			while (j < input.length && (input[j] === '\r' || input[j] === '\n')) {
				j++;
			}
			i = j - 1; // 外层 for 的 i++ 会落到 j
			continue;
		}
		// 其它情况（末尾孤立 '='、'=' 后非 hex 非换行）按字面保留
		out.push(61);
	}
	return Uint8Array.from(out);
}

function transferDecode(
	bytes: Uint8Array,
	cte: string,
	charset: string,
): string {
	const ascii = new TextDecoder('iso-8859-1').decode(bytes);
	const lower = cte.toLowerCase();
	let decoded: Uint8Array;
	if (lower === 'base64') decoded = base64ToBytes(ascii);
	else if (lower === 'quoted-printable') decoded = qpToBytes(ascii);
	else decoded = bytes;
	return decodeCharsetBytes(charset, decoded);
}

function normalizeCte(cte: string): string {
	return cte.toLowerCase().replace(/[^a-z0-9_-]/g, '');
}

const ENCODED_WORD = /=\?([^?*]+)\?([bBqQ])\?([^?]*)\?=/g;

export function decodeMimeWords(input: string): string {
	if (!input || !input.includes('=?')) return input;
	const pre = input.replace(/(\?=)[ \t\r\n]+(=\?)/g, '$1$2');
	try {
		return pre.replace(ENCODED_WORD, (_f, cs, enc, txt) => {
			const bytes = enc.toLowerCase() === 'b'
				? base64ToBytes(txt)
				: qpToBytes(txt.replace(/_/g, ' '));
			return decodeCharsetBytes(cs, bytes);
		});
	} catch {
		return input;
	}
}

function parseAddressLine(input: string): string {
	if (!input) return '';
	const decoded = decodeMimeWords(input);
	const parts: string[] = [];
	let depth = 0;
	let inQ = false;
	let cur = '';
	for (const ch of decoded) {
		if (ch === '"') {
			inQ = !inQ;
			cur += ch;
		} else if (!inQ && ch === '<') {
			depth++;
			cur += ch;
		} else if (!inQ && ch === '>') {
			depth = Math.max(0, depth - 1);
			cur += ch;
		} else if (!inQ && depth === 0 && ch === ',') {
			parts.push(cur);
			cur = '';
		} else {
			cur += ch;
		}
	}
	if (cur.trim()) parts.push(cur);
	return parts.map((p) => p.trim()).filter(Boolean).join(', ');
}

function parseDateToRfc3339(input: string): string {
	if (!input) return '';
	const cleaned = input.replace(/\s*\([^)]*\)/g, '');
	const t = Date.parse(cleaned);
	if (Number.isNaN(t)) return '';
	return new Date(t).toISOString();
}

interface Part {
	text: string | null;
	html: string | null;
}

function extractTextParts(
	body: Uint8Array,
	headers: Record<string, string>,
	depth = 0,
): Part {
	const contentType = headers['content-type'] ?? 'text/plain';
	const params = parseContentType(contentType);
	const cte = normalizeCte(headers['content-transfer-encoding'] ?? '');
	const charset = params['charset'] ?? 'utf-8';
	const type = params.type.toLowerCase();
	if (depth > 8) return { text: null, html: null };

	if (type.startsWith('multipart/') && params.boundary) {
		const segs = splitMultipart(body, params.boundary);
		const collected = segs.map((p) =>
			extractTextParts(p.body, p.headers, depth + 1)
		);
		const text = collected.find((c) => c.text && c.text.trim())?.text ?? null;
		const html = collected.find((c) => c.html && c.html.trim())?.html ?? null;
		return { text, html };
	}
	if (type === 'text/plain') {
		return { text: transferDecode(body, cte, charset), html: null };
	}
	if (type === 'text/html') {
		return { text: null, html: transferDecode(body, cte, charset) };
	}
	return { text: null, html: null };
}

function parseContentType(
	value: string,
): Record<string, string> & { type: string } {
	const out: Record<string, string> & { type: string } = { type: '' };
	const pieces = splitIgnoringQuotes(value, ';');
	out.type = (pieces.shift() ?? '').trim();
	for (const p of pieces) {
		const eq = p.indexOf('=');
		if (eq > 0) {
			out[p.slice(0, eq).trim().toLowerCase()] = p.slice(eq + 1).trim().replace(
				/^"([\s\S]*)"$/,
				'$1',
			);
		}
	}
	return out;
}

function splitIgnoringQuotes(value: string, sep: string): string[] {
	const out: string[] = [];
	let cur = '';
	let q = false;
	for (const ch of value) {
		if (ch === '"') {
			q = !q;
			cur += ch;
		} else if (ch === sep && !q) {
			out.push(cur);
			cur = '';
		} else cur += ch;
	}
	out.push(cur);
	return out;
}

export function splitMultipart(
	body: Uint8Array,
	boundary: string,
): { headers: Record<string, string>; body: Uint8Array }[] {
	const s = new TextDecoder('iso-8859-1').decode(body); // 1 byte == 1 char
	const delim = '\r\n--' + boundary;
	const positions: number[] = [];
	let from = 0;
	while (true) {
		const at = s.indexOf(delim, from);
		if (at < 0) break;
		positions.push(at);
		from = at + delim.length;
	}
	const parts: { headers: Record<string, string>; body: Uint8Array }[] = [];
	for (let p = 0; p < positions.length; p++) {
		const afterDelim = positions[p] + delim.length;
		const next = p + 1 < positions.length ? positions[p + 1] : body.length;
		const two = s.slice(afterDelim, afterDelim + 2);
		if (two === '--') break; // closing boundary -> epilogue follows
		let segStart = afterDelim;
		if (two === '\r\n') segStart = afterDelim + 2;
		let segEnd = next;
		if (s.slice(segEnd - 2, segEnd) === '\r\n') segEnd -= 2;
		const seg = body.subarray(segStart, segEnd);
		const { headerText, body: partBody } = splitHeaders(seg);
		parts.push({ headers: parseHeaderBlock(headerText), body: partBody });
	}
	return parts;
}

const HTML_MAX_CHARS = 2_000_000; // 单封 HTML 正文处理上限，兜底任何残余的超线性开销

/**
 * 线性改写 `<a href="url">text</a>` 为 `text (url)`。用 indexOf 单向前进扫描，
 * 避免 `([\s\S]*?)</a>` 这类惰性量词在大量未闭合 `<a>` 上的 O(n²) 灾难性回溯。
 */
function rewriteAnchors(s: string): string {
	const lower = s.toLowerCase();
	let out = '';
	let i = 0;
	while (i < s.length) {
		const a = lower.indexOf('<a', i);
		if (a < 0) {
			out += s.slice(i);
			break;
		}
		const next = s[a + 2];
		// 仅当 `<a` 后跟空白或 `>` 才是锚点，排除 <abbr>/<article>/<aside> 等
		if (next !== undefined && !/[\s>]/.test(next)) {
			out += s.slice(i, a + 2);
			i = a + 2;
			continue;
		}
		const gt = s.indexOf('>', a);
		if (gt < 0) {
			out += s.slice(i);
			break;
		}
		const openTag = s.slice(a, gt + 1);
		const hm = openTag.match(/href\s*=\s*["']([^"']*)["']/i);
		const url = hm ? hm[1] : '';
		const close = lower.indexOf('</a>', gt + 1);
		const inner = s.slice(gt + 1, close < 0 ? s.length : close);
		out += s.slice(i, a);
		out += inner.trim() + (url ? ` (${url})` : '');
		i = close < 0 ? s.length : close + 4;
	}
	return out;
}

export function htmlToText(html: string): string {
	// 先截断超大 HTML（多为内联 base64 图片/冗余标记），硬性兜住处理耗时
	let s = html.length > HTML_MAX_CHARS ? html.slice(0, HTML_MAX_CHARS) : html;
	s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ');
	s = s.replace(/<style[\s\S]*?<\/style>/gi, ' ');
	s = s.replace(/<!--[\s\S]*?-->/g, ' ');
	s = rewriteAnchors(s);
	s = s.replace(
		/<\/(p|div|tr|li|h[1-6]|section|article|blockquote|table|ul|ol)>/gi,
		'\n',
	);
	s = s.replace(/<br\s*\/?>/gi, '\n');
	s = s.replace(/<[^>]+>/g, ' ');
	s = decodeEntities(s);
	s = s.replace(/[ \t]+/g, ' ');
	s = s.replace(/ ?\n ?/g, '\n');
	s = s.replace(/\n{3,}/g, '\n\n');
	return s.trim();
}

function decodeEntities(s: string): string {
	return s
		.replace(/&nbsp;/gi, ' ')
		.replace(/&lt;/gi, '<')
		.replace(/&gt;/gi, '>')
		.replace(/&quot;/gi, '"')
		.replace(/&#39;|&apos;/gi, "'")
		.replace(/&#(\d+);/g, (_, d) => safeCodePoint(Number(d)))
		.replace(/&#x([0-9a-f]+);/gi, (_, h) => safeCodePoint(parseInt(h, 16)))
		.replace(/&amp;/gi, '&');
}

function safeCodePoint(cp: number): string {
	if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return '';
	try {
		return String.fromCodePoint(cp);
	} catch {
		return '';
	}
}

export function parseMail(raw: Uint8Array): ParsedMail {
	const { headerText, body } = splitHeaders(raw);
	const headers = parseHeaderBlock(headerText);
	const subject = decodeMimeWords(headers['subject'] ?? '').replace(/\s+/g, ' ')
		.trim();
	const from = parseAddressLine(headers['from'] ?? '');
	const date = parseDateToRfc3339(headers['date'] ?? '');
	const messageId = (headers['message-id'] ?? '').replace(/[<>]/g, '').trim();
	const parts = extractTextParts(body, headers);
	let text = parts.text;
	if (!text || !text.trim()) text = parts.html ? htmlToText(parts.html) : null;
	if (!text || !text.trim()) text = '(无可读正文)';
	return { subject, from, date, messageId, body: normalizeText(text) };
}

function normalizeText(s: string): string {
	const t = s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
	return t.length > MAX_CONTENT_CHARS
		? t.slice(0, MAX_CONTENT_CHARS) + '\n\n[内容过长，已截断]'
		: t;
}

// ---------------------------------------------------------------------------
// Persistent indexed-uid cache (delete detection only; never used to skip)
// ---------------------------------------------------------------------------

async function loadUidSet(dataDir: string): Promise<number[]> {
	try {
		const obj = JSON.parse(await Deno.readTextFile(`${dataDir}/uids.json`));
		return Array.isArray(obj?.uids) ? obj.uids.map(Number) : [];
	} catch {
		return [];
	}
}

async function saveUidSet(dataDir: string, uids: number[]) {
	try {
		await Deno.writeTextFile(
			`${dataDir}/uids.json`,
			JSON.stringify({ uids, savedAt: new Date().toISOString() }),
		);
	} catch { /* non-fatal */ }
}

// ---------------------------------------------------------------------------
// Connector
// ---------------------------------------------------------------------------

export class NeteaseMailConnector extends Connector<ManifestConfig, MailState> {
	async *poll(): AsyncGenerator<PollResult, void, unknown> {
		const cfg = this.config;
		console.info('netease-mail build 0.2.7');
		const host = (cfg.imap_host || '').trim();
		if (!host) throw new Error('IMAP 服务器主机不能为空');
		if (!cfg.email || !cfg.auth_code) {
			throw new Error('邮箱地址与授权码均为必填');
		}
		const port = Number(cfg.imap_port ?? 993) || 993;
		const verifyTls = cfg.verify_tls !== false;
		const caPemRaw = (cfg.ca_pem || '').trim();
		let ca: string[] | undefined;
		if (caPemRaw) {
			const extra = normalizePemChain(caPemRaw);
			let roots: readonly string[] = [];
			try {
				roots = tls.rootCertificates;
			} catch { /* 沙箱不授予 sys:ca，退化为仅信任用户提供的 CA */ }
			ca = [...roots, ...extra];
			console.info(
				`已加载 ${extra.length} 个自定义受信任 CA（保持证书校验开启）`,
			);
		}
		const initialLimit = Math.max(
			1,
			Number(cfg.initial_fetch_limit ?? 200) || 200,
		);
		const prev: MailState | null =
			this.lastState && typeof this.lastState.uidValidity === 'number'
				? this.lastState
				: null;

		this.signal.throwIfAborted();
		console.info(`连接 imap://${host}:${port} …`);
		const client = await ImapClient.connect(
			host,
			port,
			verifyTls,
			ca,
			this.signal,
		);

		try {
			await client.login(cfg.email, cfg.auth_code);
			this.signal.throwIfAborted();
			await client.sendId();
			const { uidValidity, exists } = await client.select('INBOX');
			console.info(`INBOX 就绪：${exists} 封，UIDVALIDITY=${uidValidity}`);

			const isRebuild = !prev || prev.uidValidity !== uidValidity;
			const allUids = await client.searchAll();
			const sorted = [...allUids].sort((a, b) => a - b);

			const target = isRebuild
				? sorted.slice(Math.max(0, sorted.length - initialLimit))
				: sorted.filter((u) => u > prev!.lastUid);
			console.info(
				`${isRebuild ? '首次/重建' : '增量'}：本次索引 ${target.length} 封`,
			);

			// Deletions: previously cached uids no longer present on the server.
			const cached = isRebuild ? [] : await loadUidSet(this.dataDir);
			const currentSet = new Set(allUids);
			const deleted = cached.filter((u) => !currentSet.has(u));
			let delChunk: PollResult['updates'] = [];
			for (const uid of deleted) {
				delChunk.push(del(`${uidValidity}:${uid}`));
				if (delChunk.length >= BATCH_SIZE) {
					yield { updates: delChunk };
					delChunk = [];
				}
			}
			if (delChunk.length) yield { updates: delChunk };
			if (deleted.length) console.info(`删除 ${deleted.length} 封`);

			let batch: PollResult['updates'] = [];
			let maxUid = isRebuild ? 0 : prev!.lastUid;
			let indexed = 0;
			for await (const f of client.fetchSources(target)) {
				this.signal.throwIfAborted();
				batch.push(upsert(toDoc(f.uid, uidValidity, f.source)));
				if (f.uid > maxUid) maxUid = f.uid;
				indexed++;
				if (batch.length >= BATCH_SIZE) {
					yield { updates: batch };
					batch = [];
					console.info(`已索引 ${indexed}/${target.length} 封 …`);
				}
			}
			if (batch.length) yield { updates: batch };

			// Persist the tracked uid set for next run's delete detection.
			const keepOld = isRebuild ? [] : cached.filter((u) => currentSet.has(u));
			const tracked = Array.from(new Set([...keepOld, ...target])).sort((
				a,
				b,
			) => a - b);
			await saveUidSet(this.dataDir, tracked);

			console.info(`同步完成：新增/更新 ${indexed} 封，lastUid=${maxUid}`);
			// Commit final state with an empty batch (state rides the last frame).
			yield { updates: [], state: { uidValidity, lastUid: maxUid } };
		} finally {
			await client.logout().catch(() => {});
			client.close();
		}
	}
}

function toDoc(uid: number, uidValidity: number, source: Uint8Array) {
	const p = parseMail(source);
	return {
		id: `${uidValidity}:${uid}`,
		title: p.subject || '(无主题)',
		content: p.body,
		content_format: 'plaintext' as const,
		doc_type: DOC_TYPE,
		doc_updated_at: p.date || undefined,
		original_file_size: source.length,
		metadata: {
			from: p.from,
			message_id: p.messageId,
			uid,
			created_at: p.date || undefined,
		},
	};
}

export default NeteaseMailConnector;
