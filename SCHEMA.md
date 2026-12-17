# Alight Motion Package Schema

Dokumen ini menjelaskan struktur yang dipakai `am.js` dan `renderer.js`.

## Layout package

Package adalah ZIP berisi satu file XML proyek dan aset media.

```text
projectfiles.zip
├── 2a3143d7-c5f5-47f8-961b-22f99c531d06.xml
├── 1000429897..png
├── 1000429901..png
├── 1000429902..png
└── manifest.txt
```

`manifest.txt` berisi satu entri per baris:

```text
SHA1_HEX:NAMA_FILE
```

Cache share link:

```text
~/.cache/am-preset/<uid>_<pid>/
├── metadata.json
└── projectfiles.zip
```

## Root proyek

Contoh atribut root:

```xml
<scene
  title="ib: r.rikiansyah"
  width="1080"
  height="1920"
  fps="60"
  totalTime="16049"
  bgcolor="#000000"
  templateLink="share/u/UID/p/PID/projectfiles.zip" />
```

Satuan:

- `width`, `height`: piksel.
- `fps`: frame per detik.
- `totalTime`: milidetik.
- warna: `#RRGGBB`, `#AARRGGBB`, atau array RGBA.

`templateLink` menunjuk package asal dan dipakai untuk membentuk URL package Firebase.
Root proyek pada file Alight Motion saat ini adalah `<scene>`, bukan `<project>`.

## Media

Media package memakai referensi `amproj:`.

```xml
<media
  uri="amproj:1000429897..png"
  filename="1000429897..png"
  type="image/png"
  width="1080"
  height="1920"
  duration="0" />
```

Media preset lokal memakai `am:`.

```xml
<media uri="am:0f3c...e1.jpg" type="image/jpeg" width="1080" height="1920" />
```

Skema referensi yang didukung:

- `amproj:` - aset di dalam ZIP package.
- `am:` - aset media preset.
- `file://` - file lokal.
- `content://` - URI Android.
- `data:` - data URI.
- `http://`, `https://` - media eksternal.

Layer `fillType="video"` belum dirender sebagai video bergerak; gunakan
media gambar atau render preset tersebut lewat Alight Motion.

Saat media diganti, semua node scene yang memakai slot tersebut diperbarui:

```text
uri, sig, type, width, height, duration, infoUpdated, filename
```

Package replacement mendapat nama file baru:

```text
<20 karakter SHA1>.<ext>
```

Objek slot setelah parsing:

```javascript
{
  index, key, uri, filename, kind, mime, sha1, ext,
  width, height, duration, refs, mediaNodes,
  buffer, source, replaced, replacedWith
}
```

`refs` adalah daftar node dan atribut yang menunjuk ke slot, misalnya shape `src` atau media `uri`.

## Scene

Urutan elemen di XML diperlakukan sebagai urutan belakang ke depan. Renderer menggambar dari elemen pertama ke terakhir.

Jenis elemen utama:

- `shape` - path, rectangle, circle, ellipse, round rectangle.
- `text` - teks statis atau keyable.
- `embedScene` - scene Alight Motion lain yang disisipkan.
- `group` - wadah transform dan opacity.
- `nullobj` - transform parent tanpa gambar.
- `camera` - transform kamera.
- `audio` - track audio yang dicampur ke output MP4.

Node dengan `blending="mask"` dilewati oleh renderer.

## Transform

Transformasi diterapkan dengan urutan:

```text
translate(location)
translate(pivot)
rotate(rotation)
scale(scale)
skew(skewY, skewX)
translate(-pivot)
rotate(orientation)
scale(size)
```

Satuan rotasi adalah derajat. `size` shape adalah setengah lebar dan setengah tinggi.

Contoh shape layar penuh pada kanvas `1080x1920` di titik tengah:

```xml
<shape location="540,960" size="540,960" />
```

Renderer memakai:

```text
left   = -size.x
top    = -size.y
width  =  size.x * 2
height =  size.y * 2
```

## Keyable

Nilai dapat berupa nilai tetap atau daftar keyframe:

```xml
<property k="0:1;1000:0" />
```

Format dasar:

```text
waktu:nilai;waktu:nilai;...
```

Waktu dalam milidetik. Nilai dapat berupa angka, vektor (`x,y`), warna, atau string.

Resolusi nilai pada waktu `t`:

1. Ambil keyframe terakhir dengan waktu `<= t`.
2. Ambil keyframe pertama dengan waktu `>= t`.
3. Bila hanya satu, pakai nilai tersebut.
4. Bila keduanya ada, interpolasi memakai easing keyframe tujuan.
5. Sebelum keyframe pertama, pakai keyframe pertama.
6. Setelah keyframe terakhir, pakai keyframe terakhir.

