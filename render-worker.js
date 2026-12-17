const fs = require('fs');
const AMPreset = require('./am.js');
const renderer = require('./renderer.js');
const { parentPort, workerData } = require('node:worker_threads');

async function main() {
  const zipBuffer = await fs.promises.readFile(workerData.projectZip);
  const preset = await AMPreset.fromZip(zipBuffer, {
    xmlName: workerData.xmlName,
    source: 'package',
    assetDir: workerData.assetDir || undefined,
    xmlDir: workerData.xmlDir || undefined
  });
  if (workerData.xmlDir) preset.xmlDir = workerData.xmlDir;
  if (workerData.assetDir) preset.assetDir = workerData.assetDir;
  const context = await renderer.prepareRender(preset, {
    width: workerData.width,
    height: workerData.height,
    quiet: true
  });
  parentPort.postMessage({ type: 'ready', warnings: context.warnings });
  parentPort.on('message', message => {
    if (!message || message.type !== 'frame') return;
    try {
      renderer.renderFrame(context, message.timeMs);
      const data = context.canvas.data();
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      parentPort.postMessage({ type: 'frame', index: message.index, buffer: copy }, [copy.buffer]);
    } catch (error) {
      parentPort.postMessage({ type: 'error', index: message.index, error: error && error.message ? error.message : String(error) });
    }
  });
}

main().catch(error => {
  parentPort.postMessage({ type: 'fatal', error: error && error.message ? error.message : String(error) });
});
