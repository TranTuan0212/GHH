"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.geminiCardVision = void 0;
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const cardVisionAI_1 = require("./cardVisionAI");
const GEMINI_CHAINS = {
    // G-Nhanh: Gemini 2.5 Flash (0-Think) + kiểm tra trực quan theo cấu trúc (~1.0-1.4s)
    'gemini-lite': [
        {
            id: 'gemini-2.5-flash',
            label: 'Gemini 2.5 Nhanh',
            thinkingConfig: { thinkingBudget: 0 },
            maxOutputTokens: 120
        },
        {
            id: 'gemini-3.5-flash-lite',
            label: 'Gemini 3.5 Lite (Dự phòng)',
            thinkingConfig: { thinkingLevel: 'minimal' },
            maxOutputTokens: 120,
            isFallback: true
        },
        {
            id: 'gemini-flash-lite-latest',
            label: 'Gemini Lite (Dự phòng)',
            thinkingConfig: { thinkingLevel: 'minimal' },
            maxOutputTokens: 120,
            isFallback: true
        }
    ],
    // G-Chuẩn: Gemini 2.5 Flash (Think-128) — suy nghĩ siêu ngắn ~0.5s để đếm chấm 6/7/8/9/10 & phân biệt ♣/♠, ♦/♥ cực chuẩn (~1.5-2.2s)
    'gemini-flash': [
        {
            id: 'gemini-2.5-flash',
            label: 'Gemini 2.5 Chuẩn',
            thinkingConfig: { thinkingBudget: 128 },
            maxOutputTokens: 320
        },
        {
            id: 'gemini-3.5-flash-lite',
            label: 'Gemini 3.5 Lite (Dự phòng)',
            thinkingConfig: { thinkingLevel: 'low' },
            maxOutputTokens: 320,
            isFallback: true
        },
        {
            id: 'gemini-flash-lite-latest',
            label: 'Gemini Lite (Dự phòng)',
            thinkingConfig: { thinkingLevel: 'low' },
            maxOutputTokens: 320,
            isFallback: true
        }
    ]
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
const SUIT_SHAPE_MAP = {
    spades: 'S',
    spade: 'S',
    s: 'S',
    '♠': 'S',
    clubs: 'C',
    club: 'C',
    c: 'C',
    '♣': 'C',
    diamonds: 'D',
    diamond: 'D',
    d: 'D',
    '♦': 'D',
    hearts: 'H',
    heart: 'H',
    h: 'H',
    '♥': 'H'
};
const VALID_RANKS = new Set(['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K']);
// Ngưỡng tin cậy tối thiểu để lọc các lượt đoán bừa khi ảnh quá mờ/không rõ lá bài
const MIN_GEMINI_CONFIDENCE = 0.72;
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
    if (!s || s === 'NONE' || s === 'NULL' || s === 'EMPTY' || s === 'UNREADABLE')
        return null;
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
function normalizeRank(raw) {
    if (!raw || typeof raw !== 'string')
        return null;
    const s = raw.trim().toUpperCase().replace(/[^0-9AJQKT]/g, '');
    if (s === '1')
        return 'A';
    if (s === 'T')
        return '10';
    return VALID_RANKS.has(s) ? s : null;
}
function stripDataUrlPrefix(raw) {
    const comma = raw.indexOf(',');
    if (comma >= 0) {
        const header = raw.slice(0, comma).toLowerCase();
        const mime = header.includes('image/png') ? 'image/png' : 'image/jpeg';
        return { b64: raw.slice(comma + 1), mime };
    }
    return { b64: raw, mime: 'image/jpeg' };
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
                lite: `${GEMINI_CHAINS['gemini-lite'][0].id} (0-Think)`,
                flash: `${GEMINI_CHAINS['gemini-flash'][0].id} (Think-128)`
            }
        };
    }
    /**
     * Giữ nguyên JPEG sắc nét <=768px từ trình duyệt (0% nén lại lần 2 -> không làm bết chất ♣/♠, ♦/♥!).
     * Chỉ resize/chuyển JPEG 4:4:4 Q92 khi ảnh vượt quá maxSide hoặc là PNG/WebP tải lên.
     */
    async prepareFrameForGemini(rawBase64, maxSide) {
        const { b64 } = stripDataUrlPrefix(rawBase64);
        const sharpLib = this.getSharp();
        if (!sharpLib)
            return b64;
        try {
            const buf = Buffer.from(b64, 'base64');
            const meta = await sharpLib(buf).metadata();
            const w = meta?.width || 0;
            const h = meta?.height || 0;
            if (meta?.format === 'jpeg' && w > 0 && h > 0 && Math.max(w, h) <= maxSide && buf.length <= 280_000) {
                // Cố ý truyền nguyên JPEG gốc <=768px: cùng 1 tile vision (258 token) nhưng gấp đôi độ chi tiết so với 512px Q84!
                return b64;
            }
            const out = await sharpLib(buf)
                .removeAlpha()
                .resize(maxSide, maxSide, { fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality: 92, chromaSubsampling: '4:4:4', mozjpeg: false })
                .toBuffer();
            return out.toString('base64');
        }
        catch {
            return b64;
        }
    }
    async detectCards(req, preset = 'gemini-lite') {
        const tStart = Date.now();
        const { key } = this.getActiveApiKey();
        if (!key) {
            throw new Error('Chưa nhập Gemini API Key. Nhấn nút Cài Key trên bảng AI để dán API Key.');
        }
        const mode = req.mode === 'full' ? 'full' : 'sniper';
        const frames = (req.frames || []).slice(0, 3);
        if (frames.length === 0) {
            throw new Error('Không có hình ảnh nào được gửi lên.');
        }
        const attemptChain = GEMINI_CHAINS[preset] || GEMINI_CHAINS['gemini-lite'];
        const centerIdx = frames.length === 3 ? 1 : 0;
        // Cố ý CHỈ gửi duy nhất 1 khung chính tại thời điểm bấm (T=0ms) -> KHÔNG trộn T-180ms dễ dính lá bài cũ!
        const maxSide = mode === 'full' ? 1024 : 768;
        const targetB64 = await this.prepareFrameForGemini(frames[centerIdx], maxSide);
        // Không chèn ví dụ mã bài cụ thể ("10D","2C"...) để triệt tiêu thiên vị bịa bài khi ảnh mờ/trống!
        const promptText = mode === 'full'
            ? [
                'Identify every clearly readable playing card face in this image (any rotation 0-360 deg).',
                'Distinguish spades (black pointed spear) vs clubs (black 3-round-leaf clover), diamonds (red sharp 4-point rhombus) vs hearts (red rounded 2-lobe heart), and 6 vs 9 carefully.',
                'If no card face is clearly readable, set readable=false and cards=[]. NEVER guess unreadable cards.',
                'Return ONLY JSON: {"readable":boolean,"cards":["<RANK><S|C|D|H>"],"conf":0.0} where RANK is one of A,2,3,4,5,6,7,8,9,10,J,Q,K.'
            ].join(' ')
            : [
                'You are an expert playing-card verifier. Inspect ONLY the single playing card closest to the EXACT CENTER of this image (may be rotated 0-360 deg, upside-down, tilted, partial corner, or motion-blurred).',
                'Step 1: Read the corner rank character(s) (A,2,3,4,5,6,7,8,9,10,J,Q,K). Beware 6 vs 9 (check orientation/underline/pip layout); 10 has two digits; J/Q/K have court portraits.',
                'Step 2: Identify suit_shape carefully: spades=black pointed spearhead with single stem, clubs=black 3-round-leaf clover, diamonds=red sharp 4-point rhombus, hearts=red rounded 2-lobe heart.',
                'Step 3: If center suit pips are visible (especially when the corner is motion-blurred), count the exact number of center pips to verify the rank.',
                'Step 4: If NO playing card face is clearly readable (empty table, hand only, card back, or too blurry to tell), set readable=false and card="NONE". NEVER guess randomly.',
                'Return ONLY compact JSON: {"readable":boolean,"corner":"RANK_OR_EMPTY","suit_shape":"spades|clubs|diamonds|hearts|none","pips":0,"card":"<RANK><S|C|D|H> or NONE","conf":0.0}'
            ].join(' ');
        let apiResp = null;
        let modelInfo = attemptChain[0];
        let lastErr = null;
        let hitRateLimit = false;
        for (let attemptIdx = 0; attemptIdx < attemptChain.length; attemptIdx++) {
            const candidate = attemptChain[attemptIdx];
            const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(candidate.id)}:generateContent?key=${encodeURIComponent(key)}`;
            const controller = new AbortController();
            const timeoutMs = attemptIdx === 0 ? (preset === 'gemini-flash' ? 7500 : 6000) : 8000;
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
                                parts: [
                                    { inlineData: { mimeType: 'image/jpeg', data: targetB64 } },
                                    { text: promptText }
                                ]
                            }
                        ],
                        generationConfig: {
                            temperature: 0,
                            maxOutputTokens: mode === 'full' ? Math.max(160, candidate.maxOutputTokens) : candidate.maxOutputTokens,
                            responseMimeType: 'application/json',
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
                if (response.status === 401 || response.status === 403) {
                    throw new Error(`Gemini API Key không hợp lệ hoặc bị từ chối (${response.status}).`);
                }
                if (response.status === 429) {
                    hitRateLimit = true;
                    if (attemptIdx === attemptChain.length - 1) {
                        throw new Error('Gemini API chạm giới hạn tần suất Free Tier (429). Chuyển sang chế độ Lai (Local+Gemini) hoặc chờ vài giây.');
                    }
                }
                lastErr = new Error(`Gemini ${candidate.id} (${response.status}): ${errBody.slice(0, 120)}`);
            }
            catch (err) {
                if (err?.message?.includes('không hợp lệ') || err?.message?.includes('bị từ chối') || err?.message?.includes('429')) {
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
            if (hitRateLimit) {
                throw new Error('Gemini API chạm giới hạn tần suất Free Tier (429). Chuyển sang chế độ Lai (Local+Gemini) hoặc chờ vài giây.');
            }
            throw lastErr || new Error('Không thể kết nối tới Gemini API lúc này.');
        }
        const rawText = apiResp?.candidates?.[0]?.content?.parts
            ?.map((p) => (typeof p?.text === 'string' ? p.text : ''))
            .join('') || '';
        const thoughtsTokens = apiResp?.usageMetadata?.thoughtsTokenCount ?? 0;
        let parsedCodes = [];
        let parsedConf = 0.88;
        let pipsDetected = 1;
        let rejectedLowConf = false;
        try {
            const cleaned = rawText.replace(/```json|```/gi, '').trim();
            const obj = JSON.parse(cleaned);
            if (typeof obj?.conf === 'number' && Number.isFinite(obj.conf)) {
                parsedConf = Math.max(0, Math.min(0.99, obj.conf));
            }
            if (typeof obj?.pips === 'number' && Number.isFinite(obj.pips) && obj.pips > 0) {
                pipsDetected = Math.min(10, Math.round(obj.pips));
            }
            if (obj?.readable === false) {
                parsedCodes = [];
            }
            else if (Array.isArray(obj?.cards)) {
                parsedCodes = obj.cards
                    .map((c) => normalizeCardCode(String(c)))
                    .filter((c) => Boolean(c));
            }
            else {
                let code = typeof obj?.card === 'string'
                    ? normalizeCardCode(obj.card)
                    : (typeof obj?.c === 'string' ? normalizeCardCode(obj.c) : null);
                const shapeKey = typeof obj?.suit_shape === 'string' ? obj.suit_shape.trim().toLowerCase() : '';
                const visualSuit = SUIT_SHAPE_MAP[shapeKey] || null;
                const cornerRank = typeof obj?.corner === 'string' ? normalizeRank(obj.corner) : null;
                // Đối chiếu nhất quán giữa hình chất đã mô tả (suit_shape) và mã chốt cuối (card)
                if (!code && cornerRank && visualSuit) {
                    code = normalizeCardCode(`${cornerRank}${visualSuit}`);
                }
                else if (code && visualSuit) {
                    const codeSuit = code.slice(-1);
                    const codeRank = code.slice(0, -1);
                    if (codeSuit !== visualSuit) {
                        const fixed = normalizeCardCode(`${codeRank}${visualSuit}`);
                        if (fixed)
                            code = fixed;
                    }
                }
                if (code)
                    parsedCodes = [code];
            }
            // Lọc bỏ kết quả đoán bừa độ tin cậy thấp dưới ngưỡng an toàn
            if (parsedCodes.length > 0 && parsedConf < MIN_GEMINI_CONFIDENCE) {
                parsedCodes = [];
                rejectedLowConf = true;
            }
        }
        catch {
            // Fallback regex extraction if JSON was slightly truncated
            if (!/"readable"\s*:\s*false/i.test(rawText)) {
                const matches = rawText.toUpperCase().match(/\b(10|[2-9AJQK])([SCDH♠♣♦♥])\b/g) || [];
                parsedCodes = matches
                    .map((m) => normalizeCardCode(m))
                    .filter((c) => Boolean(c));
            }
        }
        const uniqueCodes = Array.from(new Set(parsedCodes));
        const elapsedMs = Date.now() - tStart;
        const cards = uniqueCodes.map((code) => {
            const meta = (0, cardVisionAI_1.parseCardMeta)(code);
            const clampedConf = Math.max(0.5, Math.min(0.99, parsedConf));
            return {
                ...meta,
                confidence: Number(clampedConf.toFixed(4)),
                rawMaxConf: Number(clampedConf.toFixed(4)),
                votes: 1,
                totalModels: 1,
                modelNames: [modelInfo.label],
                frameVotes: 1,
                totalFrames: frames.length,
                pipsDetected,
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
        const passTag = `${modelInfo.isFallback ? 'FALLBACK:' : ''}${modelInfo.id}:t=${thoughtsTokens}${rejectedLowConf ? ':low_conf_filtered' : ''}`;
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
            passesRun: [passTag]
        };
    }
}
exports.geminiCardVision = new GeminiCardVisionService();
