const test = require('node:test');
const assert = require('node:assert/strict');
const AMPreset = require('../am.js');
const renderer = require('../renderer.js');
const { parseArgs, parseTime } = require('../render.js');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function presetFromXml(xml, size = 256) {
  const sceneNode = AMPreset.parseDocument(xml);
  return {
    sceneNode,
    slots: [],
    getInfo() {
      return { exportWidth: size, exportHeight: size, totalTime: 1000 };
    },
    getSlotByRef() {
      return null;
    },
    findSlot() {
      return null;
    },
    getSlotBytes() {
      return null;
    }
  };
}

async function renderXml(xml, { width = 256, height = 256, timeMs = 0 } = {}) {
  const preset = presetFromXml(xml, width);
  const context = await renderer.prepareRender(preset, { width, height, quiet: true });
  renderer.renderFrame(context, timeMs);
  return context;
}

function components(context, threshold = 100) {
  const width = context.width;
  const height = context.height;
  const data = context.canvas.getContext('2d').getImageData(0, 0, width, height).data;
  const seen = new Uint8Array(width * height);
  const result = [];
  for (let i = 0; i < width * height; i++) {
    if (seen[i] || data[i * 4] < threshold) continue;
    const stack = [i];
    seen[i] = 1;
    let sx = 0;
    let sy = 0;
    let sw = 0;
    while (stack.length) {
      const index = stack.pop();
      const x = index % width;
      const y = Math.floor(index / width);
      const weight = data[index * 4];
      sx += x * weight;
      sy += y * weight;
      sw += weight;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const next = ny * width + nx;
        if (!seen[next] && data[next * 4] >= threshold) {
          seen[next] = 1;
          stack.push(next);
        }
      }
    }
    result.push([sx / sw, sy / sw]);
  }
  return result;
}

function scatterXml(count) {
  return `<scene width="256" height="256" totalTime="1000" fps="60" bgcolor="#ff000000">
    <shape id="dots" startTime="0" endTime="1000" s=".circle" fillType="color">
      <transform><location value="128,128,0"/></transform>
      <fillColor value="#ffffffff"/>
      <property name="size" type="vec2" value="4,4"/>
      <effect id="com.alightcreative.effects.repeat.scatter" locallyApplied="true">
        <property name="count" type="float" value="${count}"/>
        <property name="radius" type="float" value="80"/>
        <property name="evolution" type="float" value="0"/>
        <property name="scatterSeed" type="float" value="0"/>
        <property name="seed" type="float" value="0"/>
        <property name="randomOrder" type="bool" value="false"/>
        <property name="offset" type="vec2" value="0,0"/>
      </effect>
    </shape>
  </scene>`;
}

test('scatter positions match APK simplex noise with perm[i % 255]', async () => {
  const context = await renderXml(scatterXml(4));
  assert.deepEqual(context.warnings, []);
  const found = components(context).sort((a, b) => a[0] - b[0]);
  const noise = [
    [0.578773693401651, 0.6446145889596193],
    [-0.17579646646842922, -0.30252447780522157],
    [0.3335382446301702, -0.4467423631478974],
    [0.2877875139068239, 0.26097189514708263]
  ];
  const expected = noise
    .map(([n1, n2]) => [128 + 80 * n1, 128 + 80 * n2])
    .sort((a, b) => a[0] - b[0]);
  assert.equal(found.length, expected.length);
  for (let i = 0; i < expected.length; i++) {
    assert.ok(Math.abs(found[i][0] - expected[i][0]) < 0.9, `x ${i}`);
    assert.ok(Math.abs(found[i][1] - expected[i][1]) < 0.9, `y ${i}`);
  }
});

test('keyables sort keyframes and clamp outside their range', () => {
  const node = AMPreset.parseDocument(`<scene><property name="x" type="float">
    <kf t="1" v="10"/>
    <kf t="0" v="0"/>
  </property></scene>`).children[0];
  const keyable = renderer.parseKeyable(node, 'float', 0);
  assert.equal(renderer.keyableValue(keyable, -1), 0);
  assert.equal(renderer.keyableValue(keyable, 0.25), 2.5);
  assert.equal(renderer.keyableValue(keyable, 0.5), 5);
  assert.equal(renderer.keyableValue(keyable, 2), 10);
});

