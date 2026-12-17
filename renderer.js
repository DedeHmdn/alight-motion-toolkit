const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const AMPreset = require('./am.js');

let canvasLib = null;
let fontsRegistered = false;

function loadCanvas() {
  if (!canvasLib) canvasLib = require('@napi-rs/canvas');
  return canvasLib;
}

function registerFonts() {
  if (fontsRegistered) return;
  fontsRegistered = true;
  try {
    const { GlobalFonts } = loadCanvas();
    const candidates = [
      path.join(__dirname, 'am-lib', 'fonts', 'Roboto-Black.ttf'),
      path.join(__dirname, 'fonts', 'Roboto-Black.ttf')
    ];
    for (const file of candidates) {
      if (fs.existsSync(file)) {
        GlobalFonts.registerFromPath(file, 'AMRobotoBlack');
        GlobalFonts.registerFromPath(file, 'AMRoboto');
        break;
      }
    }
  } catch (_) {
    fontsRegistered = true;
  }
}

function childrenOf(node, tag) {
  if (!node || !node.children) return [];
  return node.children.filter(c => c.tag && (!tag || c.tag === tag));
}

function firstChild(node, tag) {
  return childrenOf(node, tag)[0] || null;
}

function textOf(node) {
  if (!node || !node.children) return '';
  return node.children.filter(c => c.text !== undefined).map(c => c.text).join('');
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function typeKind(type) {
  const value = String(type || 'float');
  if (value === 'bool') return 'bool';
  if (value === 'color') return 'color';
  if (value === 'vec2' || value === 'vec3' || value === 'vec4') return value;
  if (value === 'string') return 'string';
  return 'float';
}

function defaultKind(kind) {
  if (kind === 'bool') return false;
  if (kind === 'color') return [0, 0, 0, 1];
  if (kind === 'vec2') return [0, 0];
  if (kind === 'vec3') return [0, 0, 0];
  if (kind === 'vec4') return [0, 0, 0, 0];
  if (kind === 'string') return '';
  return 0;
}

function parseKind(value, kind, fallback) {
  if (kind === 'bool') {
    if (typeof value === 'boolean') return value;
    return String(value ?? '').trim().toLowerCase() === 'true';
  }
  if (kind === 'string') return value === undefined || value === null ? fallback : String(value);
  if (kind === 'color') return AMPreset.parseColor(value, fallback || [0, 0, 0, 1]);
  if (kind === 'vec2') return AMPreset.parseVec(value, 2, fallback || [0, 0]);
  if (kind === 'vec3') return AMPreset.parseVec(value, 3, fallback || [0, 0, 0]);
  if (kind === 'vec4') return AMPreset.parseVec(value, 4, fallback || [0, 0, 0, 0]);
  return AMPreset.parseNumber(value, typeof fallback === 'number' ? fallback : 0);
}

function cloneValue(value) {
  return Array.isArray(value) ? value.slice() : value;
}

function staticKeyable(value, kind) {
  return { value: cloneValue(value), kfs: [], kind };
}

function parseKeyable(node, kind, fallback) {
  const initial = cloneValue(fallback);
  if (!node) return staticKeyable(initial, kind);
  const kfs = childrenOf(node, 'kf').map(kf => ({
    t: AMPreset.parseNumber(kf.attrs.t, 0),
    value: parseKind(kf.attrs.v, kind, initial),
    easing: AMPreset.parseEasing(kf.attrs.e)
  }));
  kfs.sort((a, b) => a.t - b.t);
  const value = node.attrs && node.attrs.value !== undefined
    ? parseKind(node.attrs.value, kind, initial)
    : initial;
  return { value, kfs, kind };
}

function parseTransform(node) {
  const transform = firstChild(node, 'transform');
  const attrs = transform ? transform.attrs : {};
  const pick = (tag, kind, fallback) => {
    const child = firstChild(transform, tag);
    if (child) return parseKeyable(child, kind, fallback);
    if (attrs[tag] !== undefined) return staticKeyable(parseKind(attrs[tag], kind, fallback), kind);
    return staticKeyable(fallback, kind);
  };
  return {
    location: pick('location', 'vec3', [0, 0, 0]),
    scale: pick('scale', 'vec2', [1, 1]),
    rotation: pick('rotation', 'float', 0),
    opacity: pick('opacity', 'float', 1),
    pivot: pick('pivot', 'vec2', [0, 0]),
    skew: pick('skew', 'vec2', [0, 0]),
    orientation: AMPreset.parseNumber(attrs.orientation, 0),
    size: AMPreset.parseNumber(attrs.size, 1)
  };
}

function parsePropertyMap(node) {
  const map = new Map();
  for (const property of childrenOf(node, 'property')) {
    const name = property.attrs && property.attrs.name;
    if (!name) continue;
    const kind = typeKind(property.attrs.type);
    map.set(name, {
      kind,
      keyable: parseKeyable(property, kind, defaultKind(kind))
    });
  }
  return map;
}

function interpolateValue(before, after, t) {
  if (typeof before === 'number') return before + (after - before) * t;
  if (Array.isArray(before)) {
    return before.map((value, index) => value + ((after[index] ?? value) - value) * t);
  }
  return t < 0.5 ? before : after;
}

function cubicAt(t, a, b) {
  const inv = 1 - t;
  return 3 * inv * inv * t * a + 3 * inv * t * t * b + t * t * t;
}

function solveCubicBezier(x1, y1, x2, y2, x) {
  let lo = 0;
  let hi = 1;
  let t = clamp(x, 0, 1);
  for (let i = 0; i < 28; i++) {
    const value = cubicAt(t, x1, x2);
    if (Math.abs(value - x) < 1e-6) return cubicAt(t, y1, y2);
    if (value < x) lo = t;
    else hi = t;
    t = (lo + hi) / 2;
  }
  return cubicAt(t, y1, y2);
}

function basicElasticEase(t, stepLength, decay) {
  const step = Math.max(stepLength, 0.01);
  const base = Math.max(t, 0.005);
  const cosine = Math.cos((3.14159 * t) / step);
  return cosine * Math.abs(Math.pow(1 - base, decay * decay * 15 + 1));
}

function applyEasing(easing, t) {
  const value = clamp(t, -1, 2);
  const type = easing && easing.type ? easing.type : 'linear';
  if (type === 'cubic') {
    const p = easing.p || [0.42, 0, 0.58, 1];
    return solveCubicBezier(p[0], p[1], p[2], p[3], value);
  }
  if (type === 'elastic') {
    const p = easing.p || [0.25, 1, 0.5, 1];
    const stepLength = p[0];
    const decay = p[2];
    const magnitude = p[3];
    const step = Math.max(stepLength, 0.01);
    if (value >= stepLength) return 1 - basicElasticEase(value, stepLength, decay) * magnitude;
    const edge = 1 - basicElasticEase(stepLength, stepLength, decay) * magnitude;
    const start = ((1 - Math.cos((3.14159 * value) / step)) / 2) * edge;
    const end = 1 - basicElasticEase(value, stepLength, decay) * magnitude;
    const blend = Math.pow(value / step, 3);
    return start + (end - start) * blend;
  }
  if (type === 'reverse') {
    return 1 - applyEasing(easing.inner || { type: 'linear' }, 1 - value);
  }
  if (type === 'step') {
    const p = easing.p || [1, 0];
    const steps = Math.max(1, Math.round(p[0]));
    return Math.floor(clamp(value, 0, 0.999999) * steps) / steps;
  }
  if (type === 'bounce') {
    const p = easing.p || [1, 1];
    const n = Math.max(1, p[0]);
    const amount = p[1];
    const x = clamp(value, 0, 1);
    return Math.abs(Math.sin(x * Math.PI * n * 0.5)) * amount + x * (1 - amount);
  }
  return value;
}

function keyableValue(keyable, t) {
  if (!keyable) return undefined;
  const kfs = keyable.kfs;
  if (!kfs || !kfs.length) return cloneValue(keyable.value);
  let before = null;
  let after = null;
  for (const kf of kfs) {
    if (kf.t <= t && (!before || kf.t > before.t)) before = kf;
  }
  for (const kf of kfs) {
    if (kf.t >= t && (!after || kf.t < after.t)) after = kf;
  }
  if (before && after) {
    if (before === after || after.t === before.t) return cloneValue(before.value);
    const u = (t - before.t) / (after.t - before.t);
    return interpolateValue(before.value, after.value, applyEasing(after.easing, u));
  }
  if (before) return cloneValue(before.value);
  if (after) return cloneValue(after.value);
  return cloneValue(keyable.value);
}

function fractionalTime(element, timeMs) {
  const duration = element.endTime - element.startTime;
  if (!duration) return 0;
  return (timeMs - element.startTime) / duration;
}

function isActive(element, timeMs) {
  if (element.hidden) return false;
  if (element.endTime < element.startTime) return false;
  return timeMs >= element.startTime - 0.001 && timeMs <= element.endTime + 0.001;
}

function parseGradient(node) {
  const a = node && node.attrs ? node.attrs : {};
  return {
    type: a.type || 'linear',
    startColor: AMPreset.parseColor(a.startColor, [0, 0, 0, 1]),
    endColor: AMPreset.parseColor(a.endColor, [1, 1, 1, 1]),
    start: AMPreset.parseVec(a.start, 2, [0, 0]),
    end: AMPreset.parseVec(a.end, 2, [1, 1])
  };
}

function parseEffects(node) {
  const effects = [];
  for (const effect of childrenOf(node, 'effect')) {
    const id = effect.attrs && effect.attrs.id;
    if (!id) continue;
    const params = new Map();
    for (const property of childrenOf(effect, 'property')) {
      const name = property.attrs && property.attrs.name;
      if (!name) continue;
      const kind = typeKind(property.attrs.type);
      params.set(name, parseKeyable(property, kind, defaultKind(kind)));
    }
    effects.push({
      id,
      params,
      hidden: String(effect.attrs && effect.attrs.hidden || '').toLowerCase() === 'true'
    });
  }
  return effects;
}

function effectInstances(element, shortId) {
  const id = shortId.startsWith('com.') ? shortId : `com.alightcreative.effects.${shortId}`;
  return (element.effects || []).filter(effect => !effect.hidden && effect.id === id);
}

function effectParam(effect, name, t, fallback) {
  const keyable = effect.params && effect.params.get(name);
  if (!keyable) return cloneValue(fallback);
  const value = keyableValue(keyable, t);
  if (value === undefined) return cloneValue(fallback);
  return value;
}

function parseText(node) {
  const a = node.attrs;
  return {
    content: textOf(firstChild(node, 'content')),
    size: AMPreset.parseNumber(a.size, 72),
    wrapWidth: AMPreset.parseNumber(a.wrapWidth, 0),
    align: a.align || 'center',
    font: a.font || '',
    lineHeight: AMPreset.parseNumber(a.lineHeight, 0)
  };
}

function buildElement(node, scene) {
  const a = node.attrs;
  const properties = parsePropertyMap(node);
  const sizeProperty = properties.get('size');
  const size = sizeProperty
    ? sizeProperty.keyable
    : staticKeyable([50, 50], 'vec2');
  const radiusProperty = properties.get('cornerRadius');
  const effectList = parseEffects(node);
  const fillColorNode = firstChild(node, 'fillColor');
  const fillColor = fillColorNode
    ? parseKeyable(fillColorNode, 'color', [1, 1, 1, 1])
    : staticKeyable([1, 1, 1, 1], 'color');
  const element = {
    tag: node.tag,
    node,
    attrs: a,
    id: a.id ? String(a.id) : '',
    label: a.label || '',
    parent: a.parent ? String(a.parent) : '',
    startTime: AMPreset.parseNumber(a.startTime, 0),
    endTime: AMPreset.parseNumber(a.endTime, scene.totalTime),
    hidden: String(a.hidden || '').toLowerCase() === 'true',
    transform: parseTransform(node),
    size,
    cornerRadius: radiusProperty ? radiusProperty.keyable : staticKeyable(0, 'float'),
    fillType: a.fillType || 'color',
    fillImage: a.fillImage || '',
    fillVideo: a.fillVideo || '',
    mediaFillMode: a.mediaFillMode || 'fill',
    blending: a.blending || 'normal',
    shapeType: a.s || '.rect',
    fillColor,
    gradient: parseGradient(firstChild(node, 'gradient')),
    effects: effectList,
    shadow: firstChild(node, 'shadow')
  };
  if (node.tag === 'text') element.text = parseText(node);
  if (node.tag === 'audio') {
    const gainNode = firstChild(node, 'gain');
    element.audio = {
      src: a.src || '',
      inTime: AMPreset.parseNumber(a.inTime, 0),
      outTime: AMPreset.parseNumber(a.outTime, 0),
      loop: String(a.loop || '').toLowerCase() === 'true',
      speed: AMPreset.parseNumber(a.speed, 1) || 1
    };
    element.gain = gainNode
      ? parseKeyable(gainNode, 'float', 1)
      : staticKeyable(AMPreset.parseNumber(a.gain, 1), 'float');
  }
  return element;
}

function buildSceneModel(sceneNode, options = {}) {
  const attrs = sceneNode.attrs || {};
  const totalTime = AMPreset.parseNumber(attrs.totalTime, 0);
  const model = {
    sceneNode,
    attrs,
    title: attrs.title || '',
    width: AMPreset.parseNumber(attrs.width, 1080),
    height: AMPreset.parseNumber(attrs.height, 1920),
    totalTime,
    fps: AMPreset.parseNumber(attrs.fps, 30),
    bgcolor: AMPreset.parseColor(attrs.bgcolor, [0, 0, 0, 0]),
    precompose: attrs.precompose || '',
    elements: [],
    audio: [],
    byId: new Map()
  };
  for (const node of childrenOf(sceneNode)) {
    const tag = node.tag;
    if (tag === 'audio') {
      model.audio.push(buildElement(node, model));
      continue;
    }
    if (!['shape', 'text', 'nullobj', 'embedScene', 'group', 'camera'].includes(tag)) continue;
    const element = buildElement(node, model);
    if (tag === 'embedScene') {
      const nestedNode = firstChild(node, 'scene');
      if (nestedNode) element.nested = buildSceneModel(nestedNode, { parent: model });
    }
    model.elements.push(element);
    if (element.id) model.byId.set(element.id, element);
  }
  return model;
}

function walkModel(model, fn) {
  for (const element of model.elements) {
    fn(element, model);
    if (element.nested) walkModel(element.nested, fn);
  }
}

const SUPPORTED_EFFECTS = new Set([
  'lift', 'exposure', 'satvib', 'gaussianblur', 'colorhot', 'tile', 'offset',
  'zoomblur3', 'motionblur4', 'motionblur3', 'motionblur2', 'wavewarp2',
  'circularripple2', 'turbulentdisplace', 'lumakey3',
  'com.alightcreative.gradientoverlay2', 'sharpen', 'stretch2',
  'stretchsegment', 'wipe2', 'mirror', 'fade', 'repeat.scatter',
  'oscillate3', 'randomdisplace', 'oscillate', 'swing2', 'swing'
]);
const SUPPORTED_EASINGS = new Set(['linear', 'cubic', 'elastic', 'reverse', 'step', 'bounce']);
const SUPPORTED_SHAPES = new Set(['.rect', '.circle', '.ellipse', '.roundrect']);
const SUPPORTED_BLENDINGS = new Set([
  'normal', 'sourceover', 'multiply', 'screen', 'overlay', 'darken', 'lighten',
  'color-dodge', 'colordodge', 'color-burn', 'colorburn', 'hard-light', 'hardlight',
  'soft-light', 'softlight', 'difference', 'exclusion', 'hue', 'saturation', 'color',
  'luminosity', 'lighter', 'linear-dodge', 'lineardodge', 'plus', 'add'
]);

function effectKey(id) {
  const text = String(id || '');
  return text.startsWith('com.alightcreative.effects.')
    ? text.slice('com.alightcreative.effects.'.length)
    : text;
}

function scanEasing(easing, add, ref) {
  if (!easing) return;
  if (easing.raw) add(`unsupported easing "${easing.raw}" on ${ref}; using linear`);
  if (easing.type && !SUPPORTED_EASINGS.has(easing.type)) {
    add(`unsupported easing "${easing.type}" on ${ref}; using linear`);
  }
  if (easing.type === 'reverse') scanEasing(easing.inner, add, ref);
}

function scanKeyable(keyable, add, ref) {
  if (!keyable || !keyable.kfs) return;
  for (const kf of keyable.kfs) scanEasing(kf.easing, add, ref);
}

function collectRenderWarnings(model) {
  const warnings = [];
  const add = message => {
    if (!warnings.includes(message)) warnings.push(message);
  };
  walkModel(model, element => {
    const ref = element.id || element.label || '(unnamed)';
    const blending = String(element.blending || 'normal').toLowerCase();
    if (blending === 'mask') {
      add(`mask layer skipped: ${ref}`);
    } else if (!SUPPORTED_BLENDINGS.has(blending)) {
      add(`unsupported blending "${element.blending}" on ${ref}; using normal`);
    }
    if (element.tag === 'shape') {
      if (!SUPPORTED_SHAPES.has(element.shapeType)) {
        add(`unsupported shape ${element.shapeType || '(empty)'} on ${ref}; using rectangle`);
      }
      if (element.fillType === 'video') {
        add(`video fill is static or skipped: ${ref}`);
      }
      if (element.fillType === 'gradient' && element.gradient && element.gradient.type !== 'linear') {
        add(`unsupported gradient type "${element.gradient.type}" on ${ref}; using linear`);
      }
    }
    for (const effect of element.effects || []) {
      if (effect.hidden) continue;
      if (!SUPPORTED_EFFECTS.has(effectKey(effect.id))) {
        add(`unsupported effect ${effect.id} on ${ref}; skipped`);
      }
      for (const keyable of effect.params.values()) scanKeyable(keyable, add, ref);
    }
    const transform = element.transform || {};
    for (const key of ['location', 'scale', 'rotation', 'opacity', 'pivot', 'skew']) {
      scanKeyable(transform[key], add, ref);
    }
    scanKeyable(element.size, add, ref);
    scanKeyable(element.cornerRadius, add, ref);
    scanKeyable(element.fillColor, add, ref);
  });
  return warnings;
}

function emitRenderWarnings(warnings, options = {}) {
  if (options.quiet || !warnings || !warnings.length) return;
  for (const warning of warnings) console.warn(`Renderer warning: ${warning}`);
}

function slotFor(uri, preset) {
  if (!uri) return null;
  return preset.getSlotByRef(uri) || preset.findSlot(uri);
}

async function imageFromBytes(bytes) {
  if (!bytes || !bytes.length) return null;
  try {
    const { loadImage } = loadCanvas();
    return await loadImage(bytes);
  } catch (_) {
    return null;
  }
}

async function loadAssets(preset, model) {
  const byRef = new Map();
  const images = [];
  const refs = new Set();
  walkModel(model, element => {
    if (element.fillImage) refs.add(element.fillImage);
    if (element.fillVideo) refs.add(element.fillVideo);
  });
  for (const ref of refs) {
    const slot = slotFor(ref, preset);
    if (!slot) continue;
    let bytes = preset.getSlotBytes(slot);
    if (!bytes && /^https?:\/\//i.test(ref)) {
      try {
        const res = await fetch(ref, { signal: AbortSignal.timeout(30000) });
        if (res.ok) bytes = Buffer.from(await res.arrayBuffer());
      } catch (_) {
        bytes = null;
      }
    }
    if (slot.kind === 'audio') continue;
    if (!bytes) continue;
    const image = await imageFromBytes(bytes);
    if (!image) continue;
    byRef.set(ref, image);
    byRef.set(slot.key, image);
    images.push(image);
  }
  return { byRef, images };
}

function initAssetSlots(preset) {
  const slots = new Map();
  for (const slot of preset.slots) {
    if (slot.kind === 'image') slots.set(slot.key, slot);
  }
  return slots;
}

function rgba(color) {
  const values = Array.isArray(color) ? color : [0, 0, 0, 1];
  return `rgba(${Math.round(clamp(values[0], 0, 1) * 255)},${Math.round(clamp(values[1], 0, 1) * 255)},${Math.round(clamp(values[2], 0, 1) * 255)},${clamp(values[3] ?? 1, 0, 1)})`;
}

function blendMode(value) {
  const mode = String(value || 'normal').toLowerCase();
  if (mode === 'mask') return null;
  const map = {
    normal: 'source-over',
    sourceover: 'source-over',
    multiply: 'multiply',
    screen: 'screen',
    overlay: 'overlay',
    darken: 'darken',
    lighten: 'lighten',
    'color-dodge': 'color-dodge',
    colordodge: 'color-dodge',
    'color-burn': 'color-burn',
    colorburn: 'color-burn',
    'hard-light': 'hard-light',
    hardlight: 'hard-light',
    'soft-light': 'soft-light',
    softlight: 'soft-light',
    difference: 'difference',
    exclusion: 'exclusion',
    hue: 'hue',
    saturation: 'saturation',
    color: 'color',
    luminosity: 'luminosity',
    lighter: 'lighter',
    'linear-dodge': 'lighter',
    lineardodge: 'lighter',
    plus: 'lighter',
    add: 'lighter'
  };
  return map[mode] || 'source-over';
}

function resolveTransformValues(transform, timeMs, element, includeEffects = true) {
  const t = fractionalTime(element, timeMs);
  const values = {
    location: keyableValue(transform.location, t),
    scale: keyableValue(transform.scale, t),
    rotation: keyableValue(transform.rotation, t),
    opacity: keyableValue(transform.opacity, t),
    pivot: keyableValue(transform.pivot, t),
    skew: keyableValue(transform.skew, t),
    orientation: transform.orientation,
    size: transform.size
  };
  if (includeEffects) applyTransformEffects(element, timeMs, t, values);
  return values;
}

function integrateKeyable(keyable, t) {
  const end = clamp(t, 0, 1);
  if (!keyable) return 0;
  const kfs = keyable.kfs || [];
  if (!kfs.length) return (Number(keyable.value) || 0) * end;
  const points = [0];
  for (const kf of kfs) {
    if (kf.t > 0 && kf.t < end) points.push(kf.t);
  }
  points.push(end);
  points.sort((a, b) => a - b);
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (b <= a) continue;
    const mid = (a + b) / 2;
    total += (Number(keyableValue(keyable, mid)) || 0) * (b - a);
  }
  return total;
}

