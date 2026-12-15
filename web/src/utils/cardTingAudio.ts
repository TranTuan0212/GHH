/**
 * Tổng hợp âm thanh chuông "Ting" đơn & "Ting-Ting" hoàn tất ván bằng Web Audio API
 * kết hợp pool HTML5 <audio> PCM16 WAV trong RAM cho iPad/iPhone Safari (WebKit):
 *  - Ting đơn (85ms): A6 (1760Hz) + A7 (3520Hz), attack 0.8ms, decay exp(-t/0.025)
 *  - Ting-Ting đôi (190ms): C6+C7 (0ms) -> E6+G6 (70ms) đi lên tươi sáng
 *
 * Tối ưu cho cả Desktop lẫn iPadOS/iOS Safari:
 *  - Desktop: AudioContext({ latencyHint: 'interactive' }) + keep-alive siêu êm (-120dB)
 *    giữ đường tiếng WASAPI/Bluetooth luôn thức để tiếng Ting kêu ở 0ms.
 *  - iPad/iPhone (kể cả iPadOS báo MacIntel + maxTouchPoints > 1):
 *    + Bắt đúng cử chỉ kích hoạt chuẩn WebKit (touchend, pointerup, click, keydown).
 *    + Đặt navigator.audioSession.type = 'playback' (iPadOS 16.4+/17+) để phát qua loa
 *      kể cả khi bật Chuông Im Lặng ở Control Center.
 *    + Pool HTML5 <audio> WAV trong RAM (3 kênh Ting đơn + 1 kênh Ting-Ting) được mở khóa
 *      trong cử chỉ chạm đầu tiên: xuyên Chuông Im Lặng trên mọi đời iPadOS 14-18 & Chrome iPad,
 *      đồng thời dự phòng tức thì khi WebKit tạm chuyển AudioContext sang suspended/interrupted.
 *    + Không chạy vòng lặp keep-alive trên iPad/iPhone để tránh xung đột với WebRTC <video>.
 */

const WAV_SAMPLE_RATE = 44100;
const SINGLE_POOL_SIZE = 3;

interface HtmlAudioSlot {
  el: HTMLAudioElement;
  blessed: boolean;
  playToken: number;
  lastUsedAt: number;
}

let audioCtx: AudioContext | null = null;
let singleTingBuffer: AudioBuffer | null = null;
let roundCompleteBuffer: AudioBuffer | null = null;
let keepAliveBuffer: AudioBuffer | null = null;
let keepAliveSource: AudioBufferSourceNode | null = null;
let keepAliveDesired = true;
let autoUnlockInstalled = false;

let nextSingleStartTime = 0;
let nextHtmlSingleAt = 0;
let lastCompletePlayedAt = 0;

let singleWavDataUri: string | null = null;
let completeWavDataUri: string | null = null;
let singleAudioPool: HtmlAudioSlot[] = [];
let completeAudioSlot: HtmlAudioSlot | null = null;
let singlePoolCursor = 0;
let hasPlaybackAudioSession = false;

let cachedAppleTouch: boolean | null = null;
let lastNotifiedUnlocked = false;
let lastUnlockedTransitionAt = 0;
const unlockListeners = new Set<(unlocked: boolean) => void>();

/** Nhận diện chính xác iPad/iPhone (kể cả iPadOS 13+ Safari giả dạng MacIntel). */
export function isAppleTouchDevice(): boolean {
  if (cachedAppleTouch !== null) return cachedAppleTouch;
  if (typeof navigator === 'undefined') {
    cachedAppleTouch = false;
    return false;
  }
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/i.test(ua)) {
    cachedAppleTouch = true;
    return true;
  }
  const isIpadOsDesktopUa =
    navigator.platform === 'MacIntel' &&
    typeof navigator.maxTouchPoints === 'number' &&
    navigator.maxTouchPoints > 1;
  cachedAppleTouch = isIpadOsDesktopUa;
  return cachedAppleTouch;
}

function ensurePlaybackAudioSession(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as unknown as { audioSession?: { type: string } };
  if (!nav.audioSession) {
    hasPlaybackAudioSession = false;
    return false;
  }
  try {
    if (nav.audioSession.type !== 'playback') {
      nav.audioSession.type = 'playback';
    }
    hasPlaybackAudioSession = true;
    return true;
  } catch {
    hasPlaybackAudioSession = false;
    return false;
  }
}

function fillSingleTingSamples(data: Float32Array, sampleRate: number): void {
  const count = data.length;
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
}

