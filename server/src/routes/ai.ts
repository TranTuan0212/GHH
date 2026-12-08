import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { Router, Response } from 'express';
import { authMiddleware, AuthRequest, JWT_SECRET } from './auth';
import { cardVisionAI } from '../services/cardVisionAI';
import { geminiCardVision } from '../services/geminiCardVision';

export const aiRouter = Router();

// SHA-256 hash of default AI Lab test mode password (can be overridden via env AI_LAB_PASSWORD)
const DEFAULT_AI_LAB_HASH_HEX = '4732b8b2d3f47e83cc22d852bf70830bb53b6fea4fa6eda42351c06bd9b781b3';
const unlockAttempts = new Map<string, { count: number; resetAt: number }>();

function getExpectedAiLabHash(): Buffer {
  if (process.env.AI_LAB_PASSWORD && process.env.AI_LAB_PASSWORD.length > 0) {
    return crypto.createHash('sha256').update(process.env.AI_LAB_PASSWORD, 'utf8').digest();
  }
  return Buffer.from(DEFAULT_AI_LAB_HASH_HEX, 'hex');
}

function verifyAiLabPassword(input: string): boolean {
  const candidate = crypto.createHash('sha256').update(input, 'utf8').digest();
  const expected = getExpectedAiLabHash();
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

export function aiLabMiddleware(req: AuthRequest, res: Response, next: Function) {
  const labToken = (req.headers['x-ai-lab-token'] as string) || '';
  if (!labToken) {
    return res.status(403).json({
      ok: false,
      locked: true,
      error: 'Chưa mở khóa Chế độ Thử nghiệm AI.'
    });
  }
  try {
    const decoded = jwt.verify(labToken, JWT_SECRET) as any;
    if (decoded?.scope !== 'ai_lab' || (req.user?.id && decoded?.userId !== req.user.id)) {
      return res.status(403).json({
        ok: false,
        locked: true,
        error: 'Phiên Thử nghiệm AI không hợp lệ.'
      });
    }
    next();
  } catch {
    return res.status(403).json({
      ok: false,
      locked: true,
      error: 'Phiên Thử nghiệm AI đã hết hạn, vui lòng nhập lại mật khẩu.'
    });
  }
}

// POST /api/ai/unlock — Verifies test-mode password on server and issues a 12h AI Lab JWT
aiRouter.post('/unlock', authMiddleware, (req: AuthRequest, res: Response) => {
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
  const aiLabToken = jwt.sign(
    { scope: 'ai_lab', userId: req.user?.id || '' },
    JWT_SECRET,
    { expiresIn: '12h' }
  );

  res.json({
    ok: true,
    aiLabToken,
    expiresInSec: 43200
  });
});

// GET /api/ai/status — Reports loaded AI ensemble models, total params, VPS setup status & Gemini status
aiRouter.get('/status', authMiddleware, aiLabMiddleware, (_req: AuthRequest, res: Response) => {
  res.json({
    ...cardVisionAI.getStatus(),
    gemini: geminiCardVision.getStatus()
  });
});

// POST /api/ai/gemini-key — Saves (or clears) Gemini API Key safely inside server/data/ai_config.json (never leaked to frontend!)
aiRouter.post('/gemini-key', authMiddleware, aiLabMiddleware, (req: AuthRequest, res: Response) => {
  try {
    const apiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
    if (apiKey.length > 0 && apiKey.length < 20) {
      return res.status(400).json({ ok: false, error: 'Gemini API Key quá ngắn hoặc không đúng định dạng.' });
    }
    const gemini = geminiCardVision.saveApiKey(apiKey);
    res.json({ ok: true, gemini });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err?.message || 'Không thể lưu Gemini API Key.' });
  }
});

// POST /api/ai/warmup — Pre-loads ONNX sessions into RAM so first Sniper click is instant
aiRouter.post('/warmup', authMiddleware, aiLabMiddleware, async (_req: AuthRequest, res: Response) => {
  try {
    const t0 = Date.now();
    await cardVisionAI.ensureLoaded();
    res.json({
      ok: true,
      warmupMs: Date.now() - t0,
      status: {
        ...cardVisionAI.getStatus(),
        gemini: geminiCardVision.getStatus()
      }
    });
  } catch (err: any) {
    res.status(503).json({
      ok: false,
      error: err?.message || 'AI chua san sang.',
      status: {
        ...cardVisionAI.getStatus(),
        gemini: geminiCardVision.getStatus()
      }
    });
  }
});

// POST /api/ai/detect-cards — Supports external Gemini (zero-thinking instant!) OR local 3-Model ONNX Ensemble
aiRouter.post('/detect-cards', authMiddleware, aiLabMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const { frames, image, timestamps, mode, quality, autoRotate, confThreshold, engine } = req.body || {};
    const frameList: string[] = Array.isArray(frames)
      ? frames.filter((f): f is string => typeof f === 'string' && f.length > 32)
      : (typeof image === 'string' && image.length > 32 ? [image] : []);

    if (frameList.length === 0) {
      return res.status(400).json({ ok: false, error: 'Thieu du lieu hinh anh (frames/image).' });
    }

    const reqOpts = {
      frames: frameList.slice(0, 3),
      timestamps: Array.isArray(timestamps) ? timestamps : undefined,
      mode: (mode === 'full' ? 'full' : 'sniper') as 'sniper' | 'full',
      quality: (quality === 'fast' ? 'fast' : 'ultra') as 'ultra' | 'fast',
      autoRotate: autoRotate !== false,
      confThreshold: typeof confThreshold === 'number' ? confThreshold : undefined
    };

    if (engine === 'gemini-lite' || engine === 'gemini-flash') {
      const result = await geminiCardVision.detectCards(reqOpts, engine);
      return res.json(result);
    }

    const result = await cardVisionAI.detectCards(reqOpts);
    res.json(result);
  } catch (err: any) {
    const msg = err?.message || 'Loi nhan dien la bai AI.';
    const statusCode =
      msg.includes('Thieu thu vien') || msg.includes('Khong tim thay model')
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
        ...cardVisionAI.getStatus(),
        gemini: geminiCardVision.getStatus()
      }
    });
  }
});