function accumulatedHz(keyable, t, durationSec, factor = 1) {
  if (!keyable) return 0;
  const kfs = keyable.kfs || [];
  if (!kfs.length) return (Number(keyable.value) || 0) * t * durationSec * factor;
  const localTime = clamp(t, 0, 1) * durationSec;
  const totalSteps = Math.max(1, Math.round(durationSec * 120));
  const current = Math.max(0, Math.min(totalSteps, Math.round(120 * localTime)));
  let accum = 0;
  for (let i = 0; i <= current; i++) {
    const frac = totalSteps > 0 ? i / totalSteps : 0;
    accum += (Number(keyableValue(keyable, frac)) || 0) / totalSteps;
  }
  return accum * factor;
}

function oscillateWave(type, accum, phase) {
  if (Number(type) === 1) {
    const x = (accum + phase) / 2;
    let m = ((x + 0.75) % 1 + 1) % 1 - 0.5;
    return Math.abs(m) * 4 - 1;
  }
  return Math.sin((accum * 2 + phase * 2) * Math.PI);
}

function applyTransformEffects(element, timeMs, t, values) {
  const durationSec = Math.max(0, element.endTime - element.startTime) / 1000;
  const location = values.location ? values.location.slice() : [0, 0, 0];
  const scale = values.scale ? values.scale.slice() : [1, 1];
  let rotation = Number(values.rotation) || 0;
  let changed = false;
  if (!durationSec) return;

  for (const effect of effectInstances(element, 'oscillate3')) {
    const mag = Number(effectParam(effect, 'mag', t, 25));
    if (!mag) continue;
    const angle = (Number(effectParam(effect, 'angle', t, 45)) * Math.PI) / 180;
    const direction = Math.round(Number(effectParam(effect, 'direction', t, 0)));
    const freq = effect.params.get('freq');
    const phase = Number(effectParam(effect, 'phase', t, 0));
    const type = Number(effectParam(effect, 'type', t, 0));
    const accum = accumulatedHz(freq, t, durationSec, 1);
    const m = oscillateWave(type, accum, phase);
    const dx = Math.sin(Math.PI / 2 - angle);
    const dy = Math.cos(Math.PI / 2 - angle);
    if (direction === 1) {
      location[2] = (location[2] || 0) + mag * m;
    } else {
      location[0] += dx * mag * m;
      location[1] += dy * mag * m;
      if (direction === 2) {
        const m2 = oscillateWave(type, accum, phase + 0.25);
        location[2] = (location[2] || 0) + mag * m2;
      }
    }
    changed = true;
  }

  for (const effect of effectInstances(element, 'randomdisplace')) {
    const mag = Number(effectParam(effect, 'mag', t, 50));
    if (!mag) continue;
    const evolution = Number(effectParam(effect, 'evolution', t, 0));
    const seed = Number(effectParam(effect, 'seed', t, 0));
    const scatter = Number(effectParam(effect, 'scatter', t, 0.5));
    const dx = simplexNoise3D(
      location[0] * scatter / 50 + seed * 54623.245,
      location[1] * scatter / 500,
      evolution + seed * 49235.319798
    ) * mag;
    const dy = simplexNoise3D(
      location[0] * scatter / 50,
      location[1] * scatter / 500 + seed * 8723.5647,
      evolution + 7468.329 + seed * 19337.940385
    ) * mag;
    location[0] += dx;
    location[1] += dy;
    changed = true;
  }

  for (const effect of effectInstances(element, 'oscillate')) {
    const angle = Number(effectParam(effect, 'angle', t, 45));
    const mag = Number(effectParam(effect, 'mag', t, 25));
    const freq = Number(effectParam(effect, 'freq', t, 2));
    const phase = Number(effectParam(effect, 'phase', t, 0));
    const m = Math.sin(Math.PI * (freq * clamp(t, 0, 1) * durationSec + phase));
    location[0] += Math.sin((angle * Math.PI) / 180) * mag * m;
    location[1] += Math.cos((angle * Math.PI) / 180) * mag * m;
    changed = true;
  }

  for (const effect of effectInstances(element, 'swing2')) {
    const freqKey = effect.params.get('freq');
    const freqVal = Number(effectParam(effect, 'freq', t, 2));
    if (freqVal <= 0 && (!freqKey || !freqKey.kfs.length)) continue;
    const a1 = Number(effectParam(effect, 'a1', t, -30));
    const a2 = Number(effectParam(effect, 'a2', t, 30));
    const phase = Number(effectParam(effect, 'phase', t, 0));
    const type = Number(effectParam(effect, 'type', t, 0));
    const accum = accumulatedHz(freqKey, t, durationSec, 1);
    let wave;
    if (type === 1) {
      const x = (accum + phase) / 2;
      const m = ((x + 0.75) % 1 + 1) % 1 - 0.5;
      wave = Math.abs(m) * 4 - 1;
    } else {
      wave = Math.sin((accum + phase) * Math.PI);
    }
    rotation -= (a2 - a1) * ((wave + 1) / 2) + a1;
    changed = true;
  }

  for (const effect of effectInstances(element, 'swing')) {
    const a1 = Number(effectParam(effect, 'a1', t, -30));
    const a2 = Number(effectParam(effect, 'a2', t, 30));
    const freq = Number(effectParam(effect, 'freq', t, 2));
    const phase = Number(effectParam(effect, 'phase', t, 0));
    const wave = Math.sin(Math.PI * (freq * clamp(t, 0, 1) * durationSec + phase));
    rotation -= (a2 - a1) * ((wave + 1) / 2) + a1;
    changed = true;
  }

  if (changed) {
    values.location = location;
    values.scale = scale;
    values.rotation = rotation;
  }
}

function identityMatrix() {
  return [1, 0, 0, 1, 0, 0];
}

function multiplyMatrix(a, b) {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5]
  ];
}

function translateMatrix(x, y) {
  return [1, 0, 0, 1, Number(x) || 0, Number(y) || 0];
}

function scaleMatrix(x, y) {
  return [Number(x) || 0, 0, 0, Number(y) || 0, 0, 0];
}

function rotateMatrix(deg) {
  const r = (Number(deg) || 0) * Math.PI / 180;
  return [Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0];
}

function invertMatrix(m) {
  const det = m[0] * m[3] - m[1] * m[2];
  if (Math.abs(det) < 1e-12) return null;
  const inv = 1 / det;
  return [
    m[3] * inv,
    -m[1] * inv,
    -m[2] * inv,
    m[0] * inv,
    (m[2] * m[5] - m[3] * m[4]) * inv,
    (m[1] * m[4] - m[0] * m[5]) * inv
  ];
}

function applyMatrixToPoint(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function transformMatrix(values) {
  const location = values.location || [0, 0, 0];
  const pivot = values.pivot || [0, 0];
  const scale = values.scale || [1, 1];
  const rotation = Number(values.rotation) || 0;
  const skew = values.skew || [0, 0];
  let m = identityMatrix();
  m = multiplyMatrix(m, translateMatrix(location[0] || 0, location[1] || 0));
  m = multiplyMatrix(m, translateMatrix(pivot[0] || 0, pivot[1] || 0));
  m = multiplyMatrix(m, rotateMatrix(rotation));
  m = multiplyMatrix(m, scaleMatrix(scale[0] === 0 ? 0.000001 : scale[0], scale[1] === 0 ? 0.000001 : scale[1]));
  if (skew[0] || skew[1]) {
    m = multiplyMatrix(m, [1, skew[1] || 0, skew[0] || 0, 1, 0, 0]);
  }
  m = multiplyMatrix(m, translateMatrix(-(pivot[0] || 0), -(pivot[1] || 0)));
  m = multiplyMatrix(m, rotateMatrix(values.orientation || 0));
  m = multiplyMatrix(m, scaleMatrix(values.size || 1, values.size || 1));
  return m;
}

function applyTransform(ctx, values) {
  const m = transformMatrix(values);
  ctx.transform(m[0], m[1], m[2], m[3], m[4], m[5]);
}

function elementMatrix(element, timeMs, includeEffects = true) {
  const values = resolveTransformValues(element.transform, timeMs, element, includeEffects);
  return transformMatrix(values);
}

function chainMatrix(chain, timeMs, includeEffects = true) {
  let matrix = identityMatrix();
  for (const element of chain) {
    const values = resolveTransformValues(element.transform, timeMs, element, includeEffects);
    matrix = multiplyMatrix(matrix, transformMatrix(values));
  }
  return matrix;
}

function ancestorChain(element, model) {
  const chain = [];
  const seen = new Set();
  let current = element;
  while (current && current !== model) {
    if (seen.has(current)) break;
    seen.add(current);
    chain.unshift(current);
    current = current.parent ? model.byId.get(current.parent) : null;
  }
  return chain;
}

function chainHasHidden(chain) {
  return chain.some(element => element.hidden);
}

function elementOpacity(chain, timeMs) {
  let opacity = 1;
  for (const element of chain) {
    const values = resolveTransformValues(element.transform, timeMs, element, false);
    opacity *= values.opacity;
  }
  return clamp(opacity, 0, 1);
}

function fadeMultiplier(element, timeMs) {
  const fades = effectInstances(element, 'fade');
  if (!fades.length) return 1;
  const t = fractionalTime(element, timeMs);
  const duration = Math.max(0, element.endTime - element.startTime) / 1000;
  const local = Math.max(0, timeMs - element.startTime) / 1000;
  let multiplier = 1;
  for (const fade of fades) {
    const fadeIn = Math.max(0, Number(effectParam(fade, 'inTime', t, 0.5)) || 0);
    const fadeOut = Math.max(0, Number(effectParam(fade, 'outTime', t, 0.5)) || 0);
    if (fadeIn > 0 && local < fadeIn) multiplier = Math.min(multiplier, local / fadeIn);
    if (fadeOut > 0 && duration - local < fadeOut) {
      multiplier = Math.min(multiplier, (duration - local) / fadeOut);
    }
  }
  return clamp(multiplier, 0, 1);
}

function makeShapePath(ctx, element, size, radius) {
  const halfWidth = Math.abs(size[0] || 0);
  const halfHeight = Math.abs(size[1] || 0);
  const shapeType = element.shapeType || '.rect';
  ctx.beginPath();
  if (shapeType === '.circle' || shapeType === '.ellipse') {
    ctx.ellipse(0, 0, halfWidth, halfHeight, 0, 0, Math.PI * 2);
    return { halfWidth, halfHeight };
  }
  if (shapeType === '.roundrect' && radius > 0) {
    const r = clamp(radius, 0, Math.min(halfWidth, halfHeight));
    ctx.roundRect(-halfWidth, -halfHeight, halfWidth * 2, halfHeight * 2, r);
    return { halfWidth, halfHeight };
  }
  ctx.rect(-halfWidth, -halfHeight, halfWidth * 2, halfHeight * 2);
  return { halfWidth, halfHeight };
}

function drawImageFrame(ctx, image, halfWidth, halfHeight, mode) {
  if (!image || !image.width || !image.height) return;
  const width = halfWidth * 2;
  const height = halfHeight * 2;
  if (mode === 'stretch') {
    ctx.drawImage(image, -halfWidth, -halfHeight, width, height);
    return;
  }
  if (mode === 'fit') {
    const scale = Math.min(width / image.width, height / image.height);
    const drawWidth = image.width * scale;
    const drawHeight = image.height * scale;
    ctx.drawImage(image, -drawWidth / 2, -drawHeight / 2, drawWidth, drawHeight);
    return;
  }
  const scale = Math.max(width / image.width, height / image.height);
  const drawWidth = image.width * scale;
  const drawHeight = image.height * scale;
  ctx.drawImage(image, -drawWidth / 2, -drawHeight / 2, drawWidth, drawHeight);
}

function gradientFor(ctx, gradient, halfWidth, halfHeight) {
  const fullWidth = halfWidth * 2;
  const fullHeight = halfHeight * 2;
  const startX = (gradient.start[0] - 0.5) * fullWidth;
  const startY = (gradient.start[1] - 0.5) * fullHeight;
  const endX = (gradient.end[0] - 0.5) * fullWidth;
  const endY = (gradient.end[1] - 0.5) * fullHeight;
  const fill = ctx.createLinearGradient(startX, startY, endX, endY);
  fill.addColorStop(0, rgba(gradient.startColor));
  fill.addColorStop(1, rgba(gradient.endColor));
  return fill;
}

function mixColorArrays(a, b, amount) {
  const t = clamp(amount, 0, 1);
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
    (a[3] ?? 1) + ((b[3] ?? 1) - (a[3] ?? 1)) * t
  ];
}

function computeRepeatBlend(blend, baseColor, fillColor) {
  if (blend <= 0) return [baseColor, baseColor];
  if (blend <= 1) return [baseColor, mixColorArrays(baseColor, fillColor, blend)];
  return [mixColorArrays(baseColor, fillColor, blend - 1), fillColor];
}

function cubicBezierEasing(x1, y1, x2, y2, x) {
  const sample = (a, b, c, t) => ((a * t + b) * t + c) * t;
  const sampleDerivative = (a, b, c, t) => (3 * a * t + 2 * b) * t + c;
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  let lo = 0;
  let hi = 1;
  let t = clamp(x, 0, 1);
  for (let i = 0; i < 24; i++) {
    const current = sample(ax, bx, cx, t);
    if (Math.abs(current - x) < 1e-6) break;
    if (current < x) lo = t;
    else hi = t;
    const slope = sampleDerivative(ax, bx, cx, t);
    if (Math.abs(slope) > 1e-6) {
      const next = t - (current - x) / slope;
      if (next > lo && next < hi) {
        t = next;
        continue;
      }
    }
    t = (lo + hi) / 2;
  }
  return sample(ay, by, cy, t);
}

