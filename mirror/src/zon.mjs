// The parts of a Zig 0.17.1 ZON manifest that decide a package hash: name,
// version, fingerprint, and paths. Unknown fields still parse, then they are
// dropped. Comments and nested structs are valid ZON.

import { latin1FromBytes } from "./bytes.mjs";

export const MAX_MANIFEST_BYTES = 10 * 1024 * 1024;

export class ManifestError extends Error {}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function parseManifest(bytes) {
  if (bytes.length > MAX_MANIFEST_BYTES) throw new ManifestError("manifest too large");
  const source = latin1FromBytes(bytes);
  const parser = new Parser(source);
  const root = parser.parse();
  if (root.kind !== "struct") throw new ManifestError("expected a struct");

  const nameValue = root.fields.get("name");
  if (nameValue === undefined) throw new ManifestError("missing name");
  if (nameValue.kind !== "enum" || nameValue.quoted)
    throw new ManifestError("name is not an enum literal");
  const name = nameValue.name;
  if (name.length === 0 || name.length > 32 || !IDENT.test(name)) {
    throw new ManifestError("invalid name");
  }

  const versionValue = root.fields.get("version");
  if (versionValue === undefined) throw new ManifestError("missing version");
  if (versionValue.kind !== "string") throw new ManifestError("version is not a string");
  const version = versionValue.value;
  if (version.length > 32) throw new ManifestError("version too long");
  if (!isValidVersion(version)) throw new ManifestError("invalid version");

  const fingerprintValue = root.fields.get("fingerprint");
  if (fingerprintValue === undefined) throw new ManifestError("missing fingerprint");
  if (fingerprintValue.kind !== "number") throw new ManifestError("fingerprint is not a number");
  const fingerprint = parseZigInt(fingerprintValue.raw);
  if (fingerprint === null || fingerprint < 0n || fingerprint > 0xffffffffffffffffn) {
    throw new ManifestError("invalid fingerprint");
  }
  const id = Number(fingerprint & 0xffffffffn);
  const checksum = Number((fingerprint >> 32n) & 0xffffffffn);
  if (id === 0 || id === 0xffffffff || crc32Name(name) !== checksum) {
    throw new ManifestError("invalid fingerprint");
  }

  let paths = null;
  const pathsValue = root.fields.get("paths");
  if (pathsValue !== undefined) {
    if (pathsValue.kind === "empty") {
      paths = new Set();
    } else if (pathsValue.kind === "array") {
      paths = new Set();
      for (const item of pathsValue.items) {
        if (item.kind !== "string") throw new ManifestError("paths item is not a string");
        paths.add(normalizePath(item.value));
      }
    } else {
      throw new ManifestError("paths is not a list");
    }
  }

  return { name, version, id, paths };
}

/** The posix branch of std.fs.path.resolve for a single path. */
export function normalizePath(path) {
  const isAbs = path.startsWith("/");
  const stack = [];
  let negative = 0;
  for (const component of path.split("/")) {
    if (component.length === 0 || component === ".") continue;
    if (component === "..") {
      if (stack.length === 0) {
        if (!isAbs) negative += 1;
      } else {
        stack.pop();
      }
      continue;
    }
    stack.push(component);
  }
  if (stack.length === 0) {
    if (isAbs) return "/";
    if (negative === 0) return ".";
    return `${"../".repeat(negative - 1)}..`;
  }
  const prefix = isAbs ? "/" : "../".repeat(negative);
  return prefix + stack.join("/");
}

