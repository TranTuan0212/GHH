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
    // G-Nhanh: Gemini 2.5 Flash High-Res (0-Think + 1476 vision tokens + soi chân dung J/Q/K) ~1.5-2.2s
    'gemini-lite': [
        {
            id: 'gemini-2.5-flash',
            label: 'Gemini 2.5 High-Res',
            thinkingConfig: { thinkingBudget: 0 },
            mediaResolution: 'MEDIA_RESOLUTION_HIGH',
            maxOutputTokens: 180
        },
        {
            id: 'gemini-3-flash-preview',
            label: 'Gemini 3 Flash (Dự phòng)',
            thinkingConfig: { thinkingLevel: 'low' },
            mediaResolution: 'MEDIA_RESOLUTION_HIGH',
            maxOutputTokens: 240,
            isFallback: true
        },
        {
            id: 'gemini-3.5-flash-lite',
            label: 'Gemini 3.5 Lite (Dự phòng)',
            thinkingConfig: { thinkingLevel: 'minimal' },
            maxOutputTokens: 180,
            isFallback: true
        }
    ],
    // G-Chuẩn: Gemini 3 Flash High-Res (đã đo 1.54-2.6s, tách riêng hạn mức RPM với 2.5 Flash, chuyên trị J/Q/K mờ/nghiêng/che góc!)
    'gemini-flash': [
        {
            id: 'gemini-3-flash-preview',
            label: 'Gemini 3 High-Res',
            thinkingConfig: { thinkingLevel: 'low' },
            mediaResolution: 'MEDIA_RESOLUTION_HIGH',
            maxOutputTokens: 320
        },
        {
            id: 'gemini-2.5-flash',
            label: 'Gemini 2.5 High-Res (Dự phòng)',
            thinkingConfig: { thinkingBudget: 0 },
            mediaResolution: 'MEDIA_RESOLUTION_HIGH',
            maxOutputTokens: 200,
            isFallback: true
        },
        {
            id: 'gemini-3.5-flash-lite',
            label: 'Gemini 3.5 Lite (Dự phòng)',
            thinkingConfig: { thinkingLevel: 'low' },
            maxOutputTokens: 240,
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
const PORTRAIT_RANK_MAP = {
    jack_clean_shaven: 'J',
    jack: 'J',
    j: 'J',
    queen_woman_rose: 'Q',
    queen: 'Q',
    q: 'Q',
    king_bearded_crown: 'K',
    king: 'K',
    k: 'K'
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
    let s = raw.trim().toUpperCase().replace(/[^0-9AJQKT]/g, '');
    // Model đôi khi điền nguyên "QS" vào trường corner -> tách lấy rank "Q"
    if (s.length >= 2 && /[SCDH]$/.test(s) && VALID_RANKS.has(s.slice(0, -1))) {
        s = s.slice(0, -1);
    }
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
                lite: `${GEMINI_CHAINS['gemini-lite'][0].id} (High-Res)`,
                flash: `${GEMINI_CHAINS['gemini-flash'][0].id} (High-Res)`
            }
        };
    }
    /**
     * Giữ nguyên JPEG sắc nét <=768px từ trình duyệt (0% nén lại lần 2 -> không làm bết chữ J/Q/K và chấm chất!).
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
        // Không chèn ví dụ mã bài cụ thể; bổ sung quy tắc chuyên biệt nhận diện nét chữ + chân dung J vs Q vs K!
        const promptText = mode === 'full'
            ? [
                'Identify every clearly readable playing card face in this image (any rotation 0-360 deg).',
                'For court cards carefully distinguish J (clean-shaven young man + flat cap), Q (woman + veil + flower/rose), and K (bearded man + big gold crown + sword/axe), plus exact corner letter J/Q/K.',
                'Distinguish spades (black pointed spear) vs clubs (black 3-round-leaf clover), diamonds (red sharp 4-point rhombus) vs hearts (red rounded 2-lobe heart), and 6 vs 9 carefully.',
                'If no card face is clearly readable, set readable=false and cards=[]. NEVER guess unreadable cards.',
                'Return ONLY a single JSON object: {"readable":boolean,"cards":["<RANK><S|C|D|H>"],"conf":0.0} where RANK is one of A,2,3,4,5,6,7,8,9,10,J,Q,K.'
            ].join(' ')
            : [
                'You are an expert playing-card verifier. Inspect ONLY the single playing card closest to the EXACT CENTER of this image (may be rotated 0-360 deg, upside-down, tilted, partial corner, or motion-blurred).',
                'CRITICAL RULES FOR FACE/COURT CARDS (J vs Q vs K) — NEVER confuse J, Q, and K:',
                '- J (Jack): YOUNG CLEAN-SHAVEN MAN (NO beard, NO mustache), flat cap/beret/feather hat (NO tall gold crown), NO rose; corner letter J has a single stem curving left into a bottom hook.',
                '- Q (Queen): WOMAN (NO beard), headdress/veil/small tiara, holds a FLOWER/ROSE in hand; corner letter Q is a closed oval/circle O with a short diagonal tail at bottom-right.',
                '- K (King): BEARDED MAN (full beard + mustache), LARGE GOLD CROWN, holds a SWORD or BATTLE AXE; corner letter K has a straight vertical bar on left + two angled diagonal arms meeting the middle.',
                'Inspect BOTH the corner letter AND the court portrait features before choosing J, Q, or K.',
                'For number cards (A,2..10): read the corner rank AND count center suit pips when visible (especially when corner is blurred); distinguish 6 vs 9 by orientation/underline/pip layout.',
                'Suit shapes: spades=black pointed spearhead with single stem, clubs=black 3-round-leaf clover, diamonds=red sharp 4-point rhombus, hearts=red rounded 2-lobe heart.',
                'If NO playing card face is clearly readable (empty table, hand only, card back, or too blurry to be sure), set readable=false and card="NONE". NEVER guess randomly.',
                'Return ONLY a single JSON object (NOT an array): {"readable":boolean,"corner":"RANK_OR_EMPTY","portrait":"none|jack_clean_shaven|queen_woman_rose|king_bearded_crown","suit_shape":"spades|clubs|diamonds|hearts|none","pips":0,"card":"<RANK><S|C|D|H> or NONE","conf":0.0}'
            ].join(' ');
        let apiResp = null;
        let modelInfo = attemptChain[0];
        let lastErr = null;
        let hitRateLimit = false;
        for (let attemptIdx = 0; attemptIdx < attemptChain.length; attemptIdx++) {
            const candidate = attemptChain[attemptIdx];
            const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(candidate.id)}:generateContent?key=${encodeURIComponent(key)}`;
            const controller = new AbortController();
            const timeoutMs = attemptIdx === 0 ? (preset === 'gemini-flash' ? 8000 : 6500) : 8000;
            const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
            const genCfg = {
                temperature: 0,
                maxOutputTokens: mode === 'full' ? Math.max(180, candidate.maxOutputTokens) : candidate.maxOutputTokens,
                responseMimeType: 'application/json',
                thinkingConfig: candidate.thinkingConfig
            };
            // Bật độ phân giải thị giác cao (1476 vision tokens thay vì 258) -> tăng vượt bậc độ nét nét chữ J/Q/K và chi tiết chân dung!
            if (candidate.mediaResolution) {
                genCfg.mediaResolution = candidate.mediaResolution;
            }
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
                        generationConfig: genCfg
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
            const rawObj = JSON.parse(cleaned);
            // Cố ý giải bọc mảng [ { ... } ] nếu Gemini tự bọc JSON object trong array (tránh bỏ sót thành Trống!)
            const obj = Array.isArray(rawObj) ? (rawObj[0] || {}) : rawObj;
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
                const portraitKey = typeof obj?.portrait === 'string' ? obj.portrait.trim().toLowerCase() : '';
                const portraitRank = PORTRAIT_RANK_MAP[portraitKey] || null;
                // Đối chiếu nhất quán giữa nét chữ góc, chân dung J/Q/K và hình chất
                if (!code) {
                    const inferredRank = cornerRank || portraitRank;
                    if (inferredRank && visualSuit) {
                        code = normalizeCardCode(`${inferredRank}${visualSuit}`);
                    }
                }
                else {
                    let codeRank = code.slice(0, -1);
                    let codeSuit = code.slice(-1);
                    // Nếu góc chữ bị che/trống nhưng chân dung rõ ràng là J/Q/K và lệch với rank chốt -> ưu tiên chân dung
                    if (!cornerRank && portraitRank && (codeRank === 'J' || codeRank === 'Q' || codeRank === 'K') && codeRank !== portraitRank) {
                        codeRank = portraitRank;
                    }
                    if (visualSuit && codeSuit !== visualSuit) {
                        codeSuit = visualSuit;
                    }
                    const reconciled = normalizeCardCode(`${codeRank}${codeSuit}`);
                    if (reconciled)
                        code = reconciled;
                }
                if (code)
                    parsedCodes = [code];
            }
            if (parsedCodes.length > 0 && parsedConf < MIN_GEMINI_CONFIDENCE) {
                parsedCodes = [];
                rejectedLowConf = true;
            }
        }
        catch {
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
        const resTag = modelInfo.mediaResolution === 'MEDIA_RESOLUTION_HIGH' ? 'hi-res:' : '';
        const passTag = `${modelInfo.isFallback ? 'FALLBACK:' : ''}${resTag}${modelInfo.id}:t=${thoughtsTokens}${rejectedLowConf ? ':low_conf_filtered' : ''}`;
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