function repeatShapeProgress(shape, center, mid, span, start, end) {
  const range = end - start;
  if (shape === 1) {
    const a = clamp((center - start) / span, 0, 1);
    const b = clamp((end - center) / span, 0, 1);
    return start < end ? Math.min(a, b) : 1 - Math.max(a, b);
  }
  if (shape === 2) {
    if (mid < start || mid > end || Math.abs(range) < 1e-9) return 0;
    const u = (mid - start) / range;
    const v = (u - 0.5) * 2 * Math.PI;
    return Math.exp(-0.5 * v * v);
  }
  if (shape === 3) {
    if (mid < start || mid > end || Math.abs(range) < 1e-9) return 0;
    const u = (mid - start) / range;
    return u < 0.5 ? 2 * u : 2 * (1 - u);
  }
  if (shape === 0) {
    const denom = clamp(range, 0, 1);
    if (denom <= 1e-9) return mid >= end ? 1 : 0;
    return (mid - start) / denom;
  }
  return 0;
}

function repeatProgress(effect, count, orderValue, t) {
  const start = Number(effectParam(effect, 'start', t, 0));
  const end = Number(effectParam(effect, 'end', t, 1));
  const phase = Number(effectParam(effect, 'phase', t, 0));
  const overlap = Number(effectParam(effect, 'overlap', t, 0));
  const shape = Math.round(Number(effectParam(effect, 'shape', t, 0)));
  const easeIn = Number(effectParam(effect, 'easeIn', t, 0));
  const easeOut = Number(effectParam(effect, 'easeOut', t, 0));
  const invert = Boolean(effectParam(effect, 'invert', t, false));
  const denom = 2 * (overlap + 1) + count - 1;
  const span = (overlap + 1) / denom;
  const center = (orderValue + overlap + 1) / denom + phase;
  const mid = center + span / 2;
  let progress = repeatShapeProgress(shape, center, mid, span, start, end);
  if (Math.abs(easeIn) > 1e-7 || Math.abs(easeOut) > 1e-7) {
    const x1 = Math.max(easeIn / 2, 0);
    const y1 = Math.max(-easeIn / 2, 0);
    const x2 = 1 - Math.max(easeOut / 2, 0);
    const y2 = 1 - Math.max(-easeOut / 2, 0);
    progress = cubicBezierEasing(x1, y1, x2, y2, clamp(progress, 0, 1));
  }
  if (invert) progress = 1 - progress;
  return clamp(progress, 0, 1);
}

function repeatOrderList(count, randomOrder, seed) {
  const order = new Array(count);
  for (let i = 0; i < count; i++) order[i] = i;
  if (!randomOrder) return order;
  let state = (15234322 + Math.trunc(35432882176 * seed)) >>> 0;
  for (let i = count - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    const tmp = order[i];
    order[i] = order[j];
    order[j] = tmp;
  }
  return order;
}

function scatterCopies(element, chain, timeMs, t, alpha) {
  const effect = (element.effects || []).find(entry => !entry.hidden && entry.id === 'com.alightcreative.effects.repeat.scatter');
  if (!effect) return null;
  const count = Math.max(0, Math.round(Number(effectParam(effect, 'count', t, 20))));
  if (count <= 0) return [];
  const radius = Number(effectParam(effect, 'radius', t, 300));
  const evolution = Number(effectParam(effect, 'evolution', t, 0));
  const scatterSeed = Number(effectParam(effect, 'scatterSeed', t, 0));
  const offset = effectParam(effect, 'offset', t, [0, 0]);
  const angleParam = Number(effectParam(effect, 'angle', t, 0));
  const scaleParam = Number(effectParam(effect, 'scale', t, 1));
  const alphaParam = Number(effectParam(effect, 'alpha', t, 1));
  const fillColor = effectParam(effect, 'fillColor', t, [1, 1, 1, 1]);
  const blend = Number(effectParam(effect, 'blend', t, 0));
  const colorAltCopies = Boolean(effectParam(effect, 'colorAltCopies', t, false));
  const randomOrder = Boolean(effectParam(effect, 'randomOrder', t, false));
  const seed = Number(effectParam(effect, 'seed', t, 0));
  const baseColor = keyableValue(element.fillColor, t) || [1, 1, 1, 1];
  const colorRange = computeRepeatBlend(blend, baseColor, fillColor);
  const order = repeatOrderList(count, randomOrder, seed);
  const baseValues = resolveTransformValues(element.transform, timeMs, element, true);
  const parentMatrix = chainMatrix(chain.slice(0, -1), timeMs, true);
  const copies = [];
  for (let i = 0; i < count; i++) {
    const progress = repeatProgress(effect, count, order[i], t);
    const n1 = simplexNoise3D(evolution, 0.31 + 24791.93781 * scatterSeed, 231571.93341 * i);
    const n2 = simplexNoise3D(evolution, 0.25 + 30452.37729 * scatterSeed, 733243.74533 * i);
    const location = (baseValues.location || [0, 0, 0]).slice();
    location[0] = (location[0] || 0) + n1 * radius + Number(offset[0] || 0) * progress;
    location[1] = (location[1] || 0) + n2 * radius + Number(offset[1] || 0) * progress;
    const scale = (baseValues.scale || [1, 1]).slice();
    const scaleFactor = 1 + (scaleParam - 1) * progress;
    scale[0] = (scale[0] ?? 1) * scaleFactor;
    scale[1] = (scale[1] ?? 1) * scaleFactor;
    const rotation = (Number(baseValues.rotation) || 0) + angleParam * progress;
    const copyValues = Object.assign({}, baseValues, { location, scale, rotation });
    const copyMatrix = multiplyMatrix(parentMatrix, transformMatrix(copyValues));
    const fill = colorAltCopies && i % 2 === 1
      ? baseColor
      : mixColorArrays(colorRange[0], colorRange[1], progress);
    const copyAlpha = clamp(alpha * (1 + (alphaParam - 1) * progress), 0, 1);
    copies.push({ matrix: copyMatrix, alpha: copyAlpha, fill });
  }
  return copies;
}

function drawShape(ctx, element, timeMs, assets) {
  const t = fractionalTime(element, timeMs);
  const size = keyableValue(element.size, t) || [50, 50];
  const radius = keyableValue(element.cornerRadius, t) || 0;
  const color = keyableValue(element.fillColor, t) || [1, 1, 1, 1];
  const image = element.fillImage ? assets.byRef.get(element.fillImage) : null;
  const pathInfo = makeShapePath(ctx, element, size, radius);
  if (element.fillType === 'media' && image) {
    ctx.save();
    ctx.clip();
    drawImageFrame(ctx, image, pathInfo.halfWidth, pathInfo.halfHeight, element.mediaFillMode);
    ctx.restore();
  } else if (element.fillType === 'media' || element.fillType === 'video') {
    return;
  } else if (element.fillType === 'gradient' && element.gradient) {
    ctx.fillStyle = gradientFor(ctx, element.gradient, pathInfo.halfWidth, pathInfo.halfHeight);
    ctx.fill();
  } else {
    if ((color[3] ?? 1) <= 0) return;
    ctx.fillStyle = rgba(color);
    ctx.fill();
  }
}

function fontString(fontValue, size) {
  let weight = 400;
  let family = 'sans-serif';
  let text = String(fontValue || '');
  const query = text.indexOf('?');
  if (query >= 0) {
    const params = new URLSearchParams(text.slice(query + 1));
    const name = params.get('name') || '';
    weight = parseInt(params.get('weight') || '400', 10) || 400;
    if (/mono/i.test(name)) family = 'monospace';
    else if (/serif/i.test(name) && !/sans/i.test(name)) family = 'serif';
  } else if (text) {
    if (/mono/i.test(text)) family = 'monospace';
    else if (/serif/i.test(text) && !/sans/i.test(text)) family = 'serif';
  }
  if (weight >= 700) family = 'AMRobotoBlack';
  return `${weight >= 700 ? 900 : weight} ${size}px ${family}`;
}

function wrapLines(ctx, text, maxWidth) {
  const paragraphs = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const lines = [];
  for (const paragraph of paragraphs) {
    if (!maxWidth || ctx.measureText(paragraph).width <= maxWidth || !paragraph) {
      lines.push(paragraph);
      continue;
    }
    const words = paragraph.split(/\s+/);
    let line = '';
    for (const word of words) {
      const next = line ? `${line} ${word}` : word;
      if (!line || ctx.measureText(next).width <= maxWidth) {
        line = next;
        continue;
      }
      lines.push(line);
      line = word;
    }
    if (line) lines.push(line);
  }
  return lines.length ? lines : [''];
}

function drawShadowText(ctx, lines, x, firstY, lineHeight, textInfo) {
  const shadow = textInfo.shadow;
  if (!shadow) return;
  const size = keyableValue(textInfo.size, 0) || 72;
  ctx.save();
  ctx.fillStyle = 'rgba(0,0,0,0.55)';
  ctx.shadowColor = 'rgba(0,0,0,0.55)';
  ctx.shadowBlur = size * 0.18;
  const offset = AMPreset.parseVec(shadow.attrs && shadow.attrs.offset, 2, [0, 0]);
  ctx.shadowOffsetX = offset[0];
  ctx.shadowOffsetY = offset[1];
  for (let i = 0; i < lines.length; i++) ctx.fillText(lines[i], x, firstY + lineHeight * i);
  ctx.restore();
}

function drawText(ctx, element, timeMs) {
  const text = element.text;
  if (!text || !text.content) return;
  const t = fractionalTime(element, timeMs);
  const color = keyableValue(element.fillColor, t) || [1, 1, 1, 1];
  const size = text.size || 72;
  const lineHeight = text.lineHeight > 0 ? text.lineHeight : size * 1.18;
  ctx.save();
  ctx.font = fontString(text.font, size);
  ctx.textBaseline = 'middle';
  ctx.textAlign = text.align === 'left' ? 'left' : text.align === 'right' ? 'right' : 'center';
  const maxWidth = text.wrapWidth > 0 ? text.wrapWidth : 0;
  const lines = wrapLines(ctx, text.content, maxWidth);
  const boxWidth = maxWidth || Math.max(...lines.map(line => ctx.measureText(line).width), 0);
  const x = ctx.textAlign === 'left' ? -boxWidth / 2 : ctx.textAlign === 'right' ? boxWidth / 2 : 0;
  const firstY = -((lines.length - 1) * lineHeight) / 2;
  if (element.shadow) {
    const shadowInfo = { shadow: element.shadow, size: staticKeyable(size, 'float') };
    drawShadowText(ctx, lines, x, firstY, lineHeight, shadowInfo);
  }
  if (element.fillType === 'media') {
    ctx.fillStyle = rgba(color);
  } else if (element.fillType === 'gradient' && element.gradient) {
    ctx.fillStyle = gradientFor(ctx, element.gradient, boxWidth / 2, size * 1.5);
  } else {
    ctx.fillStyle = rgba(color);
  }
  for (let i = 0; i < lines.length; i++) ctx.fillText(lines[i], x, firstY + lineHeight * i);
  ctx.restore();
}

function acquireScratch(state) {
  let canvas = state.pool[state.poolIndex];
  if (!canvas) {
    canvas = state.createCanvas(state.width, state.height);
    state.pool[state.poolIndex] = canvas;
  }
  state.poolIndex++;
  const ctx = canvas.getContext('2d');
  ctx.reset();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.filter = 'none';
  ctx.shadowColor = 'rgba(0,0,0,0)';
  ctx.clearRect(0, 0, state.width, state.height);
  return canvas;
}

function drawEmbedContent(ctx, element, timeMs, assets, state) {
  const nested = element.nested;
  if (!nested) return;
  const t = fractionalTime(element, timeMs);
  const localTime = clamp(timeMs - element.startTime, 0, nested.totalTime);
  const width = nested.width;
  const height = nested.height;
  const nestedCanvas = acquireScratch(state);
  const nestedCtx = nestedCanvas.getContext('2d');
  if ((nested.bgcolor[3] ?? 0) > 0) {
    nestedCtx.fillStyle = rgba(nested.bgcolor);
    nestedCtx.fillRect(0, 0, state.width, state.height);
  }
  drawSceneContent(nestedCtx, nested, localTime, assets, state);
  const color = keyableValue(element.fillColor, t) || [1, 1, 1, 1];
  if ((color[3] ?? 1) > 0) {
    ctx.fillStyle = rgba(color);
    ctx.fillRect(-width / 2, -height / 2, width, height);
  }
  ctx.drawImage(nestedCanvas, -width / 2, -height / 2, width, height);
}

function drawElementContent(ctx, element, model, timeMs, assets, state) {
  if (element.tag === 'shape') drawShape(ctx, element, timeMs, assets);
  else if (element.tag === 'text') drawText(ctx, element, timeMs);
  else if (element.tag === 'embedScene') drawEmbedContent(ctx, element, timeMs, assets, state);
}

function compositeLayer(ctx, layer, alpha, blending) {
  const composite = blendMode(blending);
  if (!composite) return;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = clamp(alpha, 0, 1);
  ctx.globalCompositeOperation = composite;
  ctx.filter = 'none';
  ctx.drawImage(layer, 0, 0);
  ctx.restore();
}

function drawElement(ctx, element, model, timeMs, assets, state, sceneCanvas) {
  if (!isActive(element, timeMs)) return;
  const chain = ancestorChain(element, model);
  if (chainHasHidden(chain)) return;
  const alpha = elementOpacity(chain, timeMs) * fadeMultiplier(element, timeMs);
  if (alpha <= 0) return;
  const localMatrix = chainMatrix(chain, timeMs, true);
  const outputMatrix = multiplyMatrix(
    [state.width / model.width, 0, 0, state.height / model.height, 0, 0],
    localMatrix
  );
  const t = fractionalTime(element, timeMs);
  const size = keyableValue(element.size, t) || [50, 50];
  let halfWidth = Math.abs(Number(size[0]) || 0);
  let halfHeight = Math.abs(Number(size[1]) || 0);
  if (element.tag === 'embedScene' && element.nested) {
    halfWidth = element.nested.width / 2;
    halfHeight = element.nested.height / 2;
  }
  if (halfWidth <= 0 || halfHeight <= 0) return;
  const scatter = scatterCopies(element, chain, timeMs, t, alpha);
  const scratchBase = state.poolIndex;
  const layer = acquireScratch(state);
  const layerCtx = layer.getContext('2d');
  let compositeAlpha = alpha;
  const viewportMatrix = [state.width / model.width, 0, 0, state.height / model.height, 0, 0];
  if (scatter) {
    compositeAlpha = 1;
    for (const copy of scatter) {
      if (copy.alpha <= 0) continue;
      const copyElement = Object.assign({}, element, { fillColor: staticKeyable(copy.fill, 'color') });
      const canvasMatrix = multiplyMatrix(viewportMatrix, copy.matrix);
      layerCtx.save();
      layerCtx.setTransform(canvasMatrix[0], canvasMatrix[1], canvasMatrix[2], canvasMatrix[3], canvasMatrix[4], canvasMatrix[5]);
      layerCtx.globalAlpha = copy.alpha;
      drawElementContent(layerCtx, copyElement, model, timeMs, assets, state);
      layerCtx.restore();
    }
  } else {
    layerCtx.setTransform(outputMatrix[0], outputMatrix[1], outputMatrix[2], outputMatrix[3], outputMatrix[4], outputMatrix[5]);
    drawElementContent(layerCtx, element, model, timeMs, assets, state);
  }
  layerCtx.setTransform(1, 0, 0, 1, 0, 0);
  const info = {
    model,
    element,
    chain,
    timeMs,
    tNorm: t,
    outputMatrix,
    halfWidth,
    halfHeight,
    width: state.width,
    height: state.height,
    sceneCanvas,
    assets
  };
  const finalLayer = applyElementEffects(layer, info, state);
  compositeLayer(ctx, finalLayer, compositeAlpha, element.blending);
  state.poolIndex = scratchBase;
}

function drawSceneContent(ctx, model, timeMs, assets, state) {
  for (const element of model.elements) {
    if (element.tag === 'nullobj' || element.tag === 'group' || element.tag === 'camera') continue;
    if (!isActive(element, timeMs)) continue;
    const chain = ancestorChain(element, model);
    if (chainHasHidden(chain)) continue;
    drawElement(ctx, element, model, timeMs, assets, state, ctx.canvas);
  }
}

