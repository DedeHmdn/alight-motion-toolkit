#!/usr/bin/env node
const path = require('path');
const AMPreset = require('./am.js');
const renderer = require('./renderer.js');

function usage() {
  return [
    'Usage:',
    '  node render.js <share-url|xml|zip> --out frame.png --time 1.5s [options]',
    '  node render.js <share-url|xml|zip> --out video.mp4 [options]',
    '',
    'Options:',
    '  --out <file>            Output .png or .mp4',
    '  --time <ms|s|mm:ss>     Frame time for PNG (default: 0)',
    '  --fps <number>          Render FPS',
    '  --res <720p|1080p|WxH|source>',
    '  --bitrate <e.g. 8M>',
    '  --codec <avc|hevc>',
    '  --quality <low|medium|high|CRF>',
    '  --engine <ffmpeg|adb>',
    '  --workers <N|auto>     Parallel frame render workers (default: auto)',
    '  --set <N=path|url>      Replace media slot N (repeatable)',
    '  --cache-dir <dir>',
    '  --refresh',
    '  --json',
    '  --help'
  ].join('\n');
}

function parseTime(value) {
  const text = String(value ?? '').trim();
  if (!text) return 0;
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
  const clock = text.match(/^(?:(\d+):)?(\d+(?:\.\d+)?)$/);
  if (clock) return (Number(clock[1] || 0) * 60 + Number(clock[2])) * 1000;
  const seconds = text.match(/^(\d+(?:\.\d+)?)s$/i);
  if (seconds) return Number(seconds[1]) * 1000;
  throw new Error(`Invalid time "${value}". Use milliseconds, 1.5s, or mm:ss`);
}

function parseArgs(argv) {
  const opts = { sets: [] };
  let source = null;
  const value = (i, flag) => {
    if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') {
      opts.out = value(i++, arg);
      opts.outSet = true;
    }
    else if (arg === '--time') opts.time = value(i++, arg);
    else if (arg === '--fps') opts.fps = value(i++, arg);
    else if (arg === '--res') opts.res = value(i++, arg);
    else if (arg === '--bitrate') opts.bitrate = value(i++, arg);
    else if (arg === '--codec') opts.codec = value(i++, arg);
    else if (arg === '--quality') opts.quality = value(i++, arg);
    else if (arg === '--engine') opts.engine = value(i++, arg);
    else if (arg === '--workers') opts.workers = value(i++, arg);
    else if (arg === '--set') opts.sets.push(value(i++, arg));
    else if (arg === '--cache-dir') opts.cacheDir = value(i++, arg);
    else if (arg === '--refresh') opts.refresh = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    else if (!source) source = arg;
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  if (opts.help) return { opts, source };
  if (!source) throw new Error('Missing project source');
  if (!opts.out) opts.out = opts.time !== undefined ? './render.png' : './render.mp4';
  return { opts, source };
}

function defaultPngPath(title, timeMs) {
  const base = String(title || 'preset').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '') || 'preset';
  return path.join('.', `${base}-${Math.round(timeMs)}ms.png`);
}

async function main() {
  const { opts, source } = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(usage());
    return 0;
  }
  const preset = await AMPreset.load(source, { refresh: opts.refresh, cacheDir: opts.cacheDir });
  if (opts.fps !== undefined) preset.setFPS(opts.fps);
  if (opts.res !== undefined) preset.setResolution(opts.res);
  if (opts.bitrate !== undefined) preset.setBitrate(opts.bitrate);
  if (opts.codec !== undefined) preset.setCodec(opts.codec);
  if (opts.quality !== undefined) preset.setQuality(opts.quality);
  for (const spec of opts.sets) {
    const eq = spec.indexOf('=');
    if (eq <= 0) throw new Error(`Invalid --set "${spec}". Use N=path`);
    await preset.replaceMedia(spec.slice(0, eq).trim(), spec.slice(eq + 1).trim());
  }
  const ext = path.extname(opts.out).toLowerCase();
  let result;
  if (ext === '.png') {
    const timeMs = parseTime(opts.time);
    if (!opts.outSet) opts.out = defaultPngPath(preset.sceneNode.attrs.title, timeMs);
    result = await renderer.renderPresetToPng(preset, opts.out, timeMs);
  } else if (ext === '.mp4' || ext === '') {
    if (!/\.mp4$/i.test(opts.out)) opts.out = `${opts.out}.mp4`;
    result = await preset.renderToMp4(opts.out, {
      engine: opts.engine || 'ffmpeg',
      bitrate: opts.bitrate,
      codec: opts.codec,
      quality: opts.quality,
      workers: opts.workers
    });
  } else {
    throw new Error(`Unsupported output extension: ${ext}`);
  }
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.width && result.fps) {
    console.log(`Wrote video: ${result.output} (${result.width}x${result.height} @ ${result.fps} fps, ${result.frames} frames, ${(result.bytes / 1048576).toFixed(2)} MiB)`);
  } else {
    console.log(`Wrote PNG: ${result.output} (${result.width}x${result.height}, ${result.timeMs} ms, ${result.bytes} bytes)`);
  }
  return 0;
}

if (require.main === module) {
  main()
    .then(code => {
      process.exitCode = code || 0;
    })
    .catch(error => {
      console.error(`Error: ${error && error.message ? error.message : error}`);
      if (process.env.AM_DEBUG && error && error.stack) console.error(error.stack);
      process.exitCode = 1;
    });
}

module.exports = { main, parseArgs, parseTime };
