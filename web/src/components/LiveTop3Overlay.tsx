import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Trophy, Mic, MicOff, Delete, RotateCcw, X, ChevronDown, ChevronUp } from 'lucide-react';
import { LiveRoundResultPayload, VoiceMicStatusPayload } from '../types';

interface LiveTop3OverlayProps {
  variant: 'bar' | 'floating';
  liveCards: string[];
  roundResult: LiveRoundResultPayload | null;
  voiceMicStatus: VoiceMicStatusPayload | null;
  appInputConnected?: boolean;
  onUndoCard?: () => void;
  onResetRound?: () => void;
  onClearResult?: () => void;
  container?: HTMLElement | null;
}

function getCardDisplayName(card: string): string {
  switch (card) {
    case '1': return 'A';
    case '11': return 'J';
    case '12': return 'Q';
    case '13': return 'K';
    case '__hidden__': return '0';
    default: return card;
  }
}

function formatDenoiserLabel(status: VoiceMicStatusPayload | null): string {
  if (!status || !status.active) return 'Chờ Mic iPhone';
  const tag = (status.activeDenoiser || '').toLowerCase();
  if (tag.includes('dpdfnet8')) return 'Discord DPDFNet8 48kHz';
  if (tag.includes('dpdfnet2_48k')) return 'Discord DFNet 48kHz';
  if (tag.includes('dpdfnet')) return 'Discord DFNet 16kHz';
  if (tag.includes('apple_hw')) return 'Apple Voice Isolation';
  if (tag.includes('gtcrn')) return 'Server GTCRN 16kHz';
  return 'Server Voice AI';
}

const RANK_STYLES: Record<number, { medal: string; border: string; bg: string; badge: string; text: string }> = {
  1: {
    medal: '🥇',
    border: 'border-amber-400/80 shadow-[0_0_16px_rgba(251,191,36,0.28)]',
    bg: 'bg-gradient-to-r from-amber-500/25 via-yellow-500/15 to-slate-900/95',
    badge: 'bg-amber-400 text-slate-950',
    text: 'text-amber-300'
  },
  2: {
    medal: '🥈',
    border: 'border-slate-300/60',
    bg: 'bg-gradient-to-r from-slate-400/20 via-slate-600/15 to-slate-900/95',
    badge: 'bg-slate-200 text-slate-950',
    text: 'text-slate-100'
  },
  3: {
    medal: '🥉',
    border: 'border-orange-400/60',
    bg: 'bg-gradient-to-r from-orange-500/20 via-amber-700/15 to-slate-900/95',
    badge: 'bg-orange-400 text-slate-950',
    text: 'text-orange-200'
  }
};

