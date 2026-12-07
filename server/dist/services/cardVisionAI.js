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
        label: 'YOLOv8l 43.7M',
        paramsM: 43.65,
        weight: 1.30,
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
function rotateBoxBack(box, angleCW) {
    // Sharp `.rotate(angleCW)` rotates image clockwise by angleCW degrees.
    // Inverse maps normalized (x', y') in rotated image back to normalized (x, y) in original image.
    if (angleCW === 0)
        return box;
    const pts = [
        [box.x1, box.y1],
        [box.x2, box.y1],
        [box.x2, box.y2],
        [box.x1, box.y2]
    ];
    const mapped = pts.map(([xr, yr]) => {
        if (angleCW === 90)
            return [yr, 1 - xr];
        if (angleCW === 180)
            return [1 - xr, 1 - yr];
        // 270 CW == 90 CCW
        return [1 - yr, xr];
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
    activeInferences = 0;
    maxConcurrent = 2;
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
                    // Thread allocation tuned for AMD EPYC 8 cores running 3 models concurrently
                    const intraThreads = spec.id === 'yolov8l'
                        ? Math.max(2, Math.min(6, Math.floor(cpuCores * 0.6)))
                        : Math.max(1, Math.min(4, Math.floor(cpuCores * 0.35)));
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
        let pipe = this.sharp(imgBuffer).removeAlpha().toColorspace('srgb');
        if (options.crop) {
            pipe = pipe.extract(options.crop);
        }
        if (rotateCW !== 0) {
            pipe = pipe.rotate(rotateCW);
        }
        if (options.enhance) {
            pipe = pipe.normalize().sharpen({ sigma: 1.4, m1: 1.0, m2: 2.0 });
        }
        const workBuf = await pipe.png({ compressionLevel: 1 }).toBuffer();
        const meta = await this.sharp(workBuf).metadata();
        const srcW = meta.width || 640;
        const srcH = meta.height || 640;
        // Sample average image color for natural padding, or use explicit felt background for close-up shrink rescue
        let fillR = 40, fillG = 65, fillB = 45;
        if (options.padBg) {
            fillR = options.padBg.r;
            fillG = options.padBg.g;
            fillB = options.padBg.b;
        }
        else {
            const stats = await this.sharp(workBuf).stats();
            fillR = Math.round(stats.channels[0]?.mean ?? 40);
            fillG = Math.round(stats.channels[1]?.mean ?? 65);
            fillB = Math.round(stats.channels[2]?.mean ?? 45);
        }
        let scale = Math.min(maxFit / srcW, maxFit / srcH);
        if (!options.allowUpscale) {
            scale = Math.min(1.0, scale);
        }
        const nw = Math.max(16, Math.round(srcW * scale));
        const nh = Math.max(16, Math.round(srcH * scale));
        const padX = Math.floor((TARGET - nw) / 2);
        const padY = Math.floor((TARGET - nh) / 2);
        const { data } = await this.sharp(workBuf)
            .resize(nw, nh, { fit: 'fill', kernel: scale > 1.0 ? 'cubic' : 'lanczos3' })
            .extend({
            top: padY,
            bottom: TARGET - nh - padY,
            left: padX,
            right: TARGET - nw - padX,
            background: { r: fillR, g: fillG, b: fillB }
        })
            .raw()
            .toBuffer({ resolveWithObject: true });
        // Convert interleaved HWC RGB uint8 -> NCHW float32 [1, 3, 640, 640] normalized 0..1
        const planeSize = TARGET * TARGET;
        const floatData = new Float32Array(3 * planeSize);
        const inv255 = 1 / 255;
        for (let i = 0, p = 0; i < planeSize; i++, p += 3) {
            floatData[i] = data[p] * inv255;
            floatData[i + planeSize] = data[p + 1] * inv255;
            floatData[i + 2 * planeSize] = data[p + 2] * inv255;
        }
        const tensor = new this.ort.Tensor('float32', floatData, [1, 3, TARGET, TARGET]);
        return { tensor, scale, padX, padY, srcW, srcH };
    }
    decodeYoloOutput(outputTensor, scale, padX, padY, srcW, srcH, confThreshold, model, frameIdx, passTag, rotateCW = 0, tileMap) {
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
            let mappedBox = rotateBoxBack({ x1, y1, x2, y2 }, rotateCW);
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
        const results = await Promise.all(modelsToRun.map(async (model) => {
            const outMap = await model.session.run({ [model.inputName]: prep.tensor });
            const outTensor = outMap[model.outputName] || outMap[Object.keys(outMap)[0]];
            return this.decodeYoloOutput(outTensor, prep.scale, prep.padX, prep.padY, prep.srcW, prep.srcH, confThreshold, model, frameIdx, passTag, rotateCW, tileMap);
        }));
        return results.flat();
    }
    fuseDetections(allDets, activeModels, totalFrames, mode, minFinalConf) {
        if (allDets.length === 0)
            return [];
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
        const totalPossibleWeight = activeModels.reduce((s, m) => s + m.spec.weight, 0) || 1;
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
                const w = cb.conf * cb.weight;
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
            const weightedModelSum = uniqueModels.reduce((s, u) => s + u.conf * u.weight, 0);
            const baseEnsemble = weightedModelSum / totalPossibleWeight;
            const consensusBoost = 1 + 0.065 * Math.max(0, votes - 1);
            const frameBoost = totalFrames > 1 ? 1 + 0.03 * Math.max(0, frameVotes - 1) : 1;
            const pipBoost = distinctPips.length >= 2 ? 1.025 : 1.0;
            // Blend cleanly without saturating to 100%; cap at 0.99
            const calibrated = Math.min(0.99, Math.max(baseEnsemble * consensusBoost * frameBoost * pipBoost, rawMaxConf * (votes >= 2 ? 0.94 : 0.70)));
            // Filter weak single-model hallucinations when multiple models are active (allow >= 0.44 for extreme single-corner peeks)
            if (activeModels.length >= 2 && votes === 1 && rawMaxConf < 0.44) {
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
        // Step 2: Cross-class spatial suppression — if two DIFFERENT card labels occupy the EXACT same box (IoU > 0.50),
        // keep the one with higher votes + confidence!
        fusedCandidates.sort((a, b) => {
            // Prioritize multi-model consensus & confidence
            const scoreA = a.confidence + a.votes * 0.15 + a.frameVotes * 0.05;
            const scoreB = b.confidence + b.votes * 0.15 + b.frameVotes * 0.05;
            return scoreB - scoreA;
        });
        const finalCards = [];
        const hasStrongConsensus = fusedCandidates.some((c) => c.votes >= Math.min(2, activeModels.length) && c.confidence >= 0.65);
        const conflictIoU = mode === 'sniper' ? 0.36 : 0.48;
        for (const card of fusedCandidates) {
            // Suppress weak 1-model ghost detections in Sniper ROI when a strong multi-model card is already locked
            if (mode === 'sniper' && hasStrongConsensus && activeModels.length >= 2 && card.votes === 1 && card.rawMaxConf < 0.78) {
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
                const rankA = a.confidence + a.votes * 0.15 - distA * 0.18;
                const rankB = b.confidence + b.votes * 0.15 - distB * 0.18;
                return rankB - rankA;
            });
        }
        return finalCards;
    }
    async detectCards(req) {
        if (this.activeInferences >= this.maxConcurrent) {
            throw new Error('AI dang ban xu ly anh truoc do, vui long thu lai sau 0.2s.');
        }
        await this.ensureLoaded();
        this.activeInferences++;
        const tStart = Date.now();
        try {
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
            // Select active models according to quality mode
            let activeModels = quality === 'fast'
                ? this.models.filter((m) => m.spec.fastEligible)
                : this.models;
            if (activeModels.length === 0)
                activeModels = this.models;
            const fastModels = this.models.filter((m) => m.spec.fastEligible);
            const helperModels = fastModels.length > 0 ? fastModels : activeModels;
            const heavyModels = activeModels.filter((m) => !m.spec.fastEligible);
            // Identify center frame index (e.g. index 1 for 3-frame burst [T-1, T, T+1], index 0 for single frame)
            const centerIdx = frames.length === 3 ? 1 : 0;
            const buffers = frames.map(decodeBase64Image);
            const passesRun = [];
            const allDets = [];
            const perFrameDets = frames.map(() => []);
            const perFrameElapsed = frames.map(() => 0);
            // --- STEP A: Primary Frame Inference ---
            const tCenter = Date.now();
            const centerMeta = await this.sharp(buffers[centerIdx]).metadata();
            const cW = centerMeta.width || 640;
            const cH = centerMeta.height || 640;
            const DARK_FELT = { r: 24, g: 82, b: 48 };
            let winningPrepCfg = {
                allowUpscale: mode === 'full',
                maxFit: mode === 'sniper' ? 520 : 640
            };
            const isStrongEnough = (list) => list.length > 0 &&
                list[0].votes >= Math.min(2, activeModels.length) &&
                list[0].confidence >= 0.65;
            if (mode === 'sniper') {
                // Pass 1: Fast-Probe Natural 1:1 Centered Pad (~180ms with LGD3+LGD4 first; confirm with YOLOv8l if hit!)
                // Saves ~650ms on close-up single-corner shots where 520px is empty while keeping full 3/3 on normal shots!
                const prepNat = await this.prepareTensor(buffers[centerIdx], { allowUpscale: false, maxFit: 520 });
                passesRun.push('sniper:natural_1x');
                const detsNatFast = await this.runModelsOnTensor(helperModels, prepNat, confThreshold, centerIdx, 'nat1x');
                allDets.push(...detsNatFast);
                perFrameDets[centerIdx].push(...detsNatFast);
                if (detsNatFast.length > 0 && heavyModels.length > 0) {
                    const detsNatHeavy = await this.runModelsOnTensor(heavyModels, prepNat, confThreshold, centerIdx, 'nat1x_h');
                    allDets.push(...detsNatHeavy);
                    perFrameDets[centerIdx].push(...detsNatHeavy);
                }
                let prelim = this.fuseDetections(perFrameDets[centerIdx], activeModels, 1, 'sniper', 0.25);
                // Pass 2: Close-Up / Single-Corner Shrink Pyramid (240px + 175px + contrast/sharpen on dark felt)
                // Rescues close-up hand-held or 1-corner-only peeked cards whose pip is 3-4x larger than YOLO training scale!
                if (!isStrongEnough(prelim)) {
                    const cfg240 = { allowUpscale: false, maxFit: 240, enhance: true, padBg: DARK_FELT };
                    const prep240 = await this.prepareTensor(buffers[centerIdx], cfg240);
                    passesRun.push('sniper:corner_240');
                    const dets240 = await this.runModelsOnTensor(activeModels, prep240, confThreshold, centerIdx, 'corner240');
                    allDets.push(...dets240);
                    perFrameDets[centerIdx].push(...dets240);
                    if (dets240.length > 0)
                        winningPrepCfg = cfg240;
                    prelim = this.fuseDetections(perFrameDets[centerIdx], activeModels, 1, 'sniper', 0.25);
                    // If still not strong multi-model consensus, run tighter 175px shrink:
                    // - If 240px already had signal (like 2♣/2♠ close-up), run full activeModels to lock 2/3 exact suit consensus!
                    // - If 240px returned 0 detections across all models, fast-probe 175px first to avoid wasting 700ms on smeared frames!
                    if (!isStrongEnough(prelim)) {
                        const cfg175 = { allowUpscale: false, maxFit: 175, enhance: true, padBg: DARK_FELT };
                        const prep175 = await this.prepareTensor(buffers[centerIdx], cfg175);
                        passesRun.push('sniper:corner_175');
                        if (dets240.length > 0) {
                            const dets175 = await this.runModelsOnTensor(activeModels, prep175, confThreshold, centerIdx, 'corner175');
                            allDets.push(...dets175);
                            perFrameDets[centerIdx].push(...dets175);
                        }
                        else {
                            const dets175Fast = await this.runModelsOnTensor(helperModels, prep175, confThreshold, centerIdx, 'corner175');
                            allDets.push(...dets175Fast);
                            perFrameDets[centerIdx].push(...dets175Fast);
                            if (dets175Fast.length > 0) {
                                if (heavyModels.length > 0) {
                                    const dets175Heavy = await this.runModelsOnTensor(heavyModels, prep175, confThreshold, centerIdx, 'corner175_h');
                                    allDets.push(...dets175Heavy);
                                    perFrameDets[centerIdx].push(...dets175Heavy);
                                }
                                winningPrepCfg = cfg175;
                            }
                        }
                        prelim = this.fuseDetections(perFrameDets[centerIdx], activeModels, 1, 'sniper', 0.25);
                    }
                }
                // Pass 3: Zoomed 640x640 ONLY if card is still missing and ROI is small (far-away tiny card rescue)
                if (prelim.length === 0 && Math.max(cW, cH) < 560) {
                    const cfgZoom = { allowUpscale: true, maxFit: 640 };
                    const prepZoom = await this.prepareTensor(buffers[centerIdx], cfgZoom);
                    passesRun.push('sniper:zoom_640');
                    const detsZoomFast = await this.runModelsOnTensor(helperModels, prepZoom, confThreshold, centerIdx, 'zoom640');
                    allDets.push(...detsZoomFast);
                    perFrameDets[centerIdx].push(...detsZoomFast);
                    if (detsZoomFast.length > 0 && heavyModels.length > 0) {
                        const detsZoomHeavy = await this.runModelsOnTensor(heavyModels, prepZoom, confThreshold, centerIdx, 'zoom640_h');
                        allDets.push(...detsZoomHeavy);
                        perFrameDets[centerIdx].push(...detsZoomHeavy);
                    }
                    if (detsZoomFast.length > 0)
                        winningPrepCfg = cfgZoom;
                    prelim = this.fuseDetections(perFrameDets[centerIdx], activeModels, 1, 'sniper', 0.25);
                }
                // Pass 4: Fast-Probe Rotation TTA (90° / 180° / 270°) — probes with fast models (~180ms), confirms hit with YOLOv8l!
                const needRotate = autoRotate && (prelim.length === 0 ||
                    (prelim[0].votes < Math.min(2, activeModels.length) && prelim[0].confidence < 0.62));
                if (needRotate) {
                    const rotCfg = prelim.length === 0
                        ? { allowUpscale: false, maxFit: 210, enhance: true, padBg: DARK_FELT }
                        : winningPrepCfg;
                    const rotAngles = [90, 180, 270];
                    for (const ang of rotAngles) {
                        const prepRot = await this.prepareTensor(buffers[centerIdx], {
                            ...rotCfg,
                            rotateCW: ang
                        });
                        passesRun.push(`sniper:rot_${ang}`);
                        const rotFast = await this.runModelsOnTensor(helperModels, prepRot, confThreshold, centerIdx, `rot${ang}`, ang);
                        allDets.push(...rotFast);
                        perFrameDets[centerIdx].push(...rotFast);
                        if (rotFast.length > 0) {
                            if (heavyModels.length > 0) {
                                const rotHeavy = await this.runModelsOnTensor(heavyModels, prepRot, confThreshold, centerIdx, `rot${ang}_h`, ang);
                                allDets.push(...rotHeavy);
                                perFrameDets[centerIdx].push(...rotHeavy);
                            }
                            winningPrepCfg = rotCfg;
                            prelim = this.fuseDetections(perFrameDets[centerIdx], activeModels, 1, 'sniper', 0.25);
                            if (isStrongEnough(prelim))
                                break;
                        }
                    }
                }
            }
            else {
                // FULL-FRAME MODE
                const prepFull = await this.prepareTensor(buffers[centerIdx], { allowUpscale: true, maxFit: 640 });
                passesRun.push('full:global_640');
                const detsFull = await this.runModelsOnTensor(activeModels, prepFull, confThreshold, centerIdx, 'full640');
                allDets.push(...detsFull);
                perFrameDets[centerIdx].push(...detsFull);
                // In Ultra Full-Frame mode on HD images (>= 720px), run 2x2 overlapping tiles with fast specialists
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
                    const tileResults = await Promise.all(tiles.map(async (t, ti) => {
                        const prepTile = await this.prepareTensor(buffers[centerIdx], {
                            allowUpscale: false,
                            maxFit: 640,
                            crop: t
                        });
                        return this.runModelsOnTensor(helperModels, prepTile, confThreshold, centerIdx, `tile${ti}`, 0, {
                            x0: t.left / cW,
                            y0: t.top / cH,
                            wFrac: t.width / cW,
                            hFrac: t.height / cH
                        });
                    }));
                    const flatTiles = tileResults.flat();
                    allDets.push(...flatTiles);
                    perFrameDets[centerIdx].push(...flatTiles);
                }
            }
            perFrameElapsed[centerIdx] = Date.now() - tCenter;
            // --- STEP B: 120fps Burst Neighbor Frames (T-1, T+1) ---
            const centerFused = this.fuseDetections(perFrameDets[centerIdx], activeModels, 1, mode, 0.25);
            const centerHasCard = centerFused.length > 0 && centerFused[0].confidence >= 0.55;
            for (let i = 0; i < frames.length; i++) {
                if (i === centerIdx)
                    continue;
                const tf = Date.now();
                // Always fast-probe neighbor frames with helperModels (~160ms) first so unreadable frames never stall 9s!
                // Only invoke heavyModels (YOLOv8l) when a neighbor actually rescues a missed center frame.
                const prepN = await this.prepareTensor(buffers[i], winningPrepCfg);
                passesRun.push(`burst_f${i}:${centerHasCard ? 'confirm' : 'probe'}`);
                let nDets = await this.runModelsOnTensor(helperModels, prepN, confThreshold, i, `burst${i}`);
                if (!centerHasCard && nDets.length === 0 && mode === 'sniper' && winningPrepCfg.maxFit > 260) {
                    const prepNClose = await this.prepareTensor(buffers[i], {
                        allowUpscale: false,
                        maxFit: 220,
                        enhance: true,
                        padBg: DARK_FELT
                    });
                    passesRun.push(`burst_f${i}:corner_220`);
                    nDets = await this.runModelsOnTensor(helperModels, prepNClose, confThreshold, i, `burst${i}_c220`);
                    if (nDets.length > 0 && heavyModels.length > 0) {
                        const heavyRescue = await this.runModelsOnTensor(heavyModels, prepNClose, confThreshold, i, `burst${i}_c220_h`);
                        nDets.push(...heavyRescue);
                    }
                }
                else if (!centerHasCard && nDets.length > 0 && heavyModels.length > 0) {
                    const heavyRescue = await this.runModelsOnTensor(heavyModels, prepN, confThreshold, i, `burst${i}_h`);
                    nDets.push(...heavyRescue);
                }
                allDets.push(...nDets);
                perFrameDets[i].push(...nDets);
                perFrameElapsed[i] = Date.now() - tf;
            }
            // --- STEP C: Build Per-Frame Summaries & Pick Sharpest Best Frame ---
            const frameResults = frames.map((_, idx) => {
                const fCards = this.fuseDetections(perFrameDets[idx], activeModels, 1, mode, 0.24);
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
            let bestScore = (frameResults[centerIdx]?.topConfidence || 0) + 0.02; // slight tie-break for center T=0ms
            for (const fr of frameResults) {
                if (fr.topConfidence > bestScore) {
                    bestScore = fr.topConfidence;
                    bestFrameIndex = fr.index;
                }
            }
            // --- STEP D: Global Multi-Model + Multi-Frame Fusion ---
            // Prefer boxes from bestFrameIndex for crisp overlay alignment on the displayed best snapshot!
            const cards = this.fuseDetections(allDets, activeModels, frames.length, mode, 0.26);
            const bestFrameCards = this.fuseDetections(perFrameDets[bestFrameIndex], activeModels, 1, mode, 0.20);
            const bestBoxByCode = new Map(bestFrameCards.map((c) => [c.code, c.box]));
            for (const c of cards) {
                const alignedBox = bestBoxByCode.get(c.code);
                if (alignedBox)
                    c.box = alignedBox;
            }
            const elapsedMs = Date.now() - tStart;
            const totalParamsM = Number(activeModels.reduce((s, m) => s + m.spec.paramsM, 0).toFixed(2));
            return {
                ok: true,
                cards,
                primaryCard: cards[0] || null,
                frameResults,
                bestFrameIndex,
                elapsedMs,
                modelsUsed: activeModels.map((m) => m.spec.label),
                totalParamsM,
                mode,
                quality,
                passesRun
            };
        }
        finally {
            this.activeInferences = Math.max(0, this.activeInferences - 1);
        }
    }
}
exports.cardVisionAI = new CardVisionAIService();
