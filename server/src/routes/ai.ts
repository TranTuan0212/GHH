import { Router, Response } from 'express';
import { authMiddleware, AuthRequest } from './auth';
import { cardVisionAI } from '../services/cardVisionAI';

export const aiRouter = Router();

// GET /api/ai/status — Reports loaded AI ensemble models, total params, and VPS setup status
aiRouter.get('/status', authMiddleware, (_req: AuthRequest, res: Response) => {
  res.json(cardVisionAI.getStatus());
});

// POST /api/ai/warmup — Pre-loads ONNX sessions into RAM so first Sniper click is instant
aiRouter.post('/warmup', authMiddleware, async (_req: AuthRequest, res: Response) => {
  try {
    const t0 = Date.now();
    await cardVisionAI.ensureLoaded();
    res.json({
      ok: true,
      warmupMs: Date.now() - t0,
      status: cardVisionAI.getStatus()
    });
  } catch (err: any) {
    res.status(503).json({
      ok: false,
      error: err?.message || 'AI chua san sang.',
      status: cardVisionAI.getStatus()
    });
  }
});

// POST /api/ai/detect-cards — Runs Multi-Weight 3-Model Ensemble + Rotation TTA + 120fps Burst Voting
aiRouter.post('/detect-cards', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const { frames, image, timestamps, mode, quality, autoRotate, confThreshold } = req.body || {};
    const frameList: string[] = Array.isArray(frames)
      ? frames.filter((f): f is string => typeof f === 'string' && f.length > 32)
      : (typeof image === 'string' && image.length > 32 ? [image] : []);

    if (frameList.length === 0) {
      return res.status(400).json({ ok: false, error: 'Thieu du lieu hinh anh (frames/image).' });
    }

    const result = await cardVisionAI.detectCards({
      frames: frameList.slice(0, 3),
      timestamps: Array.isArray(timestamps) ? timestamps : undefined,
      mode: mode === 'full' ? 'full' : 'sniper',
      quality: quality === 'fast' ? 'fast' : 'ultra',
      autoRotate: autoRotate !== false,
      confThreshold: typeof confThreshold === 'number' ? confThreshold : undefined
    });

    res.json(result);
  } catch (err: any) {
    const msg = err?.message || 'Loi nhan dien la bai AI.';
    const statusCode = msg.includes('Thieu thu vien') || msg.includes('Khong tim thay model') ? 503 : 500;
    console.error('[AI Route Error]', msg);
    res.status(statusCode).json({
      ok: false,
      error: msg,
      status: cardVisionAI.getStatus()
    });
  }
});
