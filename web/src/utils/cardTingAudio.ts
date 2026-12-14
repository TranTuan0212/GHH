/**
 * Tổng hợp âm thanh chuông "Ting" đơn & "Ting-Ting" hoàn tất ván bằng Web Audio API,
 * khớp tần số với VoiceFeedbackAudioService.swift trên App iPhone:
 *  - Ting đơn (85ms): A6 (1760Hz) + A7 (3520Hz), attack 0.8ms, decay exp(-t/0.025)
 *  - Ting-Ting đôi (190ms): C6+C7 (0ms) -> E6+G6 (70ms) đi lên tươi sáng
 *
 * Tối ưu độ trễ 0ms ("hiện số là ting liền"):
 *  - AudioContext({ latencyHint: 'interactive' }) + kênh keep-alive siêu êm (-120dB)
 *    giữ đường tiếng OS/Bluetooth luôn ấm, không bị trễ đánh thức 50-200ms hay cụt tiếng ting đầu.
 *  - Tự phục hồi AudioContext nếu Safari/Chrome tạm ngủ (đổi tab, bật Fullscreen video).
 *  - Xếp lịch chính xác theo ctx.currentTime (cách 72ms nếu 2-3 số về cùng nhịp, tối đa 3 nhịp)
 *    để KHÔNG BAO GIỜ nuốt mất tiếng ting của lá thứ 2/3 khi đọc nhanh.
 */

let audioCtx: AudioContext | null = null;
let singleTingBuffer: AudioBuffer | null = null;
let roundCompleteBuffer: AudioBuffer | null = null;
let keepAliveBuffer: AudioBuffer | null = null;
let keepAliveSource: AudioBufferSourceNode | null = null;
let keepAliveDesired = true;
let autoUnlockInstalled = false;
let nextSingleStartTime = 0;
let lastCompletePlayedAt = 0;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (audioCtx) return audioCtx;
  const Ctx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;
  try {
    try {
      audioCtx = new Ctx({ latencyHint: 'interactive' });
    } catch {
      audioCtx = new Ctx();
    }
    audioCtx.onstatechange = () => {
      if (audioCtx && audioCtx.state === 'running') {
        if (keepAliveDesired && !document.hidden) {
          startKeepAlive(audioCtx);
        }
      } else {
        stopKeepAlive();
      }
    };
    return audioCtx;
  } catch {
    return null;
  }
}

function buildSingleTingBuffer(ctx: AudioContext): AudioBuffer {
  const sampleRate = ctx.sampleRate || 44100;
  const duration = 0.085; // 85ms: mở tức thì 0.8ms, thân chuông sáng rõ, gọn khi đọc nhanh
  const count = Math.max(1, Math.floor(sampleRate * duration));
  const buffer = ctx.createBuffer(1, count, sampleRate);
  const data = buffer.getChannelData(0);

  const f1 = 1760.0; // A6
  const f2 = 3520.0; // A7
  const attackSamples = Math.max(1, Math.floor(sampleRate * 0.0008));
  const fadeOutStart = count - Math.max(1, Math.floor(sampleRate * 0.006));

  for (let i = 0; i < count; i++) {
    const t = i / sampleRate;
    let env = Math.exp(-t / 0.025);
    if (i < attackSamples) {
      env *= i / attackSamples;
    } else if (i > fadeOutStart) {
      env *= (count - i) / Math.max(1, count - fadeOutStart);
    }
    const wave = 0.74 * Math.sin(2.0 * Math.PI * f1 * t) + 0.24 * Math.sin(2.0 * Math.PI * f2 * t);
    data[i] = Math.max(-1.0, Math.min(1.0, wave * env * 0.90));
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
    const attack = Math.max(1, Math.floor(0.0012 * sampleRate));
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
      const s =
        (0.72 * Math.sin(2.0 * Math.PI * freqA * t) + 0.28 * Math.sin(2.0 * Math.PI * freqB * t)) *
        env *
        amp;
      mix[idx] += s;
    }
  };

  // Nhịp 1: C6 (1046.5Hz) + C7 (2093Hz)
  addBellNote(0.0, 0.075, 1046.5, 2093.0, 0.76, 0.022);
  // Nhịp 2: E6 (1318.5Hz) + G6 (1568Hz) đi lên tươi sáng
  addBellNote(0.07, 0.115, 1318.5, 1568.0, 0.88, 0.032);

  for (let i = 0; i < count; i++) {
    mix[i] = Math.max(-1.0, Math.min(1.0, mix[i]));
  }
  return buffer;
}