function fillRoundCompleteSamples(mix: Float32Array, sampleRate: number): void {
  const count = mix.length;
  mix.fill(0);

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
}

function encodeMonoWavDataUri(samples: Float32Array, sampleRate: number): string {
  const numSamples = samples.length;
  const dataBytes = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, 1, true); // NumChannels = 1 (Mono)
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // ByteRate
  view.setUint16(32, 2, true); // BlockAlign
  view.setUint16(34, 16, true); // BitsPerSample
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), true);
    offset += 2;
  }

  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, Array.from(slice));
  }
  return `data:audio/wav;base64,${btoa(binary)}`;
}

function createAudioElement(dataUri: string): HTMLAudioElement {
  const el = new Audio(dataUri);
  el.preload = 'auto';
  el.volume = 0.92;
  el.setAttribute('playsinline', '');
  el.setAttribute('webkit-playsinline', '');
  (el as unknown as { playsInline?: boolean }).playsInline = true;
  try {
    el.load();
  } catch {}
  return el;
}

function ensureHtmlAudioPool(): void {
  if (typeof window === 'undefined' || typeof Audio === 'undefined') return;
  if (!singleWavDataUri) {
    const singleSamples = new Float32Array(Math.max(1, Math.floor(WAV_SAMPLE_RATE * 0.085)));
    fillSingleTingSamples(singleSamples, WAV_SAMPLE_RATE);
    singleWavDataUri = encodeMonoWavDataUri(singleSamples, WAV_SAMPLE_RATE);
  }
  if (!completeWavDataUri) {
    const completeSamples = new Float32Array(Math.max(1, Math.floor(WAV_SAMPLE_RATE * 0.19)));
    fillRoundCompleteSamples(completeSamples, WAV_SAMPLE_RATE);
    completeWavDataUri = encodeMonoWavDataUri(completeSamples, WAV_SAMPLE_RATE);
  }
  if (singleAudioPool.length === 0 && singleWavDataUri) {
    for (let i = 0; i < SINGLE_POOL_SIZE; i++) {
      singleAudioPool.push({
        el: createAudioElement(singleWavDataUri),
        blessed: false,
        playToken: 0,
        lastUsedAt: 0
      });
    }
  }
  if (!completeAudioSlot && completeWavDataUri) {
    completeAudioSlot = {
      el: createAudioElement(completeWavDataUri),
      blessed: false,
      playToken: 0,
      lastUsedAt: 0
    };
  }
}

function hasBlessedHtmlAudio(): boolean {
  return singleAudioPool.some((s) => s.blessed) || Boolean(completeAudioSlot?.blessed);
}

/** Kiểm tra xem trình duyệt (đặc biệt là iPad Safari) đã mở khóa phát tiếng Ting chưa. */
export function isCardTingAudioUnlocked(): boolean {
  const webAudioRunning = Boolean(audioCtx && audioCtx.state === 'running');
  if (isAppleTouchDevice()) {
    return webAudioRunning || hasBlessedHtmlAudio();
  }
  return webAudioRunning;
}

/** Cho biết trạng thái mở khóa vừa chuyển từ khóa -> mở trong khoảng ms gần đây (chống toggle nhầm). */
export function wasCardTingJustUnlocked(withinMs = 450): boolean {
  return lastUnlockedTransitionAt > 0 && performance.now() - lastUnlockedTransitionAt < withinMs;
}

function notifyUnlockListeners(): void {
  const unlocked = isCardTingAudioUnlocked();
  if (unlocked && !lastNotifiedUnlocked) {
    lastUnlockedTransitionAt = performance.now();
  }
  if (unlocked === lastNotifiedUnlocked) return;
  lastNotifiedUnlocked = unlocked;
  unlockListeners.forEach((fn) => {
    try {
      fn(unlocked);
    } catch {}
  });
}

export function subscribeCardTingUnlockState(listener: (unlocked: boolean) => void): () => void {
  unlockListeners.add(listener);
  try {
    listener(isCardTingAudioUnlocked());
  } catch {}
  return () => {
    unlockListeners.delete(listener);
  };
}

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
        if (!isAppleTouchDevice() && keepAliveDesired && !document.hidden) {
          startKeepAlive(audioCtx);
        }
      } else {
        stopKeepAlive();
      }
      notifyUnlockListeners();
    };
    return audioCtx;
  } catch {
    return null;
  }
}

