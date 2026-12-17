# Alight Motion Toolkit

Render preset **Alight Motion** (XML, ZIP, atau share link) menjadi PNG atau MP4 langsung dari terminal. Memakai Node.js, `@napi-rs/canvas`, dan FFmpeg tanpa aplikasi Alight Motion. Renderer mendukung **worker paralel** dengan hasil frame identik piksel terhadap mode single-process.

#AlightMotion #AMPreset #AlightMotionPreset #Renderer #FFmpeg #NodeJS #JavaScript #VideoEditing #MotionGraphics #CLI #OpenSource #Termux #Linux

## Fitur

- Load share link, XML, ZIP, atau package `projectfiles.zip`.
- Ganti media per slot, atur FPS, resolusi, bitrate, codec, dan kualitas.
- Export XML/ZIP atau render MP4 H.264/H.265 dengan audio AAC.
- Render PNG untuk frame tertentu.
- Worker paralel (`--workers N|auto`) dengan fallback aman ke single-process.
- Warning eksplisit untuk efek, blending, shape, mask, video layer, atau easing yang belum didukung.
- Regression test untuk scatter/APK noise, keyframe, easing, gradient, warning, CLI, XML round-trip, dan worker parity.

## Kebutuhan

- Node.js 20 atau lebih baru.
- npm.
- `ffmpeg` dan `ffprobe` tersedia di `PATH`.
- Linux, macOS, Windows (WSL), atau Termux proot Debian.

Cek cepat:

```bash
node -v
npm -v
ffmpeg -version
ffprobe -version
```

## Clone dan install

```bash
git clone https://github.com/DedeHmdn/alight-motion-toolkit.git
cd alight-motion-toolkit
npm ci
npm test
```

Tidak ada `node_modules` di repo. `npm ci` memasang dependensi sesuai `package-lock.json`.

## Quick start

Render contoh yang disertakan:

```bash
node render.js examples/smoke.xml --out smoke.mp4 --fps 10 --res 320x320 --workers 4
```

Render PNG frame 0.5 detik:

```bash
node render.js examples/smoke.xml --out frame.png --time 0.5s --res 320x320
```

Render preset sendiri:

```bash
node render.js "https://alightcreative.com/am/share/u/UID/p/PID" --out video.mp4 --fps 60 --res 720p --workers 4
node render.js project.zip --out video.mp4 --fps 30 --workers 4
node am.js project.zip --set 1=./foto.jpg --out hasil.mp4 --workers 4
```

## Opsi penting

`render.js` dan `am.js` menerima opsi berikut:

```text
--out <file>            Output .mp4, .png, .xml, atau .zip
--time <ms|s|mm:ss>     Waktu frame untuk PNG
--fps <number>          FPS render
--res <720p|1080p|4k|WxH|source>
--bitrate <8M>          Bitrate video
--codec <avc|hevc>      H.264 atau H.265
--quality <low|medium|high|CRF>
--workers <N|auto>      Jumlah worker render paralel
--set N=path            Ganti media slot N
--cache-dir <dir>       Lokasi cache share link
--refresh               Unduh ulang share package
--json                  Output JSON
--quiet                 Sembunyikan progres
```

## Worker dan performa

Worker aktif otomatis untuk video yang cukup panjang. Jumlahnya dibatasi core CPU dan memori yang tersedia.

```bash
node render.js project.zip --out video.mp4 --workers 4
AM_WORKERS=4 node render.js project.zip --out video.mp4
node render.js project.zip --out video.mp4 --workers 1
```

`--workers 1` mematikan paralelisme. Jika RAM terbatas atau proses dihentikan sistem, turunkan jumlah worker. Kualitas encoder tidak berubah: preset FFmpeg, bitrate, dan CRF tetap sama.

## API

```javascript
const AMPreset = require('./am.js');

const preset = await AMPreset.load('project.zip');
await preset.replaceMedia(1, './foto.jpg');
preset.setResolution('720p');
preset.setFPS(60);

await preset.renderToMp4('./hasil.mp4', {
  workers: 4,
  quality: 'high'
});
```

Render satu frame:

```javascript
const renderer = require('./renderer.js');
const result = await renderer.renderPresetToPng(preset, './frame.png', 1500, {
  width: 1080,
  height: 1920
});
console.log(result.warnings);
```

## Cakupan dan batasan

Status fitur memakai `FULL`, `EQUIVALENT`, dan `MISSING`. Detail tabel, perilaku warning, serta efek yang didukung ada di [AM_README.md](AM_README.md). Struktur XML dan package dijelaskan di [SCHEMA.md](SCHEMA.md).

Batasan utama saat ini:

- Layer video bergerak dan mask layer belum dirender; muncul warning.
- Beberapa efek (`blink2`, `colorize`, `brightcont`, `replacecolor`, `vignette`, `rgbsep`) belum diterapkan.
- `motionblur4` dan beberapa komposisi efek bertumpuk memakai pendekatan visual.
- Aritmetika renderer memakai `double` JavaScript, belum bit-exact Float32.
- Render ADB memerlukan perangkat dan perintah export tambahan.

## Struktur repo

```text
am.js               Loader, parser, media slot, export, CLI
renderer.js         Renderer canvas, efek, FFmpeg, worker pool
render-worker.js    Worker thread untuk render frame paralel
render.js           CLI render PNG/MP4
tests/              Regression test
examples/smoke.xml  Preset contoh untuk quick start
am-lib/fonts/       Font yang dipakai renderer teks
AM_README.md        Dokumentasi lengkap cakupan renderer
SCHEMA.md           Dokumentasi XML dan package
```

## Test

```bash
npm test
```

Test worker membutuhkan `ffmpeg` karena membandingkan hasil decode video single-process dan paralel.

## Topik

#AlightMotion #AMPreset #AlightMotionPreset #Renderer #FFmpeg #NodeJS #JavaScript #VideoEditing #MotionGraphics #CLI #OpenSource #Termux #Linux #Android #Proot #Automation
