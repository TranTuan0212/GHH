"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.cardVisionAI = void 0;
exports.parseCardMeta = parseCardMeta;
const fs_1 = __importDefault(require("fs"));
const os_1 = __importDefault(require("os"));
const path_1 = __importDefault(require("path"));
const DEFAULT_CLASSES = [
    '10C', '10D', '10H', '10S', '2C', '2D', '2H', '2S', '3C', '3D', '3H', '3S',
    '4C', '4D', '4H', '4S', '5C', '5D', '5H', '5S', '6C', '6D', '6H', '6S',
    '7C', '7D', '7H', '7S', '8C', '8D', '8H', '8S', '9C', '9D', '9H', '9S',
    'AC', 'AD', 'AH', 'AS', 'JC', 'JD', 'JH', 'JS', 'KC', 'KD', 'KH', 'KS',
    'QC', 'QD', 'QH', 'QS'
];
const MODEL_SPECS = [
    {
        id: 'yolov8l',
        filename: 'yolov8l_cards.onnx',
        label: 'YOLOv8l V3 43.7M',
        paramsM: 43.65,
        weight: 1.45,
        minBytes: 30_000_000,
        fastEligible: false
    },
    {
        id: 'lgd3',
        filename: 'lgd3.onnx',
        label: 'YOLO11s-LGD3',
        paramsM: 9.45,
        weight: 1.10,
        minBytes: 20_000_000,
        fastEligible: true
    },
    {
        id: 'lgd4',
        filename: 'lgd4.onnx',
        label: 'YOLO11s-LGD4',
        paramsM: 9.45,
        weight: 0.85,
        minBytes: 20_000_000,
        fastEligible: true
    }
];
const RANK_TO_VN = {
    A: 'Át',
    '2': 'Hai',
    '3': 'Ba',
    '4': 'Bốn',
    '5': 'Năm',
    '6': 'Sáu',
    '7': 'Bảy',
    '8': 'Tám',
    '9': 'Chín',
    '10': 'Mười',
    J: 'Bồi',
    Q: 'Đầm',
    K: 'Già'
};
const RANK_TO_REMOTE = {
    A: '1',
    '2': '2',
    '3': '3',
    '4': '4',
    '5': '5',
    '6': '6',
    '7': '7',
    '8': '8',
    '9': '9',
    '10': '10',
    J: '11',
    Q: '12',
    K: '13'
};
const SUIT_META = {
    S: { symbol: '♠', vn: 'Bích', color: 'black' },
    C: { symbol: '♣', vn: 'Chuồn', color: 'black' },
    D: { symbol: '♦', vn: 'Rô', color: 'red' },
    H: { symbol: '♥', vn: 'Cơ', color: 'red' }
};
function parseCardMeta(code) {
    const clean = code.trim().toUpperCase();
    const suit = clean.slice(-1);
    const rank = clean.slice(0, -1);
    const sMeta = SUIT_META[suit] || { symbol: '?', vn: '', color: 'black' };
    const vnRank = RANK_TO_VN[rank] || rank;
    return {
        code: clean,
        rank,
        suit,
        suitSymbol: sMeta.symbol,
        suitColor: sMeta.color,
        displayShort: `${rank}${sMeta.symbol}`,
        vietnameseName: `${vnRank} ${sMeta.vn}`.trim(),
        remoteCardValue: RANK_TO_REMOTE[rank] || rank
    };
}
function boxIoU(a, b) {
    const ix1 = Math.max(a.x1, b.x1);
    const iy1 = Math.max(a.y1, b.y1);
    const ix2 = Math.min(a.x2, b.x2);
    const iy2 = Math.min(a.y2, b.y2);
    const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
    if (inter <= 0)
        return 0;
    const areaA = Math.max(0, a.x2 - a.x1) * Math.max(0, a.y2 - a.y1);
    const areaB = Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1);
    const denom = areaA + areaB - inter;
    return denom > 0 ? inter / denom : 0;
}
function rotateBoxBack(box, angleCW, origW = 1, origH = 1, rotW = 1, rotH = 1) {
    // Sharp `.rotate(angleCW)` rotates image clockwise by angleCW degrees around center.
    // Inverse maps normalized (x', y') in rotated image back to normalized (x, y) in original image.
    const normAng = ((angleCW % 360) + 360) % 360;
    if (normAng === 0)
        return box;
    const pts = [
        [box.x1, box.y1],
        [box.x2, box.y1],
        [box.x2, box.y2],
        [box.x1, box.y2]
    ];
    const mapped = pts.map(([xr, yr]) => {
        if (normAng === 90)
            return [yr, 1 - xr];
        if (normAng === 180)
            return [1 - xr, 1 - yr];
        if (normAng === 270)
            return [1 - yr, xr];
        const rad = (normAng * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const dx = (xr - 0.5) * rotW;
        const dy = (yr - 0.5) * rotH;
        const ox = dx * cos + dy * sin;
        const oy = -dx * sin + dy * cos;
        return [0.5 + ox / Math.max(1, origW), 0.5 + oy / Math.max(1, origH)];
    });
    const xs = mapped.map((p) => p[0]);
    const ys = mapped.map((p) => p[1]);
    return {
        x1: Math.max(0, Math.min(1, Math.min(...xs))),
        y1: Math.max(0, Math.min(1, Math.min(...ys))),
        x2: Math.max(0, Math.min(1, Math.max(...xs))),
        y2: Math.max(0, Math.min(1, Math.max(...ys)))
    };
}
function decodeBase64Image(raw) {
    const comma = raw.indexOf(',');
    const b64 = comma >= 0 ? raw.slice(comma + 1) : raw;
    return Buffer.from(b64, 'base64');
}
class CardVisionAIService {
    ort = null;
    sharp = null;
    classes = DEFAULT_CLASSES;
    models = [];
    initPromise = null;
    loading = false;
    initError;
    missingDeps = [];
    queueTail = Promise.resolve();
    queuedCount = 0;
    maxQueued = 30;
    getModelsDir() {
        // Works both in ts-node (src/services) and compiled (dist/services)
        return path_1.default.resolve(__dirname, '../../ai_models');
    }
    loadOptionalDeps() {
        this.missingDeps = [];
        if (!this.ort) {
            try {
                this.ort = require('onnxruntime-node');
            }
            catch {
                this.missingDeps.push('onnxruntime-node');
            }
        }
        if (!this.sharp) {
            try {
                this.sharp = require('sharp');
                // Bound libvips cache strictly so repeated snapshots never accumulate RAM on VPS
                if (typeof this.sharp.cache === 'function') {
                    this.sharp.cache({ memory: 20, files: 0, items: 10 });
                }
            }
            catch {
                this.missingDeps.push('sharp');
            }
        }
        return this.missingDeps.length === 0;
    }
    getStatus() {
        const modelsDir = this.getModelsDir();
        const depsOk = this.loadOptionalDeps();
        const missingModels = [];
        for (const spec of MODEL_SPECS) {
            const p = path_1.default.join(modelsDir, spec.filename);
            if (!fs_1.default.existsSync(p) || fs_1.default.statSync(p).size < spec.minBytes) {
                missingModels.push(spec.filename);
            }
        }
        const loaded = this.models.map((m) => ({
            id: m.spec.id,
            label: m.spec.label,
            paramsM: m.spec.paramsM,
            weight: m.spec.weight,
            sizeMB: Number(m.sizeMB.toFixed(1))
        }));
        // If not yet initialized in RAM, inspect on-disk available models so UI knows it's ready to lazy-load
        const diskReadyCount = MODEL_SPECS.length - missingModels.length;
        const totalParamsM = loaded.length > 0
            ? Number(loaded.reduce((s, m) => s + m.paramsM, 0).toFixed(2))
            : Number(MODEL_SPECS
                .filter((spec) => !missingModels.includes(spec.filename))
                .reduce((s, m) => s + m.paramsM, 0)
                .toFixed(2));
        return {
            ready: depsOk && diskReadyCount > 0,
            loading: this.loading,
            cpuCores: os_1.default.cpus().length,
            modelsDir,
            loadedModels: loaded,
            totalParamsM,
            missingModels,
            missingDependencies: this.missingDeps,
            setupCommand: 'cd /var/www/liveapp/server && npm install --omit=dev && node scripts/setup_ai_models.js && pm2 restart all',
            error: this.initError
        };
    }
    async ensureLoaded() {
        if (this.models.length > 0)
            return;
        if (this.initPromise)
            return this.initPromise;
        this.initPromise = (async () => {
            this.loading = true;
            this.initError = undefined;
            try {
                if (!this.loadOptionalDeps()) {
                    throw new Error(`Thieu thu vien AI (${this.missingDeps.join(', ')}). Chay: npm install --omit=dev`);
                }
                const modelsDir = this.getModelsDir();
                const clsPath = path_1.default.join(modelsDir, 'classes.json');
                if (fs_1.default.existsSync(clsPath)) {
                    try {
                        const parsed = JSON.parse(fs_1.default.readFileSync(clsPath, 'utf-8'));
                        if (Array.isArray(parsed) && parsed.length === 52) {
                            this.classes = parsed;
                        }
                    }
                    catch { }
                }
                const cpuCores = Math.max(2, os_1.default.cpus().length);
                const loaded = [];
                for (const spec of MODEL_SPECS) {
                    const fullPath = path_1.default.join(modelsDir, spec.filename);
                    if (!fs_1.default.existsSync(fullPath))
                        continue;
                    const st = fs_1.default.statSync(fullPath);
                    if (st.size < spec.minBytes)
                        continue;
                    const t0 = Date.now();
                    // Thread allocation tuned for sequential execution inside FIFO queue (zero cross-model thread contention!)
                    const intraThreads = spec.id === 'yolov8l'
                        ? Math.max(2, Math.min(6, Math.floor(cpuCores * 0.75)))
                        : Math.max(2, Math.min(4, Math.floor(cpuCores * 0.5)));
                    const session = await this.ort.InferenceSession.create(fullPath, {
                        executionProviders: ['cpu'],
                        graphOptimizationLevel: 'all',
                        enableCpuMemArena: true,
                        enableMemPattern: true,
                        intraOpNumThreads: intraThreads,
                        interOpNumThreads: 1
                    });
                    const inputName = session.inputNames?.[0] || 'images';
                    const outputName = session.outputNames?.[0] || 'output0';
                    loaded.push({
                        spec,
                        session,
                        inputName,
                        outputName,
                        sizeMB: st.size / 1e6
                    });
                    console.log(`[CardVisionAI] Loaded ${spec.label} (${(st.size / 1e6).toFixed(1)} MB, ${intraThreads}t) in ${Date.now() - t0}ms`);
                }
                if (loaded.length === 0) {
                    throw new Error('Khong tim thay model ONNX nao trong server/ai_models/. Hay chay: node scripts/setup_ai_models.js');
                }
                this.models = loaded;
            }
            catch (err) {
                this.initError = err?.message || String(err);
                this.initPromise = null;
                throw err;
            }
            finally {
                this.loading = false;
            }
        })();
        return this.initPromise;
    }
    async prepareTensor(imgBuffer, options) {
        const TARGET = 640;
        const maxFit = options.maxFit ?? TARGET;
        const rotateCW = options.rotateCW ?? 0;
        const baseMeta = options.crop
            ? { width: options.crop.width, height: options.crop.height }
            : (options.metaHint || await this.sharp(imgBuffer).metadata());
        const origW = baseMeta.width || 640;
        const origH = baseMeta.height || 640;
        const rad = (rotateCW * Math.PI) / 180;
        const rotW = rotateCW === 0 ? origW : Math.max(16, Math.round(Math.abs(origW * Math.cos(rad)) + Math.abs(origH * Math.sin(rad))));
        const rotH = rotateCW === 0 ? origH : Math.max(16, Math.round(Math.abs(origW * Math.sin(rad)) + Math.abs(origH * Math.cos(rad))));
        let scale = Math.min(maxFit / rotW, maxFit / rotH);
        if (!options.allowUpscale) {
            scale = Math.min(1.0, scale);
        }
        const nw = Math.max(16, Math.min(TARGET, Math.round(rotW * scale)));
        const nh = Math.max(16, Math.min(TARGET, Math.round(rotH * scale)));
        // Single sharp pipeline directly to raw RGB (ZERO PNG encode/decode overhead!)
        let pipe = this.sharp(imgBuffer).removeAlpha().toColorspace('srgb');
        if (options.crop) {
            pipe = pipe.extract(options.crop);
        }
        if (rotateCW !== 0) {
            pipe = pipe.rotate(rotateCW, { background: options.padBg || { r: 24, g: 82, b: 48 } });
        }
        if (options.lowLightLiftGain && options.lowLightLiftGain > 1.05) {
            // Gentle color-preserving low-light rescue: mild 3x3 median suppresses dark sensor grain before linear gain
            pipe = pipe.median(3).linear(options.lowLightLiftGain, 0);
        }
        else if (options.enhance) {
            pipe = pipe.normalize().sharpen({ sigma: 1.35, m1: 1.0, m2: 2.0 });
        }
        const { data, info } = await pipe
            .resize(nw, nh, { fit: 'fill', kernel: scale > 1.0 ? 'cubic' : 'lanczos3' })
            .raw()
            .toBuffer({ resolveWithObject: true });
        const rw = info.width || nw;
        const rh = info.height || nh;
        const effPadX = Math.floor((TARGET - rw) / 2);
        const effPadY = Math.floor((TARGET - rh) / 2);
        // Sample average RGB + luminance stats (meanLuma & p95Luma of brightest card paper) in <0.2ms JS
        let sr = 0, sg = 0, sb = 0, sumY = 0, cnt = 0;
        const totalPx = rw * rh;
        const stepPx = Math.max(1, Math.floor(totalPx / 2048));
        const sampledLuma = new Uint8Array(Math.ceil(totalPx / stepPx));
        for (let i = 0; i < totalPx; i += stepPx) {
            const p = i * 3;
            const r = data[p];
            const g = data[p + 1];
            const b = data[p + 2];
            sr += r;
            sg += g;
            sb += b;
            const y = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
            sumY += y;
            sampledLuma[cnt] = y;
            cnt++;
        }
        const meanLuma = cnt > 0 ? Math.round(sumY / cnt) : 128;
        const lumaView = sampledLuma.subarray(0, cnt);
        lumaView.sort();
        const p95Luma = cnt > 0 ? lumaView[Math.min(cnt - 1, Math.floor(cnt * 0.95))] : 200;
        // Bright cards on dark green felt still have bright white paper (p95 >= 149); genuinely dark/shadow frames have p95 < 110 & mean < 68
        const isLowLight = p95Luma < 110 && meanLuma < 68;
        const isVeryDark = p95Luma < 45 && meanLuma < 28;
        let fillR = 40, fillG = 65, fillB = 45;
        if (options.padBg) {
            fillR = options.padBg.r;
            fillG = options.padBg.g;
            fillB = options.padBg.b;
        }
        else if (cnt > 0) {
            fillR = Math.round(sr / cnt);
            fillG = Math.round(sg / cnt);
            fillB = Math.round(sb / cnt);
        }
        // Fill NCHW [1, 3, 640, 640] background & blit resized RGB directly into center
        const planeSize = TARGET * TARGET;
        const floatData = new Float32Array(3 * planeSize);
        const inv255 = 1 / 255;
        floatData.fill(fillR * inv255, 0, planeSize);
        floatData.fill(fillG * inv255, planeSize, 2 * planeSize);
        floatData.fill(fillB * inv255, 2 * planeSize, 3 * planeSize);
        for (let y = 0; y < rh; y++) {
            const dstRow = (effPadY + y) * TARGET + effPadX;
            const srcRow = y * rw * 3;
            for (let x = 0; x < rw; x++) {
                const sp = srcRow + x * 3;
                const di = dstRow + x;
                floatData[di] = data[sp] * inv255;
                floatData[di + planeSize] = data[sp + 1] * inv255;
                floatData[di + 2 * planeSize] = data[sp + 2] * inv255;
            }
        }
        const tensor = new this.ort.Tensor('float32', floatData, [1, 3, TARGET, TARGET]);
        return {
            tensor,
            scale: rw / Math.max(1, rotW),
            padX: effPadX,
            padY: effPadY,
            srcW: rotW,
            srcH: rotH,
            origW,
            origH,
            meanLuma,
            p95Luma,
            isLowLight,
            isVeryDark
        };
    }
    /**
     * Pack 4 rotated views (e.g. [0, 90, 180, 270] or [45, 135, 225, 315]) into a SINGLE 640x640 2x2 collage tensor.
     * Covers 4 full orientations in 1 forward pass (~120ms/model) at optimal ~240-260px pip scale!
     */
    async prepare2x2GridTensor(imgBuffer, angles, origW, origH, tileFit = 250, padBg = { r: 24, g: 82, b: 48 }) {
        const TARGET = 640;
        const QUAD = 320;
        const offsets = [[0, 0], [QUAD, 0], [0, QUAD], [QUAD, QUAD]];
        const tiles = await Promise.all(angles.map(async (ang, qIdx) => {
            const rad = (ang * Math.PI) / 180;
            const rotW = ang === 0 ? origW : Math.max(16, Math.round(Math.abs(origW * Math.cos(rad)) + Math.abs(origH * Math.sin(rad))));
            const rotH = ang === 0 ? origH : Math.max(16, Math.round(Math.abs(origW * Math.sin(rad)) + Math.abs(origH * Math.cos(rad))));
            let pipe = this.sharp(imgBuffer).removeAlpha().toColorspace('srgb');
            if (ang !== 0) {
                pipe = pipe.rotate(ang, { background: padBg });
            }
            const { data, info } = await pipe
                .normalize()
                .sharpen({ sigma: 1.3 })
                .resize(tileFit, tileFit, { fit: 'inside', withoutEnlargement: false, kernel: 'lanczos3' })
                .raw()
                .toBuffer({ resolveWithObject: true });
            const rw = info.width || tileFit;
            const rh = info.height || tileFit;
            const padX = Math.floor((QUAD - rw) / 2);
            const padY = Math.floor((QUAD - rh) / 2);
            const [ox, oy] = offsets[qIdx];
            return {
                data,
                meta: { angleCW: ang, ox, oy, padX, padY, nw: rw, nh: rh, origW, origH, rotW, rotH }
            };
        }));
        const planeSize = TARGET * TARGET;
        const floatData = new Float32Array(3 * planeSize);
        const inv255 = 1 / 255;
        floatData.fill(padBg.r * inv255, 0, planeSize);
        floatData.fill(padBg.g * inv255, planeSize, 2 * planeSize);
        floatData.fill(padBg.b * inv255, 2 * planeSize, 3 * planeSize);
        for (const tile of tiles) {
            const { ox, oy, padX, padY, nw, nh } = tile.meta;
            const buf = tile.data;
            for (let y = 0; y < nh; y++) {
                const dstRow = (oy + padY + y) * TARGET + ox + padX;
                const srcRow = y * nw * 3;
                for (let x = 0; x < nw; x++) {
                    const sp = srcRow + x * 3;
                    const di = dstRow + x;
                    floatData[di] = buf[sp] * inv255;
                    floatData[di + planeSize] = buf[sp + 1] * inv255;
                    floatData[di + 2 * planeSize] = buf[sp + 2] * inv255;
                }
            }
        }
        return {
            tensor: new this.ort.Tensor('float32', floatData, [1, 3, TARGET, TARGET]),
            quads: tiles.map((t) => t.meta)
        };
    }
    decode2x2GridOutput(outputTensor, quads, confThreshold, model, frameIdx, passTag) {
        const dims = outputTensor.dims;
        const data = outputTensor.data;
        if (!dims || dims.length !== 3)
            return [];
        const channels = dims[1];
        const numAnchors = dims[2];
        const numClasses = Math.min(this.classes.length, channels - 4);
        if (numClasses <= 0)
            return [];
        const candidates = [];
        for (let a = 0; a < numAnchors; a++) {
            let bestCls = -1;
            let bestScore = confThreshold;
            for (let c = 0; c < numClasses; c++) {
                const score = data[(4 + c) * numAnchors + a];
                if (score >= bestScore) {
                    bestScore = score;
                    bestCls = c;
                }
            }
            if (bestCls < 0)
                continue;
            const cx = data[0 * numAnchors + a];
            const cy = data[1 * numAnchors + a];
            const bw = data[2 * numAnchors + a];
            const bh = data[3 * numAnchors + a];
            const qIdx = (cx >= 320 ? 1 : 0) + (cy >= 320 ? 2 : 0);
            const q = quads[qIdx];
            if (!q)
                continue;
            // Map detection inside quadrant [0..320] back into rotated image [0..1]
            const lx1 = (cx - bw * 0.5) - q.ox - q.padX;
            const ly1 = (cy - bh * 0.5) - q.oy - q.padY;
            const lx2 = (cx + bw * 0.5) - q.ox - q.padX;
            const ly2 = (cy + bh * 0.5) - q.oy - q.padY;
            const rx1 = Math.max(0, Math.min(1, lx1 / Math.max(1, q.nw)));
            const ry1 = Math.max(0, Math.min(1, ly1 / Math.max(1, q.nh)));
            const rx2 = Math.max(0, Math.min(1, lx2 / Math.max(1, q.nw)));
            const ry2 = Math.max(0, Math.min(1, ly2 / Math.max(1, q.nh)));
            if (rx2 - rx1 < 0.015 || ry2 - ry1 < 0.015)
                continue;
            const mappedBox = rotateBoxBack({ x1: rx1, y1: ry1, x2: rx2, y2: ry2 }, q.angleCW, q.origW, q.origH, q.rotW, q.rotH);
            candidates.push({
                code: this.classes[bestCls],
                conf: bestScore,
                box: mappedBox,
                modelId: model.spec.id,
                modelLabel: model.spec.label,
                weight: model.spec.weight,
                frameIdx,
                passTag: `${passTag}_a${q.angleCW}`,
                quadIdx: qIdx
            });
        }
        // Per-quadrant NMS first, then merge across quadrants keeping best detections
        candidates.sort((a, b) => b.conf - a.conf);
        const kept = [];
        for (const det of candidates) {
            let suppressed = false;
            for (const k of kept) {
                const iou = boxIoU(det.box, k.box);
                if ((det.code === k.code && iou > 0.45) || (det.code !== k.code && iou > 0.72)) {
                    suppressed = true;
                    break;
                }
            }
            if (!suppressed)
                kept.push(det);
        }
        return kept;
    }
    async runModelsOn2x2Grid(modelsToRun, grid, confThreshold, frameIdx, passTag) {
        const all = [];
        // Run sequentially so ONNX intra-op threads never thrash CPU cores!
        for (const model of modelsToRun) {
            const outMap = await model.session.run({ [model.inputName]: grid.tensor });
            const outTensor = outMap[model.outputName] || outMap[Object.keys(outMap)[0]];
            const dets = this.decode2x2GridOutput(outTensor, grid.quads, confThreshold, model, frameIdx, passTag);
            all.push(...dets);
        }
        return all;
    }
    decodeYoloOutput(outputTensor, scale, padX, padY, srcW, srcH, confThreshold, model, frameIdx, passTag, rotateCW = 0, tileMap, origW, origH) {
        const dims = outputTensor.dims;
        const data = outputTensor.data;
        if (!dims || dims.length !== 3)
            return [];
        // Standard Ultralytics ONNX layout: [1, 56, 8400] (channels-first)
        const channels = dims[1];
        const numAnchors = dims[2];
        const numClasses = Math.min(this.classes.length, channels - 4);
        if (numClasses <= 0)
            return [];
        const candidates = [];
        for (let a = 0; a < numAnchors; a++) {
            let bestCls = -1;
            let bestScore = confThreshold;
            for (let c = 0; c < numClasses; c++) {
                const score = data[(4 + c) * numAnchors + a];
                if (score >= bestScore) {
                    bestScore = score;
                    bestCls = c;
                }
            }
            if (bestCls < 0)
                continue;
            const cx = data[0 * numAnchors + a];
            const cy = data[1 * numAnchors + a];
            const bw = data[2 * numAnchors + a];
            const bh = data[3 * numAnchors + a];
            const x1 = Math.max(0, Math.min(1, ((cx - bw * 0.5) - padX) / scale / srcW));
            const y1 = Math.max(0, Math.min(1, ((cy - bh * 0.5) - padY) / scale / srcH));
            const x2 = Math.max(0, Math.min(1, ((cx + bw * 0.5) - padX) / scale / srcW));
            const y2 = Math.max(0, Math.min(1, ((cy + bh * 0.5) - padY) / scale / srcH));
            if (x2 - x1 < 0.008 || y2 - y1 < 0.008)
                continue;
            let mappedBox = rotateBoxBack({ x1, y1, x2, y2 }, rotateCW, origW ?? srcW, origH ?? srcH, srcW, srcH);
            if (tileMap) {
                mappedBox = {
                    x1: Math.max(0, Math.min(1, tileMap.x0 + mappedBox.x1 * tileMap.wFrac)),
                    y1: Math.max(0, Math.min(1, tileMap.y0 + mappedBox.y1 * tileMap.hFrac)),
                    x2: Math.max(0, Math.min(1, tileMap.x0 + mappedBox.x2 * tileMap.wFrac)),
                    y2: Math.max(0, Math.min(1, tileMap.y0 + mappedBox.y2 * tileMap.hFrac))
                };
            }
            candidates.push({
                code: this.classes[bestCls],
                conf: bestScore,
                box: mappedBox,
                modelId: model.spec.id,
                modelLabel: model.spec.label,
                weight: model.spec.weight,
                frameIdx,
                passTag
            });
        }
        // Per-model NMS (keep up to 2 distinct corner pips per card class; suppress overlapping dupes)
        candidates.sort((a, b) => b.conf - a.conf);
        const kept = [];
        for (const det of candidates) {
            let suppressed = false;
            for (const k of kept) {
                const iou = boxIoU(det.box, k.box);
                if ((det.code === k.code && iou > 0.42) || (det.code !== k.code && iou > 0.72)) {
                    suppressed = true;
                    break;
                }
            }
            if (!suppressed)
                kept.push(det);
        }
        return kept;
    }
    async runModelsOnTensor(modelsToRun, prep, confThreshold, frameIdx, passTag, rotateCW = 0, tileMap) {
        const all = [];
        // Run sequentially so ONNX intra-op thread pools get full uncontested CPU cache & SIMD!
        for (const model of modelsToRun) {
            const outMap = await model.session.run({ [model.inputName]: prep.tensor });
            const outTensor = outMap[model.outputName] || outMap[Object.keys(outMap)[0]];
            const dets = this.decodeYoloOutput(outTensor, prep.scale, prep.padX, prep.padY, prep.srcW, prep.srcH, confThreshold, model, frameIdx, passTag, rotateCW, tileMap, prep.origW, prep.origH);
            all.push(...dets);
        }
        return all;
    }
    fuseDetections(allDets, activeModels, totalFrames, mode, minFinalConf, lowLightMode = false) {
        if (allDets.length === 0)
            return [];
        // On genuinely dark/shadowed frames (p95 < 110 & mean < 68), YOLOv8l V3 was explicitly trained on
        // dark + shadow cards whereas LGD3/LGD4 were not and frequently confuse dark red/black suits (AD->AC, 2C->2S).
        // Give YOLOv8l V3 dominant weight so LGD3+LGD4 cannot outvote V3 on low-light frames (0 impact on bright frames!).
        const effWeight = (modelId, baseWeight) => {
            if (!lowLightMode)
                return baseWeight;
            if (modelId === 'yolov8l')
                return 2.40;
            if (modelId === 'lgd3')
                return 0.65;
            if (modelId === 'lgd4')
                return 0.55;
            return baseWeight;
        };
        // Step 1: Group by card code, keeping the strongest detection per (model, frame)
        // AND clustering diagonal corner pips of the same card.
        const byCode = new Map();
        for (const d of allDets) {
            const list = byCode.get(d.code);
            if (list)
                list.push(d);
            else
                byCode.set(d.code, [d]);
        }
        const totalPossibleWeight = activeModels.reduce((s, m) => s + effWeight(m.spec.id, m.spec.weight), 0) || 1;
        const fusedCandidates = [];
        for (const [code, dets] of byCode.entries()) {
            // Best score per model (across passes/frames)
            const bestPerModel = new Map();
            const frameSet = new Set();
            for (const d of dets) {
                frameSet.add(d.frameIdx);
                const cur = bestPerModel.get(d.modelId);
                if (!cur || d.conf > cur.conf) {
                    bestPerModel.set(d.modelId, d);
                }
            }
            const uniqueModels = Array.from(bestPerModel.values());
            const votes = uniqueModels.length;
            const frameVotes = frameSet.size;
            const rawMaxConf = Math.max(...uniqueModels.map((u) => u.conf));
            const hasV3 = bestPerModel.has('yolov8l');
            // Count distinct spatial corner pips seen for this card (two non-overlapping boxes of same card!)
            const sortedSpatial = [...dets].sort((a, b) => b.conf - a.conf);
            const distinctPips = [];
            for (const d of sortedSpatial) {
                if (distinctPips.every((p) => boxIoU(p.box, d.box) < 0.15)) {
                    distinctPips.push(d);
                    if (distinctPips.length >= 2)
                        break;
                }
            }
            // Compute weighted consensus box around the highest-confidence pip cluster
            const anchorBox = distinctPips[0].box;
            const clusterBoxes = dets.filter((d) => boxIoU(d.box, anchorBox) >= 0.25);
            let wx1 = 0, wy1 = 0, wx2 = 0, wy2 = 0, wSumBox = 0;
            for (const cb of clusterBoxes) {
                const w = cb.conf * effWeight(cb.modelId, cb.weight);
                wx1 += cb.box.x1 * w;
                wy1 += cb.box.y1 * w;
                wx2 += cb.box.x2 * w;
                wy2 += cb.box.y2 * w;
                wSumBox += w;
            }
            const fusedBox = wSumBox > 0
                ? { x1: wx1 / wSumBox, y1: wy1 / wSumBox, x2: wx2 / wSumBox, y2: wy2 / wSumBox }
                : anchorBox;
            // Weighted ensemble score + calibrated bonus for multi-model consensus, multi-frame agreement & 2-pip detection
            const weightedModelSum = uniqueModels.reduce((s, u) => s + u.conf * effWeight(u.modelId, u.weight), 0);
            const baseEnsemble = weightedModelSum / totalPossibleWeight;
            const consensusBoost = 1 + 0.065 * Math.max(0, votes - 1);
            const frameBoost = totalFrames > 1 ? 1 + 0.03 * Math.max(0, frameVotes - 1) : 1;
            const pipBoost = distinctPips.length >= 2 ? 1.025 : 1.0;
            // Blend cleanly without saturating to 100%; cap at 0.99
            // On dark frames where YOLOv8l V3 is the sole dark-trained model, do not penalize solo V3 by 0.70x
            const soloFactor = lowLightMode && hasV3 ? 0.90 : 0.70;
            const calibrated = Math.min(0.99, Math.max(baseEnsemble * consensusBoost * frameBoost * pipBoost, rawMaxConf * (votes >= 2 ? 0.94 : soloFactor)));
            // Filter weak single-model hallucinations when multiple models are active
            const minSoloRaw = lowLightMode && hasV3 ? 0.40 : 0.44;
            if (activeModels.length >= 2 && votes === 1 && rawMaxConf < minSoloRaw) {
                continue;
            }
            if (calibrated < minFinalConf)
                continue;
            const meta = parseCardMeta(code);
            fusedCandidates.push({
                ...meta,
                confidence: Number(calibrated.toFixed(4)),
                rawMaxConf: Number(rawMaxConf.toFixed(4)),
                votes,
                totalModels: activeModels.length,
                modelNames: uniqueModels.map((u) => u.modelLabel),
                frameVotes,
                totalFrames,
                pipsDetected: distinctPips.length,
                box: {
                    x1: Number(fusedBox.x1.toFixed(4)),
                    y1: Number(fusedBox.y1.toFixed(4)),
                    x2: Number(fusedBox.x2.toFixed(4)),
                    y2: Number(fusedBox.y2.toFixed(4))
                }
            });
        }
        const rankVotes = (c) => {
            if (!lowLightMode)
                return c.votes;
            const hasHeavy = c.modelNames.some((n) => n.startsWith('YOLOv8l'));
            return hasHeavy ? c.votes + 1.25 : c.votes * 0.65;
        };
        // Step 2: Cross-class spatial suppression — if two DIFFERENT card labels occupy the EXACT same box (IoU > 0.50),
        // keep the one with higher votes + confidence!
        fusedCandidates.sort((a, b) => {
            // Prioritize multi-model consensus & confidence (and YOLOv8l V3 on dark frames)
            const scoreA = a.confidence + rankVotes(a) * 0.15 + a.frameVotes * 0.05;
            const scoreB = b.confidence + rankVotes(b) * 0.15 + b.frameVotes * 0.05;
            return scoreB - scoreA;
        });
        const finalCards = [];
        const hasStrongConsensus = fusedCandidates.some((c) => c.votes >= Math.min(2, activeModels.length) && c.confidence >= 0.65);
        const conflictIoU = mode === 'sniper' ? 0.36 : 0.48;
        for (const card of fusedCandidates) {
            const isV3LowLight = lowLightMode && card.modelNames.some((n) => n.startsWith('YOLOv8l'));
            // Suppress weak 1-model ghost detections in Sniper ROI when a strong multi-model card is already locked
            if (mode === 'sniper' && hasStrongConsensus && activeModels.length >= 2 && card.votes === 1 && card.rawMaxConf < 0.78 && !isV3LowLight) {
                continue;
            }
            const conflicts = finalCards.some((kept) => boxIoU(kept.box, card.box) > conflictIoU);
            if (!conflicts) {
                finalCards.push(card);
            }
        }
        // In Sniper ROI mode, also rank by closeness to ROI center when confidence is very close
        if (mode === 'sniper' && finalCards.length > 1) {
            finalCards.sort((a, b) => {
                const distA = Math.hypot(((a.box.x1 + a.box.x2) / 2) - 0.5, ((a.box.y1 + a.box.y2) / 2) - 0.5);
                const distB = Math.hypot(((b.box.x1 + b.box.x2) / 2) - 0.5, ((b.box.y1 + b.box.y2) / 2) - 0.5);
                const rankA = a.confidence + rankVotes(a) * 0.15 - distA * 0.18;
                const rankB = b.confidence + rankVotes(b) * 0.15 - distB * 0.18;
                return rankB - rankA;
            });
        }
        return finalCards;
    }
    async detectCards(req) {
        if (this.queuedCount >= this.maxQueued) {
            throw new Error('Hàng đợi AI đang đầy (>30 ảnh chờ), vui lòng đợi 1 giây.');
        }
        this.queuedCount++;
        const prev = this.queueTail;
        let release;
        this.queueTail = new Promise((resolve) => {
            release = resolve;
        });
        try {
            await prev;
            return await this.detectCardsInternal(req);
        }
        finally {
            this.queuedCount = Math.max(0, this.queuedCount - 1);
            release();
        }
    }
    async detectCardsInternal(req) {
        await this.ensureLoaded();
        const tStart = Date.now();
        const mode = req.mode === 'full' ? 'full' : 'sniper';
        const quality = req.quality === 'fast' ? 'fast' : 'ultra';
        const autoRotate = req.autoRotate !== false;
        const confThreshold = typeof req.confThreshold === 'number'
            ? Math.max(0.15, Math.min(0.8, req.confThreshold))
            : 0.26;
        const frames = (req.frames || []).slice(0, 3);
        if (frames.length === 0) {
            throw new Error('Khong co hinh anh nao duoc gui len.');
        }
        let activeModels = quality === 'fast'
            ? this.models.filter((m) => m.spec.fastEligible)
            : this.models;
        if (activeModels.length === 0)
            activeModels = this.models;
        const fastModels = this.models.filter((m) => m.spec.fastEligible);
        const helperModels = fastModels.length > 0 ? fastModels : activeModels;
        const heavyModels = activeModels.filter((m) => !m.spec.fastEligible);
        const ranModelIds = new Set();
        // In 3-frame burst [T_click/near, T_compensated, T_alt], frame 0 is guaranteed closest to click/sharpest;
        // keep centerIdx = 1 when 3 frames are chronologically ordered [past, mid, click] or pick index 0 if 1 frame.
        const centerIdx = frames.length === 3 ? 1 : 0;
        const buffers = frames.map(decodeBase64Image);
        const passesRun = [];
        const allDets = [];
        const perFrameDets = frames.map(() => []);
        const perFrameElapsed = frames.map(() => 0);
        let centerIsLowLight = false;
        const getUsedModels = () => {
            const used = activeModels.filter((m) => ranModelIds.has(m.spec.id));
            return used.length > 0 ? used : helperModels;
        };
        // Smart early-stop: if both fast models agree cleanly (>= 0.68) with no close competing class, return immediately (~250-550ms)!
        // Disabled on genuinely low-light frames when YOLOv8l V3 is active so un-dark-trained LGD3+LGD4 never hijack dark suits!
        const isFastConsensusLock = (list) => {
            if (centerIsLowLight && heavyModels.length > 0)
                return false;
            if (list.length === 0)
                return false;
            const top = list[0];
            const neededVotes = Math.min(2, helperModels.length);
            if (top.votes < neededVotes || top.confidence < 0.68)
                return false;
            const runnerUp = list.find((c) => c.code !== top.code && boxIoU(c.box, top.box) > 0.2);
            if (runnerUp && top.confidence - runnerUp.confidence < 0.14)
                return false;
            return true;
        };
        const isLowLightV3Lock = (list) => {
            if (list.length === 0)
                return false;
            const top = list[0];
            const hasHeavy = top.modelNames.some((n) => n.startsWith('YOLOv8l'));
            if (!hasHeavy)
                return false;
            if (centerIsLowLight)
                return top.rawMaxConf >= 0.70;
            // On bright hard/face-down frames where LGD3+LGD4 missed natural_1x, lock when YOLOv8l V3 is clearly confident (>=0.78)
            const runnerUp = list.find((c) => c.code !== top.code && boxIoU(c.box, top.box) > 0.2);
            if (runnerUp && top.confidence - runnerUp.confidence < 0.14)
                return false;
            return top.rawMaxConf >= 0.78;
        };
        const isStrongConsensus = (list) => {
            if (isLowLightV3Lock(list))
                return true;
            if (centerIsLowLight && heavyModels.length > 0 && !ranModelIds.has(heavyModels[0].spec.id))
                return false;
            if (list.length === 0)
                return false;
            const top = list[0];
            const usedCount = Math.max(1, getUsedModels().length);
            return top.votes >= Math.min(2, usedCount) && top.confidence >= 0.66;
        };
        const DARK_FELT = { r: 24, g: 82, b: 48 };
        const YOLO_GRAY = { r: 114, g: 114, b: 114 };
        let winningMode = 'natural';
        // --- STEP A: Primary Frame Inference ---
        const tCenter = Date.now();
        const centerMeta = await this.sharp(buffers[centerIdx]).metadata();
        const cW = centerMeta.width || 640;
        const cH = centerMeta.height || 640;
        if (mode === 'sniper') {
            // Pass 1: Prepare natural 1:1 tensor & inspect sub-millisecond luminance stats (meanLuma, p95Luma)
            const prepNat = await this.prepareTensor(buffers[centerIdx], {
                allowUpscale: false,
                maxFit: 520,
                metaHint: { width: cW, height: cH }
            });
            centerIsLowLight = prepNat.isLowLight;
            let prelim = [];
            if (centerIsLowLight && heavyModels.length > 0) {
                // LOW-LIGHT V3 PRIORITY PATH (0ms overhead on bright frames!):
                // YOLOv8l V3 was explicitly trained on dark/shadow cards with Ultralytics 114-gray 640px letterboxing.
                // Run V3 FIRST at native 1:1 up to 640px (prevents 598px->520px downscale that blurs dark ♣ into ♠!).
                heavyModels.forEach((m) => ranModelIds.add(m.spec.id));
                const prepDarkV3 = await this.prepareTensor(buffers[centerIdx], {
                    allowUpscale: false,
                    maxFit: 640,
                    padBg: YOLO_GRAY,
                    metaHint: { width: cW, height: cH }
                });
                passesRun.push('sniper:v3_lowlight_nat');
                const detsDarkV3 = await this.runModelsOnTensor(heavyModels, prepDarkV3, confThreshold, centerIdx, 'v3_dark_nat');
                allDets.push(...detsDarkV3);
                perFrameDets[centerIdx].push(...detsDarkV3);
                prelim = this.fuseDetections(perFrameDets[centerIdx], getUsedModels(), 1, 'sniper', 0.25, true);
                // Auto Low-Light Rescue Pass: ONLY when dark V3 missed or had low confidence (<0.70)
                // Uses color-preserving 3x3 median denoise + bounded linear lift toward p95=165 (0 FP on dark EMPTY!)
                if (!isLowLightV3Lock(prelim)) {
                    const liftGain = Math.min(3.5, Math.max(1.25, 165 / Math.max(20, prepNat.p95Luma)));
                    const prepLiftV3 = await this.prepareTensor(buffers[centerIdx], {
                        allowUpscale: false,
                        maxFit: 640,
                        padBg: YOLO_GRAY,
                        lowLightLiftGain: liftGain,
                        metaHint: { width: cW, height: cH }
                    });
                    passesRun.push('sniper:v3_lowlight_lift');
                    const detsLiftV3 = await this.runModelsOnTensor(heavyModels, prepLiftV3, confThreshold, centerIdx, 'v3_dark_lift');
                    allDets.push(...detsLiftV3);
                    perFrameDets[centerIdx].push(...detsLiftV3);
                    prelim = this.fuseDetections(perFrameDets[centerIdx], getUsedModels(), 1, 'sniper', 0.25, true);
                }
                // Small-ROI dark zoom rescue for V3 (e.g. dark 368px motion-blurred 10♦ or tiny far cards)
                if (prelim.length === 0 && Math.max(cW, cH) < 520) {
                    const prepDarkZoom = await this.prepareTensor(buffers[centerIdx], {
                        allowUpscale: true,
                        maxFit: 640,
                        padBg: YOLO_GRAY,
                        metaHint: { width: cW, height: cH }
                    });
                    passesRun.push('sniper:v3_lowlight_zoom');
                    const detsZoomV3 = await this.runModelsOnTensor(heavyModels, prepDarkZoom, confThreshold, centerIdx, 'v3_dark_zoom');
                    allDets.push(...detsZoomV3);
                    perFrameDets[centerIdx].push(...detsZoomV3);
                    prelim = this.fuseDetections(perFrameDets[centerIdx], getUsedModels(), 1, 'sniper', 0.25, true);
                }
            }
            else {
                // NORMAL BRIGHT PATH (100% unchanged fast LGD3 -> LGD4 natural 1:1 ~240ms!)
                helperModels.forEach((m) => ranModelIds.add(m.spec.id));
                passesRun.push('sniper:natural_1x');
                const detsNatFast = await this.runModelsOnTensor(helperModels, prepNat, confThreshold, centerIdx, 'nat1x');
                allDets.push(...detsNatFast);
                perFrameDets[centerIdx].push(...detsNatFast);
                prelim = this.fuseDetections(perFrameDets[centerIdx], getUsedModels(), 1, 'sniper', 0.25, centerIsLowLight);
                // If LGD3+LGD4 did not fast-lock on natural_1x (e.g. opposite-cam face-down cards, steep tilt, or partial hit),
                // run YOLOv8l V3 at native 1:1 (up to 640px) BEFORE falling back to shrunk 312px grid collages!
                // Prevents un-trained LGD3+LGD4 from false-locking wrong suits (10C->10S, AC->AS) on 312px grids.
                if (!isFastConsensusLock(prelim) && heavyModels.length > 0) {
                    heavyModels.forEach((m) => ranModelIds.add(m.spec.id));
                    const prepNatV3 = Math.max(cW, cH) > 520
                        ? await this.prepareTensor(buffers[centerIdx], {
                            allowUpscale: false,
                            maxFit: 640,
                            padBg: YOLO_GRAY,
                            metaHint: { width: cW, height: cH }
                        })
                        : prepNat;
                    passesRun.push('sniper:v3_nat');
                    const detsNatHeavy = await this.runModelsOnTensor(heavyModels, prepNatV3, confThreshold, centerIdx, 'nat1x_h');
                    allDets.push(...detsNatHeavy);
                    perFrameDets[centerIdx].push(...detsNatHeavy);
                    prelim = this.fuseDetections(perFrameDets[centerIdx], getUsedModels(), 1, 'sniper', 0.25, centerIsLowLight);
                }
            }
            // Pass 2: 2x2 Orthogonal Collage Grid [0°, 90°, 180°, 270°] in ONE SINGLE forward pass (~270ms)!
            // Each quadrant fills up to 312x312 (proven 12/12 across 360°!) — rescues BOTH close-ups AND 90°/180°/270°!
            let grid0Tensor = null;
            if (!isFastConsensusLock(prelim) && !isStrongConsensus(prelim)) {
                helperModels.forEach((m) => ranModelIds.add(m.spec.id));
                grid0Tensor = await this.prepare2x2GridTensor(buffers[centerIdx], [0, 90, 180, 270], cW, cH, 312, DARK_FELT);
                passesRun.push('sniper:grid_0_90_180_270');
                const detsG0 = await this.runModelsOn2x2Grid(helperModels, grid0Tensor, confThreshold, centerIdx, 'g0');
                allDets.push(...detsG0);
                perFrameDets[centerIdx].push(...detsG0);
                if (detsG0.length > 0)
                    winningMode = 'grid0';
                prelim = this.fuseDetections(perFrameDets[centerIdx], getUsedModels(), 1, 'sniper', 0.25, centerIsLowLight);
            }
            // Pass 3: 2x2 Diagonal Collage Grid [45°, 135°, 225°, 315°] in ONE SINGLE forward pass (~270ms)!
            // Covers ALL 360° angles (every rotated card is guaranteed within <= 22.5° of upright!).
            let grid45Tensor = null;
            if (autoRotate && !isFastConsensusLock(prelim) && !isStrongConsensus(prelim)) {
                helperModels.forEach((m) => ranModelIds.add(m.spec.id));
                grid45Tensor = await this.prepare2x2GridTensor(buffers[centerIdx], [45, 135, 225, 315], cW, cH, 312, DARK_FELT);
                passesRun.push('sniper:grid_45_135_225_315');
                const detsG45 = await this.runModelsOn2x2Grid(helperModels, grid45Tensor, confThreshold, centerIdx, 'g45');
                allDets.push(...detsG45);
                perFrameDets[centerIdx].push(...detsG45);
                if (detsG45.length > 0 && winningMode === 'natural')
                    winningMode = 'grid45';
                prelim = this.fuseDetections(perFrameDets[centerIdx], getUsedModels(), 1, 'sniper', 0.25, centerIsLowLight);
            }
            // Escalate to YOLOv8l V3:
            // 1) Confirm when grids found a weak/1-model candidate
            // 2) Rescue when BOTH fast models (LGD3 + LGD4) missed completely (e.g. steep lying -50..-64° cards, bent cards, 55% glare, rotated dark cards)!
            if (heavyModels.length > 0 &&
                !isFastConsensusLock(prelim) &&
                !isLowLightV3Lock(prelim) &&
                (prelim.length === 0 || !ranModelIds.has(heavyModels[0].spec.id) || prelim[0].votes < 2)) {
                if (prelim.length === 0) {
                    const alreadyRanNatHeavy = ranModelIds.has(heavyModels[0].spec.id);
                    heavyModels.forEach((m) => ranModelIds.add(m.spec.id));
                    if (!alreadyRanNatHeavy) {
                        passesRun.push('sniper:v3_heavy_rescue_nat');
                        const detsNatH = await this.runModelsOnTensor(heavyModels, prepNat, confThreshold, centerIdx, 'nat1x_h_rescue');
                        allDets.push(...detsNatH);
                        perFrameDets[centerIdx].push(...detsNatH);
                        prelim = this.fuseDetections(perFrameDets[centerIdx], getUsedModels(), 1, 'sniper', 0.25, centerIsLowLight);
                    }
                    if (prelim.length === 0 && grid0Tensor) {
                        passesRun.push('sniper:v3_heavy_rescue_g0');
                        const detsG0H = await this.runModelsOn2x2Grid(heavyModels, grid0Tensor, confThreshold, centerIdx, 'g0_h_rescue');
                        allDets.push(...detsG0H);
                        perFrameDets[centerIdx].push(...detsG0H);
                        prelim = this.fuseDetections(perFrameDets[centerIdx], getUsedModels(), 1, 'sniper', 0.25, centerIsLowLight);
                    }
                }
                else {
                    const targetGrid = winningMode === 'grid45' && grid45Tensor ? grid45Tensor : grid0Tensor;
                    if (targetGrid) {
                        heavyModels.forEach((m) => ranModelIds.add(m.spec.id));
                        passesRun.push('sniper:heavy_confirm');
                        const detsGH = await this.runModelsOn2x2Grid(heavyModels, targetGrid, confThreshold, centerIdx, 'gh');
                        allDets.push(...detsGH);
                        perFrameDets[centerIdx].push(...detsGH);
                        prelim = this.fuseDetections(perFrameDets[centerIdx], getUsedModels(), 1, 'sniper', 0.25, centerIsLowLight);
                    }
                }
            }
            // Pass 4: Far-away tiny card Zoom 640px rescue ONLY if completely empty and ROI is small
            if (prelim.length === 0 && Math.max(cW, cH) < 520) {
                helperModels.forEach((m) => ranModelIds.add(m.spec.id));
                const prepZoom = await this.prepareTensor(buffers[centerIdx], {
                    allowUpscale: true,
                    maxFit: 640,
                    metaHint: { width: cW, height: cH }
                });
                passesRun.push('sniper:zoom_640');
                const detsZoomFast = await this.runModelsOnTensor(helperModels, prepZoom, confThreshold, centerIdx, 'zoom640');
                allDets.push(...detsZoomFast);
                perFrameDets[centerIdx].push(...detsZoomFast);
                if (detsZoomFast.length > 0) {
                    winningMode = 'zoom';
                    prelim = this.fuseDetections(perFrameDets[centerIdx], getUsedModels(), 1, 'sniper', 0.25, centerIsLowLight);
                    if (!isFastConsensusLock(prelim) && heavyModels.length > 0) {
                        heavyModels.forEach((m) => ranModelIds.add(m.spec.id));
                        const detsZoomHeavy = await this.runModelsOnTensor(heavyModels, prepZoom, confThreshold, centerIdx, 'zoom640_h');
                        allDets.push(...detsZoomHeavy);
                        perFrameDets[centerIdx].push(...detsZoomHeavy);
                    }
                }
            }
        }
        else {
            // FULL-FRAME MODE
            helperModels.forEach((m) => ranModelIds.add(m.spec.id));
            const prepFull = await this.prepareTensor(buffers[centerIdx], {
                allowUpscale: true,
                maxFit: 640,
                metaHint: { width: cW, height: cH }
            });
            centerIsLowLight = prepFull.isLowLight;
            passesRun.push('full:global_640');
            const detsFullFast = await this.runModelsOnTensor(helperModels, prepFull, confThreshold, centerIdx, 'full640');
            allDets.push(...detsFullFast);
            perFrameDets[centerIdx].push(...detsFullFast);
            if (heavyModels.length > 0) {
                heavyModels.forEach((m) => ranModelIds.add(m.spec.id));
                const detsFullHeavy = await this.runModelsOnTensor(heavyModels, prepFull, confThreshold, centerIdx, 'full640_h');
                allDets.push(...detsFullHeavy);
                perFrameDets[centerIdx].push(...detsFullHeavy);
                if (centerIsLowLight && perFrameDets[centerIdx].length === 0) {
                    const liftGain = Math.min(3.5, Math.max(1.25, 165 / Math.max(20, prepFull.p95Luma)));
                    const prepFullLift = await this.prepareTensor(buffers[centerIdx], {
                        allowUpscale: true,
                        maxFit: 640,
                        padBg: YOLO_GRAY,
                        lowLightLiftGain: liftGain,
                        metaHint: { width: cW, height: cH }
                    });
                    passesRun.push('full:v3_lowlight_lift');
                    const detsFullLift = await this.runModelsOnTensor(heavyModels, prepFullLift, confThreshold, centerIdx, 'full640_lift');
                    allDets.push(...detsFullLift);
                    perFrameDets[centerIdx].push(...detsFullLift);
                }
            }
            if (quality === 'ultra' && Math.max(cW, cH) >= 700) {
                const tileW = Math.round(cW * 0.56);
                const tileH = Math.round(cH * 0.56);
                const tiles = [
                    { left: 0, top: 0, width: tileW, height: tileH },
                    { left: Math.max(0, cW - tileW), top: 0, width: tileW, height: tileH },
                    { left: 0, top: Math.max(0, cH - tileH), width: tileW, height: tileH },
                    { left: Math.max(0, cW - tileW), top: Math.max(0, cH - tileH), width: tileW, height: tileH }
                ];
                passesRun.push('full:tiles_2x2');
                for (let ti = 0; ti < tiles.length; ti++) {
                    const t = tiles[ti];
                    const prepTile = await this.prepareTensor(buffers[centerIdx], {
                        allowUpscale: false,
                        maxFit: 640,
                        crop: t
                    });
                    const td = await this.runModelsOnTensor(helperModels, prepTile, confThreshold, centerIdx, `tile${ti}`, 0, { x0: t.left / cW, y0: t.top / cH, wFrac: t.width / cW, hFrac: t.height / cH });
                    allDets.push(...td);
                    perFrameDets[centerIdx].push(...td);
                }
            }
        }
        perFrameElapsed[centerIdx] = Date.now() - tCenter;
        // --- STEP B: Smart Neighbor Frame Rescue (ONLY if center frame wasn't already locked!) ---
        // Saves 500-900ms on every clear capture while still rescuing blurry center frames with T=0ms / T-180ms neighbors!
        const centerFused = this.fuseDetections(perFrameDets[centerIdx], getUsedModels(), 1, mode, 0.25, centerIsLowLight);
        const centerLocked = isFastConsensusLock(centerFused) || isStrongConsensus(centerFused) || isLowLightV3Lock(centerFused);
        if (!centerLocked && frames.length > 1) {
            for (let i = 0; i < frames.length; i++) {
                if (i === centerIdx)
                    continue;
                const tf = Date.now();
                const nMeta = await this.sharp(buffers[i]).metadata();
                const nW = nMeta.width || cW;
                const nH = nMeta.height || cH;
                let nDets = [];
                if (centerIsLowLight && heavyModels.length > 0) {
                    heavyModels.forEach((m) => ranModelIds.add(m.spec.id));
                    const prepNDark = await this.prepareTensor(buffers[i], {
                        allowUpscale: false,
                        maxFit: 640,
                        padBg: YOLO_GRAY,
                        metaHint: { width: nW, height: nH }
                    });
                    passesRun.push(`burst_f${i}:v3_dark`);
                    nDets = await this.runModelsOnTensor(heavyModels, prepNDark, confThreshold, i, `burst${i}_v3`);
                }
                else {
                    helperModels.forEach((m) => ranModelIds.add(m.spec.id));
                    // First probe neighbor at natural 1:1 (~240ms)
                    const prepN = await this.prepareTensor(buffers[i], {
                        allowUpscale: false,
                        maxFit: 520,
                        metaHint: { width: nW, height: nH }
                    });
                    passesRun.push(`burst_f${i}:nat`);
                    nDets = await this.runModelsOnTensor(helperModels, prepN, confThreshold, i, `burst${i}`);
                    // If empty on sniper mode, run 1 single 2x2 orthogonal grid [0,90,180,270] (~270ms);
                    // run diagonal grid45 only on the primary reaction-compensated neighbor (i === 0) so empty bursts stay fast!
                    if (nDets.length === 0 && mode === 'sniper') {
                        const gN = await this.prepare2x2GridTensor(buffers[i], [0, 90, 180, 270], nW, nH, 312, DARK_FELT);
                        passesRun.push(`burst_f${i}:grid0`);
                        nDets = await this.runModelsOn2x2Grid(helperModels, gN, confThreshold, i, `burst${i}_g0`);
                        if (nDets.length === 0 && autoRotate && i === 0) {
                            const gN45 = await this.prepare2x2GridTensor(buffers[i], [45, 135, 225, 315], nW, nH, 312, DARK_FELT);
                            passesRun.push(`burst_f${i}:grid45`);
                            nDets = await this.runModelsOn2x2Grid(helperModels, gN45, confThreshold, i, `burst${i}_g45`);
                        }
                    }
                }
                allDets.push(...nDets);
                perFrameDets[i].push(...nDets);
                perFrameElapsed[i] = Date.now() - tf;
                // Early stop remaining neighbor frames as soon as a neighbor cleanly rescues the card!
                const rescued = this.fuseDetections(perFrameDets[i], getUsedModels(), 1, mode, 0.25, centerIsLowLight);
                if (isFastConsensusLock(rescued) || isLowLightV3Lock(rescued))
                    break;
            }
        }
        const usedModelsFinal = getUsedModels();
        // --- STEP C: Build Per-Frame Summaries & Pick Sharpest Best Frame ---
        const frameResults = frames.map((_, idx) => {
            const fCards = this.fuseDetections(perFrameDets[idx], usedModelsFinal, 1, mode, 0.24, centerIsLowLight);
            return {
                index: idx,
                timestampMs: req.timestamps?.[idx],
                cards: fCards.slice(0, 5).map((c) => ({
                    code: c.code,
                    displayShort: c.displayShort,
                    confidence: c.confidence,
                    votes: c.votes
                })),
                topCode: fCards[0]?.code || null,
                topConfidence: fCards[0]?.confidence || 0,
                elapsedMs: perFrameElapsed[idx]
            };
        });
        let bestFrameIndex = centerIdx;
        let bestScore = (frameResults[centerIdx]?.topConfidence || 0) + 0.02;
        for (const fr of frameResults) {
            if (fr.topConfidence > bestScore) {
                bestScore = fr.topConfidence;
                bestFrameIndex = fr.index;
            }
        }
        // --- STEP D: Global Multi-Model + Multi-Frame Fusion ---
        const cards = this.fuseDetections(allDets, usedModelsFinal, frames.length, mode, 0.26, centerIsLowLight);
        const bestFrameCards = this.fuseDetections(perFrameDets[bestFrameIndex], usedModelsFinal, 1, mode, 0.20, centerIsLowLight);
        const bestBoxByCode = new Map(bestFrameCards.map((c) => [c.code, c.box]));
        for (const c of cards) {
            const alignedBox = bestBoxByCode.get(c.code);
            if (alignedBox)
                c.box = alignedBox;
        }
        const elapsedMs = Date.now() - tStart;
        const totalParamsM = Number(usedModelsFinal.reduce((s, m) => s + m.spec.paramsM, 0).toFixed(2));
        return {
            ok: true,
            cards,
            primaryCard: cards[0] || null,
            frameResults,
            bestFrameIndex,
            elapsedMs,
            modelsUsed: usedModelsFinal.map((m) => m.spec.label),
            totalParamsM,
            mode,
            quality,
            passesRun
        };
    }
}
exports.cardVisionAI = new CardVisionAIService();