function buildSingleTingBuffer(ctx: AudioContext): AudioBuffer {
  const sampleRate = ctx.sampleRate || 44100;
  const count = Math.max(1, Math.floor(sampleRate * 0.085));
  const buffer = ctx.createBuffer(1, count, sampleRate);
  fillSingleTingSamples(buffer.getChannelData(0), sampleRate);
  return buffer;
}

function buildRoundCompleteBuffer(ctx: AudioContext): AudioBuffer {
  const sampleRate = ctx.sampleRate || 44100;
  const count = Math.max(1, Math.floor(sampleRate * 0.19));
  const buffer = ctx.createBuffer(1, count, sampleRate);
  fillRoundCompleteSamples(buffer.getChannelData(0), sampleRate);
  return buffer;
}

function buildKeepAliveBuffer(ctx: AudioContext): AudioBuffer {
  const sampleRate = ctx.sampleRate || 44100;
  const count = Math.max(256, Math.floor(sampleRate * 0.5));
  const buffer = ctx.createBuffer(1, count, sampleRate);
  const data = buffer.getChannelData(0);
  // Mức -120dB (dưới ngưỡng lượng tử 16-bit 3e-5): hoàn toàn im lặng với tai người,
  // giữ driver WASAPI / Bluetooth Desktop luôn thức để tiếng Ting đầu kêu ở 0ms.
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
  if (!isAppleTouchDevice() && (!keepAliveBuffer || keepAliveBuffer.sampleRate !== ctx.sampleRate)) {
    keepAliveBuffer = buildKeepAliveBuffer(ctx);
  }
}

function startKeepAlive(ctx: AudioContext): void {
  // Trên iPad/iPhone không chạy vòng lặp keep-alive để tránh WebKit đánh dấu interrupted khi xem WebRTC <video>
  if (isAppleTouchDevice()) return;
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

function blessSlotSilently(slot: HtmlAudioSlot): void {
  if (slot.blessed) return;
  const now = performance.now();
  if (slot.lastUsedAt > 0 && now - slot.lastUsedAt < 400) return;
  const token = ++slot.playToken;
  try {
    slot.el.muted = true;
    slot.el.volume = 0;
    try {
      slot.el.currentTime = 0;
    } catch {}
    const p = slot.el.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        slot.blessed = true;
        // Chỉ pause & reset nếu slot chưa bị playCardTing() giành phát âm thanh thật ngay sau đó
        if (slot.playToken === token) {
          try {
            slot.el.pause();
            slot.el.currentTime = 0;
          } catch {}
          slot.el.muted = false;
          slot.el.volume = 0.92;
        }
        notifyUnlockListeners();
      }).catch(() => {
        if (slot.playToken === token) {
          slot.el.muted = false;
          slot.el.volume = 0.92;
        }
      });
    } else {
      slot.blessed = true;
      if (slot.playToken === token) {
        try {
          slot.el.pause();
          slot.el.currentTime = 0;
        } catch {}
        slot.el.muted = false;
        slot.el.volume = 0.92;
      }
      notifyUnlockListeners();
    }
  } catch {
    if (slot.playToken === token) {
      slot.el.muted = false;
      slot.el.volume = 0.92;
    }
  }
}

function blessHtmlAudioPool(skipFirstSingle = false): void {
  ensureHtmlAudioPool();
  for (let i = 0; i < singleAudioPool.length; i++) {
    if (skipFirstSingle && i === 0) continue;
    blessSlotSilently(singleAudioPool[i]);
  }
  if (completeAudioSlot) {
    blessSlotSilently(completeAudioSlot);
  }
}

/** Bật/tắt kênh giữ ấm âm thanh theo nút Ting (tắt khi người dùng bấm Tắt ting). */
export function setCardTingKeepAlive(enabled: boolean): void {
  keepAliveDesired = enabled;
  if (!enabled) {
    stopKeepAlive();
    return;
  }
  if (
    !isAppleTouchDevice() &&
    audioCtx &&
    audioCtx.state === 'running' &&
    (typeof document === 'undefined' || !document.hidden)
  ) {
    startKeepAlive(audioCtx);
  }
}

export interface UnlockCardTingOptions {
  /** Bỏ qua mở khóa câm slot đầu khi ngay sau đó sẽ phát tiếng Ting thử trực tiếp. */
  skipFirstSingleBless?: boolean;
  /** Chỉ gọi resume AudioContext (tránh gọi <audio>.play() trong touchstart bị WebKit từ chối). */
  webAudioOnly?: boolean;
}

