import React, { useEffect, useRef, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import Hls from 'hls.js';
import { Socket } from 'socket.io-client';
import {
  Play,
  Pause,
  RotateCcw,
  Gauge,
  Volume2,
  VolumeX,
  Radio,
  ChevronRight,
  ChevronLeft,
  Camera,
  CheckCircle2,
  Copy,
  Check,
  RotateCw,
  FlipHorizontal,
  Type,
  Plus,
  Trash2,
  X,
  Maximize,
  Minimize,
  ArrowLeftRight,
  Move,
  ZoomIn,
  Sun,
  Sparkles,
  Settings,
  RefreshCw,
  Calculator,
  Crosshair,
  Layers,
  Pin
} from 'lucide-react';
import { StreamSession, AiCapturePayload, AiFilmstripFrame, LiveRoundResultPayload, VoiceMicStatusPayload } from '../types';
import { LiveFloatingKeypad } from './LiveFloatingKeypad';
import { LiveTop3Overlay } from './LiveTop3Overlay';

export interface TextOverlay {
  id: string;
  text: string;
  x: number;
  y: number;
  color: string;
  fontSize: number;
  bgColor?: string;
}

/**
 * LivePlayer chạy hoàn toàn bằng HLS playlist do server (NMS + FFmpeg) sinh ra.
 *
 * Nguyên tắc "đơn vị lưu trữ là segment video đã nén":
 * - KHÔNG còn ring buffer ImageBitmap trong RAM.
 * - KHÔNG còn WebSocket nhận JPEG rời từng frame.
 * - Toàn bộ video (cả live edge lẫn DVR window) đều nằm trong .ts + .m3u8 do server slice.
 * - Tua lại / slow-motion: chỉ cần gọi `video.currentTime = T` hoặc `video.playbackRate = r`,
 *   hls.js tự tìm segment chứa T, fetch .ts, decode bằng MSE, render lên <video>.
 * - Server không tốn CPU dựng lại từ frame rời, không có database ảnh.
 *
 * Phím Enter vẫn bật/tắt chế độ Live <-> Slow-Mo như cũ, nhưng logic đơn giản hơn nhiều vì
 * chỉ thao tác trên <video> thay vì tự dựng vòng lặp phát.
 */

interface FrozenTimeline {
  start: number;
  end: number;
}

function resolveServerUrl(serverUrlFromServer?: string): string {
  if (typeof window === 'undefined') return 'http://localhost:4000';
  const host = window.location.hostname;
  const protocol = window.location.protocol;

  if (host.includes('trycloudflare.com') || host.includes('ngrok') || protocol === 'https:') {
    return `https://${host}`;
  }

  if (host && host !== 'localhost' && host !== '127.0.0.1') {
    return `http://${host}:4000`;
  }

  if (serverUrlFromServer && !serverUrlFromServer.includes('localhost') && !serverUrlFromServer.includes('127.0.0.1')) {
    return serverUrlFromServer;
  }

  return 'http://localhost:4000';
}

const isMobileDevice = typeof navigator !== 'undefined' && (
  /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) ||
  (typeof (navigator as any).maxTouchPoints === 'number' && (navigator as any).maxTouchPoints > 2)
);

interface LivePlayerProps {
  stream: StreamSession | null;
  socket?: Socket | null;
  roomId?: string;
  roomName?: string;
  onFinishRound?: () => void;
  finishRoundTrigger?: number;
  onFullscreenChange?: (isFullscreen: boolean) => void;
  sniperEnabled?: boolean;
  onToggleSniper?: () => void;
  aiBusy?: boolean;
  onAiCapture?: (payload: AiCapturePayload) => void;
  isSplitView?: boolean;
  liveCards?: string[];
  roundResult?: LiveRoundResultPayload | null;
  voiceMicStatus?: VoiceMicStatusPayload | null;
  tingEnabled?: boolean;
  tingNeedsUnlock?: boolean;
  onToggleTing?: () => void;
}

