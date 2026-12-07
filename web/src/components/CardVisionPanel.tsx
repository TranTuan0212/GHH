import React, { useState, useRef } from 'react';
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
  Layers
} from 'lucide-react';
import {
  AiStatusInfo,
  AiDetectResponse,
  AiDetectedCard,
  AiRoundItem,
  AiCapturePayload,
  AiCaptureMeta
} from '../types';

interface CardVisionPanelProps {
  aiStatus: AiStatusInfo | null;
  aiLoading: boolean;
  aiError: string | null;
  aiQuality: 'ultra' | 'fast';
  setAiQuality: (q: 'ultra' | 'fast') => void;
  autoSendToApp: boolean;
  setAutoSendToApp: (v: boolean) => void;
  sniperEnabled: boolean;
  onToggleSniper: () => void;
  activeSnapshotFrames: string[];
  activeTimestamps: number[];
  activeCaptureMeta?: AiCaptureMeta | null;
  activeResult: AiDetectResponse | null;
  roundItems: AiRoundItem[];
  selectedRoundItemId: string | null;
  onSelectRoundItem: (item: AiRoundItem) => void;
  onCorrectCard: (itemId: string, newRank: string, newSuit: 'S' | 'C' | 'D' | 'H') => void;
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
  aiError,
  aiQuality,
  setAiQuality,
  autoSendToApp,
  setAutoSendToApp,
  sniperEnabled,
  onToggleSniper,
  activeSnapshotFrames,
  activeTimestamps,
  activeCaptureMeta,
  activeResult,
  roundItems,
  selectedRoundItemId,
  onSelectRoundItem,
  onCorrectCard,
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
  const [isEditingCard, setIsEditingCard] = useState<boolean>(false);
  const [editSuit, setEditSuit] = useState<'S' | 'C' | 'D' | 'H'>('H');
  const [copiedCmd, setCopiedCmd] = useState<boolean>(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const effectiveFrameIdx =
    selectedFrameIdx !== null && selectedFrameIdx < activeSnapshotFrames.length
      ? selectedFrameIdx
      : (activeResult?.bestFrameIndex ?? (activeSnapshotFrames.length === 3 ? 1 : 0));

  const currentImgSrc = activeSnapshotFrames[effectiveFrameIdx] || activeSnapshotFrames[0] || null;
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
              {aiStatus?.ready ? (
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
            </div>
            <p className="text-[10px] text-slate-400 truncate">
              YOLOv8l + LGD3 + LGD4 • VPS {aiStatus?.cpuCores || 8}C • Room {roomName || 'Live'}
            </p>
          </div>
        </div>

        {/* Quality Switcher + Upload Test */}
        <div className="flex items-center gap-1.5">
          <div className="inline-flex items-center bg-slate-950/80 border border-white/10 rounded-lg p-0.5 text-[10px] font-bold">
            <button
              type="button"
              onClick={() => setAiQuality('ultra')}
              className={`px-2 py-1 rounded-md flex items-center gap-1 transition-all ${
                aiQuality === 'ultra'
                  ? 'bg-emerald-600 text-white shadow'
                  : 'text-slate-400 hover:text-white'
              }`}
              title="Chạy đủ 3 AI đồng thuận (YOLOv8l 43.7M + LGD3 + LGD4) — Chuẩn xác tối đa"
            >
              <Sparkles className="w-3 h-3" />
              <span>3 AI Chuẩn</span>
            </button>
            <button
              type="button"
              onClick={() => setAiQuality('fast')}
              className={`px-2 py-1 rounded-md flex items-center gap-1 transition-all ${
                aiQuality === 'fast'
                  ? 'bg-cyan-600 text-white shadow'
                  : 'text-slate-400 hover:text-white'
              }`}
              title="Chạy 2 AI tốc độ cao (LGD3 + LGD4) ~180ms"
            >
              <Zap className="w-3 h-3" />
              <span>2 AI Nhanh</span>
            </button>
          </div>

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

      {/* Setup Warning Banner if VPS hasn't run 1-time npm install / model setup */}
      {aiStatus && (!aiStatus.ready || aiStatus.missingModels.length > 0) && (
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
      <div className="p-3 flex-1 flex flex-col gap-2.5 overflow-y-auto">
        {/* 1. Zoomed ROI Snapshot Stage with Bounding Boxes */}
        <div className="relative rounded-xl overflow-hidden bg-slate-950 border border-white/10 aspect-[16/10] flex items-center justify-center">
          {currentImgSrc ? (
            <>
              <img
                src={currentImgSrc}
                alt="ROI Snapshot"
                style={{ imageRendering: '-webkit-optimize-contrast' }}
                className="w-full h-full object-contain select-none"
              />
              {/* Crisp SVG Bounding Box Overlay */}
              {detectedCards.length > 0 && effectiveFrameIdx === (activeResult?.bestFrameIndex ?? 0) && (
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

              {/* Bottom Overlay Tag for Primary Card */}
              {primaryCard && !aiLoading && (
                <div className="absolute bottom-2 left-2 right-2 flex items-center justify-between gap-2 pointer-events-none">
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
                      {primaryCard.votes}/{primaryCard.totalModels} AI
                    </span>
                  </div>
                  {detectedCards.length > 1 && (
                    <span className="px-2 py-1 rounded-lg bg-indigo-600/90 text-white text-[10px] font-bold shadow">
                      +{detectedCards.length - 1} lá khác
                    </span>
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
                <div>2. Di chuột đuổi theo lá bài (lăn chuột chỉnh cỡ ô)</div>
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

          {/* Scanning Spinner Overlay */}
          {aiLoading && (
            <div className="absolute inset-0 bg-slate-950/65 backdrop-blur-[2px] flex flex-col items-center justify-center gap-2 z-20">
              <div className="w-9 h-9 rounded-full border-2 border-emerald-400/30 border-t-emerald-400 animate-spin" />
              <div className="px-3 py-1 rounded-full bg-slate-900/95 border border-emerald-500/40 text-emerald-300 text-xs font-bold font-mono">
                Đang chạy {aiQuality === 'ultra' ? '3 AI đồng thuận...' : '2 AI tốc độ cao...'}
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

        {/* 2. Primary Instant Card Result + Quick Actions */}
        <div className="rounded-xl bg-slate-900/85 border border-white/10 p-2.5 space-y-2">
          {primaryCard ? (
            <>
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  {/* Poker Card Tile */}
                  <div
                    className={`w-12 h-14 rounded-xl flex flex-col items-center justify-center font-black shadow-lg border-2 flex-shrink-0 bg-white ${
                      primaryCard.suitColor === 'red'
                        ? 'text-rose-600 border-rose-300'
                        : 'text-slate-900 border-slate-300'
                    }`}
                  >
                    <span className="text-lg leading-none">{primaryCard.rank}</span>
                    <span className="text-base leading-none mt-0.5">{primaryCard.suitSymbol}</span>
                  </div>

                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-base font-black text-white tracking-tight">
                        {primaryCard.vietnameseName.toUpperCase()}
                      </span>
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
                    </div>
                    <div className="text-[11px] text-slate-400 flex items-center gap-2 mt-0.5 flex-wrap">
                      <span>Số gửi App: <strong className="text-amber-300 font-mono">{primaryCard.remoteCardValue}</strong></span>
                      {primaryCard.totalFrames > 1 && (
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
                        setEditSuit(primaryCard.suit);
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
                      title="Xóa lá vừa bắt (cũng gửi lệnh Undo về App)"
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
                      Chọn lại lá đúng cho #{roundItems.findIndex((r) => r.id === selectedRoundItem.id) + 1}:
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
          ) : (
            <div className="flex items-center justify-between text-xs text-slate-400 py-1">
              <span>
                {activeResult
                  ? '⚠️ Không thấy rõ lá bài trong ô ROI vừa chụp — thử nhích chuột hoặc bật ±1 Frame.'
                  : 'Chưa có ảnh chụp nào. Click vào lá bài trên video để AI đọc.'}
              </span>
            </div>
          )}
        </div>

        {/* 3. Top-3 Peak Sharpness Frames Strip */}
        {activeSnapshotFrames.length > 1 && (
          <div className="rounded-xl bg-slate-900/75 border border-white/10 p-2 space-y-1.5">
            <div className="flex items-center justify-between text-[10px] font-bold text-slate-400">
              <span className="flex items-center gap-1">
                <Layers className="w-3 h-3 text-cyan-400" />
                {activeCaptureMeta?.scannedFrames && activeCaptureMeta.scannedFrames > activeSnapshotFrames.length
                  ? `TOP ${activeSnapshotFrames.length} ĐỈNH NÉT (QUÉT ${activeCaptureMeta.scannedFrames} FRAME)`
                  : `SO KHỚP ${activeSnapshotFrames.length} FRAME 120FPS`}
              </span>
              <span className="text-cyan-300 font-mono">Click khung để soi kỹ</span>
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {activeSnapshotFrames.map((src, idx) => {
                const fr = activeResult?.frameResults?.[idx];
                const isBest = idx === activeResult?.bestFrameIndex;
                const isViewing = idx === effectiveFrameIdx;
                const ts = activeTimestamps[idx] ?? 0;
                const tsLabel = ts === 0 ? 'T=0ms' : `T${ts > 0 ? '+' : ''}${ts}ms`;
                const sharpVal = activeCaptureMeta?.sharpnessScores?.[idx];
                return (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => setSelectedFrameIdx(idx)}
                    className={`relative rounded-lg overflow-hidden border text-left transition-all ${
                      isViewing
                        ? 'border-emerald-400 ring-1 ring-emerald-400/60'
                        : 'border-white/10 hover:border-white/30'
                    }`}
                  >
                    <img src={src} alt={tsLabel} className="w-full h-14 object-cover bg-black" />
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
          </div>
        )}

        {/* 4. Accumulated Round Cards Strip */}
        <div className="rounded-xl bg-slate-900/90 border border-indigo-500/30 p-2.5 space-y-2 mt-auto">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] font-black text-indigo-300 uppercase tracking-wide">
                Bài Đã Bắt Trong Ván
              </span>
              <span className="px-1.5 py-0.2 rounded-full bg-indigo-500/20 text-indigo-200 font-mono text-[10px] font-bold">
                {roundItems.length} lá
              </span>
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

          {/* Horizontal Sequence Chips */}
          <div className="flex items-center gap-1.5 flex-wrap min-h-[38px] p-1.5 rounded-lg bg-slate-950/80 border border-white/5">
            {roundItems.map((item, idx) => {
              const isSelected = item.id === selectedRoundItem?.id;
              return (
                <div
                  key={item.id}
                  onClick={() => {
                    setSelectedFrameIdx(null);
                    onSelectRoundItem(item);
                  }}
                  className={`group inline-flex items-center gap-1 pl-1.5 pr-1 py-1 rounded-lg border text-xs font-mono font-black cursor-pointer transition-all ${
                    isSelected
                      ? 'bg-indigo-600/30 border-indigo-400 ring-1 ring-indigo-400/50 text-white'
                      : 'bg-slate-900 hover:bg-slate-800 border-white/15 text-slate-200'
                  }`}
                  title={`Lá #${idx + 1}: ${item.vietnameseName} (${Math.round(item.confidence * 100)}%) — Bấm để xem lại ảnh chụp`}
                >
                  <span className="text-[9px] text-slate-400 font-normal">#{idx + 1}</span>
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
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRemoveRoundItem(item.id);
                    }}
                    className="p-0.5 rounded hover:bg-red-500/30 text-slate-500 hover:text-red-300 transition-colors"
                    title="Xóa lá này"
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                </div>
              );
            })}
            <span className="px-2 py-1 rounded-lg border border-dashed border-emerald-500/40 text-emerald-400/80 text-[10px] font-mono">
              🎯 Chờ lá #{roundItems.length + 1}
            </span>
          </div>

          {/* Bottom Action Controls */}
          <div className="grid grid-cols-3 gap-1.5 pt-0.5">
            <button
              type="button"
              onClick={onAddHiddenCard}
              className="px-2 py-1.5 rounded-lg bg-slate-800 hover:bg-amber-600/25 text-amber-300 border border-amber-500/30 text-[11px] font-bold flex items-center justify-center gap-1 transition-all active:scale-95"
              title="Thêm 1 lá bài úp/ẩn (giá trị 0) và bắn về App"
            >
              <HelpCircle className="w-3.5 h-3.5" />
              <span>Bài ẩn (0)</span>
            </button>

            <button
              type="button"
              onClick={onResendAllToApp}
              disabled={roundItems.length === 0}
              className="px-2 py-1.5 rounded-lg bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 disabled:opacity-40 text-white text-[11px] font-black flex items-center justify-center gap-1 shadow shadow-emerald-600/25 transition-all active:scale-95"
              title="Xóa cũ và gửi đồng bộ toàn bộ danh sách bài này sang App Nhập"
            >
              <Send className="w-3.5 h-3.5" />
              <span>Gửi toàn bộ</span>
            </button>

            <button
              type="button"
              onClick={onClearRound}
              disabled={roundItems.length === 0}
              className="px-2 py-1.5 rounded-lg bg-slate-800 hover:bg-red-600/30 disabled:opacity-40 text-slate-300 hover:text-red-300 border border-white/10 text-[11px] font-bold flex items-center justify-center gap-1 transition-all active:scale-95"
              title="Xóa toàn bộ bài đã bắt trong ván này"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Ván mới</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
