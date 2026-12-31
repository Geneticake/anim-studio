import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const OUTPUT_DIR = path.join(__dirname, 'renders');
const AUDIO_DIR = path.join(__dirname, 'audio_tmp');
const TERMUX_DOWNLOADS = path.join(os.homedir(), 'storage', 'downloads');
const TERMUX_MOVIES = path.join(os.homedir(), 'storage', 'movies', 'AnimStudio');

fs.mkdirSync(OUTPUT_DIR, { recursive: true });
fs.mkdirSync(AUDIO_DIR, { recursive: true });

const CRF_MAP = { low: '26', medium: '21', high: '17', ultra: '14' };

function checkCmd(cmd, args = ['-version']) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 3000 }, (err) => resolve(!err));
  });
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function safeName(name) {
  return path.basename(decodeURIComponent(name || '')).replace(/[^a-zA-Z0-9._-]/g, '_');
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code === 0) resolve(stderr);
      else reject(new Error(`ffmpeg exited with code ${code}:\n${stderr.slice(-1200)}`));
    });
  });
}

function getDiskFreeMb(targetDir) {
  return new Promise((resolve) => {
    execFile('df', ['-Pm', targetDir], { timeout: 2000 }, (err, stdout) => {
      if (err) return resolve(null);
      const lines = stdout.trim().split('\n');
      if (lines.length < 2) return resolve(null);
      const cols = lines[1].trim().split(/\s+/);
      const avail = Number(cols[3]);
      resolve(Number.isFinite(avail) ? avail : null);
    });
  });
}

function getTempC() {
  const zones = ['/sys/class/thermal/thermal_zone0/temp', '/sys/class/thermal/thermal_zone1/temp'];
  for (const z of zones) {
    try {
      const raw = Number(fs.readFileSync(z, 'utf8').trim());
      if (Number.isFinite(raw) && raw > 0) return raw > 1000 ? +(raw / 1000).toFixed(1) : raw;
    } catch {}
  }
  return null;
}

function dirStats(dir) {
  let bytes = 0;
  let count = 0;
  if (!fs.existsSync(dir)) return { bytes, count };
  for (const entry of fs.readdirSync(dir)) {
    const p = path.join(dir, entry);
    try {
      const st = fs.statSync(p);
      if (st.isFile()) {
        bytes += st.size;
        count++;
      }
    } catch {}
  }
  return { bytes, count };
}