function smoothStep(edge0, edge1, x) {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function positiveMod(value, modulus) {
  return ((value % modulus) + modulus) % modulus;
}

function transformedBounds(matrix, halfWidth, halfHeight, width, height) {
  const corners = [
    applyMatrixToPoint(matrix, -halfWidth, -halfHeight),
    applyMatrixToPoint(matrix, halfWidth, -halfHeight),
    applyMatrixToPoint(matrix, halfWidth, halfHeight),
    applyMatrixToPoint(matrix, -halfWidth, halfHeight)
  ];
  const xs = corners.map(point => point[0]);
  const ys = corners.map(point => point[1]);
  const x0 = clamp(Math.floor(Math.min(...xs)) - 1, 0, width);
  const y0 = clamp(Math.floor(Math.min(...ys)) - 1, 0, height);
  const x1 = clamp(Math.ceil(Math.max(...xs)) + 1, 0, width);
  const y1 = clamp(Math.ceil(Math.max(...ys)) + 1, 0, height);
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function sampleBilinear(data, width, height, x, y, out) {
  if (x <= 0 || y <= 0 || x >= width || y >= height) {
    out[0] = out[1] = out[2] = out[3] = 0;
    return;
  }
  const sx = x - 0.5;
  const sy = y - 0.5;
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const fx = sx - x0;
  const fy = sy - y0;
  const x1 = x0 + 1;
  const y1 = y0 + 1;
  if (x0 >= 0 && y0 >= 0 && x1 < width && y1 < height) {
    const w00 = (1 - fx) * (1 - fy);
    const w10 = fx * (1 - fy);
    const w01 = (1 - fx) * fy;
    const w11 = fx * fy;
    const i00 = (y0 * width + x0) * 4;
    const i10 = i00 + 4;
    const i01 = i00 + width * 4;
    const i11 = i01 + 4;
    out[0] = data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11;
    out[1] = data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11;
    out[2] = data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11;
    out[3] = data[i00 + 3] * w00 + data[i10 + 3] * w10 + data[i01 + 3] * w01 + data[i11 + 3] * w11;
    return;
  }
  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;
  const i00 = x0 >= 0 && x0 < width && y0 >= 0 && y0 < height ? (y0 * width + x0) * 4 : -1;
  const i10 = x1 >= 0 && x1 < width && y0 >= 0 && y0 < height ? (y0 * width + x1) * 4 : -1;
  const i01 = x0 >= 0 && x0 < width && y1 >= 0 && y1 < height ? (y1 * width + x0) * 4 : -1;
  const i11 = x1 >= 0 && x1 < width && y1 >= 0 && y1 < height ? (y1 * width + x1) * 4 : -1;
  for (let c = 0; c < 4; c++) {
    let value = 0;
    if (i00 >= 0) value += data[i00 + c] * w00;
    if (i10 >= 0) value += data[i10 + c] * w10;
    if (i01 >= 0) value += data[i01 + c] * w01;
    if (i11 >= 0) value += data[i11 + c] * w11;
    out[c] = value;
  }
}

function mapPass(input, state, bounds, mapper, clipAlpha = false) {
  const width = state.width;
  const height = state.height;
  const out = acquireScratch(state);
  if (!bounds) return out;
  const outCtx = out.getContext('2d');
  const source = input.getContext('2d').getImageData(0, 0, width, height).data;
  const region = outCtx.createImageData(bounds.w, bounds.h);
  const dest = region.data;
  const sample = new Float32Array(4);
  for (let yy = 0; yy < bounds.h; yy++) {
    const y = bounds.y + yy;
    for (let xx = 0; xx < bounds.w; xx++) {
      const x = bounds.x + xx;
      const di = (yy * bounds.w + xx) * 4;
      mapper(x, y, source, sample);
      let alpha = sample[3];
      if (clipAlpha) alpha = alpha * source[(y * width + x) * 4 + 3] / 255;
      if (alpha <= 0.001) {
        dest[di] = 0;
        dest[di + 1] = 0;
        dest[di + 2] = 0;
        dest[di + 3] = 0;
      } else {
        dest[di] = sample[0];
        dest[di + 1] = sample[1];
        dest[di + 2] = sample[2];
        dest[di + 3] = alpha;
      }
    }
  }
  outCtx.putImageData(region, bounds.x, bounds.y);
  return out;
}

function pixelPass(input, state, bounds, fn) {
  if (!bounds) return input;
  const ctx = input.getContext('2d');
  const region = ctx.getImageData(bounds.x, bounds.y, bounds.w, bounds.h);
  fn(region.data, bounds);
  ctx.putImageData(region, bounds.x, bounds.y);
  return input;
}

function lutPass(input, state, bounds, channels) {
  if (!bounds) return input;
  const ctx = input.getContext('2d');
  const region = ctx.getImageData(bounds.x, bounds.y, bounds.w, bounds.h);
  const data = region.data;
  const red = channels[0];
  const green = channels[1];
  const blue = channels[2];
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    data[i] = red[data[i]];
    data[i + 1] = green[data[i + 1]];
    data[i + 2] = blue[data[i + 2]];
  }
  ctx.putImageData(region, bounds.x, bounds.y);
  return input;
}

function filterPass(input, state, filter) {
  const out = acquireScratch(state);
  const ctx = out.getContext('2d');
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.filter = filter;
  ctx.drawImage(input, 0, 0);
  ctx.restore();
  return out;
}

function outputCoordinateMapper(info) {
  const inv = invertMatrix(info.outputMatrix);
  if (!inv) return null;
  const sw = 2 * info.halfWidth;
  const sh = 2 * info.halfHeight;
  return (x, y) => {
    const px = x + 0.5;
    const py = y + 0.5;
    const lx = inv[0] * px + inv[2] * py + inv[4];
    const ly = inv[1] * px + inv[3] * py + inv[5];
    return [lx / sw + 0.5, ly / sh + 0.5];
  };
}

function sampleLayerAtNorm(nx, ny, info, source, out) {
  const localX = (nx - 0.5) * 2 * info.halfWidth;
  const localY = (ny - 0.5) * 2 * info.halfHeight;
  const screen = applyMatrixToPoint(info.outputMatrix, localX, localY);
  sampleBilinear(source, info.width, info.height, screen[0], screen[1], out);
}

function applyLiftPass(input, background, fill, state) {
  const amount = clamp(fill, 0, 1);
  if (amount >= 1) return input;
  const base = acquireScratch(state);
  const ctx = base.getContext('2d');
  ctx.drawImage(background, 0, 0);
  ctx.globalCompositeOperation = 'destination-in';
  ctx.drawImage(input, 0, 0);
  if (amount > 0) {
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = amount;
    ctx.drawImage(input, 0, 0);
  }
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  return base;
}

function applyExposurePass(input, info, effect, t, state, bounds) {
  const exposure = Number(effectParam(effect, 'exposure', t, 0));
  const gamma = Number(effectParam(effect, 'gamma', t, 1));
  const offset = Number(effectParam(effect, 'offset', t, 0));
  if (Math.abs(exposure) < 1e-5 && Math.abs(gamma - 1) < 1e-5 && Math.abs(offset) < 1e-6) return input;
  const factor = Math.pow(2, exposure);
  if (Math.abs(gamma - 1) < 1e-5 && Math.abs(offset) < 1e-6) {
    const lut = new Uint8ClampedArray(256);
    for (let i = 0; i < 256; i++) lut[i] = clamp((i / 255) * factor, 0, 1) * 255;
    return lutPass(input, state, bounds, [lut, lut, lut]);
  }
  const invGamma = 1 / Math.max(0.0001, gamma);
  return pixelPass(input, state, bounds, data => {
    for (let i = 0; i < data.length; i += 4) {
      const alpha = data[i + 3] / 255;
      if (!alpha) continue;
      for (let c = 0; c < 3; c++) {
        let value = data[i + c] / 255 + offset * alpha;
        value = Math.pow(Math.max(0, value), invGamma) * factor;
        data[i + c] = clamp(value, 0, 1) * 255;
      }
    }
  });
}

function applySatVibPass(input, effect, t, state, bounds) {
  const saturation = Number(effectParam(effect, 'saturation', t, 0));
  const vib = Number(effectParam(effect, 'vib', t, 1));
  const satFactor = 1 + saturation;
  if (Math.abs(satFactor - 1) < 1e-5 && Math.abs(vib - 1) < 1e-5) return input;
  return pixelPass(input, state, bounds, data => {
    for (let i = 0; i < data.length; i += 4) {
      if (!data[i + 3]) continue;
      const r = data[i] / 255;
      const g = data[i + 1] / 255;
      const b = data[i + 2] / 255;
      const y = 0.299 * r + 0.587 * g + 0.114 * b;
      let u = -0.14713 * r - 0.28886 * g + 0.436 * b;
      let v = 0.615 * r - 0.51499 * g - 0.10001 * b;
      const origSat = Math.min(1, Math.sqrt(u * u + v * v) * 2.5);
      const chroma = satFactor * (1 + (vib - 1) * (1 - origSat));
      u *= chroma;
      v *= chroma;
      data[i] = (y + 1.13983 * v) * 255;
      data[i + 1] = (y - 0.39465 * u - 0.5806 * v) * 255;
      data[i + 2] = (y + 2.03211 * u) * 255;
    }
  });
}

function applyLumaKeyPass(input, effect, t, state, bounds) {
  const lowThreshold = Number(effectParam(effect, 'lowThreshold', t, 0.5));
  const highThreshold = Number(effectParam(effect, 'highThreshold', t, 1));
  const feather = Number(effectParam(effect, 'feather', t, 0));
  const invert = Boolean(effectParam(effect, 'invert', t, false));
  const weighted = Boolean(effectParam(effect, 'weighted', t, true));
  const lowThresholdB = lowThreshold * (1 + feather) - 0.001;
  const lowThresholdA = lowThresholdB - Math.max(feather, 0.00001);
  const highThresholdA = highThreshold * (1 + feather) - feather + 0.001;
  const highThresholdB = highThresholdA + Math.max(feather, 0.00001);
  const wr = weighted ? 0.2126 : 0.3333;
  const wg = weighted ? 0.7152 : 0.3334;
  const wb = weighted ? 0.0722 : 0.3333;
  return pixelPass(input, state, bounds, data => {
    for (let i = 0; i < data.length; i += 4) {
      const alpha = data[i + 3] / 255;
      if (!alpha) continue;
      const luma = (data[i] * wr + data[i + 1] * wg + data[i + 2] * wb) * alpha / 255;
      const lowBlend = smoothStep(lowThresholdA, lowThresholdB, luma);
      const highBlend = 1 - smoothStep(highThresholdA, highThresholdB, luma);
      let key = Math.min(lowBlend, highBlend);
      if (invert) key = 1 - key;
      data[i + 3] = data[i + 3] * key;
    }
  });
}

function applyGradientOverlayPass(input, info, effect, t, state, bounds) {
  const color1 = effectParam(effect, 'color1', t, [1, 0.93, 0.33, 1]);
  const color2 = effectParam(effect, 'color2', t, [1, 0.93, 0.53, 1]);
  const angle = Number(effectParam(effect, 'angle', t, 0)) * Math.PI / 180;
  const offset = effectParam(effect, 'offset', t, [0, 0]);
  const scale = Number(effectParam(effect, 'scale', t, 1));
  const amount = Number(effectParam(effect, 'alpha', t, 0.75));
  const gradType = Math.round(Number(effectParam(effect, 'gradType', t, 0)));
  const blend = Math.round(Number(effectParam(effect, 'blendMode', t, 0)));
  const inv = invertMatrix(info.outputMatrix);
  if (!inv || Math.abs(scale) < 1e-6) return input;
  const out = acquireScratch(state);
  if (!bounds) return out;
  const width = state.width;
  const height = state.height;
  const sw = 2 * info.halfWidth;
  const sh = 2 * info.halfHeight;
  const ox = Number(offset[0] || 0) / 500;
  const oy = Number(offset[1] || 0) / 500;
  const sin = Math.sin(angle);
  const cos = Math.cos(angle);
  const invScale = 1 / scale;
  const dr = color2[0] - color1[0];
  const dg = color2[1] - color1[1];
  const db = color2[2] - color1[2];
  const da = color2[3] - color1[3];
  const c1r = color1[0];
  const c1g = color1[1];
  const c1b = color1[2];
  const c1a = color1[3];
  const source = input.getContext('2d').getImageData(0, 0, width, height).data;
  const outCtx = out.getContext('2d');
  const region = outCtx.createImageData(bounds.w, bounds.h);
  const dest = region.data;
  for (let yy = 0; yy < bounds.h; yy++) {
    const y = bounds.y + yy;
    const py = y + 0.5;
    const rowBase = y * width * 4;
    for (let xx = 0; xx < bounds.w; xx++) {
      const x = bounds.x + xx;
      const px = x + 0.5;
      const u = (inv[0] * px + inv[2] * py + inv[4]) / sw + 0.5;
      const v = (inv[1] * px + inv[3] * py + inv[5]) / sh + 0.5;
      const stx = (u - 0.5 - ox) * invScale;
      const sty = (v - 0.5 - oy) * invScale;
      const rx = stx * sin + sty * cos;
      let gt;
      if (gradType === 0) {
        gt = rx + 0.5;
      } else {
        const ry = -stx * cos + sty * sin;
        if (gradType === 1) gt = Math.sqrt(rx * rx + ry * ry) * 2;
        else if (gradType === 2) gt = positiveMod(Math.atan2(rx, ry) + 6.28, 6.28) / 6.28;
        else gt = rx + 0.5;
      }
      const gtClamped = gt < 0 ? 0 : gt > 1 ? 1 : gt;
      const ca = c1a + da * gtClamped;
      const f = clamp(amount * ca, 0, 1);
      const si = rowBase + x * 4;
      const di = (yy * bounds.w + xx) * 4;
      const sa = source[si + 3];
      dest[di + 3] = sa;
      if (!sa || f <= 0) {
        dest[di] = source[si];
        dest[di + 1] = source[si + 1];
        dest[di + 2] = source[si + 2];
        continue;
      }
      const cr = c1r + dr * gtClamped;
      const cg = c1g + dg * gtClamped;
      const cb = c1b + db * gtClamped;
      const tr = source[si] / 255;
      const tg = source[si + 1] / 255;
      const tb = source[si + 2] / 255;
      let rr;
      let rg;
      let rb;
      if (blend === 1) {
        rr = tr * cr;
        rg = tg * cg;
        rb = tb * cb;
      } else if (blend === 2) {
        rr = 1 - (1 - tr) * (1 - cr);
        rg = 1 - (1 - tg) * (1 - cg);
        rb = 1 - (1 - tb) * (1 - cb);
      } else {
        rr = cr;
        rg = cg;
        rb = cb;
      }
      dest[di] = (tr + (rr - tr) * f) * 255;
      dest[di + 1] = (tg + (rg - tg) * f) * 255;
      dest[di + 2] = (tb + (rb - tb) * f) * 255;
    }
  }
  outCtx.putImageData(region, bounds.x, bounds.y);
  return out;
}
function applySharpenPass(input, info, effect, t, state, bounds) {
  const strength = Number(effectParam(effect, 'strength', t, 1));
  const radius = Number(effectParam(effect, 'radius', t, 1));
  if (Math.abs(strength) < 1e-6 || !bounds) return input;
  if (Math.abs(radius) < 1e-9) return input;
  const width = state.width;
  const height = state.height;
  const source = input.getContext('2d').getImageData(0, 0, width, height).data;
  const out = acquireScratch(state);
  const outCtx = out.getContext('2d');
  const region = outCtx.createImageData(bounds.w, bounds.h);
  const dest = region.data;
  const centerWeight = 1 + strength * 4;
  const sideWeight = -strength;
  if (Number.isInteger(radius) && radius > 0) {
    const r = radius;
    for (let yy = 0; yy < bounds.h; yy++) {
      const y = bounds.y + yy;
      const up = y - r;
      const down = y + r;
      const row = y * width;
      const rowUp = up >= 0 ? up * width : -1;
      const rowDown = down < height ? down * width : -1;
      for (let xx = 0; xx < bounds.w; xx++) {
        const x = bounds.x + xx;
        const ci = (row + x) * 4;
        const ca = source[ci + 3];
        let alpha = ca * centerWeight;
        let pr = source[ci] * ca * centerWeight;
        let pg = source[ci + 1] * ca * centerWeight;
        let pb = source[ci + 2] * ca * centerWeight;
        const ux = x - r;
        if (ux >= 0) {
          const ni = (row + ux) * 4;
          const na = source[ni + 3];
          alpha += na * sideWeight;
          pr += source[ni] * na * sideWeight;
          pg += source[ni + 1] * na * sideWeight;
          pb += source[ni + 2] * na * sideWeight;
        }
        const dx = x + r;
        if (dx < width) {
          const ni = (row + dx) * 4;
          const na = source[ni + 3];
          alpha += na * sideWeight;
          pr += source[ni] * na * sideWeight;
          pg += source[ni + 1] * na * sideWeight;
          pb += source[ni + 2] * na * sideWeight;
        }
        if (rowUp >= 0) {
          const ni = (rowUp + x) * 4;
          const na = source[ni + 3];
          alpha += na * sideWeight;
          pr += source[ni] * na * sideWeight;
          pg += source[ni + 1] * na * sideWeight;
          pb += source[ni + 2] * na * sideWeight;
        }
        if (rowDown >= 0) {
          const ni = (rowDown + x) * 4;
          const na = source[ni + 3];
          alpha += na * sideWeight;
          pr += source[ni] * na * sideWeight;
          pg += source[ni + 1] * na * sideWeight;
          pb += source[ni + 2] * na * sideWeight;
        }
        const di = (yy * bounds.w + xx) * 4;
        alpha = clamp(alpha, 0, 255);
        if (alpha <= 0.001) {
          dest[di] = dest[di + 1] = dest[di + 2] = dest[di + 3] = 0;
        } else {
          dest[di] = clamp(pr / alpha, 0, 255);
          dest[di + 1] = clamp(pg / alpha, 0, 255);
          dest[di + 2] = clamp(pb / alpha, 0, 255);
          dest[di + 3] = alpha;
        }
      }
    }
    outCtx.putImageData(region, bounds.x, bounds.y);
    return out;
  }
  const samples = [new Float32Array(4), new Float32Array(4), new Float32Array(4), new Float32Array(4), new Float32Array(4)];
  for (let yy = 0; yy < bounds.h; yy++) {
    const y = bounds.y + yy;
    for (let xx = 0; xx < bounds.w; xx++) {
      const x = bounds.x + xx;
      sampleBilinear(source, width, height, x + 0.5 - radius, y + 0.5, samples[0]);
      sampleBilinear(source, width, height, x + 0.5 + radius, y + 0.5, samples[1]);
      sampleBilinear(source, width, height, x + 0.5, y + 0.5 + radius, samples[2]);
      sampleBilinear(source, width, height, x + 0.5, y + 0.5 - radius, samples[3]);
      sampleBilinear(source, width, height, x + 0.5, y + 0.5, samples[4]);
      let alpha = samples[4][3] * centerWeight;
      let pr = samples[4][0] * samples[4][3] * centerWeight;
      let pg = samples[4][1] * samples[4][3] * centerWeight;
      let pb = samples[4][2] * samples[4][3] * centerWeight;
      for (let k = 0; k < 4; k++) {
        alpha += samples[k][3] * sideWeight;
        pr += samples[k][0] * samples[k][3] * sideWeight;
        pg += samples[k][1] * samples[k][3] * sideWeight;
        pb += samples[k][2] * samples[k][3] * sideWeight;
      }
      const di = (yy * bounds.w + xx) * 4;
      alpha = clamp(alpha, 0, 255);
      if (alpha <= 0.001) {
        dest[di] = dest[di + 1] = dest[di + 2] = dest[di + 3] = 0;
      } else {
        dest[di] = clamp(pr / alpha, 0, 255);
        dest[di + 1] = clamp(pg / alpha, 0, 255);
        dest[di + 2] = clamp(pb / alpha, 0, 255);
        dest[di + 3] = alpha;
      }
    }
  }
  outCtx.putImageData(region, bounds.x, bounds.y);
  return out;
}

function applyStretch2Pass(input, info, effect, t, state, bounds) {
  const scale = Math.max(0.0001, Number(effectParam(effect, 'scale', t, 1)));
  const angle = Number(effectParam(effect, 'angle', t, 0)) * Math.PI / 180;
  const contentOnly = Boolean(effectParam(effect, 'contentOnly', t, false));
  const mapper = outputCoordinateMapper(info);
  if (!mapper) return input;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return mapPass(input, state, bounds, (x, y, source, out) => {
    const [u, v] = mapper(x, y);
    let sx = u - 0.5;
    let sy = v - 0.5;
    let rx = sx * cos + sy * sin;
    let ry = -sx * sin + sy * cos;
    rx /= scale;
    sx = rx * cos - ry * sin;
    sy = rx * sin + ry * cos;
    sampleLayerAtNorm(sx + 0.5, sy + 0.5, info, source, out);
  }, contentOnly);
}

function applyStretchSegmentPass(input, info, effect, t, state, bounds) {
  const angle = Number(effectParam(effect, 'angle', t, 0)) * Math.PI / 180;
  const stretch = Number(effectParam(effect, 'stretch', t, 10));
  const offset = Number(effectParam(effect, 'offset', t, 0));
  const smooth = Number(effectParam(effect, 'smooth', t, 0));
  const width = state.width;
  const height = state.height;
  const vx = Math.cos(angle);
  const vy = -Math.sin(angle);
  const center = applyMatrixToPoint(info.outputMatrix, 0, 0);
  const cx = center[0] / width;
  const cy = center[1] / height;
  const adjStretch = stretch / 500;
  const edgeK = Math.max(1e-5, smooth * adjStretch);
  const source = input.getContext('2d').getImageData(0, 0, width, height).data;
  const out = acquireScratch(state);
  const outCtx = out.getContext('2d');
  if (!bounds) return out;
  const region = outCtx.createImageData(bounds.w, bounds.h);
  const dest = region.data;
  const sample = new Float32Array(4);
  for (let yy = 0; yy < bounds.h; yy++) {
    const y = bounds.y + yy;
    const sy = (y + 0.5) / height;
    for (let xx = 0; xx < bounds.w; xx++) {
      const x = bounds.x + xx;
      const sx = (x + 0.5) / width;
      const dist = (sx - cx) * vx + (sy - cy) * vy + offset / 1000;
      const absDist = Math.abs(dist);
      const h = Math.max(edgeK - Math.abs(adjStretch - absDist), 0) / edgeK;
      const d = Math.min(adjStretch, absDist) - h * h * h * edgeK / 6;
      const sign = dist < 0 ? -1 : 1;
      const sampleX = (sx - vx * d * sign) * width;
      const sampleY = (sy - vy * d * sign) * height;
      sampleBilinear(source, width, height, sampleX, sampleY, sample);
      const di = (yy * bounds.w + xx) * 4;
      dest[di] = sample[0];
      dest[di + 1] = sample[1];
      dest[di + 2] = sample[2];
      dest[di + 3] = sample[3];
    }
  }
  outCtx.putImageData(region, bounds.x, bounds.y);
  return out;
}

function applyWipe2Pass(input, info, effect, t, state, bounds) {
  const start = Number(effectParam(effect, 'start', t, 0));
  const end = Number(effectParam(effect, 'end', t, 1));
  const angle = Number(effectParam(effect, 'angle', t, 0)) * Math.PI / 180;
  const feather = Number(effectParam(effect, 'feather', t, 0)) / 100;
  const inv = invertMatrix(info.outputMatrix);
  if (!inv) return input;
  const out = acquireScratch(state);
  if (!bounds) return out;
  const vx = Math.cos(angle);
  const vy = -Math.sin(angle);
  const start0 = start - feather;
  const end1 = end + feather;
  const width = state.width;
  const height = state.height;
  const sw = 2 * info.halfWidth;
  const sh = 2 * info.halfHeight;
  const ux = inv[0] / sw;
  const uy = inv[2] / sw;
  const vx2 = inv[1] / sh;
  const vy2 = inv[3] / sh;
  const srcCtx = input.getContext('2d');
  const srcRegion = srcCtx.getImageData(bounds.x, bounds.y, bounds.w, bounds.h);
  const src = srcRegion.data;
  const outCtx = out.getContext('2d');
  const region = outCtx.createImageData(bounds.w, bounds.h);
  const dest = region.data;
  const pVx = vx;
  const pVy = vy;
  for (let yy = 0; yy < bounds.h; yy++) {
    const y = bounds.y + yy;
    const py = y + 0.5;
    let u = (inv[0] * (bounds.x + 0.5) + inv[2] * py + inv[4]) / sw + 0.5;
    let v = (inv[1] * (bounds.x + 0.5) + inv[3] * py + inv[5]) / sh + 0.5;
    for (let xx = 0; xx < bounds.w; xx++) {
      const p = (u - 0.5) * pVx + (v - 0.5) * pVy + 0.5;
      let p0;
      if (start0 === start) p0 = p < start0 ? 0 : 1;
      else {
        const t0 = clamp((p - start0) / (start - start0), 0, 1);
        p0 = t0 * t0 * (3 - 2 * t0);
      }
      let p1;
      if (end === end1) p1 = 1 - (p < end ? 0 : 1);
      else {
        const t1 = clamp((p - end) / (end1 - end), 0, 1);
        p1 = 1 - (t1 * t1 * (3 - 2 * t1));
      }
      const si = (yy * bounds.w + xx) * 4;
      const di = si;
      const alpha = src[si + 3] * p0 * p1;
      if (alpha <= 0.001) {
        dest[di] = dest[di + 1] = dest[di + 2] = dest[di + 3] = 0;
      } else {
        dest[di] = src[si];
        dest[di + 1] = src[si + 1];
        dest[di + 2] = src[si + 2];
        dest[di + 3] = alpha;
      }
      u += ux;
      v += vx2;
    }
  }
  outCtx.putImageData(region, bounds.x, bounds.y);
  return out;
}

function applyMirrorPass(input, info, effect, t, state, bounds) {
  const type = Math.round(Number(effectParam(effect, 'type', t, 0)));
  const blend = Math.round(Number(effectParam(effect, 'blendMode', t, 0)));
  const alpha = clamp(Number(effectParam(effect, 'alpha', t, 1)), 0, 1);
  const offset = Number(effectParam(effect, 'offset', t, 0));
  const inv = invertMatrix(info.outputMatrix);
  if (!inv) return input;
  const out = acquireScratch(state);
  if (!bounds) return out;
  const width = state.width;
  const height = state.height;
  const sw = 2 * info.halfWidth;
  const sh = 2 * info.halfHeight;
  const m = info.outputMatrix;
  const source = input.getContext('2d').getImageData(0, 0, width, height).data;
  const outCtx = out.getContext('2d');
  const region = outCtx.createImageData(bounds.w, bounds.h);
  const dest = region.data;
  const mir = new Float32Array(4);
  const m0s = m[0] * sw;
  const m1s = m[1] * sw;
  const m2s = m[2] * sh;
  const m3s = m[3] * sh;
  const inv0s = inv[0] / sw;
  const inv2s = inv[2] / sw;
  const inv1s = inv[1] / sh;
  const inv3s = inv[3] / sh;
  const flipX = type !== 1;
  const flipY = type === 1;
  for (let yy = 0; yy < bounds.h; yy++) {
    const y = bounds.y + yy;
    const py = y + 0.5;
    let u = (inv[0] * (bounds.x + 0.5) + inv[2] * py + inv[4]) / sw + 0.5;
    let v = (inv[1] * (bounds.x + 0.5) + inv[3] * py + inv[5]) / sh + 0.5;
    for (let xx = 0; xx < bounds.w; xx++) {
      const x = bounds.x + xx;
      const su = flipX ? 1 - u + offset : u;
      const sv = flipY ? 1 - v + offset : v;
      const screenX = m0s * (su - 0.5) + m2s * (sv - 0.5) + m[4];
      const screenY = m1s * (su - 0.5) + m3s * (sv - 0.5) + m[5];
      sampleBilinear(source, width, height, screenX, screenY, mir);
      const oi = (y * width + x) * 4;
      const di = (yy * bounds.w + xx) * 4;
      const ta = source[oi + 3] / 255;
      const ca = mir[3] / 255;
      const tr = source[oi] / 255;
      const tg = source[oi + 1] / 255;
      const tb = source[oi + 2] / 255;
      const cr = mir[0] / 255;
      const cg = mir[1] / 255;
      const cb = mir[2] / 255;
      let ra = ca;
      let pr = cr * ca;
      let pg = cg * ca;
      let pb = cb * ca;
      if (blend === 1) {
        ra = ta;
        pr = tr * cr * ca * ta;
        pg = tg * cg * ca * ta;
        pb = tb * cb * ca * ta;
      } else if (blend === 2) {
        ra = ta;
        pr = (1 - (1 - tr) * (1 - cr * ca)) * ta;
        pg = (1 - (1 - tg) * (1 - cg * ca)) * ta;
        pb = (1 - (1 - tb) * (1 - cb * ca)) * ta;
      } else if (blend === 3) {
        ra = ta * (1 - ca) + ca;
        pr = tr * ta * (1 - ca) + cr * ca;
        pg = tg * ta * (1 - ca) + cg * ca;
        pb = tb * ta * (1 - ca) + cb * ca;
      } else if (blend === 4) {
        ra = ca * (1 - ta) + ta;
        pr = cr * ca * (1 - ta) + tr * ta;
        pg = cg * ca * (1 - ta) + tg * ta;
        pb = cb * ca * (1 - ta) + tb * ta;
      }
      const outA = (1 - alpha) * ta + alpha * ra;
      if (outA <= 1e-6) {
        dest[di] = dest[di + 1] = dest[di + 2] = dest[di + 3] = 0;
      } else {
        dest[di] = ((1 - alpha) * tr * ta + alpha * pr) / outA * 255;
        dest[di + 1] = ((1 - alpha) * tg * ta + alpha * pg) / outA * 255;
        dest[di + 2] = ((1 - alpha) * tb * ta + alpha * pb) / outA * 255;
        dest[di + 3] = outA * 255;
      }
      u += inv0s;
      v += inv1s;
    }
  }
  outCtx.putImageData(region, bounds.x, bounds.y);
  return out;
}

function hsvToRgb(hue, saturation, value) {
  const c = value * saturation;
  const x = c * (1 - Math.abs(((hue * 6) % 2 + 2) % 2 - 1));
  const m = value - c;
  let r = 0;
  let g = 0;
  let b = 0;
  const sector = Math.floor(hue * 6) % 6;
  if (sector === 0) { r = c; g = x; b = 0; }
  else if (sector === 1) { r = x; g = c; b = 0; }
  else if (sector === 2) { r = 0; g = c; b = x; }
  else if (sector === 3) { r = 0; g = x; b = c; }
  else if (sector === 4) { r = x; g = 0; b = c; }
  else { r = c; g = 0; b = x; }
  return [r + m, g + m, b + m];
}

function applyColorHotPass(input, info, effect, t, state, bounds) {
  const color = effectParam(effect, 'color', t, [0, 1, 0]);
  const tint = effectParam(effect, 'tint', t, [60, 1, 0]);
  const hue = Number(color[0] || 0) / 360;
  const saturation = Number(color[1] || 0);
  const gamma = Number(color[2] || 0) + 1;
  const lightHue = Number(tint[0] || 0) / 360;
  const lightSat = Number(tint[1] || 0);
  const cutoff = clamp(Number(tint[2] || 0) / 2 + 0.5, 0.001, 0.999);
  const dark = hsvToRgb(hue, saturation, 1);
  const baseColor = dark;
  const light = hsvToRgb(lightHue, lightSat, 1);
  const invGamma = 1 / Math.max(0.0001, gamma);
  const size = 1024;
  const lutR = new Uint8ClampedArray(size);
  const lutG = new Uint8ClampedArray(size);
  const lutB = new Uint8ClampedArray(size);
  for (let index = 0; index < size; index++) {
    const luminance = Math.pow(index / (size - 1), invGamma);
    let br;
    let bg;
    let bb;
    if (luminance < cutoff) {
      const tMix = luminance / cutoff;
      br = dark[0] + (baseColor[0] - dark[0]) * tMix;
      bg = dark[1] + (baseColor[1] - dark[1]) * tMix;
      bb = dark[2] + (baseColor[2] - dark[2]) * tMix;
    } else {
      const tMix = (luminance - cutoff) / (1 - cutoff);
      br = baseColor[0] + (light[0] - baseColor[0]) * tMix;
      bg = baseColor[1] + (light[1] - baseColor[1]) * tMix;
      bb = baseColor[2] + (light[2] - baseColor[2]) * tMix;
    }
    const u = -0.14713 * br - 0.28886 * bg + 0.436 * bb;
    const v = 0.615 * br - 0.51499 * bg - 0.10001 * bb;
    const u2 = u * luminance;
    const v2 = v * luminance;
    br = luminance + 1.13983 * v2;
    bg = luminance - 0.39465 * u2 - 0.5806 * v2;
    bb = luminance + 2.03211 * u2;
    const shineAmount = Math.pow(Math.max(0, (luminance - 0.85) / 0.15), 2) * Math.max(0, saturation);
    br += (1 - br) * shineAmount;
    bg += (1 - bg) * shineAmount;
    bb += (1 - bb) * shineAmount;
    lutR[index] = clamp(br, 0, 1) * 255;
    lutG[index] = clamp(bg, 0, 1) * 255;
    lutB[index] = clamp(bb, 0, 1) * 255;
  }
  if (!bounds) return input;
  const ctx = input.getContext('2d');
  const region = ctx.getImageData(bounds.x, bounds.y, bounds.w, bounds.h);
  const data = region.data;
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    const index = (218 * data[i] + 732 * data[i + 1] + 74 * data[i + 2]) >> 8;
    data[i] = lutR[index];
    data[i + 1] = lutG[index];
    data[i + 2] = lutB[index];
  }
  ctx.putImageData(region, bounds.x, bounds.y);
  return input;
}

