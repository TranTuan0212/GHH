import React, { useEffect, useState, useRef, useCallback } from 'react';
import { io, Socket } from 'socket.io-client';
import {
  User,
  StreamSession,
  GpsLog,
  SplitLayoutMode,
  AiEngineMode,
  AiStatusInfo,
  AiDetectResponse,
  AiDetectedCard,
  AiCapturePayload,
  AiCaptureMeta,
  AiFilmstripFrame,
  AiRoundItem,
  LiveRoundResultPayload,
  VoiceMicStatusPayload
} from './types';
import { Navbar } from './components/Navbar';
import { LoginForm } from './components/LoginForm';
import { LivePlayer } from './components/LivePlayer';
import { LiveTop3Overlay } from './components/LiveTop3Overlay';
import { CardVisionPanel } from './components/CardVisionPanel';
import { AdminDashboard } from './components/AdminDashboard';
import { AlertTriangle, Columns, Square } from 'lucide-react';
import {
  installCardTingAutoUnlock,
  isCardTingAudioUnlocked,
  playCardTing,
  playRoundCompleteTing,
  setCardTingKeepAlive,
  subscribeCardTingUnlockState,
  unlockCardTingAudio,
  wasCardTingJustUnlocked
} from './utils/cardTingAudio';

const RANK_VN_MAP: Record<string, string> = {
  A: 'Át', '2': 'Hai', '3': 'Ba', '4': 'Bốn', '5': 'Năm',
  '6': 'Sáu', '7': 'Bảy', '8': 'Tám', '9': 'Chín', '10': 'Mười',
  J: 'Bồi', Q: 'Đầm', K: 'Già'
};
const RANK_REMOTE_MAP: Record<string, string> = {
  A: '1', '2': '2', '3': '3', '4': '4', '5': '5',
  '6': '6', '7': '7', '8': '8', '9': '9', '10': '10',
  J: '11', Q: '12', K: '13'
};
const SUIT_INFO_MAP: Record<'S' | 'C' | 'D' | 'H', { symbol: string; vn: string; color: 'black' | 'red' }> = {
  S: { symbol: '♠', vn: 'Bích', color: 'black' },
  C: { symbol: '♣', vn: 'Chuồn', color: 'black' },
  D: { symbol: '♦', vn: 'Rô', color: 'red' },
  H: { symbol: '♥', vn: 'Cơ', color: 'red' }
};