## Easing

Easing dipasang pada keyframe tujuan.

Bentuk yang didukung:

```text
linear
cubicBezier(x1,y1,x2,y2)
elastic(...)
reverse
```

`applyEasing()` dan `keyableValue()` menjadi implementasi acuan renderer.

## Gradient

Gradient linear memakai koordinat relatif `0..1` terhadap kotak shape:

```text
startX = (start.x - 0.5) * width
startY = (start.y - 0.5) * height
endX   = (end.x   - 0.5) * width
endY   = (end.y   - 0.5) * height
```

Renderer mendukung dua stop warna. Gradient kompleks dan four-color gradient belum direproduksi penuh.

## Teks

Atribut teks yang dibaca:

- `content`
- `font`
- `size`
- `lineHeight`
- `align`
- `wrapWidth`
- `fillColor`
- `shadow`

Font query string dapat berisi `name` dan `weight`.

Font weight 700 ke atas memakai:

```text
am-lib/fonts/Roboto-Black.ttf
```

Teks di-wrap berdasarkan `wrapWidth`. Bila `wrapWidth` tidak ada, teks tidak di-wrap.

## Embed scene

`embedScene` menyimpan scene XML di dalam node.

Waktu lokal:

```text
localTime = clamp(sceneTime - embed.startTime, 0, nested.totalTime)
```

Ukuran dan posisi embed mengikuti transform node `embedScene`.

## Compositing

Renderer mendukung blend mode:

- normal
- multiply
- screen
- overlay
- darken
- lighten
- color-dodge
- color-burn
- hard-light
- soft-light
- difference
- exclusion
- hue
- saturation
- color
- luminosity

Opacity efektif adalah hasil kali opacity seluruh ancestor dan opacity elemen.

## Efek

Efek yang diterapkan renderer:

```text
circularripple2, colorhot, exposure, fade, gaussianblur,
gradientoverlay2, lift, lumakey3, mirror, motionblur2, motionblur3,
motionblur4, offset, oscillate, oscillate3, randomdisplace,
repeat.scatter, satvib, sharpen, stretch2, stretchsegment, swing,
swing2, tile, turbulentdisplace, wavewarp2, wipe2, zoomblur3
```

`oscillate`, `oscillate3`, `swing`, `swing2`, dan `randomdisplace`
diterapkan pada transform. `repeat.scatter` memakai simplex noise 3D
dengan `perm[i % 255]`, `permMod12 = perm % 12`, `grad3` kanonik, dan
skala akhir `32.0`. Nilai noise diverifikasi terhadap eksekusi APK
Alight Motion.

Shape `lift` dengan nilai `fill <= 0` menyalin background di belakang
layer; `fill >= 1` tidak mengubah layer. `satvib` mengikuti konversi YUV
dan rumus vibrance shader Alight Motion. `motionblur2/3/4` memakai
sampling temporal diskrit sehingga hasilnya `EQUIVALENT`, bukan identik
bit-per-bit.

Efek yang belum direproduksi:

```text
blink2, brightcont, colorize, fourcolorgradient, replacecolor, rgbsep, vignette
```

Efek ini tetap disimpan saat ekspor XML/package dan tidak dihapus.
Saat render, efek yang tidak dikenal menghasilkan warning
`Renderer warning: ...` dan daftar `warnings` pada hasil render.
Layer `blending="mask"` dan layer video juga dilewati dengan warning.

## Render MP4

Input FFmpeg:

```text
rawvideo, rgba, <width>x<height>, <fps>
```

Encoder:

```text
avc  -> libx264
hevc -> libx265
```

Output:

```text
H.264/H.265, yuv420p, AAC 128k, faststart
```

Durasi mengikuti `totalTime`. Jumlah frame:

```text
ceil(totalTime * fps / 1000)
```

Audio dari node `audio` dicampur memakai FFmpeg. Setiap track mengikuti
`inTime`, `outTime`, `startTime`, `endTime`, gain, speed, dan loop; track
digabung dengan `amix normalize=0`, lalu di-pad atau di-trim sesuai durasi
video. Bila preset tidak memiliki track audio aktif, output memakai AAC
senyap.

## URL publik

Package:

```text
https://firebasestorage.googleapis.com/v0/b/alight-creative.appspot.com/o/share%2Fu%2FUID%2Fp%2FPID%2Fprojectfiles.zip?alt=media
```

Thumbnail:

```text
https://firebasestorage.googleapis.com/v0/b/alight-creative.appspot.com/o/share%2Fu%2FUID%2Fp%2FPID%2Fthumb-med.jpg?alt=media&token=TOKEN
```

URL thumbnail berasal dari metadata share. URL media per-slot hanya tersedia bila metadata menyimpannya.
