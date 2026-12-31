import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, 'public');
const OUTPUT_DIR = path.join(__dirname, 'renders');
const TERMUX_DOWNLOADS = path.join(os.homedir(), 'storage', 'downloads');

fs.mkdirSync(OUTPUT_DIR, { recursive: true });

function checkCmd(cmd, args = ['-version']) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 3000 }, (err) => resolve(!err));
  });
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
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

const server = http.createServer(async (req, res) => {
  setCors(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  // Health check: verify ffmpeg & Termux environment
  if (req.method === 'GET' && url.pathname === '/api/health') {
    const [hasFfmpeg, hasMediaScan] = await Promise.all([
      checkCmd('ffmpeg', ['-version']),
      checkCmd('which', ['termux-media-scan'])
    ]);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      ffmpeg: hasFfmpeg,
      termuxMediaScan: hasMediaScan,
      termuxDownloadsExists: fs.existsSync(TERMUX_DOWNLOADS),
      outputDir: OUTPUT_DIR
    }));
    return;
  }

  // Render endpoint: accepts raw .webm stream and converts via ffmpeg
  if (req.method === 'POST' && url.pathname === '/api/render') {
    const format = url.searchParams.get('format') === 'gif' ? 'gif' : 'mp4';
    const fps = Math.min(60, Math.max(10, Number(url.searchParams.get('fps') || 30)));
    const rawName = (url.searchParams.get('name') || 'animation').replace(/[^a-zA-Z0-9_-]/g, '_');
    const stamp = Date.now();
    const tmpInput = path.join(os.tmpdir(), `${rawName}-${stamp}.webm`);
    const outFileName = `${rawName}-${stamp}.${format}`;
    const outPath = path.join(OUTPUT_DIR, outFileName);

    const writeStream = fs.createWriteStream(tmpInput);
    req.pipe(writeStream);

    writeStream.on('error', (err) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    });

    writeStream.on('finish', async () => {
      try {
        const ffmpegArgs = format === 'gif'
          ? [
              '-y', '-i', tmpInput,
              '-vf', `fps=${Math.min(fps, 20)},scale=540:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse`,
              outPath
            ]
          : [
              '-y', '-i', tmpInput,
              '-r', String(fps),
              '-c:v', 'libx264',
              '-preset', 'veryfast',
              '-crf', '20',
              '-pix_fmt', 'yuv420p',
              '-movflags', '+faststart',
              outPath
            ];

        await runFfmpeg(ffmpegArgs);

        // If running in Termux with storage setup, copy to Android Downloads & scan media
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
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      } finally {
        fs.unlink(tmpInput, () => {});
      }
    });
    return;
  }

  // Serve static files from public/
  let filePath = url.pathname === '/' ? '/index.html' : url.pathname;
  filePath = path.normalize(filePath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, filePath);

  if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
    const ext = path.extname(fullPath);
    const mime = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8'
    }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime });
    fs.createReadStream(fullPath).pipe(res);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Anim Studio running at http://localhost:${PORT}`);
});
