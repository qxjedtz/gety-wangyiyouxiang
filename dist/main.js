// src/index.ts
import {
  Connector,
  del,
  upsert
} from "@gety-ai/connector-sdk";
import tls from "node:tls";
var DOC_TYPE = "netease-mail:email";
var MAX_CONTENT_CHARS = 9e6;
var BATCH_SIZE = 10;
var FETCH_CHUNK = 10;
var CMD_TIMEOUT_MS = 9e4;
var LineReader = class {
  constructor(socket) {
    this.socket = socket;
    this.onData = (c) => {
      this.append(c);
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
    socket.on("data", this.onData);
    socket.on("end", this.onEnd);
    socket.on("close", this.onEnd);
    socket.on("error", this.onError);
  }
  buf = new Uint8Array(1 << 16);
  // 初始 64 KiB，按需几何增长
  len = 0;
  // buf[0..len) 为有效字节
  pos = 0;
  // 读游标，已消费字节到此为止
  closed = false;
  err = null;
  waiters = [];
  onData;
  onEnd;
  onError;
  dispose() {
    this.socket.removeListener("data", this.onData);
    this.socket.removeListener("end", this.onEnd);
    this.socket.removeListener("close", this.onEnd);
    this.socket.removeListener("error", this.onError);
  }
  /**
   * 把分片追加到缓冲区。已消费字节足够多、或剩余空间不足时才压缩/扩容，
   * 因此追加分片是摊还 O(分片长)，避免旧实现每片全量重拷导致的 O(n²)。
   */
  append(chunk) {
    if (chunk.length === 0) return;
    const unread = this.len - this.pos;
    if (this.pos > 0 && (this.pos >= this.buf.length >> 1 || unread + chunk.length > this.buf.length)) {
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
  wake() {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }
  async ensure(cond) {
    while (!cond()) {
      if (this.err) throw this.err;
      if (this.closed) return;
      await new Promise((res) => {
        this.waiters.push(res);
      });
    }
    if (this.err) throw this.err;
  }
  async readLine() {
    await this.ensure(() => this.indexOfCRLF() >= 0 || this.closed);
    const idx = this.indexOfCRLF();
    if (idx < 0) return this.len > this.pos ? this.takeRest() : null;
    const line = new TextDecoder("utf-8").decode(
      this.buf.subarray(this.pos, idx)
    );
    this.pos = idx + 2;
    return line;
  }
  async readBytes(n) {
    await this.ensure(() => this.len - this.pos >= n || this.closed);
    if (this.len - this.pos < n) {
      throw new Error("connection closed while reading literal");
    }
    const out = this.buf.slice(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  indexOfCRLF() {
    for (let i = this.pos; i + 1 < this.len; i++) {
      if (this.buf[i] === 13 && this.buf[i + 1] === 10) return i;
    }
    return -1;
  }
  takeRest() {
    const line = new TextDecoder("utf-8").decode(
      this.buf.subarray(this.pos, this.len)
    );
    this.pos = this.len;
    return line;
  }
};
async function readLogicalLine(reader) {
  const literals = [];
  let text = "";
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
      if (raw === "" && literals.length > 0 && text.endsWith(">")) {
        continue;
      }
      text += text ? " " + raw : raw;
      break;
    }
    const n = Number(m[1]);
    const head = raw.slice(0, raw.length - m[0].length).trimEnd();
    text += text ? " " + head : head;
    const data = await reader.readBytes(n);
    text += ` <LITERAL:${literals.length}>`;
    literals.push(data);
  }
  return { text, literals };
}
function normalizePemChain(input) {
  const text = (input || "").trim();
  if (!text) return [];
  const out = [];
  const re = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const b64 = m[1].replace(/[^A-Za-z0-9+/=]/g, "");
    if (!b64) continue;
    const body = b64.replace(/(.{64})/g, "$1\n").replace(/\n+$/, "");
    out.push(
      `-----BEGIN CERTIFICATE-----
${body}
-----END CERTIFICATE-----`
    );
  }
  if (out.length === 0) {
    throw new Error(
      "ca_pem \u672A\u5305\u542B\u6709\u6548\u7684 PEM \u8BC1\u4E66\u5757\uFF08\u9700 -----BEGIN CERTIFICATE----- \u5305\u88F9\uFF09"
    );
  }
  return out;
}
function classifyTaggedLine(text, tag) {
  if (!text.startsWith(`${tag} `)) return null;
  const tu = text.toUpperCase();
  const tagU = tag.toUpperCase();
  if (tu.startsWith(`${tagU} OK`)) return "OK";
  if (tu.startsWith(`${tagU} NO`)) return "NO";
  if (tu.startsWith(`${tagU} BAD`)) return "BAD";
  if (tu.startsWith(`${tagU} BYE`)) return "BYE";
  return "BAD";
}
var ImapClient = class _ImapClient {
  constructor(host, port, verifyTls, ca, signal) {
    this.host = host;
    this.port = port;
    this.verifyTls = verifyTls;
    this.ca = ca;
    this.signal = signal;
  }
  seq = 0;
  reader = null;
  socket = null;
  static async connect(host, port, verifyTls, ca, signal) {
    const client = new _ImapClient(host, port, verifyTls, ca, signal);
    await client.open();
    return client;
  }
  async open() {
    const socket = tls.connect({
      host: this.host,
      port: this.port,
      servername: this.host,
      rejectUnauthorized: this.verifyTls,
      ca: this.ca
    });
    await new Promise((resolve, reject) => {
      const onReady = () => {
        socket.removeListener("error", onError);
        resolve();
      };
      const onError = (e) => reject(e instanceof Error ? e : new Error(String(e)));
      socket.once("secureConnect", onReady);
      socket.once("error", onError);
      this.signal.addEventListener(
        "abort",
        () => socket.destroy(new Error("aborted")),
        { once: true }
      );
    });
    this.socket = socket;
    this.reader = new LineReader(socket);
    const greeting = await this.reader.readLine();
    if (greeting && greeting.toUpperCase().startsWith("* BYE")) {
      throw new Error(`\u670D\u52A1\u5668\u62D2\u7EDD\u8FDE\u63A5\uFF1A${greeting}`);
    }
  }
  close() {
    try {
      this.socket?.destroy();
    } catch {
    }
  }
  nextTag() {
    this.seq += 1;
    return `a${this.seq.toString().padStart(4, "0")}`;
  }
  async command(args) {
    if (!this.reader || !this.socket) throw new Error("not connected");
    if (this.signal.aborted) throw new Error("aborted");
    const tag = this.nextTag();
    const socket = this.socket;
    const timer = setTimeout(() => {
      try {
        socket.destroy(
          new Error(
            `IMAP \u54CD\u5E94\u8D85\u65F6\uFF1A${CMD_TIMEOUT_MS / 1e3}s \u5185\u65E0\u6570\u636E\uFF08\u547D\u4EE4\uFF1A${args}\uFF09`
          )
        );
      } catch {
      }
    }, CMD_TIMEOUT_MS);
    try {
      socket.write(`${tag} ${args}\r
`);
      return await this.readResponse(tag);
    } finally {
      clearTimeout(timer);
    }
  }
  async readResponse(tag) {
    const untagged = [];
    let status = "BAD";
    let line = "";
    let count = 0;
    while (true) {
      if (this.signal.aborted) throw new Error("aborted");
      await new Promise((r) => setTimeout(r, 0));
      const parsed = await this.readLogicalLine();
      if (parsed === null) {
        throw new Error(`\u8FDE\u63A5\u5728 ${tag} \u5B8C\u6210\u524D\u88AB\u5173\u95ED`);
      }
      count++;
      if (count % 5 === 0) {
        console.info(`[${tag}] \u5DF2\u8BFB ${count} \u884C\u54CD\u5E94\u2026`);
      }
      const t = parsed.text;
      const tu = t.toUpperCase();
      const tagged = classifyTaggedLine(t, tag);
      if (tagged !== null) {
        line = t;
        status = tagged;
        return { tag, status, line, untagged };
      } else if (tu === "* BYE" || tu.startsWith("* BYE ")) {
        status = "BYE";
        untagged.push(parsed);
      } else if (t.startsWith("* ")) {
        untagged.push(parsed);
      }
    }
  }
  readLogicalLine() {
    return readLogicalLine(this.reader);
  }
  async login(user, authCode) {
    const res = await this.command(
      `LOGIN ${imapQuote(user)} ${imapQuote(authCode)}`
    );
    if (res.status !== "OK") {
      throw new Error(
        `\u767B\u5F55\u5931\u8D25\uFF08\u8BF7\u786E\u8BA4\u5DF2\u5F00\u542F IMAP \u670D\u52A1\u5E76\u4F7F\u7528\u5BA2\u6237\u7AEF\u6388\u6743\u7801\uFF09\uFF1A${res.line}`
      );
    }
  }
  async sendId() {
    await this.command(
      'ID ("name" "Gety" "version" "1" "vendor" "gety-ai")'
    ).catch(() => {
    });
  }
  async select(mailbox) {
    const res = await this.command(`SELECT ${imapQuote(mailbox)}`);
    if (res.status !== "OK") {
      throw new Error(`\u65E0\u6CD5\u6253\u5F00\u90AE\u7BB1 ${mailbox}\uFF1A${res.line}`);
    }
    let uidValidity = 0;
    let exists = 0;
    for (const u of res.untagged) {
      const uv = u.text.match(/\[UIDVALIDITY (\d+)\]/i);
      if (uv) uidValidity = Number(uv[1]);
      const ex = u.text.match(/^\*\s+(\d+)\s+EXISTS\b/i);
      if (ex) exists = Number(ex[1]);
    }
    if (!uidValidity) throw new Error("\u670D\u52A1\u5668\u672A\u8FD4\u56DE UIDVALIDITY");
    return { uidValidity, exists };
  }
  async searchAll() {
    const res = await this.command("UID SEARCH ALL");
    if (res.status !== "OK") throw new Error(`UID SEARCH \u5931\u8D25\uFF1A${res.line}`);
    const uids = [];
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
  async *fetchSources(uids, chunkSize = FETCH_CHUNK) {
    if (uids.length === 0) return;
    const sorted = [...uids].sort((a, b) => a - b);
    for (let i = 0; i < sorted.length; i += chunkSize) {
      this.signal.throwIfAborted();
      const slice = sorted.slice(i, i + chunkSize);
      const ranges = toRanges(slice);
      console.info(`\u62C9\u53D6 ${i + 1}-${i + slice.length}/${sorted.length} \u5C01 \u2026`);
      const res = await this.command(
        `UID FETCH ${ranges} (UID BODY.PEEK[])`
      );
      console.info(
        `UID FETCH \u5B8C\u6210\uFF0C\u6536\u5230 ${res.untagged.length} \u6761 untagged`
      );
      if (res.status !== "OK") {
        throw new Error(`UID FETCH \u5931\u8D25\uFF1A${res.line}`);
      }
      for (const u of res.untagged) {
        const p = parseFetch(u);
        if (p) yield p;
      }
    }
  }
  async logout() {
    await this.command("LOGOUT").catch(() => {
    });
  }
};
function toRanges(sorted) {
  if (sorted.length === 0) return "1:0";
  const parts = [];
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
  return parts.join(",");
}
function parseFetch(u) {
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
function imapQuote(s) {
  return '"' + s.replace(/([\\"])/g, "\\$1") + '"';
}
function splitHeaders(raw) {
  for (let i = 0; i + 3 < raw.length; i++) {
    if (raw[i] === 13 && raw[i + 1] === 10 && raw[i + 2] === 13 && raw[i + 3] === 10) {
      const headerText = new TextDecoder("iso-8859-1").decode(
        raw.subarray(0, i)
      );
      return { headerText, body: raw.subarray(i + 4) };
    }
  }
  for (let i = 0; i + 1 < raw.length; i++) {
    if (raw[i] === 10 && raw[i + 1] === 10) {
      const headerText = new TextDecoder("iso-8859-1").decode(
        raw.subarray(0, i)
      );
      return { headerText, body: raw.subarray(i + 2) };
    }
  }
  return {
    headerText: new TextDecoder("iso-8859-1").decode(raw),
    body: new Uint8Array(0)
  };
}
function parseHeaderBlock(block) {
  const headers = {};
  const lines = block.replace(/\r\n/g, "\n").split("\n");
  let key = "";
  for (const line of lines) {
    if (line === "") continue;
    if (/^[ \t]/.test(line) && key) {
      headers[key] += " " + line.trim();
    } else {
      const idx = line.indexOf(":");
      if (idx > 0) {
        key = line.slice(0, idx).trim().toLowerCase();
        headers[key] = line.slice(idx + 1).trim();
      }
    }
  }
  return headers;
}
function normalizeCharset(cs) {
  const c = (cs || "utf-8").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
  if (!c) return "utf-8";
  if (c === "utf8") return "utf-8";
  if (c === "gb2312" || c === "gb_2312" || c === "gb-2312" || c === "ks-c-5601-1987") {
    return "gbk";
  }
  if (c === "ascii" || c === "us-ascii" || c === "latin1") return "iso-8859-1";
  if (c === "latin-1" || c === "iso8859-1") return "iso-8859-1";
  return c;
}
function decodeCharsetBytes(charset, bytes) {
  for (const label of [normalizeCharset(charset), "gb18030", "utf-8"]) {
    try {
      return new TextDecoder(label, { fatal: false }).decode(bytes);
    } catch {
    }
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}
function base64ToBytes(input) {
  const clean = input.replace(/[^A-Za-z0-9+/=]/g, "");
  let bin;
  try {
    bin = atob(clean);
  } catch {
    return new Uint8Array(0);
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function qpToBytes(input) {
  const out = [];
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch !== "=") {
      out.push(ch.charCodeAt(0));
      continue;
    }
    const hex = input.slice(i + 1, i + 3);
    if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
      out.push(parseInt(hex, 16));
      i += 2;
      continue;
    }
    if (input[i + 1] === "\r" || input[i + 1] === "\n") {
      let j = i + 1;
      while (j < input.length && (input[j] === "\r" || input[j] === "\n")) {
        j++;
      }
      i = j - 1;
      continue;
    }
    out.push(61);
  }
  return Uint8Array.from(out);
}
function transferDecode(bytes, cte, charset) {
  const ascii = new TextDecoder("iso-8859-1").decode(bytes);
  const lower = cte.toLowerCase();
  let decoded;
  if (lower === "base64") decoded = base64ToBytes(ascii);
  else if (lower === "quoted-printable") decoded = qpToBytes(ascii);
  else decoded = bytes;
  return decodeCharsetBytes(charset, decoded);
}
function normalizeCte(cte) {
  return cte.toLowerCase().replace(/[^a-z0-9_-]/g, "");
}
var ENCODED_WORD = /=\?([^?*]+)\?([bBqQ])\?([^?]*)\?=/g;
function decodeMimeWords(input) {
  if (!input || !input.includes("=?")) return input;
  const pre = input.replace(/(\?=)[ \t\r\n]+(=\?)/g, "$1$2");
  try {
    return pre.replace(ENCODED_WORD, (_f, cs, enc, txt) => {
      const bytes = enc.toLowerCase() === "b" ? base64ToBytes(txt) : qpToBytes(txt.replace(/_/g, " "));
      return decodeCharsetBytes(cs, bytes);
    });
  } catch {
    return input;
  }
}
function parseAddressLine(input) {
  if (!input) return "";
  const decoded = decodeMimeWords(input);
  const parts = [];
  let depth = 0;
  let inQ = false;
  let cur = "";
  for (const ch of decoded) {
    if (ch === '"') {
      inQ = !inQ;
      cur += ch;
    } else if (!inQ && ch === "<") {
      depth++;
      cur += ch;
    } else if (!inQ && ch === ">") {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (!inQ && depth === 0 && ch === ",") {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean).join(", ");
}
function parseDateToRfc3339(input) {
  if (!input) return "";
  const cleaned = input.replace(/\s*\([^)]*\)/g, "");
  const t = Date.parse(cleaned);
  if (Number.isNaN(t)) return "";
  return new Date(t).toISOString();
}
function extractTextParts(body, headers, depth = 0) {
  const contentType = headers["content-type"] ?? "text/plain";
  const params = parseContentType(contentType);
  const cte = normalizeCte(headers["content-transfer-encoding"] ?? "");
  const charset = params["charset"] ?? "utf-8";
  const type = params.type.toLowerCase();
  if (depth > 8) return { text: null, html: null };
  if (type.startsWith("multipart/") && params.boundary) {
    const segs = splitMultipart(body, params.boundary);
    const collected = segs.map(
      (p) => extractTextParts(p.body, p.headers, depth + 1)
    );
    const text = collected.find((c) => c.text && c.text.trim())?.text ?? null;
    const html = collected.find((c) => c.html && c.html.trim())?.html ?? null;
    return { text, html };
  }
  if (type === "text/plain") {
    return { text: transferDecode(body, cte, charset), html: null };
  }
  if (type === "text/html") {
    return { text: null, html: transferDecode(body, cte, charset) };
  }
  return { text: null, html: null };
}
function parseContentType(value) {
  const out = { type: "" };
  const pieces = splitIgnoringQuotes(value, ";");
  out.type = (pieces.shift() ?? "").trim();
  for (const p of pieces) {
    const eq = p.indexOf("=");
    if (eq > 0) {
      out[p.slice(0, eq).trim().toLowerCase()] = p.slice(eq + 1).trim().replace(
        /^"([\s\S]*)"$/,
        "$1"
      );
    }
  }
  return out;
}
function splitIgnoringQuotes(value, sep) {
  const out = [];
  let cur = "";
  let q = false;
  for (const ch of value) {
    if (ch === '"') {
      q = !q;
      cur += ch;
    } else if (ch === sep && !q) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}
function splitMultipart(body, boundary) {
  const s = new TextDecoder("iso-8859-1").decode(body);
  const delim = "\r\n--" + boundary;
  const positions = [];
  let from = 0;
  while (true) {
    const at = s.indexOf(delim, from);
    if (at < 0) break;
    positions.push(at);
    from = at + delim.length;
  }
  const parts = [];
  for (let p = 0; p < positions.length; p++) {
    const afterDelim = positions[p] + delim.length;
    const next = p + 1 < positions.length ? positions[p + 1] : body.length;
    const two = s.slice(afterDelim, afterDelim + 2);
    if (two === "--") break;
    let segStart = afterDelim;
    if (two === "\r\n") segStart = afterDelim + 2;
    let segEnd = next;
    if (s.slice(segEnd - 2, segEnd) === "\r\n") segEnd -= 2;
    const seg = body.subarray(segStart, segEnd);
    const { headerText, body: partBody } = splitHeaders(seg);
    parts.push({ headers: parseHeaderBlock(headerText), body: partBody });
  }
  return parts;
}
var HTML_MAX_CHARS = 2e6;
function rewriteAnchors(s) {
  const lower = s.toLowerCase();
  let out = "";
  let i = 0;
  while (i < s.length) {
    const a = lower.indexOf("<a", i);
    if (a < 0) {
      out += s.slice(i);
      break;
    }
    const next = s[a + 2];
    if (next !== void 0 && !/[\s>]/.test(next)) {
      out += s.slice(i, a + 2);
      i = a + 2;
      continue;
    }
    const gt = s.indexOf(">", a);
    if (gt < 0) {
      out += s.slice(i);
      break;
    }
    const openTag = s.slice(a, gt + 1);
    const hm = openTag.match(/href\s*=\s*["']([^"']*)["']/i);
    const url = hm ? hm[1] : "";
    const close = lower.indexOf("</a>", gt + 1);
    const inner = s.slice(gt + 1, close < 0 ? s.length : close);
    out += s.slice(i, a);
    out += inner.trim() + (url ? ` (${url})` : "");
    i = close < 0 ? s.length : close + 4;
  }
  return out;
}
function htmlToText(html) {
  let s = html.length > HTML_MAX_CHARS ? html.slice(0, HTML_MAX_CHARS) : html;
  s = s.replace(/<script[\s\S]*?<\/script>/gi, " ");
  s = s.replace(/<style[\s\S]*?<\/style>/gi, " ");
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = rewriteAnchors(s);
  s = s.replace(
    /<\/(p|div|tr|li|h[1-6]|section|article|blockquote|table|ul|ol)>/gi,
    "\n"
  );
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<[^>]+>/g, " ");
  s = decodeEntities(s);
  s = s.replace(/[ \t]+/g, " ");
  s = s.replace(/ ?\n ?/g, "\n");
  s = s.replace(/\n{3,}/g, "\n\n");
  return s.trim();
}
function decodeEntities(s) {
  return s.replace(/&nbsp;/gi, " ").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&#(\d+);/g, (_, d) => safeCodePoint(Number(d))).replace(/&#x([0-9a-f]+);/gi, (_, h) => safeCodePoint(parseInt(h, 16))).replace(/&amp;/gi, "&");
}
function safeCodePoint(cp) {
  if (!Number.isFinite(cp) || cp < 0 || cp > 1114111) return "";
  try {
    return String.fromCodePoint(cp);
  } catch {
    return "";
  }
}
function parseMail(raw) {
  const { headerText, body } = splitHeaders(raw);
  const headers = parseHeaderBlock(headerText);
  const subject = decodeMimeWords(headers["subject"] ?? "").replace(/\s+/g, " ").trim();
  const from = parseAddressLine(headers["from"] ?? "");
  const date = parseDateToRfc3339(headers["date"] ?? "");
  const messageId = (headers["message-id"] ?? "").replace(/[<>]/g, "").trim();
  const parts = extractTextParts(body, headers);
  let text = parts.text;
  if (!text || !text.trim()) text = parts.html ? htmlToText(parts.html) : null;
  if (!text || !text.trim()) text = "(\u65E0\u53EF\u8BFB\u6B63\u6587)";
  return { subject, from, date, messageId, body: normalizeText(text) };
}
function normalizeText(s) {
  const t = s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return t.length > MAX_CONTENT_CHARS ? t.slice(0, MAX_CONTENT_CHARS) + "\n\n[\u5185\u5BB9\u8FC7\u957F\uFF0C\u5DF2\u622A\u65AD]" : t;
}
async function loadUidSet(dataDir) {
  try {
    const obj = JSON.parse(await Deno.readTextFile(`${dataDir}/uids.json`));
    return Array.isArray(obj?.uids) ? obj.uids.map(Number) : [];
  } catch {
    return [];
  }
}
async function saveUidSet(dataDir, uids) {
  try {
    await Deno.writeTextFile(
      `${dataDir}/uids.json`,
      JSON.stringify({ uids, savedAt: (/* @__PURE__ */ new Date()).toISOString() })
    );
  } catch {
  }
}
var NeteaseMailConnector = class extends Connector {
  async *poll() {
    const cfg = this.config;
    console.info("netease-mail build 0.2.7");
    const host = (cfg.imap_host || "").trim();
    if (!host) throw new Error("IMAP \u670D\u52A1\u5668\u4E3B\u673A\u4E0D\u80FD\u4E3A\u7A7A");
    if (!cfg.email || !cfg.auth_code) {
      throw new Error("\u90AE\u7BB1\u5730\u5740\u4E0E\u6388\u6743\u7801\u5747\u4E3A\u5FC5\u586B");
    }
    const port = Number(cfg.imap_port ?? 993) || 993;
    const verifyTls = cfg.verify_tls !== false;
    const caPemRaw = (cfg.ca_pem || "").trim();
    let ca;
    if (caPemRaw) {
      const extra = normalizePemChain(caPemRaw);
      let roots = [];
      try {
        roots = tls.rootCertificates;
      } catch {
      }
      ca = [...roots, ...extra];
      console.info(
        `\u5DF2\u52A0\u8F7D ${extra.length} \u4E2A\u81EA\u5B9A\u4E49\u53D7\u4FE1\u4EFB CA\uFF08\u4FDD\u6301\u8BC1\u4E66\u6821\u9A8C\u5F00\u542F\uFF09`
      );
    }
    const initialLimit = Math.max(
      1,
      Number(cfg.initial_fetch_limit ?? 200) || 200
    );
    const prev = this.lastState && typeof this.lastState.uidValidity === "number" ? this.lastState : null;
    this.signal.throwIfAborted();
    console.info(`\u8FDE\u63A5 imap://${host}:${port} \u2026`);
    const client = await ImapClient.connect(
      host,
      port,
      verifyTls,
      ca,
      this.signal
    );
    try {
      await client.login(cfg.email, cfg.auth_code);
      this.signal.throwIfAborted();
      await client.sendId();
      const { uidValidity, exists } = await client.select("INBOX");
      console.info(`INBOX \u5C31\u7EEA\uFF1A${exists} \u5C01\uFF0CUIDVALIDITY=${uidValidity}`);
      const isRebuild = !prev || prev.uidValidity !== uidValidity;
      const allUids = await client.searchAll();
      const sorted = [...allUids].sort((a, b) => a - b);
      const target = isRebuild ? sorted.slice(Math.max(0, sorted.length - initialLimit)) : sorted.filter((u) => u > prev.lastUid);
      console.info(
        `${isRebuild ? "\u9996\u6B21/\u91CD\u5EFA" : "\u589E\u91CF"}\uFF1A\u672C\u6B21\u7D22\u5F15 ${target.length} \u5C01`
      );
      const cached = isRebuild ? [] : await loadUidSet(this.dataDir);
      const currentSet = new Set(allUids);
      const deleted = cached.filter((u) => !currentSet.has(u));
      let delChunk = [];
      for (const uid of deleted) {
        delChunk.push(del(`${uidValidity}:${uid}`));
        if (delChunk.length >= BATCH_SIZE) {
          yield { updates: delChunk };
          delChunk = [];
        }
      }
      if (delChunk.length) yield { updates: delChunk };
      if (deleted.length) console.info(`\u5220\u9664 ${deleted.length} \u5C01`);
      let batch = [];
      let maxUid = isRebuild ? 0 : prev.lastUid;
      let indexed = 0;
      for await (const f of client.fetchSources(target)) {
        this.signal.throwIfAborted();
        batch.push(upsert(toDoc(f.uid, uidValidity, f.source)));
        if (f.uid > maxUid) maxUid = f.uid;
        indexed++;
        if (batch.length >= BATCH_SIZE) {
          yield { updates: batch };
          batch = [];
          console.info(`\u5DF2\u7D22\u5F15 ${indexed}/${target.length} \u5C01 \u2026`);
        }
      }
      if (batch.length) yield { updates: batch };
      const keepOld = isRebuild ? [] : cached.filter((u) => currentSet.has(u));
      const tracked = Array.from(/* @__PURE__ */ new Set([...keepOld, ...target])).sort((a, b) => a - b);
      await saveUidSet(this.dataDir, tracked);
      console.info(`\u540C\u6B65\u5B8C\u6210\uFF1A\u65B0\u589E/\u66F4\u65B0 ${indexed} \u5C01\uFF0ClastUid=${maxUid}`);
      yield { updates: [], state: { uidValidity, lastUid: maxUid } };
    } finally {
      await client.logout().catch(() => {
      });
      client.close();
    }
  }
};
function toDoc(uid, uidValidity, source) {
  const p = parseMail(source);
  return {
    id: `${uidValidity}:${uid}`,
    title: p.subject || "(\u65E0\u4E3B\u9898)",
    content: p.body,
    content_format: "plaintext",
    doc_type: DOC_TYPE,
    doc_updated_at: p.date || void 0,
    original_file_size: source.length,
    metadata: {
      from: p.from,
      message_id: p.messageId,
      uid,
      created_at: p.date || void 0
    }
  };
}
var index_default = NeteaseMailConnector;
export {
  LineReader,
  NeteaseMailConnector,
  base64ToBytes,
  classifyTaggedLine,
  decodeMimeWords,
  index_default as default,
  htmlToText,
  imapQuote,
  normalizeCharset,
  normalizePemChain,
  parseFetch,
  parseHeaderBlock,
  parseMail,
  qpToBytes,
  readLogicalLine,
  splitHeaders,
  splitMultipart,
  toRanges
};
//# sourceMappingURL=main.js.map
