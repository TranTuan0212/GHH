import React, { useState, useRef, useEffect } from 'react';
import {
  Brain,
  Crosshair,
  Upload,
  CheckCircle2,
  AlertTriangle,
  Sparkles,
  Zap,
  Send,
  Trash2,
  RotateCcw,
  Edit3,
  X,
  Copy,
  Check,
  RefreshCw,
  HelpCircle,
  Layers,
  KeyRound,
  Cpu
} from 'lucide-react';
import {
  AiEngineMode,
  AiStatusInfo,
  AiDetectResponse,
  AiDetectedCard,
  AiRoundItem,
  AiCapturePayload,
  AiCaptureMeta,
  AiFilmstripFrame
} from '../types';

interface CardVisionPanelProps {
  aiStatus: AiStatusInfo | null;
  aiLoading: boolean;
  pendingAiCount?: number;
  aiError: string | null;
  aiQuality: 'ultra' | 'fast';
  setAiQuality: (q: 'ultra' | 'fast') => void;
  aiEngine?: AiEngineMode;
  setAiEngine?: (e: AiEngineMode) => void;
  onSaveGeminiKey?: (apiKey: string) => Promise<{ ok: boolean; error?: string }>;
  autoSendToApp: boolean;
  setAutoSendToApp: (v: boolean) => void;
  sniperEnabled: boolean;
  onToggleSniper: () => void;
  activeSnapshotFrames: string[];
  activeTimestamps: number[];
  activeFilmstrip?: AiFilmstripFrame[];
  activeCaptureMeta?: AiCaptureMeta | null;
  activeResult: AiDetectResponse | null;
  roundItems: AiRoundItem[];
  selectedRoundItemId: string | null;
  onSelectRoundItem: (item: AiRoundItem) => void;
  onCorrectCard: (itemId: string, newRank: string, newSuit: 'S' | 'C' | 'D' | 'H') => void;
  onRedetectFrame?: (frameSrc: string, itemId?: string) => void;
  onRemoveRoundItem: (itemId: string) => void;
  onUndoLastCard: () => void;
  onAddHiddenCard: () => void;
  onAddDetectedCard: (card: AiDetectedCard) => void;
  onResendAllToApp: () => void;
  onClearRound: () => void;
  onManualUploadCapture: (payload: AiCapturePayload) => void;
  onRefreshStatus: () => void;
  roomName?: string;
}

const RANKS: Array<{ rank: string; remote: string; vn: string }> = [
  { rank: 'A', remote: '1', vn: 'Át' },
  { rank: '2', remote: '2', vn: 'Hai' },
  { rank: '3', remote: '3', vn: 'Ba' },
  { rank: '4', remote: '4', vn: 'Bốn' },
  { rank: '5', remote: '5', vn: 'Năm' },
  { rank: '6', remote: '6', vn: 'Sáu' },
  { rank: '7', remote: '7', vn: 'Bảy' },
  { rank: '8', remote: '8', vn: 'Tám' },
  { rank: '9', remote: '9', vn: 'Chín' },
  { rank: '10', remote: '10', vn: 'Mười' },
  { rank: 'J', remote: '11', vn: 'Bồi' },
  { rank: 'Q', remote: '12', vn: 'Đầm' },
  { rank: 'K', remote: '13', vn: 'Già' }
];

const SUITS: Array<{ suit: 'S' | 'C' | 'D' | 'H'; symbol: string; color: 'black' | 'red'; label: string }> = [
  { suit: 'S', symbol: '♠', color: 'black', label: 'Bích' },
  { suit: 'C', symbol: '♣', color: 'black', label: 'Chuồn' },
  { suit: 'D', symbol: '♦', color: 'red', label: 'Rô' },
  { suit: 'H', symbol: '♥', color: 'red', label: 'Cơ' }
];

