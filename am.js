#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');
const readline = require('readline/promises');
const { fileURLToPath, pathToFileURL } = require('url');
const { XMLParser } = require('fast-xml-parser');

const XML_OPTIONS = {
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '',
  parseAttributeValue: false,
  parseTagValue: false,
  trimValues: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
  commentPropName: false,
  processEntities: true,
  allowBooleanAttributes: true
};

const FIREBASE_PROJECT_URL = 'https://firebasestorage.googleapis.com/v0/b/alight-creative.appspot.com/o/share%2Fu%2F';
const METADATA_URL = 'https://us-central1-alight-creative.cloudfunctions.net/getProjectMetadata';
const APP_BUILD = 1028425;

function crcTable() {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
}

const CRC_TABLE = crcTable();

function crc32(buffer) {
  let c = -1;
  for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function readZip(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Not a zip archive: end of central directory not found');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Invalid zip central directory');
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`Invalid local zip header for ${name}`);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) data = zlib.inflateRawSync(compressed);
    else throw new Error(`Unsupported zip compression method ${method} for ${name}`);
    if (crc32(data) !== crc) throw new Error(`CRC mismatch for ${name}`);
    entries.set(name, data);
  }
  return entries;
}

function buildZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, data] of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const crc = crc32(raw);
    const compressed = zlib.deflateRawSync(raw, { level: 9 });
    const method = compressed.length < raw.length ? 8 : 0;
    const payload = method === 8 ? compressed : raw;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, payload);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
  }
  const centralSize = centralParts.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, end]);
}

function escapeAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;');
}

function escapeText(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function rawNodeToAst(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw['#text'] !== undefined) return { text: String(raw['#text']) };
  if (raw['#comment'] !== undefined) return null;
  const key = Object.keys(raw).find(k => k !== ':@' && !k.startsWith('#'));
  if (!key) return null;
  const attrs = {};
  for (const [k, v] of Object.entries(raw[':@'] || {})) attrs[k] = String(v);
  const children = [];
  for (const child of raw[key] || []) {
    const converted = rawNodeToAst(child);
    if (converted) children.push(converted);
  }
  return { tag: key, attrs, children };
}

function parseDocument(xml) {
  let parsed;
  try {
    parsed = new XMLParser(XML_OPTIONS).parse(xml);
  } catch (err) {
    throw new Error(`Invalid XML: ${err.message}`);
  }
  const rawScene = parsed.find(n => n && typeof n === 'object' && n.scene);
  if (!rawScene) throw new Error('XML does not contain an Alight Motion <scene> root element');
  const scene = rawNodeToAst(rawScene);
  if (!scene || scene.tag !== 'scene') throw new Error('XML root is not <scene>');
  return scene;
}

function serializeNode(node, depth) {
  const indent = '  '.repeat(depth);
  const attrs = Object.entries(node.attrs || {})
    .map(([k, v]) => ` ${k}="${escapeAttr(v)}"`)
    .join('');
  if (node.text !== undefined) return escapeText(node.text);
  const children = node.children || [];
  const hasElements = children.some(c => c.tag);
  const texts = children.filter(c => c.text !== undefined);
  const meaningful = texts.some(c => c.text.trim() !== '');
  if (!hasElements) {
    if (!meaningful) return `${indent}<${node.tag}${attrs}/>`;
    return `${indent}<${node.tag}${attrs}>${texts.map(c => escapeText(c.text)).join('')}</${node.tag}>`;
  }
  if (!meaningful) {
    const body = children
      .filter(c => c.tag)
      .map(c => serializeNode(c, depth + 1))
      .join('\n');
    return `${indent}<${node.tag}${attrs}>\n${body}\n${indent}</${node.tag}>`;
  }
  const inline = children.map(c => (c.text !== undefined ? escapeText(c.text) : serializeNode(c, 0))).join('');
  return `${indent}<${node.tag}${attrs}>${inline}</${node.tag}>`;
}

function parseNumber(value, fallback) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : fallback;
}

function parseVec(value, dims, fallback) {
  if (Array.isArray(value)) {
    const arr = value.slice(0, dims);
    while (arr.length < dims) arr.push(fallback ? fallback[arr.length] : 0);
    return arr;
  }
  const parts = String(value ?? '').split(',').map(v => parseFloat(v));
  const out = [];
  for (let i = 0; i < dims; i++) out.push(Number.isFinite(parts[i]) ? parts[i] : fallback ? fallback[i] : 0);
  return out;
}

function parseColor(value, fallback) {
  if (Array.isArray(value)) return parseVec(value, 4, [0, 0, 0, 1]);
  const str = String(value ?? '').trim();
  if (str.startsWith('#')) {
    let hex = str.slice(1);
    if (hex.length === 3) hex = 'ff' + hex.split('').map(c => c + c).join('');
    if (hex.length === 6) hex = 'ff' + hex;
    if (hex.length === 8 && /^[0-9a-fA-F]{8}$/.test(hex)) {
      return [
        parseInt(hex.slice(2, 4), 16) / 255,
        parseInt(hex.slice(4, 6), 16) / 255,
        parseInt(hex.slice(6, 8), 16) / 255,
        parseInt(hex.slice(0, 2), 16) / 255
      ];
    }
  }
  const parts = str.split(',').map(v => parseFloat(v));
  if (parts.length >= 3 && parts.every(v => Number.isFinite(v))) {
    return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
  }
  return fallback ? fallback.slice() : [0, 0, 0, 1];
}

function parseEasingString(value) {
  if (!value) return { type: 'linear' };
  const parts = String(value).trim().split(/\s+/);
  const head = parts[0];
  const nums = parts.slice(1).map(parseFloat);
  if (head === 'local') return parseEasingString(parts.slice(1).join(' '));
  if (head === 'linear') return { type: 'linear' };
  if (head === 'cubicBezier' && nums.length >= 4) return { type: 'cubic', p: nums.slice(0, 4) };
  if (head === 'elastic' && nums.length >= 4) return { type: 'elastic', p: nums.slice(0, 4) };
  if (head === 'reverse') {
    const inner = parseEasingString(parts.slice(1).join(' '));
    return { type: 'reverse', inner };
  }
  if (head === 'step' && nums.length >= 2) return { type: 'step', p: nums.slice(0, 2) };
  if (head === 'bounce' && nums.length >= 2) return { type: 'bounce', p: nums.slice(0, 2) };
  return { type: 'linear', raw: head };
}

function kindFromMime(type) {
  const s = String(type || '').toLowerCase();
  if (s.startsWith('video/')) return 'video';
  if (s.startsWith('audio/')) return 'audio';
  if (s.startsWith('image/')) return 'image';
  return null;
}

function kindFromExt(ext) {
  const e = String(ext || '').toLowerCase().replace(/^\./, '');
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'heic'].includes(e)) return 'image';
  if (['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi', '3gp'].includes(e)) return 'video';
  if (['mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'flac', 'opus', 'amr'].includes(e)) return 'audio';
  return null;
}

function mimeFromExt(ext) {
  const e = String(ext || '').toLowerCase().replace(/^\./, '');
  const map = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    bmp: 'image/bmp',
    avif: 'image/avif',
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    mov: 'video/quicktime',
    webm: 'video/webm',
    mkv: 'video/x-matroska',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    flac: 'audio/flac',
    opus: 'audio/opus'
  };
  return map[e] || 'application/octet-stream';
}

function extFromMime(type) {
  const map = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/bmp': 'bmp',
    'video/mp4': 'mp4',
    'video/quicktime': 'mov',
    'video/webm': 'webm',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/aac': 'aac',
    'audio/wav': 'wav',
    'audio/ogg': 'ogg',
    'audio/flac': 'flac'
  };
  return map[String(type || '').toLowerCase()] || 'bin';
}

function sniffExt(buffer) {
  if (!buffer || buffer.length < 4) return '';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (buffer.subarray(0, 3).toString('ascii') === 'GIF') return 'gif';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buffer.subarray(4, 8).toString('ascii') === 'ftyp') return 'mp4';
  if (buffer.subarray(0, 4).toString('ascii') === 'OggS') return 'ogg';
  if (buffer.subarray(0, 4).toString('ascii') === 'fLaC') return 'flac';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF') return 'wav';
  return '';
}

function sha1Hex(buffer) {
  return crypto.createHash('sha1').update(buffer).digest('hex').toUpperCase();
}

