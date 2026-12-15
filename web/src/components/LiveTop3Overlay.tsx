import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  Mic,
  MicOff,
  Delete,
  RotateCcw,
  X,
  ChevronDown,
  ChevronUp,
  Volume2,
  VolumeX,
  GripHorizontal
} from 'lucide-react';
import { LiveRoundResultPayload, VoiceMicStatusPayload } from '../types';

interface LiveTop3OverlayProps {
  variant: 'bar' | 'floating';
  liveCards: string[];
  roundResult: LiveRoundResultPayload | null;
  voiceMicStatus: VoiceMicStatusPayload | null;
  appInputConnected?: boolean;
  tingEnabled?: boolean;
  tingNeedsUnlock?: boolean;
  onToggleTing?: () => void;
  onUndoCard?: () => void;
  onResetRound?: () => void;
  onClearResult?: () => void;
  container?: HTMLElement | null;
}

const TOP3_POS_KEY = 'live_top3_pos_v2';
const TOP3_SIZE_KEY = 'live_top3_size_v2';
const DEFAULT_WIDTH = 380;
const DEFAULT_HEIGHT = 276;
const MIN_WIDTH = 250;
const MAX_WIDTH = 960;
const MIN_HEIGHT = 172;
const MAX_HEIGHT = 760;