export const LivePlayer: React.FC<LivePlayerProps> = ({
  stream,
  socket,
  roomId,
  roomName,
  onFinishRound,
  finishRoundTrigger,
  onFullscreenChange,
  sniperEnabled = false,
  onToggleSniper,
  aiBusy = false,
  onAiCapture,
  isSplitView = false,
  liveCards,
  roundResult = null,
  voiceMicStatus = null,
  tingEnabled = true,
  tingNeedsUnlock = false,
  onToggleTing,
}) => {
  const liveVideoRef = useRef<HTMLVideoElement | null>(null);
  const replayVideoRef = useRef<HTMLVideoElement | null>(null);
  const videoRef = replayVideoRef; // Tương thích ngược với các hàm tiện ích
  const videoContainerRef = useRef<HTMLDivElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const peerConnectionRef = useRef<RTCPeerConnection | null>(null);
  const [webrtcReconnectCount, setWebrtcReconnectCount] = useState<number>(0);
  const [replaySessionId, setReplaySessionId] = useState<number>(() => Date.now());
  const handleRoundFinishedRef = useRef<() => void>(() => {});
  const loadedStreamKeyRef = useRef<string | null>(null);
  const pendingReplayTimeRef = useRef<number | null>(null);
  const pendingReplayRatioRef = useRef<number | null>(null);
  const isDraggingSeekRef = useRef<boolean>(false);
  const isSeekingRef = useRef<boolean>(false);
  const pendingScrubTimeRef = useRef<number | null>(null);
  const scrubRafRef = useRef<number | null>(null);
  const seekingTimeoutRef = useRef<number | null>(null);
  const targetSeekTimeRef = useRef<number | null>(null);
  const pendingPlayAfterSeekRef = useRef<boolean>(false);
  const wasPlayingBeforeDragRef = useRef<boolean>(false);
  const isLiveRef = useRef<boolean>(true);
  const prefetchedSegmentsRef = useRef<Set<string>>(new Set());
  const lastLoadedFragSnRef = useRef<number>(-1);

  const [hasFrame, setHasFrame] = useState(false);
  const [hasLiveFrame, setHasLiveFrame] = useState(false);
  const [bufferedRanges, setBufferedRanges] = useState<Array<{ start: number; end: number }>>([]);
  // Tính năng: Hẹn giờ Slow-mo tự động khi HLS nạp tới mốc Live
  interface ScheduledSlow {
    targetTime: number;
    speed: number;
    scheduledAt: number;
    triggered?: boolean;
    lastNudgeAt?: number;
  }
  const [scheduledSlow, setScheduledSlow] = useState<ScheduledSlow | null>(null);
  const scheduledSlowRef = useRef<ScheduledSlow | null>(null);
  const switchToSlowAtTimeRef = useRef<(targetTime: number, speed: number) => void>(() => {});
  const [autoSlowSpeed, setAutoSlowSpeed] = useState<number>(0.25);

  // Tự động kích hoạt Slow-Mo tại mốc hẹn (nhanh ~0.4-1.0s như bản gốc, chống đen màn hình):
  // - KHÔNG pre-seek ngầm khi <video> Replay đang ẩn (tránh Chrome Windows bỏ qua paint frame GPU).
  // - KHÔNG gọi lặp hls.startLoad(pos) gây stopLoad() hủy ngang segment .ts đang tải.
  // - Khi mạng mượt: đợi có đệm phía trước (~0.4-0.9s) là tự bật Slow ngay.
  // - Khi mạng hơi chậm: tới 1.1s (nếu mốc đã vào RAM) hoặc 1.8s (nếu RAM đã có buffer) vẫn tự bật Slow,
  //   switchToSlowAtTime sẽ kẹp safeTime vào đúng dải video.buffered để 100% lên hình ngay không bao giờ đen!
  useEffect(() => {
    const timer = setInterval(() => {
      if (scheduledSlowRef.current && isLiveRef.current) {
        const sched = scheduledSlowRef.current;
        if (!sched.triggered) {
          const now = Date.now();
          const elapsedSec = (now - sched.scheduledAt) / 1000;
          const rv = replayVideoRef.current;
          const b = rv?.buffered;
          const jumpTime = Math.max(0, sched.targetTime - 0.1);
          let hasAnyBuffer = false;
          let targetReady = false;
          let targetReadyWithLead = false;
          if (b && b.length > 0) {
            const firstStart = b.start(0);
            const lastEnd = b.end(b.length - 1);
            hasAnyBuffer = lastEnd > firstStart + 0.05;
            for (let i = 0; i < b.length; i++) {
              if (b.start(i) <= jumpTime + 0.12 && b.end(i) >= jumpTime + 0.08) {
                targetReady = true;
              }
              if (b.start(i) <= jumpTime + 0.08 && b.end(i) >= jumpTime + 0.55) {
                targetReadyWithLead = true;
                break;
              }
            }
          }
          if (
            (elapsedSec >= 0.4 && targetReadyWithLead) ||
            (elapsedSec >= 1.1 && targetReady) ||
            (elapsedSec >= 1.8 && hasAnyBuffer) ||
            elapsedSec >= 3.5
          ) {
            console.log('[LivePlayer] 🎯 Tự động kích hoạt Slow tại mốc hẹn:', sched);
            sched.triggered = true;
            setScheduledSlow({ ...sched, triggered: true });
            switchToSlowAtTimeRef.current(jumpTime, sched.speed);
          } else if (elapsedSec >= 1.0 && !hasAnyBuffer && hlsRef.current && !sched.lastNudgeAt) {
            // Chỉ đánh thức HLS 1 lần duy nhất nếu RAM buffer hoàn toàn trống (tránh gọi lặp hủy gói đang tải)
            sched.lastNudgeAt = now;
            try {
              hlsRef.current.config.liveMaxLatencyDuration = 86400;
              hlsRef.current.startLoad(-1);
            } catch {}
          }
        }
      }
    }, 100);
    return () => clearInterval(timer);
  }, []);
  const hasLiveFrameRef = useRef<boolean>(false);
  const updateBufferRangesRef = useRef<() => void>(() => {});
  hasLiveFrameRef.current = hasLiveFrame;
  const [isTransitioning, setIsTransitioning] = useState(false);
  const [isPlaying, setIsPlaying] = useState(true);
  const [isLive, setIsLive] = useState(true);
  const [playbackRate, setPlaybackRate] = useState<number>(1.0);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [rotation, setRotation] = useState<number>(0);
  const [isFlipped, setIsFlipped] = useState<boolean>(() => {
    try {
      return localStorage.getItem('player_flipped') === 'true';
    } catch {
      return false;
    }
  });

  // Độ phân giải thực tế của video stream nhận được (WebRTC Live hoặc HLS Replay)
  const [streamDimensions, setStreamDimensions] = useState<{ width: number; height: number } | null>(null);

  // Đo tốc độ mạng & Ping (iPhone -> Server & Web <- Server)
  const [phoneStats, setPhoneStats] = useState<{ fps: number; bitrate: string; ping: number; isStreaming: boolean } | null>(null);
  const [webPing, setWebPing] = useState<number | null>(null);
  const [webBitrate, setWebBitrate] = useState<number | null>(null);

  const toggleFlip = () => {
    setIsFlipped((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('player_flipped', String(next));
      } catch {}
      return next;
    });
  };

  // Chế độ siêu nét (Contrast & Edge Sharpness Boost) - Khử mờ nội suy bilinear của trình duyệt
  const [isSharpBoost, setIsSharpBoost] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('player_sharp_boost');
      return saved !== null ? saved === 'true' : true; // Mặc định bật
    } catch {
      return true;
    }
  });

  const toggleSharpBoost = () => {
    setIsSharpBoost((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('player_sharp_boost', String(next));
      } catch {}
      return next;
    });
  };

  // Bước nhảy frame: 60 FPS (~16.6ms) hoặc 120 FPS (~8.3ms)
  const [stepFps, setStepFps] = useState<60 | 120>(120);

  // Remote Camera Control (Tap-to-Focus, Exposure Bias, Optical/Sensor Zoom)
  const [remoteExposure, setRemoteExposure] = useState<number>(0.0);
  const [remoteZoom, setRemoteZoom] = useState<number>(1.0);
  const remoteZoomRef = useRef<number>(1.0);
  remoteZoomRef.current = remoteZoom;
  const zoomEmitTimerRef = useRef<number | null>(null);
  const [remoteFocusPoint, setRemoteFocusPoint] = useState<{ x: number; y: number } | null>(null);
  const focusTimeoutRef = useRef<number | null>(null);
  const isFlippedRef = useRef(isFlipped);
  useEffect(() => {
    isFlippedRef.current = isFlipped;
  }, [isFlipped]);

  // 🎯 Cursor-Following Sniper ROI (tùy chỉnh độc lập Rộng x Dài/Cao bằng thanh trượt + Ghim ROI + Bù phản xạ mắt-tay)
  const [sniperCursor, setSniperCursor] = useState<{ x: number; y: number } | null>(null);
  const sniperCursorRef = useRef<{ x: number; y: number } | null>(null);
  const [roiResizePreview, setRoiResizePreview] = useState<boolean>(false);
  const roiResizePreviewTimerRef = useRef<any>(null);
  const triggerRoiResizePreview = useCallback(() => {
    setRoiResizePreview(true);
    if (roiResizePreviewTimerRef.current) clearTimeout(roiResizePreviewTimerRef.current);
    roiResizePreviewTimerRef.current = setTimeout(() => setRoiResizePreview(false), 1600);
  }, []);
  useEffect(() => () => {
    if (roiResizePreviewTimerRef.current) clearTimeout(roiResizePreviewTimerRef.current);
  }, []);

  const [sniperBoxWidth, setSniperBoxWidthState] = useState<number>(() => {
    try {
      const saved = parseInt(localStorage.getItem('ai_sniper_box_w') || localStorage.getItem('ai_sniper_box_size') || '240', 10);
      return Number.isFinite(saved) ? Math.max(100, Math.min(520, saved)) : 240;
    } catch {
      return 240;
    }
  });
  const sniperBoxWidthRef = useRef<number>(sniperBoxWidth);
  sniperBoxWidthRef.current = sniperBoxWidth;
  const setSniperBoxWidth = useCallback((w: number) => {
    const clamped = Math.max(100, Math.min(520, Math.round(w)));
    setSniperBoxWidthState(clamped);
    triggerRoiResizePreview();
    try { localStorage.setItem('ai_sniper_box_w', String(clamped)); } catch {}
  }, [triggerRoiResizePreview]);

  const [sniperBoxHeight, setSniperBoxHeightState] = useState<number>(() => {
    try {
      const saved = parseInt(localStorage.getItem('ai_sniper_box_h') || localStorage.getItem('ai_sniper_box_size') || '240', 10);
      return Number.isFinite(saved) ? Math.max(100, Math.min(520, saved)) : 240;
    } catch {
      return 240;
    }
  });
  const sniperBoxHeightRef = useRef<number>(sniperBoxHeight);
  sniperBoxHeightRef.current = sniperBoxHeight;
  const setSniperBoxHeight = useCallback((h: number) => {
    const clamped = Math.max(100, Math.min(520, Math.round(h)));
    setSniperBoxHeightState(clamped);
    triggerRoiResizePreview();
    try { localStorage.setItem('ai_sniper_box_h', String(clamped)); } catch {}
  }, [triggerRoiResizePreview]);

  const [isRoiPinned, setIsRoiPinned] = useState<boolean>(false);
  const isRoiPinnedRef = useRef<boolean>(isRoiPinned);
  isRoiPinnedRef.current = isRoiPinned;
  const [pinnedRoiPos, setPinnedRoiPos] = useState<{ x: number; y: number } | null>(null);
  const pinnedRoiPosRef = useRef<{ x: number; y: number } | null>(null);
  pinnedRoiPosRef.current = pinnedRoiPos;

  // Bù độ trễ phản xạ mắt -> tay click (mặc định -180ms wall-clock, chỉnh nhanh 0 / -150 / -180 / -220 / -300ms)
  const [reactionOffsetMs, setReactionOffsetMs] = useState<number>(() => {
    try {
      const saved = parseInt(localStorage.getItem('ai_reaction_offset_ms') || '180', 10);
      if ([0, 150, 180, 220, 300].includes(saved)) return saved;
    } catch {}
    return 180;
  });
  const reactionOffsetMsRef = useRef<number>(reactionOffsetMs);
  reactionOffsetMsRef.current = reactionOffsetMs;

  // Burst radius: 5 = lấy chuẩn A_bù±5F (11F), 10 = A_bù±10F (21F), 0 = 1 frame
  const [aiBurstRadius, setAiBurstRadius] = useState<0 | 5 | 10>(() => {
    try {
      const saved = parseInt(localStorage.getItem('ai_burst_radius') || '5', 10);
      if (saved === 0 || saved === 5 || saved === 10) return saved;
    } catch {}
    return 5;
  });
  const aiBurstRadiusRef = useRef<0 | 5 | 10>(aiBurstRadius);
  aiBurstRadiusRef.current = aiBurstRadius;
  const [isScanningBurst, setIsScanningBurst] = useState<boolean>(false);
  // Lớp đóng băng khung hình hiện tại khi quét ngầm lúc đang Pause (đảm bảo mắt không thấy video tua giật!)
  const [freezeOverlayUrl, setFreezeOverlayUrl] = useState<string | null>(null);
  const suppressSeekUiRef = useRef<boolean>(false);

  // Vòng đệm trượt ngầm 500-700ms (tối đa 24 ImageBitmap kèm wallTime + tọa độ chuột tại đúng frame đó!)
  interface RollingFrameEntry {
    canvas: HTMLCanvasElement;
    mediaTime: number;
    wallTime: number;
    vw: number;
    vh: number;
    cursor: { x: number; y: number } | null;
  }
  const rollingFramesRef = useRef<RollingFrameEntry[]>([]);
  const clearRollingBuffer = useCallback(() => {
    const list = rollingFramesRef.current;
    if (list.length > 0) {
      for (const item of list) {
        item.canvas.width = 0;
        item.canvas.height = 0;
      }
      rollingFramesRef.current = [];
    }
  }, []);

  // Chỉ chạy vòng đệm ngầm khi đang LIVE (8 khung 640px mỗi 70ms).
  // Cố ý TẮT hoàn toàn vòng đệm khi đang Slow-Mo (!isLive) để tránh drawImage GPU liên tục gây đứng video trên màn hình to / Fullscreen!
  useEffect(() => {
    if (!isLive || !sniperEnabled || !onAiCapture || (aiBurstRadius === 0 && reactionOffsetMs === 0)) {
      clearRollingBuffer();
      return;
    }
    const vid = hasLiveFrame ? liveVideoRef.current : replayVideoRef.current;
    if (!vid) return;

    let cancelled = false;
    let rvfcId: number | null = null;
    let rafId: number | null = null;
    let lastMediaTime = -1;
    let lastWallCapture = 0;
    const maxKeep = 8;

    const captureIntoRing = (mediaTime: number) => {
      if (cancelled || suppressSeekUiRef.current || isCapturingAiRef.current) return;
      if (vid.paused || vid.videoWidth === 0 || vid.videoHeight === 0) return;
      const nowWall = performance.now();
      // Lấy mẫu mỗi ~70ms ở kích thước tối đa 640px -> 8 khung phủ ~560ms quá khứ, cực nhẹ GPU/VRAM!
      if (nowWall - lastWallCapture < 70) return;
      if (!isLive && Math.abs(mediaTime - lastMediaTime) < 0.002) return;
      lastMediaTime = mediaTime;
      lastWallCapture = nowWall;

      const rawW = vid.videoWidth;
      const rawH = vid.videoHeight;
      const maxRingSide = 640;
      const sc = Math.min(1, maxRingSide / Math.max(rawW, rawH));
      const cw = Math.max(16, Math.round(rawW * sc));
      const ch = Math.max(16, Math.round(rawH * sc));

      // Tái sử dụng canvas cũ nhất trong vòng đệm để tránh cấp phát/GC RAM liên tục
      let entry: RollingFrameEntry;
      if (rollingFramesRef.current.length >= maxKeep) {
        entry = rollingFramesRef.current.shift()!;
      } else {
        entry = {
          canvas: document.createElement('canvas'),
          mediaTime,
          wallTime: nowWall,
          vw: cw,
          vh: ch,
          cursor: null
        };
      }
      if (entry.canvas.width !== cw || entry.canvas.height !== ch) {
        entry.canvas.width = cw;
        entry.canvas.height = ch;
      }
      const ctx = entry.canvas.getContext('2d', { alpha: false });
      if (!ctx) return;
      try {
        ctx.drawImage(vid, 0, 0, cw, ch);
      } catch {
        return;
      }

      entry.mediaTime = mediaTime;
      entry.wallTime = nowWall;
      entry.vw = cw;
      entry.vh = ch;
      entry.cursor = isRoiPinnedRef.current
        ? (pinnedRoiPosRef.current ? { ...pinnedRoiPosRef.current } : null)
        : (sniperCursorRef.current ? { ...sniperCursorRef.current } : null);
      rollingFramesRef.current.push(entry);

      while (rollingFramesRef.current.length > 6 && nowWall - rollingFramesRef.current[0].wallTime > 850) {
        const old = rollingFramesRef.current.shift();
        if (old) {
          old.canvas.width = 0;
          old.canvas.height = 0;
        }
      }
    };

    const anyVid = vid as any;
    if (typeof anyVid.requestVideoFrameCallback === 'function') {
      const onFrame = (_now: number, meta: { mediaTime: number }) => {
        if (cancelled) return;
        captureIntoRing(meta?.mediaTime ?? vid.currentTime);
        rvfcId = anyVid.requestVideoFrameCallback(onFrame);
      };
      rvfcId = anyVid.requestVideoFrameCallback(onFrame);
    } else {
      const tick = () => {
        if (cancelled) return;
        captureIntoRing(vid.currentTime);
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    }

    return () => {
      cancelled = true;
      if (rvfcId !== null && typeof anyVid.cancelVideoFrameCallback === 'function') {
        try { anyVid.cancelVideoFrameCallback(rvfcId); } catch {}
      }
      if (rafId !== null) cancelAnimationFrame(rafId);
      clearRollingBuffer();
    };
  }, [isLive, hasLiveFrame, sniperEnabled, onAiCapture, aiBurstRadius, reactionOffsetMs, clearRollingBuffer]);

  const [aiAutoRotate, setAiAutoRotate] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('ai_auto_rotate');
      return saved !== null ? saved === 'true' : true;
    } catch {
      return true;
    }
  });
  const aiAutoRotateRef = useRef<boolean>(aiAutoRotate);
  aiAutoRotateRef.current = aiAutoRotate;

  const [sniperFlash, setSniperFlash] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const sniperEnabledRef = useRef<boolean>(sniperEnabled);
  sniperEnabledRef.current = sniperEnabled;
  const onAiCaptureRef = useRef(onAiCapture);
  onAiCaptureRef.current = onAiCapture;
  const onToggleSniperRef = useRef(onToggleSniper);
  onToggleSniperRef.current = onToggleSniper;
  const rotationRef = useRef<number>(rotation);
  rotationRef.current = rotation;
  const sourceIsPortraitRef = useRef<boolean>(true);
  const stepFpsRef = useRef<60 | 120>(stepFps);
  stepFpsRef.current = stepFps;
  const isSharpBoostRef = useRef<boolean>(isSharpBoost);
  isSharpBoostRef.current = isSharpBoost;
  const isCapturingAiRef = useRef<boolean>(false);
  const lastCaptureAtRef = useRef<number>(0);

  // Đo độ sắc nét tập trung vào MẶT BÀI ở 60% trung tâm ROI (ưu tiên trọng số 3x trên nền giấy bài sáng để không bị áo/bàn rìa ngoài đánh lừa!)
  const measureCanvasSharpness = (canvas: HTMLCanvasElement): { score: number; hash: Float32Array } => {
    const S = 96;
    const probe = document.createElement('canvas');
    probe.width = S;
    probe.height = S;
    const pctx = probe.getContext('2d', { willReadFrequently: true });
    if (!pctx) return { score: 0, hash: new Float32Array(256) };
    // Lấy vùng 60% trung tâm nơi con chuột nhắm thẳng vào lá bài
    const padX = Math.round(canvas.width * 0.20);
    const padY = Math.round(canvas.height * 0.20);
    const srcW = Math.max(8, canvas.width - padX * 2);
    const srcH = Math.max(8, canvas.height - padY * 2);
    pctx.drawImage(canvas, padX, padY, srcW, srcH, 0, 0, S, S);
    const img = pctx.getImageData(0, 0, S, S).data;
    const gray = new Float32Array(S * S);
    const cardMask = new Uint8Array(S * S);
    for (let i = 0, p = 0; i < S * S; i++, p += 4) {
      const r = img[p], g = img[p + 1], b = img[p + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      gray[i] = lum;
      // Điểm sáng mặt giấy lá bài (hoặc họa tiết đỏ/đen nằm sát mặt bài sáng)
      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      if (lum >= 120 && chroma <= 75) cardMask[i] = 1;
    }
    let wSum = 0;
    let wLapSq = 0;
    for (let y = 1; y < S - 1; y++) {
      const row = y * S;
      for (let x = 1; x < S - 1; x++) {
        const idx = row + x;
        const lap = -4 * gray[idx] + gray[idx - 1] + gray[idx + 1] + gray[idx - S] + gray[idx + S];
        const nearCard = cardMask[idx] || cardMask[idx - 1] || cardMask[idx + 1] || cardMask[idx - S] || cardMask[idx + S];
        const w = nearCard ? 3.0 : 0.4;
        wLapSq += lap * lap * w;
        wSum += w;
      }
    }
    const weightedEnergy = wSum > 0 ? wLapSq / wSum : 0;

    // 16x16 luma fingerprint để nhận biết 2 frame có giống hệt nhau không
    const hash = new Float32Array(256);
    const step = S / 16;
    for (let hy = 0; hy < 16; hy++) {
      const gy = Math.floor((hy + 0.5) * step) * S;
      for (let hx = 0; hx < 16; hx++) {
        hash[hy * 16 + hx] = gray[gy + Math.floor((hx + 0.5) * step)];
      }
    }
    return { score: Number(weightedEnergy.toFixed(1)), hash };
  };

  const hashDiffMean = (a: Float32Array, b: Float32Array): number => {
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff += Math.abs(a[i] - b[i]);
    return diff / a.length;
  };

  // Lọc khử mờ thực sự (Auto-Contrast nhẹ + 3x3 Unsharp Mask) chỉ chạy trên Top 3 ảnh xuất cuối
  const enhanceCanvasForDisplayAndAi = (canvas: HTMLCanvasElement): void => {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    const w = canvas.width;
    const h = canvas.height;
    if (w < 8 || h < 8) return;
    const imgData = ctx.getImageData(0, 0, w, h);
    const d = imgData.data;

    // 1. Auto-contrast mềm theo phân vị p2..p98 (nâng nền bài xám 162 -> sáng rõ, giữ viền chữ sắc đen)
    const hist = new Uint32Array(256);
    const totalPx = w * h;
    for (let i = 0; i < d.length; i += 4) {
      const lum = Math.min(255, Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]));
      hist[lum]++;
    }
    let acc = 0, pLow = 0, pHigh = 255;
    const lowTarget = totalPx * 0.02;
    const highTarget = totalPx * 0.98;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= lowTarget) { pLow = v; break; }
    }
    acc = 0;
    for (let v = 255; v >= 0; v--) {
      acc += hist[v];
      if (acc >= totalPx - highTarget) { pHigh = v; break; }
    }
    const span = Math.max(32, pHigh - pLow);
    const gain = Math.min(1.65, 224 / span);
    const stretched = new Uint8ClampedArray(d.length);
    for (let i = 0; i < d.length; i += 4) {
      stretched[i]     = Math.max(0, Math.min(255, Math.round((d[i]     - pLow) * gain + 10)));
      stretched[i + 1] = Math.max(0, Math.min(255, Math.round((d[i + 1] - pLow) * gain + 10)));
      stretched[i + 2] = Math.max(0, Math.min(255, Math.round((d[i + 2] - pLow) * gain + 10)));
      stretched[i + 3] = 255;
    }

    // 2. 3x3 Unsharp Mask dịu (amount = 0.40) giúp rõ viền chữ mà không tạo viền nhiễu halo quanh chấm chất nhỏ ♣/♠/♦/♥
    const amount = 0.40;
    const stride = w * 4;
    for (let y = 1; y < h - 1; y++) {
      const row = y * stride;
      for (let x = 1; x < w - 1; x++) {
        const idx = row + x * 4;
        for (let c = 0; c < 3; c++) {
          const i = idx + c;
          const blur =
            (stretched[i - stride - 4] + 2 * stretched[i - stride] + stretched[i - stride + 4] +
             2 * stretched[i - 4]      + 4 * stretched[i]          + 2 * stretched[i + 4] +
             stretched[i + stride - 4] + 2 * stretched[i + stride] + stretched[i + stride + 4]) * 0.0625;
          const sharp = stretched[i] + amount * (stretched[i] - blur);
          d[i] = sharp < 0 ? 0 : (sharp > 255 ? 255 : sharp);
        }
        d[idx + 3] = 255;
      }
    }
    ctx.putImageData(imgData, 0, 0);
  };

  const captureFrameCanvasFromSource = useCallback(
    (
      src: HTMLVideoElement | HTMLCanvasElement | ImageBitmap,
      vw: number,
      vh: number,
      mode: 'sniper' | 'full',
      cursorInContainer: { x: number; y: number } | null
    ): { canvas: HTMLCanvasElement; cropW: number; cropH: number } | null => {
      if (!vw || !vh) return null;

      const rot = ((rotationRef.current % 360) + 360) % 360;
      const dispW = rot % 180 === 0 ? vw : vh;
      const dispH = rot % 180 === 0 ? vh : vw;

      // Hàm tính vùng cắt ROI khớp 1:1 từng pixel với khung ô xanh đang hiển thị trên trình duyệt
      // (bám đúng trình tự CSS: object-contain trên kích thước GỐC vw×vh -> rotate -> scale(cssScale), giao trực tiếp với ô xanh!)
      const computeExactCropBox = (): { sx: number; sy: number; sw: number; sh: number } => {
        const container = videoContainerRef.current;
        const rect = container?.getBoundingClientRect();
        if (!rect || rect.width <= 0 || rect.height <= 0) {
          const fw = Math.min(dispW, Math.max(64, Math.round(dispW * 0.28)));
          const fh = Math.min(dispH, Math.max(64, Math.round(dispH * 0.28)));
          return {
            sx: Math.max(0, Math.round((dispW - fw) / 2)),
            sy: Math.max(0, Math.round((dispH - fh) / 2)),
            sw: fw,
            sh: fh
          };
        }

        // Bước 1: Kích thước thực của <video class="object-contain"> TRƯỚC khi CSS transform (theo vw×vh gốc!)
        const containerRatio = rect.width / rect.height;
        const rawRatio = vw / vh;
        let preW = rect.width;
        let preH = rect.height;
        if (rawRatio > containerRatio) {
          preH = rect.width / rawRatio;
        } else {
          preW = rect.height * rawRatio;
        }

        // Bước 2: Sau rotate(rot) + scale(cssScale) đúng hệt dòng style transform của <video>
        const isQuarterTurn = rot % 180 !== 0;
        const cssScale = isQuarterTurn ? (sourceIsPortraitRef.current ? 16 / 9 : 9 / 16) : 1;
        const actualRenderW = (isQuarterTurn ? preH : preW) * cssScale;
        const actualRenderH = (isQuarterTurn ? preW : preH) * cssScale;
        const offsetX = (rect.width - actualRenderW) / 2;
        const offsetY = (rect.height - actualRenderH) / 2;

        // Bước 3: 4 cạnh khung ô xanh trong tọa độ container -> chiếu 1:1 sang tọa độ pixel ảnh hiển thị [0..dispW]×[0..dispH]
        const boxW = sniperBoxWidthRef.current;
        const boxH = sniperBoxHeightRef.current;
        const cx = cursorInContainer ? cursorInContainer.x : rect.width / 2;
        const cy = cursorInContainer ? cursorInContainer.y : rect.height / 2;

        const scaleX = dispW / Math.max(1, actualRenderW);
        const scaleY = dispH / Math.max(1, actualRenderH);

        let ix1 = Math.max(0, Math.min(dispW, Math.round((cx - boxW / 2 - offsetX) * scaleX)));
        let iy1 = Math.max(0, Math.min(dispH, Math.round((cy - boxH / 2 - offsetY) * scaleY)));
        let ix2 = Math.max(0, Math.min(dispW, Math.round((cx + boxW / 2 - offsetX) * scaleX)));
        let iy2 = Math.max(0, Math.min(dispH, Math.round((cy + boxH / 2 - offsetY) * scaleY)));

        // Nếu người dùng lỡ bấm hẳn ra ngoài viền đen (không giao với video), kẹp nhẹ tâm vào mép gần nhất để không trả ảnh rỗng
        if (ix2 - ix1 < 24 || iy2 - iy1 < 24) {
          const clampedCx = Math.max(offsetX, Math.min(offsetX + actualRenderW, cx));
          const clampedCy = Math.max(offsetY, Math.min(offsetY + actualRenderH, cy));
          const natW = Math.max(32, Math.min(dispW, Math.round(boxW * scaleX)));
          const natH = Math.max(32, Math.min(dispH, Math.round(boxH * scaleY)));
          const centerX = (clampedCx - offsetX) * scaleX;
          const centerY = (clampedCy - offsetY) * scaleY;
          ix1 = Math.max(0, Math.min(dispW - natW, Math.round(centerX - natW / 2)));
          iy1 = Math.max(0, Math.min(dispH - natH, Math.round(centerY - natH / 2)));
          ix2 = Math.min(dispW, ix1 + natW);
          iy2 = Math.min(dispH, iy1 + natH);
        }

        return {
          sx: ix1,
          sy: iy1,
          sw: Math.max(16, ix2 - ix1),
          sh: Math.max(16, iy2 - iy1)
        };
      };

      // Fast-path cho Sniper ROI khi không xoay/lật: cắt trực tiếp từ video/bitmap (KHÔNG cấp phát canvas 1080p thừa!)
      if (mode === 'sniper' && rot === 0 && !isFlippedRef.current) {
        const { sx, sy, sw, sh } = computeExactCropBox();
        const roiCanvas = document.createElement('canvas');
        roiCanvas.width = sw;
        roiCanvas.height = sh;
        const rctx = roiCanvas.getContext('2d');
        if (!rctx) return null;
        rctx.drawImage(src, sx, sy, sw, sh, 0, 0, sw, sh);
        return { canvas: roiCanvas, cropW: sw, cropH: sh };
      }

      const fullCanvas = document.createElement('canvas');
      fullCanvas.width = dispW;
      fullCanvas.height = dispH;
      const fctx = fullCanvas.getContext('2d');
      if (!fctx) return null;

      fctx.save();
      fctx.translate(dispW / 2, dispH / 2);
      if (isFlippedRef.current) {
        fctx.scale(-1, 1);
      }
      if (rot !== 0) {
        fctx.rotate((rot * Math.PI) / 180);
      }
      fctx.drawImage(src, -vw / 2, -vh / 2, vw, vh);
      fctx.restore();

      if (mode === 'full') {
        const maxSide = 1280;
        if (Math.max(dispW, dispH) > maxSide) {
          const sc = maxSide / Math.max(dispW, dispH);
          const outCanvas = document.createElement('canvas');
          outCanvas.width = Math.round(dispW * sc);
          outCanvas.height = Math.round(dispH * sc);
          const octx = outCanvas.getContext('2d');
          if (octx) {
            octx.drawImage(fullCanvas, 0, 0, outCanvas.width, outCanvas.height);
            return { canvas: outCanvas, cropW: outCanvas.width, cropH: outCanvas.height };
          }
        }
        return { canvas: fullCanvas, cropW: dispW, cropH: dispH };
      }

      const { sx, sy, sw, sh } = computeExactCropBox();
      const roiCanvas = document.createElement('canvas');
      roiCanvas.width = sw;
      roiCanvas.height = sh;
      const rctx = roiCanvas.getContext('2d');
      if (!rctx) return null;
      rctx.drawImage(fullCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
      return { canvas: roiCanvas, cropW: sw, cropH: sh };
    },
    []
  );

  // Chờ 1 frame kế tiếp tự nhiên của video đang phát (KHÔNG seek, KHÔNG tua ngược!)
  const waitNextPlayedVideoFrame = (vid: HTMLVideoElement, timeoutMs = 85): Promise<void> => {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      const timer = window.setTimeout(finish, timeoutMs);
      const anyVid = vid as any;
      if (typeof anyVid.requestVideoFrameCallback === 'function') {
        anyVid.requestVideoFrameCallback(() => {
          window.clearTimeout(timer);
          finish();
        });
      } else {
        requestAnimationFrame(() => {
          window.clearTimeout(timer);
          finish();
        });
      }
    });
  };

  // Chờ seeked + 1 nhịp requestAnimationFrame (chỉ dùng khi user đã PAUSE đứng yên + có lớp Freeze-Frame che mượt)
  const waitVideoSeekPainted = (vid: HTMLVideoElement, targetTime: number, timeoutMs = 150): Promise<void> => {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        vid.removeEventListener('seeked', onSeeked);
        requestAnimationFrame(() => resolve());
      };
      const onSeeked = () => {
        window.clearTimeout(timer);
        finish();
      };
      const timer = window.setTimeout(finish, timeoutMs);
      vid.addEventListener('seeked', onSeeked, { once: true });
      try {
        vid.currentTime = Math.max(0, targetTime);
      } catch {
        window.clearTimeout(timer);
        finish();
      }
    });
  };

  const lastManualPauseAtRef = useRef<number>(0);

  const triggerAiCapture = useCallback(
    async (mode: 'sniper' | 'full', explicitCursor?: { x: number; y: number } | null) => {
      const cb = onAiCaptureRef.current;
      if (!cb) return;
      const now = Date.now();
      if (isCapturingAiRef.current || now - lastCaptureAtRef.current < 120) return;

      const usingWebRtc =
        isLiveRef.current && hasLiveFrameRef.current && liveVideoRef.current && liveVideoRef.current.videoWidth > 0;
      const activeVid = usingWebRtc ? liveVideoRef.current : replayVideoRef.current;

      if (!activeVid || activeVid.videoWidth === 0 || activeVid.videoHeight === 0) {
        return;
      }

      const wasPlayingBeforeCap = !activeVid.paused;
      const isPlayingSlowFastPath = !isLiveRef.current && wasPlayingBeforeCap;

      isCapturingAiRef.current = true;
      lastCaptureAtRef.current = now;
      const radius = mode === 'sniper' ? aiBurstRadiusRef.current : 0;
      if (radius > 0 && !isPlayingSlowFastPath) setIsScanningBurst(true);
      // Watchdog an toàn 2.5s: tuyệt đối không bao giờ khóa cờ chụp nếu trình duyệt khựng video frame
      const captureWatchdog = window.setTimeout(() => {
        isCapturingAiRef.current = false;
        setIsScanningBurst(false);
      }, 2500);

      const cursorPos = isRoiPinnedRef.current
        ? (pinnedRoiPosRef.current || sniperCursorRef.current)
        : (explicitCursor !== undefined ? explicitCursor : sniperCursorRef.current);
      const containerRect = videoContainerRef.current?.getBoundingClientRect();
      if (mode === 'sniper') {
        const fx = cursorPos ? cursorPos.x : (containerRect ? containerRect.width / 2 : 200);
        const fy = cursorPos ? cursorPos.y : (containerRect ? containerRect.height / 2 : 150);
        setSniperFlash({ x: fx, y: fy, w: sniperBoxWidthRef.current, h: sniperBoxHeightRef.current });
        window.setTimeout(() => setSniperFlash(null), 260);
      }

      interface ScannedCandidate {
        canvas: HTMLCanvasElement;
        offsetIdx: number;
        tsMs: number;
        sharpness: number;
        hash: Float32Array;
        cropW: number;
        cropH: number;
      }

      try {
        const sourceTimeSec = activeVid.currentTime || 0;
        const clickWall = performance.now();
        const reactMs = mode === 'sniper' && !isPlayingSlowFastPath ? reactionOffsetMsRef.current : 0;
        const candidates: ScannedCandidate[] = [];

        if (isPlayingSlowFastPath) {
          // 🚀 SLOW-MO ĐANG PHÁT: Chụp tức thì đúng 1 khung ROI tại T=0ms (<2ms chạm GPU <video>),
          // KHÔNG chờ waitNextPlayedVideoFrame, KHÔNG quét vòng đệm hay nén 6 ảnh filmstrip
          // -> Video Slow-Mo màn hình to / Fullscreen chạy mượt tuyệt đối không bao giờ bị đứng!
          const c0 = captureFrameCanvasFromSource(activeVid, activeVid.videoWidth, activeVid.videoHeight, mode, cursorPos);
          if (c0) {
            candidates.push({
              canvas: c0.canvas,
              offsetIdx: 0,
              tsMs: 0,
              sharpness: 50,
              hash: new Float32Array(64),
              cropW: c0.cropW,
              cropH: c0.cropH
            });
          }
          // Nhường 1 nhịp để GPU/trình duyệt đẩy khung video kế tiếp rồi mới chạy xử lý ảnh + toDataURL trên CPU
          await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
          if (candidates.length === 1) {
            const m0 = measureCanvasSharpness(candidates[0].canvas);
            candidates[0].sharpness = m0.score;
            candidates[0].hash = m0.hash;
          }
        } else if (radius === 0 && reactMs === 0) {
          const cap = captureFrameCanvasFromSource(activeVid, activeVid.videoWidth, activeVid.videoHeight, mode, cursorPos);
          if (cap) {
            const m = measureCanvasSharpness(cap.canvas);
            candidates.push({ canvas: cap.canvas, offsetIdx: 0, tsMs: 0, sharpness: m.score, hash: m.hash, cropW: cap.cropW, cropH: cap.cropH });
          }
        } else if (!activeVid.paused) {
          // ✅ ZERO-SEEK khi video đang PHÁT (cả Slow-Mo lẫn Live): KHÔNG chạm activeVid.currentTime!
          // Bù phản xạ mắt-tay (-180ms wall-clock) ngay trong vòng đệm 24 frame + cắt đúng tọa độ chuột từng frame!
          const ring = rollingFramesRef.current;
          if (ring.length > 0) {
            const targetWall = clickWall - reactMs;
            // Giới hạn lùi tối đa quanh mốc bù trễ (-reactMs - 100ms) để không lấy nhầm khung bàn trống quá cũ!
            const earliestWall = targetWall - (radius >= 10 ? 180 : 100);
            for (let i = 0; i < ring.length; i++) {
              const entry = ring[i];
              if (entry.wallTime < earliestWall) continue;
              // Dùng đúng tọa độ chuột lúc frame đó hiển thị (hoặc tọa độ ghim nếu đang Ghim ROI)
              const frameCursor = isRoiPinnedRef.current
                ? cursorPos
                : (entry.cursor || cursorPos);
              const cap = captureFrameCanvasFromSource(entry.canvas, entry.vw, entry.vh, mode, frameCursor);
              if (cap) {
                const m = measureCanvasSharpness(cap.canvas);
                const tsMs = Math.round(entry.wallTime - clickWall);
                candidates.push({
                  canvas: cap.canvas,
                  offsetIdx: i - ring.length,
                  tsMs: tsMs < 0 ? tsMs : -1,
                  sharpness: m.score,
                  hash: m.hash,
                  cropW: cap.cropW,
                  cropH: cap.cropH
                });
              }
            }
          }

          // Luôn kèm frame ngay lúc click (T = 0ms) — BẮT BUỘC ưu tiên giữ đúng lá bài bạn vừa bấm!
          const c0 = captureFrameCanvasFromSource(activeVid, activeVid.videoWidth, activeVid.videoHeight, mode, cursorPos);
          if (c0) {
            const m0 = measureCanvasSharpness(c0.canvas);
            candidates.push({ canvas: c0.canvas, offsetIdx: 0, tsMs: 0, sharpness: m0.score, hash: m0.hash, cropW: c0.cropW, cropH: c0.cropH });
          }

          // Đón xuôi cực nhanh thêm tối đa 2 khung (~95ms) để bắt lá tiếp theo mà không gây trễ tay bấm liên tiếp!
          const forwardCount = radius > 0 ? 2 : 0;
          const forwardStart = Date.now();
          for (let k = 1; k <= forwardCount; k++) {
            if (Date.now() - forwardStart > 95 || activeVid.paused) break;
            await waitNextPlayedVideoFrame(activeVid, 48);
            if (activeVid.videoWidth === 0) break;
            const liveCur = isRoiPinnedRef.current ? cursorPos : (sniperCursorRef.current || cursorPos);
            const cap = captureFrameCanvasFromSource(activeVid, activeVid.videoWidth, activeVid.videoHeight, mode, liveCur);
            if (cap) {
              const m = measureCanvasSharpness(cap.canvas);
              const tsMs = Math.max(1, Math.round(performance.now() - clickWall));
              candidates.push({
                canvas: cap.canvas,
                offsetIdx: k,
                tsMs,
                sharpness: m.score,
                hash: m.hash,
                cropW: cap.cropW,
                cropH: cap.cropH
              });
            }
          }
        } else if (!isLiveRef.current && activeVid === replayVideoRef.current && activeVid.paused) {
          // 🧊 Video đang TẠM DỪNG tại A: Phủ lớp Freeze-Frame che video + khóa thanh tua để quét ngầm A±5 không hề giật!
          const origTime = activeVid.currentTime;
          try {
            const freezeCanvas = document.createElement('canvas');
            freezeCanvas.width = activeVid.videoWidth;
            freezeCanvas.height = activeVid.videoHeight;
            const fctx = freezeCanvas.getContext('2d');
            if (fctx) {
              fctx.drawImage(activeVid, 0, 0, freezeCanvas.width, freezeCanvas.height);
              setFreezeOverlayUrl(freezeCanvas.toDataURL('image/jpeg', 0.85));
            }
          } catch {}

          suppressSeekUiRef.current = true;
          try {
            const dt = 1 / stepFpsRef.current;
            const dtMs = Math.round(dt * 1000);
            const minBuf = activeVid.buffered.length > 0 ? activeVid.buffered.start(0) : 0;
            const maxBuf = activeVid.buffered.length > 0 ? activeVid.buffered.end(activeVid.buffered.length - 1) : origTime + radius * dt;

            const c0 = captureFrameCanvasFromSource(activeVid, activeVid.videoWidth, activeVid.videoHeight, mode, cursorPos);
            if (c0) {
              const m0 = measureCanvasSharpness(c0.canvas);
              candidates.push({ canvas: c0.canvas, offsetIdx: 0, tsMs: 0, sharpness: m0.score, hash: m0.hash, cropW: c0.cropW, cropH: c0.cropH });
            }

            const scanStart = Date.now();
            const maxScanBudgetMs = radius >= 10 ? 1100 : 750;
            let firstSeek = true;
            for (let k = -radius; k <= radius; k++) {
              if (k === 0) continue;
              if (Date.now() - scanStart > maxScanBudgetMs) break;
              const t = origTime + k * dt;
              if (t < minBuf || t > maxBuf) continue;
              await waitVideoSeekPainted(activeVid, t, firstSeek ? 220 : 110);
              firstSeek = false;
              const cap = captureFrameCanvasFromSource(activeVid, activeVid.videoWidth, activeVid.videoHeight, mode, cursorPos);
              if (cap) {
                const m = measureCanvasSharpness(cap.canvas);
                candidates.push({
                  canvas: cap.canvas,
                  offsetIdx: k,
                  tsMs: Math.round(k * dtMs),
                  sharpness: m.score,
                  hash: m.hash,
                  cropW: cap.cropW,
                  cropH: cap.cropH
                });
              }
            }
            await waitVideoSeekPainted(activeVid, origTime, 320);
          } finally {
            setFreezeOverlayUrl(null);
            suppressSeekUiRef.current = false;
          }
        }

        if (candidates.length === 0) return;

        // 🏆 Lọc Top 3 frame thông minh:
        // - LUÔN KHÓA đúng khung ngay lúc bạn click (T=0ms / gần nhất ±60ms) làm KHUNG CHÍNH (index 1) -> không bao giờ bị khung bàn trống quá khứ đẩy mất lá bài vừa bấm!
        // - Kèm 1 khung nét nhất quanh mốc bù trễ phản xạ (-reactMs) ở index 0 để cứu bài bay nhanh!
        // - Kèm 1 khung nét nhất còn lại ở index 2!
        const scannedCount = candidates.length;
        let selected: ScannedCandidate[];
        if (candidates.length <= 3) {
          selected = [...candidates];
        } else {
          const nearClick = candidates.filter((c) => c.tsMs >= -65 && c.tsMs <= 65);
          const clickAnchor =
            (nearClick.length > 0
              ? [...nearClick].sort((a, b) => b.sharpness - a.sharpness)[0]
              : candidates.find((c) => c.offsetIdx === 0)) || candidates[candidates.length - 1];

          const sortedAll = [...candidates].sort((a, b) => b.sharpness - a.sharpness);
          let pastPick: ScannedCandidate | null = null;
          if (reactMs > 0) {
            const nearReact = candidates.filter(
              (c) => c !== clickAnchor && c.tsMs <= -Math.max(40, reactMs - 100) && c.tsMs >= -(reactMs + 110)
            );
            if (nearReact.length > 0) {
              pastPick = [...nearReact].sort((a, b) => b.sharpness - a.sharpness)[0];
            }
          }
          if (!pastPick) {
            pastPick =
              sortedAll.find((c) => c !== clickAnchor && hashDiffMean(c.hash, clickAnchor.hash) >= 0.8) ||
              sortedAll.find((c) => c !== clickAnchor) ||
              null;
          }

          const altPick =
            sortedAll.find(
              (c) =>
                c !== clickAnchor &&
                c !== pastPick &&
                hashDiffMean(c.hash, clickAnchor.hash) >= 0.8 &&
                (!pastPick || hashDiffMean(c.hash, pastPick.hash) >= 0.8)
            ) ||
            sortedAll.find((c) => c !== clickAnchor && c !== pastPick) ||
            null;

          // Đặt đúng khung clickAnchor vào giữa (index 1 = centerIdx trên backend!) để AI đọc chính nó đầu tiên!
          if (pastPick && altPick) {
            selected = [pastPick, clickAnchor, altPick];
          } else if (pastPick) {
            selected = [clickAnchor, pastPick];
          } else {
            selected = [clickAnchor];
          }
        }

        // 🎞️ Tạo dải tối đa 6 khung thời gian trải đều (bỏ qua tạo ảnh phụ khi Slow-Mo đang phát để không nén thừa toDataURL)
        let filmstrip: AiFilmstripFrame[] = [];
        if (!isPlayingSlowFastPath) {
          const chronoAll = [...candidates].sort((a, b) => a.offsetIdx - b.offsetIdx);
          const filmstripPicks: ScannedCandidate[] = [];
          if (chronoAll.length <= 6) {
            filmstripPicks.push(...chronoAll);
          } else {
            const step = (chronoAll.length - 1) / 5;
            for (let i = 0; i < 6; i++) {
              const c = chronoAll[Math.round(i * step)];
              if (c && !filmstripPicks.includes(c)) filmstripPicks.push(c);
            }
          }
          filmstrip = filmstripPicks.map((item) => {
            const maxF = 360;
            const sc = Math.min(1, maxF / Math.max(item.canvas.width, item.canvas.height));
            const fc = document.createElement('canvas');
            fc.width = Math.max(64, Math.round(item.canvas.width * sc));
            fc.height = Math.max(64, Math.round(item.canvas.height * sc));
            const fctx = fc.getContext('2d');
            if (fctx) {
              fctx.drawImage(item.canvas, 0, 0, fc.width, fc.height);
            }
            return {
              src: fc.toDataURL('image/jpeg', 0.84),
              tsMs: item.tsMs,
              sharpness: item.sharpness
            };
          });
        }

        // ✨ Áp dụng khử mờ Unsharp Mask + Auto-Contrast & giới hạn cạnh tối đa 720px (Q 0.90) để gửi siêu nhẹ (~50KB/ảnh, không bao giờ chạm giới hạn Nginx 1MB trên màn hình to!)
        const doEnhance = isSharpBoostRef.current && mode === 'sniper';
        const maxSendSide = mode === 'full' ? 1024 : 720;
        const frames: string[] = [];
        const timestamps: number[] = [];
        const sharpnessScores: number[] = [];
        for (const item of selected) {
          let outCanvas = item.canvas;
          if (Math.max(outCanvas.width, outCanvas.height) > maxSendSide) {
            const sc = maxSendSide / Math.max(outCanvas.width, outCanvas.height);
            const scaled = document.createElement('canvas');
            scaled.width = Math.max(32, Math.round(outCanvas.width * sc));
            scaled.height = Math.max(32, Math.round(outCanvas.height * sc));
            const sctx = scaled.getContext('2d');
            if (sctx) {
              sctx.drawImage(outCanvas, 0, 0, scaled.width, scaled.height);
              outCanvas = scaled;
            }
          }
          if (doEnhance) {
            enhanceCanvasForDisplayAndAi(outCanvas);
          }
          frames.push(outCanvas.toDataURL('image/jpeg', 0.92));
          timestamps.push(item.tsMs);
          sharpnessScores.push(item.sharpness);
        }

        if (isPlayingSlowFastPath && frames[0]) {
          filmstrip = [{ src: frames[0], tsMs: 0, sharpness: sharpnessScores[0] ?? 50 }];
        }

        cb({
          frames,
          timestamps,
          filmstrip,
          mode,
          autoRotate: aiAutoRotateRef.current,
          roiWidthPx: mode === 'sniper' ? sniperBoxWidthRef.current : undefined,
          roiHeightPx: mode === 'sniper' ? sniperBoxHeightRef.current : undefined,
          reactionOffsetMs: reactMs,
          capturedAt: Date.now(),
          sourceTimeSec,
          sourceType: usingWebRtc ? 'WEBRTC' : 'HLS',
          videoWidth: activeVid.videoWidth,
          videoHeight: activeVid.videoHeight,
          cropWidth: selected[0].cropW,
          cropHeight: selected[0].cropH,
          scannedFrames: scannedCount,
          sharpnessScores,
          burstRadius: radius
        });
      } catch (err) {
        console.warn('[LivePlayer] AI capture error:', err);
      } finally {
        window.clearTimeout(captureWatchdog);
        isCapturingAiRef.current = false;
        setIsScanningBurst(false);
        // 🛡️ Auto-Resume Guard: nếu video đang phát trước lúc chụp nhưng bị trình duyệt tự ngắt pause (nhất là Slow-Mo Fullscreen), lập tức khôi phục chạy tiếp!
        if (wasPlayingBeforeCap && activeVid && lastManualPauseAtRef.current < now) {
          const ensureStillPlaying = () => {
            if (!activeVid || lastManualPauseAtRef.current >= now) return;
            if (activeVid.paused) {
              if (!isLiveRef.current) {
                activeVid.playbackRate = playbackRateRef.current;
              }
              activeVid.play().catch(() => {});
            }
          };
          ensureStillPlaying();
          window.setTimeout(ensureStillPlaying, 120);
        }
      }
    },
    [captureFrameCanvasFromSource]
  );

  const triggerAiCaptureRef = useRef(triggerAiCapture);
  triggerAiCaptureRef.current = triggerAiCapture;

  useEffect(() => {
    if (!socket) return;
    const onCameraState = (data: any) => {
      if (data.action === 'exposure' && typeof data.bias === 'number') {
        setRemoteExposure(data.bias);
      }
      if (data.action === 'zoom' && typeof data.factor === 'number' && Number.isFinite(data.factor)) {
        const clamped = Math.max(1.0, Math.min(4.0, Math.round(data.factor * 10) / 10));
        setRemoteZoom(clamped);
        lastEmittedZoomRef.current = clamped;
      }
      if (data.action === 'focus' && typeof data.x === 'number' && typeof data.y === 'number') {
        const container = videoContainerRef.current;
        if (container) {
          const rect = container.getBoundingClientRect();
          const activeVid = (isLiveRef.current && hasLiveFrame) ? liveVideoRef.current : replayVideoRef.current;
          const videoW = activeVid?.videoWidth || 1280;
          const videoH = activeVid?.videoHeight || 720;
          const containerRatio = rect.width / rect.height;
          const videoRatio = videoW / videoH;
          let actualRenderW = rect.width;
          let actualRenderH = rect.height;
          let offsetX = 0;
          let offsetY = 0;
          if (videoRatio > containerRatio) {
            actualRenderW = rect.width;
            actualRenderH = rect.width / videoRatio;
            offsetY = (rect.height - actualRenderH) / 2;
          } else {
            actualRenderH = rect.height;
            actualRenderW = rect.height * videoRatio;
            offsetX = (rect.width - actualRenderW) / 2;
          }
          const effectiveX = isFlippedRef.current ? (1.0 - data.x) : data.x;
          setRemoteFocusPoint({ x: offsetX + effectiveX * actualRenderW, y: offsetY + data.y * actualRenderH });
          if (focusTimeoutRef.current) window.clearTimeout(focusTimeoutRef.current);
          focusTimeoutRef.current = window.setTimeout(() => setRemoteFocusPoint(null), 1500);
        }
      }
    };
    socket.on('camera_control_state', onCameraState);
    return () => {
      socket.off('camera_control_state', onCameraState);
    };
  }, [socket]);

  const handleLiveVideoClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('button') || target.closest('[data-text-overlay="true"]') || target.closest('[data-ptz-toolbar="true"]') || target.closest('[data-pip-window="true"]') || target.closest('[data-live-keypad="true"]') || target.closest('[data-live-top3="true"]')) {
      return;
    }

    // 🎯 Khi đang bật chế độ ROI:
    // - Nếu đang GHIM ROI: Click lên video sẽ đặt lại vị trí ô ROI ghim (bấm C hoặc nút Chụp ROI để chụp)
    // - Nếu đang BÁM CHUỘT: Click vào lá bài sẽ CHỤP & NHẬN DIỆN AI NGAY!
    if (sniperEnabledRef.current && onAiCaptureRef.current) {
      e.stopPropagation();
      const container = videoContainerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      const clickX = e.clientX - rect.left;
      const clickY = e.clientY - rect.top;
      if (isRoiPinnedRef.current) {
        pinnedRoiPosRef.current = { x: clickX, y: clickY };
        setPinnedRoiPos({ x: clickX, y: clickY });
        return;
      }
      sniperCursorRef.current = { x: clickX, y: clickY };
      setSniperCursor({ x: clickX, y: clickY });
      triggerAiCaptureRef.current('sniper', { x: clickX, y: clickY });
      return;
    }

    if (!isLiveRef.current) return;
    const container = videoContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const clickY = e.clientY - rect.top;

    // Lấy kích thước thực tế của luồng video (loại bỏ dải đen letterbox/pillarbox)
    const activeVid = (isLiveRef.current && hasLiveFrame) ? liveVideoRef.current : replayVideoRef.current;
    const videoW = activeVid?.videoWidth || 1280;
    const videoH = activeVid?.videoHeight || 720;

    const containerRatio = rect.width / rect.height;
    const videoRatio = videoW / videoH;

    let actualRenderW = rect.width;
    let actualRenderH = rect.height;
    let offsetX = 0;
    let offsetY = 0;

    if (videoRatio > containerRatio) {
      actualRenderW = rect.width;
      actualRenderH = rect.width / videoRatio;
      offsetY = (rect.height - actualRenderH) / 2;
    } else {
      actualRenderH = rect.height;
      actualRenderW = rect.height * videoRatio;
      offsetX = (rect.width - actualRenderW) / 2;
    }

    const relativeX = clickX - offsetX;
    const relativeY = clickY - offsetY;

    // Nếu click ra ngoài diện tích thực của video (bấm trúng dải đen 2 bên), không kích hoạt lấy nét sai
    if (relativeX < 0 || relativeX > actualRenderW || relativeY < 0 || relativeY > actualRenderH) {
      return;
    }

    // Chuẩn hóa tọa độ chính xác trong khung hình video (0.01 đến 0.99)
    let normX = Math.max(0.01, Math.min(0.99, relativeX / actualRenderW));
    const normY = Math.max(0.01, Math.min(0.99, relativeY / actualRenderH));

    // NẾU ĐANG BẬT "LẬT ẢNH" (isFlipped = true / CSS transform scaleX(-1)):
    // Khi người dùng click bên Trái màn hình Web, vị trí trong luồng video gốc thực tế là bên Phải.
    // Bù trừ trục X để gửi tọa độ chuẩn xác về iPhone:
    if (isFlipped) {
      normX = 1.0 - normX;
    }

    setRemoteFocusPoint({ x: clickX, y: clickY });
    if (focusTimeoutRef.current) window.clearTimeout(focusTimeoutRef.current);
    focusTimeoutRef.current = window.setTimeout(() => setRemoteFocusPoint(null), 2000);

    const targetRoom = roomId || stream?.userId || stream?.streamKey || '';
    if (socket) {
      socket.emit('camera_control', {
        roomId: targetRoom,
        action: 'focus',
        x: normX,
        y: normY
      });
    }
  };



  const handleSetRemoteExposure = (bias: number) => {
    setRemoteExposure(bias);
    const targetRoom = roomId || stream?.userId || stream?.streamKey || '';
    if (socket) {
      socket.emit('camera_control', { roomId: targetRoom, action: 'exposure', bias });
    }
    const label = bias > 0 ? `+${bias} EV` : `${bias} EV`;
    showModeNotice('live', `ĐỘ SÁNG ${label}`, `Đã chỉnh bù sáng camera iPhone ${label}`, '');
  };

  const lastEmittedZoomRef = useRef<number>(1.0);

  const emitRemoteZoom = (factor: number) => {
    if (Math.abs(factor - lastEmittedZoomRef.current) < 0.01) return;
    lastEmittedZoomRef.current = factor;
    const targetRoom = roomId || stream?.userId || stream?.streamKey || '';
    if (socket) {
      socket.emit('camera_control', { roomId: targetRoom, action: 'zoom', factor });
    }
  };

  const handleSetRemoteZoom = (factor: number, throttle = false) => {
    // Giới hạn trần zoom cảm biến 4.0x + debounce 200ms khi kéo thanh trượt để giảm tải ISP/H.264 & tránh nóng iPhone
    const clamped = Math.max(1.0, Math.min(4.0, Math.round(factor * 10) / 10));
    setRemoteZoom(clamped);
    remoteZoomRef.current = clamped;
    if (!throttle) {
      if (zoomEmitTimerRef.current) {
        window.clearTimeout(zoomEmitTimerRef.current);
        zoomEmitTimerRef.current = null;
      }
      emitRemoteZoom(clamped);
      return;
    }
    if (zoomEmitTimerRef.current) {
      window.clearTimeout(zoomEmitTimerRef.current);
    }
    zoomEmitTimerRef.current = window.setTimeout(() => {
      zoomEmitTimerRef.current = null;
      emitRemoteZoom(remoteZoomRef.current);
    }, 200);
  };

  const handleSetRemoteZoomRef = useRef(handleSetRemoteZoom);
  handleSetRemoteZoomRef.current = handleSetRemoteZoom;

  useEffect(() => {
    return () => {
      if (zoomEmitTimerRef.current) {
        window.clearTimeout(zoomEmitTimerRef.current);
      }
    };
  }, []);

  // Vị trí & kích thước tuỳ chỉnh của màn hình nhỏ PiP Live (tính theo % x, y từ góc trên-trái và width theo pixel)
  const [pipPos, setPipPos] = useState<{ xPercent: number; yPercent: number } | null>(null);
  const [pipWidth, setPipWidth] = useState<number>(() => {
    if (typeof window !== 'undefined' && window.innerWidth < 640) return 150;
    return 240;
  });
  const [isPipDragging, setIsPipDragging] = useState(false);
  const pipDragStartRef = useRef<{ startX: number; startY: number; origXPercent: number; origYPercent: number; moved: boolean } | null>(null);
  const pipPinchStartRef = useRef<{ initialDistance: number; initialWidth: number } | null>(null);
  const pipResizeStartRef = useRef<{ startX: number; startWidth: number } | null>(null);

  const getTouchDistance = (t1: { clientX: number; clientY: number }, t2: { clientX: number; clientY: number }) => {
    return Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
  };

  // Xử lý kéo thả vị trí (1 ngón tay / chuột) & Phóng to thu nhỏ 2 ngón tay (Pinch-to-Zoom)
  const handlePipMouseDown = (clientX: number, clientY: number) => {
    const container = videoContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();

    const currentX = pipPos ? pipPos.xPercent : Math.max(1, ((rect.width - pipWidth - 16) / rect.width) * 100);
    const currentY = pipPos ? pipPos.yPercent : 3;

    pipDragStartRef.current = {
      startX: clientX,
      startY: clientY,
      origXPercent: currentX,
      origYPercent: currentY,
      moved: false,
    };
    setIsPipDragging(true);

    const onMouseMove = (ev: MouseEvent) => {
      if (!pipDragStartRef.current) return;
      const dx = ev.clientX - pipDragStartRef.current.startX;
      const dy = ev.clientY - pipDragStartRef.current.startY;
      if (Math.abs(dx) > 5 || Math.abs(dy) > 5) {
        pipDragStartRef.current.moved = true;
      }
      const dxPercent = (dx / rect.width) * 100;
      const dyPercent = (dy / rect.height) * 100;

      const pipWidthPercent = (pipWidth / rect.width) * 100;
      const newX = Math.max(0.5, Math.min(99.5 - pipWidthPercent, pipDragStartRef.current.origXPercent + dxPercent));
      const newY = Math.max(0.5, Math.min(85, pipDragStartRef.current.origYPercent + dyPercent));

      setPipPos({ xPercent: newX, yPercent: newY });
    };

    const onMouseUp = () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      setIsPipDragging(false);
      if (pipDragStartRef.current && !pipDragStartRef.current.moved) {
        jumpToLive();
      }
      pipDragStartRef.current = null;
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  const handlePipTouchStart = (e: React.TouchEvent) => {
    const container = videoContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();

    if (e.touches.length === 2) {
      // Bắt đầu chụm / bung 2 ngón tay để thu phóng (Pinch to Zoom)
      const dist = getTouchDistance(e.touches[0], e.touches[1]);
      pipPinchStartRef.current = {
        initialDistance: dist,
        initialWidth: pipWidth,
      };
      pipDragStartRef.current = null;
      setIsPipDragging(false);
      return;
    }

    if (e.touches.length === 1) {
      const currentX = pipPos ? pipPos.xPercent : Math.max(1, ((rect.width - pipWidth - 16) / rect.width) * 100);
      const currentY = pipPos ? pipPos.yPercent : 3;

      pipDragStartRef.current = {
        startX: e.touches[0].clientX,
        startY: e.touches[0].clientY,
        origXPercent: currentX,
        origYPercent: currentY,
        moved: false,
      };
      setIsPipDragging(true);
    }

    let hadPinch = false;

    const onTouchMove = (ev: TouchEvent) => {
      // 1. Nếu đang dùng 2 ngón tay -> Phóng to / Thu nhỏ khung hình
      if (ev.touches.length === 2) {
        ev.preventDefault();
        hadPinch = true;
        if (!pipPinchStartRef.current) {
          pipPinchStartRef.current = {
            initialDistance: getTouchDistance(ev.touches[0], ev.touches[1]),
            initialWidth: pipWidth,
          };
        } else {
          const currentDist = getTouchDistance(ev.touches[0], ev.touches[1]);
          const scale = currentDist / pipPinchStartRef.current.initialDistance;
          const newWidth = Math.max(120, Math.min(520, Math.round(pipPinchStartRef.current.initialWidth * scale)));
          setPipWidth(newWidth);
        }
        return;
      }

      // 2. Nếu đang dùng 1 ngón tay -> Kéo di chuyển vị trí
      if (ev.touches.length === 1 && pipDragStartRef.current && !hadPinch) {
        const dx = ev.touches[0].clientX - pipDragStartRef.current.startX;
        const dy = ev.touches[0].clientY - pipDragStartRef.current.startY;
        if (Math.abs(dx) > 5 || Math.abs(dy) > 5) {
          pipDragStartRef.current.moved = true;
        }
        const dxPercent = (dx / rect.width) * 100;
        const dyPercent = (dy / rect.height) * 100;

        const pipWidthPercent = (pipWidth / rect.width) * 100;
        const newX = Math.max(0.5, Math.min(99.5 - pipWidthPercent, pipDragStartRef.current.origXPercent + dxPercent));
        const newY = Math.max(0.5, Math.min(85, pipDragStartRef.current.origYPercent + dyPercent));

        setPipPos({ xPercent: newX, yPercent: newY });
      }
    };

    const onTouchEnd = (ev: TouchEvent) => {
      if (ev.touches.length === 0) {
        window.removeEventListener('touchmove', onTouchMove);
        window.removeEventListener('touchend', onTouchEnd);
        setIsPipDragging(false);

        if (!hadPinch && pipDragStartRef.current && !pipDragStartRef.current.moved) {
          jumpToLive();
        }
        pipDragStartRef.current = null;
        pipPinchStartRef.current = null;
      }
    };

    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('touchend', onTouchEnd);
  };

  // Xử lý kéo góc để thu phóng to/nhỏ màn PiP
  const handlePipResizeStart = (e: React.MouseEvent | React.TouchEvent) => {
    e.stopPropagation();
    const clientX = 'touches' in e ? e.touches[0].clientX : e.clientX;
    pipResizeStartRef.current = {
      startX: clientX,
      startWidth: pipWidth,
    };

    const onMove = (moveX: number) => {
      if (!pipResizeStartRef.current) return;
      const dx = moveX - pipResizeStartRef.current.startX;
      const newWidth = Math.max(120, Math.min(480, pipResizeStartRef.current.startWidth + dx));
      setPipWidth(newWidth);
    };

    const onMouseMove = (ev: MouseEvent) => onMove(ev.clientX);
    const onTouchMove = (ev: TouchEvent) => {
      if (ev.touches[0]) onMove(ev.touches[0].clientX);
    };

    const onEnd = () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onEnd);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onEnd);
      pipResizeStartRef.current = null;
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onEnd);
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('touchend', onEnd);
  };

  // Nút bấm nhanh đổi kích thước (Chu kỳ: Nhỏ 150px -> Vừa 240px -> To 340px)
  const cyclePipSize = (e: React.MouseEvent | React.TouchEvent) => {
    e.stopPropagation();
    setPipWidth((prev) => {
      if (prev < 190) return 240;
      if (prev < 290) return 340;
      return 150;
    });
  };

  // Nút bấm nhanh đổi góc (Trái <-> Phải)
  const togglePipCorner = (e: React.MouseEvent | React.TouchEvent) => {
    e.stopPropagation();
    setPipPos((prev) => {
      const container = videoContainerRef.current;
      const rect = container?.getBoundingClientRect();
      const currentX = prev ? prev.xPercent : 75;
      const pipWidthPercent = rect ? (pipWidth / rect.width) * 100 : 25;
      const newX = currentX > 40 ? 1.5 : Math.max(1.5, 98.5 - pipWidthPercent);
      return {
        xPercent: newX,
        yPercent: prev ? prev.yPercent : 3,
      };
    });
  };



  // Fullscreen state & ref giống YouTube
  const playerContainerRef = useRef<HTMLDivElement | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isLiveKeypadOpen, setIsLiveKeypadOpen] = useState(false);

  const setFullscreenState = (fs: boolean) => {
    setIsFullscreen(fs);
    onFullscreenChange?.(fs);
  };

  const toggleFullscreen = () => {
    const elem = playerContainerRef.current;
    if (!elem) return;

    const isCurrentlyFullscreen = !!(
      document.fullscreenElement ||
      (document as any).webkitFullscreenElement ||
      (document as any).mozFullScreenElement ||
      (document as any).msFullscreenElement ||
      isFullscreen
    );

    if (!isCurrentlyFullscreen) {
      if (elem.requestFullscreen) {
        elem.requestFullscreen().catch(() => {
          setFullscreenState(true);
        });
      } else if ((elem as any).webkitRequestFullscreen) {
        (elem as any).webkitRequestFullscreen();
      } else if ((elem as any).webkitEnterFullscreen) {
        const activeVid = (isLiveRef.current && hasLiveFrame) ? liveVideoRef.current : replayVideoRef.current;
        if (activeVid && (activeVid as any).webkitEnterFullscreen) {
          (activeVid as any).webkitEnterFullscreen();
        } else {
          setFullscreenState(true);
        }
      } else {
        setFullscreenState(true);
      }
    } else {
      if (document.exitFullscreen) {
        document.exitFullscreen().catch(() => {});
      } else if ((document as any).webkitExitFullscreen) {
        (document as any).webkitExitFullscreen();
      }
      setFullscreenState(false);
    }
  };

  useEffect(() => {
    const handleFsChange = () => {
      const isFs = !!(
        document.fullscreenElement ||
        (document as any).webkitFullscreenElement ||
        (document as any).mozFullScreenElement
      );
      setFullscreenState(isFs);
    };

    document.addEventListener('fullscreenchange', handleFsChange);
    document.addEventListener('webkitfullscreenchange', handleFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFsChange);
      document.removeEventListener('webkitfullscreenchange', handleFsChange);
    };
  }, []);

  useEffect(() => {
    if (isFullscreen) {
      document.body.style.overflow = 'hidden';
      setIsLiveKeypadOpen(true);
    } else {
      document.body.style.overflow = '';
      setIsLiveKeypadOpen(false);
    }
    return () => {
      document.body.style.overflow = '';
    };
  }, [isFullscreen]);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [hlsWindowStart, setHlsWindowStart] = useState<number>(0);
  const [hlsLiveEdge, setHlsLiveEdge] = useState<number>(0);
  const hlsLiveEdgeRef = useRef<number>(0);
  hlsLiveEdgeRef.current = hlsLiveEdge;
  const playbackRateRef = useRef<number>(1.0);
  playbackRateRef.current = playbackRate;
  // Khi xem lại, cạnh phải của timeline là thời điểm người dùng rời Live. Không dùng
  // live edge đang tiếp tục tăng, nếu không nút tua sẽ "trôi" khỏi các frame cũ.
  const [frozenTimeline, setFrozenTimeline] = useState<FrozenTimeline | null>(null);
  const frozenTimelineRef = useRef<FrozenTimeline | null>(null);

  const updateFrozenTimeline = (ft: FrozenTimeline | null | ((prev: FrozenTimeline | null) => FrozenTimeline | null)) => {
    const next = typeof ft === 'function' ? ft(frozenTimelineRef.current) : ft;
    frozenTimelineRef.current = next;
    setFrozenTimeline(next);
  };
  const [sourceIsPortrait, setSourceIsPortrait] = useState(true);
  sourceIsPortraitRef.current = sourceIsPortrait;
  const [liveElapsedSeconds, setLiveElapsedSeconds] = useState<number>(0);

  // Bộ đếm thời gian thực khi đang phát Live (YouTube-style timeline)
  // Khi đang ở chế độ Replay (!isLiveRef.current), tạm ngưng re-render mỗi 500ms để dành 100% main thread vẽ mượt 120fps.
  useEffect(() => {
    if (!stream?.startedAt) {
      setLiveElapsedSeconds(0);
      return;
    }
    const startedMs = new Date(stream.startedAt).getTime();
    const updateElapsed = () => {
      if (!isLiveRef.current) return;
      const now = Date.now();
      const elapsed = Math.max(0, (now - startedMs) / 1000);
      setLiveElapsedSeconds(elapsed);
    };
    updateElapsed();
    const timer = setInterval(updateElapsed, 500);
    return () => clearInterval(timer);
  }, [stream?.startedAt]);

  // Text Overlays state (giữ nguyên UX cũ)
  const [textOverlays, setTextOverlays] = useState<TextOverlay[]>(() => {
    try {
      const saved = localStorage.getItem('live_text_overlays_' + (roomId || 'default'));
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });
  const [isTextOverlayOpen, setIsTextOverlayOpen] = useState(false);
  const [newTextContent, setNewTextContent] = useState<string>('');
  const [newTextColor, setNewTextColor] = useState<string>('#fbbf24');
  const [newTextSize, setNewTextSize] = useState<number>(20);

  useEffect(() => {
    try {
      localStorage.setItem('live_text_overlays_' + (roomId || 'default'), JSON.stringify(textOverlays));
    } catch {}
  }, [textOverlays, roomId]);

  useEffect(() => {
    try {
      const saved = localStorage.getItem('live_text_overlays_' + (roomId || 'default'));
      setTextOverlays(saved ? JSON.parse(saved) : []);
    } catch {}
  }, [roomId]);

  const handleAddTextOverlay = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const textToAdd = newTextContent.trim();
    if (!textToAdd) return;

    const newId = 'txt-' + Date.now();
    const newOverlay: TextOverlay = {
      id: newId,
      text: textToAdd,
      x: 18 + (textOverlays.length * 6) % 50,
      y: 18 + (textOverlays.length * 8) % 50,
      color: newTextColor,
      fontSize: newTextSize,
      bgColor: 'rgba(0,0,0,0.65)'
    };
    setTextOverlays((prev) => [...prev, newOverlay]);
    setNewTextContent('');
  };

  const handleUpdateTextOverlay = (id: string, updates: Partial<TextOverlay>) => {
    setTextOverlays((prev) =>
      prev.map((o) => (o.id === id ? { ...o, ...updates } : o))
    );
  };

  const handleDeleteTextOverlay = (id: string) => {
    setTextOverlays((prev) => prev.filter((o) => o.id !== id));
  };

  const handleStartDrag = (e: React.MouseEvent, id: string) => {
    e.preventDefault();
    const container = videoContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();

    const targetOverlay = textOverlays.find((o) => o.id === id);
    if (!targetOverlay) return;

    const startMouseX = e.clientX;
    const startMouseY = e.clientY;
    const startX = targetOverlay.x;
    const startY = targetOverlay.y;

    const onMouseMove = (moveEvent: MouseEvent) => {
      const deltaX = ((moveEvent.clientX - startMouseX) / rect.width) * 100;
      const deltaY = ((moveEvent.clientY - startMouseY) / rect.height) * 100;
      const newX = Math.max(0, Math.min(88, startX + deltaX));
      const newY = Math.max(0, Math.min(88, startY + deltaY));

      setTextOverlays((prev) =>
        prev.map((o) => (o.id === id ? { ...o, x: newX, y: newY } : o))
      );
    };

    const onMouseUp = () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  const handleStartTouchDrag = (e: React.TouchEvent, id: string) => {
    const container = videoContainerRef.current;
    if (!container || !e.touches[0]) return;
    const rect = container.getBoundingClientRect();
    const targetOverlay = textOverlays.find((o) => o.id === id);
    if (!targetOverlay) return;

    const startTouchX = e.touches[0].clientX;
    const startTouchY = e.touches[0].clientY;
    const startX = targetOverlay.x;
    const startY = targetOverlay.y;

    const onTouchMove = (moveEvent: TouchEvent) => {
      if (!moveEvent.touches[0]) return;
      const deltaX = ((moveEvent.touches[0].clientX - startTouchX) / rect.width) * 100;
      const deltaY = ((moveEvent.touches[0].clientY - startTouchY) / rect.height) * 100;
      const newX = Math.max(0, Math.min(88, startX + deltaX));
      const newY = Math.max(0, Math.min(88, startY + deltaY));

      setTextOverlays((prev) =>
        prev.map((o) => (o.id === id ? { ...o, x: newX, y: newY } : o))
      );
    };

    const onTouchEnd = () => {
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onTouchEnd);
    };

    window.addEventListener('touchmove', onTouchMove);
    window.addEventListener('touchend', onTouchEnd);
  };

  const [detectedServerUrl, setDetectedServerUrl] = useState<string>(() => resolveServerUrl());
  const [hlsBaseUrl, setHlsBaseUrl] = useState<string>('');
  const [replayHlsBaseUrl, setReplayHlsBaseUrl] = useState<string>('');
  const [copied, setCopied] = useState(false);
  const [selectedResolution, setSelectedResolution] = useState<'auto' | '720p' | '480p' | '360p'>(() => {
    try {
      return (localStorage.getItem('player_resolution') as any) || 'auto';
    } catch {
      return 'auto';
    }
  });
  const [autoResolution, setAutoResolution] = useState<'720p' | '480p' | '360p'>('720p');
  const activeResolution = selectedResolution === 'auto' ? autoResolution : selectedResolution;
  const [isResMenuOpen, setIsResMenuOpen] = useState(false);
  const resMenuRef = useRef<HTMLDivElement | null>(null);

  // Tự động thích ứng mạng (ABR - Adaptive Bitrate kiểu YouTube):
  // Khi chọn 'auto', theo dõi WebRTC stats delta để hạ xuống 360p khi mạng yếu và tự nâng lại khi mạng khỏe
  useEffect(() => {
    if (selectedResolution !== 'auto') return;

    let lastPacketsLost = -1;
    let lastPacketsReceived = -1;
    let consecutiveBad = 0;
    let consecutiveGood = 0;

    const interval = setInterval(async () => {
      const pc = peerConnectionRef.current;
      if (!pc || pc.connectionState !== 'connected') return;

      try {
        const stats = await pc.getStats();
        let currentLost = 0;
        let currentRecv = 0;

        stats.forEach((report) => {
          if (report.type === 'inbound-rtp' && report.kind === 'video') {
            currentLost = report.packetsLost || 0;
            currentRecv = report.packetsReceived || 0;
          }
        });

        // Lần đầu tiên ghi nhận mốc gốc để tính delta, tránh nhảy nhầm do số tích lũy ban đầu
        if (lastPacketsLost < 0 || lastPacketsReceived < 0) {
          lastPacketsLost = currentLost;
          lastPacketsReceived = currentRecv;
          return;
        }

        const deltaLost = Math.max(0, currentLost - lastPacketsLost);
        const deltaRecv = Math.max(0, currentRecv - lastPacketsReceived);
        lastPacketsLost = currentLost;
        lastPacketsReceived = currentRecv;

        const totalDelta = deltaLost + deltaRecv;
        const lossRatio = totalDelta > 20 ? deltaLost / totalDelta : 0;

        // Nếu rớt gói > 5% trong 2 chu kỳ liên tiếp (~6s) -> hạ xuống 360p để chống khựng
        if (lossRatio > 0.05) {
          consecutiveBad++;
          consecutiveGood = 0;
          if (consecutiveBad >= 2) {
            setAutoResolution('360p');
          }
        } else {
          consecutiveBad = 0;
          consecutiveGood++;
          // Nếu mạng ổn định liên tục trong 15s (5 chu kỳ không rớt gói) -> nâng lên 720p
          if (consecutiveGood >= 5) {
            setAutoResolution('720p');
          }
        }
      } catch {}
    }, 3000);

    return () => clearInterval(interval);
  }, [selectedResolution]);

  useEffect(() => {
    if (!isResMenuOpen) return;
    const handleClickOutside = (e: MouseEvent | TouchEvent) => {
      if (resMenuRef.current && !resMenuRef.current.contains(e.target as Node)) {
        setIsResMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('touchstart', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('touchstart', handleClickOutside);
    };
  }, [isResMenuOpen]);

  const whepUrl = stream?.streamKey
    ? (() => {
        try {
          const endpoint = new URL(detectedServerUrl);
          const pathKey = stream.streamKey;
          const rawKey = pathKey.replace(/^live\//, '');
          if (typeof window !== 'undefined' && window.location.origin) {
            return `${window.location.origin}/api/whep/${encodeURIComponent(rawKey)}`;
          }
          const normalizedPath = pathKey.startsWith('live/') ? pathKey : `live/${pathKey}`;
          if (endpoint.protocol === 'https:' || (typeof window !== 'undefined' && window.location.protocol === 'https:')) {
            endpoint.protocol = 'https:';
            if (typeof window !== 'undefined' && window.location.hostname) {
              endpoint.hostname = window.location.hostname; // chỉ lấy hostname, không lấy port
            }
            endpoint.port = '8889'; // Nginx SSL :8889 → MediaMTX :8888
            endpoint.pathname = `/${normalizedPath}/whep`;
          } else {
            endpoint.port = '8889';
            endpoint.pathname = `/${normalizedPath}/whep`;
          }
          endpoint.search = '';
          return endpoint.toString();
        } catch {
          return '';
        }
      })()
    : '';

  useEffect(() => {
    fetch('/api/server-info')
      .then((res) => res.json())
      .then((data) => {
        console.log('[LivePlayer] /api/server-info trả về:', data);
        if (data && data.serverUrl) {
          setDetectedServerUrl(resolveServerUrl(data.serverUrl));
        }
        if (data && data.hlsBaseUrl) {
          setHlsBaseUrl(data.hlsBaseUrl);
        } else {
          console.warn('[LivePlayer] /api/server-info KHÔNG có hlsBaseUrl — video sẽ không thể load vì thiếu URL gốc HLS.');
        }
        if (data && data.replayHlsBaseUrl) setReplayHlsBaseUrl(data.replayHlsBaseUrl);
      })
      .catch((err) => {
        console.error('[LivePlayer] Gọi /api/server-info thất bại (server chưa chạy, sai URL, hoặc CORS):', err);
      });
  }, []);

  const handleCopyServerUrl = () => {
    navigator.clipboard.writeText(detectedServerUrl).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }).catch(() => {});
  };

  // Socket.IO chỉ còn dùng để nhận stream lifecycle + room metadata. Video đi qua HLS playlist.
  useEffect(() => {
    if (!socket) return;

    const handleInitialState = (data: any) => {
      if (data && data.roomId && roomId && data.roomId !== roomId) return;
      console.log('[LivePlayer] Socket initial_state:', data);
      if (data && data.serverUrl) {
        setDetectedServerUrl(resolveServerUrl(data.serverUrl));
      }
      if (data && data.hlsBaseUrl) {
        setHlsBaseUrl(data.hlsBaseUrl);
      }
      if (data && data.replayHlsBaseUrl) setReplayHlsBaseUrl(data.replayHlsBaseUrl);
    };

    const onRoundFinished = () => {
      handleRoundFinishedRef.current();
    };

    const onDeviceTelemetry = (data: any) => {
      if (data) {
        setPhoneStats(data);
      }
    };

    socket.on('initial_state', handleInitialState);
    socket.on('round_finished', onRoundFinished);
    socket.on('device_telemetry', onDeviceTelemetry);

    return () => {
      socket.off('initial_state', handleInitialState);
      socket.off('round_finished', onRoundFinished);
      socket.off('device_telemetry', onDeviceTelemetry);
    };
  }, [socket, roomId, stream?.streamKey, stream?.status]);

  // Định kỳ đo Ping và Bitrate từ Web tới Server
  useEffect(() => {
    let timer: number | null = null;
    let lastBytes = 0;
    let lastTime = performance.now();

    const measureStats = async () => {
      const pc = peerConnectionRef.current;
      if (pc && (pc.connectionState === 'connected' || pc.iceConnectionState === 'connected')) {
        try {
          const stats = await pc.getStats();
          stats.forEach((report) => {
            if (report.type === 'candidate-pair' && (report.state === 'succeeded' || (report as any).nominated)) {
              if (typeof report.currentRoundTripTime === 'number') {
                setWebPing(Math.max(1, Math.round(report.currentRoundTripTime * 1000)));
              }
            }
            if (report.type === 'inbound-rtp' && report.kind === 'video') {
              const now = performance.now();
              const bytes = (report as any).bytesReceived || 0;
              if (lastBytes > 0 && now > lastTime) {
                const bitRate = ((bytes - lastBytes) * 8) / ((now - lastTime) / 1000) / (1024 * 1024);
                if (bitRate >= 0 && bitRate < 200) {
                  setWebBitrate(bitRate);
                }
              }
              lastBytes = bytes;
              lastTime = now;
            }
          });
        } catch {}
      } else {
        if (socket && socket.connected) {
          const t0 = performance.now();
          socket.emit('ping_check', () => {
            const rtt = Math.round(performance.now() - t0);
            setWebPing(Math.max(1, rtt));
          });
        }
      }
    };

    timer = window.setInterval(measureStats, 1500);
    measureStats();
    return () => {
      if (timer) window.clearInterval(timer);
    };
  }, [socket]);

  // Khi phiên stream kết thúc hoặc được mở ở trạng thái ENDED:
  // Tự động chuyển sang chế độ Replay để người dùng có thể xem lại toàn bộ video/DVR
  useEffect(() => {
    if (stream?.status === 'ENDED') {
      isLiveRef.current = false;
      setIsLive(false);
    }
  }, [stream?.status]);

  // Khi không còn stream (hoặc stream đã bị xóa khi kết thúc phiên): dọn dẹp sạch toàn bộ video và mốc tua
  useEffect(() => {
    if (!stream) {
      if (replayVideoRef.current) {
        replayVideoRef.current.removeAttribute('src');
        replayVideoRef.current.load();
      }
      if (liveVideoRef.current) {
        liveVideoRef.current.removeAttribute('src');
        liveVideoRef.current.load();
      }
      if (hlsRef.current) {
        try { hlsRef.current.destroy(); } catch {}
        hlsRef.current = null;
      }
      if (peerConnectionRef.current) {
        try { peerConnectionRef.current.close(); } catch {}
        peerConnectionRef.current = null;
      }
      loadedStreamKeyRef.current = null;
      setHasFrame(false);
      setHasLiveFrame(false);
      setCurrentTime(0);
      setDuration(0);
      setHlsWindowStart(0);
      setHlsLiveEdge(0);
      setLiveElapsedSeconds(0);
      setDragRatio(null);
      dragRatioRef.current = null;
      updateFrozenTimeline(null);
      setIsLive(true);
      isLiveRef.current = true;
    }
  }, [stream]);

  // WebRTC Live player (WHEP). Kết nối trực tiếp để xem trực tiếp siêu tốc độ (<0.2s)
  // Chỉ kết nối khi luồng đang LIVE thực sự (tránh báo lỗi 404 WHEP khi app iPhone tắt/dừng live)
  useEffect(() => {
    const video = liveVideoRef.current;
    if (!video || !whepUrl || stream?.status === 'ENDED') return;

    let cancelled = false;
    let peer: RTCPeerConnection | null = null;
    let sessionUrl: string | null = null;

    if (loadedStreamKeyRef.current !== stream?.streamKey) {
      loadedStreamKeyRef.current = stream?.streamKey || null;
      setPlaybackRate(1.0);
      setHasFrame(false);
      setHasLiveFrame(false);
      video.playbackRate = 1.0;
    }

    const waitForIceGathering = (connection: RTCPeerConnection) => new Promise<void>((resolve) => {
      if (connection.iceGatheringState === 'complete') return resolve();
      const timeout = window.setTimeout(resolve, 250);
      connection.addEventListener('icegatheringstatechange', () => {
        if (connection.iceGatheringState === 'complete') {
          window.clearTimeout(timeout);
          resolve();
        }
      }, { once: true });
    });

    const waitForVideoTrack = (connection: RTCPeerConnection, alreadyReceived: () => boolean) => new Promise<void>((resolve, reject) => {
      if (alreadyReceived()) {
        resolve();
        return;
      }
      const timeout = window.setTimeout(() => {
        cleanup();
        reject(new Error('WebRTC không nhận được video track trong 6 giây'));
      }, 6000);

      const cleanup = () => {
        window.clearTimeout(timeout);
        connection.removeEventListener('track', onTrack);
        connection.removeEventListener('connectionstatechange', onConnectionStateChange);
      };
      const onTrack = (event: RTCTrackEvent) => {
        if (event.track.kind !== 'video') return;
        cleanup();
        resolve();
      };
      const onConnectionStateChange = () => {
        if (connection.connectionState === 'failed' || connection.connectionState === 'closed') {
          cleanup();
          reject(new Error(`WebRTC connection ${connection.connectionState}`));
        }
      };

      connection.addEventListener('track', onTrack);
      connection.addEventListener('connectionstatechange', onConnectionStateChange);
    });

    const connect = async () => {
      for (let attempt = 1; !cancelled; attempt++) {
        try {
          peer = new RTCPeerConnection();
          peerConnectionRef.current = peer;
          let receivedVideoTrack = false;
          peer.addTransceiver('video', { direction: 'recvonly' });
          peer.ontrack = (event) => {
            const { streams, receiver } = event;
            // Đồng bộ nhịp hiển thị WebRTC Live (0.55s) khớp 1:1 với nhịp đóng gói segment HLS 0.5s:
            // 1. Khi bấm Slow từ Live, khung hình đang thấy trên Live vừa kịp nạp xong vào RAM của HLS -> Dính khớp chuẩn từng frame!
            // 2. Tạo đệm Jitter Buffer 550ms giúp luồng Live WebRTC mượt tuyệt đối, triệt tiêu hoàn toàn hiện tượng giật/khựng gói UDP.
            try {
              const anyReceiver = receiver as any;
              if (anyReceiver && 'playoutDelayHint' in anyReceiver) {
                anyReceiver.playoutDelayHint = 0.06;
              }
              if (anyReceiver && 'jitterBufferTarget' in anyReceiver) {
                anyReceiver.jitterBufferTarget = 60;
              }
            } catch {}
            if (cancelled || !streams[0]) return;
            const stream = streams[0];
            const audioTracks = stream.getAudioTracks();
            if (audioTracks.length > 0) {
              audioTracks.forEach((t) => { t.enabled = true; });
            }
            if (event.track.kind === 'video') {
              receivedVideoTrack = true;
            }
            console.log(`[LivePlayer] WebRTC ontrack: kind=${event.track.kind}, id=${event.track.id}, audioTracks=${audioTracks.length}`);
            if (video.srcObject !== stream) {
              video.srcObject = stream;
            }
            video.muted = isMuted;
            setHasLiveFrame(true);
            setHasFrame(true);
            video.play().catch((err) => {
              if (err.name === 'AbortError') {
                console.log('[LivePlayer] WebRTC play() AbortError (bỏ qua vì đang tiếp tục nạp stream)');
                return;
              }
              console.warn('[LivePlayer] Autoplay WebRTC ban đầu bị chặn (cần tương tác người dùng):', err);
              video.muted = true;
              video.play().catch(() => {});
              const unlockOnGesture = () => {
                if (liveVideoRef.current) {
                  liveVideoRef.current.muted = false;
                  liveVideoRef.current.play().catch(() => {});
                }
                setIsMuted(false);
                window.removeEventListener('pointerdown', unlockOnGesture, true);
                window.removeEventListener('keydown', unlockOnGesture, true);
              };
              window.addEventListener('pointerdown', unlockOnGesture, true);
              window.addEventListener('keydown', unlockOnGesture, true);
            });
            const track = streams[0].getVideoTracks()[0];
            if (track) {
              track.onended = () => {
                console.log('[LivePlayer] WebRTC video track ended');
                setHasLiveFrame(false);
                const hasPendingSchedule = Boolean(scheduledSlowRef.current && !scheduledSlowRef.current.triggered);
                if (isLiveRef.current && replayVideoRef.current && !hasPendingSchedule) {
                  const rv = replayVideoRef.current;
                  rv.muted = isMuted;
                  rv.playbackRate = 1.0;
                  if (hlsRef.current) {
                    hlsRef.current.config.liveMaxLatencyDuration = 3.0;
                    try { hlsRef.current.startLoad(-1); } catch {}
                  }
                  const targetEdge = Math.max(
                    hlsLiveEdgeRef.current,
                    rv.buffered.length > 0 ? rv.buffered.end(rv.buffered.length - 1) : 0
                  );
                  if (targetEdge > 0 && (targetEdge - rv.currentTime > 2.0 || rv.currentTime === 0)) {
                    rv.currentTime = Math.max(0, targetEdge - 1.0);
                  }
                  rv.play().catch(() => {});
                }
                if (!cancelled) {
                  setTimeout(() => {
                    if (!cancelled) setWebrtcReconnectCount((c) => c + 1);
                  }, 1000);
                }
              };
            }
          };
          const offer = await peer.createOffer();
          await peer.setLocalDescription(offer);
          await waitForIceGathering(peer);
          const response = await fetch(whepUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/sdp', Accept: 'application/sdp' },
            body: peer.localDescription?.sdp
          });
          if (!response.ok) throw new Error(`WHEP HTTP ${response.status}`);
          const location = response.headers.get('location');
          sessionUrl = location ? new URL(location, whepUrl).toString() : null;
          await peer.setRemoteDescription({ type: 'answer', sdp: await response.text() });
          await waitForVideoTrack(peer, () => receivedVideoTrack);
          console.log('[LivePlayer] WebRTC live connected:', whepUrl);

          const resumeHlsFallbackIfLive = () => {
            setHasLiveFrame(false);
            const hasPendingSchedule = Boolean(scheduledSlowRef.current && !scheduledSlowRef.current.triggered);
            if (isLiveRef.current && replayVideoRef.current && !hasPendingSchedule) {
              const rv = replayVideoRef.current;
              rv.muted = isMuted;
              rv.playbackRate = 1.0;
              if (hlsRef.current) {
                hlsRef.current.config.liveMaxLatencyDuration = 3.0;
                try { hlsRef.current.startLoad(-1); } catch {}
              }
              const targetEdge = Math.max(
                hlsLiveEdgeRef.current,
                rv.buffered.length > 0 ? rv.buffered.end(rv.buffered.length - 1) : 0
              );
              if (targetEdge > 0 && (targetEdge - rv.currentTime > 2.0 || rv.currentTime === 0)) {
                rv.currentTime = Math.max(0, targetEdge - 1.0);
              }
              rv.play().catch(() => {});
            }
          };

          peer.onconnectionstatechange = () => {
            console.log('[LivePlayer] WebRTC connectionState:', peer?.connectionState);
            if (peer?.connectionState === 'failed' || peer?.connectionState === 'disconnected') {
              resumeHlsFallbackIfLive();
              if (!cancelled) {
                setTimeout(() => {
                  if (!cancelled) setWebrtcReconnectCount((c) => c + 1);
                }, 1000);
              }
            }
          };
          peer.oniceconnectionstatechange = () => {
            console.log('[LivePlayer] WebRTC iceConnectionState:', peer?.iceConnectionState);
            if (peer?.iceConnectionState === 'failed' || peer?.iceConnectionState === 'disconnected') {
              resumeHlsFallbackIfLive();
              if (!cancelled) {
                setTimeout(() => {
                  if (!cancelled) setWebrtcReconnectCount((c) => c + 1);
                }, 1000);
              }
            }
          };
          return;
        } catch (error) {
          if (sessionUrl) fetch(sessionUrl, { method: 'DELETE' }).catch(() => {});
          sessionUrl = null;
          peer?.close();
          peer = null;
          peerConnectionRef.current = null;
          console.log(`[LivePlayer] WHEP chưa sẵn sàng (lần ${attempt}, sẽ thử lại):`, error);
          await new Promise((resolve) => window.setTimeout(resolve, 150));
        }
      }
    };

    const onLiveReady = () => {
      setHasLiveFrame(true);
      setHasFrame(true);
      if (isLiveRef.current && replayVideoRef.current) {
        // Tối ưu Mobile/Tablet: Dừng decoder replay video khi Live sẵn sàng để dồn 100% phần cứng cho WebRTC Live
        replayVideoRef.current.pause();
      }
      // Giữ HLS ở chế độ rolling window siêu nhẹ (chỉ bám sát 2s cuối của mép Live)
    };
    const onLiveVideoResize = () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        const isPortrait = video.videoHeight > video.videoWidth;
        setSourceIsPortrait(isPortrait);
        setStreamDimensions({ width: video.videoWidth, height: video.videoHeight });
        console.log(`[LivePlayer] WebRTC video dimensions: ${video.videoWidth}x${video.videoHeight} (isPortrait: ${isPortrait})`);
      }
    };
    video.addEventListener('loadeddata', onLiveReady);
    video.addEventListener('canplay', onLiveReady);
    video.addEventListener('playing', onLiveReady);
    video.addEventListener('loadedmetadata', onLiveVideoResize);
    video.addEventListener('resize', onLiveVideoResize);

    connect();
    return () => {
      cancelled = true;
      video.removeEventListener('loadeddata', onLiveReady);
      video.removeEventListener('canplay', onLiveReady);
      video.removeEventListener('playing', onLiveReady);
      video.removeEventListener('loadedmetadata', onLiveVideoResize);
      video.removeEventListener('resize', onLiveVideoResize);
      peer?.close();
      peerConnectionRef.current = null;
      video.srcObject = null;
      if (sessionUrl) fetch(sessionUrl, { method: 'DELETE' }).catch(() => {});
    };
  }, [whepUrl, webrtcReconnectCount]);

  // Điều khiển play/pause và âm thanh khi chuyển chế độ Live <-> Replay
  useEffect(() => {
    if (isLive) {
      if (hasLiveFrame && liveVideoRef.current) {
        liveVideoRef.current.muted = isMuted;
        liveVideoRef.current.play().catch(() => {});
        if (replayVideoRef.current) {
          // Tối ưu Mobile/Tablet: Dừng hẳn decoder HLS khi đang xem Live để tránh nghẽn GPU/decoder
          replayVideoRef.current.pause();
        }
      } else if (replayVideoRef.current) {
        // Fallback: nếu không có WebRTC, HLS phát trực tiếp tại live edge
        const video = replayVideoRef.current;
        video.muted = isMuted;
        video.playbackRate = 1.0;
        if (video.seekable.length > 0) {
          const end = video.seekable.end(video.seekable.length - 1);
          if (video.currentTime < end - 2 || video.currentTime === 0) {
            video.currentTime = Math.max(0, end - 0.8);
          }
        }
        video.play().catch(() => {});
      }
    } else {
      // Khi tua: Replay video tắt tiếng để tránh méo tiếng khi chạy chậm
      if (replayVideoRef.current) {
        replayVideoRef.current.muted = true;
        replayVideoRef.current.play().catch(() => {});
      }
      // Live video trong màn nhỏ PiP góc vẫn chạy realtime, âm thanh theo cài đặt isMuted
      if (liveVideoRef.current) {
        liveVideoRef.current.muted = isMuted;
        liveVideoRef.current.play().catch(() => {});
      }
    }
  }, [isLive, hasLiveFrame, isMuted]);

  // Luôn đồng bộ playbackRate vào replayVideoRef khi chọn tốc độ (kể cả 1.0x) hoặc đổi chế độ
  useEffect(() => {
    if (replayVideoRef.current) {
      replayVideoRef.current.playbackRate = isLive ? 1.0 : playbackRate;
    }
  }, [playbackRate, isLive]);

  const webrtcFlushTimerRef = useRef<number | null>(null);
  const webrtcVerifyTimerRef = useRef<number | null>(null);
  const slowEnteredAtRef = useRef<number>(0);
  const lastWebRtcHardFlushAtRef = useRef<number>(0);

  const setWebRtcJitterTarget = (delaySec: number) => {
    const pc = peerConnectionRef.current;
    if (!pc) return;
    try {
      const receivers = pc.getReceivers ? pc.getReceivers() : [];
      for (const receiver of receivers) {
        if (receiver.track?.kind !== 'video') continue;
        const anyReceiver = receiver as any;
        if ('playoutDelayHint' in anyReceiver) {
          anyReceiver.playoutDelayHint = delaySec;
        }
        if ('jitterBufferTarget' in anyReceiver) {
          anyReceiver.jitterBufferTarget = Math.round(delaySec * 1000);
        }
      }
    } catch {}
  };

  // Xả tức thì Jitter Buffer + hàng đợi giải mã <video> của WebRTC khi quay từ Slow-Mo về Live
  const flushWebRtcLiveDelay = (reason: string, forceDecoderFlush = false) => {
    setWebRtcJitterTarget(0);
    if (webrtcFlushTimerRef.current !== null) {
      window.clearTimeout(webrtcFlushTimerRef.current);
      webrtcFlushTimerRef.current = null;
    }
    webrtcFlushTimerRef.current = window.setTimeout(() => {
      webrtcFlushTimerRef.current = null;
      if (isLiveRef.current) {
        setWebRtcJitterTarget(0.06);
      }
    }, 650);

    const lv = liveVideoRef.current;
    if (forceDecoderFlush && lv && lv.srcObject instanceof MediaStream) {
      const streamObj = lv.srcObject;
      try {
        // Re-attach MediaStream (0ms mạng) để ép Chromium/Safari xả sạch khung hình bị dồn trong decoder queue
        lv.srcObject = null;
        lv.srcObject = streamObj;
        lv.muted = isMuted;
        lv.playbackRate = 1.0;
        lv.play().catch(() => {});
        console.log(`[LivePlayer] ⚡ Đã xả decoder queue WebRTC Live (${reason})`);
      } catch {}
    }

    // Sau 800ms hậu kiểm bằng WebRTC getStats() thật: nếu hàng đợi mạng/jitter vẫn > 1.1s -> nối lại WHEP tức thì
    if (webrtcVerifyTimerRef.current !== null) {
      window.clearTimeout(webrtcVerifyTimerRef.current);
      webrtcVerifyTimerRef.current = null;
    }
    if (forceDecoderFlush) {
      webrtcVerifyTimerRef.current = window.setTimeout(async () => {
        webrtcVerifyTimerRef.current = null;
        if (!isLiveRef.current) return;
        const pc = peerConnectionRef.current;
        if (!pc || pc.connectionState !== 'connected') {
          setWebrtcReconnectCount((c) => c + 1);
          return;
        }
        try {
          const s1 = await pc.getStats();
          let d1 = 0, e1 = 0, f1 = 0, r1 = 0;
          s1.forEach((rep: any) => {
            if (rep.type === 'inbound-rtp' && rep.kind === 'video') {
              d1 = rep.jitterBufferDelay || 0;
              e1 = rep.jitterBufferEmittedCount || 0;
              f1 = rep.framesDecoded || 0;
              r1 = rep.framesReceived || 0;
            }
          });
          await new Promise((res) => window.setTimeout(res, 600));
          if (!isLiveRef.current || peerConnectionRef.current !== pc) return;
          const s2 = await pc.getStats();
          let d2 = 0, e2 = 0, f2 = 0, r2 = 0;
          s2.forEach((rep: any) => {
            if (rep.type === 'inbound-rtp' && rep.kind === 'video') {
              d2 = rep.jitterBufferDelay || 0;
              e2 = rep.jitterBufferEmittedCount || 0;
              f2 = rep.framesDecoded || 0;
              r2 = rep.framesReceived || 0;
            }
          });
          const de = e2 - e1;
          const avgJbMs = de > 0 ? ((d2 - d1) / de) * 1000 : 0;
          const stalledDecoder = (r2 - r1) > 10 && (f2 - f1) === 0;
          const nowMs = Date.now();
          if ((avgJbMs > 1100 || stalledDecoder) && nowMs - lastWebRtcHardFlushAtRef.current > 4000) {
            lastWebRtcHardFlushAtRef.current = nowMs;
            console.warn(`[LivePlayer] 🔄 WebRTC hậu kiểm vẫn trễ (${Math.round(avgJbMs)}ms, stalled=${stalledDecoder}) -> reconnect WHEP cắt trễ!`);
            setWebrtcReconnectCount((c) => c + 1);
          }
        } catch {}
      }, 800);
    }
  };

  useEffect(() => {
    return () => {
      if (webrtcFlushTimerRef.current !== null) window.clearTimeout(webrtcFlushTimerRef.current);
      if (webrtcVerifyTimerRef.current !== null) window.clearTimeout(webrtcVerifyTimerRef.current);
    };
  }, []);

  // Bộ canh chống tích tụ delay (Live Catch-up Watchdog):
  // Theo dõi trực tiếp WebRTC getStats() jitterBufferDelay thật (vì lv.buffered.length luôn = 0 với MediaStream!)
  // và giữ PiP ở jitterBufferTarget = 0 trong lúc xem Slow để không bao giờ tích tụ delay khi quay về Live.
  useEffect(() => {
    let lastJbDelay = -1;
    let lastJbEmitted = -1;
    let lastFramesDecoded = -1;
    let lastFramesReceived = -1;
    let highLagTicks = 0;

    const timer = window.setInterval(async () => {
      if (!isLiveRef.current) {
        // Trong lúc đang xem Slow-Mo: giữ WebRTC PiP ở jitterBufferTarget = 0 để xả bỏ khung trễ thay vì dồn hàng đợi
        setWebRtcJitterTarget(0);
        highLagTicks = 0;
        lastJbDelay = -1;
        lastJbEmitted = -1;
        lastFramesDecoded = -1;
        lastFramesReceived = -1;
        return;
      }

      // 1a. Giữ thẻ <video> WebRTC bám sát mép buffer nếu trình duyệt có phơi lv.buffered
      const lv = liveVideoRef.current;
      if (lv && !lv.paused && lv.buffered && lv.buffered.length > 0) {
        const bEnd = lv.buffered.end(lv.buffered.length - 1);
        const lag = bEnd - lv.currentTime;
        if (lag > 0.65) {
          lv.currentTime = Math.max(0, bEnd - 0.08);
          lv.playbackRate = 1.0;
        } else if (lag > 0.30) {
          lv.playbackRate = 1.06;
        } else if (lv.playbackRate !== 1.0) {
          lv.playbackRate = 1.0;
        }
      }

      // 1b. Đo độ trễ Jitter Buffer & Decoder thật của WebRTC qua RTCPeerConnection.getStats()
      const pc = peerConnectionRef.current;
      if (pc && pc.connectionState === 'connected' && hasLiveFrameRef.current) {
        try {
          const stats = await pc.getStats();
          let jbDelay = 0, jbEmitted = 0, framesDecoded = 0, framesReceived = 0;
          stats.forEach((rep: any) => {
            if (rep.type === 'inbound-rtp' && rep.kind === 'video') {
              jbDelay = rep.jitterBufferDelay || 0;
              jbEmitted = rep.jitterBufferEmittedCount || 0;
              framesDecoded = rep.framesDecoded || 0;
              framesReceived = rep.framesReceived || 0;
            }
          });
          if (lastJbDelay >= 0 && lastJbEmitted >= 0) {
            const de = jbEmitted - lastJbEmitted;
            const avgJbMs = de > 0 ? ((jbDelay - lastJbDelay) / de) * 1000 : 0;
            const dRecv = framesReceived - lastFramesReceived;
            const dDec = framesDecoded - lastFramesDecoded;
            const decoderStalled = dRecv > 15 && dDec === 0;

            if (avgJbMs > 450 || decoderStalled) {
              setWebRtcJitterTarget(0);
              highLagTicks++;
              const nowMs = Date.now();
              if (highLagTicks >= 2 && (avgJbMs > 1000 || decoderStalled) && nowMs - lastWebRtcHardFlushAtRef.current > 4000) {
                lastWebRtcHardFlushAtRef.current = nowMs;
                highLagTicks = 0;
                if (decoderStalled || avgJbMs > 1800) {
                  console.warn(`[LivePlayer] 🔄 Watchdog: WebRTC trễ cao (${Math.round(avgJbMs)}ms, stalled=${decoderStalled}) -> reconnect WHEP`);
                  setWebrtcReconnectCount((c) => c + 1);
                } else {
                  flushWebRtcLiveDelay(`watchdog_${Math.round(avgJbMs)}ms`, true);
                }
              }
            } else {
              if (highLagTicks > 0) setWebRtcJitterTarget(0.06);
              highLagTicks = 0;
            }
          }
          lastJbDelay = jbDelay;
          lastJbEmitted = jbEmitted;
          lastFramesDecoded = framesDecoded;
          lastFramesReceived = framesReceived;
        } catch {}
      }

      // 2. Nếu đang chạy HLS Fallback ở chế độ Live (khi WebRTC tạm ngắt), ép bám sát hlsLiveEdge
      if (!hasLiveFrameRef.current && replayVideoRef.current) {
        const rv = replayVideoRef.current;
        const edge = Math.max(
          hlsLiveEdgeRef.current,
          rv.buffered.length > 0 ? rv.buffered.end(rv.buffered.length - 1) : 0
        );
        if (edge > 0) {
          const lag = edge - rv.currentTime;
          if (lag > 2.2) {
            rv.currentTime = Math.max(0, edge - 0.75);
            rv.playbackRate = 1.0;
          } else if (lag > 1.3) {
            rv.playbackRate = 1.08;
          } else if (rv.playbackRate !== 1.0) {
            rv.playbackRate = 1.0;
          }
        }
      }
    }, 1200);
    return () => window.clearInterval(timer);
  }, []);

  // HLS DVR Player. Luôn tải ngầm và đệm sẵn các segment vào RAM để tua tức thì 0ms
  useEffect(() => {
    const video = replayVideoRef.current;
    const activeHlsBaseUrl = replayHlsBaseUrl || hlsBaseUrl.replace(/\/live$/, '/replay');
    if (!video || !stream?.streamKey || !activeHlsBaseUrl) {
      console.log('[LivePlayer] Chưa đủ điều kiện load video:', {
        hasVideoEl: !!video,
        streamKey: stream?.streamKey || '(chưa có)',
        hlsBaseUrl: activeHlsBaseUrl || '(chưa có)'
      });
      return;
    }

    const playlistUrl = `${activeHlsBaseUrl}/${stream.streamKey}/index.m3u8?r=${replaySessionId}`;
    console.log('[LivePlayer] === Bắt đầu load HLS DVR ===');
    console.log('[LivePlayer] playlistUrl:', playlistUrl);

    if (loadedStreamKeyRef.current !== stream.streamKey) {
      loadedStreamKeyRef.current = stream.streamKey;
      setPlaybackRate(1.0);
      setHasFrame(false);
      setIsTransitioning(false);
      video.playbackRate = 1.0;
    } else {
      video.playbackRate = playbackRate;
    }

    let cancelled = false;
    let hlsInstance: Hls | null = null;
    let videoEventCleanup: (() => void) | null = null;
    let initialReplaySeekApplied = false;

    const applyInitialReplaySeek = (start: number, end: number) => {
      if (isLiveRef.current || initialReplaySeekApplied || end < start) return;
      
      let targetTime: number;
      if (pendingReplayRatioRef.current !== null) {
        // Người dùng kéo thanh tua từ Live: tua đúng theo tỷ lệ timeline
        targetTime = start + pendingReplayRatioRef.current * (end - start);
      } else if (pendingReplayTimeRef.current !== null && pendingReplayTimeRef.current >= start && pendingReplayTimeRef.current <= end) {
        targetTime = pendingReplayTimeRef.current;
      } else {
        // Bấm Slow từ Live: dính ngay mốc mép live mới nhất (không dùng currentTime cũ đang chạy trễ)
        targetTime = end;
      }

      const safeTime = Math.max(start, Math.min(end, targetTime));
      video.currentTime = safeTime;
      setCurrentTime(safeTime);
      initialReplaySeekApplied = true;
      pendingReplayTimeRef.current = null;
      pendingReplayRatioRef.current = null;
      updateFrozenTimeline({ start, end });
      setIsTransitioning(false);
      setHasFrame(true);
      if (isDraggingSeekRef.current) {
        video.pause();
        setIsPlaying(false);
      } else {
        video.play().catch(() => {});
      }
    };

    // QUAN TRỌNG: ngay sau khi RTMP bắt đầu publish, FFmpeg cần khoảng 1-3 giây để ghi xong
    // segment .ts + playlist .m3u8 ĐẦU TIÊN (hls_time=1). Nếu fetch playlist ngay lập tức sẽ
    // luôn ra 404 dù server hoàn toàn khỏe mạnh — đây chính là nguyên nhân video hay không lên
    // hình dù stream đã LIVE. Nhánh HLS native (Safari/Edge) đặc biệt dễ dính vì KHÔNG có cơ chế
    // tự retry như hls.js, nên phải tự chờ & thử lại thủ công trước khi gắn playlist cho player.
    const waitForPlaylistReady = async (): Promise<boolean> => {
      for (let attempt = 1; !cancelled; attempt++) {
        try {
          const res = await fetch(playlistUrl, { cache: 'no-store' });
          if (res.ok) {
            console.log(`[LivePlayer] Playlist .m3u8 đã sẵn sàng sau ${attempt} giây thử.`);
            return true;
          }
        } catch (err) {
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      return false;
    };

    (async () => {
      const ready = await waitForPlaylistReady();
      if (cancelled || !ready) return;

      console.log('[LivePlayer] Playlist đã sẵn sàng, bắt đầu gắn vào trình phát.');

      if (!Hls.isSupported()) {
        if (video.canPlayType('application/vnd.apple.mpegurl')) {
          console.log('[LivePlayer] Dùng HLS native của trình duyệt (Safari iOS), không qua hls.js.');
          video.playbackRate = isLive ? 1.0 : playbackRate;
          video.src = playlistUrl;
          return;
        }
        console.error('[LivePlayer] Trình duyệt không hỗ trợ MSE / HLS.js — không thể phát video trên trình duyệt này.');
        return;
      }

      const hls = new Hls({
        // Cấu hình tối ưu cho Live-Edge DVR Buffer:
        // Đệm 6s phía trước và giữ 20s phía sau con trỏ phát trong RAM để tua ngược 5-10s tức thì
        // RAM Buffer 3 phút (180s) cho instant rewind 0ms delay, buffer 15-30s phía trước
        // Mở rộng bộ đệm 90s - 180s nạp liên tục một mạch, loại bỏ triệt để hiện tượng đứt đoạn / lủng lỗ:
        // Cấu hình đệm tinh gọn, bám sát Live 0.8s, giải phóng triệt để CPU và băng thông server:
        maxBufferLength: isMobileDevice ? 4 : 6,
        maxMaxBufferLength: isMobileDevice ? 8 : 12,
        maxBufferSize: isMobileDevice ? (16 * 1024 * 1024) : (48 * 1024 * 1024),
        backBufferLength: isMobileDevice ? 8 : 15,
        maxBufferHole: 0.3,
        nudgeOffset: 0.1,
        nudgeMaxRetry: 5,
        // TẮT hoàn toàn watchdog buffer cao để không kích hoạt stall giả khi phát slow-mo
        highBufferWatchdogPeriod: 0,
        // Bám sát mép Live 1.5s và tự tăng tốc nhẹ (1.15x) nếu trễ quá 3.0s:
        liveSyncDuration: 1.5,
        liveMaxLatencyDuration: 3.0,
        maxLiveSyncPlaybackRate: 1.15,
        enableWorker: true,
        // TẮT lowLatencyMode để hls.js dùng XHRLoader nạp dứt điểm từng segment .ts
        lowLatencyMode: false,
        xhrSetup: (xhr, url) => {
          // Chỉ yêu cầu no-cache cho file playlist .m3u8 để cập nhật liên tục, cho phép trình duyệt cache các file .ts để tua tức thì 0ms
          if (url && (url.endsWith('.m3u8') || url.includes('.m3u8?'))) {
            try {
              xhr.setRequestHeader('Cache-Control', 'no-cache');
            } catch {}
          }
        },
        debug: false
      });
      hlsInstance = hls;
      hlsRef.current = hls;
      hls.loadSource(playlistUrl);
      hls.attachMedia(video);

      let lastBitrateUiAt = 0;
      let lastLiveEdgeUiAt = 0;
      let lastBufUiAt = 0;

      hls.on(Hls.Events.MEDIA_ATTACHED, () => console.log('[LivePlayer][hls.js] MEDIA_ATTACHED — video element đã gắn vào hls.js'));
      hls.on(Hls.Events.MANIFEST_LOADING, () => console.log('[LivePlayer][hls.js] MANIFEST_LOADING — đang tải playlist...'));
      hls.on(Hls.Events.MANIFEST_LOADED, (_e, data) => console.log('[LivePlayer][hls.js] MANIFEST_LOADED — playlist tải xong, số level:', data.levels?.length));
      hls.on(Hls.Events.LEVEL_LOADED, (_e, data) => {
        const fragments = data.details?.fragments || [];
        const nowMs = Date.now();
        if ((data as any)?.stats && nowMs - lastBitrateUiAt >= 2000) {
          const st = (data as any).stats;
          const dur = (st.loaded - st.loading) / 1000;
          if (dur > 0 && st.total > 0) {
            const mbps = (st.total * 8) / dur / (1024 * 1024);
            if (mbps > 0 && mbps < 500) {
              lastBitrateUiAt = nowMs;
              setWebBitrate(mbps);
            }
          }
        }
        // MSE video.seekable is empty on some Chromium/HLS combinations. The HLS playlist
        // itself is authoritative: each fragment carries its ordered start PTS + duration.
        if (fragments.length > 0) {
          const first = fragments[0];
          const last = fragments[fragments.length - 1];
          const start = first.start;
          const end = last.start + last.duration;
          hlsLiveEdgeRef.current = end;
          if (isLiveRef.current) {
            // Luôn cập nhật hlsLiveEdgeRef tức thì để tua Slow không lệch 1ms,
            // nhưng chỉ re-render UI LivePlayer tối đa mỗi 1.5s khi đang xem WebRTC Live để không nghẽn main thread!
            if (!hasLiveFrameRef.current || nowMs - lastLiveEdgeUiAt >= 1500) {
              lastLiveEdgeUiAt = nowMs;
              setHlsWindowStart(start);
              setHlsLiveEdge(end);
            }

            // Khi đang xem WebRTC Live bình thường (và không có mốc hẹn đang chờ kích hoạt):
            // giữ video HLS ngầm ở trạng thái pause NHƯNG luôn tịnh tiến con trỏ currentTime bám theo (end - 1.5s)
            // để hls.js tự xả buffer cũ (backBufferLength) và chỉ giữ đúng 2-3 segment mới nhất tại mép Live!
            const hasPendingSchedule = Boolean(scheduledSlowRef.current && !scheduledSlowRef.current.triggered);
            if (hasLiveFrameRef.current && !hasPendingSchedule) {
              if (!video.paused) {
                video.pause();
              }
              if (end > 1.5 && Math.abs(end - 1.5 - video.currentTime) > 2.5) {
                try {
                  video.currentTime = Math.max(start, end - 1.5);
                } catch {}
              }
            }
          }
        }
      });
      hls.on(Hls.Events.FRAG_LOADED, (_e, data) => {
        if (typeof data.frag?.sn === 'number') {
          lastLoadedFragSnRef.current = data.frag.sn;
        }
        if (data.frag?.url) {
          prefetchedSegmentsRef.current.add(data.frag.url);
        }
      });
      hls.on(Hls.Events.BUFFER_APPENDED, () => {
        // Khi đang xem WebRTC Live, giới hạn re-render dải buffer mỗi 1.5s để giữ main thread siêu nhẹ cho Ting & số realtime
        const nowMs = Date.now();
        if (isLiveRef.current && hasLiveFrameRef.current && nowMs - lastBufUiAt < 1500) {
          return;
        }
        lastBufUiAt = nowMs;
        updateBufferRangesRef.current();
      });

      hls.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
        console.log('[LivePlayer][hls.js] MANIFEST_PARSED — sẵn sàng phát. Số level:', data.levels?.length);
        video.playbackRate = playbackRateRef.current;
        setHasFrame(true);
        if (!isLiveRef.current) {
          window.setTimeout(() => {
            if (video.seekable.length > 0) {
              const end = video.seekable.end(video.seekable.length - 1);
              const start = video.seekable.start(video.seekable.length - 1);
              applyInitialReplaySeek(start, end);
            }
          }, 0);
          if (video.readyState >= 2 && !video.seeking) {
            video.play().catch(() => {});
          } else {
            pendingPlayAfterSeekRef.current = true;
          }
        } else {
          // Chế độ On-Demand: Khi đang ở Live, tắt nạp HLS và tạm dừng video ngầm
          // Dồn 100% băng thông và tài nguyên cho WebRTC Live mượt mà nhất
          video.muted = true;
          video.pause();
        }
      });

      hls.on(Hls.Events.ERROR, (_e, data) => {
        // bufferStalledError là không fatal và rất hay gặp khi tua sang vùng chưa có buffer.
        // KHÔNG log spam vì nó lặp lại hàng chục lần mỗi giây.
        if (
          data.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR ||
          data.details === 'bufferNudgeOnStall' ||
          data.details === 'aborted'
        ) {
          return;
        }

        console.error('[LivePlayer][hls.js] ERROR:', {
          type: data.type,
          details: data.details,
          fatal: data.fatal,
          url: (data as any).url,
          response: (data as any).response,
          reason: (data as any).reason
        });

        if (data.fatal) {
          console.error('[LivePlayer][hls.js] Đây là lỗi FATAL — hls.js sẽ tự hồi phục hoặc dừng hẳn tuỳ loại lỗi.');
          switch (data.type) {
            case Hls.ErrorTypes.NETWORK_ERROR:
              console.warn('[LivePlayer][hls.js] NETWORK_ERROR fatal -> gọi hls.startLoad() để thử tải lại playlist.');
              hls.startLoad();
              break;
            case Hls.ErrorTypes.MEDIA_ERROR:
              console.warn('[LivePlayer][hls.js] MEDIA_ERROR fatal -> gọi hls.recoverMediaError() (thường do lỗi decode/codec).');
              hls.recoverMediaError();
              break;
            default:
              console.error('[LivePlayer][hls.js] Lỗi fatal khác -> thử recoverMediaError trước khi destroy.');
              hls.recoverMediaError();
              break;
          }
        }
      });

      // Log toàn bộ sự kiện native của thẻ <video> để biết chính xác trạng thái decode/buffer thật sự,
      // vì đôi khi hls.js không báo lỗi gì nhưng <video> vẫn không render được frame nào.
      const videoEvents = ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'canplaythrough', 'playing', 'waiting', 'stalled', 'suspend', 'abort', 'emptied', 'error', 'ratechange'];
      let stallTimer: number | null = null;
      const onVideoEvent = (ev: Event) => {
        if (ev.type === 'loadedmetadata' && video.videoWidth > 0 && video.videoHeight > 0) {
          setSourceIsPortrait(video.videoHeight > video.videoWidth);
          setStreamDimensions({ width: video.videoWidth, height: video.videoHeight });
        }

        // Xử lý tự động cứu khi video bị khựng do lỗ hổng buffer (buffer hole) hoặc khựng bộ giải mã GPU khi Slow-Mo
        if (ev.type === 'waiting' || ev.type === 'stalled') {
          if (!video.paused) {
            if (stallTimer) window.clearTimeout(stallTimer);
            const delayMs = !isLiveRef.current && video.playbackRate < 1.0 ? 600 : 1000;
            stallTimer = window.setTimeout(() => {
              if (!video.paused && video.readyState < 3) {
                if (!isLiveRef.current) {
                  // Khi xem lại hoặc slow-motion (0.1x-0.5x), TUYỆT ĐỐI KHÔNG nhảy cóc currentTime để không rớt frame,
                  // nhưng VẪN chủ động đánh thức HLS loader + gọi lại play() để thoát kẹt GPU/buffer!
                  if (video.playbackRate < 1.0) {
                    try {
                      hlsRef.current?.startLoad(video.currentTime);
                    } catch {}
                    video.playbackRate = playbackRateRef.current;
                    video.play().catch(() => {});
                    return;
                  }
                  // Kiểm tra xem currentTime có đang nằm trong vùng đã nạp buffer hay không;
                  // Nếu đang nằm trong vùng buffer (hoặc đang đợi tải segment kế tiếp ở mép cuối), TUYỆT ĐỐI KHÔNG nhảy cóc làm mất frame!
                  let insideBuffered = false;
                  for (let i = 0; i < video.buffered.length; i++) {
                    if (video.currentTime >= video.buffered.start(i) - 0.05 && video.currentTime <= video.buffered.end(i) + 0.05) {
                      insideBuffered = true;
                      break;
                    }
                  }
                  if (!insideBuffered) {
                    for (let i = 0; i < video.buffered.length; i++) {
                      const bStart = video.buffered.start(i);
                      if (bStart > video.currentTime && bStart - video.currentTime < 1.0) {
                        console.log('[LivePlayer] Nhảy qua lỗ hổng buffer tới:', bStart + 0.008);
                        video.currentTime = bStart + 0.008;
                        break;
                      }
                    }
                  }
                } else if (!hasLiveFrameRef.current) {
                  console.log('[LivePlayer] Video live HLS bị khựng -> Nhảy về live edge...');
                  const end = video.seekable.length > 0 ? video.seekable.end(video.seekable.length - 1) : 0;
                  if (end > 0) {
                    video.currentTime = Math.max(0, end - 1.5);
                    video.play().catch(() => {});
                  }
                }
              }
            }, delayMs);
          }
        } else if (ev.type === 'playing' || ev.type === 'canplay') {
          if (stallTimer) {
            window.clearTimeout(stallTimer);
            stallTimer = null;
          }
        }

        if (ev.type === 'error') {
          console.error('[LivePlayer][<video>] error — MediaError code:', video.error?.code, 'message:', video.error?.message);
        } else {
          console.log(`[LivePlayer][<video>] ${ev.type}`, {
            readyState: video.readyState,
            networkState: video.networkState,
            videoWidth: video.videoWidth,
            videoHeight: video.videoHeight,
            currentTime: video.currentTime
          });
        }
      };
      videoEvents.forEach((evt) => video.addEventListener(evt, onVideoEvent));
      videoEventCleanup = () => {
        if (stallTimer) window.clearTimeout(stallTimer);
        videoEvents.forEach((evt) => video.removeEventListener(evt, onVideoEvent));
      };
    })();

    return () => {
      console.log('[LivePlayer] Cleanup HLS instance cho streamKey:', stream.streamKey);
      cancelled = true;
      if (videoEventCleanup) videoEventCleanup();
      if (hlsInstance) hlsInstance.destroy();
      hlsRef.current = null;
    };
  }, [stream?.streamKey, hlsBaseUrl, replayHlsBaseUrl, replaySessionId]);

  // Đồng bộ <video> currentTime + duration lên UI để vẽ seekbar DVR window.
  useEffect(() => {
    const replayVid = replayVideoRef.current;
    const liveVid = liveVideoRef.current;
    let lastTimeUiUpdateMs = 0;

    const updateBufferRanges = () => {
      if (!replayVid) return;
      const b = replayVid.buffered;
      if (b && b.length > 0) {
        const list: Array<{ start: number; end: number }> = [];
        for (let i = 0; i < b.length; i++) {
          list.push({ start: b.start(i), end: b.end(i) });
        }
        setBufferedRanges(list);


      }
    };

    updateBufferRangesRef.current = updateBufferRanges;

    const onTime = () => {
      // Đang kéo tua, đang quét ngầm AI, hoặc đang chờ trình duyệt hoàn tất seek: không ghi đè currentTime
      if (suppressSeekUiRef.current || isDraggingSeekRef.current || isSeekingRef.current || targetSeekTimeRef.current !== null) return;
      if (replayVid) {
        const now = performance.now();
        // Throttle cập nhật React state ở ~16fps khi video đang tự phát để không ép React re-render
        // toàn bộ cây DOM 3400 dòng mỗi vài mili-giây gây rớt frame hiển thị 120fps trên GPU.
        if (!replayVid.paused && now - lastTimeUiUpdateMs < 60) return;
        lastTimeUiUpdateMs = now;
        setCurrentTime(replayVid.currentTime);
        updateBufferRanges();
        if (isLiveRef.current && Number.isFinite(replayVid.duration)) {
          setDuration((prev) => (Math.abs(prev - replayVid.duration) >= 0.5 ? replayVid.duration : prev));
        }
      }
    };
    const onReplayPlay = () => {
      if (!isLiveRef.current) setIsPlaying(true);
    };
    const onReplayPause = () => {
      if (!isLiveRef.current) {
        setIsPlaying(false);
        if (replayVid) setCurrentTime(replayVid.currentTime);
      }
    };
    const onLivePlay = () => {
      if (isLiveRef.current) setIsPlaying(true);
    };
    const onLivePause = () => {
      if (isLiveRef.current) setIsPlaying(false);
    };
    const onDurationChange = () => {
      // Khi đang ở chế độ Replay, timeline đã đóng băng theo frozenTimeline nên không cần re-render mỗi 0.5s khi segment mới nối thêm
      if (isLiveRef.current && replayVid && Number.isFinite(replayVid.duration)) {
        setDuration((prev) => (Math.abs(prev - replayVid.duration) >= 0.5 ? replayVid.duration : prev));
      }
    };
    const onLoaded = () => {
      if (replayVid && Number.isFinite(replayVid.duration)) {
        setDuration((prev) => (Math.abs(prev - replayVid.duration) >= 0.5 ? replayVid.duration : prev));
      }
      setHasFrame((prev) => (prev ? prev : true));
      setIsTransitioning((prev) => (prev ? false : prev)); // HLS đã có frame, ẩn spinner chuyển đổi
      if (!isLiveRef.current && pendingPlayAfterSeekRef.current && replayVid && replayVid.readyState >= 2 && !replayVid.seeking) {
        pendingPlayAfterSeekRef.current = false;
        replayVid.playbackRate = playbackRateRef.current;
        replayVid.play().catch(() => {});
        setIsPlaying(true);
      }
    };

    if (replayVid) {
      replayVid.addEventListener('timeupdate', onTime);
      replayVid.addEventListener('progress', updateBufferRanges);
      replayVid.addEventListener('durationchange', onDurationChange);
      replayVid.addEventListener('loadeddata', onLoaded);
      replayVid.addEventListener('canplay', onLoaded);
      replayVid.addEventListener('play', onReplayPlay);
      replayVid.addEventListener('pause', onReplayPause);
    }
    if (liveVid) {
      liveVid.addEventListener('play', onLivePlay);
      liveVid.addEventListener('pause', onLivePause);
    }

    return () => {
      if (replayVid) {
        replayVid.removeEventListener('timeupdate', onTime);
        replayVid.removeEventListener('progress', updateBufferRanges);
        replayVid.removeEventListener('durationchange', onDurationChange);
        replayVid.removeEventListener('loadeddata', onLoaded);
        replayVid.removeEventListener('canplay', onLoaded);
        replayVid.removeEventListener('play', onReplayPlay);
        replayVid.removeEventListener('pause', onReplayPause);
      }
      if (liveVid) {
        liveVid.removeEventListener('play', onLivePlay);
        liveVid.removeEventListener('pause', onLivePause);
      }
    };
  }, []);

  // Cập nhật live edge từ video.seekable nhưng KHÔNG ĐƯỢC ghi đè hlsWindowStart,
  // vì hlsWindowStart phải giữ nguyên mốc bắt đầu của toàn bộ stream từ playlist HLS!
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const updateSeekableWindow = () => {
      const ranges = video.seekable;
      if (ranges.length === 0) return;
      const end = ranges.end(ranges.length - 1);
      if (Number.isFinite(end)) {
        hlsLiveEdgeRef.current = Math.max(hlsLiveEdgeRef.current, end);
        if (isLiveRef.current) {
          setHlsLiveEdge((prev) => (end > prev + 0.2 ? end : prev));
        }
      }
    };
    video.addEventListener('progress', updateSeekableWindow);
    video.addEventListener('durationchange', updateSeekableWindow);
    video.addEventListener('canplay', updateSeekableWindow);
    const interval = window.setInterval(updateSeekableWindow, 1000);
    return () => {
      video.removeEventListener('progress', updateSeekableWindow);
      video.removeEventListener('durationchange', updateSeekableWindow);
      video.removeEventListener('canplay', updateSeekableWindow);
      window.clearInterval(interval);
    };
  }, []);

  // Lắng nghe sự kiện seeked: giải phóng cờ isSeekingRef và tiếp tục decode frame tiếp theo nếu đang scrub
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const onSeeked = () => {
      if (suppressSeekUiRef.current) return;
      if (seekingTimeoutRef.current !== null) {
        window.clearTimeout(seekingTimeoutRef.current);
        seekingTimeoutRef.current = null;
      }
      isSeekingRef.current = false;
      targetSeekTimeRef.current = null;

      // Nếu trong lúc vừa decode frame trước, tay người dùng đã kéo tới vị trí mới -> seek tiếp ngay!
      if (pendingScrubTimeRef.current !== null) {
        const nextTime = pendingScrubTimeRef.current;
        pendingScrubTimeRef.current = null;
        isSeekingRef.current = true;
        targetSeekTimeRef.current = nextTime;
        // Dùng currentTime chính xác để giải mã đầy đủ 100% chi tiết, không dùng fastSeek làm nhòe/vỡ khối
        video.currentTime = nextTime;
        setCurrentTime(nextTime);
        return;
      }

      // Khi không xem live, luôn khóa chắc chắn currentTime tại vị trí decoder vừa hạ cánh
      if (!isLiveRef.current) {
        setCurrentTime(video.currentTime);
      }

      // Nếu có yêu cầu phát tiếp sau khi seek xong
      if (pendingPlayAfterSeekRef.current) {
        pendingPlayAfterSeekRef.current = false;
        video.playbackRate = playbackRateRef.current;
        video.play().catch(() => {});
        setIsPlaying(true);
      }

      if (isLiveRef.current && !hasLiveFrameRef.current) {
        const edge = hlsLiveEdgeRef.current;
        const lag = edge - video.currentTime;
        // Giữ video HLS đệm mượt mà ở khoảng cách 1.5s sau mép live khi chạy fallback HLS Live
        if (lag > 4 || (lag >= 0 && lag < 0.5)) {
          video.currentTime = Math.max(0, edge - 1.5);
        }
      }
    };

    video.addEventListener('seeked', onSeeked);
    return () => {
      video.removeEventListener('seeked', onSeeked);
      if (seekingTimeoutRef.current !== null) {
        window.clearTimeout(seekingTimeoutRef.current);
        seekingTimeoutRef.current = null;
      }
    };
  }, []);

  const [modeNotice, setModeNotice] = useState<'slow' | 'live' | null>(null);
  const [modeNoticeTitle, setModeNoticeTitle] = useState<string>('');
  const [modeNoticeSub, setModeNoticeSub] = useState<string>('');
  const [modeNoticeHint, setModeNoticeHint] = useState<string>('');
  const [modeNoticeKey, setModeNoticeKey] = useState(0);
  const modeNoticeTimerRef = useRef<number | null>(null);

  function showModeNotice(mode: 'slow' | 'live', title: string, sub = '', hint = '') {
    setModeNoticeKey((k) => k + 1);
    setModeNotice(mode);
    setModeNoticeTitle(title);
    setModeNoticeSub(sub);
    setModeNoticeHint(hint);

    if (modeNoticeTimerRef.current !== null) {
      window.clearTimeout(modeNoticeTimerRef.current);
    }
    modeNoticeTimerRef.current = window.setTimeout(() => {
      setModeNotice(null);
      modeNoticeTimerRef.current = null;
    }, 2600);
  }

  useEffect(() => {
    return () => {
      if (modeNoticeTimerRef.current !== null) {
        window.clearTimeout(modeNoticeTimerRef.current);
      }
    };
  }, []);

  const jumpToLive = () => {
    const wasInSlow = !isLiveRef.current;
    const slowDurationMs = wasInSlow && slowEnteredAtRef.current > 0 ? (Date.now() - slowEnteredAtRef.current) : 0;
    slowEnteredAtRef.current = 0;

    clearRollingBuffer();
    // Xóa sạch cờ hẹn Slow khi chủ động quay về Live để LEVEL_LOADED tịnh tiến & xả buffer HLS chuẩn ngay lập tức
    scheduledSlowRef.current = null;
    setScheduledSlow(null);
    isLiveRef.current = true;
    setIsLive(true);
    setIsPlaying(true);
    setPlaybackRate(1.0);
    if (hlsLiveEdgeRef.current > 0) {
      setHlsLiveEdge(hlsLiveEdgeRef.current);
    }
    updateFrozenTimeline(null);
    pendingReplayTimeRef.current = null;
    pendingReplayRatioRef.current = null;

    // 1. Kích hoạt luồng trực tiếp Live WebRTC & xả tức thì mọi delay tích tụ trong lúc xem Slow-Mo!
    const liveVid = liveVideoRef.current;
    if (liveVid) {
      liveVid.muted = isMuted;
      liveVid.playbackRate = 1.0;
      liveVid.play().catch(() => {});

      const pc = peerConnectionRef.current;
      if (!pc || pc.connectionState === 'failed' || pc.connectionState === 'disconnected' || pc.connectionState === 'closed') {
        setWebrtcReconnectCount((c) => c + 1);
      } else {
        // Nếu vừa ở Slow-Mo >= 1.2s -> re-attach MediaStream (0ms mạng) + jitterBufferTarget=0 để xả sạch decoder queue!
        flushWebRtcLiveDelay('jumpToLive', wasInSlow && slowDurationMs >= 1200);
      }
    }

    // 2. Xử lý HLS tùy theo đang có WebRTC Live hay đang chạy HLS Fallback:
    const rv = replayVideoRef.current;
    if (hasLiveFrameRef.current) {
      // Đang xem WebRTC Live: đo độ tụt thực tế từ rv.buffered TRƯỚC khi dời currentTime,
      // để đảm bảo hls.startLoad(-1) được gọi đúng khi buffer tụt xa (tránh mất buffer từ lần Hẹn thứ 2!)
      const bufEnd = rv && rv.buffered.length > 0 ? rv.buffered.end(rv.buffered.length - 1) : 0;
      const behindEdge = hlsLiveEdgeRef.current > 0 ? (hlsLiveEdgeRef.current - bufEnd) : 0;
      if (rv) {
        rv.pause();
        if (hlsLiveEdgeRef.current > 1.5) {
          try {
            rv.currentTime = Math.max(0, hlsLiveEdgeRef.current - 1.2);
          } catch {}
        }
      }
      if (hlsRef.current) {
        hlsRef.current.config.liveMaxLatencyDuration = 3.0;
        if (bufEnd === 0 || behindEdge > 2.5) {
          try {
            hlsRef.current.startLoad(-1);
          } catch {}
        }
      }
    } else {
      // Đang chạy HLS Fallback Live: KHÔNG pause, nhảy thẳng sát mép Live (-0.65s) và phát 1.0x ngay
      if (hlsRef.current) {
        hlsRef.current.config.liveMaxLatencyDuration = 3.0;
        try {
          hlsRef.current.startLoad(-1);
        } catch {}
      }
      if (rv) {
        rv.muted = isMuted;
        rv.playbackRate = 1.0;
        const edge = Math.max(
          hlsLiveEdgeRef.current,
          rv.buffered.length > 0 ? rv.buffered.end(rv.buffered.length - 1) : 0
        );
        if (edge > 0) {
          try {
            rv.currentTime = Math.max(0, edge - 0.65);
          } catch {}
        }
        rv.play().catch(() => {});
      }
    }

    // Đã gỡ bảng thông báo màu đỏ lớn khi chuyển về Live để không che video
  };

  const lastRoundFinishedAtRef = useRef<number>(0);
  const roundResetTimerRef = useRef<number | null>(null);

  const handleRoundFinished = () => {
    const now = Date.now();
    // Chống gọi lặp 3-4 lần liên tiếp (từ cả socket round_finished lẫn prop finishRoundTrigger)
    if (now - lastRoundFinishedAtRef.current < 2000) {
      return;
    }
    lastRoundFinishedAtRef.current = now;
    clearRollingBuffer();

    console.log('[LivePlayer] handleRoundFinished -> Purging all browser video buffers, overlays and jumping to live...');
    // 1. Phá hủy hoàn toàn HLS cũ và xóa sạch toàn bộ buffer video trong RAM của trình duyệt
    if (hlsRef.current) {
      try {
        hlsRef.current.destroy();
      } catch {}
      hlsRef.current = null;
    }
    if (replayVideoRef.current) {
      replayVideoRef.current.pause();
      replayVideoRef.current.removeAttribute('src');
      replayVideoRef.current.load();
    }
    setHasFrame(false);
    setHlsWindowStart(0);
    setHlsLiveEdge(0);
    hlsLiveEdgeRef.current = 0;
    prefetchedSegmentsRef.current.clear();
    lastLoadedFragSnRef.current = -1;
    setCurrentTime(0);
    setDuration(0);
    updateFrozenTimeline(null);

    // 2. Chuyển ngay về Live mode
    isLiveRef.current = true;
    setIsLive(true);
    setIsPlaying(true);
    setPlaybackRate(1.0);
    setDragRatio(null);
    dragRatioRef.current = null;
    pendingReplayTimeRef.current = null;
    pendingReplayRatioRef.current = null;
    setLiveElapsedSeconds(0);

    // Xóa sạch toàn bộ chữ chèn trên màn hình và trong localStorage
    setTextOverlays([]);
    try {
      localStorage.removeItem('live_text_overlays_' + (roomId || 'default'));
    } catch {}

    // 3. Kích hoạt kết nối lại WebRTC ngay lập tức nếu chưa kết nối hoặc bị ngắt
    if (!peerConnectionRef.current || peerConnectionRef.current.connectionState !== 'connected') {
      setWebrtcReconnectCount((c) => c + 1);
    }

    // 4. Xóa sạch 100% RAM buffer và URL cache của Hls.js để không bị phát lẫn lộn file của phiên trước
    const hlsInst: any = hlsRef.current;
    if (hlsInst) {
      try {
        hlsInst.stopLoad();
        if (typeof (hlsRef.current as any).trigger === 'function') {
          (hlsRef.current as any).trigger(Hls.Events.BUFFER_FLUSHING, { startOffset: 0, endOffset: Number.POSITIVE_INFINITY, type: undefined });
        }
      } catch {}
    }
    prefetchedSegmentsRef.current.clear();
    lastLoadedFragSnRef.current = -1;
    setBufferedRanges([]);
    scheduledSlowRef.current = null;
    setScheduledSlow(null);
    hlsLiveEdgeRef.current = 0;
    setHlsLiveEdge(0);
    setHlsWindowStart(0);

    // 5. Tự động chuyển ngay về luồng Live trực tiếp!
    jumpToLive();

    // 6. Sau 1.5 giây (để server kịp xoá sạch file .ts cũ và tạo playlist mới),
    // cấp replaySessionId mới để nạp HLS mới toanh của phiên tiếp theo!
    if (roundResetTimerRef.current !== null) {
      window.clearTimeout(roundResetTimerRef.current);
    }
    roundResetTimerRef.current = window.setTimeout(() => {
      roundResetTimerRef.current = null;
      setReplaySessionId(Date.now());
    }, 1500);
  };
  handleRoundFinishedRef.current = handleRoundFinished;

  // Lắng nghe trigger từ bên ngoài (App / nút Xong Phiên)
  useEffect(() => {
    if (finishRoundTrigger && finishRoundTrigger > 0) {
      handleRoundFinished();
    }
  }, [finishRoundTrigger]);

  // Kiểm tra đoạn [t, t + leadSec] đã có sẵn trong RAM buffer chưa để không gọi hls.startLoad thừa gây khựng mạng
  const isTimeBufferedWithLead = (video: HTMLVideoElement, t: number, leadSec = 0.45): boolean => {
    const b = video.buffered;
    if (!b || b.length === 0) return false;
    for (let i = 0; i < b.length; i++) {
      if (b.start(i) <= t + 0.08 && b.end(i) >= t + leadSec) {
        return true;
      }
    }
    return false;
  };

  // Kẹp mốc thời gian mong muốn vào đúng dải video.buffered có thật trong RAM
  // để tuyệt đối không seek ra ngoài vùng chưa nạp / lỗ trống buffer gây đen màn hình
  const clampTimeToBuffered = (video: HTMLVideoElement, desired: number, minLeadSec = 0.3): number => {
    const b = video.buffered;
    if (!b || b.length === 0) return desired;

    // 1. Nếu desired nằm trong 1 dải buffered: giữ nguyên (lùi nhẹ nếu quá sát mép cuối)
    for (let i = 0; i < b.length; i++) {
      const s = b.start(i);
      const e = b.end(i);
      if (desired >= s - 0.05 && desired <= e + 0.05) {
        if (e - desired < minLeadSec && e - s >= minLeadSec) {
          return Math.max(s, e - minLeadSec);
        }
        return Math.max(s, Math.min(e - 0.05, desired));
      }
    }

    // 2. Nếu desired nằm ngoài mọi dải buffered (vượt mép cuối hoặc rơi vào lỗ trống):
    // chọn dải buffered gần nhất có dữ liệu thật để lên hình tức thì
    let bestTime = desired;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < b.length; i++) {
      const s = b.start(i);
      const e = b.end(i);
      if (e <= s + 0.05) continue;
      const candidate = desired > e
        ? Math.max(s, e - Math.min(0.5, (e - s) * 0.4))
        : Math.min(e - 0.05, s + 0.02);
      const dist = Math.abs(desired - candidate);
      if (dist < bestDist) {
        bestDist = dist;
        bestTime = candidate;
      }
    }
    return bestTime;
  };

  // Hàm chuyển Slow tại đúng mốc thời gian chỉ định (phục vụ tự động kích hoạt mốc hẹn)
  const switchToSlowAtTime = (targetTime: number, speed: number) => {
    if (isLiveRef.current) {
      slowEnteredAtRef.current = Date.now();
    }
    isLiveRef.current = false;
    setIsLive(false);
    setPlaybackRate(speed);
    playbackRateRef.current = speed;
    setIsPlaying(!isDraggingSeekRef.current);
    // Đặt WebRTC PiP ở jitterBufferTarget=0 ngay khi vào Slow để không tích tụ delay trong lúc xem quay chậm
    setWebRtcJitterTarget(0);

    if (liveVideoRef.current) {
      liveVideoRef.current.muted = isMuted;
      liveVideoRef.current.play().catch(() => {});
    }

    const video = replayVideoRef.current;
    if (video) {
      if (hlsRef.current) {
        hlsRef.current.config.liveMaxLatencyDuration = 86400;
      }
      video.playbackRate = speed;
      video.muted = true;
      const bufEnd = video.buffered.length > 0 ? video.buffered.end(video.buffered.length - 1) : 0;
      const latestEdge = Math.max(hlsLiveEdge, hlsLiveEdgeRef.current, bufEnd);
      const start = Math.max(0, latestEdge - 180);
      const end = Math.max(start + 0.1, latestEdge);
      updateFrozenTimeline({ start, end });

      const rawSafeTime = Math.max(start, Math.min(end, targetTime));
      const safeTime = clampTimeToBuffered(video, rawSafeTime, 0.3);
      isSeekingRef.current = false;
      targetSeekTimeRef.current = null;
      // Luôn gán trực tiếp video.currentTime khi chuyển sang Slow để trình duyệt chắc chắn vẽ frame mới (không bỏ qua)
      try {
        video.currentTime = safeTime;
      } catch {}
      setCurrentTime(safeTime);
      // Chỉ gọi startLoad nếu RAM buffer thực sự trống hoặc chưa có đệm phía trước safeTime
      if (hlsRef.current && (video.buffered.length === 0 || !isTimeBufferedWithLead(video, safeTime, 0.25))) {
        try {
          hlsRef.current.startLoad(safeTime);
        } catch {}
      }
      if (!isDraggingSeekRef.current) {
        if (video.readyState < 2) {
          pendingPlayAfterSeekRef.current = true;
        }
        video.play().catch(() => {});
      }
    }
    // Đã gỡ thông báo vàng che màn hình khi tự động vào Slow theo yêu cầu người dùng
  };
  switchToSlowAtTimeRef.current = switchToSlowAtTime;

  // Nhảy tới mốc hẹn và phát Slow-mo
  const jumpToScheduledSlow = () => {
    if (!scheduledSlowRef.current) return;
    const sched = scheduledSlowRef.current;
    const jumpTime = Math.max(0, sched.targetTime - 0.1);
    switchToSlowAtTime(jumpTime, sched.speed);
  };

  // Cắm cờ mốc hẹn Slow tự động
  const toggleScheduledSlow = (customSpeed?: number) => {
    const speed = customSpeed ?? autoSlowSpeed;
    const rv = replayVideoRef.current;
    const bufEnd = rv && rv.buffered.length > 0 ? rv.buffered.end(rv.buffered.length - 1) : 0;
    const latestEdge = Math.max(hlsLiveEdge, hlsLiveEdgeRef.current, bufEnd);
    const targetTime = latestEdge > 0 ? latestEdge : currentTime;
    const item: ScheduledSlow = { targetTime, speed, scheduledAt: Date.now(), triggered: false };
    scheduledSlowRef.current = item;
    setScheduledSlow(item);

    // Khóa liveMaxLatencyDuration; KHÔNG gọi hls.startLoad(targetTime - 1.5) vì sẽ abort gói .ts đang tải!
    // Chỉ gọi startLoad(-1) nếu buffer thực sự trống hoặc tụt sau mép Live > 2.5s.
    if (hlsRef.current) {
      try {
        hlsRef.current.config.liveMaxLatencyDuration = 86400;
        if (bufEnd === 0 || (latestEdge - bufEnd > 2.5)) {
          hlsRef.current.startLoad(-1);
        }
        console.log(`[LivePlayer] 🎯 Đã cắm cờ mốc hẹn tự động tại ${targetTime.toFixed(2)}s (bufEnd=${bufEnd.toFixed(2)}s)`);
      } catch (err) {
        console.warn('[LivePlayer] Lỗi hls.startLoad:', err);
      }
    } else if (rv && rv.readyState === 0) {
      // Nhánh Native HLS (Safari iPad/iPhone): mồi nạp nhẹ ngay trong cú bấm tay
      try {
        rv.muted = true;
        rv.load();
      } catch {}
    }
    // Đã gỡ dòng thông báo màu vàng lớn khi bấm hẹn Slow để không che video
  };

  const switchToSlow = (speed: number, keepCurrentPosition = false) => {
    if (isLiveRef.current) {
      slowEnteredAtRef.current = Date.now();
    }
    isLiveRef.current = false;
    setIsLive(false);
    setPlaybackRate(speed);
    playbackRateRef.current = speed;
    setIsPlaying(!isDraggingSeekRef.current);
    setWebRtcJitterTarget(0);

    // Màn nhỏ Live giữ nguyên âm thanh (theo cài đặt isMuted) và tiếp tục phát mượt mà không bao giờ pause
    if (liveVideoRef.current) {
      liveVideoRef.current.muted = isMuted;
      liveVideoRef.current.play().catch(() => {});
    }

    const video = replayVideoRef.current;
    if (video) {
      if (hlsRef.current) {
        // Tắt tính năng tự bắt kịp Live khi người dùng đang xem Slow hoặc tua lại
        hlsRef.current.config.liveMaxLatencyDuration = 86400;
      }
      video.playbackRate = speed;
      video.muted = true;
      const latestEdge = Math.max(hlsLiveEdge, hlsLiveEdgeRef.current);
      // Mở rộng timeline trọn vẹn 3 phút (180 giây) đã lưu trong RAM
      const start = Math.max(0, latestEdge - 180);
      const end = Math.max(start + 0.1, latestEdge);
      
      updateFrozenTimeline({ start, end });

      if (keepCurrentPosition) {
        // Đang tua ở vị trí đã chọn: giữ nguyên vị trí, tiếp tục phát ở tốc độ mới
        video.playbackRate = speed;
      } else {
        // Khi chuyển từ Live sang Slow: kẹp mốc lùi nằm chắc trong RAM buffer thực tế (>= 1.0s đệm phía trước)
        let safeRewind = Math.max(start, end - 1.8);
        if (video.buffered.length > 0) {
          const lastIdx = video.buffered.length - 1;
          const bStart = video.buffered.start(lastIdx);
          const bEnd = video.buffered.end(lastIdx);
          if (bEnd > bStart + 1.2) {
            safeRewind = Math.max(start, bStart, Math.min(end - 1.8, bEnd - 1.0));
          }
        }
        isSeekingRef.current = false;
        targetSeekTimeRef.current = null;
        if (Math.abs(video.currentTime - safeRewind) > 0.08) {
          video.currentTime = safeRewind;
        }
        setCurrentTime(safeRewind);
        video.playbackRate = speed;
      }

      if (hlsRef.current && !isTimeBufferedWithLead(video, video.currentTime, 0.45)) {
        hlsRef.current.startLoad(video.currentTime);
      }
      if (!isDraggingSeekRef.current) {
        video.play().catch(() => {});
      }
    }
    // Đã gỡ thông báo vàng che màn hình khi chuyển sang Slow
  };

  const handleSpeedChange = (speed: number) => {
    // Luôn áp dụng tốc độ (kể cả 1.0x) cho luồng Replay để người dùng có thể xem lại ở tốc độ thường!
    // Không tự ý nhảy về Live khi chọn 1.0x nữa (chỉ về Live khi bấm nút [VỀ LIVE] hoặc phím Enter).
    const keepCurrentPosition = !isLiveRef.current;
    switchToSlow(speed, keepCurrentPosition);
  };

  // Hàm tua thời gian thực (Live Video Scrubbing) - Khung hình lướt mượt 60/120 FPS theo tay kéo
  const performScrub = (targetTime: number, isFinal = false) => {
    const video = videoRef.current;
    if (!video) return;

    if (hlsRef.current) {
      try {
        (hlsRef.current as any).startLoad();
      } catch {}
    }

    const currentFrozen = frozenTimelineRef.current ?? frozenTimeline;
    const latestEdge = Math.max(hlsLiveEdge, hlsLiveEdgeRef.current);
    const start = currentFrozen?.start ?? Math.max(0, latestEdge - 180);
    const end = currentFrozen?.end ?? Math.max(start + 0.1, latestEdge);
    const safeTime = Math.max(start, Math.min(end, targetTime));

    // Cập nhật React state ngay lập tức để seekbar & tooltip phản hồi siêu nhạy
    setCurrentTime(safeTime);

    if (isFinal) {
      // Thả chuột hoặc bước frame: huỷ requestAnimationFrame và dừng chính xác 100% tại safeTime
      if (scrubRafRef.current !== null) {
        cancelAnimationFrame(scrubRafRef.current);
        scrubRafRef.current = null;
      }
      pendingScrubTimeRef.current = null;
      isSeekingRef.current = true;
      targetSeekTimeRef.current = safeTime;
      if (seekingTimeoutRef.current !== null) {
        window.clearTimeout(seekingTimeoutRef.current);
      }
      seekingTimeoutRef.current = window.setTimeout(() => {
        isSeekingRef.current = false;
        targetSeekTimeRef.current = null;
        seekingTimeoutRef.current = null;
      }, 800);
      video.currentTime = safeTime;
      if (hlsRef.current) {
        hlsRef.current.startLoad(safeTime);
      }
      return;
    }

    // Đang kéo chuột: điều phối nạp khung hình qua requestAnimationFrame để lướt mượt 60/120 FPS
    pendingScrubTimeRef.current = safeTime;
    if (scrubRafRef.current === null) {
      scrubRafRef.current = requestAnimationFrame(() => {
        scrubRafRef.current = null;
        const v = videoRef.current;
        if (!v || pendingScrubTimeRef.current === null) return;
        // Nếu trình duyệt đang bận seek frame trước đó, chờ onSeeked hoàn thành rồi mới seek mốc mới nhất
        if (isSeekingRef.current) return;

        const nextTime = pendingScrubTimeRef.current;
        isSeekingRef.current = true;
        v.currentTime = nextTime;
      });
    }
  };

  // Tua từng frame (chuẩn frame rate: 60 FPS hoặc 120 FPS)
  const stepFrame = (step: number) => {
    if (isLiveRef.current) {
      isLiveRef.current = false;
      setIsLive(false);
      setIsPlaying(false);
      const v = replayVideoRef.current;
      const latestEdge = Math.max(hlsLiveEdge, hlsLiveEdgeRef.current);
      const start = Math.max(0, latestEdge - 180);
      const end = Math.max(start + 0.1, latestEdge);
      const target = v && v.currentTime >= start ? v.currentTime : Math.max(start, end - 0.25);
      updateFrozenTimeline({ start, end });
      performScrub(target, true);
      return;
    }

    const v = replayVideoRef.current;
    if (!v) return;
    lastManualPauseAtRef.current = Date.now();
    setIsPlaying(false);
    v.pause();
    const currentFrozen = frozenTimelineRef.current ?? frozenTimeline;
    const latestEdge = Math.max(hlsLiveEdge, hlsLiveEdgeRef.current);
    const start = currentFrozen?.start ?? Math.max(0, latestEdge - 180);
    const end = currentFrozen?.end ?? Math.max(start + 0.1, latestEdge);
    // Mỗi step đúng 1 frame theo stepFps (60 FPS ~0.0167s hoặc 120 FPS ~0.0083s)
    const frameDuration = 1 / stepFps;
    const currentBase = pendingScrubTimeRef.current !== null ? pendingScrubTimeRef.current : v.currentTime;
    const target = Math.max(start, Math.min(end, currentBase + step * frameDuration));
    pendingScrubTimeRef.current = target;
    performScrub(target, true);
  };

  // Seek bar (DVR window): nhận ratio (0..1) hoặc timestamp cụ thể
  const handleSeek = (ratioOrTime: number, isRatio = true) => {
    const video = replayVideoRef.current;
    if (!video) return;

    const currentFrozen = frozenTimelineRef.current ?? frozenTimeline;
    const latestEdge = Math.max(hlsLiveEdge, hlsLiveEdgeRef.current);
    const start = currentFrozen?.start ?? Math.max(0, latestEdge - 180);
    const end = currentFrozen?.end ?? Math.max(start + 0.1, latestEdge);
    const span = Math.max(0.1, end - start);

    if (isLiveRef.current) {
      const ratio = isRatio ? ratioOrTime : Math.max(0, Math.min(1, (ratioOrTime - start) / span));
      isLiveRef.current = false;
      setIsLive(false);
      setIsPlaying(false);
      updateFrozenTimeline({ start, end });
      performScrub(start + ratio * span, true);
      return;
    }

    const targetTime = isRatio ? start + ratioOrTime * span : ratioOrTime;
    performScrub(targetTime, true);
  };

  // Toggle play/pause trên <video> native
  const togglePlay = () => {
    if (isLiveRef.current) {
      // Đang Live mà bấm pause -> chuyển sang Replay và dừng ở khung hình mép Live
      isLiveRef.current = false;
      setIsLive(false);
      setIsPlaying(false);
      const v = replayVideoRef.current;
      if (v) {
        lastManualPauseAtRef.current = Date.now();
        v.muted = true;
        v.currentTime = hlsLiveEdge;
        v.pause();
      }
      return;
    }

    const v = replayVideoRef.current;
    if (!v) return;
    if (v.paused) {
      v.play().catch(() => {});
      setIsPlaying(true);
    } else {
      lastManualPauseAtRef.current = Date.now();
      v.pause();
      setIsPlaying(false);
    }
  };

  // Enter: chuyển chế độ Live <-> Slow-Mo (không gán mốc nữa)
  // ArrowLeft / ArrowRight: tua từng frame
  // Phím cách (Space): Play / Pause
  const handleEnterModeSwitch = (e: KeyboardEvent) => {
    if (isTextOverlayOpen) return;

    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || (target as any).isContentEditable)) {
      return;
    }

    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      stepFrame(-1);
      return;
    }

    if (e.key === 'ArrowRight') {
      e.preventDefault();
      stepFrame(1);
      return;
    }

    if (e.key === ' ' || e.code === 'Space') {
      e.preventDefault();
      togglePlay();
      return;
    }

    if (e.key === 'm' || e.key === 'M') {
      e.preventDefault();
      toggleFlip();
      return;
    }

    if (e.key === 's' || e.key === 'S') {
      e.preventDefault();
      if (!isLiveRef.current && scheduledSlowRef.current) {
        jumpToScheduledSlow();
      } else {
        toggleScheduledSlow();
      }
      return;
    }

    if (e.key === 'f' || e.key === 'F') {
      e.preventDefault();
      toggleFullscreen();
      return;
    }

    if ((e.key === 'c' || e.key === 'C') && onAiCaptureRef.current) {
      e.preventDefault();
      triggerAiCaptureRef.current('sniper', sniperCursorRef.current);
      return;
    }

    if ((e.key === 'r' || e.key === 'R') && onToggleSniperRef.current) {
      e.preventDefault();
      onToggleSniperRef.current();
      return;
    }

    if (isLiveRef.current && (e.key === '+' || e.key === '=')) {
      e.preventDefault();
      handleSetRemoteZoomRef.current(remoteZoomRef.current + 0.2);
      return;
    }

    if (isLiveRef.current && e.key === '-') {
      e.preventDefault();
      handleSetRemoteZoomRef.current(remoteZoomRef.current - 0.2);
      return;
    }

    if (e.key === 'Escape' && isFullscreen) {
      e.preventDefault();
      toggleFullscreen();
      return;
    }

    if (e.key !== 'Enter' && e.code !== 'Enter' && e.code !== 'NumpadEnter') return;

    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    if (isLiveRef.current) {
      switchToSlow(0.25);
    } else {
      jumpToLive();
    }
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => handleEnterModeSwitch(e);
    const onKeyUp = (e: KeyboardEvent) => {
      if (isTextOverlayOpen) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || (target as any).isContentEditable)) {
        return;
      }
      if (e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter' || e.key === ' ' || e.code === 'Space') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
    };
  }, [isTextOverlayOpen, isLive]);

  // Chrome/Safari tối thiểu hỗ trợ playbackRate = 0.0625 (1/16). 0.05 sẽ throw NotSupportedError.
  const speedOptions = [0.0625, 0.1, 0.125, 0.25, 0.35, 0.5, 0.75, 1.0];

  // Menu chọn tốc độ Custom chuẩn YouTube (tránh iPad văng fullscreen do thẻ select)
  const [isSpeedMenuOpen, setIsSpeedMenuOpen] = useState(false);
  const speedMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isSpeedMenuOpen) return;
    const handleClickOutside = (e: MouseEvent | TouchEvent) => {
      if (speedMenuRef.current && !speedMenuRef.current.contains(e.target as Node)) {
        setIsSpeedMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('touchstart', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('touchstart', handleClickOutside);
    };
  }, [isSpeedMenuOpen]);
  const hasStreamData = !!stream && (hasFrame || hasLiveFrame || (hlsLiveEdge > hlsWindowStart) || duration > 0);
  const activeDuration = !hasStreamData
    ? 0
    : Math.max(liveElapsedSeconds, hlsLiveEdge > hlsWindowStart ? hlsLiveEdge - hlsWindowStart : 0, duration);
  const timelineStart = !hasStreamData ? 0 : (frozenTimeline?.start ?? hlsWindowStart);
  const currentLiveEdge = !hasStreamData ? 0 : (hlsLiveEdge > hlsWindowStart ? hlsLiveEdge : (timelineStart + activeDuration));
  // Khi đang xem Live: timelineEnd dài ra theo camera; Khi đang xem lại (Replay): timelineEnd được giữ cố định theo frozenTimeline để mốc tua không bị trôi giật
  const timelineEnd = !hasStreamData ? 0 : (isLive ? currentLiveEdge : (frozenTimeline?.end ?? currentLiveEdge));

  // YouTube-style seekbar state
  const seekbarRef = useRef<HTMLDivElement | null>(null);
  const [seekHoverTime, setSeekHoverTime] = useState<number | null>(null);
  const [seekHoverX, setSeekHoverX] = useState<number>(0);
  const [isDraggingSeek, setIsDraggingSeek] = useState(false);
  const [dragRatio, setDragRatio] = useState<number | null>(null);
  const dragRatioRef = useRef<number | null>(null);

  // Utility: chuyển giây sang MM:SS hoặc H:MM:SS. Hỗ trợ hiển thị phần trăm giây cho 120 FPS
  const formatTime = (seconds: number, showFraction = false): string => {
    if (!Number.isFinite(seconds) || seconds < 0) return showFraction ? '0:00.00' : '0:00';
    const totalCentis = Math.floor(seconds * 100);
    const totalSec = Math.floor(totalCentis / 100);
    const centis = totalCentis % 100;
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const sec = totalSec % 60;
    const base = h > 0
      ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
      : `${m}:${String(sec).padStart(2, '0')}`;
    if (showFraction) {
      return `${base}.${String(centis).padStart(2, '0')}`;
    }
    return base;
  };

  // Tính ratio vị trí con trỏ trên seekbar
  const getSeekRatio = (clientX: number): number => {
    const bar = seekbarRef.current;
    if (!bar) return 0;
    const rect = bar.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  const handleSeekbarMouseMove = (e: React.MouseEvent) => {
    const bar = seekbarRef.current;
    if (!bar || !hasStreamData || activeDuration === 0) return;
    const rect = bar.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const span = Math.max(1, timelineEnd - timelineStart);
    setSeekHoverTime(timelineStart + ratio * span);
    setSeekHoverX(e.clientX - rect.left);

    if (isDraggingSeek) {
      dragRatioRef.current = ratio;
      setDragRatio(ratio);
      if (!isLive) {
        performScrub(timelineStart + ratio * span, false);
      }
    }
  };

  const handleSeekbarMouseLeave = () => {
    if (!isDraggingSeek) setSeekHoverTime(null);
  };

  const handleSeekbarMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const bar = seekbarRef.current;
    if (!bar || !hasStreamData || activeDuration === 0) return;

    const initialRatio = getSeekRatio(e.clientX);
    setIsDraggingSeek(true);
    isDraggingSeekRef.current = true;
    dragRatioRef.current = initialRatio;
    setDragRatio(initialRatio);

    const wasLive = isLiveRef.current;
    const video = replayVideoRef.current;
    if (video) {
      wasPlayingBeforeDragRef.current = wasLive ? true : !video.paused;
      video.pause();
      setIsPlaying(false);
    }

    if (isLiveRef.current) {
      isLiveRef.current = false;
      setIsLive(false);
      updateFrozenTimeline({
        start: hlsWindowStart,
        end: hlsLiveEdge
      });
    }

    const activeTimeline = frozenTimelineRef.current ?? { start: hlsWindowStart, end: hlsLiveEdge };
    const span = Math.max(0.1, activeTimeline.end - activeTimeline.start);
    const targetTime = activeTimeline.start + initialRatio * span;
    performScrub(targetTime, false);

    const onMouseMove = (mv: MouseEvent) => {
      const r = getSeekRatio(mv.clientX);
      dragRatioRef.current = r;
      setDragRatio(r);
      const curTimeline = frozenTimelineRef.current ?? { start: hlsWindowStart, end: hlsLiveEdge };
      const curSpan = Math.max(0.1, curTimeline.end - curTimeline.start);
      setSeekHoverX(mv.clientX - (seekbarRef.current?.getBoundingClientRect().left ?? 0));
      setSeekHoverTime(curTimeline.start + r * curSpan);

      const curTargetTime = curTimeline.start + r * curSpan;
      performScrub(curTargetTime, false);
    };

    const onMouseUp = (mu: MouseEvent) => {
      const finalRatio = dragRatioRef.current ?? getSeekRatio(mu.clientX);
      setIsDraggingSeek(false);
      isDraggingSeekRef.current = false;
      setDragRatio(null);
      dragRatioRef.current = null;
      setSeekHoverTime(null);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);

      const curTimeline = frozenTimelineRef.current ?? { start: hlsWindowStart, end: hlsLiveEdge };
      const curSpan = Math.max(0.1, curTimeline.end - curTimeline.start);
      const finalTime = curTimeline.start + finalRatio * curSpan;
      // Nhả chuột: seek chính xác tuyệt đối vào frame mục tiêu
      performScrub(finalTime, true);
      // Chỉ phát tiếp nếu trước đó người dùng đang xem live hoặc đang phát;
      // Nếu đang tạm dừng (pause), giữ nguyên trạng thái tạm dừng tại đúng frame vừa chọn!
      if (wasPlayingBeforeDragRef.current && replayVideoRef.current) {
        if (!replayVideoRef.current.seeking) {
          replayVideoRef.current.playbackRate = playbackRate;
          replayVideoRef.current.play().catch(() => {});
          setIsPlaying(true);
        } else {
          // Trình duyệt đang nạp frame mục tiêu: chờ onSeeked hoàn tất rồi mới phát để không bị giật lùi
          pendingPlayAfterSeekRef.current = true;
        }
      }
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  // Touch support
  const handleSeekbarTouchStart = (e: React.TouchEvent) => {
    if (!e.touches[0] || !hasStreamData || activeDuration === 0) return;
    const initialRatio = getSeekRatio(e.touches[0].clientX);
    setIsDraggingSeek(true);
    isDraggingSeekRef.current = true;
    dragRatioRef.current = initialRatio;
    setDragRatio(initialRatio);

    const wasLive = isLiveRef.current;
    const video = replayVideoRef.current;
    if (video) {
      wasPlayingBeforeDragRef.current = wasLive ? true : !video.paused;
      video.pause();
      setIsPlaying(false);
    }

    if (isLiveRef.current) {
      isLiveRef.current = false;
      setIsLive(false);
      updateFrozenTimeline({
        start: hlsWindowStart,
        end: hlsLiveEdge
      });
    }

    const activeTimeline = frozenTimelineRef.current ?? { start: hlsWindowStart, end: hlsLiveEdge };
    const span = Math.max(0.1, activeTimeline.end - activeTimeline.start);
    const targetTime = activeTimeline.start + initialRatio * span;
    performScrub(targetTime, false);

    const onTouchMove = (mv: TouchEvent) => {
      if (!mv.touches[0]) return;
      const r = getSeekRatio(mv.touches[0].clientX);
      dragRatioRef.current = r;
      setDragRatio(r);
      const curTimeline = frozenTimelineRef.current ?? { start: hlsWindowStart, end: hlsLiveEdge };
      const curSpan = Math.max(0.1, curTimeline.end - curTimeline.start);
      const curTargetTime = curTimeline.start + r * curSpan;
      performScrub(curTargetTime, false);
    };

    const onTouchEnd = () => {
      const finalRatio = dragRatioRef.current ?? initialRatio;
      setIsDraggingSeek(false);
      isDraggingSeekRef.current = false;
      setDragRatio(null);
      dragRatioRef.current = null;
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onTouchEnd);

      const curTimeline = frozenTimelineRef.current ?? { start: hlsWindowStart, end: hlsLiveEdge };
      const curSpan = Math.max(0.1, curTimeline.end - curTimeline.start);
      const finalTime = curTimeline.start + finalRatio * curSpan;
      // Nhả tay: seek chính xác tuyệt đối vào frame mục tiêu
      performScrub(finalTime, true);
      // Chỉ phát tiếp nếu trước đó người dùng đang xem live hoặc đang phát;
      // Nếu đang tạm dừng (pause), giữ nguyên trạng thái tạm dừng tại đúng frame vừa chọn!
      if (wasPlayingBeforeDragRef.current && replayVideoRef.current) {
        if (!replayVideoRef.current.seeking) {
          replayVideoRef.current.playbackRate = playbackRate;
          replayVideoRef.current.play().catch(() => {});
          setIsPlaying(true);
        } else {
          // Trình duyệt đang nạp frame mục tiêu: chờ onSeeked hoàn tất rồi mới phát để không bị giật lùi
          pendingPlayAfterSeekRef.current = true;
        }
      }
    };

    window.addEventListener('touchmove', onTouchMove, { passive: true });
    window.addEventListener('touchend', onTouchEnd);
  };

  // Progress ratio cho fill bar: ưu tiên vị trí tay đang kéo mượt mà 60fps
  const totalSpan = !hasStreamData || activeDuration === 0 ? 0 : Math.max(1, timelineEnd - timelineStart);
  const currentVideoRatio = (!hasStreamData || activeDuration === 0)
    ? 0
    : (isLive
        ? 1.0
        : (timelineEnd > timelineStart
            ? Math.max(0, Math.min(1, (currentTime - timelineStart) / totalSpan))
            : 0));
  const seekFillRatio = dragRatio !== null ? dragRatio : currentVideoRatio;

  // Tính toán vị trí Chấm Vàng HLS và Cờ Hẹn trên thanh timeline
  const lastHlsEnd = bufferedRanges.length > 0 ? bufferedRanges[bufferedRanges.length - 1].end : 0;
  const hlsBufferRatio = totalSpan > 0 ? Math.max(0, Math.min(1, (lastHlsEnd - timelineStart) / totalSpan)) : 0;
  const flagMarkerRatio = (scheduledSlow && totalSpan > 0) ? Math.max(0, Math.min(1, (scheduledSlow.targetTime - timelineStart) / totalSpan)) : null;

  // Thời gian hiển thị ở đầu bên trái: đi theo tay kéo mượt mà, khi Live luôn hiện mốc mới nhất
  const displayCurrentTime = (!hasStreamData || activeDuration === 0)
    ? 0
    : (dragRatio !== null
        ? dragRatio * totalSpan
        : (isLive ? totalSpan : Math.max(0, currentTime - timelineStart)));

  return (
    <div
      ref={playerContainerRef}
      className={`glass-panel overflow-hidden shadow-2xl border border-indigo-500/20 flex flex-col transition-all ${
        isFullscreen
          ? 'fixed inset-0 z-[999999] w-screen h-screen rounded-none bg-black max-h-none border-none'
          : 'rounded-2xl'
      }`}
    >
      {/* Header Info Bar */}
      <div className="px-3 py-1.5 sm:px-4 sm:py-2 bg-slate-900/80 border-b border-white/5 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-1 sm:gap-0">
        <div className="flex items-center space-x-2 sm:space-x-3 w-full sm:w-auto justify-between sm:justify-start">
          <div className={`flex items-center space-x-1.5 px-2 py-0.5 rounded-full text-[10px] sm:text-[11px] font-semibold flex-shrink-0 border ${
            isLive
              ? hasLiveFrame
                ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                : 'bg-red-500/15 border-red-500/30 text-red-400 animate-pulse'
              : 'bg-amber-500/10 border-amber-500/30 text-amber-300'
          }`}>
            {isLive ? <Radio className="w-3 h-3 animate-spin" /> : <Gauge className="w-3 h-3" />}
            <span>{isLive ? (hasLiveFrame ? '🔴 WebRTC LIVE (0.2s)' : '🟡 LIVE (HLS Đang Nối...)') : `SLOW - ${playbackRate}x`}</span>
          </div>
          <span className="text-xs font-medium text-slate-300 truncate max-w-[180px] sm:max-w-none">
            {roomName ? `Room: ${roomName}` : (stream ? `Streamer: ${stream.username}` : 'Đang chờ luồng Live...')}
          </span>
        </div>

        <div className="flex items-center space-x-1.5 sm:space-x-2 self-end sm:self-auto">
          <span className="px-1.5 py-0.2 rounded bg-amber-500/10 text-amber-300 text-[10px] font-mono font-medium border border-amber-500/30 flex items-center gap-1" title="Playlist HLS (.m3u8) do server slice; segment .ts chứa toàn bộ frame 120/240fps gốc.">
            HLS DVR
          </span>
          <span className="px-1.5 py-0.2 rounded bg-emerald-500/20 text-emerald-300 text-[10px] font-mono font-medium border border-emerald-500/30">
            Sync
          </span>
        </div>
      </div>

      {/* Video Container */}
      <div
        ref={videoContainerRef}
        onClick={handleLiveVideoClick}
        onDoubleClick={sniperEnabled ? undefined : toggleFullscreen}
        onMouseMove={(e) => {
          if (!onAiCaptureRef.current) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const pos = { x: e.clientX - rect.left, y: e.clientY - rect.top };
          sniperCursorRef.current = pos;
          if (sniperEnabledRef.current && !isRoiPinnedRef.current) {
            setSniperCursor(pos);
          }
        }}
        onMouseLeave={() => {
          if (!isRoiPinnedRef.current) {
            setSniperCursor(null);
          }
        }}
        style={{ touchAction: 'none' }}
        className={`relative w-full bg-black flex items-center justify-center group overflow-hidden select-none ${
          sniperEnabled ? 'cursor-crosshair' : 'cursor-pointer'
        } ${
          isFullscreen ? 'flex-1 h-full max-h-none aspect-auto' : (isSplitView ? 'aspect-video max-h-[62vh]' : 'aspect-video max-h-[58vh]')
        }`}
        title={
          sniperEnabled
            ? (isRoiPinned
                ? 'ROI đang GHIM: Click lên video để dời vị trí ô ROI. Bấm phím C hoặc nút Chụp ROI để chụp.'
                : 'ROI Bám Chuột đang BẬT: Click chuột trái (hoặc phím C) để chụp lá bài. Chỉnh Rộng/Dài ở thanh trượt bên dưới.')
            : 'Chạm bất kỳ đâu để lấy nét. Nhấp đúp chuột để Phóng to / Thu nhỏ toàn màn hình (F).'
        }
      >
        {/* 🎯 KHUNG ROI (Bám Chuột, Đang Ghim cố định, hoặc đang kéo thanh trượt Rộng/Dài để xem trực tiếp kích thước) */}
        {sniperEnabled && (isRoiPinned ? (pinnedRoiPos || sniperCursor) : (sniperCursor || (roiResizePreview ? { x: -1, y: -1 } : null))) && (() => {
          const activePos = isRoiPinned ? (pinnedRoiPos || sniperCursor) : sniperCursor;
          const useCenterFallback = !activePos;
          return (
          <div
            className="absolute pointer-events-none z-40 -translate-x-1/2 -translate-y-1/2"
            style={{
              left: useCenterFallback ? '50%' : `${activePos!.x}px`,
              top: useCenterFallback ? '50%' : `${activePos!.y}px`,
              width: `${sniperBoxWidth}px`,
              height: `${sniperBoxHeight}px`
            }}
          >
            <div className={`relative w-full h-full rounded-xl border-2 ${
              isRoiPinned
                ? 'border-amber-400/95 bg-amber-400/[0.06] shadow-[0_0_24px_rgba(245,158,11,0.35)]'
                : 'border-emerald-400/90 bg-emerald-400/[0.06] shadow-[0_0_24px_rgba(16,185,129,0.35)]'
            }`}>
              {/* 4 Corner L-Brackets */}
              <span className={`absolute -top-0.5 -left-0.5 w-4 h-4 border-t-[3px] border-l-[3px] rounded-tl-md ${isRoiPinned ? 'border-amber-300' : 'border-emerald-300'}`} />
              <span className={`absolute -top-0.5 -right-0.5 w-4 h-4 border-t-[3px] border-r-[3px] rounded-tr-md ${isRoiPinned ? 'border-amber-300' : 'border-emerald-300'}`} />
              <span className={`absolute -bottom-0.5 -left-0.5 w-4 h-4 border-b-[3px] border-l-[3px] rounded-bl-md ${isRoiPinned ? 'border-amber-300' : 'border-emerald-300'}`} />
              <span className={`absolute -bottom-0.5 -right-0.5 w-4 h-4 border-b-[3px] border-r-[3px] rounded-br-md ${isRoiPinned ? 'border-amber-300' : 'border-emerald-300'}`} />
              {/* Center Crosshair */}
              <span className={`absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-3.5 h-[1.5px] ${isRoiPinned ? 'bg-amber-300/90' : 'bg-emerald-300/90'}`} />
              <span className={`absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 h-3.5 w-[1.5px] ${isRoiPinned ? 'bg-amber-300/90' : 'bg-emerald-300/90'}`} />
              <span className={`absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-1.5 h-1.5 rounded-full shadow ${isRoiPinned ? 'bg-amber-300' : 'bg-emerald-300'}`} />
              {/* Live HUD Label */}
              <div className={`absolute -top-6 left-1/2 -translate-x-1/2 px-2 py-0.5 rounded-md bg-slate-950/90 border text-[10px] font-mono font-black whitespace-nowrap shadow-lg ${
                isRoiPinned ? 'border-amber-400/60 text-amber-300' : 'border-emerald-400/50 text-emerald-300'
              }`}>
                {isRoiPinned
                  ? `📌 GHIM ${sniperBoxWidth}×${sniperBoxHeight} • [C] Chụp`
                  : `🎯 ROI ${sniperBoxWidth}×${sniperBoxHeight} • Click / [C]`}
              </div>
            </div>
          </div>
          );
        })()}

        {/* ⚡ Hiệu ứng chớp màn trập khi vừa click bắt lá bài */}
        {sniperFlash && (
          <div
            className="absolute pointer-events-none z-50 -translate-x-1/2 -translate-y-1/2 rounded-xl border-4 border-white bg-emerald-400/25 shadow-[0_0_40px_rgba(16,185,129,0.9)] transition-all duration-150"
            style={{
              left: `${sniperFlash.x}px`,
              top: `${sniperFlash.y}px`,
              width: `${sniperFlash.w}px`,
              height: `${sniperFlash.h}px`
            }}
          />
        )}
        {/* 🎯 Khung ngắm Lấy Nét Tap-to-Focus màu vàng chớp sáng trên video */}
        {remoteFocusPoint && (
          <div
            className="absolute pointer-events-none z-50 -translate-x-1/2 -translate-y-1/2 transition-all duration-75"
            style={{ left: `${remoteFocusPoint.x}px`, top: `${remoteFocusPoint.y}px` }}
          >
            <div className="relative w-14 h-14 border-2 border-amber-400 rounded-lg shadow-xl shadow-amber-400/50 animate-pulse flex items-center justify-center bg-amber-400/15">
              <span className="absolute -top-1 w-2 h-0.5 bg-amber-300" />
              <span className="absolute -bottom-1 w-2 h-0.5 bg-amber-300" />
              <span className="absolute -left-1 h-2 w-0.5 bg-amber-300" />
              <span className="absolute -right-1 h-2 w-0.5 bg-amber-300" />
              <span className="w-2 h-2 rounded-full bg-amber-400 shadow animate-ping" />
            </div>
            <div className="text-[10px] text-amber-300 font-mono font-black bg-black/85 px-2 py-0.5 rounded-full shadow-lg mt-1 border border-amber-400/40 whitespace-nowrap text-center">
              LẤY NÉT
            </div>
          </div>
        )}

        {/* Cụm Điều Khiển Camera iPhone Từ Xa (PTZ Toolbar: Sáng, Thu Phóng Zoom, Lấy Nét) - Chỉ hiện khi đang xem Live */}
        {isLive && (
          <div
            data-ptz-toolbar="true"
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            className={`absolute ${isFullscreen ? 'top-16' : 'top-3'} right-3 z-40 flex flex-col items-end space-y-1 pointer-events-auto`}
          >
            <div className="flex items-center space-x-1 bg-slate-950/85 backdrop-blur-md px-2 py-1 rounded-xl border border-white/20 shadow-2xl">
              {/* Exposure Buttons: -0.5, 0, +0.5, +1.0 */}
              <span className="text-[10px] text-slate-400 font-bold mr-1 flex items-center">
                <Sun className="w-3 h-3 mr-0.5 text-amber-400" />
                SÁNG:
              </span>
              {[-0.5, 0.0, 0.5, 1.0].map((b) => (
                <button
                  key={b}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleSetRemoteExposure(b);
                  }}
                  className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-bold transition-all cursor-pointer ${
                    remoteExposure === b
                      ? 'bg-amber-500 text-slate-950 shadow-md shadow-amber-500/50 ring-1 ring-amber-300 font-black'
                      : 'bg-slate-800/80 hover:bg-slate-700 text-slate-300'
                  }`}
                  title={`Chỉnh bù sáng camera iPhone ${b > 0 ? `+${b}` : b} EV`}
                >
                  {b === 0 ? '0' : (b > 0 ? `+${b}` : b)}
                </button>
              ))}

              <span className="w-px h-3.5 bg-white/20 mx-1" />

              {/* Re-focus Button */}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  const targetRoom = roomId || stream?.userId || stream?.streamKey || '';
                  if (socket) {
                    socket.emit('camera_control', { roomId: targetRoom, action: 'focus', x: 0.5, y: 0.5 });
                    showModeNotice('live', 'TỰ ĐỘNG LẤY NÉT', 'Đã yêu cầu iPhone lấy nét lại tâm bàn', '');
                  }
                }}
                className="px-1.5 py-0.5 rounded bg-slate-800/80 hover:bg-slate-700 text-emerald-400 hover:text-emerald-300 text-[10px] font-mono font-bold flex items-center space-x-1 transition-all cursor-pointer border border-emerald-500/30"
                title="Lấy nét lại tâm bàn (Center Auto-Focus)"
              >
                <RefreshCw className="w-2.5 h-2.5" />
                <span>Nét Tâm</span>
              </button>
            </div>

            {/* Thanh Thu Phóng Ống Kính Camera iPhone Từ Xa (1x -> 4x, giới hạn 4x giúp iPhone mát & nét) */}
            <div className="flex flex-wrap items-center justify-end gap-1 bg-slate-950/85 backdrop-blur-md px-2 py-1 rounded-xl border border-cyan-500/30 shadow-2xl">
              <span className="text-[10px] text-cyan-300 font-bold flex items-center mr-0.5">
                <ZoomIn className="w-3 h-3 mr-0.5 text-cyan-400" />
                ZOOM:
              </span>
              {[1, 1.5, 2, 2.5, 3, 4].map((z) => {
                const isActive = Math.abs(remoteZoom - z) < 0.05;
                return (
                  <button
                    key={z}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleSetRemoteZoom(z);
                    }}
                    className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-bold transition-all cursor-pointer ${
                      isActive
                        ? 'bg-cyan-500 text-slate-950 shadow-md shadow-cyan-500/50 ring-1 ring-cyan-300 font-black'
                        : 'bg-slate-800/80 hover:bg-slate-700 text-slate-300'
                    }`}
                    title={`Thu phóng camera iPhone ${z}x`}
                  >
                    {z}x
                  </button>
                );
              })}

              <span className="w-px h-3.5 bg-white/20 mx-0.5" />

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleSetRemoteZoom(remoteZoom - 0.2);
                }}
                disabled={remoteZoom <= 1.0}
                className="w-5 h-5 rounded bg-slate-800/90 hover:bg-slate-700 disabled:opacity-40 text-white font-mono text-xs font-black flex items-center justify-center cursor-pointer"
                title="Thu nhỏ camera iPhone (-0.2x, phím -)"
              >
                −
              </button>
              <input
                type="range"
                min={1}
                max={4}
                step={0.1}
                value={remoteZoom}
                onChange={(e) => handleSetRemoteZoom(parseFloat(e.target.value), true)}
                onClick={(e) => e.stopPropagation()}
                className="w-16 sm:w-20 h-1.5 accent-cyan-400 cursor-pointer"
                title={`Kéo chỉnh mức thu phóng camera iPhone (${remoteZoom.toFixed(1)}x)`}
              />
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleSetRemoteZoom(remoteZoom + 0.2);
                }}
                disabled={remoteZoom >= 4.0}
                className="w-5 h-5 rounded bg-slate-800/90 hover:bg-slate-700 disabled:opacity-40 text-white font-mono text-xs font-black flex items-center justify-center cursor-pointer"
                title="Phóng to camera iPhone (+0.2x, phím +)"
              >
                +
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleSetRemoteZoom(1.0);
                }}
                className={`px-1.5 py-0.5 rounded font-mono text-[10px] font-black border transition-all cursor-pointer ${
                  remoteZoom > 1.01
                    ? 'bg-cyan-500/20 border-cyan-400/50 text-cyan-200 hover:bg-cyan-500/35'
                    : 'bg-slate-900 border-white/10 text-slate-400'
                }`}
                title="Bấm để đưa thu phóng camera iPhone về 1.0x"
              >
                {remoteZoom.toFixed(1)}x
              </button>
            </div>

            <div className="text-[9px] text-slate-400/90 font-medium bg-black/60 backdrop-blur px-2 py-0.5 rounded-md pointer-events-none border border-white/5">
              {sniperEnabled
                ? '🎯 ROI Bám Chuột BẬT: Click video để chụp AI (phím R lấy nét, +/- thu phóng)'
                : '💡 Chạm vào bàn Live để lấy nét điểm đó (phím +/- thu phóng camera)'}
            </div>
          </div>
        )}

        {textOverlays.map((item) => (
          <div
            key={item.id}
            data-text-overlay="true"
            style={{
              position: 'absolute',
              left: `${item.x}%`,
              top: `${item.y}%`,
              color: item.color,
              fontSize: `${item.fontSize}px`,
              backgroundColor: item.bgColor || 'rgba(0,0,0,0.65)',
              userSelect: 'none',
              cursor: 'move',
              zIndex: 35
            }}
            onMouseDown={(e) => handleStartDrag(e, item.id)}
            onTouchStart={(e) => handleStartTouchDrag(e, item.id)}
            className="px-2.5 py-1 rounded-lg font-bold font-mono shadow-2xl border border-white/25 flex items-center space-x-1.5 backdrop-blur-sm group transition-shadow hover:ring-2 hover:ring-amber-400 active:cursor-grabbing"
            title="Kéo thả để di chuyển vị trí"
          >
            <span>{item.text}</span>
            {isTextOverlayOpen && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleDeleteTextOverlay(item.id);
                }}
                className="w-4 h-4 rounded-full bg-red-600 hover:bg-red-500 text-white flex items-center justify-center text-[10px] ml-1"
                title="Xóa chữ này"
              >
                ✕
              </button>
            )}
          </div>
        ))}

        {/* QUAN TRỌNG: thẻ <video> phải LUÔN mount trong DOM, không được conditional-render theo
            hasFrame — vì effect khởi tạo HLS cần videoRef.current tồn tại TRƯỚC khi có frame đầu
            tiên. Nếu ẩn video đằng sau `hasFrame ? ... : ...` sẽ tạo deadlock: video chỉ mount khi
            hasFrame=true, nhưng hasFrame chỉ được set true SAU khi HLS đã load được vào video đó. */}
        {/* Thẻ 2: HLS DVR Replay & HLS Live Fallback (MÀN HÌNH TO KHI TUA) */}
        <video
          ref={replayVideoRef}
          crossOrigin="anonymous"
          className={`w-full h-full object-contain bg-black transition-opacity duration-150 ${
            !isLive || !hasLiveFrame ? 'opacity-100 z-20 pointer-events-auto' : 'opacity-0 z-0 pointer-events-none'
          }`}
          style={{
            transform: `scaleX(${isFlipped ? -1 : 1}) rotate(${rotation}deg) scale(${rotation % 180 === 0 ? 1 : (sourceIsPortrait ? 16 / 9 : 9 / 16)}) translateZ(0)`,
            transition: 'transform 0.1s ease-out',
            position: 'absolute',
            inset: 0,
            imageRendering: 'auto' as any,
            willChange: 'transform',
            // Tắt CSS filter khi Fullscreen + bật ROI AI để tránh nghẽn GPU DirectComposition lúc chụp Slow-Mo
            filter: (!isMobileDevice && isSharpBoost && !(isFullscreen && sniperEnabled)) ? 'contrast(1.15) brightness(1.1) saturate(1.05)' : 'none'
          }}
          playsInline
          muted={isLive ? true : (isMuted || playbackRate !== 1.0)}
        />

        {/* Lớp đóng băng khung hình A khi đang Pause và quét ngầm A±5 (chống video giật/tua trước mắt) */}
        {freezeOverlayUrl && !isLive && (
          <img
            src={freezeOverlayUrl}
            alt="Freeze Frame"
            className="w-full h-full object-contain bg-black pointer-events-none select-none z-[25]"
            style={{
              transform: `scaleX(${isFlipped ? -1 : 1}) rotate(${rotation}deg) scale(${rotation % 180 === 0 ? 1 : (sourceIsPortrait ? 16 / 9 : 9 / 16)}) translateZ(0)`,
              position: 'absolute',
              inset: 0,
              filter: (!isMobileDevice && isSharpBoost && !(isFullscreen && sniperEnabled)) ? 'contrast(1.15) brightness(1.1) saturate(1.05)' : 'none'
            }}
          />
        )}

        {/* Thẻ 1: Live WebRTC
            - Khi LIVE: Màn hình to toàn bộ.
            - Khi TUA: Ẩn hoàn toàn để dồn 100% GPU cho màn hình tua lại sắc nét, mượt mà và sáng rõ nhất (không có ô PiP che khuất) */}
        <div
          style={
            !isLive && hasLiveFrame
              ? {
                  width: `${pipWidth}px`,
                  aspectRatio: '16 / 9',
                  left: pipPos ? `${pipPos.xPercent}%` : undefined,
                  right: pipPos ? undefined : '12px',
                  top: pipPos ? `${pipPos.yPercent}%` : '12px'
                }
              : undefined
          }
          onClick={isLive ? handleLiveVideoClick : undefined}
          onMouseDown={!isLive ? (e) => handlePipMouseDown(e.clientX, e.clientY) : undefined}
          onTouchStart={!isLive ? handlePipTouchStart : undefined}
          className={`select-none ${
            isLive
              ? hasLiveFrame
                ? 'absolute inset-0 w-full h-full z-10 opacity-100 pointer-events-auto'
                : 'absolute inset-0 w-full h-full z-0 opacity-0 pointer-events-none'
              : hasLiveFrame
                ? `absolute z-30 rounded-xl overflow-hidden border-2 border-red-500 shadow-2xl bg-black pointer-events-auto ${isPipDragging ? 'cursor-grabbing scale-[1.02]' : 'cursor-grab hover:border-red-400'}`
                : 'hidden pointer-events-none opacity-0'
          }`}
        >
          <video
            ref={liveVideoRef}
            crossOrigin="anonymous"
            className="w-full h-full object-contain bg-black pointer-events-none opacity-100"
            style={{
              transform: `scaleX(${isFlipped ? -1 : 1}) rotate(${rotation}deg) scale(${rotation % 180 === 0 ? 1 : (sourceIsPortrait ? 16 / 9 : 9 / 16)}) translateZ(0)`,
              transition: 'transform 0.1s ease-out',
              imageRendering: 'auto' as any,
              willChange: 'transform',
              filter: (!isMobileDevice && isSharpBoost && isLive && !(isFullscreen && sniperEnabled)) ? 'contrast(1.15) brightness(1.1) saturate(1.05)' : 'none'
            }}
            playsInline
            muted={isMuted}
            autoPlay
          />
        </div>

        {!isLive && hasLiveFrame && (
          <div
            className="absolute z-30 rounded-xl overflow-hidden pointer-events-none select-none"
            style={{
              width: `${pipWidth}px`,
              aspectRatio: '16 / 9',
              left: pipPos ? `${pipPos.xPercent}%` : undefined,
              right: pipPos ? undefined : '12px',
              top: pipPos ? `${pipPos.yPercent}%` : '12px'
            }}
          >
            <div className="absolute top-0 inset-x-0 flex items-center justify-between px-1.5 py-1 bg-gradient-to-b from-black/85 via-black/40 to-transparent">
              <div className="flex items-center space-x-1 bg-red-600/90 text-white text-[9px] font-black px-1.5 py-0.5 rounded shadow">
                <span className="w-1.5 h-1.5 rounded-full bg-white animate-ping" />
                <span>{hasLiveFrame ? 'LIVE (0.2s)' : 'LIVE'}</span>
              </div>
              <div className="flex items-center space-x-1 pointer-events-auto">
                <button
                  type="button"
                  onClick={togglePipCorner}
                  onMouseDown={(e) => e.stopPropagation()}
                  onTouchStart={(e) => e.stopPropagation()}
                  className="px-1.5 py-0.5 rounded bg-slate-900/85 hover:bg-slate-800 text-white text-[9px] font-bold border border-white/20"
                  title="Đổi góc Trái / Phải"
                >
                  ⇄
                </button>
                <button
                  type="button"
                  onClick={cyclePipSize}
                  onMouseDown={(e) => e.stopPropagation()}
                  onTouchStart={(e) => e.stopPropagation()}
                  className="px-1.5 py-0.5 rounded bg-slate-900/85 hover:bg-slate-800 text-white text-[9px] font-bold border border-white/20"
                  title="Đổi cỡ khung Live"
                >
                  ⤢
                </button>
              </div>
            </div>
            <div
              onMouseDown={handlePipResizeStart}
              onTouchStart={handlePipResizeStart}
              className="absolute bottom-0 right-0 w-5 h-5 cursor-nwse-resize flex items-end justify-end p-0.5 text-white/80 hover:text-white bg-black/50 rounded-tl pointer-events-auto"
              title="Kéo để chỉnh kích thước khung Live"
            >
              <span className="text-[9px] leading-none select-none">◢</span>
            </div>
          </div>
        )}

        {!hasFrame && !hasLiveFrame && (
          <div className="flex flex-col items-center justify-center p-3 sm:p-6 text-center space-y-1.5 sm:space-y-2 text-slate-500 z-20">
            <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-full bg-slate-900 border border-white/10 flex items-center justify-center text-indigo-400 animate-pulse">
              <Camera className="w-5 h-5 sm:w-6 sm:h-6" />
            </div>
            <p className="text-xs sm:text-sm font-medium text-slate-300">
              {stream ? 'Đang kết nối tín hiệu trực tiếp (120/240fps)...' : 'Đang chờ điện thoại phát trực tiếp...'}
            </p>
            {!stream && (
              <div className="flex flex-col items-center space-y-1 max-w-sm">
                <p className="text-[11px] text-slate-400">
                  Mở app iOS trên iPhone, nhập Server IP:
                </p>
                <div className="inline-flex items-center space-x-1.5 bg-slate-950 px-2.5 py-1 rounded-xl border border-amber-500/40 shadow-inner">
                  <code className="text-amber-300 font-mono text-xs font-bold select-all">
                    {detectedServerUrl}
                  </code>
                  <button
                    type="button"
                    onClick={handleCopyServerUrl}
                    className="p-0.5 px-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 border border-white/10 text-[10px] font-semibold flex items-center space-x-1 transition-all active:scale-95"
                    title="Sao chép Server IP"
                  >
                    {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3 text-slate-300" />}
                    <span>{copied ? 'Đã chép' : 'Chép'}</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {modeNotice && typeof document !== 'undefined' && createPortal(
          <div
            key={modeNoticeKey}
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 2147483647,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              pointerEvents: 'none'
            }}
            aria-live="assertive"
          >
            <div className={`w-auto min-w-[260px] sm:min-w-[460px] max-w-[92vw] text-center px-4 py-4 sm:px-10 sm:py-8 rounded-3xl font-mono border-4 shadow-2xl backdrop-blur-xl transition-all animate-scaleIn ${
              modeNotice === 'slow'
                ? 'bg-amber-500/95 text-slate-950 border-amber-100 shadow-amber-500/50'
                : 'bg-red-600/95 text-white border-red-100 shadow-red-500/50'
            }`}>
              <div className="font-black text-xl sm:text-4xl tracking-wide">
                {modeNoticeTitle}
              </div>
              {modeNoticeSub && (
                <div className={`mt-2 text-sm sm:text-lg font-bold ${
                  modeNotice === 'slow' ? 'text-slate-900' : 'text-rose-100'
                }`}>
                  {modeNoticeSub}
                </div>
              )}
              {modeNoticeHint && (
                <div className={`mt-3 inline-block px-3.5 py-1 rounded-full text-xs sm:text-sm font-semibold border ${
                  modeNotice === 'slow'
                    ? 'bg-black/10 border-slate-950/20 text-slate-950'
                    : 'bg-white/15 border-white/30 text-white'
                }`}>
                  {modeNoticeHint}
                </div>
              )}
            </div>
          </div>,
          document.body
        )}

        {/* Live / Delayed Overlay Badge */}
        <div className="absolute top-2 left-2 flex flex-wrap items-center gap-1.5 z-10">
          {isLive ? (
            <span className="px-2.5 py-1 rounded-full bg-red-600 text-white font-bold text-[10px] sm:text-[11px] uppercase tracking-wider flex items-center shadow-lg shadow-red-600/50">
              <span className="w-2 h-2 rounded-full bg-white animate-ping mr-1.5" />
              Trực Tiếp
            </span>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => jumpToLive()}
                className="px-2.5 py-1 rounded-full bg-gradient-to-r from-red-600 to-rose-600 hover:from-red-500 hover:to-rose-500 text-white font-bold text-[10px] sm:text-[11px] uppercase tracking-wider flex items-center shadow-lg shadow-red-600/40 transition-all active:scale-95 animate-pulse"
                title="Bấm để nhảy ngay về hình ảnh Trực Tiếp (Live)"
              >
                <RotateCcw className="w-3.5 h-3.5 mr-1" />
                Về Live
              </button>

              <span className={`px-2.5 py-1 rounded-full font-bold font-mono text-[10px] sm:text-[11px] border flex items-center shadow-md backdrop-blur-md bg-amber-500/25 text-amber-300 border-amber-500/40`}>
                <Gauge className="w-3.5 h-3.5 mr-1 text-amber-400" />
                Slow {playbackRate}x {isPlaying ? '• Đang tua chậm' : '• Tạm dừng'}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Controls Bar */}
      <div className="p-2 sm:p-2.5 bg-slate-900/95 space-y-1.5 border-t border-white/5">
        <div className="flex items-center justify-between gap-2 pb-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            <div className={`inline-flex items-center gap-2 px-3 py-1 rounded-full border text-[11px] sm:text-xs font-black font-mono ${
              isLive
                ? 'bg-red-600/20 text-red-300 border-red-500/40'
                : 'bg-amber-500/20 text-amber-300 border-amber-500/40'
            }`}>
              <span className={`w-2 h-2 rounded-full ${isLive ? 'bg-red-400 animate-pulse' : 'bg-amber-400'}`} />
              {isLive ? 'CHẾ ĐỘ: LIVE - TRỰC TIẾP' : `CHẾ ĐỘ: SLOW - ${playbackRate}x`}
            </div>
            {streamDimensions && (
              <span className="px-2 py-0.5 rounded-full bg-slate-800 text-slate-300 border border-white/10 text-[10px] font-mono font-bold">
                {streamDimensions.width}x{streamDimensions.height}
              </span>
            )}

            {/* Thanh đo tốc độ mạng & Ping 2 chặng: iPhone -> Server & Web <- Server */}
            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
              {/* Chặng 1: iPhone -> Server */}
              <div 
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-900/90 border border-slate-700/60 text-[10px] sm:text-[11px] font-mono font-bold shadow-sm"
                title="Tốc độ đẩy luồng và độ trễ từ iPhone tới Server"
              >
                <span className={`w-2 h-2 rounded-full ${
                  !phoneStats || !phoneStats.isStreaming ? 'bg-slate-500' :
                  (phoneStats.ping < 80 ? 'bg-emerald-400' : (phoneStats.ping < 180 ? 'bg-amber-400' : 'bg-red-500 animate-pulse'))
                }`} />
                <span className="text-slate-400">📱 iPhone:</span>
                <span className="text-white">{phoneStats && phoneStats.isStreaming ? `${phoneStats.bitrate} Mbps` : 'Sẵn sàng'}</span>
                {phoneStats && phoneStats.isStreaming && (
                  <>
                    <span className="text-amber-400 font-extrabold">• {phoneStats.fps} FPS</span>
                    <span className="text-cyan-400 font-extrabold">• {phoneStats.ping}ms</span>
                  </>
                )}
              </div>

              {/* Chặng 2: Web <- Server */}
              <div 
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-900/90 border border-slate-700/60 text-[10px] sm:text-[11px] font-mono font-bold shadow-sm"
                title="Tốc độ tải video và độ trễ từ Web tới Server"
              >
                <span className={`w-2 h-2 rounded-full ${
                  webPing === null ? 'bg-slate-500' :
                  (webPing < 80 ? 'bg-emerald-400' : (webPing < 180 ? 'bg-amber-400' : 'bg-red-500'))
                }`} />
                <span className="text-slate-400">💻 Web:</span>
                <span className="text-white">{webBitrate !== null ? `${webBitrate.toFixed(1)} Mbps` : '--'}</span>
                <span className="text-cyan-400 font-extrabold">{webPing !== null ? `• ${webPing}ms` : ''}</span>
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            {scheduledSlow && !scheduledSlow.triggered ? (
              <div className="flex items-center gap-1">
                <span className="flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold border bg-cyan-500 text-slate-950 border-cyan-300 shadow-sm animate-pulse">
                  <span>⏳</span>
                  <span>Đang hẹn Slow {scheduledSlow.speed}x...</span>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    scheduledSlowRef.current = null;
                    setScheduledSlow(null);
                    if (hlsRef.current && isLiveRef.current) {
                      hlsRef.current.config.liveMaxLatencyDuration = 3.0;
                    }
                    showModeNotice('live', 'ĐÃ HỦY CỜ HẸN', 'Đã hủy lệnh tự động quay chậm', '');
                  }}
                  className="px-1.5 py-1 rounded-full text-[11px] font-bold text-slate-400 hover:text-red-400 transition-all"
                  title="Hủy mốc hẹn"
                >
                  ✕
                </button>
              </div>
            ) : scheduledSlow ? (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => jumpToScheduledSlow()}
                  className="flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold transition-all active:scale-95 border cursor-pointer bg-cyan-500/90 hover:bg-cyan-400 text-slate-950 border-cyan-300 shadow-sm"
                  title="Bấm để phát lại mốc hẹn (S)"
                >
                  <span>🚩</span>
                  <span>Mốc Hẹn {scheduledSlow.speed}x (S)</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    scheduledSlowRef.current = null;
                    setScheduledSlow(null);
                  }}
                  className="px-1.5 py-1 rounded-full text-[11px] font-bold text-slate-400 hover:text-red-400 transition-all"
                  title="Xóa mốc hẹn"
                >
                  ✕
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-1 flex-wrap">
                <button
                  type="button"
                  onClick={() => toggleScheduledSlow()}
                  className="flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold transition-all active:scale-95 border cursor-pointer bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-400 hover:to-orange-400 text-slate-950 border-amber-300 shadow-sm"
                  title="Cắm cờ hẹn tự động Slow sau khi lật bài (Phím tắt: S)"
                >
                  <span>🎯</span>
                  <span>Hẹn Slow {autoSlowSpeed}x (S)</span>
                </button>
                <div className="bg-slate-800/90 border border-white/10 rounded-full p-0.5 flex items-center gap-0.5 text-[10px] font-mono font-bold">
                  {[0.1, 0.25, 0.35, 0.5].map((spd) => (
                    <button
                      key={spd}
                      type="button"
                      onClick={() => setAutoSlowSpeed(spd)}
                      className={`px-1.5 py-0.5 rounded-full transition-all cursor-pointer ${
                        autoSlowSpeed === spd
                          ? 'bg-indigo-600 text-white shadow-sm'
                          : 'text-slate-400 hover:text-white'
                      }`}
                      title={`Chọn tốc độ hẹn Slow ${spd}x`}
                    >
                      {spd}x
                    </button>
                  ))}
                </div>
              </div>
            )}
            {!isLive && (
              <button
                type="button"
                onClick={() => jumpToLive()}
                className="px-3 py-1 rounded-full bg-red-600 hover:bg-red-500 text-white text-[11px] font-bold transition-all active:scale-95"
              >
                VỀ LIVE
              </button>
            )}
          </div>
        </div>

        {/* DVR Seekbar: YouTube-style với hover tooltip, progress fill, drag mượt */}
        <div className="flex items-center gap-2 px-1">
          {/* Thời gian hiện tại: hiển thị chi tiết mili-giây / phần trăm giây khi Replay hoặc đang kéo tua */}
          <span className="text-[11px] font-mono text-slate-300 min-w-[54px] tabular-nums flex-shrink-0">
            {formatTime(displayCurrentTime, !isLive || isDraggingSeek)}
          </span>

          {/* Seekbar track */}
          <div
            ref={seekbarRef}
            className="relative w-full group cursor-pointer select-none"
            style={{ height: 20, display: 'flex', alignItems: 'center' }}
            onMouseMove={handleSeekbarMouseMove}
            onMouseLeave={handleSeekbarMouseLeave}
            onMouseDown={handleSeekbarMouseDown}
            onTouchStart={handleSeekbarTouchStart}
          >
            {/* Track background */}
            <div className="absolute inset-x-0 rounded-full overflow-hidden transition-all"
              style={{ height: isDraggingSeek || seekHoverTime !== null ? 6 : 4, top: '50%', transform: 'translateY(-50%)' }}>
              {/* Grey track */}
              <div className="absolute inset-0 bg-slate-800/90 border border-slate-700/50" />
              
              {/* Dải HLS Buffer: Toàn bộ vùng đã nạp sẵn trong RAM (nổi bật màu vàng hổ phách) */}
              <div
                className="absolute left-0 top-0 h-full bg-gradient-to-r from-indigo-500/30 via-amber-400/40 to-amber-400/70 rounded-full pointer-events-none transition-all duration-300"
                style={{ width: `${hlsBufferRatio * 100}%` }}
                title="Vùng video HLS nét căng đã lưu sẵn trong RAM"
              />

              {/* Progress fill: Khi live chỉ chạy tới mép Live, khi replay chạy tới điểm tua */}
              {!isLive && (
                <div
                  className="absolute left-0 top-0 h-full rounded-full shadow-sm bg-indigo-500"
                  style={{
                    width: `${seekFillRatio * 100}%`,
                    transition: isDraggingSeek ? 'none' : 'width 0.1s linear'
                  }}
                />
              )}
              {/* Hover preview */}
              {seekHoverTime !== null && seekbarRef.current && (
                <div
                  className="absolute top-0 h-full bg-white/20 rounded-full"
                  style={{
                    left: `${seekFillRatio * 100}%`,
                    width: `${Math.max(0, ((seekHoverTime - timelineStart) / Math.max(0.01, timelineEnd - timelineStart)) * 100 - seekFillRatio * 100)}%`,
                  }}
                />
              )}
            </div>

            {/* Thumb chỉ hiện khi hover/drag hoặc đang ở chế độ Replay */}
            <div
              className="absolute rounded-full shadow-lg pointer-events-none transition-transform"
              style={{
                width: isDraggingSeek ? 16 : 12,
                height: isDraggingSeek ? 16 : 12,
                left: `${seekFillRatio * 100}%`,
                top: '50%',
                transform: 'translate(-50%, -50%)',
                background: !isLive ? '#818cf8' : '#ef4444',
                opacity: (!isLive || seekHoverTime !== null || isDraggingSeek) ? 1 : 0,
                boxShadow: isDraggingSeek ? '0 0 0 4px rgba(99,102,241,0.3)' : 'none',
                transition: isDraggingSeek ? 'none' : 'opacity 0.15s, width 0.1s, height 0.1s',
              }}
            />

            {/* 1. CỜ HẸN SLOW (Marker xanh neon) nếu người dùng đã bấm hẹn */}
            {flagMarkerRatio !== null && (
              <div
                className="absolute top-1/2 -translate-y-1/2 z-20 flex flex-col items-center cursor-pointer group/flag select-none"
                style={{ left: `${flagMarkerRatio * 100}%`, transform: 'translate(-50%, -50%)' }}
                onClick={(e) => {
                  e.stopPropagation();
                  jumpToScheduledSlow();
                }}
                title={`Bấm để nhảy tới mốc hẹn ${scheduledSlow?.speed}x`}
              >
                <span className="px-1.5 py-0.2 rounded bg-cyan-400 text-slate-950 font-black text-[9px] shadow-lg animate-pulse mb-0.5 whitespace-nowrap hover:scale-110 transition-transform">
                  🚩 HẸN {scheduledSlow?.speed}x
                </span>
                <span className="w-1.5 h-4 bg-cyan-300 rounded-full shadow-md shadow-cyan-400/80"></span>
              </div>
            )}

            {/* 2. CHẤM MÀU VÀNG: HLS ĐÃ NẠP TỚI ĐÂU (Hiện kể cả khi đang xem Live) */}
            {hlsBufferRatio > 0 && (
              <div
                className="absolute top-1/2 -translate-y-1/2 pointer-events-none z-10 transition-all duration-300"
                style={{ left: `${hlsBufferRatio * 100}%`, transform: 'translate(-50%, -50%)' }}
                title="HLS đã tải tới đây (sẵn sàng tua lại 0ms)"
              >
                <div className="relative flex items-center justify-center">
                  <span className="w-3.5 h-3.5 rounded-full bg-amber-400 border-2 border-white shadow-lg animate-pulse"></span>
                </div>
              </div>
            )}

            {/* 3. CHẤM MÀU ĐỎ LIVE: Mép video thời gian thực */}
            {isLive && (
              <div
                className="absolute top-1/2 -translate-y-1/2 pointer-events-none z-10 transition-all duration-200"
                style={{ left: `100%`, transform: 'translate(-50%, -50%)' }}
              >
                <div className="relative flex items-center justify-center">
                  <span className="absolute w-4 h-4 rounded-full bg-red-500 opacity-75 animate-ping"></span>
                  <span className="relative w-3 h-3 rounded-full bg-red-500 border-2 border-white shadow-lg"></span>
                </div>
              </div>
            )}

            {/* Tooltip thời gian hover với độ chính xác phần trăm giây */}
            {seekHoverTime !== null && (
              <div
                className="absolute pointer-events-none z-20 bottom-full mb-2 px-2.5 py-1 rounded-lg bg-slate-900/98 text-white text-[11px] font-mono font-bold border border-indigo-500/40 shadow-2xl whitespace-nowrap flex items-center space-x-1.5"
                style={{
                  left: Math.max(40, Math.min((seekbarRef.current?.getBoundingClientRect().width ?? 200) - 40, seekHoverX)),
                  transform: 'translateX(-50%)',
                }}
              >
                <span>{formatTime(seekHoverTime - timelineStart, true)}</span>
                {bufferedRanges.some(b => seekHoverTime >= b.start - 0.2 && seekHoverTime <= b.end + 0.2) ? (
                  <span className="text-[9px] px-1.5 py-0.2 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 font-sans">Đã nạp RAM</span>
                ) : (
                  <span className="text-[9px] px-1.5 py-0.2 rounded bg-slate-700 text-slate-400 font-sans">Chưa có</span>
                )}
              </div>
            )}
          </div>

          {/* Tổng thời lượng */}
          <span className="text-[11px] font-mono text-slate-400 min-w-[36px] tabular-nums text-right flex-shrink-0">
            {formatTime(timelineEnd - timelineStart)}
          </span>
        </div>

        {/* Action Controls */}
        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
          <div className="flex flex-wrap items-center gap-1 sm:gap-1.5">
            <button
              onClick={togglePlay}
              className="p-1.5 sm:p-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white shadow-md shadow-indigo-600/30 transition-all flex-shrink-0"
              title={isPlaying ? 'Pause' : 'Play'}
            >
              {isPlaying ? <Pause className="w-3.5 h-3.5 sm:w-4 sm:h-4" /> : <Play className="w-3.5 h-3.5 sm:w-4 sm:h-4 fill-current" />}
            </button>

            {/* Frame step buttons: Hỗ trợ chuyển đổi 60 FPS hoặc 120 FPS */}
            <div className="inline-flex items-center bg-slate-800/80 rounded-lg p-0.5 border border-white/10">
              <button
                type="button"
                onClick={() => setStepFps((f) => (f === 120 ? 60 : 120))}
                className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-bold transition-all ${
                  stepFps === 120 ? 'bg-amber-500/25 text-amber-300 border border-amber-500/40' : 'bg-indigo-500/25 text-indigo-300 border border-indigo-500/40'
                }`}
                title={`Đang bước frame theo ${stepFps} FPS. Bấm để đổi sang ${stepFps === 120 ? '60' : '120'} FPS`}
              >
                {stepFps}fps
              </button>
              <button
                onClick={() => stepFrame(-10)}
                className="px-1.5 py-0.5 rounded hover:bg-slate-700 text-slate-400 hover:text-slate-200 text-[11px] font-mono font-medium transition-all"
                title={`Lùi 10 khung hình (~${(10 / stepFps).toFixed(2)}s)`}
              >
                -10
              </button>
              <button
                onClick={() => stepFrame(-1)}
                className="px-1.5 py-0.5 rounded hover:bg-slate-700 text-slate-200 text-xs font-mono font-bold flex items-center space-x-0.5 transition-all"
                title={`Lùi 1 khung hình (1/${stepFps}s ~ ${(1 / stepFps).toFixed(3)}s)`}
              >
                <ChevronLeft className="w-3 h-3" />
                <span>-1</span>
              </button>
              <button
                onClick={() => stepFrame(1)}
                className="px-1.5 py-0.5 rounded hover:bg-slate-700 text-slate-200 text-xs font-mono font-bold flex items-center space-x-0.5 transition-all"
                title={`Tiến 1 khung hình (1/${stepFps}s ~ ${(1 / stepFps).toFixed(3)}s)`}
              >
                <span>+1</span>
                <ChevronRight className="w-3 h-3" />
              </button>
              <button
                onClick={() => stepFrame(10)}
                className="px-1.5 py-0.5 rounded hover:bg-slate-700 text-slate-400 hover:text-slate-200 text-[11px] font-mono font-medium transition-all"
                title={`Tiến 10 khung hình (~${(10 / stepFps).toFixed(2)}s)`}
              >
                +10
              </button>
            </div>

            <button
              onClick={() => {
                const nextMuted = !isMuted;
                setVolume(nextMuted ? 0 : 1);
                setIsMuted(nextMuted);
                if (liveVideoRef.current) {
                  liveVideoRef.current.muted = nextMuted;
                  if (!nextMuted) liveVideoRef.current.play().catch(() => {});
                }
                if (replayVideoRef.current) {
                  replayVideoRef.current.muted = !hasLiveFrame ? nextMuted : true;
                  if (!hasLiveFrame && !nextMuted) replayVideoRef.current.play().catch(() => {});
                }
              }}
              className="p-1.5 sm:p-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 border border-white/10 transition-all flex-shrink-0"
              title={isMuted ? 'Bật âm thanh' : 'Tắt âm thanh'}
            >
              {isMuted ? <VolumeX className="w-3.5 h-3.5 sm:w-4 sm:h-4" /> : <Volume2 className="w-3.5 h-3.5 sm:w-4 sm:h-4" />}
            </button>

            <button
              onClick={() => setRotation((r) => (r + 90) % 360)}
              className={`px-2 py-1 rounded-lg border text-xs font-medium flex items-center space-x-0.5 transition-all ${
                rotation !== 0
                  ? 'bg-indigo-600/30 text-indigo-300 border-indigo-500/50 shadow-sm'
                  : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-white/10'
              }`}
              title="Xoay video 90 độ"
            >
              <RotateCw className="w-3 h-3" />
              <span>{rotation !== 0 ? `${rotation}°` : 'Xoay'}</span>
            </button>

            <button
              type="button"
              onClick={toggleFlip}
              className={`px-2 py-1 rounded-lg border text-xs font-medium flex items-center space-x-1 transition-all ${
                isFlipped
                  ? 'bg-amber-500/25 text-amber-300 border-amber-500/50 shadow-sm ring-1 ring-amber-400/40'
                  : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-white/10'
              }`}
              title="Lật ngược hình ảnh ngang (Phím M hoặc F: Chống chữ bị ngược khi quay Camera trước)"
            >
              <FlipHorizontal className="w-3.5 h-3.5 text-amber-400" />
              <span>{isFlipped ? 'Đã Lật' : 'Lật Ảnh'}</span>
            </button>

            <button
              type="button"
              onClick={toggleSharpBoost}
              className={`px-2 py-1 rounded-lg border text-xs font-medium flex items-center space-x-1 transition-all ${
                isSharpBoost
                  ? 'bg-emerald-500/25 text-emerald-300 border-emerald-500/50 shadow-sm ring-1 ring-emerald-400/40'
                  : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-white/10'
              }`}
              title="Khử mờ nội suy bilinear & Tăng độ nét tương phản của lá bài"
            >
              <Sparkles className="w-3.5 h-3.5 text-emerald-400" />
              <span>{isSharpBoost ? 'Nét Cao' : 'Nét Chuẩn'}</span>
            </button>

            <button
              onClick={() => setIsTextOverlayOpen(!isTextOverlayOpen)}
              className={`px-2 py-1 rounded-lg border text-xs font-medium flex items-center space-x-1 transition-all ${
                isTextOverlayOpen
                  ? 'bg-amber-500/30 text-amber-300 border-amber-500/50 shadow-sm'
                  : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-white/10'
              }`}
              title="Thêm / Sửa chữ chèn lên video và kéo thả tự do"
            >
              <Type className="w-3.5 h-3.5 text-amber-400" />
              <span>Chèn Chữ</span>
              {textOverlays.length > 0 && (
                <span className="px-1.5 py-0.2 rounded-full bg-amber-500/30 text-[10px] text-amber-300 font-mono">
                  {textOverlays.length}
                </span>
              )}
            </button>



            {onToggleTing && (
              <button
                type="button"
                data-ting-toggle="true"
                onClick={onToggleTing}
                className={`px-2 py-1 rounded-lg border text-xs font-bold flex items-center space-x-1 transition-all active:scale-95 flex-shrink-0 ${
                  tingNeedsUnlock
                    ? 'bg-amber-500/25 hover:bg-amber-500/35 text-amber-200 border-amber-400 shadow-sm shadow-amber-500/30 animate-pulse'
                    : tingEnabled
                      ? 'bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border-emerald-400/50'
                      : 'bg-slate-800 hover:bg-slate-700 text-slate-400 border-white/10'
                }`}
                title={
                  tingNeedsUnlock
                    ? 'Chạm 1 lần để bật tiếng Ting trên iPad/Safari'
                    : tingEnabled
                      ? 'Đang bật chuông Ting khi hiện số (bấm để tắt)'
                      : 'Đang tắt tiếng Ting (bấm để bật & nghe thử)'
                }
              >
                {tingEnabled ? (
                  <Volume2 className={`w-3.5 h-3.5 ${tingNeedsUnlock ? 'text-amber-300' : 'text-emerald-400'}`} />
                ) : (
                  <VolumeX className="w-3.5 h-3.5 text-slate-400" />
                )}
                <span>{tingNeedsUnlock ? 'Bật Ting' : tingEnabled ? 'Ting' : 'Tắt ting'}</span>
              </button>
            )}

            {onFinishRound && (
              <button
                type="button"
                onClick={() => {
                  handleRoundFinished();
                  onFinishRound();
                }}
                className="px-2.5 py-1 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-bold text-xs shadow-md shadow-emerald-600/30 flex items-center space-x-1 transition-all active:scale-95 ml-auto sm:ml-1"
                title="Làm mới bộ nhớ và bắt đầu phiên mới"
              >
                <CheckCircle2 className="w-3 h-3 text-amber-300" />
                <span>Xong Phiên</span>
              </button>
            )}
          </div>

          {/* Slow Motion Speed Controls & Nút Về Live */}
          <div className="flex items-center space-x-1 bg-slate-950/70 p-1 rounded-xl border border-white/10 relative flex-shrink-0">
            {/* Nút VỀ LIVE to nổi bật khi đang xem Replay */}
            {!isLive ? (
              <button
                type="button"
                onClick={jumpToLive}
                className="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-500 text-white font-black text-[11px] shadow-md shadow-red-600/40 flex items-center space-x-1.5 transition-all active:scale-95 animate-pulse flex-shrink-0 border border-red-400"
                title="Quay lại phát trực tiếp thời gian thực (<0.2s)"
              >
                <Radio className="w-3.5 h-3.5 animate-spin" />
                <span>VỀ LIVE</span>
              </button>
            ) : (
              <div className="flex items-center space-x-1 px-1.5 py-0.5 rounded-lg bg-red-500/15 border border-red-500/30 text-red-400 text-[10px] font-bold flex-shrink-0">
                <span className="w-2 h-2 rounded-full bg-red-500 animate-ping inline-block" />
                <span>{hasLiveFrame ? 'LIVE (0.2s)' : 'LIVE'}</span>
              </div>
            )}

            {/* Menu chọn tốc độ Custom chuẩn YouTube (KHÔNG dùng thẻ select để tránh iPad văng fullscreen) */}
            <div ref={speedMenuRef} className="relative flex items-center space-x-1 flex-shrink-0">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setIsSpeedMenuOpen(!isSpeedMenuOpen);
                }}
                className={`px-2 py-1 rounded-lg border text-xs font-mono font-bold flex items-center space-x-1.5 transition-all cursor-pointer shadow-sm active:scale-95 ${
                  isSpeedMenuOpen
                    ? 'bg-indigo-600 text-white border-indigo-400 ring-2 ring-indigo-400/50'
                    : 'bg-slate-800 hover:bg-slate-700 text-indigo-300 border-indigo-500/40'
                }`}
                title="Chọn tốc độ phát lại (Slow-Motion)"
              >
                <Gauge className="w-3.5 h-3.5 text-indigo-400" />
                <span>{isLive ? '1.0x' : (playbackRate === 0.0625 ? '1/16x' : `${playbackRate}x`)}</span>
              </button>

              {/* Popover danh sách tốc độ mở hướng lên trên giống YouTube */}
              {isSpeedMenuOpen && (
                <>
                  <div
                    className="fixed inset-0 z-[100] bg-transparent"
                    onClick={(e) => {
                      e.stopPropagation();
                      setIsSpeedMenuOpen(false);
                    }}
                    onTouchEnd={(e) => {
                      e.stopPropagation();
                      setIsSpeedMenuOpen(false);
                    }}
                  />
                  <div
                    className="absolute bottom-full right-0 mb-2 w-48 bg-slate-900/98 backdrop-blur-xl border border-indigo-500/50 rounded-xl shadow-2xl p-1 z-[101] space-y-0.5 animate-fadeIn"
                    onClick={(e) => e.stopPropagation()}
                    onTouchStart={(e) => e.stopPropagation()}
                  >
                    <div className="text-[10px] font-bold text-slate-400 px-2 py-1 border-b border-white/10 uppercase tracking-wider flex items-center justify-between">
                      <span>Tốc độ phát</span>
                      <span className="text-amber-400 font-mono">Slow</span>
                    </div>
                    <div className="max-h-56 overflow-y-auto no-scrollbar py-0.5 space-y-0.5">
                      {speedOptions.map((rate) => {
                        const isCurrent = (!isLive && playbackRate === rate) || (isLive && rate === 1.0);
                        const label =
                          rate === 0.0625 ? '1/16x (Siêu chậm)' :
                          rate === 0.1   ? '0.1x (Cực chậm)'   :
                          rate === 0.125 ? '1/8x (Rất chậm)'   :
                          rate === 0.25  ? '0.25x (Chậm)'       :
                          rate === 0.35  ? '0.35x (Vừa chậm)'   :
                          rate === 0.5   ? '0.5x (Nửa tốc)'    :
                          rate === 0.75  ? '0.75x (Hơi chậm)'  :
                                          '1.0x (Bình thường)';
                        return (
                          <button
                            key={rate}
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleSpeedChange(rate);
                              setIsSpeedMenuOpen(false);
                            }}
                            className={`w-full text-left px-2 py-1.5 rounded-lg text-xs font-medium font-mono flex items-center justify-between transition-colors cursor-pointer ${
                              isCurrent
                                ? 'bg-indigo-600 text-white font-bold shadow-sm'
                                : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                            }`}
                          >
                            <span>{label}</span>
                            {isCurrent && <span className="text-amber-300 font-black text-xs">✓</span>}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </>
              )}
            </div>

            {/* Nút Âm thanh Live (Bật / Tắt tiếng) */}
            <button
              type="button"
              onClick={() => {
                const nextMuted = !isMuted;
                setIsMuted(nextMuted);
                setVolume(nextMuted ? 0 : 1);
                if (liveVideoRef.current) {
                  liveVideoRef.current.muted = nextMuted;
                  if (!nextMuted) liveVideoRef.current.play().catch(() => {});
                }
                if (replayVideoRef.current) {
                  replayVideoRef.current.muted = !hasLiveFrame ? nextMuted : true;
                  if (!hasLiveFrame && !nextMuted) replayVideoRef.current.play().catch(() => {});
                }
              }}
              className={`p-1.5 rounded-lg border transition-all flex items-center justify-center flex-shrink-0 cursor-pointer shadow-sm active:scale-95 ${
                !isMuted
                  ? 'bg-emerald-600 text-white border-emerald-400 ring-2 ring-emerald-400/40'
                  : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-white/10'
              }`}
              title={isMuted ? 'Bật âm thanh Trực Tiếp' : 'Tắt tiếng'}
            >
              {isMuted ? (
                <VolumeX className="w-3.5 h-3.5 text-slate-400" />
              ) : (
                <Volume2 className="w-3.5 h-3.5 text-emerald-300 animate-pulse" />
              )}
            </button>

            {/* Menu Chọn Độ Phân Giải (Chuẩn YouTube: Tự Động Thích Ứng / HD 720p / SD 480p / 360p Siêu Mượt) */}
            <div ref={resMenuRef} className="relative flex items-center space-x-1 flex-shrink-0">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setIsResMenuOpen(!isResMenuOpen);
                }}
                className={`px-2 py-1 rounded-lg border text-xs font-mono font-bold flex items-center space-x-1.5 transition-all cursor-pointer shadow-sm active:scale-95 ${
                  selectedResolution === 'auto'
                    ? 'bg-indigo-600/30 text-indigo-300 border-indigo-500/50'
                    : (selectedResolution === '360p'
                        ? 'bg-emerald-600/30 text-emerald-300 border-emerald-500/50'
                        : (selectedResolution === '480p'
                            ? 'bg-amber-600/30 text-amber-300 border-amber-500/50'
                            : 'bg-slate-800 hover:bg-slate-700 text-cyan-300 border-cyan-500/40'))
                }`}
                title="Chọn chất lượng video (Tự động thích ứng mạng như YouTube hoặc cố định 720p/480p/360p 60fps)"
              >
                <Settings className={`w-3.5 h-3.5 ${isResMenuOpen ? 'animate-spin' : ''}`} />
                <span>
                  {selectedResolution === 'auto'
                    ? `Tự động (${autoResolution})`
                    : `${selectedResolution} 60fps`}
                </span>
              </button>

              {isResMenuOpen && (
                <>
                  <div
                    className="fixed inset-0 z-[100] bg-transparent"
                    onClick={(e) => {
                      e.stopPropagation();
                      setIsResMenuOpen(false);
                    }}
                    onTouchEnd={(e) => {
                      e.stopPropagation();
                      setIsResMenuOpen(false);
                    }}
                  />
                  <div
                    className="absolute bottom-full right-0 mb-2 w-56 bg-slate-900/98 backdrop-blur-xl border border-cyan-500/50 rounded-xl shadow-2xl p-1 z-[101] space-y-0.5 animate-fadeIn"
                    onClick={(e) => e.stopPropagation()}
                    onTouchStart={(e) => e.stopPropagation()}
                  >
                    <div className="text-[10px] font-bold text-slate-400 px-2 py-1 border-b border-white/10 uppercase tracking-wider flex items-center justify-between">
                      <span>Chất lượng video</span>
                      <span className="text-cyan-400 font-mono">YouTube ABR</span>
                    </div>
                    <div className="py-0.5 space-y-0.5">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedResolution('auto');
                          try { localStorage.setItem('player_resolution', 'auto'); } catch {}
                          setIsResMenuOpen(false);
                        }}
                        className={`w-full text-left px-2 py-1.5 rounded-lg text-xs font-medium font-mono flex items-center justify-between transition-colors cursor-pointer ${
                          selectedResolution === 'auto'
                            ? 'bg-indigo-600 text-white font-bold shadow-sm'
                            : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                        }`}
                      >
                        <div>
                          <div className="flex items-center space-x-1.5">
                            <span>Tự động (Auto)</span>
                            <span className="text-[9px] px-1 py-0.2 rounded bg-indigo-400 text-black font-black uppercase">Khuyên dùng</span>
                          </div>
                          <div className="text-[10px] text-indigo-200 opacity-80">Mạng yếu tự giảm 360p, mạnh tự nâng 720p</div>
                        </div>
                        {selectedResolution === 'auto' && <span className="text-amber-300 font-black text-xs">✓</span>}
                      </button>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedResolution('720p');
                          try { localStorage.setItem('player_resolution', '720p'); } catch {}
                          setIsResMenuOpen(false);
                        }}
                        className={`w-full text-left px-2 py-1.5 rounded-lg text-xs font-medium font-mono flex items-center justify-between transition-colors cursor-pointer ${
                          selectedResolution === '720p'
                            ? 'bg-cyan-600 text-white font-bold shadow-sm'
                            : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                        }`}
                      >
                        <div>
                          <div>HD (720p 60fps)</div>
                          <div className="text-[10px] text-cyan-200 opacity-80">Sắc nét cao, dành cho mạng tốt</div>
                        </div>
                        {selectedResolution === '720p' && <span className="text-amber-300 font-black text-xs">✓</span>}
                      </button>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedResolution('480p');
                          try { localStorage.setItem('player_resolution', '480p'); } catch {}
                          setIsResMenuOpen(false);
                        }}
                        className={`w-full text-left px-2 py-1.5 rounded-lg text-xs font-medium font-mono flex items-center justify-between transition-colors cursor-pointer ${
                          selectedResolution === '480p'
                            ? 'bg-amber-600 text-white font-bold shadow-sm'
                            : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                        }`}
                      >
                        <div>
                          <div>SD (480p 60fps - Nét Lanczos)</div>
                          <div className="text-[10px] text-amber-200 opacity-80">Cân bằng độ nét và tải mạng</div>
                        </div>
                        {selectedResolution === '480p' && <span className="text-amber-300 font-black text-xs">✓</span>}
                      </button>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedResolution('360p');
                          try { localStorage.setItem('player_resolution', '360p'); } catch {}
                          setIsResMenuOpen(false);
                        }}
                        className={`w-full text-left px-2 py-1.5 rounded-lg text-xs font-medium font-mono flex items-center justify-between transition-colors cursor-pointer ${
                          selectedResolution === '360p'
                            ? 'bg-emerald-600 text-white font-bold shadow-sm'
                            : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                        }`}
                      >
                        <div>
                          <div className="flex items-center space-x-1">
                            <span>Siêu Mượt (360p 60fps)</span>
                            <span className="text-[9px] px-1 py-0.2 rounded bg-emerald-400 text-black font-black uppercase">Nhẹ</span>
                          </div>
                          <div className="text-[10px] text-emerald-200 opacity-80">Mạng 3G/yếu mượt 100%, không bị khựng</div>
                        </div>
                        {selectedResolution === '360p' && <span className="text-amber-300 font-black text-xs">✓</span>}
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>

            {/* Nút Bật/Tắt Bảng nhập số nổi (Chỉ xuất hiện khi ở chế độ phóng to Toàn màn hình) */}
            {isFullscreen && (
              <button
                type="button"
                onClick={() => setIsLiveKeypadOpen(prev => !prev)}
                className={`p-1.5 rounded-lg border transition-all flex items-center justify-center flex-shrink-0 cursor-pointer shadow-sm active:scale-95 ${
                  isLiveKeypadOpen
                    ? 'bg-amber-500/25 border-amber-400 text-amber-300 ring-1 ring-amber-400'
                    : 'bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border-white/10'
                }`}
                title={isLiveKeypadOpen ? 'Ẩn Bảng nhập số Live' : 'Mở Bảng nhập số Live (Bắn số về App)'}
              >
                <Calculator className="w-3.5 h-3.5" />
              </button>
            )}

            {/* Nút Phóng to toàn màn hình như YouTube */}
            <button
              type="button"
              onClick={toggleFullscreen}
              className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border border-white/10 transition-all flex items-center justify-center flex-shrink-0 cursor-pointer shadow-sm active:scale-95"
              title={isFullscreen ? 'Thu nhỏ (F hoặc Esc)' : 'Toàn màn hình (F)'}
            >
              {isFullscreen ? (
                <Minimize className="w-3.5 h-3.5 text-amber-300" />
              ) : (
                <Maximize className="w-3.5 h-3.5" />
              )}
            </button>
          </div>
        </div>

        {/* 🎯 Thanh AI Sniper ROI + Thanh Trượt Chỉnh Rộng/Dài + Bù Phản Xạ Mắt-Tay */}
        {onAiCapture && (
          <div className="pt-1.5 mt-1 border-t border-white/10 space-y-1.5">
            {/* Hàng 1: Nút chụp + Ghim ROI + Bù phản xạ + A±5F + Xoay bài */}
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onToggleSniper && onToggleSniper()}
                  className={`px-2.5 py-1 rounded-lg border text-xs font-black flex items-center gap-1.5 transition-all active:scale-95 ${
                    sniperEnabled
                      ? 'bg-emerald-600 hover:bg-emerald-500 text-white border-emerald-400 shadow-md shadow-emerald-600/30 ring-1 ring-emerald-300/60'
                      : 'bg-slate-800 hover:bg-slate-700 text-emerald-300 border-emerald-500/40'
                  }`}
                  title="Bật/Tắt khung ROI (Phím tắt: R)"
                >
                  <Crosshair className="w-3.5 h-3.5" />
                  <span>{sniperEnabled ? 'ROI: BẬT (R)' : 'Bật ROI (R)'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setIsRoiPinned((prev) => {
                      const next = !prev;
                      if (next && !pinnedRoiPosRef.current) {
                        const rect = videoContainerRef.current?.getBoundingClientRect();
                        const initPos = sniperCursorRef.current || (rect ? { x: rect.width / 2, y: rect.height / 2 } : { x: 240, y: 160 });
                        pinnedRoiPosRef.current = initPos;
                        setPinnedRoiPos(initPos);
                      }
                      return next;
                    });
                  }}
                  className={`px-2 py-1 rounded-lg border text-[11px] font-bold flex items-center gap-1 transition-all active:scale-95 ${
                    isRoiPinned
                      ? 'bg-amber-500/25 text-amber-300 border-amber-400/60'
                      : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-white/10'
                  }`}
                  title="Ghim cố định vị trí khung ROI (click video để đặt chỗ, bấm C để chụp) thay vì bám chuột liên tục"
                >
                  <Pin className="w-3 h-3" />
                  <span>{isRoiPinned ? 'Đang Ghim' : 'Ghim ROI'}</span>
                </button>

                <button
                  type="button"
                  disabled={isScanningBurst}
                  onClick={() => triggerAiCapture('sniper', isRoiPinned ? pinnedRoiPosRef.current : sniperCursorRef.current)}
                  className="px-2.5 py-1 rounded-lg bg-gradient-to-r from-cyan-600 to-indigo-600 hover:from-cyan-500 hover:to-indigo-500 disabled:opacity-50 text-white text-xs font-bold flex items-center gap-1 shadow transition-all active:scale-95"
                  title="Chụp khung ROI hiện tại — có thể bấm liên tiếp nhiều lá không cần chờ AI xong (Phím tắt: C)"
                >
                  <Camera className="w-3.5 h-3.5" />
                  <span>{isScanningBurst ? 'Đang cắt...' : (aiBusy ? 'Chụp tiếp (C)' : 'Chụp ROI (C)')}</span>
                </button>

                <button
                  type="button"
                  disabled={isScanningBurst}
                  onClick={() => triggerAiCapture('full', null)}
                  className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 border border-white/10 text-[11px] font-bold flex items-center gap-1 transition-all active:scale-95"
                  title="Chụp toàn bộ màn hình video và quét nhiều lá bài cùng lúc"
                >
                  <span>Toàn màn</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {/* Bù độ trễ phản xạ mắt-tay */}
                <button
                  type="button"
                  onClick={() => {
                    const steps = [0, 150, 180, 220, 300];
                    setReactionOffsetMs((prev) => {
                      const idx = steps.indexOf(prev);
                      const next = steps[(idx + 1) % steps.length];
                      try { localStorage.setItem('ai_reaction_offset_ms', String(next)); } catch {}
                      return next;
                    });
                  }}
                  className={`px-2 py-1 rounded-lg border text-[10px] font-mono font-bold transition-all ${
                    reactionOffsetMs > 0
                      ? 'bg-indigo-500/20 text-indigo-200 border-indigo-400/50'
                      : 'bg-slate-800 text-slate-400 border-white/10'
                  }`}
                  title="Tự động lùi thời gian bù độ trễ phản xạ từ lúc mắt thấy bài đến lúc tay click chuột (Bấm để đổi: 0 / -150 / -180 / -220 / -300ms)"
                >
                  ⚡ Bù trễ: {reactionOffsetMs > 0 ? `-${reactionOffsetMs}ms` : 'Tắt'}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setAiBurstRadius((prev) => {
                      const next: 0 | 5 | 10 = prev === 5 ? 10 : (prev === 10 ? 0 : 5);
                      try { localStorage.setItem('ai_burst_radius', String(next)); } catch {}
                      return next;
                    });
                  }}
                  className={`px-2 py-1 rounded-lg border text-[10px] font-bold flex items-center gap-1 transition-all ${
                    aiBurstRadius === 5
                      ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/45'
                      : aiBurstRadius === 10
                        ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40'
                        : 'bg-slate-800 text-slate-400 border-white/10'
                  }`}
                  title="Bấm để đổi vùng quét quanh điểm bấm A (KHÔNG tua ngược video): ±5F / ±10F / 1 Frame"
                >
                  <Layers className="w-3 h-3" />
                  <span>{aiBurstRadius === 5 ? 'A±5F' : aiBurstRadius === 10 ? 'A±10F' : '1 Frame'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setAiAutoRotate((prev) => {
                      const next = !prev;
                      try { localStorage.setItem('ai_auto_rotate', String(next)); } catch {}
                      return next;
                    });
                  }}
                  className={`px-2 py-1 rounded-lg border text-[10px] font-bold flex items-center gap-1 transition-all ${
                    aiAutoRotate
                      ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                      : 'bg-slate-800 text-slate-400 border-white/10'
                  }`}
                  title="Tự động xoay ảnh 90°/180° khi bài bị ném nghiêng hoặc ngược đầu"
                >
                  <RotateCw className="w-3 h-3" />
                  <span>Xoay bài</span>
                </button>
              </div>
            </div>

            {/* Hàng 2: 2 Thanh trượt chỉnh độc lập Rộng (W) & Dài/Cao (H) của khung ROI (không dùng lăn chuột!) */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-2 py-1.5 rounded-xl bg-slate-950/75 border border-white/10 text-[10px] font-mono">
              <div className="flex flex-wrap items-center gap-3 flex-1 min-w-[260px]">
                <label className="flex items-center gap-1.5 flex-1 min-w-[130px]">
                  <span className="text-slate-400 font-bold whitespace-nowrap">Rộng:</span>
                  <input
                    type="range"
                    min={100}
                    max={520}
                    step={10}
                    value={sniperBoxWidth}
                    onChange={(e) => setSniperBoxWidth(Number(e.target.value))}
                    className="w-full accent-emerald-500 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
                  />
                  <span className="text-emerald-300 font-bold w-9 text-right">{sniperBoxWidth}</span>
                </label>

                <label className="flex items-center gap-1.5 flex-1 min-w-[130px]">
                  <span className="text-slate-400 font-bold whitespace-nowrap">Dài:</span>
                  <input
                    type="range"
                    min={100}
                    max={520}
                    step={10}
                    value={sniperBoxHeight}
                    onChange={(e) => setSniperBoxHeight(Number(e.target.value))}
                    className="w-full accent-cyan-500 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
                  />
                  <span className="text-cyan-300 font-bold w-9 text-right">{sniperBoxHeight}</span>
                </label>
              </div>

              {/* Nút chọn nhanh tỉ lệ khung ROI */}
              <div className="flex items-center gap-1 flex-shrink-0">
                {[
                  { label: 'Vuông', w: 240, h: 240 },
                  { label: 'Dọc', w: 200, h: 280 },
                  { label: 'Ngang', w: 300, h: 200 },
                  { label: 'To', w: 340, h: 340 }
                ].map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    onClick={() => {
                      setSniperBoxWidth(p.w);
                      setSniperBoxHeight(p.h);
                    }}
                    className={`px-1.5 py-0.5 rounded text-[10px] font-bold border transition-all ${
                      sniperBoxWidth === p.w && sniperBoxHeight === p.h
                        ? 'bg-emerald-600 text-white border-emerald-400'
                        : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-white/10'
                    }`}
                    title={`Đặt khung ROI ${p.w}×${p.h}px`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Modal Popup Chèn Chữ Lên Video */}
      {isTextOverlayOpen && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 animate-fadeIn">
          <div className="bg-slate-900 border border-amber-500/40 rounded-2xl max-w-sm sm:max-w-md w-full p-3.5 sm:p-4 space-y-2.5 shadow-2xl">
            <div className="flex items-center justify-between border-b border-white/10 pb-2.5">
              <div className="flex items-center space-x-2">
                <Type className="w-5 h-5 text-amber-400" />
                <div>
                  <h3 className="font-bold text-sm text-white">Chèn Chữ Lên Video</h3>
                  <p className="text-[11px] text-slate-400">Nhập chữ, chọn màu & kéo thả vị trí trên video</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsTextOverlayOpen(false)}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleAddTextOverlay} className="space-y-2.5 bg-slate-950/80 p-3 rounded-xl border border-white/10">
              <div>
                <label className="text-xs font-bold text-slate-200 block mb-1">
                  Nội dung chữ muốn hiển thị:
                </label>
                <input
                  type="text"
                  value={newTextContent}
                  onChange={(e) => setNewTextContent(e.target.value)}
                  placeholder="Nhập chữ cần chèn (VD: BÀN 1, XÌ DÁCH, SLOW-MO...)"
                  autoFocus
                  className="w-full bg-slate-900 text-white font-mono text-sm px-3 py-2 rounded-xl border border-amber-500/40 focus:outline-none focus:border-amber-400"
                />
              </div>

              <div className="flex items-center justify-between gap-2 pt-1">
                <div className="flex items-center space-x-1.5">
                  <span className="text-[11px] text-slate-400 font-medium">Màu:</span>
                  {['#fbbf24', '#ef4444', '#22c55e', '#ffffff', '#38bdf8'].map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setNewTextColor(c)}
                      className={`w-6 h-6 rounded-full border transition-all ${
                        newTextColor === c ? 'ring-2 ring-white scale-110' : 'border-black/50 hover:scale-105'
                      }`}
                      style={{ backgroundColor: c }}
                    />
                  ))}
                </div>

                <div className="flex items-center space-x-1 font-mono text-xs text-slate-300">
                  <span>Cỡ:</span>
                  <button
                    type="button"
                    onClick={() => setNewTextSize(Math.max(12, newTextSize - 2))}
                    className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 rounded"
                  >
                    -
                  </button>
                  <span className="font-bold text-amber-300">{newTextSize}</span>
                  <button
                    type="button"
                    onClick={() => setNewTextSize(Math.min(48, newTextSize + 2))}
                    className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 rounded"
                  >
                    +
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={!newTextContent.trim()}
                className="w-full py-2 rounded-xl bg-gradient-to-r from-amber-500 to-yellow-500 hover:from-amber-400 hover:to-yellow-400 text-slate-950 font-black text-xs flex items-center justify-center space-x-1.5 shadow-md shadow-amber-500/20 disabled:opacity-40 disabled:cursor-not-allowed transition-all active:scale-95"
              >
                <Plus className="w-4 h-4 stroke-[3]" />
                <span>+ Thêm Chữ Này Lên Video</span>
              </button>
            </form>

            <div className="space-y-1.5 max-h-44 overflow-y-auto pr-1">
              <div className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">
                Chữ đang hiển thị ({textOverlays.length}):
              </div>
              {textOverlays.length === 0 ? (
                <p className="text-xs text-slate-500 italic py-1">Chưa có chữ nào. Nhập chữ ở ô trên rồi bấm thêm.</p>
              ) : (
                textOverlays.map((item, idx) => (
                  <div key={item.id} className="flex items-center justify-between bg-slate-950 px-2.5 py-1.5 rounded-lg border border-white/10 text-xs">
                    <div className="flex items-center space-x-2 min-w-0">
                      <span className="w-2.5 h-2.5 rounded-full flex-shrink-0" style={{ backgroundColor: item.color }} />
                      <span className="font-mono font-bold text-white truncate max-w-[180px]">{item.text}</span>
                      <span className="text-[10px] text-slate-500 font-mono">({item.fontSize}px)</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleDeleteTextOverlay(item.id)}
                      className="text-red-400 hover:text-red-300 p-1"
                      title="Xóa chữ này"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))
              )}
            </div>

            <div className="pt-2 border-t border-white/10 flex items-center justify-between text-xs">
              <span className="text-[11px] text-slate-400 italic">
                Giữ chuột hoặc chạm tay trên video để kéo thả chữ tự do
              </span>
              <button
                type="button"
                onClick={() => setIsTextOverlayOpen(false)}
                className="px-4 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold"
              >
                Xong
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Nút mở nhanh Bảng nhập số trên màn hình khi Fullscreen mà lỡ đóng */}
      {isFullscreen && !isLiveKeypadOpen && (
        <button
          type="button"
          onClick={() => setIsLiveKeypadOpen(true)}
          className="absolute top-4 left-4 z-[999990] flex items-center space-x-1.5 px-3 py-1.5 rounded-xl backdrop-blur-md bg-amber-500/90 hover:bg-amber-400 text-black font-bold text-xs shadow-xl transition-all active:scale-95 border border-white/20 cursor-pointer"
          title="Mở Bảng nhập số Live"
        >
          <Calculator className="w-4 h-4 text-black" />
          <span>Mở Bảng Nhập</span>
        </button>
      )}

      {/* CỤM NÚT NỔI: HẸN SLOW TỰ ĐỘNG TẠI FULLSCREEN */}
      {isFullscreen && (
        <div className="absolute top-4 right-4 z-[999990] flex items-center gap-2">
          {onToggleTing && tingNeedsUnlock && (
            <button
              type="button"
              data-ting-toggle="true"
              onClick={onToggleTing}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl font-bold text-xs shadow-2xl backdrop-blur-md border bg-amber-500/95 hover:bg-amber-400 text-slate-950 border-amber-200 animate-pulse active:scale-95 cursor-pointer"
              title="Chạm 1 lần để mở khóa âm thanh Ting trên iPad/Safari"
            >
              <Volume2 className="w-3.5 h-3.5" />
              <span>Chạm bật Ting</span>
            </button>
          )}
          {isLive ? (
            <>
              {scheduledSlow && !scheduledSlow.triggered ? (
                <div className="flex items-center gap-1.5">
                  <div
                    className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl font-bold text-xs shadow-2xl backdrop-blur-md border bg-cyan-500 text-slate-950 border-cyan-300 ring-2 ring-cyan-400/50 animate-pulse"
                  >
                    <span>⏳</span>
                    <span>ĐANG HẸN SLOW {scheduledSlow.speed}x (Tự động sau ~1s)</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      scheduledSlowRef.current = null;
                      setScheduledSlow(null);
                      if (hlsRef.current && isLiveRef.current) {
                        hlsRef.current.config.liveMaxLatencyDuration = 3.0;
                      }
                      showModeNotice('live', 'ĐÃ HỦY CỜ HẸN', 'Đã hủy lệnh tự động quay chậm', '');
                    }}
                    className="p-1.5 rounded-xl bg-slate-900/90 text-slate-400 hover:text-red-400 border border-white/20 transition-all text-xs font-bold"
                    title="Hủy mốc hẹn"
                  >
                    ✕
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => toggleScheduledSlow()}
                  className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl font-bold text-xs shadow-2xl backdrop-blur-md transition-all active:scale-95 border cursor-pointer bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-400 hover:to-orange-400 text-slate-950 border-amber-300"
                  title="Cắm cờ hẹn tự động Slow sau khi lật bài (Phím tắt: S)"
                >
                  <span>🎯</span>
                  <span>HẸN SLOW {autoSlowSpeed}x (S)</span>
                </button>
              )}

              <div className="bg-slate-900/95 border border-white/20 rounded-xl p-0.5 flex items-center gap-0.5 text-[11px] font-mono font-bold shadow-xl">
                {[0.1, 0.25, 0.35, 0.5].map((spd) => (
                  <button
                    key={spd}
                    type="button"
                    onClick={() => {
                      setAutoSlowSpeed(spd);
                      if (scheduledSlow) {
                        const updated = { ...scheduledSlow, speed: spd };
                        scheduledSlowRef.current = updated;
                        setScheduledSlow(updated);
                      }
                    }}
                    className={`px-2 py-1 rounded-lg transition-all ${
                      autoSlowSpeed === spd
                        ? 'bg-indigo-600 text-white shadow-sm'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    {spd}x
                  </button>
                ))}
              </div>
            </>
          ) : (
            <div className="flex items-center gap-1.5">
              {scheduledSlow && (
                <button
                  type="button"
                  onClick={() => jumpToScheduledSlow()}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl font-bold text-xs shadow-xl backdrop-blur-md transition-all active:scale-95 border cursor-pointer bg-cyan-500/90 hover:bg-cyan-400 text-slate-950 border-cyan-300"
                  title="Tua lại đúng mốc hẹn"
                >
                  <span>🚩</span>
                  <span>Về mốc hẹn ({scheduledSlow.speed}x)</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => jumpToLive()}
                className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl font-bold text-xs shadow-2xl backdrop-blur-md transition-all active:scale-95 border cursor-pointer bg-red-600 hover:bg-red-500 text-white border-red-400 animate-pulse"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>VỀ LIVE (Enter)</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* Bảng nhập số nổi truyền realtime về app & Top 3 nhà cao nhất khi phóng to màn hình live */}
      {isFullscreen && (
        <>
          <LiveFloatingKeypad
            isOpen={isLiveKeypadOpen}
            onClose={() => setIsLiveKeypadOpen(false)}
            socket={socket || null}
            currentRoomId={roomId || ''}
            roomName={roomName}
            container={playerContainerRef.current}
            syncedCards={liveCards}
            roundResult={roundResult}
            voiceMicStatus={voiceMicStatus}
          />
          <LiveTop3Overlay
            variant="floating"
            liveCards={liveCards || []}
            roundResult={roundResult || null}
            voiceMicStatus={voiceMicStatus || null}
            tingEnabled={tingEnabled}
            tingNeedsUnlock={tingNeedsUnlock}
            onToggleTing={onToggleTing}
            container={playerContainerRef.current}
          />
        </>
      )}

      {/* Thanh Buffer Bar ở đáy màn hình khi Fullscreen (chiều cao 5px hiển thị Chấm Vàng & Chấm Đỏ) */}
      {isFullscreen && (
        <div className="absolute bottom-0 inset-x-0 h-1.5 bg-slate-900 border-t border-slate-800 pointer-events-none z-[999980]">
          {/* Dải HLS Buffer màu hổ phách */}
          <div
            className="absolute left-0 top-0 h-full bg-amber-400/60 transition-all duration-300"
            style={{ width: `${hlsBufferRatio * 100}%` }}
          />
          {/* Vạch phát khi Replay */}
          {!isLive && (
            <div
              className="absolute left-0 top-0 h-full bg-indigo-500 shadow-sm"
              style={{ width: `${seekFillRatio * 100}%` }}
            />
          )}

          {/* Cờ Hẹn tại đáy Fullscreen */}
          {flagMarkerRatio !== null && (
            <div
              className="absolute bottom-0 -translate-x-1/2 w-2 h-4 bg-cyan-400 shadow-lg shadow-cyan-400/80 cursor-pointer pointer-events-auto z-20"
              style={{ left: `${flagMarkerRatio * 100}%` }}
              onClick={(e) => {
                e.stopPropagation();
                jumpToScheduledSlow();
              }}
              title={`Mốc hẹn ${scheduledSlow?.speed}x`}
            />
          )}

          {/* Chấm Vàng HLS tại đáy Fullscreen */}
          {hlsBufferRatio > 0 && (
            <div
              className="absolute bottom-[-1px] -translate-x-1/2 w-2.5 h-2.5 rounded-full bg-amber-400 border border-white shadow"
              style={{ left: `${hlsBufferRatio * 100}%` }}
            />
          )}

          {/* Chấm Đỏ Live tại đáy Fullscreen */}
          {isLive && (
            <div
              className="absolute bottom-[-1px] -translate-x-1/2 w-2.5 h-2.5 rounded-full bg-red-500 border border-white shadow animate-pulse"
              style={{ left: `100%` }}
            />
          )}
        </div>
      )}
    </div>
  );
};