function applyGaussianBlurPass(input, info, effect, t, state) {
  const strength = Number(effectParam(effect, 'strength', t, 0.15));
  if (strength <= 0.0001) return input;
  const sx = Math.hypot(info.outputMatrix[0], info.outputMatrix[1]);
  const sy = Math.hypot(info.outputMatrix[2], info.outputMatrix[3]);
  const length = Math.hypot(2 * info.halfWidth * sx, 2 * info.halfHeight * sy);
  const sigma = clamp(strength * 0.02215 * length, 0, 240);
  if (sigma < 0.05) return input;
  return filterPass(input, state, `blur(${sigma.toFixed(2)}px)`);
}

function applyTilePass(input, info, effect, t, state, bounds) {
  const scale = Number(effectParam(effect, 'scale', t, 1));
  const phase = Number(effectParam(effect, 'phase', t, 0));
  const angle = Number(effectParam(effect, 'angle', t, 0));
  const mirror = Boolean(effectParam(effect, 'mirror', t, false));
  const vertical = Boolean(effectParam(effect, 'vertoffs', t, false));
  const inv = invertMatrix(info.outputMatrix);
  if (!inv) return input;
  const width = state.width;
  const height = state.height;
  const sw = 2 * info.halfWidth;
  const sh = 2 * info.halfHeight;
  const m = info.outputMatrix;
  const aspect = info.halfWidth / Math.max(1e-6, info.halfHeight);
  const rad = angle * Math.PI / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const scaleX = scale + 4 / width;
  const scaleY = scale + 4 / height;
  const safeScaleX = Math.abs(scaleX) < 1e-4 ? (scaleX < 0 ? -1e-4 : 1e-4) : scaleX;
  const safeScaleY = Math.abs(scaleY) < 1e-4 ? (scaleY < 0 ? -1e-4 : 1e-4) : scaleY;
  const out = acquireScratch(state);
  if (!bounds) return out;
  const source = input.getContext('2d').getImageData(0, 0, width, height).data;
  const outCtx = out.getContext('2d');
  const region = outCtx.createImageData(bounds.w, bounds.h);
  const dest = region.data;
  const sample = new Float32Array(4);
  for (let yy = 0; yy < bounds.h; yy++) {
    const y = bounds.y + yy;
    const py = y + 0.5;
    for (let xx = 0; xx < bounds.w; xx++) {
      const x = bounds.x + xx;
      const px = x + 0.5;
      let u = (inv[0] * px + inv[2] * py + inv[4]) / sw + 0.5;
      let v = (inv[1] * px + inv[3] * py + inv[5]) / sh + 0.5;
      if (vertical) {
        v += positiveMod(u, 2) >= 1 ? phase : 0;
      } else {
        u += positiveMod(v, 2) >= 1 ? phase : 0;
      }
      if (mirror) {
        u = Math.abs(positiveMod(u - 1, 2) - 1);
        v = Math.abs(positiveMod(v - 1, 2) - 1);
      } else {
        u = positiveMod(u, 1);
        v = positiveMod(v, 1);
      }
      let cu = (u - 0.5) / safeScaleX;
      let cv = (v - 0.5) / safeScaleY;
      cu *= aspect;
      const ru = cos * cu + sin * cv;
      const rv = -sin * cu + cos * cv;
      cu = ru / aspect + 0.5;
      cv = rv + 0.5;
      const lx = (cu - 0.5) * sw;
      const ly = (cv - 0.5) * sh;
      sampleBilinear(source, width, height, m[0] * lx + m[2] * ly + m[4], m[1] * lx + m[3] * ly + m[5], sample);
      const di = (yy * bounds.w + xx) * 4;
      const alpha = sample[3];
      if (alpha <= 0.001) {
        dest[di] = dest[di + 1] = dest[di + 2] = dest[di + 3] = 0;
      } else {
        dest[di] = sample[0];
        dest[di + 1] = sample[1];
        dest[di + 2] = sample[2];
        dest[di + 3] = alpha;
      }
    }
  }
  outCtx.putImageData(region, bounds.x, bounds.y);
  return out;
}