export const CardVisionPanel: React.FC<CardVisionPanelProps> = ({
  aiStatus,
  aiLoading,
  pendingAiCount = 0,
  aiError,
  aiQuality,
  setAiQuality,
  aiEngine = 'local',
  setAiEngine,
  onSaveGeminiKey,
  autoSendToApp,
  setAutoSendToApp,
  sniperEnabled,
  onToggleSniper,
  activeSnapshotFrames,
  activeTimestamps,
  activeFilmstrip = [],
  activeCaptureMeta,
  activeResult,
  roundItems,
  selectedRoundItemId,
  onSelectRoundItem,
  onCorrectCard,
  onRedetectFrame,
  onRemoveRoundItem,
  onUndoLastCard,
  onAddHiddenCard,
  onAddDetectedCard,
  onResendAllToApp,
  onClearRound,
  onManualUploadCapture,
  onRefreshStatus,
  roomName
}) => {
  const [selectedFrameIdx, setSelectedFrameIdx] = useState<number | null>(null);
  const [selectedFilmstripIdx, setSelectedFilmstripIdx] = useState<number | null>(null);
  const [isEditingCard, setIsEditingCard] = useState<boolean>(false);
  const [editSuit, setEditSuit] = useState<'S' | 'C' | 'D' | 'H'>('H');
  const [copiedCmd, setCopiedCmd] = useState<boolean>(false);
  const [showGeminiKeyBox, setShowGeminiKeyBox] = useState<boolean>(false);
  const [geminiKeyInput, setGeminiKeyInput] = useState<string>('');
  const [geminiKeySaving, setGeminiKeySaving] = useState<boolean>(false);
  const [geminiKeyMsg, setGeminiKeyMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const galleryScrollRef = useRef<HTMLDivElement | null>(null);

  const geminiConfigured = Boolean(aiStatus?.gemini?.configured);
  const isGeminiMode = aiEngine === 'gemini-lite' || aiEngine === 'gemini-flash';
  const isHybridMode = aiEngine === 'hybrid';

  const handleSelectEngine = (next: AiEngineMode) => {
    if (setAiEngine) setAiEngine(next);
    if ((next === 'gemini-lite' || next === 'gemini-flash' || next === 'hybrid') && !geminiConfigured) {
      setShowGeminiKeyBox(true);
    }
  };

  const handleSaveKeySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onSaveGeminiKey || geminiKeySaving) return;
    setGeminiKeySaving(true);
    setGeminiKeyMsg(null);
    const res = await onSaveGeminiKey(geminiKeyInput);
    setGeminiKeySaving(false);
    if (res.ok) {
      setGeminiKeyInput('');
      setGeminiKeyMsg({
        ok: true,
        text: geminiKeyInput.trim() ? 'Đã lưu Gemini API Key an toàn trên Server!' : 'Đã xóa Gemini API Key.'
      });
      setTimeout(() => {
        setShowGeminiKeyBox(false);
        setGeminiKeyMsg(null);
      }, 1200);
    } else {
      setGeminiKeyMsg({ ok: false, text: res.error || 'Lỗi lưu key.' });
    }
  };

  useEffect(() => {
    setSelectedFrameIdx(null);
    setSelectedFilmstripIdx(null);
    setIsEditingCard(false);
  }, [selectedRoundItemId]);

  // Tự động cuộn lưới ảnh xuống lá mới nhất mỗi khi chụp thêm
  useEffect(() => {
    const el = galleryScrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [roundItems.length]);

  const effectiveFrameIdx =
    selectedFrameIdx !== null && selectedFrameIdx < activeSnapshotFrames.length
      ? selectedFrameIdx
      : (activeResult?.bestFrameIndex ?? (activeSnapshotFrames.length === 3 ? 1 : 0));

  const viewingFilmstripFrame =
    selectedFilmstripIdx !== null && selectedFilmstripIdx < activeFilmstrip.length
      ? activeFilmstrip[selectedFilmstripIdx]
      : null;

  const currentImgSrc = viewingFilmstripFrame
    ? viewingFilmstripFrame.src
    : (activeSnapshotFrames[effectiveFrameIdx] || activeSnapshotFrames[0] || null);
  const maxSharpness = activeCaptureMeta?.sharpnessScores && activeCaptureMeta.sharpnessScores.length > 0
    ? Math.max(...activeCaptureMeta.sharpnessScores)
    : null;
  const isLowFocusSharpness = maxSharpness !== null && maxSharpness < 14;
  const detectedCards = activeResult?.cards || [];
  const primaryCard = activeResult?.primaryCard || detectedCards[0] || null;

  const selectedRoundItem =
    roundItems.find((r) => r.id === selectedRoundItemId) ||
    roundItems[roundItems.length - 1] ||
    null;
  const selectedSlotNumber = selectedRoundItem
    ? roundItems.findIndex((r) => r.id === selectedRoundItem.id) + 1
    : 0;

  const handleUploadFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setSelectedFrameIdx(null);
        onManualUploadCapture({
          frames: [reader.result],
          timestamps: [0],
          mode: 'sniper',
          autoRotate: true,
          capturedAt: Date.now()
        });
      }
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handleCopySetup = () => {
    if (!aiStatus?.setupCommand) return;
    navigator.clipboard.writeText(aiStatus.setupCommand).catch(() => {});
    setCopiedCmd(true);
    setTimeout(() => setCopiedCmd(false), 2000);
  };

  const modelCount = aiStatus?.loadedModels?.length || (aiStatus?.ready ? (3 - (aiStatus.missingModels?.length || 0)) : 0);

  return (
    <div className="glass-panel rounded-2xl border border-emerald-500/25 shadow-2xl flex flex-col overflow-hidden h-full">
      {/* Header Bar */}
      <div className="px-3 py-2 bg-slate-900/90 border-b border-white/10 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-gradient-to-tr from-emerald-600 to-cyan-500 flex items-center justify-center text-white shadow shadow-emerald-500/30 flex-shrink-0">
            <Brain className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 flex-wrap">
              <h2 className="text-xs sm:text-sm font-black text-white tracking-tight truncate">
                AI Nhận Diện Đa Trọng Số
              </h2>
              {isHybridMode ? (
                <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-mono font-bold border ${
                  geminiConfigured
                    ? 'bg-cyan-500/20 border-cyan-400/50 text-cyan-200'
                    : 'bg-amber-500/20 border-amber-400/50 text-amber-300'
                }`}>
                  <span className={`w-1.5 h-1.5 rounded-full ${geminiConfigured ? 'bg-cyan-400 animate-pulse' : 'bg-amber-400'}`} />
                  {geminiConfigured ? 'Lai: Local + Gemini Chuẩn' : 'Lai (thiếu Key Gemini)'}
                </span>
              ) : isGeminiMode ? (
                <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-mono font-bold border ${
                  geminiConfigured
                    ? 'bg-violet-500/20 border-violet-400/50 text-violet-200'
                    : 'bg-amber-500/20 border-amber-400/50 text-amber-300'
                }`}>
                  <span className={`w-1.5 h-1.5 rounded-full ${geminiConfigured ? 'bg-violet-400 animate-pulse' : 'bg-amber-400'}`} />
                  {geminiConfigured
                    ? (aiEngine === 'gemini-lite' ? 'Gemini 2.5 • Nhanh' : 'Gemini 2.5 • Chuẩn')
                    : 'Chưa cài Key Gemini'}
                </span>
              ) : aiStatus?.ready ? (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-mono font-bold">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  {modelCount} AI • {aiStatus.totalParamsM.toFixed(1)}M
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/40 text-amber-300 text-[10px] font-mono font-bold">
                  <AlertTriangle className="w-3 h-3" />
                  Chưa nạp AI
                </span>
              )}
              {pendingAiCount > 0 && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-cyan-500/20 border border-cyan-400/50 text-cyan-200 text-[10px] font-mono font-bold animate-pulse">
                  ⏳ Đang đọc {pendingAiCount}
                </span>
              )}
            </div>
            <p className="text-[10px] text-slate-400 truncate">
              {isHybridMode
                ? `Local YOLO đọc tức thì + tự cứu bài mờ bằng Gemini 2.5 Chuẩn (tiết kiệm quota 429) • Room ${roomName || 'Live'}`
                : isGeminiMode
                  ? (aiEngine === 'gemini-lite'
                      ? `Gemini 2.5 Nhanh (0-Think + kiểm tra chất/số, ảnh gốc 720px) • Room ${roomName || 'Live'}`
                      : `Gemini 2.5 Chuẩn (Think-128 đếm chấm 6-10 & phân biệt ♣/♠, ♦/♥) • Room ${roomName || 'Live'}`)
                  : `YOLOv8l + LGD3 + LGD4 • VPS ${aiStatus?.cpuCores || 8}C • Room ${roomName || 'Live'}`}
            </p>
          </div>
        </div>

        {/* Engine Switcher (Lai / G-Nhanh / G-Chuẩn / Local) + Key + Upload */}
        <div className="flex flex-wrap items-center gap-1.5">
          {setAiEngine && (
            <div className="inline-flex items-center bg-slate-950/85 border border-white/10 rounded-lg p-0.5 text-[10px] font-bold">
              <button
                type="button"
                onClick={() => handleSelectEngine('hybrid')}
                className={`px-2 py-1 rounded-md flex items-center gap-1 transition-all ${
                  aiEngine === 'hybrid'
                    ? 'bg-gradient-to-r from-cyan-600 to-emerald-600 text-white shadow'
                    : 'text-slate-400 hover:text-white'
                }`}
                title="Chế độ Lai (Khuyên dùng): Chạy Local 3-AI YOLO trước (~0.5s, miễn phí), chỉ gọi Gemini 2.5 Chuẩn cứu khi ảnh mờ hoặc chưa chắc — chính xác cao nhất và tránh giới hạn 429!"
              >
                <Layers className="w-3 h-3" />
                <span>Lai</span>
              </button>
              <button
                type="button"
                onClick={() => handleSelectEngine('gemini-lite')}
                className={`px-2 py-1 rounded-md flex items-center gap-1 transition-all ${
                  aiEngine === 'gemini-lite'
                    ? 'bg-gradient-to-r from-violet-600 to-indigo-600 text-white shadow'
                    : 'text-slate-400 hover:text-white'
                }`}
                title="Gemini 2.5 Nhanh (0-Think + kiểm tra trực quan): Tức thì ~1.0-1.4s, giữ nguyên ảnh gốc 720px, không bịa bài khi trống"
              >
                <Zap className="w-3 h-3" />
                <span>G-Nhanh</span>
              </button>
              <button
                type="button"
                onClick={() => handleSelectEngine('gemini-flash')}
                className={`px-2 py-1 rounded-md flex items-center gap-1 transition-all ${
                  aiEngine === 'gemini-flash'
                    ? 'bg-gradient-to-r from-fuchsia-600 to-violet-600 text-white shadow'
                    : 'text-slate-400 hover:text-white'
                }`}
                title="Gemini 2.5 Chuẩn (Think-128): Suy nghĩ siêu ngắn (~1.5-2.2s) để đếm chấm 6/7/8/9/10 và phân biệt ♣/♠, ♦/♥ cực chuẩn"
              >
                <Sparkles className="w-3 h-3" />
                <span>G-Chuẩn</span>
              </button>
              <button
                type="button"
                onClick={() => handleSelectEngine('local')}
                className={`px-2 py-1 rounded-md flex items-center gap-1 transition-all ${
                  aiEngine === 'local'
                    ? 'bg-emerald-600 text-white shadow'
                    : 'text-slate-400 hover:text-white'
                }`}
                title="Chạy bộ 3 AI YOLO trực tiếp trên CPU VPS (miễn phí, không cần API Key)"
              >
                <Cpu className="w-3 h-3" />
                <span>Local</span>
              </button>
            </div>
          )}

          {(aiEngine === 'local' || aiEngine === 'hybrid') && (
            <button
              type="button"
              onClick={() => setAiQuality(aiQuality === 'ultra' ? 'fast' : 'ultra')}
              className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-emerald-300 border border-emerald-500/35 text-[10px] font-bold transition-all"
              title="Đổi chế độ Local YOLO: 3 AI Chuẩn / 2 AI Nhanh"
            >
              {aiQuality === 'ultra' ? '3 AI' : '2 AI'}
            </button>
          )}

          {onSaveGeminiKey && (
            <button
              type="button"
              onClick={() => {
                setShowGeminiKeyBox((v) => !v);
                setGeminiKeyMsg(null);
              }}
              className={`px-2 py-1 rounded-lg border text-[10px] font-bold flex items-center gap-1 transition-all active:scale-95 ${
                geminiConfigured
                  ? 'bg-violet-500/20 hover:bg-violet-500/30 text-violet-200 border-violet-400/40'
                  : 'bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border-amber-400/50 animate-pulse'
              }`}
              title={geminiConfigured ? `Gemini Key đã cài (${aiStatus?.gemini?.maskedKey}) — Bấm để đổi/xóa` : 'Nhập Gemini API Key từ Google AI Studio'}
            >
              <KeyRound className="w-3 h-3" />
              <span>{geminiConfigured ? 'Key OK' : 'Cài Key'}</span>
            </button>
          )}

          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            onChange={handleUploadFile}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-white/10 text-[10px] font-bold flex items-center gap-1 transition-all active:scale-95"
            title="Tải ảnh lá bài từ máy lên để kiểm thử AI"
          >
            <Upload className="w-3 h-3 text-cyan-400" />
            <span className="hidden sm:inline">Thử ảnh</span>
          </button>
        </div>
      </div>

      {/* Inline Gemini API Key Configuration Bar (stored safely in server/data/ai_config.json) */}
      {showGeminiKeyBox && onSaveGeminiKey && (
        <form
          onSubmit={handleSaveKeySubmit}
          className="mx-2.5 mt-2 p-2.5 rounded-xl bg-violet-950/50 border border-violet-400/40 text-[11px] space-y-1.5"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-bold text-violet-200">
              <KeyRound className="w-3.5 h-3.5 text-violet-300" />
              <span>Cài đặt Gemini API Key (dùng cho Lai / G-Nhanh / G-Chuẩn)</span>
            </div>
            <button
              type="button"
              onClick={() => setShowGeminiKeyBox(false)}
              className="text-slate-400 hover:text-white"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          {geminiConfigured && (
            <div className="text-[10px] text-emerald-300 font-mono flex items-center justify-between gap-2">
              <span>Đang dùng: <strong>{aiStatus?.gemini?.maskedKey}</strong> ({aiStatus?.gemini?.source === 'env' ? 'ENV' : 'Server Data'})</span>
              <button
                type="button"
                disabled={geminiKeySaving}
                onClick={async () => {
                  setGeminiKeySaving(true);
                  await onSaveGeminiKey('');
                  setGeminiKeySaving(false);
                  setGeminiKeyMsg({ ok: true, text: 'Đã xóa key.' });
                }}
                className="px-1.5 py-0.5 rounded bg-red-600/30 hover:bg-red-600/50 text-red-200 text-[9px] font-bold"
              >
                Xóa key
              </button>
            </div>
          )}
          <div className="flex items-center gap-1.5">
            <input
              type="password"
              value={geminiKeyInput}
              onChange={(e) => setGeminiKeyInput(e.target.value)}
              placeholder="Dán API Key (AIza... hoặc AQ...) từ aistudio.google.com/apikey"
              className="flex-1 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-white/15 text-white font-mono text-[11px] focus:outline-none focus:border-violet-400"
              autoComplete="off"
            />
            <button
              type="submit"
              disabled={geminiKeySaving || geminiKeyInput.trim().length < 20}
              className="px-3 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-500 disabled:opacity-45 text-white font-black text-[11px] transition-all"
            >
              {geminiKeySaving ? 'Đang lưu...' : 'Lưu Key'}
            </button>
          </div>
          {geminiKeyMsg && (
            <div className={`text-[10px] font-bold ${geminiKeyMsg.ok ? 'text-emerald-300' : 'text-red-300'}`}>
              {geminiKeyMsg.text}
            </div>
          )}
        </form>
      )}

      {/* Setup Warning Banner if VPS hasn't run 1-time npm install / model setup (only when Local YOLO is active) */}
      {!isGeminiMode && aiStatus && (!aiStatus.ready || aiStatus.missingModels.length > 0) && (
        <div className="mx-3 mt-2.5 p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/35 text-[11px] space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-bold text-amber-300">
              <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" />
              <span>
                {!aiStatus.ready
                  ? 'Server chưa cài thư viện/model AI (cần chạy lệnh 1 lần trên VPS)'
                  : `Đang thiếu ${aiStatus.missingModels.length} model phụ (${aiStatus.missingModels.join(', ')})`}
              </span>
            </div>
            <button
              type="button"
              onClick={onRefreshStatus}
              className="p-1 rounded bg-amber-500/20 hover:bg-amber-500/30 text-amber-200"
              title="Kiểm tra lại trạng thái AI"
            >
              <RefreshCw className="w-3 h-3" />
            </button>
          </div>
          <div className="flex items-center gap-1.5 bg-slate-950/90 px-2 py-1.5 rounded-lg border border-white/10">
            <code className="text-[10px] text-emerald-300 font-mono truncate flex-1 select-all">
              {aiStatus.setupCommand}
            </code>
            <button
              type="button"
              onClick={handleCopySetup}
              className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-white text-[10px] font-bold flex items-center gap-1 flex-shrink-0"
            >
              {copiedCmd ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
              <span>{copiedCmd ? 'Đã chép' : 'Chép'}</span>
            </button>
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <div className="p-2.5 flex-1 flex flex-col gap-2 overflow-y-auto">
        {/* 1. DANH SÁCH ĐẦY ĐỦ 100% ẢNH ĐÃ CHỤP THEO THỨ TỰ (#1, #2, #3...) — ĐƯA LÊN NGAY ĐẦU KHÔNG CẦN CUỘN! */}
        <div className="rounded-xl bg-slate-900/95 border border-indigo-500/35 p-2 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-[11px] font-black text-indigo-300 uppercase tracking-wide">
                Ảnh Đã Chụp Theo Thứ Tự
              </span>
              <span className="px-1.5 py-0.2 rounded-full bg-indigo-500/25 text-indigo-100 font-mono text-[10px] font-black">
                {roundItems.length} ảnh
              </span>
              {roundItems.some((it) => it.status === 'unrecognized') && (
                <span className="px-1.5 py-0.2 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40 font-mono text-[9px] font-bold">
                  {roundItems.filter((it) => it.status === 'unrecognized').length} trống
                </span>
              )}
            </div>

            <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={autoSendToApp}
                onChange={(e) => setAutoSendToApp(e.target.checked)}
                className="rounded border-emerald-500/50 bg-slate-800 text-emerald-500 focus:ring-emerald-500"
              />
              <span className="text-[10px] font-bold text-emerald-300">
                ⚡ Tự gửi App
              </span>
            </label>
          </div>

          {/* Lưới ảnh rõ mặt bài #1, #2, #3... (thấy ngay tới 12–15 lá cùng lúc, tự cuộn theo lá mới nhất!) */}
          <div
            ref={galleryScrollRef}
            className="grid grid-cols-4 sm:grid-cols-5 gap-1.5 max-h-56 overflow-y-auto p-1.5 rounded-lg bg-slate-950/90 border border-white/10"
          >
            {roundItems.map((item, idx) => {
              const isSelected = item.id === selectedRoundItem?.id;
              const thumbSrc = item.snapshotFrames[item.bestFrameIndex] || item.snapshotFrames[0] || null;
              const isEmpty = item.status === 'unrecognized';
              const isScan = item.status === 'scanning';
              return (
                <div
                  key={item.id}
                  onClick={() => {
                    setSelectedFrameIdx(null);
                    setSelectedFilmstripIdx(null);
                    setIsEditingCard(false);
                    onSelectRoundItem(item);
                  }}
                  className={`relative rounded-lg overflow-hidden border cursor-pointer transition-all flex flex-col ${
                    isSelected
                      ? 'border-indigo-400 ring-2 ring-indigo-400/70 bg-indigo-950/40'
                      : isEmpty
                        ? 'border-amber-500/70 border-dashed bg-amber-950/25 hover:border-amber-400'
                        : isScan
                          ? 'border-cyan-400/70 bg-cyan-950/25 animate-pulse'
                          : 'border-white/15 bg-slate-900 hover:border-white/40'
                  }`}
                  title={`#${idx + 1}: ${isEmpty ? 'Trống (AI chưa đọc ra — bấm để soi hoặc chọn số)' : item.vietnameseName}`}
                >
                  <div className="relative w-full h-14 bg-black flex items-center justify-center overflow-hidden">
                    {thumbSrc ? (
                      <img src={thumbSrc} alt={`#${idx + 1}`} className="w-full h-full object-contain bg-black" />
                    ) : (
                      <span className="text-lg font-black text-amber-300">
                        {item.status === 'hidden' ? '?' : '—'}
                      </span>
                    )}
                    <span className="absolute top-0.5 left-0.5 px-1 rounded bg-black/85 text-[9px] font-mono font-black text-white">
                      #{idx + 1}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onRemoveRoundItem(item.id);
                      }}
                      className="absolute top-0.5 right-0.5 w-4 h-4 rounded bg-black/75 hover:bg-red-600 text-slate-300 hover:text-white flex items-center justify-center transition-colors"
                      title="Xóa ảnh này"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </div>

                  <div className={`px-1 py-0.5 text-center font-mono text-xs font-black truncate ${
                    isEmpty
                      ? 'bg-amber-500/25 text-amber-300'
                      : isScan
                        ? 'bg-cyan-500/25 text-cyan-200'
                        : 'bg-slate-950'
                  }`}>
                    {isScan ? (
                      <span className="text-[9px]">⏳ Đọc...</span>
                    ) : isEmpty ? (
                      <span className="text-[10px]">Trống</span>
                    ) : (
                      <span
                        className={
                          item.suitColor === 'red'
                            ? 'text-rose-400'
                            : item.suitColor === 'hidden'
                              ? 'text-amber-300'
                              : 'text-white'
                        }
                      >
                        {item.displayShort}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}

            {/* Ô chờ lá tiếp theo */}
            <div className="rounded-lg border border-dashed border-emerald-500/40 bg-emerald-950/15 flex flex-col items-center justify-center min-h-[76px] text-emerald-400/80 text-[10px] font-mono p-1 text-center">
              <span>🎯</span>
              <span>#{roundItems.length + 1}</span>
            </div>
          </div>

          {/* 3 nút thao tác ván ngay dưới lưới ảnh */}
          <div className="grid grid-cols-3 gap-1.5">
            <button
              type="button"
              onClick={onAddHiddenCard}
              className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-amber-600/25 text-amber-300 border border-amber-500/30 text-[11px] font-bold flex items-center justify-center gap-1 transition-all active:scale-95"
              title="Thêm 1 lá bài úp/ẩn (giá trị 0) và bắn về App"
            >
              <HelpCircle className="w-3.5 h-3.5" />
              <span>Bài ẩn (0)</span>
            </button>

            <button
              type="button"
              onClick={onResendAllToApp}
              disabled={roundItems.length === 0}
              className="px-2 py-1 rounded-lg bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 disabled:opacity-40 text-white text-[11px] font-black flex items-center justify-center gap-1 shadow shadow-emerald-600/25 transition-all active:scale-95"
              title="Xóa cũ và gửi đồng bộ toàn bộ danh sách bài này sang App Nhập"
            >
              <Send className="w-3.5 h-3.5" />
              <span>Gửi toàn bộ</span>
            </button>

            <button
              type="button"
              onClick={onClearRound}
              disabled={roundItems.length === 0}
              className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-red-600/30 disabled:opacity-40 text-slate-300 hover:text-red-300 border border-white/10 text-[11px] font-bold flex items-center justify-center gap-1 transition-all active:scale-95"
              title="Xóa toàn bộ bài & ảnh đã chụp trong ván này khỏi RAM"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Ván mới</span>
            </button>
          </div>
        </div>

        {/* 2. Khung Phóng To Chi Tiết Ảnh Đang Chọn (gọn đẹp để cùng nằm gọn 1 màn hình với danh sách ở trên) */}
        <div className="relative rounded-xl overflow-hidden bg-slate-950 border border-white/10 aspect-[16/9] max-h-[245px] flex items-center justify-center">
          {currentImgSrc ? (
            <>
              <div className="relative inline-flex max-w-full max-h-full items-center justify-center">
                <img
                  src={currentImgSrc}
                  alt="ROI Snapshot"
                  style={{ imageRendering: '-webkit-optimize-contrast' }}
                  className="max-w-full max-h-[243px] w-auto h-auto block select-none"
                />
                {/* Crisp SVG Bounding Box Overlay bám đúng viền ảnh đã cắt (không tràn ra viền đen!) */}
                {detectedCards.length > 0 && !viewingFilmstripFrame && effectiveFrameIdx === (activeResult?.bestFrameIndex ?? 0) && (
                  <svg
                    className="absolute inset-0 w-full h-full pointer-events-none"
                    viewBox="0 0 100 100"
                    preserveAspectRatio="none"
                  >
                    {detectedCards.map((card, idx) => {
                      const x = card.box.x1 * 100;
                      const y = card.box.y1 * 100;
                      const w = Math.max(2, (card.box.x2 - card.box.x1) * 100);
                      const h = Math.max(2, (card.box.y2 - card.box.y1) * 100);
                      const stroke =
                        card.votes >= 3 ? '#10b981' : card.votes === 2 ? '#f59e0b' : '#38bdf8';
                      return (
                        <g key={`${card.code}-${idx}`}>
                          <rect
                            x={x}
                            y={y}
                            width={w}
                            height={h}
                            fill={card.votes >= 3 ? 'rgba(16,185,129,0.12)' : 'rgba(245,158,11,0.12)'}
                            stroke={stroke}
                            strokeWidth="0.9"
                            rx="1.2"
                          />
                        </g>
                      );
                    })}
                  </svg>
                )}
              </div>

              {/* Corner Badges over Snapshot */}
              <div className="absolute top-2 left-2 flex flex-wrap items-center gap-1 max-w-[78%]">
                <span className="px-2 py-0.5 rounded-md bg-black/80 backdrop-blur text-[10px] font-mono font-bold text-emerald-300 border border-emerald-500/40">
                  {activeCaptureMeta?.sourceType === 'HLS'
                    ? `HLS GỐC ${activeCaptureMeta.videoWidth}×${activeCaptureMeta.videoHeight}`
                    : activeCaptureMeta?.sourceType === 'WEBRTC'
                      ? `LIVE ${activeCaptureMeta.videoWidth}×${activeCaptureMeta.videoHeight}`
                      : (activeResult?.mode === 'full' ? '📷 TOÀN MÀN' : '🎯 ZOOM ROI')}
                </span>
                {activeCaptureMeta?.cropWidth && activeCaptureMeta?.cropHeight && (
                  <span className="px-1.5 py-0.5 rounded-md bg-black/80 backdrop-blur text-[10px] font-mono text-slate-300 border border-white/15">
                    {activeCaptureMeta.cropWidth}×{activeCaptureMeta.cropHeight}px
                  </span>
                )}
                {activeCaptureMeta?.scannedFrames && activeCaptureMeta.scannedFrames > 3 && (
                  <span className="px-1.5 py-0.5 rounded-md bg-cyan-950/90 backdrop-blur text-[10px] font-mono font-bold text-cyan-300 border border-cyan-500/40">
                    Quét {activeCaptureMeta.scannedFrames}F ➔ Top {activeSnapshotFrames.length} nét
                  </span>
                )}
                {typeof activeCaptureMeta?.reactionOffsetMs === 'number' && activeCaptureMeta.reactionOffsetMs > 0 && (
                  <span className="px-1.5 py-0.5 rounded-md bg-violet-950/90 backdrop-blur text-[10px] font-mono font-bold text-violet-300 border border-violet-500/40">
                    ⚡ Bù -{activeCaptureMeta.reactionOffsetMs}ms
                  </span>
                )}
                {isLowFocusSharpness && (
                  <span className="px-1.5 py-0.5 rounded-md bg-amber-950/90 backdrop-blur text-[10px] font-bold text-amber-300 border border-amber-500/50">
                    ⚠️ Mờ lấy nét camera
                  </span>
                )}
              </div>

              {activeResult && (
                <div className="absolute top-2 right-2 px-2 py-0.5 rounded-md bg-black/80 backdrop-blur text-[10px] font-mono font-bold text-cyan-300 border border-cyan-500/40">
                  {activeResult.elapsedMs}ms
                </div>
              )}

              {/* Bottom Overlay: Primary Card + Nút Đọc Lại Khung Này */}
              {!aiLoading && (
                <div className="absolute bottom-2 left-2 right-2 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 pointer-events-none">
                    {primaryCard && !viewingFilmstripFrame && (
                      <div className="px-2.5 py-1 rounded-lg bg-black/85 backdrop-blur border border-emerald-400/50 flex items-center gap-2 shadow-xl">
                        <span
                          className={`text-sm font-black font-mono ${
                            primaryCard.suitColor === 'red' ? 'text-rose-400' : 'text-white'
                          }`}
                        >
                          {primaryCard.displayShort}
                        </span>
                        <span className="text-[11px] font-bold text-emerald-300">
                          {Math.round(primaryCard.confidence * 100)}%
                        </span>
                        <span className="text-[10px] px-1.5 py-0.2 rounded bg-emerald-500/20 text-emerald-200 font-mono">
                          {primaryCard.modelNames?.[0]?.startsWith('Gemini')
                            ? primaryCard.modelNames[0]
                            : `${primaryCard.votes}/${primaryCard.totalModels} AI`}
                        </span>
                        {activeResult?.passesRun?.some((p) => p.includes('FALLBACK:')) && (
                          <span className="text-[9px] px-1.5 py-0.2 rounded bg-amber-500/25 text-amber-200 border border-amber-400/40 font-mono">
                            Dự phòng Lite
                          </span>
                        )}
                      </div>
                    )}
                    {viewingFilmstripFrame && (
                      <span className="px-2 py-1 rounded-lg bg-cyan-950/90 border border-cyan-400/50 text-cyan-200 text-[10px] font-mono font-bold shadow">
                        Đang soi mốc {viewingFilmstripFrame.tsMs === 0 ? 'T=0ms' : `T${viewingFilmstripFrame.tsMs > 0 ? '+' : ''}${viewingFilmstripFrame.tsMs}ms`} (Nét {Math.round(viewingFilmstripFrame.sharpness)})
                      </span>
                    )}
                    {detectedCards.length > 1 && !viewingFilmstripFrame && (
                      <span className="px-2 py-1 rounded-lg bg-indigo-600/90 text-white text-[10px] font-bold shadow">
                        +{detectedCards.length - 1} lá khác
                      </span>
                    )}
                  </div>

                  {onRedetectFrame && currentImgSrc && (
                    <button
                      type="button"
                      onClick={() => {
                        onRedetectFrame(currentImgSrc, selectedRoundItem?.id);
                        setSelectedFilmstripIdx(null);
                      }}
                      className="px-2.5 py-1 rounded-lg bg-indigo-600/95 hover:bg-indigo-500 text-white border border-indigo-300/60 text-[10px] font-black flex items-center gap-1 shadow-xl transition-all active:scale-95"
                      title="Gửi riêng khung ảnh đang hiển thị này cho 3 AI nhận diện lại vào đúng ô hiện tại"
                    >
                      <RefreshCw className="w-3 h-3" />
                      <span>Đọc khung này</span>
                    </button>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="p-4 text-center space-y-2.5 max-w-xs">
              <div className="w-11 h-11 mx-auto rounded-2xl bg-emerald-500/15 border border-emerald-500/35 flex items-center justify-center text-emerald-400">
                <Crosshair className="w-5 h-5" />
              </div>
              <div className="text-xs font-bold text-slate-200">
                Sẵn sàng săn lá bài theo con chuột
              </div>
              <div className="text-[11px] text-slate-400 leading-relaxed space-y-1">
                <div>1. Bật <strong className="text-emerald-300">🎯 ROI Bám Chuột</strong> bên video</div>
                <div>2. Chỉnh cỡ ô <strong className="text-cyan-300">Rộng / Dài</strong> bằng thanh trượt bên video (có thể ghim cố định)</div>
                <div>3. <strong className="text-amber-300">Click chuột trái</strong> hoặc bấm phím <kbd className="px-1.5 py-0.5 rounded bg-slate-800 border border-white/20 text-white font-mono text-[10px]">C</kbd> để chụp &amp; đọc ngay!</div>
              </div>
              <button
                type="button"
                onClick={onToggleSniper}
                className={`px-3.5 py-1.5 rounded-xl text-xs font-black transition-all active:scale-95 border ${
                  sniperEnabled
                    ? 'bg-emerald-600 hover:bg-emerald-500 text-white border-emerald-400 shadow-lg shadow-emerald-600/30'
                    : 'bg-slate-800 hover:bg-emerald-600 text-emerald-300 hover:text-white border-emerald-500/40'
                }`}
              >
                {sniperEnabled ? '✓ Đang bật ROI Bám Chuột' : '🎯 Bật ROI Bám Chuột ngay'}
              </button>
            </div>
          )}

          {/* Scanning Spinner Overlay (chỉ hiện khi ĐÚNG ảnh đang xem đang chờ AI đọc) */}
          {(selectedRoundItem?.status === 'scanning' || (aiLoading && !selectedRoundItem)) && (
            <div className="absolute inset-0 bg-slate-950/60 backdrop-blur-[2px] flex flex-col items-center justify-center gap-2 z-20">
              <div className="w-8 h-8 rounded-full border-2 border-emerald-400/30 border-t-emerald-400 animate-spin" />
              <div className="px-3 py-1 rounded-full bg-slate-900/95 border border-emerald-500/40 text-emerald-300 text-xs font-bold font-mono">
                {isGeminiMode
                  ? (aiEngine === 'gemini-lite' ? '⚡ Gemini Nhanh (tắt suy nghĩ)...' : '🧠 Gemini Chuẩn (tắt suy nghĩ)...')
                  : `Đang quét 360° (${aiQuality === 'ultra' ? 'AI Thông minh' : '2 AI Siêu tốc'})...`}
              </div>
            </div>
          )}
        </div>

        {/* Error Toast if any */}
        {aiError && (
          <div className="px-3 py-2 rounded-xl bg-red-500/15 border border-red-500/40 text-red-300 text-xs flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 flex-shrink-0" />
            <span className="flex-1">{aiError}</span>
          </div>
        )}

        {/* 2. Primary Instant Card Result + Quick Actions (hỗ trợ cả ô Trống chưa nhận diện ra để điền 1 chạm) */}
        <div className="rounded-xl bg-slate-900/85 border border-white/10 p-2.5 space-y-2">
          {selectedRoundItem?.status === 'scanning' ? (
            <div className="flex items-center justify-between text-xs text-cyan-300 py-1 font-bold">
              <span className="flex items-center gap-2">
                <span className="w-3.5 h-3.5 rounded-full border-2 border-cyan-400/30 border-t-cyan-400 animate-spin" />
                Đang đọc lá #{selectedSlotNumber}...
              </span>
              <span className="text-[10px] text-slate-400 font-mono">Đã lưu ảnh vào ô #{selectedSlotNumber}</span>
            </div>
          ) : (primaryCard || (selectedRoundItem && (selectedRoundItem.status === 'manual' || selectedRoundItem.status === 'detected'))) ? (
            <>
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  {/* Poker Card Tile */}
                  <div
                    className={`w-12 h-14 rounded-xl flex flex-col items-center justify-center font-black shadow-lg border-2 flex-shrink-0 bg-white ${
                      (primaryCard?.suitColor || selectedRoundItem?.suitColor) === 'red'
                        ? 'text-rose-600 border-rose-300'
                        : 'text-slate-900 border-slate-300'
                    }`}
                  >
                    <span className="text-lg leading-none">
                      {primaryCard?.rank || selectedRoundItem?.displayShort.slice(0, -1)}
                    </span>
                    <span className="text-base leading-none mt-0.5">
                      {primaryCard?.suitSymbol || selectedRoundItem?.displayShort.slice(-1)}
                    </span>
                  </div>

                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {selectedSlotNumber > 0 && (
                        <span className="px-1.5 py-0.5 rounded bg-indigo-500/25 text-indigo-200 font-mono text-[10px] font-black">
                          #{selectedSlotNumber}
                        </span>
                      )}
                      <span className="text-base font-black text-white tracking-tight">
                        {(primaryCard?.vietnameseName || selectedRoundItem?.vietnameseName || '').toUpperCase()}
                      </span>
                      {primaryCard ? (
                        <span
                          className={`px-1.5 py-0.5 rounded-md text-[10px] font-black font-mono ${
                            primaryCard.votes >= 3
                              ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                              : primaryCard.votes === 2
                                ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                                : 'bg-sky-500/20 text-sky-300 border border-sky-500/40'
                          }`}
                        >
                          {primaryCard.votes >= 3 ? '🟢' : '🟡'} {primaryCard.votes}/{primaryCard.totalModels} AI • {Math.round(primaryCard.confidence * 100)}%
                        </span>
                      ) : (
                        <span className="px-1.5 py-0.5 rounded-md text-[10px] font-black bg-amber-500/20 text-amber-300 border border-amber-500/40">
                          ✏️ Đã chọn tay
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-400 flex items-center gap-2 mt-0.5 flex-wrap">
                      <span>Số gửi App: <strong className="text-amber-300 font-mono">{primaryCard?.remoteCardValue || selectedRoundItem?.remoteCardValue}</strong></span>
                      {primaryCard && primaryCard.totalFrames > 1 && (
                        <span>• {primaryCard.frameVotes}/{primaryCard.totalFrames} frames</span>
                      )}
                      {selectedRoundItem?.sentToApp && (
                        <span className="text-emerald-400 font-semibold flex items-center gap-0.5">
                          <CheckCircle2 className="w-3 h-3" /> Đã gửi App
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Quick Edit / Undo */}
                <div className="flex items-center gap-1 flex-shrink-0">
                  {selectedRoundItem && (
                    <button
                      type="button"
                      onClick={() => {
                        if (primaryCard) setEditSuit(primaryCard.suit);
                        setIsEditingCard((v) => !v);
                      }}
                      className={`px-2 py-1.5 rounded-lg text-[11px] font-bold flex items-center gap-1 border transition-all ${
                        isEditingCard
                          ? 'bg-amber-500 text-slate-950 border-amber-300'
                          : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-white/10'
                      }`}
                      title="Sửa nhanh lá bài vừa bắt nếu bị nhòe"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                      <span>Sửa</span>
                    </button>
                  )}
                  {roundItems.length > 0 && (
                    <button
                      type="button"
                      onClick={onUndoLastCard}
                      className="px-2 py-1.5 rounded-lg bg-slate-800 hover:bg-red-600/25 text-slate-300 hover:text-red-300 border border-white/10 text-[11px] font-bold flex items-center gap-1 transition-all"
                      title="Xóa lá cuối cùng (cũng gửi lệnh Undo về App)"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Bỏ</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Extra Detected Cards if >1 card found in the same capture */}
              {detectedCards.length > 1 && (
                <div className="pt-1.5 border-t border-white/10 flex items-center gap-1.5 flex-wrap">
                  <span className="text-[10px] font-bold text-slate-400">Thấy thêm trong khung:</span>
                  {detectedCards.slice(1).map((extra, idx) => (
                    <button
                      key={`${extra.code}-${idx}`}
                      type="button"
                      onClick={() => onAddDetectedCard(extra)}
                      className="px-2 py-0.5 rounded-lg bg-slate-800 hover:bg-indigo-600 text-white border border-white/10 text-[11px] font-mono font-bold flex items-center gap-1 transition-all"
                      title={`Bấm để thêm ${extra.vietnameseName} vào ván`}
                    >
                      <span className={extra.suitColor === 'red' ? 'text-rose-400' : 'text-slate-100'}>
                        {extra.displayShort}
                      </span>
                      <span className="text-[9px] text-slate-400">{Math.round(extra.confidence * 100)}%</span>
                      <span className="text-emerald-400 text-[10px]">+</span>
                    </button>
                  ))}
                </div>
              )}

              {/* Quick Inline Card Editor */}
              {isEditingCard && selectedRoundItem && (
                <div className="pt-2 border-t border-amber-500/30 space-y-2 animate-fadeIn">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] font-bold text-amber-300 uppercase">
                      Chọn lại lá đúng cho #{selectedSlotNumber}:
                    </span>
                    <div className="flex items-center gap-1">
                      {SUITS.map((s) => (
                        <button
                          key={s.suit}
                          type="button"
                          onClick={() => setEditSuit(s.suit)}
                          className={`px-2 py-0.5 rounded text-xs font-black border ${
                            editSuit === s.suit
                              ? 'bg-amber-500 text-slate-950 border-amber-300'
                              : 'bg-slate-800 border-white/10 ' + (s.color === 'red' ? 'text-rose-400' : 'text-white')
                          }`}
                        >
                          {s.symbol}
                        </button>
                      ))}
                      <button
                        type="button"
                        onClick={() => setIsEditingCard(false)}
                        className="p-0.5 text-slate-400 hover:text-white ml-1"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-7 gap-1">
                    {RANKS.map((rk) => (
                      <button
                        key={rk.rank}
                        type="button"
                        onClick={() => {
                          onCorrectCard(selectedRoundItem.id, rk.rank, editSuit);
                          setIsEditingCard(false);
                        }}
                        className="py-1 rounded-lg bg-slate-800 hover:bg-emerald-600 text-white font-mono font-bold text-xs border border-white/10 transition-all"
                      >
                        {rk.rank}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : selectedRoundItem?.status === 'unrecognized' ? (
            /* Ô TRỐNG — AI KHÔNG ĐỌC ĐƯỢC: vẫn giữ đúng vị trí #N + ảnh + bảng chọn số 1 chạm ngay tại chỗ! */
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="px-2 py-0.5 rounded-md bg-amber-500/20 border border-amber-400/50 text-amber-300 font-mono text-xs font-black">
                    #{selectedSlotNumber} • TRỐNG
                  </span>
                  <span className="text-xs font-semibold text-amber-200">
                    AI chưa đọc rõ lá này — soi khung bên dưới hoặc bấm chọn nhanh:
                  </span>
                </div>
                <div className="flex items-center gap-1 flex-shrink-0">
                  {SUITS.map((s) => (
                    <button
                      key={s.suit}
                      type="button"
                      onClick={() => setEditSuit(s.suit)}
                      className={`px-1.5 py-0.5 rounded text-xs font-black border ${
                        editSuit === s.suit
                          ? 'bg-amber-500 text-slate-950 border-amber-300'
                          : 'bg-slate-800 border-white/10 ' + (s.color === 'red' ? 'text-rose-400' : 'text-white')
                      }`}
                    >
                      {s.symbol}
                    </button>
                  ))}
                </div>
              </div>
              <div className="grid grid-cols-7 gap-1">
                {RANKS.map((rk) => (
                  <button
                    key={rk.rank}
                    type="button"
                    onClick={() => onCorrectCard(selectedRoundItem.id, rk.rank, editSuit)}
                    className="py-1 rounded-lg bg-slate-800 hover:bg-emerald-600 text-white font-mono font-bold text-xs border border-amber-500/25 transition-all"
                    title={`Điền ${rk.rank} vào ô #${selectedSlotNumber}`}
                  >
                    {rk.rank}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between text-xs text-slate-400 py-1">
              <span>Chưa có ảnh chụp nào. Click vào lá bài trên video để AI đọc.</span>
            </div>
          )}
        </div>

        {/* 3. Dải Khung Thời Gian (6 mốc từ -250ms..+50ms hoặc Top 3 AI) — Click soi & bấm "Đọc khung này" */}
        {(activeFilmstrip.length > 1 || activeSnapshotFrames.length > 1) && (
          <div className="rounded-xl bg-slate-900/75 border border-white/10 p-2 space-y-1.5">
            <div className="flex items-center justify-between text-[10px] font-bold text-slate-400">
              <span className="flex items-center gap-1">
                <Layers className="w-3 h-3 text-cyan-400" />
                {activeFilmstrip.length > 1
                  ? `DẢI ${activeFilmstrip.length} MỐC THỜI GIAN (BÙ TRỄ ${activeCaptureMeta?.reactionOffsetMs ? `-${activeCaptureMeta.reactionOffsetMs}ms` : '0ms'})`
                  : `TOP ${activeSnapshotFrames.length} ĐỈNH NÉT`}
              </span>
              <span className="text-cyan-300 font-mono">Click khung nét ➔ Đọc khung này</span>
            </div>
            {activeFilmstrip.length > 1 ? (
              <div className="grid grid-cols-3 sm:grid-cols-6 gap-1">
                {activeFilmstrip.map((f, idx) => {
                  const isViewing = selectedFilmstripIdx === idx;
                  const tsLabel = f.tsMs === 0 ? '0ms' : `${f.tsMs > 0 ? '+' : ''}${f.tsMs}ms`;
                  return (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => setSelectedFilmstripIdx(idx)}
                      className={`relative rounded-lg overflow-hidden border text-left transition-all ${
                        isViewing
                          ? 'border-cyan-400 ring-1 ring-cyan-400/70'
                          : 'border-white/10 hover:border-white/30'
                      }`}
                      title={`Mốc ${tsLabel} • Độ nét ${Math.round(f.sharpness)} — Bấm để phóng to & đọc lại khung này`}
                    >
                      <img src={f.src} alt={tsLabel} className="w-full h-12 object-contain bg-black" />
                      <div className="px-1 py-0.5 bg-slate-950/95 flex items-center justify-between text-[9px] font-mono">
                        <span className="text-slate-300">{tsLabel}</span>
                        <span className="text-cyan-300 font-bold">{Math.round(f.sharpness)}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="grid grid-cols-3 gap-1.5">
                {activeSnapshotFrames.map((src, idx) => {
                  const fr = activeResult?.frameResults?.[idx];
                  const isBest = idx === activeResult?.bestFrameIndex;
                  const isViewing = selectedFilmstripIdx === null && idx === effectiveFrameIdx;
                  const ts = activeTimestamps[idx] ?? 0;
                  const tsLabel = ts === 0 ? 'T=0ms' : `T${ts > 0 ? '+' : ''}${ts}ms`;
                  const sharpVal = activeCaptureMeta?.sharpnessScores?.[idx];
                  return (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => {
                        setSelectedFilmstripIdx(null);
                        setSelectedFrameIdx(idx);
                      }}
                      className={`relative rounded-lg overflow-hidden border text-left transition-all ${
                        isViewing
                          ? 'border-emerald-400 ring-1 ring-emerald-400/60'
                          : 'border-white/10 hover:border-white/30'
                      }`}
                    >
                      <img src={src} alt={tsLabel} className="w-full h-14 object-contain bg-black" />
                      <div className="absolute top-0.5 left-0.5 px-1 py-0.2 rounded bg-black/80 text-[9px] font-mono text-white">
                        {isBest ? `★ ${tsLabel}` : tsLabel}
                      </div>
                      {typeof sharpVal === 'number' && (
                        <div className="absolute top-0.5 right-0.5 px-1 py-0.2 rounded bg-black/80 text-[9px] font-mono text-cyan-300">
                          Nét {Math.round(sharpVal)}
                        </div>
                      )}
                      <div className="px-1.5 py-0.5 bg-slate-950/95 flex items-center justify-between text-[10px] font-mono">
                        <span className="font-bold text-emerald-300 truncate">
                          {fr?.cards?.[0]?.displayShort || '—'}
                        </span>
                        <span className="text-slate-400">
                          {fr?.topConfidence ? `${Math.round(fr.topConfidence * 100)}%` : '--'}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