export const App: React.FC = () => {
  const [token, setToken] = useState<string | null>(localStorage.getItem('token'));
  const [user, setUser] = useState<User | null>(null);
  const [activeTab, setActiveTab] = useState<'viewer' | 'admin'>('viewer');

  const [activeStream, setActiveStream] = useState<StreamSession | null>(null);
  const [currentGps, setCurrentGps] = useState<GpsLog | null>(null);
  const [allUsers, setAllUsers] = useState<User[]>([]);

  const [socket, setSocket] = useState<Socket | null>(null);
  const [currentRoomId, setCurrentRoomId] = useState<string>('');
  const currentRoomIdRef = useRef<string>(currentRoomId);
  currentRoomIdRef.current = currentRoomId;
  const [finishRoundTrigger, setFinishRoundTrigger] = useState<number>(0);
  const [viewerBlocked, setViewerBlocked] = useState<boolean>(false);
  const [isVideoFullscreen, setIsVideoFullscreen] = useState<boolean>(false);
  const [appMode, setAppMode] = useState<'mode1' | 'mode2'>('mode1');
  const [liveCards, setLiveCards] = useState<string[]>([]);
  const [roundResult, setRoundResult] = useState<LiveRoundResultPayload | null>(null);
  const [voiceMicStatus, setVoiceMicStatus] = useState<VoiceMicStatusPayload | null>(null);
  const [appInputConnected, setAppInputConnected] = useState<boolean>(false);
  const [tingEnabled, setTingEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem('server1_web_ting_enabled') !== 'false';
    } catch {
      return true;
    }
  });
  const tingEnabledRef = useRef<boolean>(tingEnabled);
  tingEnabledRef.current = tingEnabled;
  const [tingAudioUnlocked, setTingAudioUnlocked] = useState<boolean>(() => isCardTingAudioUnlocked());
  const tingNeedsUnlock = tingEnabled && !tingAudioUnlocked;
  const lastRoundSoundRef = useRef<{ sig: string; at: number }>({ sig: '', at: 0 });

  useEffect(() => installCardTingAutoUnlock(), []);

  useEffect(() => subscribeCardTingUnlockState(setTingAudioUnlocked), []);

  useEffect(() => {
    setCardTingKeepAlive(tingEnabled);
  }, [tingEnabled]);

  const handleToggleTing = useCallback(() => {
    // Nếu Ting đang bật nhưng trình duyệt (đặc biệt iPad Safari) chưa mở khóa âm thanh,
    // chạm nút sẽ mở khóa + phát thử 1 tiếng Ting ngay chứ KHÔNG tắt nhầm sang "Tắt ting".
    if (tingEnabledRef.current && (!isCardTingAudioUnlocked() || wasCardTingJustUnlocked(450))) {
      unlockCardTingAudio({ skipFirstSingleBless: true });
      playCardTing(true);
      setTingAudioUnlocked(isCardTingAudioUnlocked());
      return;
    }
    setTingEnabled((prev) => {
      const next = !prev;
      tingEnabledRef.current = next;
      try {
        localStorage.setItem('server1_web_ting_enabled', String(next));
      } catch {}
      if (next) {
        unlockCardTingAudio({ skipFirstSingleBless: true });
        playCardTing(true);
        setTingAudioUnlocked(isCardTingAudioUnlocked());
      }
      return next;
    });
  }, []);

  // 🧪 Chế độ Thử nghiệm AI (ẩn hoàn toàn AI cho tới khi nhập đúng mật khẩu ở Backend)
  const [aiLabToken, setAiLabToken] = useState<string | null>(() => {
    try {
      return sessionStorage.getItem('server1_ai_lab_token');
    } catch {
      return null;
    }
  });
  const isAiLabUnlocked = Boolean(aiLabToken);

  // 🧠 Multi-Weight Card Vision AI & Split-Screen State
  const [splitLayout, setSplitLayoutState] = useState<SplitLayoutMode>(() => {
    try {
      const saved = localStorage.getItem('server1_split_layout') as SplitLayoutMode | null;
      if (saved === '60-40' || saved === '50-50' || saved === 'single') return saved;
    } catch {}
    return '60-40';
  });
  const setSplitLayout = (layout: SplitLayoutMode) => {
    setSplitLayoutState(layout);
    try { localStorage.setItem('server1_split_layout', layout); } catch {}
  };
  const effectiveSplitLayout: SplitLayoutMode = isAiLabUnlocked ? splitLayout : 'single';

  const [sniperEnabled, setSniperEnabled] = useState<boolean>(true);
  const [aiStatus, setAiStatus] = useState<AiStatusInfo | null>(null);
  const [pendingAiCount, setPendingAiCount] = useState<number>(0);
  const aiLoading = pendingAiCount > 0;
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiEngine, setAiEngineState] = useState<AiEngineMode>(() => {
    try {
      const saved = localStorage.getItem('server1_ai_engine') as AiEngineMode | null;
      if (saved === 'hybrid' || saved === 'gemini-lite' || saved === 'gemini-flash' || saved === 'local') return saved;
    } catch {}
    return 'local';
  });
  const handleSetAiEngine = useCallback((eng: AiEngineMode) => {
    setAiEngineState(eng);
    try { localStorage.setItem('server1_ai_engine', eng); } catch {}
  }, []);

  // Giới hạn số HTTP fetch AI mở song song từ trình duyệt (Local: tối đa 2, Gemini: tối đa 4)
  // để KHÔNG BAO GIỜ chiếm hết 6 slot HTTP/1.1 của Chrome làm đứng tải segment HLS Slow-Mo ở lần chụp thứ 3!
  const aiInFlightRef = useRef<number>(0);
  const aiWaitersRef = useRef<Array<() => void>>([]);
  const runWithAiFetchSlot = useCallback(async <T,>(maxParallel: number, fn: () => Promise<T>): Promise<T> => {
    while (aiInFlightRef.current >= maxParallel) {
      await new Promise<void>((resolve) => aiWaitersRef.current.push(resolve));
    }
    aiInFlightRef.current += 1;
    try {
      return await fn();
    } finally {
      aiInFlightRef.current = Math.max(0, aiInFlightRef.current - 1);
      const next = aiWaitersRef.current.shift();
      if (next) next();
    }
  }, []);

  const [aiQuality, setAiQuality] = useState<'ultra' | 'fast'>(() => {
    try {
      return localStorage.getItem('server1_ai_quality') === 'fast' ? 'fast' : 'ultra';
    } catch {
      return 'ultra';
    }
  });
  const handleSetAiQuality = (q: 'ultra' | 'fast') => {
    setAiQuality(q);
    try { localStorage.setItem('server1_ai_quality', q); } catch {}
  };
  const [autoSendToApp, setAutoSendToApp] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('server1_ai_autosend');
      return saved !== null ? saved === 'true' : true;
    } catch {
      return true;
    }
  });
  const handleSetAutoSendToApp = (v: boolean) => {
    setAutoSendToApp(v);
    try { localStorage.setItem('server1_ai_autosend', String(v)); } catch {}
  };

  const [activeSnapshotFrames, setActiveSnapshotFrames] = useState<string[]>([]);
  const [activeTimestamps, setActiveTimestamps] = useState<number[]>([]);
  const [activeFilmstrip, setActiveFilmstrip] = useState<AiFilmstripFrame[]>([]);
  const [activeCaptureMeta, setActiveCaptureMeta] = useState<AiCaptureMeta | null>(null);
  const [activeAiResult, setActiveAiResult] = useState<AiDetectResponse | null>(null);
  const [roundItems, setRoundItems] = useState<AiRoundItem[]>([]);
  const [selectedRoundItemId, setSelectedRoundItemId] = useState<string | null>(null);
  const selectedRoundItemIdRef = useRef<string | null>(null);
  selectedRoundItemIdRef.current = selectedRoundItemId;
  const aiRoundEpochRef = useRef<number>(0);

  // Dọn sạch 100% ảnh đã chụp & kết quả AI khỏi RAM (gọi khi bấm Xong Phiên / Ván mới / Thoát AI)
  const clearAllAiSnapshots = useCallback(() => {
    aiRoundEpochRef.current += 1;
    setActiveSnapshotFrames([]);
    setActiveTimestamps([]);
    setActiveFilmstrip([]);
    setActiveCaptureMeta(null);
    setActiveAiResult(null);
    setAiError(null);
    setRoundItems([]);
    setSelectedRoundItemId(null);
    selectedRoundItemIdRef.current = null;
  }, []);

  const handleLockAiLab = useCallback(() => {
    try { sessionStorage.removeItem('server1_ai_lab_token'); } catch {}
    setAiLabToken(null);
    setAiStatus(null);
    clearAllAiSnapshots();
  }, [clearAllAiSnapshots]);

  const handleUnlockAiLab = useCallback(async (password: string): Promise<{ ok: boolean; error?: string }> => {
    if (!token) return { ok: false, error: 'Chưa đăng nhập.' };
    try {
      const res = await fetch('/api/ai/unlock', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ password })
      });
      const data = await res.json();
      if (!res.ok || !data?.ok || !data?.aiLabToken) {
        return { ok: false, error: data?.error || 'Mật khẩu không chính xác.' };
      }
      try { sessionStorage.setItem('server1_ai_lab_token', data.aiLabToken); } catch {}
      setAiLabToken(data.aiLabToken);
      setSplitLayoutState('60-40');
      setSniperEnabled(true);
      setAiError(null);
      return { ok: true };
    } catch {
      return { ok: false, error: 'Không thể kết nối tới Server để xác thực.' };
    }
  }, [token]);

  const handleSaveGeminiKey = useCallback(async (apiKey: string): Promise<{ ok: boolean; error?: string }> => {
    if (!token || !aiLabToken) return { ok: false, error: 'Chưa mở khóa Chế độ Thử nghiệm AI.' };
    try {
      const res = await fetch('/api/ai/gemini-key', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'X-AI-Lab-Token': aiLabToken
        },
        body: JSON.stringify({ apiKey })
      });
      if (res.status === 403) {
        handleLockAiLab();
        return { ok: false, error: 'Phiên AI đã hết hạn.' };
      }
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        return { ok: false, error: data?.error || 'Không thể lưu Gemini API Key.' };
      }
      setAiStatus((prev) => (prev ? { ...prev, gemini: data.gemini } : prev));
      if (data.gemini?.configured && aiEngine === 'local') {
        handleSetAiEngine('gemini-lite');
      } else if (!data.gemini?.configured && aiEngine !== 'local') {
        handleSetAiEngine('local');
      }
      return { ok: true };
    } catch {
      return { ok: false, error: 'Lỗi kết nối Server khi lưu Gemini API Key.' };
    }
  }, [token, aiLabToken, aiEngine, handleSetAiEngine, handleLockAiLab]);

  const fetchAiStatus = useCallback(async (doWarmup = false) => {
    if (!token || !aiLabToken) return;
    try {
      const res = await fetch('/api/ai/status', {
        headers: {
          Authorization: `Bearer ${token}`,
          'X-AI-Lab-Token': aiLabToken
        }
      });
      if (res.status === 403) {
        handleLockAiLab();
        return;
      }
      if (res.ok) {
        const data: AiStatusInfo = await res.json();
        setAiStatus(data);
        if (doWarmup && data.ready && data.loadedModels.length === 0) {
          fetch('/api/ai/warmup', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'X-AI-Lab-Token': aiLabToken
            }
          })
            .then((r) => (r.status === 403 ? (handleLockAiLab(), null) : r.json()))
            .then((w) => {
              if (w?.status) setAiStatus(w.status);
            })
            .catch(() => {});
        }
      }
    } catch {}
  }, [token, aiLabToken, handleLockAiLab]);

  useEffect(() => {
    if (token && user && isAiLabUnlocked && activeTab === 'viewer' && splitLayout !== 'single') {
      fetchAiStatus(true);
    }
  }, [token, user, isAiLabUnlocked, activeTab, splitLayout, fetchAiStatus]);

  const emitSyncRoundToApp = useCallback((items: AiRoundItem[]) => {
    if (!socket) return;
    const targetRoom = currentRoomIdRef.current || user?.id || '';
    socket.emit('live_remote_card', { action: 'CLEAR', roomId: targetRoom, source: 'WEB' });
    items.forEach((it) => {
      if (!it.remoteCardValue || it.status === 'scanning' || it.status === 'unrecognized') return;
      socket.emit('live_remote_card', {
        cardValue: it.remoteCardValue,
        action: 'ADD',
        roomId: targetRoom,
        source: 'WEB'
      });
    });
  }, [socket, user?.id]);

  const handleAiCapture = useCallback(async (payload: AiCapturePayload) => {
    if (!token || !aiLabToken) return;
    // Automatically open Split View if user captured while in 1-column mode
    if (splitLayout === 'single') {
      setSplitLayout('60-40');
    }
    const captureMeta: AiCaptureMeta = {
      sourceType: payload.sourceType,
      videoWidth: payload.videoWidth,
      videoHeight: payload.videoHeight,
      cropWidth: payload.cropWidth,
      cropHeight: payload.cropHeight,
      scannedFrames: payload.scannedFrames,
      sharpnessScores: payload.sharpnessScores,
      burstRadius: payload.burstRadius,
      reactionOffsetMs: payload.reactionOffsetMs
    };
    const itemId = `ai-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const placeholderItem: AiRoundItem = {
      id: itemId,
      status: 'scanning',
      code: '',
      displayShort: '…',
      vietnameseName: 'Đang nhận diện...',
      suitColor: 'empty',
      remoteCardValue: '',
      confidence: 0,
      votes: 0,
      totalModels: aiStatus?.loadedModels?.length || 3,
      sentToApp: false,
      capturedAt: payload.capturedAt,
      snapshotFrames: payload.frames,
      filmstrip: payload.filmstrip,
      bestFrameIndex: payload.frames.length === 3 ? 1 : 0,
      timestamps: payload.timestamps,
      captureMeta
    };

    // Tạo ngay 1 ô đánh số theo đúng thứ tự bấm chụp (kể cả khi AI chưa đọc xong hoặc đọc không ra vẫn giữ ảnh + ô Trống)
    // Thu gọn RAM cho các lá đã nhận diện trước đó: chỉ giữ duy nhất 1 ảnh thumbnail nét nhất (giữ dải filmstrip cho tối đa 5 ô Trống gần nhất để user soi cứu)
    setRoundItems((prev) => {
      let keptUnrecognizedFilmstrips = 0;
      const compacted = [...prev]
        .reverse()
        .map((old) => {
          const keepFilmstrip =
            (old.status === 'unrecognized' || old.status === 'scanning') && keptUnrecognizedFilmstrips < 5;
          if (keepFilmstrip) keptUnrecognizedFilmstrips++;
          const bIdx = Math.max(0, Math.min(old.bestFrameIndex, Math.max(0, old.snapshotFrames.length - 1)));
          const bestImg = old.snapshotFrames[bIdx];
          const bestTs = old.timestamps[bIdx] ?? 0;
          const bestSharp = old.captureMeta?.sharpnessScores?.[bIdx];
          return {
            ...old,
            snapshotFrames: old.snapshotFrames.length > 1 && bestImg ? [bestImg] : old.snapshotFrames,
            timestamps: old.snapshotFrames.length > 1 ? [bestTs] : old.timestamps,
            bestFrameIndex: old.snapshotFrames.length > 1 ? 0 : old.bestFrameIndex,
            filmstrip: keepFilmstrip ? old.filmstrip : undefined,
            captureMeta:
              old.snapshotFrames.length > 1 && old.captureMeta
                ? { ...old.captureMeta, sharpnessScores: typeof bestSharp === 'number' ? [bestSharp] : undefined }
                : old.captureMeta
          };
        })
        .reverse();
      return [...compacted, placeholderItem];
    });
    const captureEpoch = aiRoundEpochRef.current;
    selectedRoundItemIdRef.current = itemId;
    setSelectedRoundItemId(itemId);
    setActiveSnapshotFrames(payload.frames);
    setActiveTimestamps(payload.timestamps);
    setActiveFilmstrip(payload.filmstrip || []);
    setActiveCaptureMeta(captureMeta);
    setActiveAiResult(null);
    setAiError(null);
    setPendingAiCount((c) => c + 1);

    const useEngine: AiEngineMode = aiEngine;
    const maxParallelHttp = useEngine === 'local' || useEngine === 'hybrid' ? 2 : 3;

    try {
      const res = await runWithAiFetchSlot(maxParallelHttp, async () => {
        const controller = new AbortController();
        const tid = window.setTimeout(() => controller.abort(), 14000);
        try {
          return await fetch('/api/ai/detect-cards', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
              'X-AI-Lab-Token': aiLabToken
            },
            signal: controller.signal,
            body: JSON.stringify({
              frames: payload.frames,
              timestamps: payload.timestamps,
              mode: payload.mode,
              quality: aiQuality,
              engine: useEngine,
              autoRotate: payload.autoRotate
            })
          });
        } finally {
          window.clearTimeout(tid);
        }
      });

      if (res.status === 403) {
        handleLockAiLab();
        return;
      }
      if (aiRoundEpochRef.current !== captureEpoch) return;

      const data: AiDetectResponse = await res.json();
      if (!res.ok || !data.ok) {
        if (selectedRoundItemIdRef.current === itemId) {
          setAiError(data.error || 'Không thể nhận diện lá bài lúc này.');
          setActiveAiResult(null);
        }
        setRoundItems((prev) =>
          prev.map((it) =>
            it.id === itemId
              ? {
                  ...it,
                  status: 'unrecognized',
                  displayShort: '—',
                  vietnameseName: 'Trống (Lỗi AI)',
                  suitColor: 'empty'
                }
              : it
          )
        );
        fetchAiStatus(false);
        return;
      }

      if (selectedRoundItemIdRef.current === itemId) {
        setActiveAiResult(data);
      }
      const primary = data.primaryCard;
      if (primary) {
        const shouldSend = autoSendToApp && !!socket;
        setRoundItems((prev) => {
          const updated = prev.map((it) =>
            it.id === itemId
              ? {
                  ...it,
                  status: 'detected' as const,
                  code: primary.code,
                  displayShort: primary.displayShort,
                  vietnameseName: primary.vietnameseName,
                  suitColor: primary.suitColor,
                  remoteCardValue: primary.remoteCardValue,
                  confidence: primary.confidence,
                  votes: primary.votes,
                  totalModels: primary.totalModels,
                  sentToApp: shouldSend,
                  bestFrameIndex: data.bestFrameIndex,
                  result: data
                }
              : it
          );
          if (shouldSend) {
            emitSyncRoundToApp(updated);
          }
          return updated;
        });
      } else {
        // Không nhận diện được -> GIỮ NGUYÊN vị trí theo đúng thứ tự + ảnh chụp + gắn trạng thái Trống để user xem/điền tay hoặc chọn khung khác đọc lại
        setRoundItems((prev) =>
          prev.map((it) =>
            it.id === itemId
              ? {
                  ...it,
                  status: 'unrecognized',
                  code: '',
                  displayShort: '—',
                  vietnameseName: 'Trống (Chưa rõ)',
                  suitColor: 'empty',
                  remoteCardValue: '',
                  confidence: 0,
                  votes: 0,
                  totalModels: data.modelsUsed?.length || it.totalModels,
                  sentToApp: false,
                  bestFrameIndex: data.bestFrameIndex ?? it.bestFrameIndex,
                  result: data
                }
              : it
          )
        );
      }
      fetchAiStatus(false);
    } catch (err: any) {
      if (aiRoundEpochRef.current !== captureEpoch) return;
      const errMsg = err?.name === 'AbortError'
        ? 'AI phản hồi quá lâu (>14s), đã tự hủy để không kẹt luồng video.'
        : (err?.message || 'Lỗi kết nối AI tới Server.');
      if (selectedRoundItemIdRef.current === itemId) {
        setAiError(errMsg);
      }
      setRoundItems((prev) =>
        prev.map((it) =>
          it.id === itemId
            ? {
                ...it,
                status: 'unrecognized',
                displayShort: '—',
                vietnameseName: err?.name === 'AbortError' ? 'Trống (Quá giờ)' : 'Trống (Lỗi mạng)',
                suitColor: 'empty'
              }
            : it
        )
      );
    } finally {
      setPendingAiCount((c) => Math.max(0, c - 1));
    }
  }, [token, aiLabToken, splitLayout, aiQuality, aiEngine, aiStatus?.loadedModels?.length, autoSendToApp, socket, runWithAiFetchSlot, emitSyncRoundToApp, fetchAiStatus, handleLockAiLab]);

  // Gửi riêng 1 khung ảnh từ dải 6 khung thời gian cho AI đọc lại và cập nhật đúng vị trí #N hiện tại
  const handleRedetectFrame = useCallback(async (frameSrc: string, targetItemId?: string) => {
    if (!token || !aiLabToken || !frameSrc) return;
    const activeId = targetItemId || selectedRoundItemIdRef.current;
    const captureEpoch = aiRoundEpochRef.current;
    setAiError(null);
    setPendingAiCount((c) => c + 1);
    setActiveSnapshotFrames([frameSrc]);
    setActiveTimestamps([0]);
    if (activeId) {
      setRoundItems((prev) =>
        prev.map((it) =>
          it.id === activeId
            ? { ...it, status: 'scanning', vietnameseName: 'Đang đọc khung này...' }
            : it
        )
      );
    }

    try {
      const controller = new AbortController();
      const tid = window.setTimeout(() => controller.abort(), 14000);
      const res = await fetch('/api/ai/detect-cards', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'X-AI-Lab-Token': aiLabToken
        },
        signal: controller.signal,
        body: JSON.stringify({
          frames: [frameSrc],
          timestamps: [0],
          mode: 'sniper',
          quality: aiQuality,
          engine: aiEngine,
          autoRotate: true
        })
      }).finally(() => window.clearTimeout(tid));

      if (res.status === 403) {
        handleLockAiLab();
        return;
      }
      if (aiRoundEpochRef.current !== captureEpoch) return;

      const data: AiDetectResponse = await res.json();
      if (!res.ok || !data.ok) {
        if (!activeId || selectedRoundItemIdRef.current === activeId) {
          setAiError(data.error || 'Không thể nhận diện khung ảnh này.');
          setActiveAiResult(null);
        }
        if (activeId) {
          setRoundItems((prev) =>
            prev.map((it) =>
              it.id === activeId
                ? { ...it, status: 'unrecognized', displayShort: '—', vietnameseName: 'Trống (Chưa rõ)', suitColor: 'empty' }
                : it
            )
          );
        }
        return;
      }

      if (!activeId || selectedRoundItemIdRef.current === activeId) {
        setActiveAiResult(data);
      }
      const primary = data.primaryCard;
      if (activeId) {
        setRoundItems((prev) => {
          const updated = prev.map((it) => {
            if (it.id !== activeId) return it;
            if (primary) {
              return {
                ...it,
                status: 'detected' as const,
                code: primary.code,
                displayShort: primary.displayShort,
                vietnameseName: primary.vietnameseName,
                suitColor: primary.suitColor,
                remoteCardValue: primary.remoteCardValue,
                confidence: primary.confidence,
                votes: primary.votes,
                totalModels: primary.totalModels,
                sentToApp: autoSendToApp ? true : it.sentToApp,
                snapshotFrames: [frameSrc],
                bestFrameIndex: 0,
                timestamps: [0],
                result: data
              };
            }
            return {
              ...it,
              status: 'unrecognized' as const,
              code: '',
              displayShort: '—',
              vietnameseName: 'Trống (Chưa rõ)',
              suitColor: 'empty' as const,
              remoteCardValue: '',
              confidence: 0,
              votes: 0,
              sentToApp: false,
              snapshotFrames: [frameSrc],
              bestFrameIndex: 0,
              timestamps: [0],
              result: data
            };
          });
          if (primary && autoSendToApp) {
            emitSyncRoundToApp(updated);
          }
          return updated;
        });
      }
    } catch (err: any) {
      if (aiRoundEpochRef.current !== captureEpoch) return;
      if (!activeId || selectedRoundItemIdRef.current === activeId) {
        setAiError(err?.message || 'Lỗi kết nối AI khi đọc lại khung.');
      }
      if (activeId) {
        setRoundItems((prev) =>
          prev.map((it) =>
            it.id === activeId
              ? { ...it, status: 'unrecognized', displayShort: '—', vietnameseName: 'Trống (Lỗi mạng)', suitColor: 'empty' }
              : it
          )
        );
      }
    } finally {
      setPendingAiCount((c) => Math.max(0, c - 1));
    }
  }, [token, aiLabToken, aiQuality, aiEngine, autoSendToApp, emitSyncRoundToApp, handleLockAiLab]);

  const handleSelectRoundItem = useCallback((item: AiRoundItem) => {
    setSelectedRoundItemId(item.id);
    setActiveSnapshotFrames(item.snapshotFrames);
    setActiveTimestamps(item.timestamps);
    setActiveFilmstrip(item.filmstrip || []);
    setActiveCaptureMeta(item.captureMeta || null);
    setActiveAiResult(item.result || null);
    setAiError(null);
  }, []);

  const handleCorrectCard = useCallback((itemId: string, newRank: string, newSuit: 'S' | 'C' | 'D' | 'H') => {
    const sInfo = SUIT_INFO_MAP[newSuit];
    const code = `${newRank}${newSuit}`;
    const displayShort = `${newRank}${sInfo.symbol}`;
    const vietnameseName = `${RANK_VN_MAP[newRank] || newRank} ${sInfo.vn}`;
    const remoteCardValue = RANK_REMOTE_MAP[newRank] || newRank;

    setRoundItems((prev) => {
      const updated = prev.map((it) => {
        if (it.id !== itemId) return it;
        const nextResult: AiDetectResponse | undefined = it.result
          ? {
              ...it.result,
              primaryCard: it.result.primaryCard
                ? {
                    ...it.result.primaryCard,
                    code,
                    rank: newRank,
                    suit: newSuit,
                    suitSymbol: sInfo.symbol,
                    suitColor: sInfo.color,
                    displayShort,
                    vietnameseName,
                    remoteCardValue,
                    confidence: 1.0
                  }
                : null
            }
          : undefined;
        return {
          ...it,
          status: 'manual' as const,
          code,
          displayShort,
          vietnameseName,
          suitColor: sInfo.color,
          remoteCardValue,
          confidence: 1.0,
          sentToApp: autoSendToApp ? true : it.sentToApp,
          result: nextResult
        };
      });
      if (autoSendToApp) {
        emitSyncRoundToApp(updated);
      }
      const edited = updated.find((u) => u.id === itemId);
      setActiveAiResult(edited?.result || null);
      return updated;
    });
  }, [autoSendToApp, emitSyncRoundToApp]);

  const handleRemoveRoundItem = useCallback((itemId: string) => {
    setRoundItems((prev) => {
      const next = prev.filter((it) => it.id !== itemId);
      if (autoSendToApp) {
        emitSyncRoundToApp(next);
      }
      if (selectedRoundItemId === itemId) {
        const fallback = next[next.length - 1] || null;
        setSelectedRoundItemId(fallback ? fallback.id : null);
        if (!fallback) {
          setActiveSnapshotFrames([]);
          setActiveTimestamps([]);
          setActiveFilmstrip([]);
          setActiveCaptureMeta(null);
          setActiveAiResult(null);
        }
      }
      return next;
    });
  }, [autoSendToApp, emitSyncRoundToApp, selectedRoundItemId]);

  const handleUndoLastCard = useCallback(() => {
    setRoundItems((prev) => {
      if (prev.length === 0) return prev;
      const removed = prev[prev.length - 1];
      const next = prev.slice(0, -1);
      if (autoSendToApp && removed.remoteCardValue && removed.status !== 'scanning' && removed.status !== 'unrecognized') {
        emitSyncRoundToApp(next);
      }
      if (selectedRoundItemId === removed.id) {
        const fallback = next[next.length - 1] || null;
        setSelectedRoundItemId(fallback ? fallback.id : null);
        if (fallback) {
          setActiveSnapshotFrames(fallback.snapshotFrames);
          setActiveTimestamps(fallback.timestamps);
          setActiveFilmstrip(fallback.filmstrip || []);
          setActiveCaptureMeta(fallback.captureMeta || null);
          setActiveAiResult(fallback.result || null);
        } else {
          setActiveSnapshotFrames([]);
          setActiveTimestamps([]);
          setActiveFilmstrip([]);
          setActiveCaptureMeta(null);
          setActiveAiResult(null);
        }
      }
      return next;
    });
  }, [autoSendToApp, emitSyncRoundToApp, selectedRoundItemId]);

  const handleAddHiddenCard = useCallback(() => {
    const shouldSend = autoSendToApp && !!socket;
    if (shouldSend && socket) {
      const targetRoom = currentRoomIdRef.current || user?.id || '';
      socket.emit('live_remote_card', {
        cardValue: '__hidden__',
        action: 'ADD',
        roomId: targetRoom,
        source: 'WEB'
      });
    }
    const hiddenItem: AiRoundItem = {
      id: `ai-hid-${Date.now()}`,
      status: 'hidden',
      code: 'HIDDEN',
      displayShort: '?',
      vietnameseName: 'Bài Ẩn (0)',
      suitColor: 'hidden',
      remoteCardValue: '__hidden__',
      confidence: 1.0,
      votes: 3,
      totalModels: 3,
      sentToApp: shouldSend,
      capturedAt: Date.now(),
      snapshotFrames: [],
      bestFrameIndex: 0,
      timestamps: [0]
    };
    setRoundItems((prev) => [...prev, hiddenItem]);
    setSelectedRoundItemId(hiddenItem.id);
  }, [autoSendToApp, socket, user?.id]);

  const handleAddDetectedCard = useCallback((card: AiDetectedCard) => {
    const shouldSend = autoSendToApp && !!socket;
    if (shouldSend && socket) {
      const targetRoom = currentRoomIdRef.current || user?.id || '';
      socket.emit('live_remote_card', {
        cardValue: card.remoteCardValue,
        action: 'ADD',
        roomId: targetRoom,
        source: 'WEB'
      });
    }
    const newItem: AiRoundItem = {
      id: `ai-extra-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      status: 'detected',
      code: card.code,
      displayShort: card.displayShort,
      vietnameseName: card.vietnameseName,
      suitColor: card.suitColor,
      remoteCardValue: card.remoteCardValue,
      confidence: card.confidence,
      votes: card.votes,
      totalModels: card.totalModels,
      sentToApp: shouldSend,
      capturedAt: Date.now(),
      snapshotFrames: activeSnapshotFrames.length > 0 ? [activeSnapshotFrames[activeAiResult?.bestFrameIndex ?? 0] || activeSnapshotFrames[0]] : [],
      bestFrameIndex: 0,
      timestamps: [activeTimestamps[activeAiResult?.bestFrameIndex ?? 0] ?? 0],
      result: activeAiResult || undefined
    };
    setRoundItems((prev) => [...prev, newItem]);
    setSelectedRoundItemId(newItem.id);
  }, [autoSendToApp, socket, user?.id, activeSnapshotFrames, activeAiResult, activeTimestamps]);

  const handleResendAllToApp = useCallback(() => {
    emitSyncRoundToApp(roundItems);
    setRoundItems((prev) =>
      prev.map((it) => ({
        ...it,
        sentToApp: Boolean(it.remoteCardValue && it.status !== 'scanning' && it.status !== 'unrecognized')
      }))
    );
  }, [emitSyncRoundToApp, roundItems]);

  const handleClearRound = useCallback(() => {
    clearAllAiSnapshots();
    if (socket) {
      const targetRoom = currentRoomIdRef.current || user?.id || '';
      socket.emit('live_remote_card', { action: 'CLEAR', roomId: targetRoom, source: 'WEB' });
    }
  }, [clearAllAiSnapshots, socket, user?.id]);

  const handleSetAppMode = (mode: 'mode1' | 'mode2') => {
    setAppMode(mode);
    localStorage.setItem('app_mode', mode);
    if (socket) {
      socket.emit('set_active_app_mode', { roomId: currentRoomId || user?.id, appMode: mode });
    }
  };

  // Set initial currentRoomId & sync allowedMode when user logs in
  useEffect(() => {
    if (user) {
      setCurrentRoomId(user.id);
      if (user.role !== 'ADMIN' && user.allowedMode) {
        if (user.allowedMode === 'mode1' && appMode !== 'mode1') {
          handleSetAppMode('mode1');
        } else if (user.allowedMode === 'mode2' && appMode !== 'mode2') {
          handleSetAppMode('mode2');
        }
      }
    }
  }, [user, user?.allowedMode]);

  // Initialize Socket.io and Room Joining
  useEffect(() => {
    if (!token) {
      if (socket) {
        socket.disconnect();
        setSocket(null);
      }
      return;
    }

    const host = window.location.hostname;
    const isTunnelOrHttps = host.includes('trycloudflare.com') || host.includes('ngrok') || window.location.protocol === 'https:';
    const defaultUrl = isTunnelOrHttps 
      ? `${window.location.protocol}//${host}` 
      : `${window.location.protocol}//${host}:4000`;
    const socketUrl = (import.meta as any).env?.VITE_API_URL || defaultUrl;
    const newSocket = io(socketUrl, {
      auth: { token },
      transports: ['websocket', 'polling']
    });
    setSocket(newSocket);

    newSocket.on('initial_state', (data) => {
      setActiveStream(data.activeStream);
      setCurrentGps(data.latestGps);
      setLiveCards(Array.isArray(data.liveCards) ? data.liveCards : []);
      setRoundResult(data.roundResult || null);
      setVoiceMicStatus(data.voiceMicStatus || null);
      setAppInputConnected(Boolean(data.appInputConnected));
    });

    newSocket.on('app_input_status', (data: { roomId?: string; connected?: boolean }) => {
      if (data?.roomId && currentRoomIdRef.current && data.roomId !== currentRoomIdRef.current) return;
      setAppInputConnected(Boolean(data?.connected));
    });

    newSocket.on('remote_card_received', (data: { cardValue?: string; action?: string; roomId?: string }) => {
      if (data?.roomId && currentRoomIdRef.current && data.roomId !== currentRoomIdRef.current) return;
      const action = data?.action || 'ADD';
      if (action === 'ADD' && data?.cardValue) {
        if (tingEnabledRef.current) {
          playCardTing();
        }
        const val = data.cardValue === '__hidden__' ? '0' : String(data.cardValue);
        setLiveCards((prev) => [...prev, val].slice(-120));
      } else if (action === 'DELETE') {
        setLiveCards((prev) => prev.slice(0, -1));
      } else if (action === 'CLEAR') {
        setLiveCards([]);
        setRoundResult(null);
        lastRoundSoundRef.current = { sig: '', at: 0 };
      }
    });

    newSocket.on('cards_cleared', (data?: { roomId?: string }) => {
      if (data?.roomId && currentRoomIdRef.current && data.roomId !== currentRoomIdRef.current) return;
      setLiveCards([]);
      setRoundResult(null);
      lastRoundSoundRef.current = { sig: '', at: 0 };
    });

    newSocket.on('round_result_updated', (data: LiveRoundResultPayload) => {
      if (data?.roomId && currentRoomIdRef.current && data.roomId !== currentRoomIdRef.current) return;
      setRoundResult(data);
      if (tingEnabledRef.current && Array.isArray(data?.topPlayers) && data.topPlayers.length > 0) {
        const sig = `${data.gameType || ''}|${data.showdownSummary || ''}|${data.topPlayers
          .map((p) => `${p.name}:${p.resultTitle}:${(p.cards || []).join(',')}`)
          .join(';')}`;
        const now = Date.now();
        // Chống kêu lặp 2 lần khi App gửi song song cả Socket.IO lẫn HTTP POST fallback
        if (sig !== lastRoundSoundRef.current.sig || now - lastRoundSoundRef.current.at > 2500) {
          lastRoundSoundRef.current = { sig, at: now };
          playRoundCompleteTing();
        }
      }
    });

    newSocket.on('round_result_cleared', (data?: { roomId?: string }) => {
      if (data?.roomId && currentRoomIdRef.current && data.roomId !== currentRoomIdRef.current) return;
      setRoundResult(null);
      lastRoundSoundRef.current = { sig: '', at: 0 };
    });

    newSocket.on('voice_mic_status', (data: VoiceMicStatusPayload) => {
      if (data?.roomId && currentRoomIdRef.current && data.roomId !== currentRoomIdRef.current) return;
      setVoiceMicStatus(data);
    });

    newSocket.on('gps_updated', (gpsLog: any) => {
      if (gpsLog?.userId && currentRoomIdRef.current && gpsLog.userId !== currentRoomIdRef.current) return;
      setCurrentGps(gpsLog);
    });

    newSocket.on('round_finished', (data) => {
      if (data?.roomId && currentRoomIdRef.current && data.roomId !== currentRoomIdRef.current) return;
      setFinishRoundTrigger((prev) => prev + 1);
      clearAllAiSnapshots();
      const targetRoom = data?.roomId || currentRoomIdRef.current;
      // Tự động kiểm tra luồng live hiện tại thay vì ép về null
      fetch(`/api/stream/active?roomId=${encodeURIComponent(targetRoom || '')}`, {
        headers: { Authorization: `Bearer ${token}` }
      })
        .then((res) => res.json())
        .then((resp) => {
          if (resp && resp.stream && resp.stream.status === 'LIVE') {
            setActiveStream(resp.stream);
          }
        })
        .catch(() => {});
    });

    newSocket.on('stream_status_changed', (data) => {
      if (data?.roomId && currentRoomIdRef.current && data.roomId !== currentRoomIdRef.current) return;
      if (data?.session) {
        setActiveStream(data.session);
      } else if (data?.status === 'ENDED') {
        // Nếu sự kiện ENDED không kèm session mới, giữ lại stream hiện tại và cập nhật status sang ENDED
        // để người dùng vẫn xem lại được toàn bộ video replay/slow-mo mà không bị mất trắng.
        setActiveStream((prev) => (prev ? { ...prev, status: 'ENDED' } : prev));
      } else if (data?.status === 'IDLE') {
        // Chỉ xóa hoàn toàn khi Admin bấm "Xong phiên" (IDLE)
        setActiveStream(null);
      }
    });

    newSocket.on('viewer_limit_reached', () => {
      setViewerBlocked(true);
    });

    // Realtime: admin thay đổi tài khoản/bản quyền -> tự tải lại danh sách, không cần reload trang
    newSocket.on('users_changed', () => {
      if (token) fetchAdminUsers(token);
    });

    newSocket.on('user_mode_changed', (data: any) => {
      if (!data) return;
      setUser((prev) => (prev && prev.id === data.userId ? { ...prev, allowedMode: data.allowedMode } : prev));
      if (data.userId === currentRoomIdRef.current && (data.effectiveMode === 'mode1' || data.effectiveMode === 'mode2')) {
        setAppMode(data.effectiveMode);
        localStorage.setItem('app_mode', data.effectiveMode);
      }
    });

    if (false) newSocket.on('_noop', () => {
      if (token) fetchAdminUsers(token);
    });

    // Tài khoản bị xóa/khóa/reset mật khẩu -> đăng xuất ngay
    newSocket.on('account_revoked', () => {
      handleLogout();
    });

    return () => {
      newSocket.disconnect();
    };
  }, [token]);

  // Join Room when socket or currentRoomId changes
  useEffect(() => {
    if (socket && currentRoomId) {
      setViewerBlocked(false); // Reset khi đổi phòng
      socket.emit('set_active_app_mode', { roomId: currentRoomId, appMode });
      socket.emit('join_room', {
        roomId: currentRoomId
      });
    }
  }, [socket, currentRoomId]);

  // Tự động kiểm tra luồng Live mới mỗi 2.5s (tránh trường hợp socket bị rơi sự kiện hoặc phải reload trang)
  useEffect(() => {
    if (!token || !currentRoomId) return;
    let isCancelled = false;

    const checkActiveStream = () => {
      fetch('/api/stream/active?roomId=' + encodeURIComponent(currentRoomId), {
        headers: { Authorization: 'Bearer ' + token }
      })
        .then((r) => r.json())
        .then((data) => {
          if (isCancelled) return;
          if (data?.stream?.status === 'LIVE') {
            setActiveStream((prev) => {
              if (prev?.streamKey !== data.stream.streamKey || prev?.status !== 'LIVE') {
                return data.stream;
              }
              return prev;
            });
          }
        })
        .catch(() => {});
    };

    const interval = setInterval(checkActiveStream, 2500);
    return () => {
      isCancelled = true;
      clearInterval(interval);
    };
  }, [token, currentRoomId]);

  // Fetch Current Auth User on Token change
  useEffect(() => {
    if (!token) {
      setUser(null);
      return;
    }

    fetch('/api/auth/me', {
      headers: { Authorization: `Bearer ${token}` }
    })
      .then((res) => res.json())
      .then((data) => {
        if (data.user) {
          setUser(data.user);
          if (data.user.role === 'ADMIN') {
            fetchAdminUsers(token);
          }
        } else {
          handleLogout();
        }
      })
      .catch(() => handleLogout());
  }, [token]);

  const fetchAdminUsers = (authToken: string) => {
    fetch('/api/admin/users', {
      headers: { Authorization: `Bearer ${authToken}` }
    })
      .then((res) => res.json())
      .then((data) => {
        if (data.users) {
          setAllUsers(data.users);
        }
      });
  };

  const handleLoginSuccess = (newToken: string, loggedUser: User) => {
    localStorage.setItem('token', newToken);
    setToken(newToken);
    setUser(loggedUser);
    setCurrentRoomId(loggedUser.id);
    if (loggedUser.role === 'ADMIN') {
      fetchAdminUsers(newToken);
    }
  };

  const handleLogout = () => {
    localStorage.removeItem('token');
    handleLockAiLab();
    setToken(null);
    setUser(null);
  };

  // Finish round callback (chỉ reset bộ đệm DVR/HLS và ảnh AI; GIỮ NGUYÊN số & kết quả Top 3 trên Web cho tới khi điện thoại bấm Làm mới)
  const handleFinishRound = () => {
    const targetRoom = currentRoomIdRef.current || currentRoomId;
    if (socket) {
      socket.emit('finish_round', { roomId: targetRoom });
    }
    clearAllAiSnapshots();
    setFinishRoundTrigger((prev) => prev + 1);
    // Kiểm tra ngay luồng Live từ server
    fetch(`/api/stream/active?roomId=${encodeURIComponent(targetRoom)}`)
      .then((res) => res.json())
      .then((data) => {
        if (data && data.stream && data.stream.status === 'LIVE') {
          setActiveStream(data.stream);
        } else if (activeStream?.status === 'ENDED') {
          setActiveStream(null);
        }
      })
      .catch(() => {});
  };

  if (!token || !user) {
    return <LoginForm onLoginSuccess={handleLoginSuccess} />;
  }

  const isExpired = new Date(user.expiresAt) < new Date();

  if (isExpired) {
    return (
      <div className="min-h-screen flex items-center justify-center p-2.5 sm:p-4 bg-dark-400 overflow-y-auto">
        <div className="glass-panel max-w-md w-full p-5 sm:p-8 rounded-3xl border border-red-500/30 text-center space-y-3.5 max-h-[92vh] overflow-y-auto overscroll-contain my-auto shadow-2xl">
          <AlertTriangle className="w-10 h-10 sm:w-12 sm:h-12 text-red-400 mx-auto animate-bounce" />
          <h2 className="text-lg sm:text-xl font-bold text-white">Tài khoản đã hết hạn sử dụng</h2>
          <p className="text-xs text-slate-400">
            Tài khoản <strong className="text-white font-mono">{user.username}</strong> của bạn đã hết hạn vào ngày{' '}
            {new Date(user.expiresAt).toLocaleDateString('vi-VN')}. Vui lòng liên hệ Admin để gia hạn thêm thời gian sử dụng.
          </p>
          <button
            onClick={handleLogout}
            className="px-6 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-white font-bold text-sm"
          >
            Quay lại Đăng Nhập
          </button>
        </div>
      </div>
    );
  }

  // Determine active room display name
  const activeRoomUser = allUsers.find(u => u.id === currentRoomId);
  const activeRoomName = activeRoomUser ? activeRoomUser.username : user.username;

  // Màn hình chặn khi phòng đã đủ 2 viewer
  if (viewerBlocked) {
    return (
      <div className="min-h-screen flex items-center justify-center p-2.5 sm:p-4 bg-dark-400 overflow-y-auto">
        <div className="glass-panel max-w-sm w-full p-5 sm:p-8 rounded-3xl border border-amber-500/30 text-center space-y-3.5 max-h-[92vh] overflow-y-auto overscroll-contain my-auto shadow-2xl">
          <div className="text-4xl sm:text-5xl">🚫</div>
          <h2 className="text-lg sm:text-xl font-bold text-white">Phòng đã đủ người xem</h2>
          <p className="text-xs sm:text-sm text-slate-400">
            Phòng này đang có tối đa <strong className="text-amber-400">2 người xem</strong>.<br />
            Vui lòng thử lại sau khi có người rời phòng.
          </p>
          <button
            onClick={() => window.location.reload()}
            className="px-6 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-500 text-white font-bold text-sm transition-all"
          >
            Thử lại
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col bg-dark-400">
      <Navbar
        user={user}
        onLogout={handleLogout}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        appMode={appMode}
        setAppMode={handleSetAppMode}
        splitLayout={splitLayout}
        setSplitLayout={setSplitLayout}
        isAiLabUnlocked={isAiLabUnlocked}
        onUnlockAiLab={handleUnlockAiLab}
        onLockAiLab={handleLockAiLab}
      />

      <main className={`flex-1 w-full mx-auto p-2 sm:p-3 space-y-2.5 ${isAiLabUnlocked ? 'max-w-[1860px]' : 'max-w-[1700px]'}`}>
        {user.role === 'ADMIN' && activeTab === 'admin' ? (
          <AdminDashboard
            users={allUsers}
            currentGps={currentGps}
            activeStream={activeStream}
            token={token}
            onRefreshUsers={() => fetchAdminUsers(token)}
            socket={socket}
          />
        ) : (
          <div className="space-y-2.5">
            {/* Room Indicator & Admin Room Switcher Bar */}
            {user.role === 'ADMIN' ? (
              <div className="flex items-center space-x-1.5 overflow-x-auto no-scrollbar bg-slate-900/90 p-1.5 rounded-xl border border-indigo-500/30">
                <span className="text-[11px] font-bold text-slate-400 px-1 whitespace-nowrap">
                  Chuyển Room:
                </span>
                <button
                  onClick={() => setCurrentRoomId(user.id)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all whitespace-nowrap ${
                    currentRoomId === user.id
                      ? 'bg-indigo-600 text-white shadow'
                      : 'bg-slate-800/80 text-slate-400 hover:text-white'
                  }`}
                >
                  Room: {user.username} (Admin)
                </button>
                {allUsers
                  .filter((u) => u.id !== user.id)
                  .map((u) => (
                    <button
                      key={u.id}
                      onClick={() => setCurrentRoomId(u.id)}
                      className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all whitespace-nowrap flex items-center space-x-1 ${
                        currentRoomId === u.id
                          ? 'bg-indigo-600 text-white shadow'
                          : 'bg-slate-800/80 text-slate-400 hover:text-white'
                      }`}
                    >
                      <span>Room: {u.username}</span>
                    </button>
                  ))}
              </div>
            ) : (
              <div className="flex items-center justify-between px-3 py-1.5 rounded-xl bg-slate-900/80 border border-indigo-500/30 text-xs">
                <div className="flex items-center space-x-2">
                  <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping" />
                  <span className="text-slate-300">
                    Đang xem: <strong className="text-white font-mono">Room: {user.username}</strong>
                  </span>
                </div>
                <span className="text-[10px] px-2 py-0.5 rounded-md bg-indigo-500/20 text-indigo-300 font-mono border border-indigo-500/30">
                  Quyền Xem (Viewer)
                </span>
              </div>
            )}

            {/* Nút chuyển nhanh Chia 2 AI trên màn hình vừa/nhỏ (chỉ hiện khi đã mở khóa Thử nghiệm AI) */}
            {isAiLabUnlocked && (
              <div className="flex lg:hidden items-center justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => setSplitLayout(splitLayout === 'single' ? '60-40' : 'single')}
                  className={`px-2.5 py-1 rounded-lg text-xs font-bold border flex items-center gap-1 ${
                    splitLayout !== 'single'
                      ? 'bg-emerald-600 text-white border-emerald-400'
                      : 'bg-slate-800 text-slate-300 border-white/10'
                  }`}
                >
                  {splitLayout !== 'single' ? <Columns className="w-3.5 h-3.5" /> : <Square className="w-3.5 h-3.5" />}
                  <span>{splitLayout !== 'single' ? 'Đang bật Khung AI' : 'Mở Khung AI Nhận Diện'}</span>
                </button>
              </div>
            )}

            {/* Trình phát Video Full HD 120fps (+ Bảng AI Nhận Diện Đa Trọng Số khi đã mở Chế độ Thử nghiệm) */}
            <div
              className={
                effectiveSplitLayout === 'single' || isVideoFullscreen
                  ? 'w-full space-y-2.5'
                  : 'grid grid-cols-1 lg:grid-cols-12 gap-3 items-start'
              }
            >
              <div
                className={
                  effectiveSplitLayout === 'single' || isVideoFullscreen
                    ? 'w-full'
                    : effectiveSplitLayout === '50-50'
                      ? 'lg:col-span-6 min-w-0'
                      : 'lg:col-span-7 xl:col-span-7 min-w-0'
                }
              >
                <LivePlayer
                  stream={activeStream}
                  socket={socket}
                  roomId={currentRoomId}
                  roomName={activeRoomName}
                  onFinishRound={handleFinishRound}
                  finishRoundTrigger={finishRoundTrigger}
                  onFullscreenChange={setIsVideoFullscreen}
                  sniperEnabled={isAiLabUnlocked && effectiveSplitLayout !== 'single' && sniperEnabled}
                  onToggleSniper={isAiLabUnlocked ? () => {
                    if (splitLayout === 'single') {
                      setSplitLayout('60-40');
                      setSniperEnabled(true);
                    } else {
                      setSniperEnabled((v) => !v);
                    }
                  } : undefined}
                  aiBusy={aiLoading}
                  onAiCapture={isAiLabUnlocked ? handleAiCapture : undefined}
                  isSplitView={effectiveSplitLayout !== 'single'}
                  liveCards={liveCards}
                  roundResult={roundResult}
                  voiceMicStatus={voiceMicStatus}
                  tingEnabled={tingEnabled}
                  tingNeedsUnlock={tingNeedsUnlock}
                  onToggleTing={handleToggleTing}
                />
                {!isVideoFullscreen && (
                  <div className="mt-2.5">
                    <LiveTop3Overlay
                      variant="bar"
                      liveCards={liveCards}
                      roundResult={roundResult}
                      voiceMicStatus={voiceMicStatus}
                      appInputConnected={appInputConnected}
                      tingEnabled={tingEnabled}
                      tingNeedsUnlock={tingNeedsUnlock}
                      onToggleTing={handleToggleTing}
                      onUndoCard={() => {
                        const targetRoom = currentRoomIdRef.current || currentRoomId;
                        if (socket) {
                          socket.emit('live_remote_card', { action: 'DELETE', roomId: targetRoom, source: 'WEB' });
                        }
                      }}
                      onResetRound={() => {
                        const targetRoom = currentRoomIdRef.current || currentRoomId;
                        if (socket) {
                          socket.emit('live_remote_card', { action: 'CLEAR', roomId: targetRoom, source: 'WEB' });
                        }
                      }}
                      onClearResult={() => {
                        const targetRoom = currentRoomIdRef.current || currentRoomId;
                        setRoundResult(null);
                        if (socket) {
                          socket.emit('live_round_result_clear', { roomId: targetRoom });
                        }
                      }}
                    />
                  </div>
                )}
              </div>

              {isAiLabUnlocked && effectiveSplitLayout !== 'single' && !isVideoFullscreen && (
                <div
                  className={
                    effectiveSplitLayout === '50-50'
                      ? 'lg:col-span-6 min-w-0'
                      : 'lg:col-span-5 xl:col-span-5 min-w-0'
                  }
                >
                  <CardVisionPanel
                    aiStatus={aiStatus}
                    aiLoading={aiLoading}
                    pendingAiCount={pendingAiCount}
                    aiError={aiError}
                    aiQuality={aiQuality}
                    setAiQuality={handleSetAiQuality}
                    aiEngine={aiEngine}
                    setAiEngine={handleSetAiEngine}
                    onSaveGeminiKey={handleSaveGeminiKey}
                    autoSendToApp={autoSendToApp}
                    setAutoSendToApp={handleSetAutoSendToApp}
                    sniperEnabled={sniperEnabled}
                    onToggleSniper={() => setSniperEnabled((v) => !v)}
                    activeSnapshotFrames={activeSnapshotFrames}
                    activeTimestamps={activeTimestamps}
                    activeFilmstrip={activeFilmstrip}
                    activeCaptureMeta={activeCaptureMeta}
                    activeResult={activeAiResult}
                    roundItems={roundItems}
                    selectedRoundItemId={selectedRoundItemId}
                    onSelectRoundItem={handleSelectRoundItem}
                    onCorrectCard={handleCorrectCard}
                    onRedetectFrame={handleRedetectFrame}
                    onRemoveRoundItem={handleRemoveRoundItem}
                    onUndoLastCard={handleUndoLastCard}
                    onAddHiddenCard={handleAddHiddenCard}
                    onAddDetectedCard={handleAddDetectedCard}
                    onResendAllToApp={handleResendAllToApp}
                    onClearRound={handleClearRound}
                    onManualUploadCapture={handleAiCapture}
                    onRefreshStatus={() => fetchAiStatus(true)}
                    roomName={activeRoomName}
                  />
                </div>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
};

export default App;