function applyOffsetPass(input, info, effect, t, state, bounds) {
  const offset = effectParam(effect, 'offset', t, [0, 0]);
  const ox = Number(offset[0] || 0);
  const oy = Number(offset[1] || 0);
  const feather = Number(effectParam(effect, 'feather', t, 0));
  const useMask = Boolean(effectParam(effect, 'mask', t, false));
  if ((Math.abs(ox) < 1e-5 && Math.abs(oy) < 1e-5) || !bounds) return input;
  const inv = invertMatrix(info.outputMatrix);
  if (!inv) return input;
  const width = state.width;
  const height = state.height;
  const sw = 2 * info.halfWidth;
  const sh = 2 * info.halfHeight;
  const shiftX = -ox / 1000;
  const shiftY = oy / 1000;
  let fx = 1;
  let fy = 1;
  if (feather > 0.0001) {
    fx = Math.max(0, (0.5 - Math.abs(positiveMod(ox / 1000, 1) - 0.5)) * 2 * feather);
    fy = Math.max(0, (0.5 - Math.abs(positiveMod(oy / 1000, 1) - 0.5)) * 2 * feather);
  }
  const source = input.getContext('2d').getImageData(0, 0, width, height).data;
  const out = acquireScratch(state);
  const outCtx = out.getContext('2d');
  const region = outCtx.createImageData(bounds.w, bounds.h);
  const dest = region.data;
  const sample = new Float32Array(4);
  const m = info.outputMatrix;
  for (let yy = 0; yy < bounds.h; yy++) {
    const y = bounds.y + yy;
    for (let xx = 0; xx < bounds.w; xx++) {
      const x = bounds.x + xx;
      const px = x + 0.5;
      const py = y + 0.5;
      const u = (inv[0] * px + inv[2] * py + inv[4]) / sw + 0.5;
      const v = (inv[1] * px + inv[3] * py + inv[5]) / sh + 0.5;
      const su = positiveMod(u + shiftX, 1);
      const sv = positiveMod(v + shiftY, 1);
      let featherAmount = 1;
      if (feather > 0.0001) {
        const fxs = fx > 1e-6 ? smoothStep(0, fx, Math.min(su, 1 - su)) : 1;
        const fys = fy > 1e-6 ? smoothStep(0, fy, Math.min(sv, 1 - sv)) : 1;
        featherAmount = fxs * fys;
      }
      const lx = (su - 0.5) * sw;
      const ly = (sv - 0.5) * sh;
      sampleBilinear(source, width, height, m[0] * lx + m[2] * ly + m[4], m[1] * lx + m[3] * ly + m[5], sample);
      const si = (y * width + x) * 4;
      const origA = source[si + 3] / 255;
      const sampleA = sample[3] / 255;
      const maskFactor = useMask ? origA : (u >= 0 && u <= 1 && v >= 0 && v <= 1 ? 1 : 0);
      const overWeight = origA * (1 - featherAmount);
      const sampleWeight = sampleA * featherAmount * maskFactor;
      const outA = overWeight + sampleWeight;
      const di = (yy * bounds.w + xx) * 4;
      if (outA <= 0.001) {
        dest[di] = 0;
        dest[di + 1] = 0;
        dest[di + 2] = 0;
        dest[di + 3] = 0;
      } else {
        dest[di] = (source[si] * overWeight + sample[0] * sampleWeight) / outA;
        dest[di + 1] = (source[si + 1] * overWeight + sample[1] * sampleWeight) / outA;
        dest[di + 2] = (source[si + 2] * overWeight + sample[2] * sampleWeight) / outA;
        dest[di + 3] = outA * 255;
      }
    }
  }
  outCtx.putImageData(region, bounds.x, bounds.y);
  return out;
}

function resolveWaveWarp(effect, t) {
  const m2 = Number(effectParam(effect, 'm2', t, 4));
  if (Math.abs(m2) < 1e-6) return null;
  const a1d = Number(effectParam(effect, 'a1d', t, 0));
  const a2d = Number(effectParam(effect, 'a2d', t, 90));
  const a1 = a1d * Math.PI / 180;
  const a2 = (a1d + a2d) * Math.PI / 180;
  return {
    m1: Number(effectParam(effect, 'm1', t, 20)),
    m2,
    cos1: Math.cos(a1),
    sin1: Math.sin(a1),
    cos2: Math.cos(a2),
    sin2: Math.sin(a2),
    damping: Number(effectParam(effect, 'damping', t, 0)),
    dampingSpace: Number(effectParam(effect, 'dampingSpace', t, 0)),
    dampingOrigin: Number(effectParam(effect, 'dampingOrigin', t, 0.5)),
    screenSpace: Boolean(effectParam(effect, 'screenSpace', t, false)),
    phase: Number(effectParam(effect, 'phase', t, 0))
  };
}

function applyWaveWarpChainPass(input, effects, info, state, bounds) {
  if (!bounds) return input;
  const width = state.width;
  const height = state.height;
  const inv = invertMatrix(info.outputMatrix);
  const sw = 2 * info.halfWidth;
  const sh = 2 * info.halfHeight;
  const warps = [];
  for (const effect of effects) {
    const warp = resolveWaveWarp(effect, info.tNorm);
    if (!warp) continue;
    if (!warp.screenSpace && !inv) continue;
    warp.m2damp = warp.m2 / 100;
    warp.phaseRad = warp.phase * 6.28318;
    warp.hasDamping = Math.abs(warp.damping) > 1e-9;
    warp.hasDampingSpace = Math.abs(warp.dampingSpace) > 1e-9;
    if (!warp.screenSpace) {
      warp.ax = inv[0] * width / sw;
      warp.ay = inv[2] * height / sw;
      warp.az = inv[4] / sw + 0.5;
      warp.bx = inv[1] * width / sh;
      warp.by = inv[3] * height / sh;
      warp.bz = inv[5] / sh + 0.5;
    }
    warps.push(warp);
  }
  if (!warps.length) return input;
  const out = acquireScratch(state);
  const source = input.getContext('2d').getImageData(0, 0, width, height).data;
  const outCtx = out.getContext('2d');
  const region = outCtx.createImageData(bounds.w, bounds.h);
  const dest = region.data;
  const sample = new Float32Array(4);
  for (let yy = 0; yy < bounds.h; yy++) {
    const y = bounds.y + yy;
    for (let xx = 0; xx < bounds.w; xx++) {
      const x = bounds.x + xx;
      const di = (yy * bounds.w + xx) * 4;
      let qx = (x + 0.5) / width;
      let qy = (y + 0.5) / height;
      for (let wi = warps.length - 1; wi >= 0; wi--) {
        const warp = warps[wi];
        let stx;
        let sty;
        if (warp.screenSpace) {
          stx = qx;
          sty = qy;
        } else {
          stx = qx * warp.ax + qy * warp.ay + warp.az;
          sty = qx * warp.bx + qy * warp.by + warp.bz;
        }
        const rawP = stx * warp.cos1 - sty * warp.sin1;
        let space = warp.m1;
        if (warp.hasDampingSpace) {
          let spaceDamp = 1;
          if (warp.dampingSpace < 0) {
            spaceDamp = 1 - clamp(Math.abs(rawP - warp.dampingOrigin), 0, 1) * (-warp.dampingSpace);
          } else {
            spaceDamp = 1 - (1 - clamp(Math.abs(rawP - warp.dampingOrigin), 0, 1)) * warp.dampingSpace;
          }
          space *= spaceDamp;
        }
        const p = rawP * space;
        let damp = 1;
        if (warp.hasDamping) {
          const ddist = Math.abs(space) > 1e-6 ? Math.abs(rawP) : 0;
          if (warp.damping < 0) {
            damp = 1 - clamp(Math.abs(ddist - warp.dampingOrigin), 0, 1) * (-warp.damping);
          } else {
            damp = 1 - (1 - clamp(Math.abs(ddist - warp.dampingOrigin), 0, 1)) * warp.damping;
          }
        }
        const amplitude = warp.m2damp * damp * fastSin(p + warp.phaseRad);
        qx += warp.cos2 * amplitude;
        qy -= warp.sin2 * amplitude;
      }
      sampleBilinear(source, width, height, qx * width, qy * height, sample);
      const alpha = sample[3];
      if (alpha <= 0.001) {
        dest[di] = 0;
        dest[di + 1] = 0;
        dest[di + 2] = 0;
        dest[di + 3] = 0;
      } else {
        dest[di] = sample[0];
        dest[di + 1] = sample[1];
        dest[di + 2] = sample[2];
        dest[di + 3] = alpha;
      }
    }
  }
  outCtx.putImageData(region, bounds.x, bounds.y);
  return out;
}

function applyCircularRipplePass(input, info, effect, t, state, bounds, sourceCache) {
  const strength = Number(effectParam(effect, 'strength', t, 0.025));
  const frequency = Number(effectParam(effect, 'frequency', t, 20));
  const radius = Number(effectParam(effect, 'radius', t, 0.3));
  const feather = Number(effectParam(effect, 'feather', t, 0.1));
  const phase = Number(effectParam(effect, 'phase', t, 0));
  const centerPoint = effectParam(effect, 'centerPoint', t, [0, 0]);
  if (Math.abs(strength) < 1e-7) return input;
  const width = state.width;
  const height = state.height;
  const aspect = height / Math.max(1, width);
  const center = applyMatrixToPoint(info.outputMatrix, 0, 0);
  const lcx = center[0] / width;
  const lcy = center[1] / height;
  const originX = lcx + Number(centerPoint[0] || 0) / 1000;
  const originY = lcy - Number(centerPoint[1] || 0) / 1000;
  const featherSize = radius * 0.5 * feather;
  const innerRadius = Math.max(0, radius - featherSize);
  const outerRadius = Math.max(innerRadius + 0.00001, radius + featherSize);
  const source = sourceCache.data;
  return mapPass(input, state, bounds, (x, y, _src, out) => {
    const snx = (x + 0.5) / width;
    const sny = (y + 0.5) / height;
    let dx = snx - originX;
    let dy = (sny - originY) * aspect;
    const dist = Math.hypot(dx, dy);
    const damping = smoothStep(outerRadius, innerRadius, dist);
    if (damping > 0 && dist > 1e-6) {
      const wave = fastSin(dist * frequency * Math.PI * 2 + phase * Math.PI * 2);
      const amount = wave * strength / 2 * damping;
      dx += (dx / dist) * amount;
      dy += (dy / dist) * amount;
    }
    dy /= aspect;
    sampleBilinear(source, width, height, (originX + dx) * width, (originY + dy) * height, out);
  });
}

let sineTable = null;
const NOISE_SIZE = 256;
let noiseTable = null;
const SIMPLEX_GRAD3 = [
  [1, 1, 0], [-1, 1, 0], [1, -1, 0], [-1, -1, 0],
  [1, 0, 1], [-1, 0, 1], [1, 0, -1], [-1, 0, -1],
  [0, 1, 1], [0, -1, 1], [0, 1, -1], [0, -1, -1]
];
const SIMPLEX_PERM_BASE = [
  151, 160, 137, 91, 90, 15, 131, 13, 201, 95, 96, 53, 194, 233, 7, 225,
  140, 36, 103, 30, 69, 142, 8, 99, 37, 240, 21, 10, 23, 190, 6, 148,
  247, 120, 234, 75, 0, 26, 197, 62, 94, 252, 219, 203, 117, 35, 11, 32,
  57, 177, 33, 88, 237, 149, 56, 87, 174, 20, 125, 136, 171, 168, 68, 175,
  74, 165, 71, 134, 139, 48, 27, 166, 77, 146, 158, 231, 83, 111, 229, 122,
  60, 211, 133, 230, 220, 105, 92, 41, 55, 46, 245, 40, 244, 102, 143, 54,
  65, 25, 63, 161, 1, 216, 80, 73, 209, 76, 132, 187, 208, 89, 18, 169,
  200, 196, 135, 130, 116, 188, 159, 86, 164, 100, 109, 198, 173, 186, 3, 64,
  52, 217, 226, 250, 124, 123, 5, 202, 38, 147, 118, 126, 255, 82, 85, 212,
  207, 206, 59, 227, 47, 16, 58, 17, 182, 189, 28, 42, 223, 183, 170, 213,
  119, 248, 152, 2, 44, 154, 163, 70, 221, 153, 101, 155, 167, 43, 172, 9,
  129, 22, 39, 253, 19, 98, 108, 110, 79, 113, 224, 232, 178, 185, 112, 104,
  218, 246, 97, 228, 251, 34, 242, 193, 238, 210, 144, 12, 191, 179, 162, 241,
  81, 51, 145, 235, 249, 14, 239, 107, 49, 192, 214, 31, 181, 199, 106, 157,
  184, 84, 204, 176, 115, 121, 50, 45, 127, 4, 150, 254, 138, 236, 205, 93,
  222, 114, 67, 29, 24, 72, 243, 141, 128, 195, 78, 66, 215, 61, 156, 180
];
const SIMPLEX_PERM = Array.from({ length: 512 }, (_, i) => SIMPLEX_PERM_BASE[i % 255]);
const SIMPLEX_PERM12 = SIMPLEX_PERM.map(value => value % 12);

function simplexNoise3D(xin, yin, zin) {
  const F3 = 1 / 3;
  const G3 = 1 / 6;
  const s = (xin + yin + zin) * F3;
  const i = Math.floor(xin + s);
  const j = Math.floor(yin + s);
  const k = Math.floor(zin + s);
  const t = (i + j + k) * G3;
  const x0 = xin - (i - t);
  const y0 = yin - (j - t);
  const z0 = zin - (k - t);
  let i1 = 0;
  let j1 = 0;
  let k1 = 0;
  let i2 = 0;
  let j2 = 0;
  let k2 = 0;
  if (x0 >= y0) {
    if (y0 >= z0) {
      i1 = 1; i2 = 1; j2 = 1;
    } else if (x0 >= z0) {
      i1 = 1; i2 = 1; k2 = 1;
    } else {
      k1 = 1; i2 = 1; k2 = 1;
    }
  } else if (y0 < z0) {
    k1 = 1; j2 = 1; k2 = 1;
  } else if (x0 < z0) {
    j1 = 1; j2 = 1; k2 = 1;
  } else {
    j1 = 1; i2 = 1; j2 = 1;
  }
  const x1 = x0 - i1 + G3;
  const y1 = y0 - j1 + G3;
  const z1 = z0 - k1 + G3;
  const x2 = x0 - i2 + 2 * G3;
  const y2 = y0 - j2 + 2 * G3;
  const z2 = z0 - k2 + 2 * G3;
  const x3 = x0 - 1 + 3 * G3;
  const y3 = y0 - 1 + 3 * G3;
  const z3 = z0 - 1 + 3 * G3;
  const ii = i & 255;
  const jj = j & 255;
  const kk = k & 255;
  const gi0 = SIMPLEX_PERM12[ii + SIMPLEX_PERM[jj + SIMPLEX_PERM[kk]]];
  const gi1 = SIMPLEX_PERM12[ii + i1 + SIMPLEX_PERM[jj + j1 + SIMPLEX_PERM[kk + k1]]];
  const gi2 = SIMPLEX_PERM12[ii + i2 + SIMPLEX_PERM[jj + j2 + SIMPLEX_PERM[kk + k2]]];
  const gi3 = SIMPLEX_PERM12[ii + 1 + SIMPLEX_PERM[jj + 1 + SIMPLEX_PERM[kk + 1]]];
  let n0 = 0;
  let n1 = 0;
  let n2 = 0;
  let n3 = 0;
  let tt = 0.6 - x0 * x0 - y0 * y0 - z0 * z0;
  if (tt > 0) {
    const g = SIMPLEX_GRAD3[gi0];
    tt *= tt;
    n0 = tt * tt * (g[0] * x0 + g[1] * y0 + g[2] * z0);
  }
  tt = 0.6 - x1 * x1 - y1 * y1 - z1 * z1;
  if (tt > 0) {
    const g = SIMPLEX_GRAD3[gi1];
    tt *= tt;
    n1 = tt * tt * (g[0] * x1 + g[1] * y1 + g[2] * z1);
  }
  tt = 0.6 - x2 * x2 - y2 * y2 - z2 * z2;
  if (tt > 0) {
    const g = SIMPLEX_GRAD3[gi2];
    tt *= tt;
    n2 = tt * tt * (g[0] * x2 + g[1] * y2 + g[2] * z2);
  }
  tt = 0.6 - x3 * x3 - y3 * y3 - z3 * z3;
  if (tt > 0) {
    const g = SIMPLEX_GRAD3[gi3];
    tt *= tt;
    n3 = tt * tt * (g[0] * x3 + g[1] * y3 + g[2] * z3);
  }
  return 32 * (n0 + n1 + n2 + n3);
}

function fastSin(value) {
  if (!sineTable) {
    sineTable = new Float32Array(4096);
    for (let i = 0; i < 4096; i++) sineTable[i] = Math.sin(i * Math.PI * 2 / 4096);
  }
  const index = Math.floor(value * (4096 / (Math.PI * 2))) & 4095;
  return sineTable[index];
}

function hashNoise(x, y, seed) {
  let n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453123;
  n -= Math.floor(n);
  return n * 2 - 1;
}

function ensureNoiseTable() {
  if (noiseTable) return;
  noiseTable = new Float32Array(NOISE_SIZE * NOISE_SIZE);
  for (let y = 0; y < NOISE_SIZE; y++) {
    for (let x = 0; x < NOISE_SIZE; x++) {
      noiseTable[y * NOISE_SIZE + x] = hashNoise(x, y, 0);
    }
  }
}