function buildKeepAliveBuffer(ctx: AudioContext): AudioBuffer {
  const sampleRate = ctx.sampleRate || 44100;
  const count = Math.max(256, Math.floor(sampleRate * 0.5));
  const buffer = ctx.createBuffer(1, count, sampleRate);
  const data = buffer.getChannelData(0);
  // Mức -120dB (dưới cả ngưỡng lượng tử 16-bit 3e-5): hoàn toàn im lặng với tai người,
  // nhưng giữ driver WASAPI / CoreAudio / Bluetooth luôn thức để tiếng Ting đầu kêu ở 0ms.
  for (let i = 0; i < count; i++) {
    data[i] = (i & 1) === 0 ? 1e-6 : -1e-6;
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
  if (!keepAliveBuffer || keepAliveBuffer.sampleRate !== ctx.sampleRate) {
    keepAliveBuffer = buildKeepAliveBuffer(ctx);
  }
}

function startKeepAlive(ctx: AudioContext): void {
  if (keepAliveSource || ctx.state !== 'running') return;
  try {
    ensureBuffers(ctx);
    if (!keepAliveBuffer) return;
    const src = ctx.createBufferSource();
    src.buffer = keepAliveBuffer;
    src.loop = true;
    src.connect(ctx.destination);
    src.start(0);
    keepAliveSource = src;
  } catch {}
}

function stopKeepAlive(): void {
  if (!keepAliveSource) return;
  try {
    keepAliveSource.stop();
  } catch {}
  try {
    keepAliveSource.disconnect();
  } catch {}
  keepAliveSource = null;
}

/** Bật/tắt kênh giữ ấm âm thanh theo nút Ting (tắt khi người dùng bấm Tắt ting). */
export function setCardTingKeepAlive(enabled: boolean): void {
  keepAliveDesired = enabled;
  if (!enabled) {
    stopKeepAlive();
    return;
  }
  if (audioCtx && audioCtx.state === 'running' && (typeof document === 'undefined' || !document.hidden)) {
    startKeepAlive(audioCtx);
  }
}

/** Mở khóa AudioContext sau tương tác (đáp ứng luật Autoplay của Chrome/Safari). */
export function unlockCardTingAudio(): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  ensureBuffers(ctx);
  if (ctx.state !== 'running') {
    ctx
      .resume()
      .then(() => {
        if (keepAliveDesired && !document.hidden) {
          startKeepAlive(ctx);
        }
      })
      .catch(() => {});
  } else if (keepAliveDesired && !document.hidden) {
    startKeepAlive(ctx);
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

/**
 * Tự động mở khóa và tự phục hồi Web Audio khi đổi tab / bật Fullscreen video /
 * chạm lại màn hình (không tháo listener vĩnh viễn để Safari không bao giờ bị ngủ chết).
 */
export function installCardTingAutoUnlock(): () => void {
  if (typeof window === 'undefined' || autoUnlockInstalled) {
    return () => {};
  }
  autoUnlockInstalled = true;

  const handleGesture = () => {
    if (audioCtx && audioCtx.state === 'running') {
      if (keepAliveDesired && !keepAliveSource && !document.hidden) {
        startKeepAlive(audioCtx);
      }
      return;
    }
    unlockCardTingAudio();
  };

  const handleVisibility = () => {
    if (document.hidden) {
      stopKeepAlive();
    } else if (audioCtx) {
      if (audioCtx.state !== 'running') {
        audioCtx
          .resume()
          .then(() => {
            if (keepAliveDesired && !document.hidden && audioCtx) {
              startKeepAlive(audioCtx);
            }
          })
          .catch(() => {});
      } else if (keepAliveDesired) {
        startKeepAlive(audioCtx);
      }
    }
  };

  const handleFullscreen = () => {
    if (audioCtx && audioCtx.state !== 'running') {
      audioCtx.resume().catch(() => {});
    }
  };

  window.addEventListener('pointerdown', handleGesture, { capture: true, passive: true });
  window.addEventListener('touchstart', handleGesture, { capture: true, passive: true });
  window.addEventListener('keydown', handleGesture, { capture: true, passive: true });
  document.addEventListener('visibilitychange', handleVisibility);
  document.addEventListener('fullscreenchange', handleFullscreen);

  return () => {
    window.removeEventListener('pointerdown', handleGesture, true);
    window.removeEventListener('touchstart', handleGesture, true);
    window.removeEventListener('keydown', handleGesture, true);
    document.removeEventListener('visibilitychange', handleVisibility);
    document.removeEventListener('fullscreenchange', handleFullscreen);
    stopKeepAlive();
    autoUnlockInstalled = false;
  };
}

function scheduleBuffer(
  ctx: AudioContext,
  buffer: AudioBuffer,
  volume: number,
  startAt: number
): void {
  try {
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.value = volume;
    src.connect(gain);
    gain.connect(ctx.destination);
    src.start(startAt);
  } catch {}
}

/**
 * Phát 1 tiếng "Ting" sắc gọn tức thì (0ms) ngay khi hiện số.
 * Nếu nhiều số về dồn trong cùng 1 nhịp (< 72ms), tự xếp cách nhau 72ms (tối đa 3 nhịp)
 * để mỗi số hiện ra đều có tiếng Ting tách bạch, không bị nuốt âm.
 */
export function playCardTing(): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  ensureBuffers(ctx);
  const buffer = singleTingBuffer;
  if (!buffer) return;

  const fire = () => {
    const now = ctx.currentTime;
    if (nextSingleStartTime < now) {
      nextSingleStartTime = now;
    }
    // Chống tích tụ hàng đợi quá dài nếu có burst bất thường (tối đa 3 tiếng = ~216ms)
    if (nextSingleStartTime - now > 0.22) {
      return;
    }
    const startAt = nextSingleStartTime;
    nextSingleStartTime = startAt + 0.072;
    scheduleBuffer(ctx, buffer, 0.92, startAt);
  };

  if (ctx.state !== 'running') {
    ctx.resume().then(fire).catch(() => {});
  } else {
    fire();
  }
}

/** Phát tiếng "Ting-Ting" đi lên khi ra bảng kết quả Top 3 (khớp App iPhone). */
export function playRoundCompleteTing(): void {
  const nowPerf = performance.now();
  if (nowPerf - lastCompletePlayedAt < 350) return;
  lastCompletePlayedAt = nowPerf;

  const ctx = getAudioContext();
  if (!ctx) return;
  ensureBuffers(ctx);
  const buffer = roundCompleteBuffer;
  if (!buffer) return;

  const fire = () => {
    const now = ctx.currentTime;
    // Nếu vừa phát tiếng Ting đơn của lá cuối, nối tiếp mượt sau ~72ms thay vì đè lên nhau
    const startAt = Math.max(now, Math.min(nextSingleStartTime, now + 0.085));
    scheduleBuffer(ctx, buffer, 0.94, startAt);
  };

  if (ctx.state !== 'running') {
    ctx.resume().then(fire).catch(() => {});
  } else {
    fire();
  }
}
