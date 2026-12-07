#!/usr/bin/env node
/**
 * Server 1 - One-time AI Model Downloader (Pure Node.js, zero Python/PyTorch needed)
 * Downloads official YOLO11s-LGD Gen3 & Gen4 ONNX weights from HuggingFace into server/ai_models/.
 * YOLOv8l (43.7M params, 87.6MB FP16-weight->FP32 ONNX) is already bundled in server/ai_models/yolov8l_cards.onnx.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');

const MODELS_DIR = path.resolve(__dirname, '../ai_models');
if (!fs.existsSync(MODELS_DIR)) {
  fs.mkdirSync(MODELS_DIR, { recursive: true });
}

const DOWNLOADS = [
  {
    name: 'lgd3.onnx',
    minBytes: 30_000_000,
    url: 'https://huggingface.co/sroot/lgd-cards-gen3/resolve/main/model.onnx',
    label: 'YOLO11s-LGD Gen3 (9.45M params, Casino Table Specialist)'
  },
  {
    name: 'lgd4.onnx',
    minBytes: 30_000_000,
    url: 'https://huggingface.co/sroot/lgd-cards-gen4/resolve/main/model.onnx',
    label: 'YOLO11s-LGD Gen4 (9.45M params, Spread-Deck Recall Specialist)'
  },
  {
    name: 'classes.json',
    minBytes: 200,
    url: 'https://huggingface.co/sroot/lgd-cards-gen3/resolve/main/model.classes.json',
    label: '52-Card Class Map'
  }
];

function downloadFile(url, destPath, label, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 8) return reject(new Error('Too many redirects'));
    const tmpPath = destPath + '.tmp';
    const req = https.get(url, { headers: { 'User-Agent': 'Server1-CardAI-Setup/1.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const nextUrl = res.headers.location.startsWith('http')
          ? res.headers.location
          : new URL(res.headers.location, url).toString();
        return downloadFile(nextUrl, destPath, label, redirects + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }

      const total = parseInt(res.headers['content-length'] || '0', 10);
      let received = 0;
      let lastLog = 0;
      const file = fs.createWriteStream(tmpPath);

      res.on('data', (chunk) => {
        received += chunk.length;
        const now = Date.now();
        if (total > 0 && now - lastLog > 1200) {
          lastLog = now;
          const pct = ((received / total) * 100).toFixed(1);
          process.stdout.write(`\r  -> ${path.basename(destPath)}: ${pct}% (${(received / 1e6).toFixed(1)}/${(total / 1e6).toFixed(1)} MB)   `);
        }
      });

      res.pipe(file);
      file.on('finish', () => {
        file.close(() => {
          fs.renameSync(tmpPath, destPath);
          const sz = fs.statSync(destPath).size;
          process.stdout.write(`\r  [OK] ${path.basename(destPath)} downloaded (${(sz / 1e6).toFixed(2)} MB) - ${label}\n`);
          resolve();
        });
      });
      file.on('error', (err) => {
        try { fs.unlinkSync(tmpPath); } catch {}
        reject(err);
      });
    });

    req.on('error', (err) => {
      try { fs.unlinkSync(tmpPath); } catch {}
      reject(err);
    });
  });
}

async function main() {
  console.log('=== Server 1 Multi-Weight Card Vision AI Setup ===');
  console.log(`Target directory: ${MODELS_DIR}`);

  const yolov8lPath = path.join(MODELS_DIR, 'yolov8l_cards.onnx');
  if (fs.existsSync(yolov8lPath) && fs.statSync(yolov8lPath).size > 50_000_000) {
    console.log(`  [OK] yolov8l_cards.onnx present (${(fs.statSync(yolov8lPath).size / 1e6).toFixed(2)} MB) - YOLOv8l 43.7M Backbone`);
  } else {
    console.warn('  [WARN] yolov8l_cards.onnx not found in server/ai_models/ (pull latest trantuan2/server1 main branch).');
  }

  for (const item of DOWNLOADS) {
    const dest = path.join(MODELS_DIR, item.name);
    if (fs.existsSync(dest) && fs.statSync(dest).size >= item.minBytes) {
      console.log(`  [SKIP] ${item.name} already exists (${(fs.statSync(dest).size / 1e6).toFixed(2)} MB)`);
      continue;
    }
    console.log(`Downloading ${item.name} (${item.label})...`);
    await downloadFile(item.url, dest, item.label);
  }

  console.log('=== All AI models ready! Restart server with: pm2 restart all ===');
}

main().catch((err) => {
  console.error('\n[ERROR] Model setup failed:', err.message || err);
  process.exit(1);
});