export const LiveTop3Overlay: React.FC<LiveTop3OverlayProps> = ({
  variant,
  liveCards,
  roundResult,
  voiceMicStatus,
  appInputConnected = false,
  onUndoCard,
  onResetRound,
  onClearResult,
  container
}) => {
  const [dismissedTs, setDismissedTs] = useState<number>(0);
  const [isCollapsed, setIsCollapsed] = useState<boolean>(false);

  // Tự động hiện lại mỗi khi có kết quả ván mới
  useEffect(() => {
    if (roundResult?.timestamp && roundResult.timestamp !== dismissedTs) {
      setIsCollapsed(false);
    }
  }, [roundResult?.timestamp, dismissedTs]);

  const top3 = (roundResult?.topPlayers || []).slice(0, 3);
  const denoiserLabel = formatDenoiserLabel(voiceMicStatus);
  const isMicActive = Boolean(voiceMicStatus?.active);

  if (variant === 'floating') {
    if (!roundResult || top3.length === 0 || roundResult.timestamp === dismissedTs) {
      return null;
    }

    const floatingContent = (
      <div
        data-live-top3="true"
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onTouchStart={(e) => e.stopPropagation()}
        style={{
          position: 'absolute',
          top: '56px',
          right: '14px',
          zIndex: 99999990,
          maxWidth: '330px',
          width: 'calc(100vw - 28px)'
        }}
        className="backdrop-blur-md bg-slate-950/90 border border-amber-400/60 rounded-2xl shadow-2xl overflow-hidden text-white select-none"
      >
        <div className="flex items-center justify-between px-3 py-2 bg-gradient-to-r from-amber-500/25 via-indigo-900/60 to-slate-900/90 border-b border-white/10">
          <div className="flex items-center gap-1.5 min-w-0">
            <Trophy className="w-4 h-4 text-amber-400 flex-shrink-0" />
            <span className="text-xs font-black tracking-wide text-amber-300 truncate">
              TOP 3 NHÀ CAO NHẤT
            </span>
            {roundResult.gameType && (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/10 text-slate-200 font-semibold truncate">
                {roundResult.gameType}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 flex-shrink-0">
            <button
              type="button"
              onClick={() => setIsCollapsed((v) => !v)}
              className="w-6 h-6 rounded-md bg-slate-800/80 hover:bg-slate-700 flex items-center justify-center text-slate-300"
              title={isCollapsed ? 'Mở rộng Top 3' : 'Thu gọn Top 3'}
            >
              {isCollapsed ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
            </button>
            <button
              type="button"
              onClick={() => setDismissedTs(roundResult.timestamp)}
              className="w-6 h-6 rounded-md bg-slate-800/80 hover:bg-red-600 flex items-center justify-center text-slate-300 hover:text-white"
              title="Ẩn bảng Top 3 ván này"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {!isCollapsed && (
          <div className="p-2 space-y-1.5">
            {top3.map((player, idx) => {
              const rankNum = idx + 1;
              const style = RANK_STYLES[rankNum] || RANK_STYLES[3];
              return (
                <div
                  key={`${player.name}-${idx}`}
                  className={`rounded-xl border px-2.5 py-1.5 flex items-center justify-between gap-2 ${style.bg} ${style.border}`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-base leading-none flex-shrink-0">{style.medal}</span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className={`text-[10px] font-black px-1.5 py-0.2 rounded ${style.badge}`}>
                          #{player.rank || rankNum}
                        </span>
                        <span className="text-xs font-black text-white truncate">{player.name}</span>
                      </div>
                      {player.resultTitle && (
                        <div className={`text-[11px] font-bold truncate ${style.text}`}>
                          {player.resultTitle}
                        </div>
                      )}
                    </div>
                  </div>
                  {player.cards && player.cards.length > 0 && (
                    <div className="flex items-center gap-0.5 flex-wrap justify-end max-w-[115px]">
                      {player.cards.slice(0, 6).map((c, ci) => (
                        <span
                          key={ci}
                          className="text-[10px] font-black px-1 py-0.5 rounded bg-black/55 border border-white/20 text-white"
                        >
                          {c}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );

    if (typeof document === 'undefined') return null;
    const target = container || (document.fullscreenElement as HTMLElement) || document.body;
    return createPortal(floatingContent, target);
  }

  // Variant 'bar': Hiển thị gọn ngay trên giao diện chính của Web server1
  return (
    <div className="rounded-2xl bg-slate-900/90 border border-indigo-500/30 p-2.5 sm:p-3 space-y-2.5 shadow-xl">
      {/* Hàng 1: Trạng thái Mic iPhone -> Server AI + Các số đã nhập realtime */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <div
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-bold border ${
              isMicActive
                ? 'bg-emerald-500/15 border-emerald-400/50 text-emerald-300'
                : 'bg-slate-800/90 border-white/10 text-slate-400'
            }`}
          >
            {isMicActive ? (
              <Mic className="w-3.5 h-3.5 text-emerald-400 animate-pulse" />
            ) : (
              <MicOff className="w-3.5 h-3.5 text-slate-500" />
            )}
            <span>{isMicActive ? `Mic iPhone: ${denoiserLabel}` : 'Mic Server: Chờ kết nối iPhone'}</span>
          </div>

          <div
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-bold border ${
              appInputConnected
                ? 'bg-sky-500/15 border-sky-400/50 text-sky-300'
                : 'bg-slate-800/90 border-white/10 text-slate-400'
            }`}
          >
            <span className={`w-2 h-2 rounded-full ${appInputConnected ? 'bg-sky-400' : 'bg-slate-500'}`} />
            <span>{appInputConnected ? 'App Nhập: Đã nối' : 'App Nhập: Chưa nối'}</span>
          </div>

          <span className="text-[11px] font-bold text-slate-400">
            Số đã nhập: <strong className="text-white">{liveCards.length}</strong>
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          {liveCards.length > 0 && onUndoCard && (
            <button
              type="button"
              onClick={onUndoCard}
              className="px-2 py-1 rounded-lg bg-amber-950/80 hover:bg-amber-900 border border-amber-500/50 text-amber-200 text-[11px] font-bold inline-flex items-center gap-1"
              title="Xóa lùi 1 số vừa nhập"
            >
              <Delete className="w-3 h-3" />
              <span>Xóa</span>
            </button>
          )}
          {(liveCards.length > 0 || top3.length > 0) && onResetRound && (
            <button
              type="button"
              onClick={onResetRound}
              className="px-2 py-1 rounded-lg bg-red-600/80 hover:bg-red-500 border border-red-400/70 text-white text-[11px] font-bold inline-flex items-center gap-1"
              title="Reset toàn bộ số và kết quả ván"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Reset</span>
            </button>
          )}
        </div>
      </div>

      {/* Dãy các số đã nhập đồng bộ realtime */}
      <div className="flex items-center gap-1.5 flex-wrap min-h-[30px] px-2 py-1.5 rounded-xl bg-black/45 border border-white/10">
        {liveCards.length === 0 ? (
          <span className="text-[11px] text-slate-500 italic">
            Chưa có số nào — đọc từ Mic iPhone hoặc nhập từ App để đồng bộ realtime lên Web...
          </span>
        ) : (
          liveCards.map((card, idx) => {
            const label = getCardDisplayName(card);
            return (
              <span
                key={idx}
                className={`min-w-[28px] h-7 px-1.5 rounded-lg border font-black text-xs inline-flex items-center justify-center shadow-sm ${
                  card === '0' || card === '__hidden__'
                    ? 'bg-blue-900/80 border-blue-400/70 text-blue-200'
                    : label === 'K'
                    ? 'bg-slate-800 border-amber-400/70 text-amber-300'
                    : label === 'Q'
                    ? 'bg-slate-800 border-pink-400/70 text-pink-300'
                    : label === 'J'
                    ? 'bg-slate-800 border-cyan-400/70 text-cyan-300'
                    : label === 'A'
                    ? 'bg-slate-800 border-emerald-400/70 text-emerald-300'
                    : 'bg-slate-800 border-white/25 text-white'
                }`}
              >
                {label}
              </span>
            );
          })
        )}
      </div>

      {/* Hàng 2: TOP 3 NHÀ CAO NHẤT (tự hiện ngay khi App Nhập tính xong kết quả) */}
      {roundResult && top3.length > 0 && (
        <div className="pt-1 border-t border-white/10 space-y-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <Trophy className="w-4 h-4 text-amber-400" />
              <span className="text-xs font-black tracking-wide text-amber-300">
                TOP 3 NHÀ CAO NHẤT
              </span>
              {roundResult.gameType && (
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-200 border border-indigo-400/30 font-bold">
                  {roundResult.gameType}
                </span>
              )}
              {roundResult.showdownSummary && (
                <span className="hidden sm:inline text-[11px] text-slate-300 font-semibold truncate max-w-[360px]">
                  • {roundResult.showdownSummary}
                </span>
              )}
            </div>
            {onClearResult && (
              <button
                type="button"
                onClick={onClearResult}
                className="text-[10px] px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300"
              >
                Ẩn KQ
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {top3.map((player, idx) => {
              const rankNum = idx + 1;
              const style = RANK_STYLES[rankNum] || RANK_STYLES[3];
              return (
                <div
                  key={`${player.name}-${idx}`}
                  className={`rounded-xl border p-2.5 flex flex-col justify-between gap-1.5 ${style.bg} ${style.border}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-lg leading-none">{style.medal}</span>
                      <span className={`text-[10px] font-black px-1.5 py-0.5 rounded ${style.badge}`}>
                        TOP {player.rank || rankNum}
                      </span>
                      <span className="text-sm font-black text-white truncate">{player.name}</span>
                    </div>
                    {player.isLung && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-red-600/80 text-white font-bold">
                        LỦNG
                      </span>
                    )}
                  </div>

                  <div className={`text-xs font-extrabold ${style.text}`}>
                    {player.resultTitle || '—'}
                  </div>

                  {player.cards && player.cards.length > 0 && (
                    <div className="flex items-center gap-1 flex-wrap">
                      {player.cards.map((c, ci) => (
                        <span
                          key={ci}
                          className="text-[11px] font-black px-1.5 py-0.5 rounded-md bg-black/55 border border-white/20 text-white"
                        >
                          {c}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
