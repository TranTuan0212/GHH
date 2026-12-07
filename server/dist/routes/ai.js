"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.aiRouter = void 0;
const express_1 = require("express");
const auth_1 = require("./auth");
const cardVisionAI_1 = require("../services/cardVisionAI");
exports.aiRouter = (0, express_1.Router)();
// GET /api/ai/status — Reports loaded AI ensemble models, total params, and VPS setup status
exports.aiRouter.get('/status', auth_1.authMiddleware, (_req, res) => {
    res.json(cardVisionAI_1.cardVisionAI.getStatus());
});
// POST /api/ai/warmup — Pre-loads ONNX sessions into RAM so first Sniper click is instant
exports.aiRouter.post('/warmup', auth_1.authMiddleware, async (_req, res) => {
    try {
        const t0 = Date.now();
        await cardVisionAI_1.cardVisionAI.ensureLoaded();
        res.json({
            ok: true,
            warmupMs: Date.now() - t0,
            status: cardVisionAI_1.cardVisionAI.getStatus()
        });
    }
    catch (err) {
        res.status(503).json({
            ok: false,
            error: err?.message || 'AI chua san sang.',
            status: cardVisionAI_1.cardVisionAI.getStatus()
        });
    }
});
// POST /api/ai/detect-cards — Runs Multi-Weight 3-Model Ensemble + Rotation TTA + 120fps Burst Voting
exports.aiRouter.post('/detect-cards', auth_1.authMiddleware, async (req, res) => {
    try {
        const { frames, image, timestamps, mode, quality, autoRotate, confThreshold } = req.body || {};
        const frameList = Array.isArray(frames)
            ? frames.filter((f) => typeof f === 'string' && f.length > 32)
            : (typeof image === 'string' && image.length > 32 ? [image] : []);
        if (frameList.length === 0) {
            return res.status(400).json({ ok: false, error: 'Thieu du lieu hinh anh (frames/image).' });
        }
        const result = await cardVisionAI_1.cardVisionAI.detectCards({
            frames: frameList.slice(0, 3),
            timestamps: Array.isArray(timestamps) ? timestamps : undefined,
            mode: mode === 'full' ? 'full' : 'sniper',
            quality: quality === 'fast' ? 'fast' : 'ultra',
            autoRotate: autoRotate !== false,
            confThreshold: typeof confThreshold === 'number' ? confThreshold : undefined
        });
        res.json(result);
    }
    catch (err) {
        const msg = err?.message || 'Loi nhan dien la bai AI.';
        const statusCode = msg.includes('Thieu thu vien') || msg.includes('Khong tim thay model') ? 503 : 500;
        console.error('[AI Route Error]', msg);
        res.status(statusCode).json({
            ok: false,
            error: msg,
            status: cardVisionAI_1.cardVisionAI.getStatus()
        });
    }
});