function crc32Name(text) {
  let crc = 0xffffffff;
  for (let i = 0; i < text.length; i++) {
    crc ^= text.charCodeAt(i) & 0xff;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function parseZigInt(raw) {
  let text = raw;
  let base = 10;
  if (/^0[xX]/.test(text)) {
    base = 16;
    text = text.slice(2);
  } else if (/^0[bB]/.test(text)) {
    base = 2;
    text = text.slice(2);
  } else if (/^0[oO]/.test(text)) {
    base = 8;
    text = text.slice(2);
  }
  if (text.length === 0 || text.startsWith("_") || text.endsWith("_") || text.includes("__")) {
    return null;
  }
  const digits =
    base === 16
      ? "0123456789abcdefABCDEF"
      : base === 8
        ? "01234567"
        : base === 2
          ? "01"
          : "0123456789";
  let value = 0n;
  const big = BigInt(base);
  let saw = false;
  for (const ch of text) {
    if (ch === "_") continue;
    const digit = digits.indexOf(ch);
    if (digit < 0) return null;
    value = value * big + BigInt(digit);
    saw = true;
  }
  return saw ? value : null;
}

function isValidVersion(text) {
  const extraIndex = text.search(/[-+]/);
  const required = extraIndex < 0 ? text : text.slice(0, extraIndex);
  const parts = required.split(".");
  if (parts.length !== 3) return false;
  for (const part of parts) if (!isValidNum(part)) return false;
  if (extraIndex < 0) return true;

  const extra = text.slice(extraIndex);
  let pre = null;
  let build = null;
  if (extra[0] === "-") {
    const buildIndex = extra.indexOf("+");
    pre = extra.slice(1, buildIndex < 0 ? extra.length : buildIndex);
    if (buildIndex >= 0) build = extra.slice(buildIndex + 1);
  } else {
    build = extra.slice(1);
  }
  if (pre !== null) {
    for (const id of pre.split(".")) {
      if (!isIdentifier(id)) return false;
      if (/^[0-9]+$/.test(id) && !isValidNum(id)) return false;
    }
  }
  if (build !== null) {
    for (const id of build.split(".")) if (!isIdentifier(id)) return false;
  }
  return true;
}

function isValidNum(text) {
  if (text.length === 0 || (text.length > 1 && text[0] === "0")) return false;
  if (!/^[0-9]+$/.test(text)) return false;
  try {
    return BigInt(text) <= 0xffffffffffffffffn;
  } catch {
    return false;
  }
}

function isIdentifier(text) {
  if (text.length === 0) return false;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    const alnum =
      (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (!alnum && ch !== "-") return false;
  }
  return true;
}

class Parser {
  constructor(source) {
    this.source = source;
    this.index = 0;
    this.tokens = [];
  }

  parse() {
    const value = this.parseValue();
    this.skip();
    if (this.index !== this.source.length) throw new ManifestError("trailing input");
    return value;
  }

  skip() {
    const s = this.source;
    while (this.index < s.length) {
      const ch = s[this.index];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        this.index++;
        continue;
      }
      if (ch === "/" && s[this.index + 1] === "/") {
        this.index += 2;
        while (this.index < s.length && s[this.index] !== "\n") this.index++;
        continue;
      }
      break;
    }
  }

  nextToken() {
    this.skip();
    const s = this.source;
    if (this.index >= s.length) return { type: "eof" };
    const ch = s[this.index];
    if ("{},.=".includes(ch)) {
      this.index++;
      return { type: "punct", value: ch };
    }
    if (ch === '"') {
      this.index++;
      return { type: "string", value: this.readString() };
    }
    if (ch === "@" && s[this.index + 1] === '"') {
      this.index += 2;
      return { type: "ident", value: this.readString(), quoted: true };
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = this.index;
      this.index++;
      while (this.index < s.length && /[A-Za-z0-9_]/.test(s[this.index])) this.index++;
      return { type: "ident", value: s.slice(start, this.index), quoted: false };
    }
    if (/[0-9]/.test(ch)) {
      const start = this.index;
      if (ch === "0" && /[xXbBoO]/.test(s[this.index + 1] ?? "")) {
        this.index += 2;
        while (this.index < s.length && /[0-9A-Za-z_]/.test(s[this.index])) this.index++;
      } else {
        while (this.index < s.length && /[0-9_]/.test(s[this.index])) this.index++;
        if (s[this.index] === ".") {
          this.index++;
          while (this.index < s.length && /[0-9_]/.test(s[this.index])) this.index++;
        }
        if (s[this.index] === "e" || s[this.index] === "E") {
          this.index++;
          if (s[this.index] === "+" || s[this.index] === "-") this.index++;
          while (this.index < s.length && /[0-9_]/.test(s[this.index])) this.index++;
        }
      }
      return { type: "number", raw: s.slice(start, this.index) };
    }
    throw new ManifestError(`unexpected character ${JSON.stringify(ch)}`);
  }

  readString() {
    const s = this.source;
    let out = "";
    while (this.index < s.length) {
      const ch = s[this.index++];
      if (ch === '"') return out;
      if (ch === "\n" || ch === "\r") throw new ManifestError("unterminated string");
      if (ch !== "\\") {
        out += ch;
        continue;
      }
      if (this.index >= s.length) throw new ManifestError("unterminated escape");
      const esc = s[this.index++];
      if (esc === "n") out += "\n";
      else if (esc === "r") out += "\r";
      else if (esc === "t") out += "\t";
      else if (esc === "\\") out += "\\";
      else if (esc === "'") out += "'";
      else if (esc === '"') out += '"';
      else if (esc === "x") {
        const hex = s.slice(this.index, this.index + 2);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new ManifestError("bad hex escape");
        this.index += 2;
        out += String.fromCharCode(parseInt(hex, 16));
      } else if (esc === "u") {
        if (s[this.index] !== "{") throw new ManifestError("bad unicode escape");
        this.index++;
        const end = s.indexOf("}", this.index);
        if (end < 0) throw new ManifestError("bad unicode escape");
        const hex = s.slice(this.index, end);
        if (!/^[0-9a-fA-F]+$/.test(hex)) throw new ManifestError("bad unicode escape");
        const cp = parseInt(hex, 16);
        this.index = end + 1;
        if (!Number.isFinite(cp) || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
          throw new ManifestError("bad unicode escape");
        }
        for (const byte of utf8Bytes(cp)) out += String.fromCharCode(byte);
      } else {
        throw new ManifestError("bad escape");
      }
    }
    throw new ManifestError("unterminated string");
  }

  peek(offset = 0) {
    while (this.tokens.length <= offset) this.tokens.push(this.nextToken());
    return this.tokens[offset];
  }

  consume() {
    return this.tokens.shift() ?? this.nextToken();
  }

  expectPunct(value) {
    const token = this.consume();
    if (token.type !== "punct" || token.value !== value)
      throw new ManifestError(`expected ${value}`);
    return token;
  }

  parseValue() {
    const token = this.peek();
    if (token.type === "punct" && token.value === ".") {
      this.consume();
      const next = this.peek();
      if (next.type === "punct" && next.value === "{") return this.parseContainer();
      if (next.type === "ident") {
        this.consume();
        return { kind: "enum", name: next.value, quoted: next.quoted };
      }
      if (next.type === "string") {
        this.consume();
        return { kind: "enum", name: next.value, quoted: true };
      }
      throw new ManifestError("expected enum literal or struct");
    }
    if (token.type === "string") {
      this.consume();
      return { kind: "string", value: token.value };
    }
    if (token.type === "number") {
      this.consume();
      return { kind: "number", raw: token.raw };
    }
    if (token.type === "ident") {
      this.consume();
      if (token.value === "true" || token.value === "false") {
        return { kind: "bool", value: token.value === "true" };
      }
      if (token.value === "null") return { kind: "null" };
      throw new ManifestError("unexpected identifier");
    }
    throw new ManifestError("expected a value");
  }

  parseContainer() {
    this.expectPunct("{");
    const first = this.peek(0);
    if (first.type === "punct" && first.value === "}") {
      this.consume();
      return { kind: "empty" };
    }
    const isStruct =
      first.type === "punct" &&
      first.value === "." &&
      this.peek(1).type === "ident" &&
      this.peek(2).type === "punct" &&
      this.peek(2).value === "=";
    if (isStruct) {
      const fields = new Map();
      while (true) {
        const token = this.peek();
        if (token.type === "punct" && token.value === "}") {
          this.consume();
          break;
        }
        this.expectPunct(".");
        const name = this.consume();
        if (name.type !== "ident") throw new ManifestError("expected field name");
        this.expectPunct("=");
        const value = this.parseValue();
        fields.set(name.value, value);
        const sep = this.consume();
        if (sep.type === "punct" && sep.value === "}") break;
        if (sep.type !== "punct" || sep.value !== ",") throw new ManifestError("expected , or }");
      }
      return { kind: "struct", fields };
    }
    const items = [];
    while (true) {
      const token = this.peek();
      if (token.type === "punct" && token.value === "}") {
        this.consume();
        break;
      }
      items.push(this.parseValue());
      const sep = this.consume();
      if (sep.type === "punct" && sep.value === "}") break;
      if (sep.type !== "punct" || sep.value !== ",") throw new ManifestError("expected , or }");
    }
    return { kind: "array", items };
  }
}

function utf8Bytes(cp) {
  if (cp <= 0x7f) return [cp];
  if (cp <= 0x7ff) return [0xc0 | (cp >> 6), 0x80 | (cp & 0x3f)];
  if (cp <= 0xffff) return [0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f)];
  return [
    0xf0 | (cp >> 18),
    0x80 | ((cp >> 12) & 0x3f),
    0x80 | ((cp >> 6) & 0x3f),
    0x80 | (cp & 0x3f),
  ];
}