/** Mở khóa AudioContext & pool HTML5 <audio> trong tương tác chạm (chuẩn WebKit iPadOS/Chrome). */
export function unlockCardTingAudio(options?: UnlockCardTingOptions): void {
  ensurePlaybackAudioSession();

  const ctx = getAudioContext();
  if (ctx) {
    ensureBuffers(ctx);
    if (ctx.state !== 'running') {
      ctx
        .resume()
        .then(() => {
          if (!isAppleTouchDevice() && keepAliveDesired && !document.hidden) {
            startKeepAlive(ctx);
          }
          notifyUnlockListeners();
        })
        .catch(() => {});
    } else if (!isAppleTouchDevice() && keepAliveDesired && !document.hidden) {
      startKeepAlive(ctx);
    }
    try {
      // Phát 1 sample câm để mở khóa hẳn AudioContext trên iOS/iPadOS Safari
      const silent = ctx.createBuffer(1, 1, ctx.sampleRate || 44100);
      const src = ctx.createBufferSource();
      src.buffer = silent;
      src.connect(ctx.destination);
      src.start(0);
    } catch {}
  }

  if (!options?.webAudioOnly && isAppleTouchDevice()) {
    blessHtmlAudioPool(Boolean(options?.skipFirstSingleBless));
  }

  notifyUnlockListeners();
}

/**
 * Tự động mở khóa và tự phục hồi âm thanh khi chạm màn hình / đổi tab / bật Fullscreen video.
 * Gắn đủ touchend + pointerup + click theo chuẩn user activation của iPadOS/iOS Safari.
 */
export function installCardTingAutoUnlock(): () => void {
  if (typeof window === 'undefined' || autoUnlockInstalled) {
    return () => {};
  }
  autoUnlockInstalled = true;

  if (isAppleTouchDevice()) {
    ensurePlaybackAudioSession();
    ensureHtmlAudioPool();
  }

  const isTargetTingToggle = (ev: Event): boolean => {
    const target = ev.target as HTMLElement | null;
    return Boolean(target && typeof target.closest === 'function' && target.closest('[data-ting-toggle="true"]'));
  };

  // Trên iPadOS Safari, touchend / pointerup / click là cử chỉ kích hoạt hợp lệ để mở khóa AudioContext & <audio>
  const handleActivationGesture = (ev: Event) => {
    // Nếu người dùng đang bấm chính nút Bật Ting / Ting, để onClick của nút tự mở khóa + phát thử đồng bộ
    if (isTargetTingToggle(ev)) return;

    const alreadyUnlocked = isCardTingAudioUnlocked();
    if (alreadyUnlocked) {
      if (!isAppleTouchDevice() && audioCtx && audioCtx.state === 'running') {
        if (keepAliveDesired && !keepAliveSource && !document.hidden) {
          startKeepAlive(audioCtx);
        }
      }
      // Nếu trên iPad vẫn còn slot <audio> chưa được bless thì bless nốt
      if (isAppleTouchDevice() && (!completeAudioSlot?.blessed || singleAudioPool.some((s) => !s.blessed))) {
        blessHtmlAudioPool(false);
      }
      if (audioCtx && audioCtx.state !== 'running') {
        audioCtx.resume().then(notifyUnlockListeners).catch(() => {});
      }
      return;
    }

    unlockCardTingAudio();
  };

  // Giữ pointerdown/touchstart chỉ cho Web Audio (nhanh trên Desktop, không gây lỗi thừa cho <audio> trên iOS)
  const handleEarlyPointer = (ev: Event) => {
    if (isTargetTingToggle(ev)) return;
    if (isAppleTouchDevice()) return;
    if (audioCtx && audioCtx.state === 'running') {
      if (keepAliveDesired && !keepAliveSource && !document.hidden) {
        startKeepAlive(audioCtx);
      }
      return;
    }
    unlockCardTingAudio({ webAudioOnly: true });
  };

  const handleVisibility = () => {
    if (document.hidden) {
      stopKeepAlive();
    } else {
      ensurePlaybackAudioSession();
      if (audioCtx) {
        if (audioCtx.state !== 'running') {
          audioCtx
            .resume()
            .then(() => {
              if (!isAppleTouchDevice() && keepAliveDesired && !document.hidden && audioCtx) {
                startKeepAlive(audioCtx);
              }
              notifyUnlockListeners();
            })
            .catch(() => {});
        } else if (!isAppleTouchDevice() && keepAliveDesired) {
          startKeepAlive(audioCtx);
        }
      }
      notifyUnlockListeners();
    }
  };

  const handleFullscreen = () => {
    ensurePlaybackAudioSession();
    if (audioCtx && audioCtx.state !== 'running') {
      audioCtx.resume().then(notifyUnlockListeners).catch(() => {});
    }
  };

  window.addEventListener('touchend', handleActivationGesture, { capture: true, passive: true });
  window.addEventListener('pointerup', handleActivationGesture, { capture: true, passive: true });
  window.addEventListener('click', handleActivationGesture, { capture: true, passive: true });
  window.addEventListener('keydown', handleActivationGesture, { capture: true, passive: true });
  window.addEventListener('pointerdown', handleEarlyPointer, { capture: true, passive: true });
  document.addEventListener('visibilitychange', handleVisibility);
  document.addEventListener('fullscreenchange', handleFullscreen);
  document.addEventListener('webkitfullscreenchange', handleFullscreen as EventListener);

  return () => {
    window.removeEventListener('touchend', handleActivationGesture, true);
    window.removeEventListener('pointerup', handleActivationGesture, true);
    window.removeEventListener('click', handleActivationGesture, true);
    window.removeEventListener('keydown', handleActivationGesture, true);
    window.removeEventListener('pointerdown', handleEarlyPointer, true);
    document.removeEventListener('visibilitychange', handleVisibility);
    document.removeEventListener('fullscreenchange', handleFullscreen);
    document.removeEventListener('webkitfullscreenchange', handleFullscreen as EventListener);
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

function fireSingleSlotNow(slot: HtmlAudioSlot): boolean {
  try {
    slot.playToken++;
    slot.lastUsedAt = performance.now();
    slot.el.muted = false;
    slot.el.volume = 0.92;
    try {
      slot.el.currentTime = 0;
    } catch {}
    const p = slot.el.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        slot.blessed = true;
        notifyUnlockListeners();
      }).catch((err: unknown) => {
        const name = (err as { name?: string } | null)?.name || '';
        if (name === 'NotAllowedError') {
          slot.blessed = false;
          notifyUnlockListeners();
        }
      });
    } else {
      slot.blessed = true;
      notifyUnlockListeners();
    }
    return true;
  } catch {
    return false;
  }
}