function valueNoise(x, y, seed) {
  ensureNoiseTable();
  const offsetX = (seed * 37.17) % NOISE_SIZE;
  const offsetY = (seed * 91.73) % NOISE_SIZE;
  const px = x + offsetX;
  const py = y + offsetY;
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const fx = px - ix;
  const fy = py - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const x0 = ix & (NOISE_SIZE - 1);
  const x1 = (ix + 1) & (NOISE_SIZE - 1);
  const y0 = (iy & (NOISE_SIZE - 1)) * NOISE_SIZE;
  const y1 = ((iy + 1) & (NOISE_SIZE - 1)) * NOISE_SIZE;
  const a = noiseTable[y0 + x0];
  const b = noiseTable[y0 + x1];
  const c = noiseTable[y1 + x0];
  const d = noiseTable[y1 + x1];
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

function turbulenceNoise(x, y, octaves, parallaxX, parallaxY, evolution) {
  let value = 0;
  let amplitude = 0.5;
  let px = x;
  let py = y;
  const count = Math.max(1, Math.min(8, Math.round(octaves)));
  for (let i = 0; i < count; i++) {
    value += amplitude * Math.abs(valueNoise(px, py, evolution + i * 17.31));
    px *= 2;
    py *= 2;
    px += parallaxX;
    py += parallaxY;
    amplitude *= 0.5;
  }
  return value;
}

function applyTurbulentPass(input, info, effect, t, state, bounds, sourceCache) {
  const intensity = Number(effectParam(effect, 'intensity', t, 0.25));
  if (Math.abs(intensity) < 1e-5 || !bounds) return input;
  const position = effectParam(effect, 'position', t, [0, 0]);
  const parallax = effectParam(effect, 'parr', t, [0, 0]);
  const evolution = Number(effectParam(effect, 'evolution', t, 0));
  const direction = Math.round(Number(effectParam(effect, 'direction', t, 3)));
  const scale = Number(effectParam(effect, 'scale', t, 1));
  const stretch = Number(effectParam(effect, 'stretch', t, 0));
  const seed = Number(effectParam(effect, 'seed', t, 0));
  const screenSpace = Boolean(effectParam(effect, 'screenSpace', t, false));
  const octaves = Number(effectParam(effect, 'octaves', t, 6));
  const offs = Number(effectParam(effect, 'offs', t, 0));
  const inv = screenSpace ? null : invertMatrix(info.outputMatrix);
  if (!screenSpace && !inv) return input;
  const width = state.width;
  const height = state.height;
  const aspect = screenSpace ? width / height : (2 * info.halfWidth) / Math.max(1, 2 * info.halfHeight);
  const scaleX = stretch < 0 ? scale - stretch : scale;
  const scaleY = stretch < 0 ? scale : scale + stretch;
  const parallaxX = Number(parallax[0] || 0) / 100 * -1;
  const parallaxY = Number(parallax[1] || 0) / 100;
  const posX = Number(position[0] || 0) * -1 / 500;
  const posY = Number(position[1] || 0) / 500;
  const source = sourceCache.data;
  const sw = 2 * info.halfWidth;
  const sh = 2 * info.halfHeight;
  const inv0 = inv ? inv[0] : 0;
  const inv1 = inv ? inv[1] : 0;
  const inv2 = inv ? inv[2] : 0;
  const inv3 = inv ? inv[3] : 0;
  const inv4 = inv ? inv[4] : 0;
  const inv5 = inv ? inv[5] : 0;
  const out = acquireScratch(state);
  const outCtx = out.getContext('2d');
  const region = outCtx.createImageData(bounds.w, bounds.h);
  const dest = region.data;
  const step = Math.abs(scale) > 8 ? 2 : 4;
  const cols = Math.ceil(bounds.w / step) + 1;
  const rows = Math.ceil(bounds.h / step) + 1;
  const pGrid = new Float32Array(cols * rows);
  const qGrid = new Float32Array(cols * rows);
  const noiseScale = intensity * 2;
  const computeNoise = (x, y) => {
    const snx = (x + 0.5) / width;
    const sny = (y + 0.5) / height;
    let u;
    let v;
    if (screenSpace) {
      u = snx;
      v = sny;
    } else {
      const px = x + 0.5;
      const py = y + 0.5;
      u = (inv0 * px + inv2 * py + inv4) / sw + 0.5;
      v = (inv1 * px + inv3 * py + inv5) / sh + 0.5;
    }
    const stx = (screenSpace ? snx : u) * aspect + posX;
    const sty = (screenSpace ? sny : v) + posY;
    const nx = (stx - 0.5) * scaleX + 0.5;
    const ny = (sty - 0.5) * scaleY + 0.5;
    const p = (turbulenceNoise(nx, ny, octaves, parallaxX, parallaxY, evolution + 7391.935 * seed) + offs - 0.25) * noiseScale;
    const q = direction === 2
      ? (turbulenceNoise(nx, ny, octaves, parallaxX, parallaxY, evolution + 3937.7249 * (seed + 6.3379)) + offs - 0.25) * noiseScale
      : 0;
    return [u, v, p, q];
  };
  const uGrid = new Float32Array(cols * rows);
  const vGrid = new Float32Array(cols * rows);
  for (let gy = 0; gy < rows; gy++) {
    const y = Math.min(bounds.y + gy * step, bounds.y + bounds.h - 1);
    for (let gx = 0; gx < cols; gx++) {
      const x = Math.min(bounds.x + gx * step, bounds.x + bounds.w - 1);
      const values = computeNoise(x, y);
      const index = gy * cols + gx;
      uGrid[index] = values[0];
      vGrid[index] = values[1];
      pGrid[index] = values[2];
      qGrid[index] = values[3];
    }
  }
  const m0 = info.outputMatrix[0];
  const m1 = info.outputMatrix[1];
  const m2 = info.outputMatrix[2];
  const m3 = info.outputMatrix[3];
  const m4 = info.outputMatrix[4];
  const m5 = info.outputMatrix[5];
  const sample = new Float32Array(4);
  for (let yy = 0; yy < bounds.h; yy++) {
    const gyF = yy / step;
    const gy0 = Math.floor(gyF);
    const gy1 = Math.min(gy0 + 1, rows - 1);
    const fy = gyF - gy0;
    for (let xx = 0; xx < bounds.w; xx++) {
      const x = bounds.x + xx;
      const y = bounds.y + yy;
      const gxF = xx / step;
      const gx0 = Math.floor(gxF);
      const gx1 = Math.min(gx0 + 1, cols - 1);
      const fx = gxF - gx0;
      const i00 = gy0 * cols + gx0;
      const i10 = gy0 * cols + gx1;
      const i01 = gy1 * cols + gx0;
      const i11 = gy1 * cols + gx1;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      let u = uGrid[i00] * w00 + uGrid[i10] * w10 + uGrid[i01] * w01 + uGrid[i11] * w11;
      let v = vGrid[i00] * w00 + vGrid[i10] * w10 + vGrid[i01] * w01 + vGrid[i11] * w11;
      let p = pGrid[i00] * w00 + pGrid[i10] * w10 + pGrid[i01] * w01 + pGrid[i11] * w11;
      const q = direction === 2
        ? qGrid[i00] * w00 + qGrid[i10] * w10 + qGrid[i01] * w01 + qGrid[i11] * w11
        : 0;
      if (direction === 0) {
        u += p;
      } else if (direction === 1) {
        v += p;
      } else if (direction === 2) {
        u += p;
        v += q;
      } else {
        const cx = u - 0.5;
        const cy = v - 0.5;
        const len = Math.hypot(cx, cy) || 1;
        u += (cx / len) * p;
        v += (cy / len) * p;
      }
      let sx;
      let sy;
      if (screenSpace) {
        sx = u * width;
        sy = v * height;
      } else {
        const lx = (u - 0.5) * sw;
        const ly = (v - 0.5) * sh;
        sx = m0 * lx + m2 * ly + m4;
        sy = m1 * lx + m3 * ly + m5;
      }
      sampleBilinear(source, width, height, sx, sy, sample);
      const di = (yy * bounds.w + xx) * 4;
      const alpha = sample[3];
      if (alpha <= 0.001) {
        dest[di] = 0;
        dest[di + 1] = 0;
        dest[di + 2] = 0;
        dest[di + 3] = 0;
      } else {
        dest[di] = sample[0];
        dest[di + 1] = sample[1];
        dest[di + 2] = sample[2];
        dest[di + 3] = alpha;
      }
    }
  }
  outCtx.putImageData(region, bounds.x, bounds.y);
  return out;
}

function applyZoomBlurPass(input, info, effect, t, state) {
  const strength = Number(effectParam(effect, 'strength', t, 0.15));
  const adaptive = Boolean(effectParam(effect, 'adaptive', t, true));
  if (Math.abs(strength) < 1e-4) return input;
  const center = applyMatrixToPoint(info.outputMatrix, 0, 0);
  const spread = clamp(Math.abs(strength) * (adaptive ? 0.5 : 0.3), 0.01, 0.45);
  const samples = 9;
  const out = acquireScratch(state);
  const ctx = out.getContext('2d');
  ctx.globalCompositeOperation = 'lighter';
  for (let i = 0; i < samples; i++) {
    const factor = 1 + ((i / (samples - 1)) - 0.5) * spread;
    ctx.save();
    ctx.globalAlpha = 1 / samples;
    ctx.translate(center[0], center[1]);
    ctx.scale(factor, factor);
    ctx.translate(-center[0], -center[1]);
    ctx.drawImage(input, 0, 0);
    ctx.restore();
  }
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  return out;
}

function applyMotionBlurPass(input, info, effect, t, state) {
  const tune = Math.abs(Number(effectParam(effect, 'tune', t, 1)));
  if (tune < 1e-5) return input;
  const model = info.model;
  const fps = Math.max(1, Number(model.fps) || 60);
  const span = (1000 / fps) * tune;
  const samples = 5;
  const invCurrent = invertMatrix(info.outputMatrix);
  if (!invCurrent) return input;
  const scaleMatrixOut = [state.width / model.width, 0, 0, state.height / model.height, 0, 0];
  const deltas = [];
  let moving = false;
  for (let i = 0; i < samples; i++) {
    const sampleTime = info.timeMs + ((i / (samples - 1)) - 0.5) * 2 * span;
    const matrixAt = chainMatrix(info.chain, sampleTime, true);
    const outAt = multiplyMatrix(scaleMatrixOut, matrixAt);
    const delta = multiplyMatrix(outAt, invCurrent);
    deltas.push(delta);
    if (Math.abs(delta[0] - 1) > 1e-5 || Math.abs(delta[1]) > 1e-5 ||
        Math.abs(delta[2]) > 1e-5 || Math.abs(delta[3] - 1) > 1e-5 ||
        Math.abs(delta[4]) > 0.01 || Math.abs(delta[5]) > 0.01) {
      moving = true;
    }
  }
  if (!moving) return input;
  const out = acquireScratch(state);
  const ctx = out.getContext('2d');
  ctx.globalCompositeOperation = 'lighter';
  ctx.globalAlpha = 1 / samples;
  for (const delta of deltas) {
    ctx.setTransform(delta[0], delta[1], delta[2], delta[3], delta[4], delta[5]);
    ctx.drawImage(input, 0, 0);
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  return out;
}

function applyElementEffects(initial, info, state) {
  const bounds = transformedBounds(
    info.outputMatrix,
    info.halfWidth,
    info.halfHeight,
    state.width,
    state.height
  );
  const effects = (info.element.effects || []).filter(effect => !effect.hidden);
  let canvas = initial;
  for (let index = 0; index < effects.length; index++) {
    const effect = effects[index];
    const started = process.env.AM_PROFILE ? performance.now() : 0;
    const id = effect.id.startsWith('com.alightcreative.effects.')
      ? effect.id.slice('com.alightcreative.effects.'.length)
      : effect.id;
    const t = info.tNorm;
    const fullBounds = { x: 0, y: 0, w: state.width, h: state.height };
    if (id === 'lift') {
      const fill = Number(effectParam(effect, 'fill', t, 0));
      canvas = applyLiftPass(canvas, info.sceneCanvas, fill, state);
    } else if (id === 'exposure') {
      canvas = applyExposurePass(canvas, info, effect, t, state, bounds);
    } else if (id === 'satvib') {
      canvas = applySatVibPass(canvas, effect, t, state, bounds);
    } else if (id === 'gaussianblur') {
      canvas = applyGaussianBlurPass(canvas, info, effect, t, state);
    } else if (id === 'colorhot') {
      canvas = applyColorHotPass(canvas, info, effect, t, state, bounds);
    } else if (id === 'tile') {
      canvas = applyTilePass(canvas, info, effect, t, state, fullBounds);
    } else if (id === 'offset') {
      canvas = applyOffsetPass(canvas, info, effect, t, state, bounds);
    } else if (id === 'zoomblur3') {
      canvas = applyZoomBlurPass(canvas, info, effect, t, state);
    } else if (id === 'motionblur4' || id === 'motionblur3' || id === 'motionblur2') {
      canvas = applyMotionBlurPass(canvas, info, effect, t, state);
    } else if (id === 'wavewarp2') {
      const group = [effect];
      while (index + 1 < effects.length) {
        const next = effects[index + 1];
        const nextId = next.id.startsWith('com.alightcreative.effects.')
          ? next.id.slice('com.alightcreative.effects.'.length)
          : next.id;
        if (nextId !== 'wavewarp2') break;
        group.push(next);
        index++;
      }
      canvas = applyWaveWarpChainPass(canvas, group, info, state, bounds);
    } else if (id === 'circularripple2') {
      const src = canvas.getContext('2d').getImageData(0, 0, state.width, state.height).data;
      canvas = applyCircularRipplePass(canvas, info, effect, t, state, bounds, { data: src });
    } else if (id === 'turbulentdisplace') {
      const src = canvas.getContext('2d').getImageData(0, 0, state.width, state.height).data;
      canvas = applyTurbulentPass(canvas, info, effect, t, state, bounds, { data: src });
    } else if (id === 'lumakey3') {
      canvas = applyLumaKeyPass(canvas, effect, t, state, bounds);
    } else if (id === 'com.alightcreative.gradientoverlay2') {
      canvas = applyGradientOverlayPass(canvas, info, effect, t, state, bounds);
    } else if (id === 'sharpen') {
      canvas = applySharpenPass(canvas, info, effect, t, state, bounds);
    } else if (id === 'stretch2') {
      canvas = applyStretch2Pass(canvas, info, effect, t, state, bounds);
    } else if (id === 'stretchsegment') {
      canvas = applyStretchSegmentPass(canvas, info, effect, t, state, bounds);
    } else if (id === 'wipe2') {
      canvas = applyWipe2Pass(canvas, info, effect, t, state, bounds);
    } else if (id === 'mirror') {
      canvas = applyMirrorPass(canvas, info, effect, t, state, fullBounds);
    }
    if (process.env.AM_PROFILE) {
      const elapsed = performance.now() - started;
      if (elapsed > 2) console.error(`${info.element.id} ${id} ${elapsed.toFixed(1)}ms`);
    }
  }
  return canvas;
}

function createRenderContext(preset, options = {}) {
  loadCanvas();
  registerFonts();
  const { createCanvas } = loadCanvas();
  const info = preset.getInfo();
  let width = Math.round(options.width || info.exportWidth || info.width || 1080);
  let height = Math.round(options.height || info.exportHeight || info.height || 1920);
  if (width < 2) width = 2;
  if (height < 2) height = 2;
  const model = buildSceneModel(preset.sceneNode);
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  const renderState = {
    width,
    height,
    createCanvas,
    pool: [],
    poolIndex: 0
  };
  const warnings = collectRenderWarnings(model);
  return { preset, info, width, height, canvas, ctx, model, assets: null, renderState, warnings };
}

async function prepareRender(preset, options = {}) {
  const context = createRenderContext(preset, options);
  context.assets = await loadAssets(preset, context.model);
  emitRenderWarnings(context.warnings, options);
  return context;
}

function renderFrame(context, timeMs) {
  const { ctx, width, height, model, assets, renderState } = context;
  renderState.poolIndex = 0;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.filter = 'none';
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = rgba(model.bgcolor);
  ctx.fillRect(0, 0, width, height);
  drawSceneContent(ctx, model, timeMs, assets, renderState);
  ctx.restore();
}

async function renderPresetToPng(preset, outputPath, timeMs = 0, options = {}) {
  const context = await prepareRender(preset, options);
  const abs = path.resolve(outputPath);
  renderFrame(context, timeMs);
  const buffer = await context.canvas.encode('png');
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, buffer);
  return {
    output: abs,
    bytes: buffer.length,
    width: context.width,
    height: context.height,
    timeMs,
    warnings: context.warnings
  };
}

function normalizeMediaName(value) {
  return String(value || '')
    .replace(/^amproj:/, '')
    .replace(/&#[^;]+;/g, '')
    .replace(/[^\x20-\x7E]/g, '');
}

function resolveRefBytes(preset, ref) {
  const slot = slotFor(ref, preset);
  let bytes = slot ? preset.getSlotBytes(slot) : null;
  if (!bytes && preset.zipFiles) {
    const wanted = normalizeMediaName(ref);
    for (const [name, buffer] of preset.zipFiles) {
      if (normalizeMediaName(path.basename(name)) === wanted) {
        bytes = buffer;
        break;
      }
    }
  }
  return bytes;
}

async function probeLoopSamples(file, inSec, outSec) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-select_streams', 'a:0',
      '-show_entries', 'stream=sample_rate,duration:format=duration',
      '-of', 'json',
      file
    ], { timeout: 15000 });
    const parsed = JSON.parse(stdout);
    const stream = (parsed.streams || [])[0] || {};
    const rate = Number(stream.sample_rate) || 48000;
    const total = Number(stream.duration) || Number(parsed.format && parsed.format.duration) || 0;
    const segment = outSec > inSec ? outSec - inSec : Math.max(0, total - inSec);
    if (!(segment > 0)) return 0;
    return Math.min(48000000, Math.ceil(segment * rate) + 1);
  } catch (_) {
    return 0;
  }
}

async function prepareAudioPlan(context, options = {}) {
  const plan = { tracks: [], tempDir: null };
  const audioElements = context.model.audio || [];
  if (!audioElements.length || options.mute) return plan;
  const bySource = new Map();
  for (const element of audioElements) {
    const audio = element.audio;
    if (!audio || !audio.src) continue;
    if (element.hidden) continue;
    if (element.endTime <= element.startTime) continue;
    const localTime = clamp(element.endTime - element.startTime, 0, 3600000);
    let sourcePath = bySource.get(audio.src);
    if (!sourcePath) {
      let bytes = resolveRefBytes(context.preset, audio.src);
      if (!bytes && /^https?:\/\//i.test(audio.src)) {
        try {
          const res = await fetch(audio.src, { signal: AbortSignal.timeout(30000) });
          if (res.ok) bytes = Buffer.from(await res.arrayBuffer());
        } catch (_) {
          bytes = null;
        }
      }
      if (!bytes && fs.existsSync(audio.src)) bytes = fs.readFileSync(audio.src);
      if (!bytes) continue;
      if (!plan.tempDir) plan.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-audio-'));
      const ext = path.extname(normalizeMediaName(audio.src)) || '.bin';
      sourcePath = path.join(plan.tempDir, `source-${bySource.size}${ext}`);
      await fsp.writeFile(sourcePath, bytes);
      bySource.set(audio.src, sourcePath);
    }
    const gainKey = element.gain || staticKeyable(1, 'float');
    const gain = clamp(Number(keyableValue(gainKey, 0.5)) || 0, 0, 8);
    if (gain <= 0) continue;
    const inSec = Math.max(0, Number(audio.inTime) || 0) / 1000;
    const outSec = Math.max(0, Number(audio.outTime) || 0) / 1000;
    const loopSamples = audio.loop ? await probeLoopSamples(sourcePath, inSec, outSec) : 0;
    plan.tracks.push({
      path: sourcePath,
      loop: Boolean(audio.loop),
      loopSamples,
      localSec: Math.max(0.001, localTime / 1000),
      startSec: element.startTime / 1000,
      endSec: element.endTime / 1000,
      inSec,
      outSec,
      gain,
      speed: Number(audio.speed) || 1
    });
  }
  return plan;
}

