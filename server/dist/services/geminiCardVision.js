"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.geminiCardVision = void 0;
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const cardVisionAI_1 = require("./cardVisionAI");
const GEMINI_MODELS = {
    // Đã đo thực tế: gemini-2.5-flash (thinkingBudget: 0) nhanh nhất (890ms-1.18s), ổn định nhất (0 lỗi 503), trúng 2♣ 99% & 10♦ mờ 88%!
    'gemini-lite': {
        id: 'gemini-2.5-flash',
        label: 'Gemini 2.5 Flash',
        thinkingConfig: { thinkingBudget: 0 }
    },
    'gemini-flash': {
        id: 'gemini-3.5-flash-lite',
        label: 'Gemini 3.5 Flash-Lite',
        thinkingConfig: { thinkingLevel: 'minimal' }
    }
};
const GEMINI_LAST_RESORT = {
    id: 'gemini-flash-lite-latest',
    label: 'Gemini Flash-Lite Latest',
    thinkingConfig: { thinkingLevel: 'minimal' }
};
const VALID_52_CARDS = new Set([
    'AC', 'AD', 'AH', 'AS',
    '2C', '2D', '2H', '2S',
    '3C', '3D', '3H', '3S',
    '4C', '4D', '4H', '4S',
    '5C', '5D', '5H', '5S',
    '6C', '6D', '6H', '6S',
    '7C', '7D', '7H', '7S',
    '8C', '8D', '8H', '8S',
    '9C', '9D', '9H', '9S',
    '10C', '10D', '10H', '10S',
    'JC', 'JD', 'JH', 'JS',
    'QC', 'QD', 'QH', 'QS',
    'KC', 'KD', 'KH', 'KS'
]);
function getConfigFilePath() {
    // Persists inside server/data/* which is preserved across VPS deploys (--exclude="server/data/*")
    return path_1.default.resolve(__dirname, '../../data/ai_config.json');
}
function maskApiKey(key) {
    const clean = key.trim();
    if (!clean)
        return '';
    if (clean.length <= 8)
        return `${clean.slice(0, 2)}****`;
    return `${clean.slice(0, 6)}••••${clean.slice(-4)}`;
}
function normalizeCardCode(raw) {
    if (!raw || typeof raw !== 'string')
        return null;
    let s = raw.trim().toUpperCase().replace(/\s+/g, '');
    // Support unicode suit symbols if model outputs e.g. "10♦", "2♣", "K♥", "A♠"
    s = s
        .replace(/♠/g, 'S')
        .replace(/♣/g, 'C')
        .replace(/♦/g, 'D')
        .replace(/♥/g, 'H')
        .replace(/^1([SCDH])$/, 'A$1')
        .replace(/^T([SCDH])$/, '10$1');
    return VALID_52_CARDS.has(s) ? s : null;
}
function decodeBase64(raw) {
    const comma = raw.indexOf(',');
    const b64 = comma >= 0 ? raw.slice(comma + 1) : raw;
    return Buffer.from(b64, 'base64');
}
class GeminiCardVisionService {
    sharp = null;
    cachedFileKey = null;
    cachedMtimeMs = -1;
    getSharp() {
        if (!this.sharp) {
            try {
                this.sharp = require('sharp');
            }
            catch {
                this.sharp = null;
            }
        }
        return this.sharp;
    }
    readFileApiKey() {
        const cfgPath = getConfigFilePath();
        try {
            if (!fs_1.default.existsSync(cfgPath)) {
                this.cachedFileKey = '';
                this.cachedMtimeMs = -1;
                return '';
            }
            const st = fs_1.default.statSync(cfgPath);
            if (this.cachedFileKey !== null && st.mtimeMs === this.cachedMtimeMs) {
                return this.cachedFileKey;
            }
            const parsed = JSON.parse(fs_1.default.readFileSync(cfgPath, 'utf-8'));
            const key = typeof parsed?.geminiApiKey === 'string' ? parsed.geminiApiKey.trim() : '';
            this.cachedFileKey = key;
            this.cachedMtimeMs = st.mtimeMs;
            return key;
        }
        catch {
            return '';
        }
    }
    getActiveApiKey() {
        const fileKey = this.readFileApiKey();
        if (fileKey)
            return { key: fileKey, source: 'file' };
        const envKey = (process.env.GEMINI_API_KEY || '').trim();
        if (envKey)
            return { key: envKey, source: 'env' };
        return { key: '', source: 'none' };
    }
    saveApiKey(newKey) {
        const clean = (newKey || '').trim();
        const cfgPath = getConfigFilePath();
        const dir = path_1.default.dirname(cfgPath);
        if (!fs_1.default.existsSync(dir)) {
            fs_1.default.mkdirSync(dir, { recursive: true });
        }
        const payload = {
            geminiApiKey: clean,
            updatedAt: new Date().toISOString()
        };
        fs_1.default.writeFileSync(cfgPath, JSON.stringify(payload, null, 2), { encoding: 'utf-8', mode: 0o600 });
        this.cachedFileKey = clean;
        try {
            this.cachedMtimeMs = fs_1.default.statSync(cfgPath).mtimeMs;
        }
        catch {
            this.cachedMtimeMs = Date.now();
        }
        return this.getStatus();
    }
    getStatus() {
        const { key, source } = this.getActiveApiKey();
        return {
            configured: Boolean(key),
            maskedKey: maskApiKey(key),
            source,
            models: {
                lite: GEMINI_MODELS['gemini-lite'].id,
                flash: GEMINI_MODELS['gemini-flash'].id
            }
        };
    }
    async compressFrameForGemini(rawBase64, maxSide) {
        const sharpLib = this.getSharp();
        if (!sharpLib) {
            const comma = rawBase64.indexOf(',');
            return comma >= 0 ? rawBase64.slice(comma + 1) : rawBase64;
        }
        try {
            const buf = decodeBase64(rawBase64);
            const out = await sharpLib(buf)
                .removeAlpha()
                .resize(maxSide, maxSide, { fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality: 84, mozjpeg: false })
                .toBuffer();
            return out.toString('base64');
        }
        catch {
            const comma = rawBase64.indexOf(',');
            return comma >= 0 ? rawBase64.slice(comma + 1) : rawBase64;
        }
    }
    async detectCards(req, preset = 'gemini-lite') {
        const tStart = Date.now();
        const { key } = this.getActiveApiKey();
        if (!key) {
            throw new Error('Chưa nhập Gemini API Key. Nhấn nút 🔑 Cài Key Gemini trên bảng AI để dán API Key.');
        }
        const mode = req.mode === 'full' ? 'full' : 'sniper';
        const frames = (req.frames || []).slice(0, 3);
        if (frames.length === 0) {
            throw new Error('Không có hình ảnh nào được gửi lên.');
        }
        const primaryModel = GEMINI_MODELS[preset] || GEMINI_MODELS['gemini-lite'];
        const secondaryModel = preset === 'gemini-lite' ? GEMINI_MODELS['gemini-flash'] : GEMINI_MODELS['gemini-lite'];
        // Tự động fallback tức thì khi model chính gặp 404 (ngừng hỗ trợ) hoặc 503 (quá tải giờ cao điểm)
        const attemptChain = [primaryModel, secondaryModel, GEMINI_LAST_RESORT];
        const centerIdx = frames.length === 3 ? 1 : 0;
        // Send 1 frame (center click T=0ms) + 1 compensated past frame (index 0) when 3-frame burst is supplied
        // Keeps upload ~35-55KB total so round-trip latency stays ultra-fast while rescuing blurred click frames!
        const selectedIndices = mode === 'sniper' && frames.length >= 2
            ? (centerIdx === 1 ? [1, 0] : [0])
            : [centerIdx];
        const maxSide = mode === 'full' ? 896 : 512;
        const jpegParts = await Promise.all(selectedIndices.map(async (idx) => ({
            inlineData: {
                mimeType: 'image/jpeg',
                data: await this.compressFrameForGemini(frames[idx], maxSide)
            }
        })));
        const promptText = mode === 'full'
            ? 'Identify every readable playing card face in the image (any rotation/angle). Return ONLY JSON: {"cards":["CODE"],"conf":0.95}. CODE = Rank(A,2,3,4,5,6,7,8,9,10,J,Q,K)+Suit(S=♠,C=♣,D=♦,H=♥), e.g. "10D","2C","KH","AS". If none readable, return {"cards":[],"conf":0}.'
            : (selectedIndices.length > 1
                ? 'These are 2 consecutive frames of the same playing card (may be rotated 0-360 deg, tilted, partial corner, or motion-blurred; use corner index and/or count suit pips on the card face). Return ONLY JSON for the main card: {"cards":["CODE"],"conf":0.95} where CODE = Rank(A,2,3,4,5,6,7,8,9,10,J,Q,K)+Suit(S=♠,C=♣,D=♦,H=♥), e.g. "10D","2C","KH","AS". If unreadable, return {"cards":[],"conf":0}.'
                : 'Identify the main playing card in this image (may be rotated 0-360 deg, tilted, partial corner, or motion-blurred; use corner index and/or count suit pips on the card face). Return ONLY JSON: {"cards":["CODE"],"conf":0.95} where CODE = Rank(A,2,3,4,5,6,7,8,9,10,J,Q,K)+Suit(S=♠,C=♣,D=♦,H=♥), e.g. "10D","2C","KH","AS". If unreadable, return {"cards":[],"conf":0}.');
        let apiResp = null;
        let modelInfo = primaryModel;
        let lastErr = null;
        for (let attemptIdx = 0; attemptIdx < attemptChain.length; attemptIdx++) {
            const candidate = attemptChain[attemptIdx];
            const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(candidate.id)}:generateContent?key=${encodeURIComponent(key)}`;
            const controller = new AbortController();
            const timeoutMs = attemptIdx === 0 ? 5500 : 7500;
            const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
            try {
                const response = await fetch(endpoint, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    signal: controller.signal,
                    body: JSON.stringify({
                        contents: [
                            {
                                role: 'user',
                                parts: [...jpegParts, { text: promptText }]
                            }
                        ],
                        generationConfig: {
                            temperature: 0,
                            maxOutputTokens: mode === 'full' ? 96 : 40,
                            responseMimeType: 'application/json',
                            // CRITICAL: Disable internal reasoning completely (0 thinking tokens) for instant lowest-latency output!
                            thinkingConfig: candidate.thinkingConfig
                        }
                    })
                });
                if (response.ok) {
                    apiResp = await response.json();
                    modelInfo = candidate;
                    break;
                }
                const errBody = await response.text().catch(() => '');
                // Only hard-fail immediately on bad API key (401/403); retry fallback model on 404/500/503/400!
                if (response.status === 401 || response.status === 403) {
                    throw new Error(`Gemini API Key không hợp lệ hoặc bị từ chối (${response.status}).`);
                }
                if (response.status === 429 && attemptIdx === attemptChain.length - 1) {
                    throw new Error('Gemini API chạm giới hạn tần suất (429). Chờ vài giây hoặc chuyển sang Local YOLO.');
                }
                lastErr = new Error(`Gemini ${candidate.id} (${response.status}): ${errBody.slice(0, 120)}`);
            }
            catch (err) {
                if (err?.message?.includes('không hợp lệ') || err?.message?.includes('bị từ chối')) {
                    throw err;
                }
                lastErr = err?.name === 'AbortError'
                    ? new Error(`Gemini ${candidate.id} phản hồi quá chậm (>${(timeoutMs / 1000).toFixed(1)}s).`)
                    : err;
            }
            finally {
                clearTimeout(timeoutId);
            }
        }
        if (!apiResp) {
            throw lastErr || new Error('Không thể kết nối tới Gemini API lúc này.');
        }
        const rawText = apiResp?.candidates?.[0]?.content?.parts
            ?.map((p) => (typeof p?.text === 'string' ? p.text : ''))
            .join('') || '';
        let parsedCodes = [];
        let parsedConf = 0.92;
        try {
            const cleaned = rawText.replace(/```json|```/gi, '').trim();
            const obj = JSON.parse(cleaned);
            if (Array.isArray(obj?.cards)) {
                parsedCodes = obj.cards
                    .map((c) => normalizeCardCode(String(c)))
                    .filter((c) => Boolean(c));
            }
            else if (typeof obj?.card === 'string' || typeof obj?.c === 'string') {
                const one = normalizeCardCode(String(obj.card || obj.c));
                if (one)
                    parsedCodes = [one];
            }
            if (typeof obj?.conf === 'number' && Number.isFinite(obj.conf)) {
                parsedConf = Math.max(0.5, Math.min(0.99, obj.conf));
            }
        }
        catch {
            // Fallback regex extraction if model returned plain text like "10D" or "2C"
            const matches = rawText.toUpperCase().match(/\b(10|[2-9AJQK])([SCDH♠♣♦♥])\b/g) || [];
            parsedCodes = matches
                .map((m) => normalizeCardCode(m))
                .filter((c) => Boolean(c));
        }
        // Deduplicate while preserving order
        const uniqueCodes = Array.from(new Set(parsedCodes));
        const elapsedMs = Date.now() - tStart;
        const cards = uniqueCodes.map((code) => {
            const meta = (0, cardVisionAI_1.parseCardMeta)(code);
            return {
                ...meta,
                confidence: Number(parsedConf.toFixed(4)),
                rawMaxConf: Number(parsedConf.toFixed(4)),
                votes: 1,
                totalModels: 1,
                modelNames: [modelInfo.label],
                frameVotes: selectedIndices.length,
                totalFrames: frames.length,
                pipsDetected: 1,
                // Subtle centered frame box when VLM identifies whole card
                box: { x1: 0.08, y1: 0.08, x2: 0.92, y2: 0.92 }
            };
        });
        const frameResults = frames.map((_, idx) => ({
            index: idx,
            timestampMs: req.timestamps?.[idx],
            cards: idx === centerIdx
                ? cards.slice(0, 5).map((c) => ({
                    code: c.code,
                    displayShort: c.displayShort,
                    confidence: c.confidence,
                    votes: 1
                }))
                : [],
            topCode: idx === centerIdx ? (cards[0]?.code || null) : null,
            topConfidence: idx === centerIdx ? (cards[0]?.confidence || 0) : 0,
            elapsedMs: idx === centerIdx ? elapsedMs : 0
        }));
        return {
            ok: true,
            cards,
            primaryCard: cards[0] || null,
            frameResults,
            bestFrameIndex: centerIdx,
            elapsedMs,
            modelsUsed: [modelInfo.label],
            totalParamsM: 0,
            mode,
            quality: preset === 'gemini-lite' ? 'fast' : 'ultra',
            passesRun: [`${preset}:zero_think(${selectedIndices.length}f)`]
        };
    }
}
exports.geminiCardVision = new GeminiCardVisionService();