function pickSingleSlot(preferFirst: boolean): HtmlAudioSlot | null {
  ensureHtmlAudioPool();
  if (singleAudioPool.length === 0) return null;
  if (preferFirst) {
    singlePoolCursor = 1 % singleAudioPool.length;
    return singleAudioPool[0];
  }
  for (let offset = 0; offset < singleAudioPool.length; offset++) {
    const idx = (singlePoolCursor + offset) % singleAudioPool.length;
    if (singleAudioPool[idx].blessed) {
      singlePoolCursor = (idx + 1) % singleAudioPool.length;
      return singleAudioPool[idx];
    }
  }
  const slot = singleAudioPool[singlePoolCursor % singleAudioPool.length];
  singlePoolCursor = (singlePoolCursor + 1) % singleAudioPool.length;
  return slot;
}

function playSingleHtmlAudio(forceImmediate: boolean): boolean {
  ensureHtmlAudioPool();
  if (singleAudioPool.length === 0) return false;

  if (forceImmediate) {
    const slot = pickSingleSlot(true);
    if (!slot) return false;
    nextHtmlSingleAt = performance.now() + 72;
    return fireSingleSlotNow(slot);
  }

  const now = performance.now();
  if (nextHtmlSingleAt < now) {
    nextHtmlSingleAt = now;
  }
  const delayMs = nextHtmlSingleAt - now;
  // Chống tích tụ hàng đợi quá dài (tối đa 3 tiếng = ~216ms)
  if (delayMs > 220) {
    return true;
  }
  nextHtmlSingleAt += 72;

  if (delayMs <= 4) {
    const slot = pickSingleSlot(false);
    return slot ? fireSingleSlotNow(slot) : false;
  }

  window.setTimeout(() => {
    const slot = pickSingleSlot(false);
    if (slot) fireSingleSlotNow(slot);
  }, Math.round(delayMs));
  return true;
}

