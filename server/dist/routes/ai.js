"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.aiRouter = void 0;
exports.aiLabMiddleware = aiLabMiddleware;
const crypto_1 = __importDefault(require("crypto"));
const jsonwebtoken_1 = __importDefault(require("jsonwebtoken"));
const express_1 = require("express");
const auth_1 = require("./auth");
const cardVisionAI_1 = require("../services/cardVisionAI");
const geminiCardVision_1 = require("../services/geminiCardVision");
exports.aiRouter = (0, express_1.Router)();
// SHA-256 hash of default AI Lab test mode password (can be overridden via env AI_LAB_PASSWORD)
const DEFAULT_AI_LAB_HASH_HEX = '4732b8b2d3f47e83cc22d852bf70830bb53b6fea4fa6eda42351c06bd9b781b3';
const unlockAttempts = new Map();
function getExpectedAiLabHash() {
    if (process.env.AI_LAB_PASSWORD && process.env.AI_LAB_PASSWORD.length > 0) {
        return crypto_1.default.createHash('sha256').update(process.env.AI_LAB_PASSWORD, 'utf8').digest();
    }
    return Buffer.from(DEFAULT_AI_LAB_HASH_HEX, 'hex');
}
function verifyAiLabPassword(input) {
    const candidate = crypto_1.default.createHash('sha256').update(input, 'utf8').digest();
    const expected = getExpectedAiLabHash();
    if (candidate.length !== expected.length)
        return false;
    return crypto_1.default.timingSafeEqual(candidate, expected);
}
function aiLabMiddleware(req, res, next) {
    const labToken = req.headers['x-ai-lab-token'] || '';
    if (!labToken) {
        return res.status(403).json({
            ok: false,
            locked: true,
            error: 'Chưa mở khóa Chế độ Thử nghiệm AI.'
        });
    }
    try {
        const decoded = jsonwebtoken_1.default.verify(labToken, auth_1.JWT_SECRET);
        if (decoded?.scope !== 'ai_lab' || (req.user?.id && decoded?.userId !== req.user.id)) {
            return res.status(403).json({
                ok: false,
                locked: true,
                error: 'Phiên Thử nghiệm AI không hợp lệ.'
            });
        }
        next();
    }
    catch {
        return res.status(403).json({
            ok: false,
            locked: true,
            error: 'Phiên Thử nghiệm AI đã hết hạn, vui lòng nhập lại mật khẩu.'
        });
    }
}
// POST /api/ai/unlock — Verifies test-mode password on server and issues a 12h AI Lab JWT
exports.aiRouter.post('/unlock', auth_1.authMiddleware, (req, res) => {
    const rateKey = `${req.user?.id || 'anon'}:${req.ip || ''}`;
    const now = Date.now();
    const rec = unlockAttempts.get(rateKey);
    if (rec && rec.resetAt > now && rec.count >= 8) {
        const waitSec = Math.ceil((rec.resetAt - now) / 1000);
        return res.status(429).json({
            ok: false,
            error: `Nhập sai quá nhiều lần. Vui lòng thử lại sau ${waitSec} giây.`
        });
    }
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!password || !verifyAiLabPassword(password)) {
        const nextCount = rec && rec.resetAt > now ? rec.count + 1 : 1;
        unlockAttempts.set(rateKey, { count: nextCount, resetAt: now + 120_000 });
        return res.status(401).json({
            ok: false,
            error: 'Mật khẩu Chế độ Thử nghiệm không chính xác.'
        });
    }
    unlockAttempts.delete(rateKey);
    const aiLabToken = jsonwebtoken_1.default.sign({ scope: 'ai_lab', userId: req.user?.id || '' }, auth_1.JWT_SECRET, { expiresIn: '12h' });
    res.json({
        ok: true,
        aiLabToken,
        expiresInSec: 43200
    });
});
// GET /api/ai/status — Reports loaded AI ensemble models, total params, VPS setup status & Gemini status
exports.aiRouter.get('/status', auth_1.authMiddleware, aiLabMiddleware, (_req, res) => {
    res.json({
        ...cardVisionAI_1.cardVisionAI.getStatus(),
        gemini: geminiCardVision_1.geminiCardVision.getStatus()
    });
});
// POST /api/ai/gemini-key — Saves (or clears) Gemini API Key safely inside server/data/ai_config.json (never leaked to frontend!)
exports.aiRouter.post('/gemini-key', auth_1.authMiddleware, aiLabMiddleware, (req, res) => {
    try {
        const apiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
        if (apiKey.length > 0 && apiKey.length < 20) {
            return res.status(400).json({ ok: false, error: 'Gemini API Key quá ngắn hoặc không đúng định dạng.' });
        }
        const gemini = geminiCardVision_1.geminiCardVision.saveApiKey(apiKey);
        res.json({ ok: true, gemini });
    }
    catch (err) {
        res.status(500).json({ ok: false, error: err?.message || 'Không thể lưu Gemini API Key.' });
    }
});
// POST /api/ai/warmup — Pre-loads ONNX sessions into RAM so first Sniper click is instant
exports.aiRouter.post('/warmup', auth_1.authMiddleware, aiLabMiddleware, async (_req, res) => {
    try {
        const t0 = Date.now();
        await cardVisionAI_1.cardVisionAI.ensureLoaded();
        res.json({
            ok: true,
            warmupMs: Date.now() - t0,
            status: {
                ...cardVisionAI_1.cardVisionAI.getStatus(),
                gemini: geminiCardVision_1.geminiCardVision.getStatus()
            }
        });
    }
    catch (err) {
        res.status(503).json({
            ok: false,
            error: err?.message || 'AI chua san sang.',
            status: {
                ...cardVisionAI_1.cardVisionAI.getStatus(),
                gemini: geminiCardVision_1.geminiCardVision.getStatus()
            }
        });
    }
});
// POST /api/ai/detect-cards — Supports Hybrid (Local YOLO + Gemini rescue), Gemini Nhanh/Chuẩn, OR Local 3-Model ONNX Ensemble
exports.aiRouter.post('/detect-cards', auth_1.authMiddleware, aiLabMiddleware, async (req, res) => {
    try {
        const { frames, image, timestamps, mode, quality, autoRotate, confThreshold, engine } = req.body || {};
        const frameList = Array.isArray(frames)
            ? frames.filter((f) => typeof f === 'string' && f.length > 32)
            : (typeof image === 'string' && image.length > 32 ? [image] : []);
        if (frameList.length === 0) {
            return res.status(400).json({ ok: false, error: 'Thieu du lieu hinh anh (frames/image).' });
        }
        const reqOpts = {
            frames: frameList.slice(0, 3),
            timestamps: Array.isArray(timestamps) ? timestamps : undefined,
            mode: (mode === 'full' ? 'full' : 'sniper'),
            quality: (quality === 'fast' ? 'fast' : 'ultra'),
            autoRotate: autoRotate !== false,
            confThreshold: typeof confThreshold === 'number' ? confThreshold : undefined
        };
        if (engine === 'gemini-lite' || engine === 'gemini-flash') {
            try {
                const result = await geminiCardVision_1.geminiCardVision.detectCards(reqOpts, engine);
                return res.json(result);
            }
            catch (gemErr) {
                const msg = gemErr?.message || '';
                const isConfigOrAuthErr = msg.includes('Chưa nhập Gemini') || msg.includes('không hợp lệ') || msg.includes('bị từ chối');
                // Khi Google quá tải giờ cao điểm (503 / 429 / timeout >6.5s) -> tự cứu tức thì bằng cụm 3-AI Local V2 thay vì trả Trống!
                if (!isConfigOrAuthErr && cardVisionAI_1.cardVisionAI.getStatus().ready) {
                    console.warn('[Gemini -> Local V2 Rescue]', msg);
                    const localRescue = await cardVisionAI_1.cardVisionAI.detectCards(reqOpts);
                    return res.json({
                        ...localRescue,
                        modelsUsed: ['Local V2 cứu (Gemini bận)', ...localRescue.modelsUsed],
                        passesRun: ['local_rescue_from_gemini', ...localRescue.passesRun]
                    });
                }
                throw gemErr;
            }
        }
        if (engine === 'hybrid') {
            const localReady = cardVisionAI_1.cardVisionAI.getStatus().ready;
            const geminiConfigured = geminiCardVision_1.geminiCardVision.getStatus().configured;
            if (!localReady && geminiConfigured) {
                const gemOnly = await geminiCardVision_1.geminiCardVision.detectCards(reqOpts, 'gemini-flash');
                return res.json({
                    ...gemOnly,
                    passesRun: ['hybrid:gemini_only', ...gemOnly.passesRun]
                });
            }
            if (!localReady && !geminiConfigured) {
                throw new Error('Chế độ Lai cần ít nhất Local AI đã cài hoặc Gemini API Key.');
            }
            // Bước 1: Chạy Local 3-AI YOLO trước (~0.4-0.7s, miễn phí, không bị giới hạn 429)
            const localRes = await cardVisionAI_1.cardVisionAI.detectCards(reqOpts);
            const lp = localRes.primaryCard;
            const isCourtCard = Boolean(lp && (lp.rank === 'J' || lp.rank === 'Q' || lp.rank === 'K'));
            // Cố ý siết chặt ngưỡng khóa Local cho bài hình J/Q/K (phải đủ cả 3/3 AI >= 88%) để bộ YOLO không tự chốt nhầm trên bộ bài VN -> luôn gửi G-Chuẩn (Gemini 3 High-Res) kiểm chéo!
            const localStrong = Boolean(lp && (isCourtCard
                ? (lp.votes >= 3 && lp.confidence >= 0.88)
                : ((lp.votes >= 2 && lp.confidence >= 0.74) || lp.confidence >= 0.86)));
            if (!geminiConfigured) {
                return res.json({
                    ...localRes,
                    passesRun: ['hybrid:local_no_key', ...localRes.passesRun]
                });
            }
            if (reqOpts.mode === 'sniper' && localStrong) {
                return res.json({
                    ...localRes,
                    passesRun: ['hybrid:local_lock', ...localRes.passesRun]
                });
            }
            // Bước 2: Local chưa chắc hoặc ra Trống (ví dụ bài bay mờ 10♦ cần đếm chấm) -> Cứu bằng Gemini 2.5 Chuẩn (Think-128)
            try {
                const gemRes = await geminiCardVision_1.geminiCardVision.detectCards(reqOpts, 'gemini-flash');
                const gp = gemRes.primaryCard;
                const totalMs = localRes.elapsedMs + gemRes.elapsedMs;
                if (gp && lp && gp.code === lp.code) {
                    // Đồng thuận cả Local YOLO lẫn Gemini -> tin cậy tuyệt đối!
                    const boostedConf = Number(Math.min(0.99, Math.max(lp.confidence, gp.confidence) + 0.05).toFixed(4));
                    const mergedPrimary = {
                        ...lp,
                        confidence: boostedConf,
                        rawMaxConf: Math.max(lp.rawMaxConf, gp.rawMaxConf),
                        votes: lp.votes + 1,
                        totalModels: lp.totalModels + 1,
                        modelNames: [...lp.modelNames, ...gemRes.modelsUsed]
                    };
                    const mergedCards = [mergedPrimary, ...localRes.cards.filter((c) => c.code !== mergedPrimary.code)];
                    return res.json({
                        ...localRes,
                        cards: mergedCards,
                        primaryCard: mergedPrimary,
                        elapsedMs: totalMs,
                        modelsUsed: [...localRes.modelsUsed, ...gemRes.modelsUsed],
                        passesRun: ['hybrid:consensus', ...localRes.passesRun, ...gemRes.passesRun]
                    });
                }
                if (gp) {
                    return res.json({
                        ...gemRes,
                        elapsedMs: totalMs,
                        passesRun: ['hybrid:gemini_rescue', ...gemRes.passesRun]
                    });
                }
                // Gemini xác nhận không rõ mặt bài -> chỉ giữ kết quả Local nếu khá tự tin, ngược lại trả Trống để không đoán bừa
                if (lp && lp.confidence >= 0.65) {
                    return res.json({
                        ...localRes,
                        elapsedMs: totalMs,
                        passesRun: ['hybrid:local_kept', ...localRes.passesRun]
                    });
                }
                return res.json({
                    ...localRes,
                    cards: [],
                    primaryCard: null,
                    elapsedMs: totalMs,
                    passesRun: ['hybrid:both_empty', ...localRes.passesRun, ...gemRes.passesRun]
                });
            }
            catch (gemErr) {
                // Nếu Gemini 429 hoặc mất mạng -> vẫn trả mượt kết quả của Local thay vì báo lỗi đỏ!
                console.warn('[Hybrid] Gemini rescue failed, fallback to Local:', gemErr?.message || gemErr);
                return res.json({
                    ...localRes,
                    passesRun: ['hybrid:gemini_err_fallback_local', ...localRes.passesRun]
                });
            }
        }
        const result = await cardVisionAI_1.cardVisionAI.detectCards(reqOpts);
        res.json(result);
    }
    catch (err) {
        const msg = err?.message || 'Loi nhan dien la bai AI.';
        const statusCode = msg.includes('Thieu thu vien') || msg.includes('Khong tim thay model')
            ? 503
            : msg.includes('Chưa nhập Gemini') || msg.includes('không hợp lệ')
                ? 400
                : msg.includes('429')
                    ? 429
                    : 500;
        console.error('[AI Route Error]', msg);
        res.status(statusCode).json({
            ok: false,
            error: msg,
            status: {
                ...cardVisionAI_1.cardVisionAI.getStatus(),
                gemini: geminiCardVision_1.geminiCardVision.getStatus()
            }
        });
    }
});