const server = http.createServer(async (req, res) => {
  setCors(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  // Health check
  if (req.method === 'GET' && pathname === '/api/health') {
    const [hasFfmpeg, hasMediaScan] = await Promise.all([
      checkCmd('ffmpeg', ['-version']),
      checkCmd('which', ['termux-media-scan'])
    ]);
    return sendJson(res, 200, {
      ok: true,
      ffmpeg: hasFfmpeg,
      termuxMediaScan: hasMediaScan,
      termuxDownloadsExists: fs.existsSync(TERMUX_DOWNLOADS),
      outputDir: OUTPUT_DIR
    });
  }

  // System Info dropdown
  if (req.method === 'GET' && pathname === '/api/sysinfo') {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const diskFreeMb = await getDiskFreeMb(OUTPUT_DIR);
    return sendJson(res, 200, {
      ramTotalMb: Math.round(totalMem / 1048576),
      ramUsedMb: Math.round(usedMem / 1048576),
      ramFreeMb: Math.round(freeMem / 1048576),
      diskFreeMb,
      tempC: getTempC(),
      nodeMemMb: Math.round(process.memoryUsage().rss / 1048576),
      uptimeSec: Math.round(process.uptime()),
      arch: os.arch(),
      platform: os.platform()
    });
  }

  // Storage usage
  if (req.method === 'GET' && pathname === '/api/storage') {
    const renders = dirStats(OUTPUT_DIR);
    const audio = dirStats(AUDIO_DIR);
    return sendJson(res, 200, { renders, audio });
  }

  // Storage cleanup
  if (req.method === 'POST' && pathname === '/api/cleanup') {
    const mode = url.searchParams.get('mode') || 'old';
    let removed = 0;
    const now = Date.now();
    const sevenDays = 7 * 24 * 3600 * 1000;

    if (mode === 'audio' || mode === 'all') {
      for (const f of fs.readdirSync(AUDIO_DIR)) {
        try { fs.unlinkSync(path.join(AUDIO_DIR, f)); removed++; } catch {}
      }
    }
    if (mode === 'old' || mode === 'all') {
      for (const f of fs.readdirSync(OUTPUT_DIR)) {
        const fp = path.join(OUTPUT_DIR, f);
        try {
          const st = fs.statSync(fp);
          if (mode === 'all' || (now - st.mtimeMs > sevenDays)) {
            fs.unlinkSync(fp);
            removed++;
          }
        } catch {}
      }
    }
    return sendJson(res, 200, { ok: true, removed });
  }

  // Upload optional audio track
  if (req.method === 'POST' && pathname === '/api/audio') {
    const raw = safeName(url.searchParams.get('name') || 'audio.mp3');
    const ext = path.extname(raw) || '.mp3';
    const audioId = `aud-${Date.now()}${ext}`;
    const dest = path.join(AUDIO_DIR, audioId);
    const ws = fs.createWriteStream(dest);
    req.pipe(ws);
    ws.on('finish', () => {
      const st = fs.statSync(dest);
      sendJson(res, 200, { ok: true, audioId, name: raw, size: st.size });
    });
    ws.on('error', (err) => sendJson(res, 500, { error: err.message }));
    return;
  }

  // List rendered videos for Gallery
  if (req.method === 'GET' && pathname === '/api/videos') {
    const files = fs.readdirSync(OUTPUT_DIR)
      .filter((f) => /\.(mp4|gif|webm)$/i.test(f))
      .map((f) => {
        const st = fs.statSync(path.join(OUTPUT_DIR, f));
        return {
          name: f,
          size: st.size,
          mtime: st.mtimeMs,
          url: `/renders/${encodeURIComponent(f)}`
        };
      })
      .sort((a, b) => b.mtime - a.mtime);
    return sendJson(res, 200, { videos: files });
  }

  // Move video to Android shared storage (Termux)
  if (req.method === 'POST' && pathname.startsWith('/api/videos/') && pathname.endsWith('/move')) {
    const name = safeName(pathname.slice('/api/videos/'.length, -'/move'.length));
    const src = path.join(OUTPUT_DIR, name);
    if (!fs.existsSync(src)) return sendJson(res, 404, { error: 'Video tidak ditemukan' });

    const targetDir = fs.existsSync(path.join(os.homedir(), 'storage'))
      ? TERMUX_MOVIES
      : path.join(os.homedir(), 'AnimStudioExports');
    fs.mkdirSync(targetDir, { recursive: true });
    const dest = path.join(targetDir, name);
    fs.copyFileSync(src, dest);
    execFile('termux-media-scan', [dest], () => {});
    return sendJson(res, 200, { ok: true, path: dest });
  }

  // Delete video from Gallery
  if (req.method === 'DELETE' && pathname.startsWith('/api/videos/')) {
    const name = safeName(pathname.slice('/api/videos/'.length));
    const target = path.join(OUTPUT_DIR, name);
    if (!fs.existsSync(target)) return sendJson(res, 404, { error: 'Video tidak ditemukan' });
    fs.unlinkSync(target);
    return sendJson(res, 200, { ok: true });
  }

  // Serve rendered videos with HTTP Range support
  if (req.method === 'GET' && pathname.startsWith('/renders/')) {
    const name = safeName(pathname.slice('/renders/'.length));
    const filePath = path.join(OUTPUT_DIR, name);
    if (!fs.existsSync(filePath)) {
      res.writeHead(404);
      return res.end('Not found');
    }
    const stat = fs.statSync(filePath);
    const ext = path.extname(name).toLowerCase();
    const contentType = ext === '.gif' ? 'image/gif' : ext === '.webm' ? 'video/webm' : 'video/mp4';
    const range = req.headers.range;

    if (range) {
      const [startStr, endStr] = range.replace(/bytes=/, '').split('-');
      const start = parseInt(startStr, 10);
      const end = endStr ? parseInt(endStr, 10) : stat.size - 1;
      const chunkSize = end - start + 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': contentType
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, {
        'Content-Length': stat.size,
        'Accept-Ranges': 'bytes',
        'Content-Type': contentType
      });
      fs.createReadStream(filePath).pipe(res);
    }
    return;
  }

  // Core Render endpoint: accepts .webm canvas stream and encodes via FFmpeg
  if (req.method === 'POST' && pathname === '/api/render') {
    const format = url.searchParams.get('format') === 'gif' ? 'gif' : 'mp4';
    const fps = Math.min(60, Math.max(10, Number(url.searchParams.get('fps') || 30)));
    const quality = CRF_MAP[url.searchParams.get('quality')] || CRF_MAP.medium;
    const audioId = url.searchParams.get('audioId') ? safeName(url.searchParams.get('audioId')) : '';
    const loopAudio = url.searchParams.get('loopAudio') === '1';
    const audioVol = Math.min(2, Math.max(0, Number(url.searchParams.get('audioVol') || 1)));

    const rawName = (url.searchParams.get('name') || 'anim').replace(/[^a-zA-Z0-9_-]/g, '_');
    const stamp = Date.now();
    const tmpInput = path.join(os.tmpdir(), `${rawName}-${stamp}.webm`);
    const outFileName = `${rawName}-${stamp}.${format}`;
    const outPath = path.join(OUTPUT_DIR, outFileName);

    const writeStream = fs.createWriteStream(tmpInput);
    req.pipe(writeStream);

    writeStream.on('error', (err) => sendJson(res, 500, { error: err.message }));

    writeStream.on('finish', async () => {
      try {
        const audioPath = audioId ? path.join(AUDIO_DIR, audioId) : '';
        const hasAudio = audioPath && fs.existsSync(audioPath);

        let ffmpegArgs;
        if (format === 'gif') {
          ffmpegArgs = [
            '-y', '-i', tmpInput,
            '-vf', `fps=${Math.min(fps, 20)},scale=540:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse`,
            outPath
          ];
        } else if (hasAudio) {
          ffmpegArgs = [
            '-y', '-i', tmpInput,
            ...(loopAudio ? ['-stream_loop', '-1'] : []),
            '-i', audioPath,
            '-r', String(fps),
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', quality, '-pix_fmt', 'yuv420p',
            '-filter:a', `volume=${audioVol}`,
            '-c:a', 'aac', '-b:a', '128k', '-shortest',
            '-movflags', '+faststart',
            outPath
          ];
        } else {
          ffmpegArgs = [
            '-y', '-i', tmpInput,
            '-r', String(fps),
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', quality, '-pix_fmt', 'yuv420p',
            '-movflags', '+faststart',
            outPath
          ];
        }

        await runFfmpeg(ffmpegArgs);

        let savedToDownloads = false;
        if (fs.existsSync(TERMUX_DOWNLOADS)) {
          const dlPath = path.join(TERMUX_DOWNLOADS, outFileName);
          fs.copyFileSync(outPath, dlPath);
          savedToDownloads = true;
          execFile('termux-media-scan', [dlPath], () => {});
        }

        const stat = fs.statSync(outPath);
        res.writeHead(200, {
          'Content-Type': format === 'gif' ? 'image/gif' : 'video/mp4',
          'Content-Length': stat.size,
          'Content-Disposition': `attachment; filename="${outFileName}"`,
          'X-Saved-Downloads': savedToDownloads ? 'true' : 'false',
          'X-Output-File': outFileName
        });
        fs.createReadStream(outPath).pipe(res);
      } catch (err) {
        sendJson(res, 500, { error: err.message });
      } finally {
        fs.unlink(tmpInput, () => {});
      }
    });
    return;
  }

  // Static files from public/
  let filePath = pathname === '/' ? '/index.html' : pathname;
  filePath = path.normalize(filePath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, filePath);

  if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
    const ext = path.extname(fullPath);
    const mime = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.png': 'image/png'
    }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime });
    fs.createReadStream(fullPath).pipe(res);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

server.listen(PORT, HOST, () => {
  console.log(`3D Anim Studio running at http://localhost:${PORT}`);
});