function playCompleteHtmlAudio(): boolean {
  ensureHtmlAudioPool();
  const slot = completeAudioSlot;
  if (!slot) return false;
  try {
    slot.playToken++;
    slot.lastUsedAt = performance.now();
    slot.el.muted = false;
    slot.el.volume = 0.94;
    try {
      slot.el.currentTime = 0;
    } catch {}
    const p = slot.el.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        slot.blessed = true;
        notifyUnlockListeners();
      }).catch((err: unknown) => {
        const name = (err as { name?: string } | null)?.name || '';
        if (name === 'NotAllowedError') {
          slot.blessed = false;
          notifyUnlockListeners();
        }
      });
    } else {
      slot.blessed = true;
      notifyUnlockListeners();
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Phát 1 tiếng "Ting" sắc gọn tức thì ngay khi hiện số.
 * - `forceImmediate = true`: dùng khi người dùng vừa bấm nút Bật Ting (phát đồng bộ trong cử chỉ click).
 * - Nếu nhiều số về dồn trong cùng 1 nhịp (< 72ms), tự xếp cách nhau 72ms (tối đa 3 nhịp)
 *   để mỗi số hiện ra đều có tiếng Ting tách bạch, không bị nuốt âm.
 */
export function playCardTing(forceImmediate = false): void {
  ensurePlaybackAudioSession();

  const appleTouch = isAppleTouchDevice();
  const ctx = getAudioContext();

  // Trên iPadOS 14-16 hoặc Chrome/WKWebView iPad (không có navigator.audioSession):
  // ưu tiên pool HTML5 <audio> WAV để vượt Chuông Im Lặng iPadOS; hoặc khi gọi forceImmediate
  // lúc AudioContext chưa chạy để phát đồng bộ ngay trong cử chỉ chạm.
  const preferHtmlOnApple =
    appleTouch &&
    (!hasPlaybackAudioSession || !ctx || ctx.state !== 'running');

  if (preferHtmlOnApple) {
    const played = playSingleHtmlAudio(forceImmediate);
    if (ctx && ctx.state !== 'running') {
      ctx.resume().then(notifyUnlockListeners).catch(() => {});
    }
    if (played) return;
  }

  if (!ctx) return;
  ensureBuffers(ctx);
  const buffer = singleTingBuffer;
  if (!buffer) return;

  const fireWebAudio = () => {
    const now = ctx.currentTime;
    if (forceImmediate) {
      nextSingleStartTime = now + 0.072;
      scheduleBuffer(ctx, buffer, 0.92, now);
      return;
    }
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
    ctx
      .resume()
      .then(() => {
        notifyUnlockListeners();
        fireWebAudio();
      })
      .catch(() => {
        if (appleTouch) {
          playSingleHtmlAudio(forceImmediate);
        }
      });
  } else {
    fireWebAudio();
  }
}

/** Phát tiếng "Ting-Ting" đi lên khi ra bảng kết quả Top 3 (khớp App iPhone). */
export function playRoundCompleteTing(): void {
  const nowPerf = performance.now();
  if (lastCompletePlayedAt > 0 && nowPerf - lastCompletePlayedAt < 350) return;
  lastCompletePlayedAt = nowPerf;

  ensurePlaybackAudioSession();

  const appleTouch = isAppleTouchDevice();
  const ctx = getAudioContext();

  const preferHtmlOnApple =
    appleTouch &&
    (!hasPlaybackAudioSession || !ctx || ctx.state !== 'running');

  if (preferHtmlOnApple) {
    const delayMs = Math.max(0, Math.min(85, nextHtmlSingleAt - performance.now()));
    if (delayMs <= 4) {
      if (playCompleteHtmlAudio()) {
        if (ctx && ctx.state !== 'running') {
          ctx.resume().then(notifyUnlockListeners).catch(() => {});
        }
        return;
      }
    } else {
      window.setTimeout(() => {
        playCompleteHtmlAudio();
      }, Math.round(delayMs));
      if (ctx && ctx.state !== 'running') {
        ctx.resume().then(notifyUnlockListeners).catch(() => {});
      }
      return;
    }
  }

  if (!ctx) return;
  ensureBuffers(ctx);
  const buffer = roundCompleteBuffer;
  if (!buffer) return;

  const fireWebAudio = () => {
    const now = ctx.currentTime;
    // Nếu vừa phát tiếng Ting đơn của lá cuối, nối tiếp mượt sau ~72ms thay vì đè lên nhau
    const startAt = Math.max(now, Math.min(nextSingleStartTime, now + 0.085));
    scheduleBuffer(ctx, buffer, 0.94, startAt);
  };

  if (ctx.state !== 'running') {
    ctx
      .resume()
      .then(() => {
        notifyUnlockListeners();
        fireWebAudio();
      })
      .catch(() => {
        if (appleTouch) {
          playCompleteHtmlAudio();
        }
      });
  } else {
    fireWebAudio();
  }
}