function uriInfo(uri) {
  const ref = String(uri || '');
  if (!ref) return null;
  let m = ref.match(/^am:([0-9a-fA-F]+)\.([A-Za-z0-9]+)$/);
  if (m) return { scheme: 'am', sha1: m[1].toUpperCase(), ext: m[2].toLowerCase(), filename: null, kind: kindFromExt(m[2]) || 'image', key: `am:${m[1].toUpperCase()}.${m[2].toLowerCase()}` };
  m = ref.match(/^amproj:(.+)$/);
  if (m) {
    const filename = m[1];
    const ext = path.extname(filename).slice(1).toLowerCase();
    return { scheme: 'amproj', sha1: null, ext, filename, kind: kindFromExt(ext), key: `amproj:${filename}` };
  }
  if (/^content:\/\//.test(ref) || /^file:\/\//.test(ref) || /^https?:\/\//.test(ref) || /^data:/.test(ref)) {
    let ext = '';
    if (ref.startsWith('data:')) {
      const dm = ref.match(/^data:[^;,]+/);
      const mime = dm ? dm[0].slice(5) : '';
      ext = extFromMime(mime);
    } else {
      try {
        const clean = ref.split(/[?#]/)[0];
        ext = path.extname(clean).slice(1).toLowerCase();
      } catch (_) {
        ext = '';
      }
    }
    return { scheme: 'external', sha1: null, ext, filename: null, kind: kindFromExt(ext), key: ref };
  }
  return null;
}

function normalizeSlotKey(uri, sig) {
  const info = uriInfo(uri);
  if (info) return info.key;
  if (sig) return `sig:${String(sig).toUpperCase()}`;
  return String(uri || '');
}

function snapshotSlot(slot) {
  return {
    uri: slot.uri,
    key: slot.key,
    kind: slot.kind,
    filename: slot.filename,
    sha1: slot.sha1,
    mime: slot.mime,
    width: slot.width,
    height: slot.height,
    duration: slot.duration
  };
}

function childrenOf(node, tag) {
  if (!node || !node.children) return [];
  return node.children.filter(c => c.tag && (!tag || c.tag === tag));
}

function textOf(node) {
  if (!node || !node.children) return '';
  return node.children.filter(c => c.text !== undefined).map(c => c.text).join('');
}

function firstChild(node, tag) {
  return childrenOf(node, tag)[0] || null;
}

function walkAst(node, fn) {
  if (!node) return;
  fn(node);
  if (node.children) for (const c of node.children) if (c.tag) walkAst(c, fn);
}

function sanitizeFilename(name, fallback) {
  const base = String(name || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return base || fallback;
}

function parseShareURL(url) {
  const m = String(url || '').match(/alightcreative\.com\/am\/share\/u\/([^/?#]+)\/p\/([^/?#]+)/i);
  if (!m) return null;
  return { uid: decodeURIComponent(m[1]), pid: decodeURIComponent(m[2]) };
}

function firebaseProjectURL(uid, pid) {
  return `${FIREBASE_PROJECT_URL}${encodeURIComponent(uid)}%2Fp%2F${encodeURIComponent(pid)}%2Fprojectfiles.zip?alt=media`;
}

async function fetchProjectMetadata(uid, pid) {
  const res = await fetch(METADATA_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      data: { uid, pid, platform: 'android', appBuild: APP_BUILD, acctTestMode: 'normal' }
    }),
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) throw new Error(`metadata HTTP ${res.status}`);
  return res.json();
}

function pickXmlEntry(files) {
  const candidates = [...files.keys()]
    .filter(n => !n.startsWith('__MACOSX/') && !n.endsWith('/') && n.toLowerCase().endsWith('.xml'))
    .sort((a, b) => {
      const ad = a.split('/').length;
      const bd = b.split('/').length;
      if (ad !== bd) return ad - bd;
      if (a.length !== b.length) return a.length - b.length;
      return a.localeCompare(b);
    });
  return candidates[0] || null;
}

function parseResolution(value, baseWidth, baseHeight) {
  const portrait = baseHeight >= baseWidth;
  if (value && typeof value === 'object') {
    const w = Number(value.width || value.w);
    const h = Number(value.height || value.h);
    if (w > 0 && h > 0) return [Math.round(w), Math.round(h)];
  }
  const s = String(value ?? '').trim().toLowerCase();
  if (!s || s === 'source' || s === 'native' || s === 'original') return [baseWidth, baseHeight];
  const explicit = s.match(/^(\d+)\s*[x×]\s*(\d+)$/);
  if (explicit) return [Number(explicit[1]), Number(explicit[2])];
  const named = {
    '480p': [854, 480],
    '540p': [960, 540],
    '720p': [1280, 720],
    '1080p': [1920, 1080],
    '1440p': [2560, 1440],
    '2k': [2048, 1080],
    '4k': [3840, 2160],
    '2160p': [3840, 2160]
  };
  const key = s.replace(/\s+/g, '');
  if (named[key]) {
    const [lw, lh] = named[key];
    const w = Math.min(lw, lh);
    const h = Math.max(lw, lh);
    return portrait ? [w, h] : [h, w];
  }
  throw new Error(`Invalid resolution "${value}". Use 720p, 1080p, 4k, 1080x1920, or source`);
}

function parseBitrate(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value <= 0) throw new Error('Bitrate must be positive');
    if (value < 1000) return Math.round(value * 1e6);
    return Math.round(value);
  }
  const s = String(value).trim().toLowerCase().replace(/\s+/g, '');
  const m = s.match(/^(\d+(?:\.\d+)?)([kmg])?(?:bps|b)?$/);
  if (!m) throw new Error(`Invalid bitrate "${value}"`);
  const n = parseFloat(m[1]);
  const factor = m[2] === 'g' ? 1e9 : m[2] === 'm' ? 1e6 : m[2] === 'k' ? 1e3 : n < 1000 ? 1e6 : 1;
  return Math.round(n * factor);
}

function normalizeCodec(value) {
  const s = String(value ?? '').trim().toLowerCase();
  if (['avc', 'h264', 'h.264', 'libx264', 'x264'].includes(s)) return 'avc';
  if (['hevc', 'h265', 'h.265', 'libx265', 'x265'].includes(s)) return 'hevc';
  throw new Error(`Unsupported codec "${value}". Use avc or hevc`);
}

function normalizeQuality(value) {
  const s = String(value ?? '').trim().toLowerCase();
  if (!s) return 'medium';
  if (s === 'low' || s === 'medium' || s === 'high') return s;
  const crf = s.match(/^(?:crf=)?(\d{1,2})$/);
  if (crf) return String(Math.max(0, Math.min(51, Number(crf[1]))));
  throw new Error(`Invalid quality "${value}". Use low, medium, high, or a CRF number`);
}

function probeWithFFprobe(buffer, ext) {
  const { execFileSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-probe-'));
  const file = path.join(dir, `media.${ext || 'bin'}`);
  try {
    fs.writeFileSync(file, buffer);
    const out = execFileSync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'stream=codec_type,width,height:format=duration',
      '-of', 'json',
      file
    ], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] });
    const parsed = JSON.parse(out);
    const streams = parsed.streams || [];
    const video = streams.find(s => s.codec_type === 'video');
    const audio = streams.find(s => s.codec_type === 'audio');
    const durationSec = parseFloat(parsed.format && parsed.format.duration);
    return {
      width: video && Number(video.width) ? Number(video.width) : 0,
      height: video && Number(video.height) ? Number(video.height) : 0,
      duration: Number.isFinite(durationSec) ? Math.round(durationSec * 1000) : 0,
      hasVideo: Boolean(video),
      hasAudio: Boolean(audio)
    };
  } catch (_) {
    return { width: 0, height: 0, duration: 0, hasVideo: false, hasAudio: false };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function describeReplacement(buffer, ext, hintKind) {
  let kind = hintKind || kindFromExt(ext) || null;
  let mime = ext ? mimeFromExt(ext) : 'application/octet-stream';
  let width = 0;
  let height = 0;
  let duration = 0;
  if (!buffer) return { kind, mime, width, height, duration };
  if (!ext) {
    ext = sniffExt(buffer);
    if (ext) {
      mime = mimeFromExt(ext);
      kind = kind || kindFromExt(ext);
    }
  }
  if (kind === 'image') {
    try {
      const { loadImage } = require('@napi-rs/canvas');
      const img = await loadImage(buffer);
      width = img.width;
      height = img.height;
    } catch (_) {
      width = 0;
      height = 0;
    }
  } else if (kind === 'video' || kind === 'audio') {
    const probe = probeWithFFprobe(buffer, ext || (kind === 'video' ? 'mp4' : 'm4a'));
    width = probe.width;
    height = probe.height;
    duration = probe.duration;
    if (kind === 'video' && !probe.hasVideo && probe.hasAudio) kind = 'audio';
    if (kind === 'audio' && !probe.hasAudio && probe.hasVideo) kind = 'video';
  }
  return { kind: kind || 'image', mime, width, height, duration, ext };
}

class AMPreset {
  constructor(sceneNode, options = {}) {
    this.sceneNode = sceneNode;
    this.xmlName = options.xmlName || 'project.xml';
    this.zipFiles = options.zipFiles || null;
    this.source = options.source || 'xml';
    this.sourcePath = options.sourcePath || null;
    this.sourceURL = options.sourceURL || null;
    this.xmlDir = options.xmlDir || (options.sourcePath ? path.dirname(path.resolve(options.sourcePath)) : null);
    this.cacheDir = options.cacheDir || null;
    this.cachePath = options.cachePath || null;
    this.uid = options.uid || null;
    this.pid = options.pid || null;
    this.metadata = options.metadata || null;
    this.assetDir = options.assetDir || this.xmlDir;
    this.slots = [];
    this._slotMap = new Map();
    this._scanSlots();
  }

  static parseShareURL(url) {
    return parseShareURL(url);
  }

  static async fromURL(url, options = {}) {
    const share = parseShareURL(url);
    if (!share) {
      const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf[0] === 0x50 && buf[1] === 0x4b) return AMPreset.fromZip(buf, { ...options, source: 'url', sourceURL: url });
      return AMPreset.fromXML(buf.toString('utf8'), { ...options, source: 'url', sourceURL: url });
    }
    const { uid, pid } = share;
    const cacheRoot = options.cacheDir || process.env.AM_CACHE_DIR || path.join(os.homedir(), '.cache', 'am-preset');
    const cacheKey = `${uid}_${pid}`.replace(/[^A-Za-z0-9._-]/g, '_');
    const dir = path.join(cacheRoot, cacheKey);
    const zipPath = path.join(dir, 'projectfiles.zip');
    const metaPath = path.join(dir, 'metadata.json');
    if (options.refresh) fs.rmSync(dir, { recursive: true, force: true });
    let zipBuffer;
    let metadata = null;
    if (fs.existsSync(zipPath) && fs.statSync(zipPath).size > 4) {
      zipBuffer = fs.readFileSync(zipPath);
    } else {
      fs.mkdirSync(dir, { recursive: true });
      try {
        metadata = await fetchProjectMetadata(uid, pid);
      } catch (_) {
        metadata = null;
      }
      const downloadURL = firebaseProjectURL(uid, pid);
      const res = await fetch(downloadURL, { signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`Project download failed: HTTP ${res.status} from ${downloadURL}`);
      zipBuffer = Buffer.from(await res.arrayBuffer());
      const tmp = `${zipPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, zipBuffer);
      fs.renameSync(tmp, zipPath);
      if (metadata) fs.writeFileSync(metaPath, JSON.stringify(metadata, null, 2));
    }
    if (!metadata && fs.existsSync(metaPath)) {
      try {
        metadata = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      } catch (_) {
        metadata = null;
      }
    }
    const preset = AMPreset.fromZip(zipBuffer, {
      ...options,
      source: 'share',
      sourceURL: url,
      uid,
      pid,
      metadata
    });
    preset.cacheDir = dir;
    preset.cachePath = zipPath;
    preset.uid = uid;
    preset.pid = pid;
    return preset;
  }

  static async load(source, options = {}) {
    if (Buffer.isBuffer(source)) {
      if (source[0] === 0x50 && source[1] === 0x4b) return AMPreset.fromZip(source, options);
      return AMPreset.fromXML(source.toString('utf8'), options);
    }
    if (typeof source !== 'string') throw new Error('Unsupported source');
    const trimmed = source.trim();
    if (/^https?:\/\//i.test(trimmed)) return AMPreset.fromURL(trimmed, options);
    if (fs.existsSync(source)) return AMPreset.fromFile(source, options);
    if (trimmed.startsWith('<')) return AMPreset.fromXML(trimmed, options);
    throw new Error(`Source not found or unsupported: ${source}`);
  }

  static fromFile(file, options = {}) {
    const abs = path.resolve(file);
    if (!fs.existsSync(abs)) throw new Error(`File not found: ${abs}`);
    const buf = fs.readFileSync(abs);
    if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b) {
      return AMPreset.fromZip(buf, {
        ...options,
        sourcePath: abs,
        xmlName: options.xmlName,
        source: options.source || 'package'
      });
    }
    return AMPreset.fromXML(buf.toString('utf8'), {
      ...options,
      sourcePath: abs,
      xmlName: options.xmlName || path.basename(abs),
      source: options.source || 'xml'
    });
  }

  static fromZip(zipBuffer, options = {}) {
    const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : fs.readFileSync(zipBuffer);
    const files = readZip(buf);
    const xmlName = options.xmlName || pickXmlEntry(files);
    if (!xmlName) throw new Error('No XML project file found inside zip');
    const xmlBuf = files.get(xmlName);
    if (!xmlBuf) throw new Error(`XML entry not found in zip: ${xmlName}`);
    return AMPreset.fromXML(xmlBuf.toString('utf8'), {
      ...options,
      zipFiles: files,
      xmlName,
      source: options.source || 'package'
    });
  }

  static fromXML(xml, options = {}) {
    const text = Buffer.isBuffer(xml) ? xml.toString('utf8') : String(xml);
    const sceneNode = parseDocument(text);
    return new AMPreset(sceneNode, options);
  }

  _newSlot(uri, hintKind) {
    const info = uriInfo(uri);
    const key = normalizeSlotKey(uri);
    if (this._slotMap.has(key)) return this._slotMap.get(key);
    const ext = info ? info.ext : '';
    const kind = hintKind && hintKind !== 'audio' ? hintKind : info && info.kind ? info.kind : hintKind || kindFromExt(ext) || 'image';
    const filename = info && info.filename ? info.filename : null;
    const slot = {
      index: this.slots.length + 1,
      key,
      uri,
      kind,
      filename,
      sha1: info && info.sha1 ? info.sha1 : null,
      mime: mimeFromExt(ext),
      width: 0,
      height: 0,
      duration: 0,
      refs: [],
      mediaNodes: [],
      source: uri.startsWith('amproj:') ? (this.zipFiles ? 'package' : 'external') : uri.startsWith('am:') ? 'preset' : 'external',
      replaced: false,
      buffer: null,
      original: null
    };
    this.slots.push(slot);
    this._slotMap.set(key, slot);
    return slot;
  }

  _mergeMediaNode(node, uri) {
    const slot = this._newSlot(uri);
    slot.mediaNodes.push(node);
    const a = node.attrs || {};
    if (a.sig) slot.sha1 = String(a.sig).toUpperCase();
    if (a.type) {
      slot.mime = String(a.type);
      const k = kindFromMime(a.type);
      if (k) slot.kind = k;
    }
    if (a.filename) slot.filename = String(a.filename);
    const w = parseNumber(a.width, 0);
    const h = parseNumber(a.height, 0);
    const d = parseNumber(a.duration, 0);
    if (w > 0) slot.width = w;
    if (h > 0) slot.height = h;
    if (d > 0) slot.duration = d;
  }

  _mergeRefNode(node, attr, hintKind) {
    const uri = node.attrs && node.attrs[attr];
    if (!uri || !uriInfo(uri)) return;
    const slot = this._newSlot(uri, hintKind);
    slot.refs.push({ node, attr });
    if (hintKind === 'video' || hintKind === 'audio' || hintKind === 'image') {
      if (slot.kind === 'image' && hintKind !== 'image') slot.kind = hintKind;
    }
  }

  _scanSlots() {
    this.slots = [];
    this._slotMap = new Map();
    const scanNode = node => {
      if (!node || !node.tag) return;
      const tag = node.tag;
      if (tag === 'media') {
        const uri = node.attrs && node.attrs.uri;
        if (uri && uriInfo(uri)) this._mergeMediaNode(node, uri);
      }
      if (tag === 'shape' || tag === 'text') {
        if (node.attrs && node.attrs.fillImage) this._mergeRefNode(node, 'fillImage', 'image');
        if (node.attrs && node.attrs.fillVideo) this._mergeRefNode(node, 'fillVideo', 'video');
      }
      if (tag === 'audio' && node.attrs && node.attrs.src) this._mergeRefNode(node, 'src', 'audio');
      if (tag === 'effect') {
        for (const prop of childrenOf(node, 'property')) {
          const kind = prop.attrs.type === 'image' || prop.attrs.type === 'video' || prop.attrs.type === 'audio' ? prop.attrs.type : 'image';
          if (prop.attrs.value && uriInfo(prop.attrs.value)) this._mergeRefNode(prop, 'value', kind);
          for (const kf of childrenOf(prop, 'kf')) {
            if (kf.attrs.v && uriInfo(kf.attrs.v)) this._mergeRefNode(kf, 'v', kind);
          }
        }
      }
      if (node.children) for (const c of node.children) if (c.tag) scanNode(c);
    };
    scanNode(this.sceneNode);
    for (const slot of this.slots) {
      if (!slot.original) slot.original = snapshotSlot(slot);
      slot.displayName = slot.filename || slot.uri;
    }
  }

  get scene() {
    return this.sceneNode.attrs;
  }

  getSlotByRef(uri) {
    if (!uri) return null;
    const key = normalizeSlotKey(uri);
    return this._slotMap.get(key) || null;
  }

  findSlot(indexOrId) {
    if (typeof indexOrId === 'number' && Number.isInteger(indexOrId)) {
      return this.slots.find(s => s.index === indexOrId) || null;
    }
    const s = String(indexOrId ?? '').trim();
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      const byIndex = this.slots.find(x => x.index === n);
      if (byIndex) return byIndex;
    }
    return this.slots.find(x => x.key === s || x.uri === s || x.filename === s || x.displayName === s) || null;
  }

  getSlotBytes(slot) {
    if (!slot) return null;
    if (slot.buffer) return slot.buffer;
    if (this.zipFiles) {
      if (slot.filename && this.zipFiles.has(slot.filename)) return this.zipFiles.get(slot.filename);
      if (this.zipFiles.has(slot.uri)) return this.zipFiles.get(slot.uri);
      const base = path.basename(slot.filename || String(slot.uri || '').replace(/^amproj:/, ''));
      for (const [name, buf] of this.zipFiles) {
        if (path.basename(name) === base) return buf;
      }
    }
    if (typeof slot.uri === 'string' && slot.uri.startsWith('file://')) {
      try {
        const p = fileURLToPath(slot.uri);
        if (fs.existsSync(p)) return fs.readFileSync(p);
      } catch (_) {
        return null;
      }
    }
    if (this.assetDir && slot.sha1) {
      const ext = slot.ext || (slot.mime ? extFromMime(slot.mime) : '');
      const candidates = [];
      if (slot.filename) candidates.push(slot.filename);
      if (ext) {
        candidates.push(`${slot.sha1}.${ext}`);
        candidates.push(`${slot.sha1.toLowerCase()}.${ext}`);
      }
      candidates.push(slot.sha1, slot.sha1.toLowerCase());
      for (const c of candidates) {
        const p = path.join(this.assetDir, c);
        if (fs.existsSync(p)) return fs.readFileSync(p);
      }
    }
    return null;
  }

  _touchModified() {
    this.sceneNode.attrs.modifiedTime = String(Date.now());
  }

  setFPS(fps) {
    const n = Number(fps);
    if (!Number.isFinite(n) || n <= 0 || n > 240) throw new Error(`Invalid FPS: ${fps}`);
    this.sceneNode.attrs.fps = String(n % 1 === 0 ? n : n);
    this._touchModified();
    return this;
  }

  setResolution(resolution) {
    const width = parseNumber(this.sceneNode.attrs.exportWidth, parseNumber(this.sceneNode.attrs.width, 1080));
    const height = parseNumber(this.sceneNode.attrs.exportHeight, parseNumber(this.sceneNode.attrs.height, 1920));
    const [w, h] = parseResolution(resolution, width, height);
    if (w < 1 || h < 1) throw new Error('Resolution must be positive');
    this.sceneNode.attrs.exportWidth = String(Math.round(w));
    this.sceneNode.attrs.exportHeight = String(Math.round(h));
    this._touchModified();
    return this;
  }

  setBitrate(bitrate) {
    const bps = parseBitrate(bitrate);
    this.sceneNode.attrs.exportBitrate = String(bps);
    this._touchModified();
    return this;
  }

  setCodec(codec) {
    this.sceneNode.attrs.exportCodec = normalizeCodec(codec);
    this._touchModified();
    return this;
  }

  setQuality(quality) {
    this.sceneNode.attrs.exportQuality = normalizeQuality(quality);
    this._touchModified();
    return this;
  }

  async _loadReplacementSource(source, slot) {
    let buffer = null;
    let sourcePath = null;
    let inputUri = null;
    let ext = '';
    if (Buffer.isBuffer(source)) {
      buffer = source;
    } else if (source && typeof source === 'object' && Buffer.isBuffer(source.buffer)) {
      buffer = source.buffer;
      sourcePath = source.path || null;
    } else {
      const str = String(source ?? '').trim();
      if (!str) throw new Error('Empty replacement source');
      if (/^https?:\/\//i.test(str)) {
        inputUri = str;
        const res = await fetch(str, { signal: AbortSignal.timeout(60000) });
        if (!res.ok) throw new Error(`Replacement download failed: HTTP ${res.status}`);
        buffer = Buffer.from(await res.arrayBuffer());
        ext = path.extname(str.split(/[?#]/)[0]).slice(1).toLowerCase();
      } else if (/^file:\/\//i.test(str)) {
        inputUri = str;
        sourcePath = fileURLToPath(str);
      } else if (/^content:\/\//i.test(str)) {
        inputUri = str;
        ext = path.extname(str.split(/[?#]/)[0]).slice(1).toLowerCase();
      } else if (/^data:/i.test(str)) {
        inputUri = str;
        const m = str.match(/^data:([^;,]+)?(;base64)?,(.*)$/s);
        if (!m) throw new Error('Invalid data URI');
        buffer = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8');
        ext = extFromMime(m[1]);
      } else {
        sourcePath = path.resolve(str.replace(/^~(?=\/)/, os.homedir()));
      }
      if (sourcePath) {
        if (!fs.existsSync(sourcePath)) throw new Error(`Replacement file not found: ${sourcePath}`);
        buffer = fs.readFileSync(sourcePath);
        ext = path.extname(sourcePath).slice(1).toLowerCase();
      }
    }
    if (!buffer && !inputUri) throw new Error('Replacement source produced no data');
    const meta = buffer ? await describeReplacement(buffer, ext, slot.kind) : { kind: slot.kind, mime: slot.mime, width: slot.width, height: slot.height, duration: slot.duration, ext };
    return { buffer, sourcePath, inputUri, ...meta };
  }

  async replaceMedia(indexOrId, source) {
    const slot = this.findSlot(indexOrId);
    if (!slot) throw new Error(`Media slot not found: ${indexOrId}`);
    const loaded = await this._loadReplacementSource(source, slot);
    const oldKey = slot.key;
    const oldUri = slot.uri;
    const oldFilename = slot.filename;
    const ext = loaded.ext || sniffExt(loaded.buffer) || extFromMime(loaded.mime) || 'bin';
    const mime = loaded.mime || mimeFromExt(ext);
    const sha1 = loaded.buffer ? sha1Hex(loaded.buffer) : null;
    let newUri;
    let newFilename = null;
    if (oldUri.startsWith('amproj:')) {
      if (!loaded.buffer) throw new Error('A package media replacement must provide local file data');
      newFilename = `${sha1.slice(0, 20).toLowerCase()}.${ext}`;
      const files = this.zipFiles || new Map();
      const otherUsesOld = this.slots.some(s => s !== slot && (s.filename === oldFilename || s.uri === `amproj:${oldFilename}`));
      if (!otherUsesOld && oldFilename && files.has(oldFilename)) files.delete(oldFilename);
      files.set(newFilename, loaded.buffer);
      this.zipFiles = files;
      newUri = `amproj:${newFilename}`;
    } else if (oldUri.startsWith('am:')) {
      if (!sha1) throw new Error('An am: media replacement must provide local file data');
      newUri = `am:${sha1}.${ext}`;
    } else {
      if (loaded.sourcePath) newUri = `file://${loaded.sourcePath}`;
      else if (loaded.inputUri) newUri = loaded.inputUri;
      else throw new Error('Unable to determine replacement URI');
    }
    for (const ref of slot.refs) {
      if (ref.node && ref.node.attrs) ref.node.attrs[ref.attr] = newUri;
    }
    const now = String(Date.now());
    for (const mediaNode of slot.mediaNodes) {
      const a = mediaNode.attrs;
      a.uri = newUri;
      if (a.sig !== undefined || sha1) a.sig = sha1 || '';
      if (mime) a.type = mime;
      a.width = String(loaded.width || 0);
      a.height = String(loaded.height || 0);
      if (a.duration !== undefined) a.duration = String(loaded.duration || 0);
      if (a.infoUpdated !== undefined) a.infoUpdated = now;
      if (newFilename && a.filename !== undefined) a.filename = newFilename;
    }
    slot.uri = newUri;
    slot.key = normalizeSlotKey(newUri);
    slot.filename = newFilename || (loaded.sourcePath ? path.basename(loaded.sourcePath) : slot.filename);
    slot.kind = loaded.kind || slot.kind;
    slot.mime = mime || slot.mime;
    slot.sha1 = sha1 || slot.sha1;
    slot.ext = ext;
    slot.width = loaded.width || slot.width;
    slot.height = loaded.height || slot.height;
    slot.duration = loaded.duration || slot.duration;
    slot.buffer = loaded.buffer;
    slot.sourcePath = loaded.sourcePath;
    slot.replaced = true;
    slot.replacedAt = Date.now();
    slot.replacedWith = loaded.sourcePath || loaded.inputUri || (source && typeof source === 'object' && source.path) || slot.filename || newUri;
    slot.source = newUri.startsWith('amproj:') ? 'package' : oldUri.startsWith('am:') ? 'preset' : 'external';
    slot.displayName = slot.filename || newUri;
    this._slotMap.delete(oldKey);
    this._slotMap.set(slot.key, slot);
    this._slotMap.set(newUri, slot);
    this._touchModified();
    return this.slotInfo(slot);
  }

  slotInfo(slot) {
    return {
      index: slot.index,
      key: slot.key,
      uri: slot.uri,
      kind: slot.kind,
      filename: slot.filename,
      sha1: slot.sha1,
      mime: slot.mime,
      width: slot.width,
      height: slot.height,
      duration: slot.duration,
      source: slot.source,
      replaced: slot.replaced,
      refs: slot.refs.length,
      mediaEntries: slot.mediaNodes.length,
      original: slot.original
    };
  }

  getInfo() {
    const a = this.sceneNode.attrs;
    const counts = {};
    let hasAudioElement = false;
    let audioElements = 0;
    const bookmarks = [];
    walkAst(this.sceneNode, node => {
      if (!node.tag) return;
      counts[node.tag] = (counts[node.tag] || 0) + 1;
      if (node.tag === 'audio') {
        hasAudioElement = true;
        audioElements++;
      }
      if (node.tag === 'bookmark') bookmarks.push(parseNumber(node.attrs.t, 0));
    });
    const totalTime = parseNumber(a.totalTime, 0);
    const fps = parseNumber(a.fps, 30);
    const width = parseNumber(a.width, 1080);
    const height = parseNumber(a.height, 1920);
    const exportWidth = parseNumber(a.exportWidth, width);
    const exportHeight = parseNumber(a.exportHeight, height);
    const rawBitrate = a.exportBitrate ? parseBitrate(a.exportBitrate) : null;
    return {
      title: a.title || '',
      width,
      height,
      exportWidth,
      exportHeight,
      totalTime,
      durationMs: totalTime,
      durationSec: totalTime / 1000,
      fps,
      estimatedFrames: fps > 0 ? Math.max(1, Math.round((totalTime / 1000) * fps)) : 1,
      bgcolor: a.bgcolor || '#00000000',
      precompose: a.precompose || '',
      retime: a.retime || '',
      amver: a.amver || '',
      am: a.am || '',
      ffver: a.ffver || '',
      templateLink: a.templateLink || '',
      modifiedTime: parseNumber(a.modifiedTime, 0),
      bitrate: rawBitrate,
      codec: a.exportCodec || 'avc',
      quality: a.exportQuality || 'medium',
      hasAudio: hasAudioElement || this.slots.some(s => s.kind === 'audio'),
      audioElements,
      bookmarks: bookmarks.sort((x, y) => x - y),
      counts,
      slots: this.slots.map(s => this.slotInfo(s)),
      slotCount: this.slots.length,
      source: this.source,
      sourcePath: this.sourcePath,
      sourceURL: this.sourceURL,
      cachePath: this.cachePath,
      uid: this.uid,
      pid: this.pid,
      xmlName: this.xmlName
    };
  }

  async getPresetInfo(options = {}) {
    const info = await buildPresetInfo(this, options);
    this.presetInfo = info;
    return info;
  }

  async getMediaURL(slot, options = {}) {
    return mediaURLForSlot(this, slot, options);
  }

  toXML() {
    return `<?xml version='1.0' encoding='UTF-8' ?>\n${serializeNode(this.sceneNode, 0)}\n`;
  }

  async exportXML(outputPath) {
    const abs = path.resolve(outputPath);
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    const xml = this.toXML();
    await fs.promises.writeFile(abs, xml, 'utf8');
    return { output: abs, bytes: Buffer.byteLength(xml), action: 'export-xml' };
  }

  async exportPackage(outputPath) {
    const abs = path.resolve(outputPath);
    const files = new Map(this.zipFiles || []);
    let xmlName = this.xmlName;
    if (!xmlName || xmlName === 'project.xml') {
      const title = sanitizeFilename(this.sceneNode.attrs.title, 'project');
      xmlName = `${title}.xml`;
    }
    for (const name of [...files.keys()]) {
      if (name !== xmlName && name.toLowerCase().endsWith('.xml') && !name.includes('/')) files.delete(name);
    }
    files.set(xmlName, Buffer.from(this.toXML(), 'utf8'));
    const manifest = [];
    for (const [name, buf] of files) {
      if (name === xmlName || name === 'manifest.txt' || name.endsWith('/')) continue;
      if (!buf || !buf.length) continue;
      manifest.push(`${sha1Hex(buf)}:${name}`);
    }
    files.set('manifest.txt', Buffer.from(manifest.join('\n') + (manifest.length ? '\n' : ''), 'utf8'));
    const zip = buildZip(files);
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    await fs.promises.writeFile(abs, zip);
    return {
      output: abs,
      bytes: zip.length,
      action: 'export-package',
      xmlName,
      manifestEntries: manifest.length,
      files: [...files.keys()]
    };
  }

  async renderToMp4(outputPath, options = {}) {
    const renderer = require('./renderer.js');
    const engine = String(options.engine || 'ffmpeg').toLowerCase();
    if (engine === 'ffmpeg') return renderer.renderPresetToMp4(this, outputPath, options);
    if (engine === 'adb') return renderer.renderPresetToAdb(this, outputPath, options);
    throw new Error(`Unsupported render engine "${engine}". Use ffmpeg or adb`);
  }
}

function parseCliArgs(argv) {
  const opts = { sets: [], json: false, info: false, refresh: false, quiet: false };
  let source = null;
  const needValue = (i, flag) => {
    if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') {
      opts.out = needValue(i, arg);
      i++;
    } else if (arg === '--engine') {
      opts.engine = needValue(i, arg);
      i++;
    } else if (arg === '--workers') {
      opts.workers = needValue(i, arg);
      i++;
    } else if (arg === '--set') {
      opts.sets.push(needValue(i, arg));
      i++;
    } else if (arg === '--fps') {
      opts.fps = needValue(i, arg);
      i++;
    } else if (arg === '--res') {
      opts.res = needValue(i, arg);
      i++;
    } else if (arg === '--bitrate') {
      opts.bitrate = needValue(i, arg);
      i++;
    } else if (arg === '--codec') {
      opts.codec = needValue(i, arg);
      i++;
    } else if (arg === '--quality') {
      opts.quality = needValue(i, arg);
      i++;
    } else if (arg === '--cache-dir') {
      opts.cacheDir = needValue(i, arg);
      i++;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--info') {
      opts.info = true;
    } else if (arg === '--refresh') {
      opts.refresh = true;
    } else if (arg === '--quiet' || arg === '-q') {
      opts.quiet = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!source) {
      source = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  return { opts, source };
}

function usageText() {
  return [
    'Usage:',
    '  node am.js                         Interactive menu',
    '  node am.js <share-url|xml|zip>    Load and open interactive menu',
    '  node am.js <source> [options]      Batch mode',
    '',
    'Options:',
    '  --out <file>            Render .mp4, or export .xml / .zip package',
    '  --engine <ffmpeg|adb>   MP4 render engine (default: ffmpeg)',
    '  --workers <N|auto>      Parallel frame render workers (default: auto)',
    '  --set <N=path>          Replace media slot N (repeatable)',
    '  --fps <number>          Set project and render FPS',
    '  --res <720p|1080p|4k|WxH|source>',
    '  --bitrate <e.g. 8M>     Set video bitrate',
    '  --codec <avc|hevc>      Set export codec and FFmpeg encoder',
    '  --quality <low|medium|high|CRF number>',
    '  --info                  Print project information (default without --out)',
    '  --json                  Print machine-readable JSON',
    '  --refresh               Bypass cached share download',
    '  --cache-dir <dir>       Override share cache directory',
    '  --quiet                 Suppress render progress on stderr',
    '  --help                  Show this help'
  ].join('\n');
}

function printHumanInfo(info) {
  console.log(`Title: ${info.title || '(untitled)'}`);
  console.log(`Duration: ${info.durationSec.toFixed(3)}s (${info.totalTime} ms), ${info.fps} fps, ~${info.estimatedFrames} frames`);
  console.log(`Canvas: ${info.width}x${info.height} -> export ${info.exportWidth}x${info.exportHeight}`);
  console.log(`Codec/quality: ${info.codec}/${info.quality}${info.bitrate ? `, ${(info.bitrate / 1e6).toFixed(2)} Mbps` : ''}`);
  console.log(`Source: ${info.source}${info.sourcePath ? ` (${info.sourcePath})` : ''}`);
  console.log(`Slots: ${info.slotCount}`);
  for (const s of info.slots) {
    const meta = [s.kind, s.mime, s.width && s.height ? `${s.width}x${s.height}` : null, s.duration ? `${s.duration}ms` : null]
      .filter(Boolean)
      .join(', ');
    console.log(`  ${s.index}. ${s.uri} [${meta}] refs=${s.refs}${s.replaced ? ' (replaced)' : ''}`);
  }
}

async function runCLI(argv) {
  const { opts, source } = parseCliArgs(argv);
  if (opts.help) {
    console.log(usageText());
    return 0;
  }
  if (!source) throw new Error('Missing project source');
  const preset = await AMPreset.load(source, { refresh: opts.refresh, cacheDir: opts.cacheDir });
  if (opts.fps !== undefined) preset.setFPS(opts.fps);
  if (opts.res !== undefined) preset.setResolution(opts.res);
  if (opts.bitrate !== undefined) preset.setBitrate(opts.bitrate);
  if (opts.codec !== undefined) preset.setCodec(opts.codec);
  if (opts.quality !== undefined) preset.setQuality(opts.quality);
  for (const spec of opts.sets) {
    const eq = spec.indexOf('=');
    if (eq <= 0) throw new Error(`Invalid --set "${spec}". Use N=path`);
    const slot = spec.slice(0, eq).trim();
    const file = spec.slice(eq + 1).trim();
    await preset.replaceMedia(slot, file);
  }
  let result = null;
  let action = 'info';
  if (opts.out) {
    const ext = path.extname(opts.out).toLowerCase();
    if (ext === '.xml') {
      result = await preset.exportXML(opts.out);
      action = result.action;
    } else if (ext === '.zip') {
      result = await preset.exportPackage(opts.out);
      action = result.action;
    } else if (ext === '.mp4' || ext === '') {
      let lastPct = -1;
      const onProgress = opts.quiet ? undefined : event => {
        const pct = Math.floor(event.percent / 10) * 10;
        if (pct !== lastPct) {
          lastPct = pct;
          process.stderr.write(`Render ${pct}%${event.stage ? ` (${event.stage})` : ''}\n`);
        }
      };
      result = await preset.renderToMp4(opts.out, {
        engine: opts.engine || 'ffmpeg',
        workers: opts.workers,
        onProgress,
        quiet: opts.quiet
      });
      action = result.action || 'render-mp4';
    } else {
      throw new Error(`Unsupported --out extension: ${ext}`);
    }
  }
  const info = preset.getInfo();
  if (opts.json) {
    console.log(JSON.stringify({ action, info, result }, null, 2));
  } else if (result) {
    if (result.action === 'export-xml') console.log(`Wrote XML: ${result.output} (${result.bytes} bytes)`);
    else if (result.action === 'export-package') console.log(`Wrote package: ${result.output} (${result.bytes} bytes, ${result.manifestEntries} media entries)`);
    else console.log(`Wrote video: ${result.output} (${result.width}x${result.height} @ ${result.fps} fps, ${result.frames} frames, ${(result.bytes / 1048576).toFixed(2)} MiB)`);
  } else {
    printHumanInfo(info);
  }
  return 0;
}

function metadataProjectInfo(preset) {
  const metadata = preset.metadata || {};
  const result = metadata.result || metadata;
  return result.info || metadata.info || {};
}

function firstText(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return '';
}

function templateLinkURL(preset) {
  const link = preset.sceneNode && preset.sceneNode.attrs && preset.sceneNode.attrs.templateLink;
  if (!link) return '';
  const match = String(link).match(/^share\/u\/([^/]+)\/p\/([^/]+)\/projectfiles\.zip$/);
  if (!match) return '';
  return firebaseProjectURL(decodeURIComponent(match[1]), decodeURIComponent(match[2]));
}

function slotAssetName(slot) {
  if (slot.filename) return slot.filename;
  if (slot.sha1) {
    const ext = slot.ext || (slot.mime ? extFromMime(slot.mime) : '');
    return `${slot.sha1}${ext ? `.${ext}` : ''}`;
  }
  const uri = String(slot.uri || '').replace(/^amproj:/, '').replace(/^am:/, '');
  return path.basename(uri) || `media-${slot.index}`;
}

function slotReplacementLabel(slot) {
  if (!slot.replaced) return 'bawaan preset';
  return `diganti -> ${slot.replacedWith || slot.sourcePath || slot.uri}`;
}

function thumbnailURLFromMetadata(preset) {
  const metadata = metadataProjectInfo(preset);
  return firstText(
    metadata.medThumbUrl,
    metadata.largeThumbUrl,
    metadata.smallThumbUrl,
    metadata.tinyThumbUrl
  );
}

function metadataMediaURL(preset, slot) {
  const names = [slot.filename, slot.sha1, slot.url, slotAssetName(slot)]
    .filter(Boolean)
    .map(value => String(value).toLowerCase());
  let found = '';
  const visit = value => {
    if (found || value === null || value === undefined) return;
    if (typeof value === 'string') {
      if (!/^https?:\/\//i.test(value) || /thumb-(tiny|small|med|large)\./i.test(value)) return;
      let decoded = value.toLowerCase();
      try {
        decoded = decodeURIComponent(value).toLowerCase();
      } catch (_) {
      }
      if (names.some(name => name.length >= 6 && decoded.includes(name))) found = value;
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
      return;
    }
    if (typeof value === 'object') {
      const fields = [value.filename, value.name, value.hash, value.sha1, value.id]
        .filter(Boolean)
        .map(entry => String(entry).toLowerCase());
      const url = firstText(value.url, value.uri, value.downloadUrl, value.downloadURL);
      if (url && /^https?:\/\//i.test(url) && fields.some(field => names.includes(field))) {
        found = url;
        return;
      }
      for (const entry of Object.values(value)) visit(entry);
    }
  };
  visit(preset.metadata);
  return found;
}

async function materializedMediaURL(preset, slot, options = {}) {
  const uri = String(slot.uri || '');
  if (!uri) return '';
  if (/^(https?:\/\/|file:\/\/|content:\/\/|data:)/i.test(uri)) return uri;
  const bytes = preset.getSlotBytes(slot);
  if (!bytes || !bytes.length || options.materialize === false) return uri;
  try {
    const baseDir = preset.cacheDir || path.join(os.homedir(), '.cache', 'am-preset', '_assets');
    const assetDir = path.join(baseDir, 'assets');
    await fs.promises.mkdir(assetDir, { recursive: true });
    const name = sanitizeFilename(slotAssetName(slot), `media-${slot.index}`);
    const target = path.join(assetDir, name);
    if (!fs.existsSync(target) || fs.statSync(target).size !== bytes.length) {
      await fs.promises.writeFile(target, bytes);
    }
    slot.materializedPath = target;
    return pathToFileURL(target).href;
  } catch (_) {
    return uri;
  }
}

async function mediaURLForSlot(preset, slot, options = {}) {
  const localURL = await materializedMediaURL(preset, slot, options);
  const directURL = metadataMediaURL(preset, slot);
  const uri = String(slot.uri || '');
  if (slot.replaced && slot.replacedWith) {
    const replacement = String(slot.replacedWith);
    if (/^(https?:\/\/|file:\/\/|content:\/\/|data:)/i.test(replacement)) return replacement;
    if (path.isAbsolute(replacement)) return pathToFileURL(replacement).href;
  }
  if (directURL) return directURL;
  if (/^https?:\/\//i.test(uri)) return uri;
  if ((slot.kind || 'image') === 'image') {
    const thumbnail = thumbnailURLFromMetadata(preset);
    if (thumbnail) return thumbnail;
  }
  if (/^(file:\/\/|content:\/\/|data:)/i.test(uri)) return uri;
  if (/^file:\/\//i.test(localURL)) return localURL;
  const packageURL = preset.uid && preset.pid
    ? firebaseProjectURL(preset.uid, preset.pid)
    : templateLinkURL(preset);
  return packageURL || localURL || uri;
}

async function localMediaURLForSlot(preset, slot, options = {}) {
  return materializedMediaURL(preset, slot, options);
}

async function buildPresetInfo(preset, options = {}) {
  const metadata = metadataProjectInfo(preset);
  const attrs = preset.sceneNode.attrs || {};
  const width = parseNumber(attrs.width, 1080);
  const height = parseNumber(attrs.height, 1920);
  const fps = parseNumber(attrs.fps, 30);
  const durationMs = parseNumber(attrs.totalTime, 0);
  const author = firstText(
    metadata.author,
    metadata.creator,
    metadata.ownerName,
    metadata.owner,
    metadata.username,
    metadata.displayName,
    attrs.author,
    attrs.creator,
    attrs.username
  );
  const uid = preset.uid || firstText(metadata.uid, metadata.ownerUid);
  const thumbnailURL = thumbnailURLFromMetadata(preset);
  const slots = [];
  for (const slot of preset.slots) {
    const bytes = preset.getSlotBytes(slot);
    const url = await mediaURLForSlot(preset, slot, options);
    const localURL = await localMediaURLForSlot(preset, slot, options);
    slots.push({
      index: slot.index,
      label: `Media ${slot.index}`,
      kind: slot.kind || 'image',
      name: slotAssetName(slot),
      hash: slot.sha1 || '',
      url,
      localURL,
      ref: slot.uri || '',
      mime: slot.mime || '',
      width: slot.width || 0,
      height: slot.height || 0,
      duration: slot.duration || 0,
      refs: slot.refs.length,
      filled: Boolean(bytes && bytes.length),
      replaced: Boolean(slot.replaced),
      status: slotReplacementLabel(slot),
      replacement: slot.replacedWith || '',
      source: slot.source
    });
  }
  const packageURL = preset.uid && preset.pid
    ? firebaseProjectURL(preset.uid, preset.pid)
    : templateLinkURL(preset);
  return {
    title: firstText(attrs.title, metadata.title),
    author: author || (uid ? `UID ${uid}` : 'Tidak diketahui'),
    creatorUID: uid || '',
    width,
    height,
    fps,
    durationMs,
    durationSec: durationMs / 1000,
    totalSlots: slots.length,
    filledSlots: slots.filter(slot => slot.filled).length,
    slots,
    thumbnailURL,
    source: preset.source,
    sourceURL: preset.sourceURL || '',
    sourcePath: preset.sourcePath || '',
    xmlName: preset.xmlName || '',
    cachePath: preset.cachePath || '',
    packageURL
  };
}

function formatDuration(ms) {
  const seconds = Number(ms || 0) / 1000;
  if (seconds >= 60) {
    const minutes = Math.floor(seconds / 60);
    return `${minutes}m ${(seconds - minutes * 60).toFixed(1)}s`;
  }
  return `${seconds.toFixed(1)}s`;
}

function printPresetInfo(info, full = false) {
  console.log('\n=== INFO PRESET ALIGHT MOTION ===');
  console.log(`Judul     : ${info.title || '(tanpa judul)'}`);
  console.log(`Author    : ${info.author || 'Tidak diketahui'}`);
  console.log(`Resolusi  : ${info.width}x${info.height} | FPS: ${info.fps} | Durasi: ${formatDuration(info.durationMs)}`);
  console.log(`Slot Media: ${info.filledSlots}/${info.totalSlots} terisi`);
  console.log('\n--- DAFTAR MEDIA & URL ---');
  if (!info.slots.length) {
    console.log('(tidak ada slot media)');
  } else {
    for (const slot of info.slots) {
      console.log(`Media ${slot.index} [${slot.kind}] : ${slot.name} (${slot.status})`);
      console.log(`  └─ URL: ${slot.url || '(tidak tersedia)'}`);
      if (full) {
        console.log(`  └─ Ref: ${slot.ref || '(kosong)'}`);
        if (slot.localURL && slot.localURL !== slot.url) console.log(`  └─ Aset lokal: ${slot.localURL}`);
        if (slot.hash) console.log(`  └─ Hash: ${slot.hash}`);
        if (slot.width && slot.height) console.log(`  └─ Ukuran: ${slot.width}x${slot.height}`);
        if (slot.duration) console.log(`  └─ Durasi media: ${formatDuration(slot.duration)}`);
      }
    }
  }
  if (full) {
    console.log('\n--- SUMBER PRESET ---');
    console.log(`Asal      : ${info.source || '-'}`);
    if (info.sourcePath) console.log(`File      : ${info.sourcePath}`);
    if (info.sourceURL) console.log(`Share URL : ${info.sourceURL}`);
    if (info.packageURL) console.log(`Paket URL : ${info.packageURL}`);
    if (info.thumbnailURL) console.log(`Thumbnail : ${info.thumbnailURL}`);
  }
}

function defaultOutputPath(title) {
  const base = sanitizeFilename(title, 'preset').replace(/\s+/g, '_');
  return `./output/${base || 'preset'}.mp4`;
}

function defaultExportSettings(info) {
  return {
    resolution: '720p',
    fps: info.fps || 60,
    bitrate: '8M',
    codec: 'avc',
    quality: 'medium',
    outputPath: defaultOutputPath(info.title)
  };
}

function printExportSettings(settings) {
  console.log('\n--- PENGATURAN EXPORT AKTIF ---');
  console.log(`Resolusi/FPS : ${settings.resolution} / ${settings.fps} fps`);
  console.log(`Bitrate      : ${settings.bitrate || 'auto'}`);
  console.log(`Output       : ${settings.outputPath}`);
}

function readPrompt(rl) {
  return async message => {
    try {
      return await rl.question(message);
    } catch (error) {
      if (error && (error.name === 'AbortError' || error.code === 'ERR_USE_AFTER_CLOSE')) return null;
      throw error;
    }
  };
}

function parseMediaIndex(value, preset) {
  const text = String(value || '').trim();
  const match = text.match(/^(?:media\s*)?(\d+)$/i);
  if (!match) return null;
  const index = Number(match[1]);
  return preset.slots.find(slot => slot.index === index) || null;
}

async function refreshInteractiveInfo(state) {
  state.info = await state.preset.getPresetInfo();
  return state.info;
}

async function configureExport(state, ask) {
  const settings = state.exportSettings;
  console.log('\n--- ATUR EXPORT ---');
  console.log('Resolusi & FPS:');
  console.log('  1. 720p 60fps');
  console.log('  2. 1080p 60fps');
  console.log('  3. 1080p 30fps');
  console.log('  4. Custom');
  console.log('  0. Batal');
  const resolutionChoice = await ask('Pilih [0-4]: ');
  if (resolutionChoice === null) return;
  const rc = String(resolutionChoice).trim();
  if (rc === '0' || rc === '') return;
  if (rc === '1') {
    settings.resolution = '720p';
    settings.fps = 60;
  } else if (rc === '2') {
    settings.resolution = '1080p';
    settings.fps = 60;
  } else if (rc === '3') {
    settings.resolution = '1080p';
    settings.fps = 30;
  } else if (rc === '4') {
    const resolutionInput = await ask(`Resolusi (720p/1080p/WxH) [${settings.resolution}]: `);
    if (resolutionInput === null) return;
    if (String(resolutionInput).trim()) settings.resolution = String(resolutionInput).trim();
    const fpsInput = await ask(`FPS [${settings.fps}]: `);
    if (fpsInput === null) return;
    if (String(fpsInput).trim()) {
      const fps = Number(String(fpsInput).trim());
      if (!Number.isFinite(fps) || fps <= 0 || fps > 240) {
        console.log('FPS tidak valid. Pengaturan export tidak diubah.');
        return;
      }
      settings.fps = fps;
    }
  } else {
    console.log('Pilihan tidak dikenal. Pengaturan export tidak diubah.');
    return;
  }
  try {
    parseResolution(settings.resolution, state.info.width, state.info.height);
  } catch (error) {
    console.log(`Resolusi tidak valid: ${error.message}`);
    return;
  }
  console.log('\nBitrate:');
  console.log('  1. 8M (standar)');
  console.log('  2. 12M (tinggi/HD mulus)');
  console.log('  3. Custom');
  console.log('  0. Batal');
  const bitrateChoice = await ask('Pilih [0-3]: ');
  if (bitrateChoice === null) return;
  const bc = String(bitrateChoice).trim();
  if (bc === '0' || bc === '') return;
  if (bc === '1') settings.bitrate = '8M';
  else if (bc === '2') settings.bitrate = '12M';
  else if (bc === '3') {
    const bitrateInput = await ask(`Bitrate [${settings.bitrate}]: `);
    if (bitrateInput === null) return;
    if (String(bitrateInput).trim()) {
      try {
        parseBitrate(String(bitrateInput).trim());
        settings.bitrate = String(bitrateInput).trim();
      } catch (error) {
        console.log(`Bitrate tidak valid: ${error.message}`);
        return;
      }
    }
  } else {
    console.log('Pilihan tidak dikenal. Pengaturan bitrate tidak diubah.');
    return;
  }
  const outputInput = await ask(`Output MP4 [${settings.outputPath}]: `);
  if (outputInput === null) return;
  const output = String(outputInput).trim();
  if (output) {
    settings.outputPath = /\.mp4$/i.test(output) ? output : `${output}.mp4`;
  }
  console.log('\nPengaturan export diperbarui.');
  printExportSettings(settings);
}

async function replaceMediaInteractive(state, ask) {
  const slots = state.preset.slots;
  if (!slots.length) {
    console.log('\nTidak ada slot media pada preset ini.');
    return;
  }
  console.log('\n--- GANTI MEDIA ---');
  for (const slot of slots) {
    console.log(`${slot.index}. Media ${slot.index} [${slot.kind}] - ${slotAssetName(slot)} (${slotReplacementLabel(slot)})`);
  }
  let selected = null;
  while (!selected) {
    const input = await ask('Pilih nomor media (0 batal): ');
    if (input === null) return;
    const text = String(input).trim();
    if (text === '0' || text === '') return;
    selected = parseMediaIndex(text, state.preset);
    if (!selected) console.log('Nomor media tidak valid.');
  }
  const source = await ask(`Path file atau URL pengganti untuk Media ${selected.index}: `);
  if (source === null) return;
  const replacement = String(source).trim().replace(/^(['"])(.*)\1$/, '$2');
  if (!replacement) {
    console.log('Penggantian dibatalkan.');
    return;
  }
  console.log(`Mengganti Media ${selected.index}...`);
  try {
    await state.preset.replaceMedia(selected.index, replacement);
    await refreshInteractiveInfo(state);
    printPresetInfo(state.info);
  } catch (error) {
    console.log(`Gagal mengganti media: ${error.message}`);
  }
}

function createProgressPrinter() {
  let lastPercent = -1;
  return event => {
    if (!event || event.stage === 'prepare') return;
    const percent = Math.max(0, Math.min(100, Math.round(event.percent || 0)));
    const frame = Number(event.frame || 0);
    const frames = Number(event.frames || 0);
    if (process.stderr.isTTY) {
      const width = 20;
      const filled = Math.round((percent / 100) * width);
      const bar = `${'='.repeat(filled)}${filled < width ? '>' : ''}${' '.repeat(Math.max(0, width - filled - 1))}`;
      const line = `Render [${bar}] frame ${frame}/${frames} - ${percent}%`;
      process.stderr.write(`\r${line.padEnd(90)}`);
      if (event.stage === 'done') process.stderr.write('\n');
    } else if (event.stage === 'done' || percent >= lastPercent + 10) {
      process.stderr.write(`Render frame ${frame}/${frames} - ${percent}%\n`);
      lastPercent = percent;
    }
  };
}

async function renderInteractive(state) {
  const settings = state.exportSettings;
  try {
    state.preset.setResolution(settings.resolution);
    state.preset.setFPS(settings.fps);
    if (settings.bitrate) state.preset.setBitrate(settings.bitrate);
    state.preset.setCodec(settings.codec || 'avc');
    state.preset.setQuality(settings.quality || 'medium');
    const output = path.resolve(settings.outputPath);
    console.log(`\nMulai render: ${output}`);
    console.log(`Konfigurasi: ${settings.resolution} @ ${settings.fps} fps, bitrate ${settings.bitrate || 'auto'}`);
    const result = await state.preset.renderToMp4(output, {
      engine: 'ffmpeg',
      onProgress: createProgressPrinter(),
      codec: settings.codec,
      quality: settings.quality
    });
    const size = result.bytes / 1048576;
    console.log('\nRender selesai.');
    console.log(`File        : ${result.output}`);
    console.log(`Resolusi    : ${result.width}x${result.height}`);
    console.log(`FPS / Frame : ${result.fps} fps / ${result.frames} frame`);
    console.log(`Ukuran      : ${size.toFixed(2)} MiB`);
  } catch (error) {
    console.log(`\nRender gagal: ${error.message}`);
  }
}

async function loadInteractivePreset(state, source, options = {}, ask = null) {
  const normalized = String(source || '').trim().replace(/^(['"])(.*)\1$/, '$2');
  if (!normalized) return false;
  console.log(`Memuat preset: ${normalized}`);
  try {
    const preset = await AMPreset.load(normalized, {
      refresh: options.refresh,
      cacheDir: options.cacheDir
    });
    state.preset = preset;
    state.source = normalized;
    state.info = await preset.getPresetInfo();
    state.exportSettings = defaultExportSettings(state.info);
    printPresetInfo(state.info);
    printExportSettings(state.exportSettings);
    return true;
  } catch (error) {
    console.log(`Gagal memuat preset: ${error.message}`);
    if (ask) {
      const retry = await ask('Muat sumber lain? (y/n): ');
      if (retry !== null && /^y(es)?$/i.test(String(retry).trim())) return 'retry';
    }
    return false;
  }
}

async function runInteractive(initialSource, options = {}) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = readPrompt(rl);
  const state = {
    preset: null,
    source: initialSource || '',
    info: null,
    exportSettings: null
  };
  try {
    console.log('=== ALIGHT MOTION PRESET CLI ===');
    let loaded = false;
    if (state.source) loaded = (await loadInteractivePreset(state, state.source, options, ask)) === true;
    while (!loaded) {
      const sourceInput = await ask('Masukkan URL share Alight Motion atau path file .xml/.zip: ');
      if (sourceInput === null) return 0;
      const source = String(sourceInput).trim().replace(/^(['"])(.*)\1$/, '$2');
      if (!source) continue;
      loaded = Boolean(await loadInteractivePreset(state, source, options, ask));
    }
    while (true) {
      console.log('\n=== MENU UTAMA ===');
      console.log('1. Ganti Media (Media 1, Media 2, ...)');
      console.log('2. Atur Export (FPS, Resolusi, Bitrate, Nama File MP4)');
      console.log('3. Lihat Detail Info Preset & Semua URL Media');
      console.log('4. Export & Render ke MP4 Sekarang');
      console.log('5. Muat URL Preset / XML Baru');
      console.log('0. Keluar');
      const choiceInput = await ask('Pilih menu [0-5]: ');
      if (choiceInput === null) break;
      const choice = String(choiceInput).trim();
      if (choice === '0') break;
      if (choice === '1') {
        await replaceMediaInteractive(state, ask);
      } else if (choice === '2') {
        await configureExport(state, ask);
      } else if (choice === '3') {
        await refreshInteractiveInfo(state);
        printPresetInfo(state.info, true);
        printExportSettings(state.exportSettings);
      } else if (choice === '4') {
        await renderInteractive(state);
      } else if (choice === '5') {
        const sourceInput = await ask('URL share / path file .xml atau .zip baru: ');
        if (sourceInput === null) break;
        const source = String(sourceInput).trim().replace(/^(['"])(.*)\1$/, '$2');
        if (!source) {
          console.log('Tidak ada sumber baru.');
          continue;
        }
        console.log(`Memuat preset baru: ${source}`);
        try {
          const preset = await AMPreset.load(source, { cacheDir: options.cacheDir });
          state.preset = preset;
          state.source = source;
          state.info = await preset.getPresetInfo();
          state.exportSettings = defaultExportSettings(state.info);
          printPresetInfo(state.info);
          printExportSettings(state.exportSettings);
        } catch (error) {
          console.log(`Gagal memuat preset baru: ${error.message}`);
        }
      } else {
        console.log('Pilihan tidak valid.');
      }
    }
    return 0;
  } finally {
    rl.close();
  }
}

AMPreset.AMPreset = AMPreset;
AMPreset.parseShareURL = parseShareURL;
AMPreset.firebaseProjectURL = firebaseProjectURL;
AMPreset.parseDocument = parseDocument;
AMPreset.serializeNode = serializeNode;
AMPreset.parseEasing = parseEasingString;
AMPreset.parseNumber = parseNumber;
AMPreset.parseVec = parseVec;
AMPreset.parseColor = parseColor;
AMPreset.normalizeCodec = normalizeCodec;
AMPreset.normalizeQuality = normalizeQuality;
AMPreset.parseBitrate = parseBitrate;
AMPreset.parseResolution = parseResolution;
AMPreset.readZip = readZip;
AMPreset.buildZip = buildZip;
AMPreset.sha1Hex = sha1Hex;
AMPreset.runCLI = runCLI;
AMPreset.runInteractive = runInteractive;
AMPreset.buildPresetInfo = buildPresetInfo;
AMPreset.printPresetInfo = printPresetInfo;
AMPreset.usageText = usageText;

module.exports = AMPreset;

if (require.main === module) {
  const args = process.argv.slice(2);
  const batch = args.some(arg => arg.startsWith('-')) || args.length > 1;
  const task = batch ? runCLI(args) : runInteractive(args[0] || null);
  task
    .then(code => {
      process.exitCode = code || 0;
    })
    .catch(err => {
      console.error(`Error: ${err && err.message ? err.message : err}`);
      if (process.env.AM_DEBUG && err && err.stack) console.error(err.stack);
      process.exitCode = 1;
    });
}