function getCardDisplayName(card: string): string {
  switch (card) {
    case '1': return 'A';
    case '11': return 'J';
    case '12': return 'Q';
    case '13': return 'K';
    case '0':
    case '__hidden__': return '?';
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

interface CardChipProps {
  card: string;
  size?: 'md' | 'lg';
  scale?: number;
  maxHeightPx?: number;
}

const CardChip: React.FC<CardChipProps> = ({ card, size = 'md', scale, maxHeightPx }) => {
  const raw = String(card || '').trim();
  const isHidden = raw === '0' || raw === '__hidden__';
  const colorCls = isHidden
    ? 'bg-sky-400 text-slate-950 border-sky-200'
    : 'bg-white text-red-600 border-red-300';

  if (typeof scale === 'number') {
    const rawHeight = Math.round(42 * scale);
    const heightPx = maxHeightPx ? Math.max(24, Math.min(rawHeight, maxHeightPx)) : rawHeight;
    const effRatio = heightPx / 42;
    const minWidthPx = Math.max(26, Math.round(44 * effRatio));
    const fontPx = Math.max(14, Math.round(24 * effRatio));
    const padX = Math.max(5, Math.round(9 * effRatio));
    const radiusPx = Math.max(6, Math.round(9 * effRatio));
    return (
      <span
        style={{
          minWidth: `${minWidthPx}px`,
          height: `${heightPx}px`,
          fontSize: `${fontPx}px`,
          paddingLeft: `${padX}px`,
          paddingRight: `${padX}px`,
          borderRadius: `${radiusPx}px`
        }}
        className={`inline-flex items-center justify-center border-2 font-black shadow-md leading-none tracking-tight ${colorCls}`}
      >
        {isHidden ? '?' : raw}
      </span>
    );
  }

  const sizeCls =
    size === 'lg'
      ? 'min-w-[40px] h-9 px-2.5 text-lg font-black rounded-lg border-2'
      : 'min-w-[36px] h-8 px-2 text-base font-black rounded-lg border-2';

  return (
    <span
      className={`inline-flex items-center justify-center shadow-md leading-none tracking-tight ${sizeCls} ${colorCls}`}
    >
      {isHidden ? '?' : raw}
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

type ResizeDir = 'e' | 's' | 'se';

export const LiveTop3Overlay: React.FC<LiveTop3OverlayProps> = ({
  variant,
  liveCards,
  roundResult,
  voiceMicStatus,
  appInputConnected = false,
  tingEnabled = true,
  tingNeedsUnlock = false,
  onToggleTing,
  onUndoCard,
  onResetRound,
  onClearResult,
  container
}) => {
  const [dismissedTs, setDismissedTs] = useState<number>(0);
  const [isCollapsed, setIsCollapsed] = useState<boolean>(false);

  const [boxSize, setBoxSize] = useState<{ width: number; height: number }>(() => {
    try {
      const saved = localStorage.getItem(TOP3_SIZE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (typeof parsed.width === 'number' && typeof parsed.height === 'number') {
          return {
            width: Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, parsed.width)),
            height: Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, parsed.height))
          };
        }
      }
    } catch {}
    return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
  });

  const [boxPos, setBoxPos] = useState<{ x: number; y: number } | null>(() => {
    try {
      const saved = localStorage.getItem(TOP3_POS_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
          return { x: parsed.x, y: parsed.y };
        }
      }
    } catch {}
    return null;
  });

  const boxSizeRef = useRef(boxSize);
  boxSizeRef.current = boxSize;
  const boxPosRef = useRef(boxPos);
  boxPosRef.current = boxPos;

  const dragStateRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  const resizeStateRef = useRef<{
    dir: ResizeDir;
    startX: number;
    startY: number;
    origW: number;
    origH: number;
  } | null>(null);

  const getBounds = useCallback(() => {
    const targetEl =
      container ||
      (typeof document !== 'undefined' ? (document.fullscreenElement as HTMLElement | null) : null);
    const w = targetEl?.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 1280);
    const h = targetEl?.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 720);
    return { w: Math.max(320, w), h: Math.max(240, h) };
  }, [container]);

  const clampPos = useCallback(
    (x: number, y: number, width: number, height: number) => {
      const { w: cw, h: ch } = getBounds();
      const maxX = Math.max(8, cw - Math.min(width, cw - 16) - 8);
      const maxY = Math.max(8, ch - Math.min(height, ch - 16) - 8);
      return {
        x: Math.max(8, Math.min(x, maxX)),
        y: Math.max(8, Math.min(y, maxY))
      };
    },
    [getBounds]
  );

  // Tự động hiện lại mỗi khi có kết quả ván mới
  useEffect(() => {
    if (roundResult?.timestamp && roundResult.timestamp !== dismissedTs) {
      setIsCollapsed(false);
    }
  }, [roundResult?.timestamp, dismissedTs]);

  // Đảm bảo vị trí & kích thước luôn nằm gọn trong màn hình khi vào Fullscreen / xoay màn hình
  useEffect(() => {
    if (variant !== 'floating') return;
    const reclamp = () => {
      const { w: cw, h: ch } = getBounds();
      const nextW = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, cw - 16, boxSizeRef.current.width));
      const nextH = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, ch - 16, boxSizeRef.current.height));
      if (nextW !== boxSizeRef.current.width || nextH !== boxSizeRef.current.height) {
        setBoxSize({ width: nextW, height: nextH });
      }
      const curPos = boxPosRef.current;
      if (curPos) {
        const safe = clampPos(curPos.x, curPos.y, nextW, isCollapsed ? 44 : nextH);
        if (safe.x !== curPos.x || safe.y !== curPos.y) {
          setBoxPos(safe);
        }
      } else {
        setBoxPos(clampPos(cw - nextW - 12, 54, nextW, nextH));
      }
    };
    reclamp();
    window.addEventListener('resize', reclamp);
    return () => window.removeEventListener('resize', reclamp);
  }, [variant, getBounds, clampPos, isCollapsed]);

  // Global Pointer listeners cho cả Kéo thả vị trí & Kéo chỉnh kích thước (Chuột + Cảm ứng)
  useEffect(() => {
    if (variant !== 'floating') return;

    const handlePointerMove = (e: PointerEvent) => {
      if (dragStateRef.current) {
        const d = dragStateRef.current;
        const dx = e.clientX - d.startX;
        const dy = e.clientY - d.startY;
        const effH = isCollapsed ? 44 : boxSizeRef.current.height;
        const next = clampPos(d.origX + dx, d.origY + dy, boxSizeRef.current.width, effH);
        setBoxPos(next);
        return;
      }

      if (resizeStateRef.current) {
        const r = resizeStateRef.current;
        const dx = e.clientX - r.startX;
        const dy = e.clientY - r.startY;
        const { w: cw, h: ch } = getBounds();
        const curPos = boxPosRef.current || { x: Math.max(8, cw - r.origW - 12), y: 54 };
        const maxAvailW = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, cw - curPos.x - 8));
        const maxAvailH = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, ch - curPos.y - 8));

        const nextW =
          r.dir === 'e' || r.dir === 'se'
            ? Math.max(MIN_WIDTH, Math.min(maxAvailW, Math.round(r.origW + dx)))
            : r.origW;
        const nextH =
          r.dir === 's' || r.dir === 'se'
            ? Math.max(MIN_HEIGHT, Math.min(maxAvailH, Math.round(r.origH + dy)))
            : r.origH;

        setBoxSize({ width: nextW, height: nextH });
      }
    };

    const handlePointerEnd = () => {
      if (dragStateRef.current) {
        dragStateRef.current = null;
        if (boxPosRef.current) {
          try {
            localStorage.setItem(TOP3_POS_KEY, JSON.stringify(boxPosRef.current));
          } catch {}
        }
      }
      if (resizeStateRef.current) {
        resizeStateRef.current = null;
        try {
          localStorage.setItem(TOP3_SIZE_KEY, JSON.stringify(boxSizeRef.current));
        } catch {}
      }
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    window.addEventListener('pointerup', handlePointerEnd);
    window.addEventListener('pointercancel', handlePointerEnd);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerEnd);
      window.removeEventListener('pointercancel', handlePointerEnd);
    };
  }, [variant, clampPos, getBounds, isCollapsed]);

  const startDrag = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement)?.closest('button')) return;
    e.stopPropagation();
    const { w: cw } = getBounds();
    const cur = boxPosRef.current || { x: Math.max(8, cw - boxSizeRef.current.width - 12), y: 54 };
    if (!boxPosRef.current) setBoxPos(cur);
    dragStateRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: cur.x,
      origY: cur.y
    };
  };

  const startResize = (dir: ResizeDir) => (e: React.PointerEvent) => {
    e.stopPropagation();
    e.preventDefault();
    const { w: cw } = getBounds();
    if (!boxPosRef.current) {
      setBoxPos({ x: Math.max(8, cw - boxSizeRef.current.width - 12), y: 54 });
    }
    resizeStateRef.current = {
      dir,
      startX: e.clientX,
      startY: e.clientY,
      origW: boxSizeRef.current.width,
      origH: boxSizeRef.current.height
    };
  };

  const top3 = (roundResult?.topPlayers || []).slice(0, 3);
  const denoiserLabel = formatDenoiserLabel(voiceMicStatus);
  const isMicActive = Boolean(voiceMicStatus?.active);

  if (variant === 'floating') {
    if (!roundResult || top3.length === 0 || roundResult.timestamp === dismissedTs) {
      return null;
    }

    // Hệ số phóng to/thu nhỏ đồng bộ theo diện tích khung (kéo ngang, dọc hay kéo góc đều phóng to/nhỏ đồng bộ cả Tụ, Điểm & Lá bài)
    const widthScale = boxSize.width / DEFAULT_WIDTH;
    const heightScale = boxSize.height / DEFAULT_HEIGHT;
    const areaScale = Math.sqrt(widthScale * heightScale);
    const scale = Math.max(0.66, Math.min(2.35, areaScale));

    // Chiều cao khả dụng mỗi hàng để chữ Tụ + Điểm và lá bài luôn to tối đa mà không bao giờ bị cắt chữ
    const rowPadX = Math.max(8, Math.round(13 * scale));
    const rowPadY = Math.max(4, Math.round(6 * scale));
    const rowCount = Math.max(1, top3.length);
    const availBodyH = Math.max(110, boxSize.height - 54);
    const perRowInnerH = Math.max(30, (availBodyH - (rowCount - 1) * 6) / rowCount - rowPadY * 2 - 4);

    const maxLineFont = Math.max(12, Math.floor(perRowInnerH * 0.44));
    const badgeFontPx = Math.max(11, Math.min(Math.round(15 * scale), Math.floor(maxLineFont * 0.82)));
    const nameFontPx = Math.max(13, Math.min(Math.round(22 * scale), maxLineFont));
    const titleFontPx = Math.max(13, Math.min(Math.round(21 * scale), maxLineFont));
    const chipMaxH = Math.max(24, Math.floor(perRowInnerH * 0.92));
    const chipGap = Math.max(4, Math.round(7 * scale));

    const resolvedPos = boxPos || {
      x: Math.max(8, getBounds().w - boxSize.width - 12),
      y: 54
    };

    const floatingContent = (
      <div
        data-live-top3="true"
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onTouchStart={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        style={{
          position: 'absolute',
          left: `${resolvedPos.x}px`,
          top: `${resolvedPos.y}px`,
          width: `${boxSize.width}px`,
          height: isCollapsed ? 'auto' : `${boxSize.height}px`,
          zIndex: 99999990
        }}
        className="flex flex-col backdrop-blur-md bg-slate-950/92 border border-white/25 rounded-xl shadow-2xl overflow-hidden text-white select-none"
      >
        {/* Thanh tiêu đề kéo thả vị trí tự do */}
        <div
          onPointerDown={startDrag}
          style={{ touchAction: 'none' }}
          className="flex items-center justify-between px-2.5 py-1.5 bg-slate-900/95 border-b border-white/15 cursor-grab active:cursor-grabbing flex-shrink-0"
          title="Giữ và kéo để di chuyển bảng TOP 3"
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <GripHorizontal className="w-4 h-4 text-slate-400 flex-shrink-0" />
            <span className="text-xs font-black tracking-wider text-amber-300 truncate">
              TOP 3
            </span>
          </div>
          <div className="flex items-center gap-1 flex-shrink-0">
            {onToggleTing && (
              <button
                type="button"
                data-ting-toggle="true"
                onClick={onToggleTing}
                className={`w-6 h-6 rounded flex items-center justify-center ${
                  tingNeedsUnlock
                    ? 'bg-amber-500/30 text-amber-200 ring-1 ring-amber-400 animate-pulse'
                    : tingEnabled
                      ? 'bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30'
                      : 'bg-slate-800 text-slate-400 hover:bg-slate-700'
                }`}
                title={
                  tingNeedsUnlock
                    ? 'Chạm 1 lần để bật tiếng Ting trên iPad/Safari'
                    : tingEnabled
                      ? 'Đang bật tiếng Ting (bấm để tắt)'
                      : 'Đang tắt tiếng Ting (bấm để bật)'
                }
              >
                {tingEnabled ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
              </button>
            )}
            <button
              type="button"
              onClick={() => setIsCollapsed((v) => !v)}
              className="w-6 h-6 rounded bg-slate-800 hover:bg-slate-700 flex items-center justify-center text-slate-200"
              title={isCollapsed ? 'Mở rộng Top 3' : 'Thu gọn Top 3'}
            >
              {isCollapsed ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
            </button>
            <button
              type="button"
              onClick={() => setDismissedTs(roundResult.timestamp)}
              className="w-6 h-6 rounded bg-slate-800 hover:bg-red-600 flex items-center justify-center text-slate-200 hover:text-white"
              title="Ẩn bảng Top 3 ván này"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Nội dung 3 nhà cao nhất (kéo thân ô cũng di chuyển được, 3 hàng tự dàn đều chiều cao) */}
        {!isCollapsed && (
          <div
            onPointerDown={startDrag}
            style={{ touchAction: 'none' }}
            className="flex-1 min-h-0 p-2 flex flex-col gap-1.5 cursor-grab active:cursor-grabbing"
          >
            {top3.map((player, idx) => {
              const rankNum = idx + 1;
              const style = RANK_STYLES[rankNum] || RANK_STYLES[3];
              return (
                <div
                  key={`${player.name}-${idx}`}
                  style={{
                    paddingLeft: `${rowPadX}px`,
                    paddingRight: `${rowPadX}px`,
                    paddingTop: `${rowPadY}px`,
                    paddingBottom: `${rowPadY}px`
                  }}
                  className={`flex-1 min-h-0 rounded-lg border-2 flex items-center justify-between gap-2.5 ${style.bg} ${style.border}`}
                >
                  <div className="min-w-0 flex flex-col justify-center">
                    <div className="flex items-center gap-1.5">
                      <span
                        style={{ fontSize: `${badgeFontPx}px` }}
                        className={`font-black px-1.5 py-0.5 rounded leading-none flex-shrink-0 ${style.badge}`}
                      >
                        #{player.rank || rankNum}
                      </span>
                      <span
                        style={{ fontSize: `${nameFontPx}px` }}
                        className="font-black text-white leading-tight truncate"
                      >
                        {player.name}
                      </span>
                    </div>
                    <div
                      style={{ fontSize: `${titleFontPx}px` }}
                      className={`font-black leading-tight mt-0.5 truncate ${style.text}`}
                    >
                      {cleanResultTitle(player.resultTitle)}
                    </div>
                  </div>
                  {player.cards && player.cards.length > 0 && (
                    <div
                      style={{ gap: `${chipGap}px` }}
                      className="flex items-center flex-wrap justify-end flex-shrink-0"
                    >
                      {player.cards.slice(0, 6).map((c, ci) => (
                        <CardChip key={ci} card={c} scale={scale} maxHeightPx={chipMaxH} />
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* 3 tay cầm kéo thay đổi kích thước: cạnh phải (ngang), cạnh dưới (dọc), góc dưới-phải (cả 2 chiều) */}
        {!isCollapsed && (
          <>
            <div
              onPointerDown={startResize('e')}
              style={{ touchAction: 'none' }}
              className="absolute top-8 right-0 bottom-5 w-2.5 cursor-ew-resize hover:bg-amber-400/25 transition-colors"
              title="Kéo ngang để chỉnh độ rộng"
            />
            <div
              onPointerDown={startResize('s')}
              style={{ touchAction: 'none' }}
              className="absolute left-2 right-5 bottom-0 h-2.5 cursor-ns-resize hover:bg-amber-400/25 transition-colors"
              title="Kéo dọc để chỉnh chiều cao"
            />
            <div
              onPointerDown={startResize('se')}
              style={{ touchAction: 'none' }}
              className="absolute right-0 bottom-0 w-6 h-6 cursor-nwse-resize flex items-end justify-end p-1 group"
              title="Kéo góc này để phóng to / thu nhỏ khung TOP 3"
            >
              <svg
                width="12"
                height="12"
                viewBox="0 0 12 12"
                className="text-amber-300/80 group-hover:text-amber-200"
              >
                <path
                  d="M11 3L3 11M11 7L7 11M11 10.5L10.5 11"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                />
              </svg>
            </div>
          </>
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
              data-ting-toggle="true"
              onClick={onToggleTing}
              className={`px-2 py-1 rounded-lg border text-[11px] font-bold inline-flex items-center gap-1 transition-colors ${
                tingNeedsUnlock
                  ? 'bg-amber-500/25 hover:bg-amber-500/35 border-amber-400 text-amber-200 animate-pulse'
                  : tingEnabled
                    ? 'bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-400/50 text-emerald-300'
                    : 'bg-slate-800/90 hover:bg-slate-700/90 border-white/15 text-slate-400'
              }`}
              title={
                tingNeedsUnlock
                  ? 'Chạm 1 lần để bật tiếng Ting trên iPad/Safari'
                  : tingEnabled
                    ? 'Đang bật chuông Ting khi vào số & ra Top 3 (bấm để tắt)'
                    : 'Đang tắt tiếng Ting (bấm để bật & nghe thử)'
              }
            >
              {tingEnabled ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
              <span>{tingNeedsUnlock ? 'Chạm bật Ting' : tingEnabled ? 'Ting' : 'Tắt ting'}</span>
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
                className={`min-w-[30px] h-7 px-2 rounded-lg border font-black text-sm inline-flex items-center justify-center shadow-sm ${
                  card === '0' || card === '__hidden__'
                    ? 'bg-sky-400 border-sky-200 text-slate-950'
                    : 'bg-white border-red-300 text-red-600'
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
                      <span className={`text-sm font-black px-2 py-0.5 rounded leading-none ${style.badge}`}>
                        #{player.rank || rankNum}
                      </span>
                      <span className="text-lg sm:text-xl font-black text-white truncate">{player.name}</span>
                      {player.isLung && (
                        <span className="text-[11px] px-1.5 py-0.5 rounded bg-red-600 text-white font-black">
                          LỦNG
                        </span>
                      )}
                    </div>
                    <div className={`text-base sm:text-lg font-black mt-0.5 truncate ${style.text}`}>
                      {cleanResultTitle(player.resultTitle)}
                    </div>
                  </div>

                  {player.cards && player.cards.length > 0 && (
                    <div className="flex items-center gap-1.5 flex-wrap justify-end flex-shrink-0">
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
