import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Mic, MicOff, Delete, RotateCcw, X, ChevronDown, ChevronUp, Volume2, VolumeX } from 'lucide-react';
import { LiveRoundResultPayload, VoiceMicStatusPayload } from '../types';

interface LiveTop3OverlayProps {
  variant: 'bar' | 'floating';
  liveCards: string[];
  roundResult: LiveRoundResultPayload | null;
  voiceMicStatus: VoiceMicStatusPayload | null;
  appInputConnected?: boolean;
  tingEnabled?: boolean;
  onToggleTing?: () => void;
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

function cleanResultTitle(raw?: string): string {
  if (!raw) return '—';
  const cleaned = raw
    .replace(/[🏆⭐🎉👑⚡⚠️⚠💀✅🌟🥇🥈🥉•]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || '—';
}

const CardChip: React.FC<{ card: string; size?: 'md' | 'lg' }> = ({ card, size = 'md' }) => {
  const raw = String(card || '').trim();
  const isHidden = raw === '0' || raw === '__hidden__';
  const isRed = raw.includes('♥') || raw.includes('♦');
  const sizeCls =
    size === 'lg'
      ? 'min-w-[30px] h-7 px-2 text-sm font-black'
      : 'min-w-[26px] h-6.5 px-1.5 text-[13px] font-black';
  const colorCls = isHidden
    ? 'bg-sky-400 text-slate-950 border-sky-200'
    : isRed
    ? 'bg-white text-red-600 border-red-300'
    : 'bg-white text-slate-950 border-white';
  return (
    <span
      className={`inline-flex items-center justify-center rounded-md border shadow-sm leading-none tracking-tight ${sizeCls} ${colorCls}`}
    >
      {isHidden ? '0' : raw}
    </span>
  );
};

const RANK_STYLES: Record<number, { border: string; bg: string; badge: string; text: string }> = {
  1: {
    border: 'border-amber-400 shadow-[0_0_12px_rgba(251,191,36,0.32)]',
    bg: 'bg-slate-950/95',
    badge: 'bg-amber-400 text-slate-950',
    text: 'text-amber-300'
  },
  2: {
    border: 'border-cyan-400/90',
    bg: 'bg-slate-950/95',
    badge: 'bg-cyan-400 text-slate-950',
    text: 'text-cyan-300'
  },
  3: {
    border: 'border-emerald-400/90',
    bg: 'bg-slate-950/95',
    badge: 'bg-emerald-400 text-slate-950',
    text: 'text-emerald-300'
  }
};

export const LiveTop3Overlay: React.FC<LiveTop3OverlayProps> = ({
  variant,
  liveCards,
  roundResult,
  voiceMicStatus,
  appInputConnected = false,
  tingEnabled = true,
  onToggleTing,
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
          top: '54px',
          right: '12px',
          zIndex: 99999990,
          minWidth: '235px',
          maxWidth: '295px'
        }}
        className="backdrop-blur-md bg-slate-950/92 border border-white/20 rounded-xl shadow-2xl overflow-hidden text-white select-none"
      >
        <div className="flex items-center justify-between px-2.5 py-1.5 bg-slate-900/95 border-b border-white/15">
          <span className="text-xs font-black tracking-wider text-amber-300">
            TOP 3
          </span>
          <div className="flex items-center gap-1 flex-shrink-0">
            {onToggleTing && (
              <button
                type="button"
                onClick={onToggleTing}
                className={`w-5 h-5 rounded flex items-center justify-center ${
                  tingEnabled
                    ? 'bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30'
                    : 'bg-slate-800 text-slate-400 hover:bg-slate-700'
                }`}
                title={tingEnabled ? 'Đang bật tiếng Ting (bấm để tắt)' : 'Đang tắt tiếng Ting (bấm để bật)'}
              >
                {tingEnabled ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
              </button>
            )}
            <button
              type="button"
              onClick={() => setIsCollapsed((v) => !v)}
              className="w-5 h-5 rounded bg-slate-800 hover:bg-slate-700 flex items-center justify-center text-slate-200"
              title={isCollapsed ? 'Mở rộng Top 3' : 'Thu gọn Top 3'}
            >
              {isCollapsed ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
            </button>
            <button
              type="button"
              onClick={() => setDismissedTs(roundResult.timestamp)}
              className="w-5 h-5 rounded bg-slate-800 hover:bg-red-600 flex items-center justify-center text-slate-200 hover:text-white"
              title="Ẩn bảng Top 3 ván này"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {!isCollapsed && (
          <div className="p-1.5 space-y-1.5">
            {top3.map((player, idx) => {
              const rankNum = idx + 1;
              const style = RANK_STYLES[rankNum] || RANK_STYLES[3];
              return (
                <div
                  key={`${player.name}-${idx}`}
                  className={`rounded-lg border-2 px-2.5 py-1.5 flex items-center justify-between gap-2.5 ${style.bg} ${style.border}`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className={`text-[11px] font-black px-1.5 py-0.5 rounded leading-none ${style.badge}`}>
                        #{player.rank || rankNum}
                      </span>
                      <span className="text-sm font-black text-white truncate">{player.name}</span>
                    </div>
                    <div className={`text-sm font-black leading-tight mt-0.5 truncate ${style.text}`}>
                      {cleanResultTitle(player.resultTitle)}
                    </div>
                  </div>
                  {player.cards && player.cards.length > 0 && (
                    <div className="flex items-center gap-1 flex-wrap justify-end flex-shrink-0 max-w-[138px]">
                      {player.cards.slice(0, 6).map((c, ci) => (
                        <CardChip key={ci} card={c} size="md" />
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
          {onToggleTing && (
            <button
              type="button"
              onClick={onToggleTing}
              className={`px-2 py-1 rounded-lg border text-[11px] font-bold inline-flex items-center gap-1 transition-colors ${
                tingEnabled
                  ? 'bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-400/50 text-emerald-300'
                  : 'bg-slate-800/90 hover:bg-slate-700/90 border-white/15 text-slate-400'
              }`}
              title={tingEnabled ? 'Đang bật chuông Ting khi vào số & ra Top 3 (bấm để tắt)' : 'Đang tắt tiếng Ting (bấm để bật & nghe thử)'}
            >
              {tingEnabled ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
              <span>{tingEnabled ? 'Ting' : 'Tắt ting'}</span>
            </button>
          )}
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

      {/* Hàng 2: TOP 3 (tự hiện ngay khi App Nhập tính xong kết quả) */}
      {roundResult && top3.length > 0 && (
        <div className="pt-1.5 border-t border-white/10 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-black tracking-wider text-amber-300">
              TOP 3
            </span>
            {onClearResult && (
              <button
                type="button"
                onClick={onClearResult}
                className="text-[11px] px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold"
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
                  className={`rounded-xl border-2 px-3 py-2 flex items-center justify-between gap-2 ${style.bg} ${style.border}`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className={`text-xs font-black px-1.5 py-0.5 rounded leading-none ${style.badge}`}>
                        #{player.rank || rankNum}
                      </span>
                      <span className="text-sm sm:text-base font-black text-white truncate">{player.name}</span>
                      {player.isLung && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-red-600 text-white font-black">
                          LỦNG
                        </span>
                      )}
                    </div>
                    <div className={`text-sm sm:text-base font-black mt-0.5 truncate ${style.text}`}>
                      {cleanResultTitle(player.resultTitle)}
                    </div>
                  </div>

                  {player.cards && player.cards.length > 0 && (
                    <div className="flex items-center gap-1 flex-wrap justify-end flex-shrink-0">
                      {player.cards.map((c, ci) => (
                        <CardChip key={ci} card={c} size="lg" />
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
