// A small tar reader for package validation. It reads the file types and
// metadata headers that Zig 0.17.1 std.tar reads: regular files, directories,
// symbolic links, pax extended headers, GNU long names, and the global pax
// header. Unsafe paths and illegal entry types fail the archive.

import { latin1FromBytes } from "./bytes.mjs";
import { HttpError } from "./errors.mjs";

const BLOCK = 512;
const MAX_PATH_BYTES = 4096;

function fieldString(bytes, offset, length) {
  let end = offset + length;
  for (let i = offset; i < end; i++) {
    if (bytes[i] === 0) {
      end = i;
      break;
    }
  }
  return latin1FromBytes(bytes, offset, end);
}

function parseOctal(bytes, offset, length) {
  let start = offset;
  let end = offset + length;
  while (start < end && (bytes[start] === 0x30 || bytes[start] === 0x20)) start++;
  while (end > start && (bytes[end - 1] === 0x20 || bytes[end - 1] === 0)) end--;
  if (start === end) return 0n;
  let value = 0n;
  for (let i = start; i < end; i++) {
    const byte = bytes[i];
    if (byte < 0x30 || byte > 0x37) throw new HttpError(415, "malformed tar archive\n");
    value = value * 8n + BigInt(byte - 0x30);
  }
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new HttpError(415, "tar value too large\n");
  return value;
}

function parseSize(bytes, offset) {
  const first = bytes[offset];
  if (first === 0xff) throw new HttpError(415, "malformed tar archive\n");
  if (first === 0x80) {
    if (bytes[offset + 1] !== 0 || bytes[offset + 2] !== 0 || bytes[offset + 3] !== 0) {
      throw new HttpError(415, "tar value too large\n");
    }
    let value = 0n;
    for (let i = 4; i < 12; i++) value = (value << 8n) | BigInt(bytes[offset + i]);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new HttpError(415, "tar value too large\n");
    return Number(value);
  }
  return Number(parseOctal(bytes, offset, 12));
}

function checkChecksum(header) {
  const field = Number(parseOctal(header, 148, 8));
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < BLOCK; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : header[i];
    unsigned += byte;
    signed += byte < 128 ? byte : byte - 256;
  }
  if (field === 0 && unsigned === 256) return 0;
  if (field !== unsigned && field !== signed) throw new HttpError(415, "bad tar header checksum\n");
  return field;
}

function fullName(header) {
  const name = fieldString(header, 0, 100);
  const magic = header.subarray(257, 263);
  const isUstar =
    magic[0] === 0x75 &&
    magic[1] === 0x73 &&
    magic[2] === 0x74 &&
    magic[3] === 0x61 &&
    magic[4] === 0x72 &&
    (magic[5] === 0 || magic[5] === 0x20);
  if (!isUstar) return name;
  const prefix = fieldString(header, 345, 155);
  if (prefix.length === 0) return name;
  return `${prefix}/${name}`;
}

function parsePax(data, pending) {
  let offset = 0;
  while (offset < data.length) {
    let space = offset;
    while (space < data.length && data[space] !== 0x20) {
      if (data[space] < 0x30 || data[space] > 0x39)
        throw new HttpError(415, "malformed pax header\n");
      space++;
    }
    if (space === offset || space >= data.length)
      throw new HttpError(415, "malformed pax header\n");
    const length = Number(latin1FromBytes(data, offset, space));
    if (!Number.isSafeInteger(length) || length <= 0 || offset + length > data.length) {
      throw new HttpError(415, "malformed pax header\n");
    }
    const record = data.subarray(offset, offset + length);
    if (record[record.length - 1] !== 0x0a) throw new HttpError(415, "malformed pax header\n");
    const rest = record.subarray(space - offset + 1, record.length - 1);
    let eq = 0;
    while (eq < rest.length && rest[eq] !== 0x3d) {
      if (rest[eq] === 0) throw new HttpError(415, "malformed pax header\n");
      eq++;
    }
    if (eq >= rest.length) throw new HttpError(415, "malformed pax header\n");
    const keyword = latin1FromBytes(rest, 0, eq);
    const value = rest.subarray(eq + 1);
    if (keyword === "path" || keyword === "linkpath") {
      for (const byte of value) if (byte === 0) throw new HttpError(415, "malformed pax header\n");
      const text = latin1FromBytes(value);
      if (text.length > MAX_PATH_BYTES) throw new HttpError(415, "path too long\n");
      if (keyword === "path") pending.name = text;
      else pending.linkName = text;
    } else if (keyword === "size") {
      const text = latin1FromBytes(value);
      if (!/^[0-9]+$/.test(text)) throw new HttpError(415, "malformed pax header\n");
      const size = Number(text);
      if (!Number.isSafeInteger(size)) throw new HttpError(415, "tar value too large\n");
      pending.size = size;
    }
    offset += length;
  }
}

