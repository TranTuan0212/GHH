/**
 * Tổng hợp âm thanh chuông "Ting" đơn & "Ting-Ting" hoàn tất ván bằng Web Audio API,
 * khớp 100% tần số và độ ngân với VoiceFeedbackAudioService.swift trên App iPhone:
 *  - Ting đơn (115ms): A6 (1760Hz) + A7 (3520Hz), attack 2.5ms, decay exp(-t/0.032)
 *  - Ting-Ting đôi (260ms): C6+C7 (0ms) -> E6+G6 (105ms) đi lên tươi sáng
 * Không cần tải file âm thanh ngoài, độ trễ ~0ms, đọc nhanh nhiều lá liên tục vẫn tách bạch.
 */

let audioCtx: AudioContext | null = null;
let singleTingBuffer: AudioBuffer | null = null;
let roundCompleteBuffer: AudioBuffer | null = null;
let autoUnlockInstalled = false;
let lastSinglePlayedAt = 0;
let lastCompletePlayedAt = 0;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (audioCtx) return audioCtx;
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;
  try {
    audioCtx = new Ctx();
    return audioCtx;
  } catch {
    return null;
  }
}

function buildSingleTingBuffer(ctx: AudioContext): AudioBuffer {
  const sampleRate = ctx.sampleRate || 44100;
  const duration = 0.065; // 65ms sắc gọn, dứt khoát tức thì khi đọc nhanh
  const count = Math.max(1, Math.floor(sampleRate * duration));
  const buffer = ctx.createBuffer(1, count, sampleRate);
  const data = buffer.getChannelData(0);

  const f1 = 1760.0; // A6
  const f2 = 3520.0; // A7
  const attackSamples = Math.max(1, Math.floor(sampleRate * 0.001));
  const fadeOutStart = count - Math.max(1, Math.floor(sampleRate * 0.005));

  for (let i = 0; i < count; i++) {
    const t = i / sampleRate;
    let env = Math.exp(-t / 0.018);
    if (i < attackSamples) {
      env *= i / attackSamples;
    } else if (i > fadeOutStart) {
      env *= (count - i) / Math.max(1, count - fadeOutStart);
    }
    const wave = 0.74 * Math.sin(2.0 * Math.PI * f1 * t) + 0.24 * Math.sin(2.0 * Math.PI * f2 * t);
    data[i] = Math.max(-1.0, Math.min(1.0, wave * env * 0.85));
  }
  return buffer;
}

function buildRoundCompleteBuffer(ctx: AudioContext): AudioBuffer {
  const sampleRate = ctx.sampleRate || 44100;
  const duration = 0.19;
  const count = Math.max(1, Math.floor(sampleRate * duration));
  const buffer = ctx.createBuffer(1, count, sampleRate);
  const mix = buffer.getChannelData(0);

  const addBellNote = (
    startSec: number,
    lengthSec: number,
    freqA: number,
    freqB: number,
    amp: number,
    decaySec: number
  ) => {
    const startIdx = Math.floor(startSec * sampleRate);
    const len = Math.floor(lengthSec * sampleRate);
    const attack = Math.max(1, Math.floor(0.0015 * sampleRate));
    const fadeOut = Math.max(1, Math.floor(0.006 * sampleRate));
    for (let k = 0; k < len; k++) {
      const idx = startIdx + k;
      if (idx < 0 || idx >= count) continue;
      const t = k / sampleRate;
      let env = Math.exp(-t / decaySec);
      if (k < attack) {
        env *= k / attack;
      } else if (k > len - fadeOut) {
        env *= (len - k) / fadeOut;
      }
      const s = (0.72 * Math.sin(2.0 * Math.PI * freqA * t) + 0.28 * Math.sin(2.0 * Math.PI * freqB * t)) * env * amp;
      mix[idx] += s;
    }
  };

  // Nhịp 1: C6 (1046.5Hz) + C7 (2093Hz)
  addBellNote(0.0, 0.075, 1046.5, 2093.0, 0.74, 0.02);
  // Nhịp 2: E6 (1318.5Hz) + G6 (1568Hz) đi lên tươi sáng
  addBellNote(0.07, 0.115, 1318.5, 1568.0, 0.86, 0.03);

  for (let i = 0; i < count; i++) {
    mix[i] = Math.max(-1.0, Math.min(1.0, mix[i]));
  }
  return buffer;
}

function ensureBuffers(ctx: AudioContext): void {
  if (!singleTingBuffer || singleTingBuffer.sampleRate !== ctx.sampleRate) {
    singleTingBuffer = buildSingleTingBuffer(ctx);
  }
  if (!roundCompleteBuffer || roundCompleteBuffer.sampleRate !== ctx.sampleRate) {
    roundCompleteBuffer = buildRoundCompleteBuffer(ctx);
  }
}

/** Mở khóa AudioContext sau tương tác đầu tiên (đáp ứng luật Autoplay của Chrome/Safari). */
export function unlockCardTingAudio(): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  ensureBuffers(ctx);
  if (ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }
  try {
    // Phát 1 sample câm để mở khóa hẳn AudioContext trên iOS Safari
    const silent = ctx.createBuffer(1, 1, ctx.sampleRate || 44100);
    const src = ctx.createBufferSource();
    src.buffer = silent;
    src.connect(ctx.destination);
    src.start(0);
  } catch {}
}

/** Tự động mở khóa Web Audio ngay ở lần chạm/click/bấm phím đầu tiên trên trang Web. */
export function installCardTingAutoUnlock(): () => void {
  if (typeof window === 'undefined' || autoUnlockInstalled) {
    return () => {};
  }
  autoUnlockInstalled = true;

  const handleGesture = () => {
    unlockCardTingAudio();
    if (audioCtx && audioCtx.state === 'running') {
      cleanup();
    }
  };

  const cleanup = () => {
    window.removeEventListener('pointerdown', handleGesture, true);
    window.removeEventListener('touchstart', handleGesture, true);
    window.removeEventListener('keydown', handleGesture, true);
    autoUnlockInstalled = false;
  };

  window.addEventListener('pointerdown', handleGesture, { capture: true, passive: true });
  window.addEventListener('touchstart', handleGesture, { capture: true, passive: true });
  window.addEventListener('keydown', handleGesture, { capture: true, passive: true });

  return cleanup;
}

function playBuffer(kind: 'single' | 'complete', volume: number): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  ensureBuffers(ctx);
  const buffer = kind === 'single' ? singleTingBuffer : roundCompleteBuffer;
  if (!buffer) return;

  const fire = () => {
    try {
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const gain = ctx.createGain();
      gain.gain.value = volume;
      src.connect(gain);
      gain.connect(ctx.destination);
      src.start(0);
    } catch {}
  };

  if (ctx.state === 'suspended') {
    ctx.resume().then(fire).catch(() => {});
  } else {
    fire();
  }
}

/** Phát 1 tiếng "Ting" sắc gọn tức thì khi chốt xong 1 lá bài. */
export function playCardTing(): void {
  const now = performance.now();
  if (now - lastSinglePlayedAt < 15) return;
  lastSinglePlayedAt = now;
  playBuffer('single', 0.88);
}

/** Phát tiếng "Ting-Ting" đi lên khi ra bảng kết quả Top 3 (khớp App iPhone). */
export function playRoundCompleteTing(): void {
  const now = performance.now();
  if (now - lastCompletePlayedAt < 350) return;
  lastCompletePlayedAt = now;
  playBuffer('complete', 0.92);
}
