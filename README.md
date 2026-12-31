# 3D Anim Studio (Termux + FFmpeg)

Web-based 3D Animation Studio untuk **Three.js** dan **3d-force-graph** dengan dukungan render video (MP4 / GIF) melalui **Node.js + FFmpeg** di **Termux**.

## Cara Menjalankan di Termux (Android)

```bash
pkg update && pkg install -y git nodejs ffmpeg termux-api
termux-setup-storage

git clone https://github.com/Geneticake/anim-studio.git
cd anim-studio
node server.js
```

Lalu buka **`http://localhost:3000`** di browser HP (Chrome/Firefox).

1. Paste kode animasi instan (Three.js atau 3d-force-graph) di tab **Paste Code**.
2. Tap **Run** untuk melihat preview 3D.
3. Pilih format (`MP4` / `GIF`), durasi, dan tap **Render FFmpeg**. Hasil video otomatis bisa diunduh dan tersimpan ke folder `Downloads` HP.
