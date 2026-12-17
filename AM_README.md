# Alight Motion Preset Toolkit

Toolkit Node.js untuk membuka share link, membaca metadata preset, menampilkan URL media, mengganti media, dan merender MP4 langsung tanpa aplikasi Alight Motion.

File utama:

- `am.js` - CLI interaktif, CLI batch, dan modul `AMPreset`.
- `renderer.js` - renderer canvas, PNG, MP4 FFmpeg, jalur ADB, dan pool worker paralel.
- `render-worker.js` - worker thread untuk merender frame di proses paralel.
- `render.js` - CLI khusus render PNG/MP4.
- `SCHEMA.md` - struktur package, XML, media slot, keyframe, dan easing.

## Kebutuhan

- Node.js 20+
- FFmpeg dan FFprobe dengan encoder H.264/H.265 dan AAC
- Dependensi tercatat di `package.json`. Setelah clone jalankan:

```bash
npm ci
```

Project memakai CommonJS (`require`) tanpa `"type": "module"`.

## Menu interaktif

```bash
node am.js
node am.js "https://alightcreative.com/am/share/u/UID/p/PID"
node am.js /path/preset.xml
```

Menu:

```text
1. Ganti Media
2. Atur Export
3. Lihat Detail Info Preset & Semua URL Media
4. Export & Render ke MP4 Sekarang
5. Muat URL Preset / XML Baru
0. Keluar
```

Informasi awal menampilkan judul, author atau UID, resolusi, FPS, durasi, jumlah slot, dan URL semua media.

## URL media

Urutan resolusi URL pada `getPresetInfo()`:

1. Hasil penggantian media (`file://` atau URL sumber pengganti).
2. URL media langsung yang ditemukan di metadata share.
3. URL asli untuk media eksternal (`http`, `file`, `content`, `data`).
4. URL thumbnail share untuk slot gambar bila package tidak menyimpan URL per-media.
5. Aset lokal hasil ekstraksi package (`file://`).

Package Alight Motion menyimpan media di dalam `projectfiles.zip`, bukan sebagai objek Firebase terpisah. Karena itu slot gambar dari share package memakai URL thumbnail publik pada daftar utama. Pilihan menu `3` menampilkan `Aset lokal` untuk file media asli yang sudah diekstrak.

## CLI batch

```bash
node am.js "https://alightcreative.com/am/share/u/NhIWBNZlPdeYPtn6HGLjERRhqUk1/p/eXYmdZfDpL-1d36050007cd9b1f" --fps 60 --res 720p --out ./test_output.mp4
```

Opsi penting:

```text
--out <file>            .mp4, .xml, atau .zip
--set N=path            Ganti media slot N
--fps <number>
--res <720p|1080p|4k|WxH|source>
--bitrate <8M>
--codec <avc|hevc>
--quality <low|medium|high|CRF>
--workers <N|auto>
--info
--json
--refresh
--cache-dir <dir>
--quiet
```

Contoh mengganti media dan merender:

```bash
node am.js project.zip --set 1=./foto.jpg --res 1080p --fps 30 --out hasil.mp4
```

Contoh ekspor XML dan package:

```bash
node am.js project.zip --set 1=./foto.jpg --out hasil.xml
node am.js project.zip --set 1=./foto.jpg --out hasil.zip
```

## Render PNG/MP4

```bash
node render.js project.zip --out frame.png --time 1.5s --res 360x640
node render.js project.zip --out video.mp4 --res 720p --fps 30
node render.js project.zip --out video.mp4 --set 1=./foto.jpg --time 0
```

`--time` menerima milidetik, detik (`1.5s`), atau `mm:ss`.

## Performa render

Render MP4 memakai worker thread paralel secara default (`--workers auto`). Jumlah worker dibatasi oleh jumlah core dan memori tersedia; pada preset 1080p dengan RAM terbatas worker dapat turun menjadi 1. Untuk mengatur manual:

```bash
node render.js project.zip --out video.mp4 --res 720p --workers 4
node am.js project.zip --out video.mp4 --workers 2
AM_WORKERS=3 node render.js project.zip --out video.mp4
```

`--workers 1` memakai jalur single-process. Hasil frame dari pool worker diverifikasi identik piksel dengan render single-process, termasuk urutan frame dan encoding FFmpeg. Jalur efek panas (`tile`, `gradientoverlay2`, `sharpen`, `satvib`, `stretchsegment`, `wipe2`, `mirror`) memakai loop langsung tanpa alokasi mapper per piksel, dan scratch canvas dipakai ulang per layer untuk menekan pemakaian memori. Kualitas encoder tidak diturunkan: preset FFmpeg tetap `veryfast` dengan bitrate/CRF yang sama.

Pada uji 90 frame 270x480, `workers=4` sekitar 3x lebih cepat dibanding single-process dengan output piksel identik.

## API modul

```javascript
const AMPreset = require('./am.js');

const preset = await AMPreset.load('https://alightcreative.com/am/share/u/UID/p/PID');
const info = await preset.getPresetInfo();
console.log(info.slots);

await preset.replaceMedia(1, './foto.jpg');
preset.setResolution('720p');
preset.setFPS(60);
await preset.renderToMp4('./hasil.mp4');
```

Method utama:

- `AMPreset.load(source, options)` - share URL, XML, ZIP, atau object.
- `preset.getPresetInfo()` - metadata, slot, URL media, dan aset lokal.
- `preset.getMediaURL(slot)` - URL hasil normalisasi untuk satu slot.
- `preset.replaceMedia(index, source)` - ganti media dari path, URL, buffer, atau data URI.
- `preset.exportXML(path)` dan `preset.exportPackage(path)`.
- `preset.renderToMp4(path, options)`.

## Cakupan renderer

Status fitur memakai tiga tingkat: `FULL` (mengikuti perilaku aplikasi untuk jalur yang diuji), `EQUIVALENT` (pendekatan visual/fungsional yang diuji), dan `MISSING` (belum direproduksi dan dilaporkan lewat warning).

| Area | Status | Catatan |
| --- | --- | --- |
| Loader share/cache, XML/ZIP, media slot, ganti media, export | FULL | Termasuk package `projectfiles.zip` dan URL media. |
| Shape rect/circle/ellipse/roundrect, transform, pivot, skew, opacity | FULL | Termasuk animasi keyframe dan ancestor chain. |
| Keyframe linear, cubicBezier, elastic, reverse, step, bounce | EQUIVALENT | Urutan keyframe, clamp, dan easing diuji; aritmetika memakai `double` JavaScript. |
| Teks, shadow, wrap, font Roboto | EQUIVALENT | Font kompleks/eksternal dapat berbeda dari perangkat. |
| Group, nullobj, camera, embedScene | EQUIVALENT | Transform dan nested scene didukung; mask layer dilewati dengan warning. |
| Blend mode normal sampai luminosity | FULL | Dipetakan ke compositing canvas; mode tak dikenal memakai normal dan memberi warning. |
| Scatter/repeat | FULL | Konstruksi `perm[i % 255]`, `permMod12`, `grad3`, skala noise 32, dan posisi APK diverifikasi terhadap eksekusi APK. |
| Random order repeat | FULL | LCG dan indeks progress mengikuti decompile. |
| Transform effect: `oscillate3`, `oscillate`, `swing2`, `swing`, `randomdisplace` | EQUIVALENT | Parameter utama dan noise simplex sudah diterapkan. |
| Effect: `lift`, `exposure`, `satvib`, `gaussianblur`, `colorhot`, `tile`, `offset`, `zoomblur3`, `motionblur2/3/4`, `wavewarp2`, `circularripple2`, `turbulentdisplace`, `lumakey3`, `gradientoverlay2`, `sharpen`, `stretch2`, `stretchsegment`, `wipe2`, `mirror`, `fade` | EQUIVALENT | Efek diterapkan berurutan; `motionblur4` memakai sampling diskrit dan komposisi efek bertumpuk dapat berbeda dari aplikasi. |
| Audio `<audio>` dan MP4 H.264/H.265 | FULL | Gain, in/out time, loop, mixing, dan trek AAC senyap. |
| Gradient linear dua stop dan default gradient hitam-putih | EQUIVALENT | Gradient radial, multi-stop, dan four-color gradient belum. |
| Blink2, colorize, brightcont, replacecolor, vignette, rgbsep | MISSING | Efek tidak dihapus saat export dan memunculkan warning saat render. |
| Layer video bergerak | MISSING | Fill media gambar dirender statis; video layer dilewati dengan warning. |
| Mask layer | MISSING | Dilewati dengan warning `mask layer skipped`. |
| Aritmetika Float32 bit-exact | MISSING | Renderer memakai `double` JavaScript; selisih kecil dapat muncul pada animasi presisi tinggi. |
| Render ADB | MISSING | Butuh perangkat, `adb`, dan `--adb-command`; tanpa itu package diekspor dan perintah dihentikan dengan pesan. |

Efek yang tidak dikenal tidak lagi diabaikan diam-diam: renderer mengumpulkan daftar warning, menulis `Renderer warning: ...` ke stderr, dan mengembalikan field `warnings` pada hasil PNG/MP4. Opsi `quiet: true` menyembunyikan log tanpa menghilangkan daftar warning.

Shape `lift` dengan `fill <= 0` menyalin background di belakang layer, sedangkan `fill >= 1` mempertahankan layer. Bila komposisi memakai banyak effect `lift` bertumpuk, perhatikan bahwa hasil dapat berbeda dari aplikasi.

## Verifikasi

Sudah diuji pada preset contoh:

```text
720x1280, 60 fps, 963 frame, durasi 16.05 detik
```

Perintah uji:

```bash
npm test
node am.js "https://alightcreative.com/am/share/u/NhIWBNZlPdeYPtn6HGLjERRhqUk1/p/eXYmdZfDpL-1d36050007cd9b1f" --fps 60 --res 720p --out ./test_output.mp4
ffprobe -v error -show_entries stream=codec_name,width,height,r_frame_rate -of default=noprint_wrappers=1 ./test_output.mp4
```

`npm test` menjalankan tes Node untuk scatter/simplex terhadap nilai APK, keyframe/easing, fill/opacity/gradient, warning fitur tidak didukung, parsing CLI waktu, round-trip XML, dan kesetaraan render paralel dengan single-process.

`README.md` di root bukan dokumentasi toolkit ini dan tidak diubah.