function cleanupAudioPlan(plan) {
  if (!plan || !plan.tempDir) return;
  try {
    fs.rmSync(plan.tempDir, { recursive: true, force: true });
  } catch (_) {
  }
}

function audioFilterGraph(tracks, durationSec) {
  const chains = [];
  const labels = [];
  tracks.forEach((track, index) => {
    const parts = [];
    const inSec = Math.max(0, track.inSec);
    const outSec = track.outSec > inSec ? track.outSec : 0;
    if (outSec > 0) parts.push(`atrim=start=${inSec.toFixed(6)}:end=${outSec.toFixed(6)}`);
    else if (inSec > 0) parts.push(`atrim=start=${inSec.toFixed(6)}`);
    parts.push('asetpts=PTS-STARTPTS');
    let speed = track.speed;
    if (Math.abs(speed - 1) > 0.0001) {
      while (speed > 2) {
        parts.push('atempo=2');
        speed /= 2;
      }
      while (speed < 0.5) {
        parts.push('atempo=0.5');
        speed /= 0.5;
      }
      parts.push(`atempo=${speed.toFixed(6)}`);
    }
    if (track.loop && track.loopSamples > 0) parts.push(`aloop=loop=-1:size=${Math.round(track.loopSamples)}`);
    parts.push(`atrim=duration=${Math.max(0.001, Number(track.localSec) || 0).toFixed(6)}`);
    if (track.startSec > 0.0001) parts.push(`adelay=${Math.round(track.startSec * 1000)}:all=1`);
    if (Math.abs(track.gain - 1) > 0.0001) parts.push(`volume=${track.gain.toFixed(6)}`);
    chains.push(`[${index + 1}:a:0]${parts.join(',')}[a${index}]`);
    labels.push(`[a${index}]`);
  });
  chains.push(
    `${labels.join('')}amix=inputs=${tracks.length}:duration=longest:normalize=0,apad,atrim=0:${durationSec.toFixed(6)}[aout]`
  );
  return chains.join(';');
}

function ffmpegArgs(context, outputFile, options = {}, audioPlan = null) {
  const { width, height, info, model } = context;
  const fps = Number(options.fps || info.fps || 30) || 30;
  const codec = AMPreset.normalizeCodec(options.codec || info.codec || 'avc');
  const quality = AMPreset.normalizeQuality(options.quality || info.quality || 'medium');
  const bitrate = options.bitrate ? AMPreset.parseBitrate(options.bitrate) : info.bitrate;
  const encoder = codec === 'hevc' ? 'libx265' : 'libx264';
  const tracks = audioPlan && audioPlan.tracks ? audioPlan.tracks : [];
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-nostdin',
    '-y',
    '-f', 'rawvideo',
    '-pix_fmt', 'rgba',
    '-s', `${width}x${height}`,
    '-r', String(fps),
    '-i', 'pipe:0'
  ];
  const durationSec = Math.max(0.001, Number(model.totalTime || info.totalTime || 0) / 1000);
  if (tracks.length) {
    for (const track of tracks) {
      args.push('-i', track.path);
    }
    args.push('-filter_complex', audioFilterGraph(tracks, durationSec));
    args.push('-map', '0:v:0', '-map', '[aout]');
  } else {
    args.push('-f', 'lavfi', '-t', String(durationSec), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
    args.push('-map', '0:v:0', '-map', '1:a:0');
  }
  args.push('-c:v', encoder, '-preset', 'veryfast', '-pix_fmt', 'yuv420p');
  if (bitrate) {
    args.push('-b:v', String(bitrate), '-maxrate', String(bitrate), '-bufsize', String(bitrate * 2));
  } else {
    const crf = quality === 'high' ? '18' : quality === 'low' ? '28' : /^\d+$/.test(quality) ? quality : '23';
    args.push('-crf', crf);
  }
  if (codec === 'hevc') args.push('-tag:v', 'hvc1');
  args.push('-threads', '2');
  args.push('-c:a', 'aac', '-b:a', '128k');
  args.push('-t', String(durationSec));
  args.push('-movflags', '+faststart');
  if (options.title || info.title) args.push('-metadata', `title=${options.title || info.title}`);
  args.push('-f', 'mp4', outputFile);
  return { args, fps, codec, quality, durationSec };
}

function ffmpegRun(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => {
      stderr += chunk.toString();
      if (stderr.length > 12000) stderr = stderr.slice(-12000);
    });
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}\n${stderr.trim()}`));
    });
  });
}

function waitDrain(stream) {
  return new Promise((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = error => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
  });
}

function endStream(stream) {
  return new Promise(resolve => stream.end(resolve));
}

function emitProgress(callback, event) {
  if (typeof callback !== 'function') return;
  try {
    callback(event);
  } catch (_) {
  }
}

function availableMemoryMb() {
  try {
    const text = fs.readFileSync('/proc/meminfo', 'utf8');
    const match = text.match(/^MemAvailable:\s+(\d+)\s+kB/m);
    if (match) return Number(match[1]) / 1024;
  } catch (_) {
  }
  return os.freemem() / 1048576;
}

function resolveWorkerCount(value, width, height, frames) {
  const explicit = value !== undefined && value !== null && value !== '' && value !== 'auto';
  if (explicit) {
    if (value === false || value === 'false' || value === 'off' || value === 0 || value === '0' || value === 'single') return 1;
    const n = Math.floor(Number(value));
    if (Number.isFinite(n) && n >= 1) return Math.min(8, n);
  }
  if (value === false || value === 'false' || value === 'off' || value === 0 || value === '0' || value === 'single') return 1;
  if (frames < 18) return 1;
  const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const cpuCap = Math.max(1, Math.min(4, cores - 1));
  const perWorkerMb = Math.round(80 + (width * height * 4 * 10) / (1024 * 1024));
  const memCap = Math.max(1, Math.floor((availableMemoryMb() * 0.55) / perWorkerMb));
  return Math.max(1, Math.min(cpuCap, memCap));
}

async function writeWorkerProject(preset, zipPath) {
  const files = new Map(preset.zipFiles || []);
  for (const slot of preset.slots || []) {
    if (!slot.buffer) continue;
    const buffer = Buffer.isBuffer(slot.buffer) ? slot.buffer : Buffer.from(slot.buffer);
    for (const key of [slot.filename, slot.uri]) {
      if (key && !files.has(key)) files.set(key, buffer);
    }
  }
  const shim = {
    zipFiles: files,
    xmlName: preset.xmlName || 'project.xml',
    sceneNode: preset.sceneNode,
    toXML: () => preset.toXML(),
    exportPackage: AMPreset.prototype.exportPackage
  };
  await shim.exportPackage(zipPath);
}

async function createWorkerPool(projectZip, context, count, source = {}) {
  const { Worker } = require('node:worker_threads');
  const workerPath = path.join(__dirname, 'render-worker.js');
  const pool = {
    size: count,
    idle: [],
    sent: new Map(),
    ready: false,
    failed: false,
    closing: false,
    onFrame: null,
    onError: null,
    destroy() {
      if (pool.closing) return;
      pool.closing = true;
      for (const entry of workers) {
        try {
          entry.worker.postMessage({ type: 'close' });
        } catch (_) {
        }
        try {
          entry.worker.terminate();
        } catch (_) {
        }
      }
    }
  };
  const workers = [];
  let readyCount = 0;
  await new Promise((resolve, reject) => {
    let settled = false;
    const fail = error => {
      if (pool.failed) return;
      pool.failed = true;
      const wrapped = error instanceof Error ? error : new Error(String(error));
      if (!settled) {
        settled = true;
        reject(wrapped);
      } else if (pool.ready && pool.onError) {
        pool.onError(wrapped);
      }
    };
    pool.fail = fail;
    for (let i = 0; i < count; i++) {
      const worker = new Worker(workerPath, {
        workerData: {
          projectZip,
          width: context.width,
          height: context.height,
          xmlDir: source.xmlDir || null,
          assetDir: source.assetDir || null
        }
      });
      const entry = { worker, index: i };
      workers.push(entry);
      worker.on('message', message => {
        if (!message) return;
        if (message.type === 'ready') {
          readyCount++;
          pool.idle.push(entry);
          if (readyCount === count && !settled) {
            settled = true;
            pool.ready = true;
            resolve();
          }
        } else if (message.type === 'fatal' || message.type === 'error') {
          fail(new Error(message.error || 'worker failed'));
        } else if (message.type === 'frame' && pool.onFrame) {
          pool.onFrame(entry, message);
        }
      });
      worker.on('error', error => fail(error));
      worker.on('exit', code => {
        if (!pool.closing && !pool.failed && (code !== 0 || !settled)) {
          fail(new Error(`render worker exited with code ${code}`));
        }
      });
    }
  });
  return pool;
}

function renderWithWorkerPool(pool, stream, frames, fps, onProgress, dimensions) {
  return new Promise((resolve, reject) => {
    let nextDispatch = 0;
    let nextWrite = 0;
    let inFlight = 0;
    let flushing = false;
    let finished = false;
    const pending = new Map();
    const fail = error => {
      if (finished) return;
      finished = true;
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    pool.onError = fail;
    const schedule = () => {
      while (!finished && pool.idle.length && nextDispatch < frames && pending.size + inFlight < pool.size + 2) {
        const entry = pool.idle.pop();
        const index = nextDispatch++;
        inFlight++;
        pool.sent.set(entry, index);
        entry.worker.postMessage({ type: 'frame', index, timeMs: (index * 1000) / fps });
      }
    };
    const flush = async () => {
      if (flushing || finished) return;
      flushing = true;
      try {
        while (!finished && nextWrite < frames && pending.has(nextWrite)) {
          const buffer = pending.get(nextWrite);
          pending.delete(nextWrite);
          if (!stream.write(buffer)) await waitDrain(stream);
          const index = nextWrite++;
          if (finished) break;
          if (index === frames - 1 || index % 10 === 0) {
            emitProgress(onProgress, {
              stage: 'render',
              frame: index + 1,
              frames,
              percent: clamp((index / frames) * 95, 0, 95),
              timeMs: (index * 1000) / fps,
              width: dimensions.width,
              height: dimensions.height,
              fps
            });
          }
        }
        if (!finished && nextWrite >= frames) {
          finished = true;
          resolve();
          return;
        }
      } catch (error) {
        fail(error);
      } finally {
        flushing = false;
        if (!finished) {
          schedule();
          if (pending.has(nextWrite)) flush();
        }
      }
    };
    pool.onFrame = (entry, message) => {
      if (finished) return;
      if (message.type === 'error') {
        fail(new Error(message.error || 'worker frame failed'));
        return;
      }
      if (message.type !== 'frame') return;
      if (pool.sent.get(entry) !== message.index) {
        fail(new Error(`worker returned unexpected frame ${message.index}`));
        return;
      }
      pool.sent.delete(entry);
      inFlight--;
      const view = message.buffer;
      const buffer = Buffer.from(view.buffer, view.byteOffset, view.byteLength);
      pending.set(message.index, buffer);
      pool.idle.push(entry);
      schedule();
      flush();
    };
    schedule();
  });
}

async function renderPresetToMp4(preset, outputPath, options = {}) {
  const context = await prepareRender(preset, options);
  const abs = path.resolve(outputPath);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  const tempFile = path.join(path.dirname(abs), `.${path.basename(abs)}.${globalThis.process.pid}.${Date.now()}.tmp.mp4`);
  const audioPlan = await prepareAudioPlan(context, options);
  const { args, fps, codec, quality, durationSec } = ffmpegArgs(context, tempFile, options, audioPlan);
  const frames = Math.max(1, Math.ceil((Number(context.model.totalTime || context.info.totalTime || 0) * fps) / 1000));
  const onProgress = options.onProgress;
  emitProgress(onProgress, { stage: 'prepare', frame: 0, frames, percent: 0, timeMs: 0 });
  const requestedWorkers = options.workers !== undefined ? options.workers : process.env.AM_WORKERS;
  let workerCount = resolveWorkerCount(requestedWorkers, context.width, context.height, frames);
  let workerPool = null;
  let workerDir = null;
  const cleanupWorkers = async () => {
    if (workerPool) {
      workerPool.destroy();
      workerPool = null;
    }
    if (workerDir) {
      try {
        await fsp.rm(workerDir, { recursive: true, force: true });
      } catch (_) {
      }
      workerDir = null;
    }
  };
  if (workerCount > 1) {
    try {
      workerDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'am-workers-'));
      const projectZip = path.join(workerDir, 'project.zip');
      await writeWorkerProject(preset, projectZip);
      workerPool = await createWorkerPool(projectZip, context, workerCount, {
        xmlDir: preset.xmlDir,
        assetDir: preset.assetDir
      });
    } catch (error) {
      await cleanupWorkers();
      workerCount = 1;
      if (!options.quiet) console.error(`Render worker pool unavailable (${error.message}); using single process`);
    }
  }
  const child = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr += chunk.toString();
    if (stderr.length > 12000) stderr = stderr.slice(-12000);
  });
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code));
  });
  try {
    if (workerPool) {
      await renderWithWorkerPool(workerPool, child.stdin, frames, fps, onProgress, {
        width: context.width,
        height: context.height
      });
    } else {
      for (let i = 0; i < frames; i++) {
        const timeMs = (i * 1000) / fps;
        renderFrame(context, timeMs);
        const buffer = context.canvas.data();
        if (!child.stdin.write(buffer)) await waitDrain(child.stdin);
        if (i === frames - 1 || i % 10 === 0) {
          const percent = clamp((i / frames) * 95, 0, 95);
          emitProgress(onProgress, {
            stage: 'render',
            frame: i + 1,
            frames,
            percent,
            timeMs,
            width: context.width,
            height: context.height,
            fps
          });
        }
      }
    }
    await endStream(child.stdin);
    const code = await closed;
    if (code !== 0) throw new Error(`ffmpeg exited with code ${code}\n${stderr.trim()}`);
    if (!fs.existsSync(tempFile) || fs.statSync(tempFile).size === 0) {
      throw new Error(`ffmpeg produced no output${stderr.trim() ? `\n${stderr.trim()}` : ''}`);
    }
    await fsp.rename(tempFile, abs);
    const bytes = fs.statSync(abs).size;
    await cleanupWorkers();
    cleanupAudioPlan(audioPlan);
    emitProgress(onProgress, {
      stage: 'done',
      frame: frames,
      frames,
      percent: 100,
      timeMs: durationSec * 1000,
      width: context.width,
      height: context.height,
      fps,
      bytes
    });
    return {
      action: 'render-mp4',
      output: abs,
      bytes,
      width: context.width,
      height: context.height,
      fps,
      frames,
      durationMs: context.model.totalTime,
      durationSec,
      codec,
      quality,
      engine: 'ffmpeg',
      workers: workerCount,
      warnings: context.warnings
    };
  } catch (error) {
    try {
      child.stdin.destroy();
    } catch (_) {
    }
    try {
      child.kill('SIGKILL');
    } catch (_) {
    }
    try {
      if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
    } catch (_) {
    }
    await cleanupWorkers();
    cleanupAudioPlan(audioPlan);
    throw error;
  }
}

function execFileAsync(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { maxBuffer: 4 * 1024 * 1024, timeout: options.timeout || 120000 }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function renderPresetToAdb(preset, outputPath, options = {}) {
  if (!options.adbCommand) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-adb-'));
    const zipPath = path.join(dir, `${preset.sceneNode.attrs.title || 'preset'}.zip`);
    await preset.exportPackage(zipPath);
    try {
      await execFileAsync('adb', ['push', zipPath, '/sdcard/Download/'], { timeout: 60000 });
    } catch (error) {
      throw new Error(`adb push failed: ${(error.stderr || error.message || '').trim()}`);
    }
    throw new Error(`ADB rendering needs an export command. Project pushed to /sdcard/Download/${path.basename(zipPath)}; set options.adbCommand and options.adbOutputPath`);
  }
  const abs = path.resolve(outputPath);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-adb-'));
  const zipPath = path.join(dir, 'project.zip');
  await preset.exportPackage(zipPath);
  const remoteZip = options.adbRemotePath || `/sdcard/Download/${path.basename(zipPath)}`;
  await execFileAsync('adb', ['push', zipPath, remoteZip], { timeout: 60000 });
  const command = String(options.adbCommand).replace(/\{remote\}/g, remoteZip).replace(/\{output\}/g, options.adbOutputPath || '/sdcard/Download/am-output.mp4');
  await execFileAsync('adb', ['shell', command], { timeout: 60000 });
  const remoteOutput = options.adbOutputPath || '/sdcard/Download/am-output.mp4';
  await execFileAsync('adb', ['pull', remoteOutput, abs], { timeout: 120000 });
  return {
    action: 'render-mp4',
    output: abs,
    bytes: fs.existsSync(abs) ? fs.statSync(abs).size : 0,
    engine: 'adb',
    remoteOutput
  };
}

module.exports = {
  renderPresetToMp4,
  renderPresetToAdb,
  renderPresetToPng,
  prepareRender,
  prepareAudioPlan,
  renderFrame,
  buildSceneModel,
  parseKeyable,
  keyableValue,
  applyEasing,
  collectRenderWarnings
};