function nextFile(bytes, state) {
  let pending = { name: "", linkName: "", size: 0 };
  while (true) {
    if (state.offset === bytes.length) return null;
    if (state.offset + BLOCK > bytes.length) throw new HttpError(415, "truncated tar header\n");
    const header = bytes.subarray(state.offset, state.offset + BLOCK);
    const checksum = checkChecksum(header);
    if (checksum === 0) return null;
    state.offset += BLOCK;

    const typeByte = header[156];
    const type = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    const headerSize = parseSize(header, 124);
    const pad = (BLOCK - (headerSize % BLOCK)) % BLOCK;
    if (headerSize > bytes.length - state.offset)
      throw new HttpError(415, "truncated tar archive\n");
    const dataStart = state.offset;
    const dataEnd = dataStart + headerSize;
    const nextOffset = dataEnd + pad;
    if (nextOffset > bytes.length) throw new HttpError(415, "truncated tar archive\n");
    const data = bytes.subarray(dataStart, dataEnd);
    state.offset = nextOffset;

    if (type === "L" || type === "K") {
      if (headerSize > MAX_PATH_BYTES) throw new HttpError(415, "path too long\n");
      const text = fieldString(data, 0, data.length);
      if (type === "L") pending.name = text;
      else pending.linkName = text;
      continue;
    }
    if (type === "x") {
      pending = { name: "", linkName: "", size: 0 };
      parsePax(data, pending);
      continue;
    }
    if (type === "g") {
      continue;
    }
    if (type !== "0" && type !== "2" && type !== "5") {
      throw new HttpError(415, "unsupported tar entry type\n");
    }

    const kind = type === "5" ? "directory" : type === "2" ? "symlink" : "file";
    const name = pending.name.length > 0 ? pending.name : fullName(header);
    const linkName =
      kind === "symlink"
        ? pending.linkName.length > 0
          ? pending.linkName
          : fieldString(header, 157, 100)
        : "";
    const size = pending.size > 0 ? pending.size : headerSize;
    if (size !== headerSize) {
      // A pax size changes where the data ends; recheck against the archive.
      const adjustedPad = (BLOCK - (size % BLOCK)) % BLOCK;
      if (size > bytes.length - dataStart) throw new HttpError(415, "truncated tar archive\n");
      const adjustedEnd = dataStart + size + adjustedPad;
      if (adjustedEnd > bytes.length) throw new HttpError(415, "truncated tar archive\n");
      state.offset = adjustedEnd;
      return { kind, name, linkName, data: bytes.subarray(dataStart, dataStart + size) };
    }
    return { kind, name, linkName, data: data.subarray(0, size) };
  }
}

/** Sanitize one tar path the way std.tar.sanitizePath does with strip 0. */
export function sanitizePath(name) {
  if (name.length === 0 || name[0] === "/") return { ok: false, path: "" };
  const parts = [];
  for (const component of name.split("/")) {
    if (component.length === 0 || component === ".") continue;
    if (component === "..") {
      if (parts.length === 0) return { ok: false, path: "" };
      parts.pop();
      continue;
    }
    parts.push(component);
  }
  return { ok: true, path: parts.join("/") };
}

function rootDirFor(path, kind) {
  const slash = path.indexOf("/");
  if (slash >= 0) return path.slice(0, slash);
  return kind === "directory" ? path : "";
}

export function stripRoot(path, rootDir) {
  if (rootDir.length === 0 || path.length <= rootDir.length) return path;
  if (path.startsWith(rootDir) && path[rootDir.length] === "/")
    return path.slice(rootDir.length + 1);
  return path;
}

function addImpliedDirs(nodes, path) {
  let slash = path.indexOf("/");
  while (slash >= 0) {
    const dir = path.slice(0, slash);
    const existing = nodes.get(dir);
    if (existing !== undefined && existing !== "dir") return false;
    nodes.set(dir, "dir");
    slash = path.indexOf("/", slash + 1);
  }
  return true;
}

/**
 * Read a decompressed tar archive into file and symlink entries. Paths are
 * sanitized, root_dir is found the way std.tar.Diagnostics.findRoot finds it,
 * and the returned entries carry their path relative to that root.
 */
export function extractTar(bytes) {
  const entries = [];
  const errors = [];
  const nodes = new Map();
  let rootDir = "";
  let seen = 0;
  const state = { offset: 0 };

  while (true) {
    const file = nextFile(bytes, state);
    if (file === null) break;
    const sanitized = sanitizePath(file.name);
    if (!sanitized.ok) {
      if (file.kind === "directory") continue;
      throw new HttpError(422, "unsafe path in archive\n");
    }
    if (sanitized.path.length === 0) {
      if (file.kind === "directory") continue;
      throw new HttpError(422, "unsafe path in archive\n");
    }
    if (sanitized.path.length > MAX_PATH_BYTES) throw new HttpError(415, "path too long\n");
    const path = sanitized.path;

    seen += 1;
    const root = rootDirFor(path, file.kind);
    if (seen === 1) rootDir = root;
    else if (rootDir.length !== 0 && root !== rootDir) rootDir = "";

    if (file.kind === "directory") continue;

    if (entries.length + errors.length >= 100000)
      throw new HttpError(422, "too many archive entries\n");
    let conflict = false;
    const existing = nodes.get(path);
    if (existing !== undefined) conflict = true;
    if (!conflict) conflict = !addImpliedDirs(nodes, path);
    if (conflict) {
      errors.push(path);
      continue;
    }
    nodes.set(path, file.kind);
    entries.push({
      kind: file.kind,
      path,
      relPath: "",
      data: file.data,
      linkName: file.linkName,
    });
  }

  for (const entry of entries) entry.relPath = stripRoot(entry.path, rootDir);
  const relativeErrors = errors.map((path) => stripRoot(path, rootDir));
  return { entries, errors: relativeErrors, rootDir };
}