test('easing supports cubic, reverse, and step and marks unknown types', () => {
  assert.ok(Math.abs(renderer.applyEasing({ type: 'cubic', p: [0.42, 0, 0.58, 1] }, 0.5) - 0.5) < 1e-3);
  assert.equal(renderer.applyEasing({ type: 'reverse', inner: { type: 'step', p: [4, 0] } }, 0.6), 0.75);
  assert.equal(renderer.applyEasing({ type: 'step', p: [4, 0] }, 0.6), 0.5);
  const unknown = AMPreset.parseEasing('weirdEase 1 2');
  assert.equal(unknown.type, 'linear');
  assert.equal(unknown.raw, 'weirdEase');
  assert.equal(renderer.applyEasing(unknown, 0.4), 0.4);
});

test('solid fill, opacity, and explicit linear gradient render correctly', async () => {
  const solid = await renderXml(`<scene width="64" height="64" totalTime="1000" bgcolor="#ff000000">
    <shape startTime="0" endTime="1000" s=".rect" fillType="color">
      <transform><location value="32,32,0"/><scale value="1,1"/><opacity value="0.5"/></transform>
      <fillColor value="#ffff0000"/>
      <property name="size" type="vec2" value="100,100"/>
    </shape>
  </scene>`, { width: 64, height: 64 });
  const pixel = Array.from(solid.canvas.getContext('2d').getImageData(32, 32, 1, 1).data);
  assert.deepEqual(pixel, [128, 0, 0, 255]);

  const gradient = await renderXml(`<scene width="64" height="64" totalTime="1000" bgcolor="#ff000000">
    <shape startTime="0" endTime="1000" s=".rect" fillType="gradient">
      <transform><location value="32,32,0"/><scale value="1,1"/></transform>
      <gradient type="linear" startColor="#ff000000" endColor="#ffffffff" start="0,0.5" end="1,0.5"/>
      <property name="size" type="vec2" value="32,32"/>
    </shape>
  </scene>`, { width: 64, height: 64 });
  const ctx = gradient.canvas.getContext('2d');
  const left = ctx.getImageData(4, 32, 1, 1).data;
  const right = ctx.getImageData(60, 32, 1, 1).data;
  assert.ok(left[0] < 25);
  assert.ok(right[0] > 230);
  assert.equal(left[0], left[1]);
  assert.equal(left[1], left[2]);
});

test('unsupported features produce explicit renderer warnings', async () => {
  const xml = `<scene width="64" height="64" totalTime="1000" bgcolor="#ff000000">
    <shape id="masker" startTime="0" endTime="1000" s=".rect" blending="mask" fillType="color">
      <transform><location value="32,32,0"/></transform>
      <fillColor value="#ffffffff"/>
      <property name="size" type="vec2" value="100,100"/>
    </shape>
    <shape id="odd" startTime="0" endTime="1000" s=".star" blending="dissolve" fillType="video">
      <transform><location value="32,32,0"/></transform>
      <fillColor value="#ffffffff"/>
      <property name="size" type="vec2" value="20,20"/>
      <effect id="com.alightcreative.effects.unknown" locallyApplied="true">
        <property name="amount" type="float"><kf t="0" v="0" e="weirdEase 1"/><kf t="1" v="1"/></property>
      </effect>
    </shape>
  </scene>`;
  const context = await renderXml(xml, { width: 64, height: 64 });
  const warnings = context.warnings.join('\n');
  assert.match(warnings, /mask layer skipped: masker/);
  assert.match(warnings, /unsupported blending "dissolve" on odd/);
  assert.match(warnings, /unsupported shape \.star on odd/);
  assert.match(warnings, /video fill is static or skipped: odd/);
  assert.match(warnings, /unsupported effect com\.alightcreative\.effects\.unknown on odd/);
  assert.match(warnings, /unsupported easing "weirdEase" on odd/);
});

