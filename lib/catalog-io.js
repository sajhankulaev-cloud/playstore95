'use strict';

const fs = require('node:fs');
const {randomUUID} = require('node:crypto');
const {Readable, pipeline} = require('node:stream');

const CHUNK = 128 * 1024;
// Files produced by the shop have either {items:[...]} or {updatedAt,items:[...]}.
// For other layouts let the native parser handle the entire document as before.
const header = /^[ \t\r\n]*\{[ \t\r\n]*(?:"updatedAt"\s*:\s*(?:null|"[^"\\]*")\s*,\s*)?"items"\s*:\s*\[/;

function readCatalog(file, allowBOM = false) {
  const fd = fs.openSync(file, 'r');
  try {
    const clean = s => allowBOM ? s.replace(/^\uFEFF/, '') : s;
    const full = () => JSON.parse(clean(fs.readFileSync(fd, 'utf8')));
    if (fs.fstatSync(fd).size < 2 * CHUNK) return full();
    const buf = Buffer.allocUnsafe(CHUNK);
    let offset = 0;
    function next() {
      // Positional reads leave fd at zero for the fallback, even during a rename.
      const n = fs.readSync(fd, buf, 0, buf.length, offset);
      offset += n;
      return n;
    }
    let n = next();
    const prefix = header.exec(clean(buf.toString('utf8', 0, Math.min(n, 1024))))?.[0];
    if (!prefix) return full();
    const items = [];
    let depth = 0, quoted = false, escape = false;
    let start = Buffer.byteLength(prefix) + (allowBOM && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0);
    // Only structural ASCII bytes matter. Decode UTF-8 once per whole batch,
    // never at a read boundary, which could split a multibyte character.
    let pending = [], size = 0;
    function take(end) {
      const part = buf.subarray(start, end);
      if (!pending.length) return part.toString('utf8');
      pending.push(part);
      const text = Buffer.concat(pending).toString('utf8');
      pending = [];
      size = 0;
      return text;
    }
    function append(end,last=false) {
      const rows = JSON.parse('[' + take(end) + ']');
      if (!rows.length && (!last || items.length)) throw new SyntaxError('Missing catalog entry');
      for (const row of rows) items.push(row);
    }
    while (n) {
      for (let i = start; i < n; i++) {
        const c = buf[i];
        if (quoted) {
          if (escape) escape = false;
          else if (c === 92) escape = true;
          else if (c === 34) quoted = false;
        } else if (c === 34) quoted = true;
        else if (c === 123 || c === 91) depth++;
        else if (c === 93 && depth === 0) {
          append(i,true);
          const tail = [Buffer.from(buf.subarray(i,n))];
          while ((n = next())) tail.push(Buffer.from(buf.subarray(0,n)));
          const rest = Buffer.concat(tail).toString('utf8');
          // Preserve JSON.parse semantics even for duplicate property names.
          if (rest.includes('"items"') || rest.includes('\\u')) return full();
          const doc = JSON.parse(prefix + rest);
          doc.items = items;
          return doc;
        } else if (c === 125 || c === 93) {
          if (--depth < 0) throw new SyntaxError('Invalid catalog nesting');
        } else if (c === 44 && !depth && size + i - start >= CHUNK / 2) {
          append(i);
          start = i + 1;
        }
      }
      if (start < n) {
        size += n - start;
        pending.push(Buffer.from(buf.subarray(start,n)));
      }
      n = next();
      start = 0;
    }
    throw new SyntaxError('Incomplete catalog');
  } finally { fs.closeSync(fd); }
}

// Same JSON property order and indentation as JSON.stringify on plain data.
// Never construct a catalog-sized JS string or UTF-8 output buffer.
function* chunks(doc, pretty) {
  if (!Array.isArray(doc?.items)) {
    yield JSON.stringify(doc, null, pretty ? 2 : 0);
    return;
  }
  const nl = pretty ? '\n  ' : '';
  const rowIndent = pretty ? '\n    ' : '';
  const sep = pretty ? ': ' : ':';
  let out = '{', comma = '';
  for (const key of Object.keys(doc)) {
    if (key !== 'items') {
      const value = JSON.stringify(doc[key], null, pretty ? 2 : 0);
      if (value === undefined) continue;
      out += comma + nl + JSON.stringify(key) + sep + (pretty ? value.replace(/\n/g,nl) : value);
    } else {
      out += comma + nl + '"items"' + sep + '[';
      let first = true;
      for (const row of doc.items) {
        const value = JSON.stringify(row, null, pretty ? 2 : 0) ?? 'null';
        out += (first ? '' : ',') + rowIndent + (pretty ? value.replace(/\n/g,rowIndent) : value);
        first = false;
        if (out.length >= CHUNK) { yield out; out = ''; }
      }
      out += (first ? '' : nl) + ']';
    }
    comma = ',';
  }
  yield out + (pretty && comma ? '\n}' : '}');
}

function writeCatalog(file, doc, pretty = true) {
  const tmp = file + '.' + randomUUID() + '.catalog.tmp';
  const mode = fs.statSync(file, {throwIfNoEntry:false})?.mode ?? 0o600;
  const fd = fs.openSync(tmp, 'wx', mode & 0o777);
  let stat;
  try {
    try {
      for (const part of chunks(doc, pretty)) fs.writeFileSync(fd, part, 'utf8');
      stat = fs.fstatSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    return stat;
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

// Let the socket control the rate, including cancellation by a slow client.
function sendList(res, doc) {
  res.type('application/json; charset=utf-8').set('Cache-Control', 'private, no-store');
  pipeline(Readable.from(chunks(doc, false), {objectMode: false}), res, error => {
    if (error && !res.destroyed) res.destroy(error);
  });
}

module.exports = {readCatalog, writeCatalog, sendList};