test('supported effect stack produces no warnings', () => {
  const scene = AMPreset.parseDocument(`<scene width="64" height="64" totalTime="1000" bgcolor="#ff000000">
    <shape id="fx" startTime="0" endTime="1000" s=".rect" fillType="color">
      <transform><location value="32,32,0"/></transform>
      <fillColor value="#ffffffff"/>
      <property name="size" type="vec2" value="20,20"/>
      <effect id="com.alightcreative.effects.oscillate3" locallyApplied="true"/>
      <effect id="com.alightcreative.effects.randomdisplace" locallyApplied="true"/>
      <effect id="com.alightcreative.effects.sharpen" locallyApplied="true"/>
      <effect id="com.alightcreative.gradientoverlay2" locallyApplied="true"/>
      <effect id="com.alightcreative.effects.repeat.scatter" locallyApplied="true"/>
    </shape>
  </scene>`);
  const model = renderer.buildSceneModel(scene);
  assert.deepEqual(renderer.collectRenderWarnings(model), []);
});

test('render CLI time and argument parsing', () => {
  assert.equal(parseTime('1000'), 1000);
  assert.equal(parseTime('1.5s'), 1500);
  assert.equal(parseTime('1:02'), 62000);
  assert.equal(parseTime('1:02.5'), 62500);
  assert.throws(() => parseTime('nope'));
  const { opts, source } = parseArgs(['project.zip', '--out', 'a.png', '--time', '1.5s', '--json', '--workers', '2']);
  assert.equal(source, 'project.zip');
  assert.equal(opts.out, 'a.png');
  assert.equal(opts.time, '1.5s');
  assert.equal(opts.json, true);
  assert.equal(opts.workers, '2');
});

test('scene XML parse and serialize round-trip preserves structure', () => {
  const xml = `<scene title="Demo &amp; Test" width="1080" height="1920" totalTime="1000">
    <shape id="a" startTime="0" endTime="1000" s=".rect" fillType="color">
      <transform><location value="10,20,0"/><scale value="1,1"/></transform>
      <fillColor value="#80ff0000"/>
      <property name="size" type="vec2" value="100,50"/>
    </shape>
  </scene>`;
  const first = AMPreset.parseDocument(xml);
  const second = AMPreset.parseDocument(AMPreset.serializeNode(first, 0));
  assert.equal(second.attrs.title, 'Demo & Test');
  const shapes = second.children.filter(child => child.tag === 'shape');
  assert.equal(shapes.length, 1);
  assert.equal(shapes[0].attrs.fillType, 'color');
  assert.deepEqual(AMPreset.parseColor(shapes[0].children.find(child => child.tag === 'fillColor').attrs.value), [1, 0, 0, 128 / 255]);
});


test('parallel worker render matches single-process output', async () => {
  const xml = `<scene title="Workers" width="32" height="32" totalTime="500" fps="10" bgcolor="#ff000000">
    <shape id="moving" startTime="0" endTime="500" s=".rect" fillType="color">
      <transform>
        <location value="0,0,0"><kf t="0" v="-12,0,0" e="linear 0 0"/><kf t="0.5" v="12,0,0"/></location>
        <scale value="1,1"/>
      </transform>
      <fillColor value="#ffff8800"/>
      <property name="size" type="vec2" value="16,16"/>
      <effect id="com.alightcreative.effects.sharpen" locallyApplied="true"/>
      <effect id="com.alightcreative.gradientoverlay2" locallyApplied="true"/>
    </shape>
  </scene>`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-worker-test-'));
  try {
    const first = AMPreset.fromXML(xml);
    const second = AMPreset.fromXML(xml);
    const single = await renderer.renderPresetToMp4(first, path.join(dir, 'single.mp4'), {
      width: 32, height: 32, fps: 10, workers: 1, mute: true, quality: 'high', quiet: true
    });
    const parallel = await renderer.renderPresetToMp4(second, path.join(dir, 'parallel.mp4'), {
      width: 32, height: 32, fps: 10, workers: 2, mute: true, quality: 'high', quiet: true
    });
    assert.equal(single.frames, 5);
    assert.equal(parallel.frames, 5);
    assert.equal(parallel.workers, 2);
    const decode = file => spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'], {
      maxBuffer: 16 * 1024 * 1024
    });
    const a = decode(single.output);
    const b = decode(parallel.output);
    assert.equal(a.status, 0);
    assert.equal(b.status, 0);
    assert.ok(a.stdout.length > 0);
    assert.deepEqual(a.stdout, b.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
