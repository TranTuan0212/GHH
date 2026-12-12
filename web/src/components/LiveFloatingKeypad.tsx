import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Socket } from 'socket.io-client';
import { Delete, X, Move, RotateCcw, Check, Sparkles, Trophy } from 'lucide-react';
import { LiveRoundResultPayload, VoiceMicStatusPayload } from '../types';

interface LiveFloatingKeypadProps {
  isOpen: boolean;
  onClose: () => void;
  socket: Socket | null;
  currentRoomId: string;
  roomName?: string;
  container?: HTMLElement | null;
  syncedCards?: string[];
  roundResult?: LiveRoundResultPayload | null;
  voiceMicStatus?: VoiceMicStatusPayload | null;
}

export const LiveFloatingKeypad: React.FC<LiveFloatingKeypadProps> = ({
  isOpen,
  onClose,
  socket,
  currentRoomId,
  roomName,
  container,
  syncedCards,
  roundResult,
  voiceMicStatus
}) => {
  const [pressedCards, setPressedCards] = useState<string[]>(() => syncedCards || []);
  const [isSyncVoice, setIsSyncVoice] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('live_keypad_sync_voice');
      return saved !== null ? saved === 'true' : true;
    } catch {
      return true;
    }
  });

  // Đồng bộ trực tiếp với danh sách số của phòng khi chuyển Fullscreen hoặc F5
  useEffect(() => {
    if (Array.isArray(syncedCards)) {
      setPressedCards(syncedCards);
    }
  }, [syncedCards]);

  // Lắng nghe các lá bài được đọc bằng giọng nói từ App điện thoại / Server Voice AI truyền về Realtime
  useEffect(() => {
    if (!socket || !isSyncVoice || Array.isArray(syncedCards)) return;

    const handleRemoteCard = (data: { cardValue?: string; action?: string; roomId?: string }) => {
      if (data.roomId && currentRoomId && data.roomId !== currentRoomId) {
        return;
      }

      const action = data.action || 'ADD';
      if (action === 'ADD' && data.cardValue) {
        const val = data.cardValue === '__hidden__' ? '0' : data.cardValue;
        setPressedCards(prev => [...prev, val]);
      } else if (action === 'DELETE') {
        setPressedCards(prev => prev.slice(0, -1));
      } else if (action === 'CLEAR') {
        setPressedCards([]);
      }
    };

    const handleCardsCleared = (data?: { roomId?: string }) => {
      if (data?.roomId && currentRoomId && data.roomId !== currentRoomId) return;
      setPressedCards([]);
    };

    socket.on('remote_card_received', handleRemoteCard);
    socket.on('cards_cleared', handleCardsCleared);
    socket.on('round_finished', handleCardsCleared);
    return () => {
      socket.off('remote_card_received', handleRemoteCard);
      socket.off('cards_cleared', handleCardsCleared);
      socket.off('round_finished', handleCardsCleared);
    };
  }, [socket, isSyncVoice, currentRoomId, syncedCards]);

  const [position, setPosition] = useState<{ x: number; y: number }>(() => {
    try {
      const saved = localStorage.getItem('live_keypad_pos');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
          return parsed;
        }
      }
    } catch {}
    return { x: 24, y: 70 };
  });

  // Khi mở bảng, phục hồi chuẩn xác vị trí người dùng đã đặt từ localStorage
  useEffect(() => {
    if (isOpen) {
      try {
        const saved = localStorage.getItem('live_keypad_pos');
        if (saved) {
          const parsed = JSON.parse(saved);
          if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
            const screenW = window?.innerWidth || 1000;
            const screenH = window?.innerHeight || 800;
            const safeX = Math.max(0, Math.min(parsed.x, screenW - 80));
            const safeY = Math.max(0, Math.min(parsed.y, screenH - 80));
            setPosition({ x: safeX, y: safeY });
            return;
          }
        }
      } catch {}
    }
  }, [isOpen]);

  const keypadRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number }>(() => {
    try {
      const saved = localStorage.getItem('live_keypad_size');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (typeof parsed.width === 'number' && typeof parsed.height === 'number') {
          return {
            width: Math.max(200, Math.min(parsed.width, 650)),
            height: Math.max(160, Math.min(parsed.height, 500))
          };
        }
      }
    } catch {}
    return { width: 280, height: 260 };
  });

  const isDraggingRef = useRef(false);
  const dragStartRef = useRef<{ clientX: number; clientY: number; posX: number; posY: number } | null>(null);

  const isResizingRef = useRef(false);
  const resizeStartRef = useRef<{ clientX: number; clientY: number; w: number; h: number } | null>(null);

  const pinchStartRef = useRef<{ dist: number; w: number; h: number } | null>(null);
  const displayScrollRef = useRef<HTMLDivElement>(null);
  const voiceGridScrollRef = useRef<HTMLDivElement>(null);

  // Auto scroll right/bottom when new card is pressed
  useEffect(() => {
    if (displayScrollRef.current) {
      displayScrollRef.current.scrollLeft = displayScrollRef.current.scrollWidth;
    }
    if (voiceGridScrollRef.current) {
      voiceGridScrollRef.current.scrollTop = voiceGridScrollRef.current.scrollHeight;
    }
  }, [pressedCards]);

  // 1. CẢM ỨNG CHẠM TOUCH (Kéo 1 ngón & Pinch 2 ngón trực tiếp)
  const handleKeypadTouchStart = (e: React.TouchEvent) => {
    e.stopPropagation();
    if (e.touches.length === 2) {
      // 2 ngón tay: Kích hoạt Pinch Zoom
      isDraggingRef.current = false;
      isResizingRef.current = false;
      const t1 = e.touches[0];
      const t2 = e.touches[1];
      const dist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
      pinchStartRef.current = {
        dist: Math.max(10, dist),
        w: size.width,
        h: size.height
      };
      return;
    }

    if (e.touches.length === 1) {
      const target = e.target as HTMLElement;
      // Bấm vào nút thì không kéo
      if (target.closest('button')) {
        return;
      }
      // Chạm góc kéo resize
      if (target.closest('[data-resize-handle="true"]')) {
        isResizingRef.current = true;
        resizeStartRef.current = {
          clientX: e.touches[0].clientX,
          clientY: e.touches[0].clientY,
          w: size.width,
          h: size.height
        };
        return;
      }
      // Chạm thanh tiêu đề hoặc nền để KÉO BẢNG ĐI
      isDraggingRef.current = true;
      dragStartRef.current = {
        clientX: e.touches[0].clientX,
        clientY: e.touches[0].clientY,
        posX: position.x,
        posY: position.y
      };
    }
  };

  const handleKeypadTouchMove = (e: React.TouchEvent) => {
    e.stopPropagation();
    if (e.cancelable) e.preventDefault();

    // 2 ngón tay: Co giãn kích thước bảng
    if (e.touches.length === 2 && pinchStartRef.current) {
      const t1 = e.touches[0];
      const t2 = e.touches[1];
      const dist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
      const ratio = dist / pinchStartRef.current.dist;
      const containerW = container ? container.getBoundingClientRect().width : (window?.innerWidth || 1000);
      const containerH = container ? container.getBoundingClientRect().height : (window?.innerHeight || 800);
      const maxW = Math.max(260, containerW - 10);
      const maxH = Math.max(200, containerH - 10);
      const newW = Math.round(Math.max(200, Math.min(maxW, pinchStartRef.current.w * ratio)));
      const newH = Math.round(Math.max(160, Math.min(maxH, pinchStartRef.current.h * ratio)));
      const nextSize = { width: newW, height: newH };
      setSize(nextSize);
      try { localStorage.setItem('live_keypad_size', JSON.stringify(nextSize)); } catch {}
      return;
    }

    // 1 ngón tay: Kéo di chuyển bảng
    if (e.touches.length === 1) {
      const t = e.touches[0];
      if (isDraggingRef.current && dragStartRef.current) {
        const dx = t.clientX - dragStartRef.current.clientX;
        const dy = t.clientY - dragStartRef.current.clientY;
        const containerW = container ? container.getBoundingClientRect().width : (window?.innerWidth || 1000);
        const containerH = container ? container.getBoundingClientRect().height : (window?.innerHeight || 800);
        const actualW = keypadRef.current?.offsetWidth || size.width;
        const actualH = keypadRef.current?.offsetHeight || size.height;
        const maxX = Math.max(0, containerW - actualW);
        const maxY = Math.max(0, containerH - actualH);
        const nextX = Math.round(Math.max(0, Math.min(dragStartRef.current.posX + dx, maxX)));
        const nextY = Math.round(Math.max(0, Math.min(dragStartRef.current.posY + dy, maxY)));
        setPosition({ x: nextX, y: nextY });
        try { localStorage.setItem('live_keypad_pos', JSON.stringify({ x: nextX, y: nextY })); } catch {}
        return;
      }

      // 1 ngón tay kéo góc resize
      if (isResizingRef.current && resizeStartRef.current) {
        const deltaX = t.clientX - resizeStartRef.current.clientX;
        const deltaY = t.clientY - resizeStartRef.current.clientY;
        const containerW = container ? container.getBoundingClientRect().width : (window?.innerWidth || 1000);
        const containerH = container ? container.getBoundingClientRect().height : (window?.innerHeight || 800);
        const maxW = Math.max(260, containerW - position.x);
        const maxH = Math.max(200, containerH - position.y);
        const newW = Math.round(Math.max(200, Math.min(maxW, resizeStartRef.current.w + deltaX)));
        const newH = Math.round(Math.max(160, Math.min(maxH, resizeStartRef.current.h + deltaY)));
        const nextSize = { width: newW, height: newH };
        setSize(nextSize);
        try { localStorage.setItem('live_keypad_size', JSON.stringify(nextSize)); } catch {}
      }
    }
  };

  const handleKeypadTouchEnd = (e: React.TouchEvent) => {
    e.stopPropagation();
    if (e.touches.length === 0) {
      isDraggingRef.current = false;
      isResizingRef.current = false;
      dragStartRef.current = null;
      resizeStartRef.current = null;
      pinchStartRef.current = null;
    }
  };

  // 2. CHUỘT MOUSE (kéo trên máy tính PC/Laptop)
  const handleDragMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    isDraggingRef.current = true;
    dragStartRef.current = {
      clientX: e.clientX,
      clientY: e.clientY,
      posX: position.x,
      posY: position.y
    };
  };

  const handleResizeMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    isResizingRef.current = true;
    resizeStartRef.current = {
      clientX: e.clientX,
      clientY: e.clientY,
      w: size.width,
      h: size.height
    };
  };

  useEffect(() => {
    const handleWindowMouseMove = (e: MouseEvent) => {
      if (isDraggingRef.current && dragStartRef.current) {
        const dx = e.clientX - dragStartRef.current.clientX;
        const dy = e.clientY - dragStartRef.current.clientY;
        const containerW = container ? container.getBoundingClientRect().width : (window?.innerWidth || 1000);
        const containerH = container ? container.getBoundingClientRect().height : (window?.innerHeight || 800);
        const actualW = keypadRef.current?.offsetWidth || size.width;
        const actualH = keypadRef.current?.offsetHeight || size.height;
        const maxX = Math.max(0, containerW - actualW);
        const maxY = Math.max(0, containerH - actualH);
        const nextX = Math.round(Math.max(0, Math.min(dragStartRef.current.posX + dx, maxX)));
        const nextY = Math.round(Math.max(0, Math.min(dragStartRef.current.posY + dy, maxY)));
        setPosition({ x: nextX, y: nextY });
        try { localStorage.setItem('live_keypad_pos', JSON.stringify({ x: nextX, y: nextY })); } catch {}
      } else if (isResizingRef.current && resizeStartRef.current) {
        const deltaX = e.clientX - resizeStartRef.current.clientX;
        const deltaY = e.clientY - resizeStartRef.current.clientY;
        const containerW = container ? container.getBoundingClientRect().width : (window?.innerWidth || 1000);
        const containerH = container ? container.getBoundingClientRect().height : (window?.innerHeight || 800);
        const maxW = Math.max(260, containerW - position.x);
        const maxH = Math.max(200, containerH - position.y);
        const newW = Math.round(Math.max(200, Math.min(maxW, resizeStartRef.current.w + deltaX)));
        const newH = Math.round(Math.max(160, Math.min(maxH, resizeStartRef.current.h + deltaY)));
        const nextSize = { width: newW, height: newH };
        setSize(nextSize);
        try { localStorage.setItem('live_keypad_size', JSON.stringify(nextSize)); } catch {}
      }
    };

    const handleWindowMouseUp = () => {
      isDraggingRef.current = false;
      isResizingRef.current = false;
      dragStartRef.current = null;
      resizeStartRef.current = null;
    };

    window.addEventListener('mousemove', handleWindowMouseMove, { capture: true });
    window.addEventListener('mouseup', handleWindowMouseUp, { capture: true });
    return () => {
      window.removeEventListener('mousemove', handleWindowMouseMove, { capture: true });
      window.removeEventListener('mouseup', handleWindowMouseUp, { capture: true });
    };
  }, [position, size]);

  // Press a number (0..13)
  const handleCardClick = (val: string) => {
    if (!Array.isArray(syncedCards)) {
      setPressedCards(prev => [...prev, val]);
    }
    if (socket) {
      socket.emit('live_remote_card', {
        cardValue: val === '0' ? '__hidden__' : val,
        action: 'ADD',
        roomId: currentRoomId,
        source: 'WEB'
      });
    }
  };

  // Delete last pressed card (Undo)
  const handleDeleteClick = () => {
    if (pressedCards.length === 0) return;
    if (!Array.isArray(syncedCards)) {
      setPressedCards(prev => prev.slice(0, -1));
    }
    if (socket) {
      socket.emit('live_remote_card', {
        action: 'DELETE',
        roomId: currentRoomId,
        source: 'WEB'
      });
    }
  };

  // Reset entire round
  const handleResetRound = () => {
    if (!Array.isArray(syncedCards)) {
      setPressedCards([]);
    }
    if (socket) {
      socket.emit('live_remote_card', {
        action: 'CLEAR',
        roomId: currentRoomId,
        source: 'WEB'
      });
    }
  };

  const handleContainerMouseDown = (e: React.MouseEvent) => {
    e.stopPropagation();
    const target = e.target as HTMLElement;
    if (target.closest('button') || target.closest('[data-resize-handle="true"]')) {
      return;
    }
    handleDragMouseDown(e);
  };

  const getCardDisplayName = (card: string): string => {
    switch (card) {
      case '1': return 'A';
      case '11': return 'J';
      case '12': return 'Q';
      case '13': return 'K';
      default: return card;
    }
  };

  if (!isOpen) return null;

  const content = (
    <div
      ref={keypadRef}
      data-live-keypad="true"
      onTouchStart={handleKeypadTouchStart}
      onTouchMove={handleKeypadTouchMove}
      onTouchEnd={handleKeypadTouchEnd}
      onMouseDown={handleContainerMouseDown}
      onDoubleClick={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      style={{
        position: 'absolute',
        left: `${position.x}px`,
        top: `${position.y}px`,
        width: `${size.width}px`,
        height: `${size.height}px`,
        zIndex: 99999999,
        touchAction: 'none'
      }}
      className="backdrop-blur-md bg-black/85 border border-white/30 rounded-2xl shadow-2xl flex flex-col select-none overflow-hidden transition-all duration-75 cursor-move active:cursor-grabbing p-2 gap-1.5"
    >
      {isSyncVoice ? (
        /* ================= GIAO DIỆN CHUYÊN DỤNG CHO GIỌNG NÓI (5 CON / HÀNG) ================= */
        <>
          {/* Thanh tiêu đề mini chế độ giọng nói */}
          <div className="flex items-center justify-between gap-1 flex-shrink-0 cursor-move border-b border-white/10 pb-1.5 px-0.5">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className={`w-2 h-2 rounded-full flex-shrink-0 ${voiceMicStatus?.active ? 'bg-emerald-400 animate-ping' : 'bg-emerald-400 animate-pulse'}`} />
              <span className="text-[11px] font-bold text-emerald-300 flex-shrink-0">
                {voiceMicStatus?.active
                  ? (voiceMicStatus.activeDenoiser?.includes('apple_hw') ? '🎙️ Apple HW' : '🎙️ Discord AI')
                  : '🎙️ Giọng nói'}
              </span>
              {roomName && (
                <span className="text-[9px] px-1 py-0.5 rounded bg-amber-400/20 text-amber-300 font-mono font-bold truncate max-w-[65px]" title={`Tài khoản: ${roomName}`}>
                  {roomName}
                </span>
              )}
            </div>

            <div className="flex items-center gap-1 flex-shrink-0">
              {/* Nút Xóa 1 lá vừa đọc */}
              {pressedCards.length > 0 && (
                <button
                  type="button"
                  onClick={handleDeleteClick}
                  className="h-6 px-1.5 rounded bg-amber-950/80 hover:bg-amber-900 border border-amber-500/50 text-amber-200 hover:text-white text-[10px] font-bold flex items-center gap-0.5 transition-colors cursor-pointer"
                  title="Xóa lá bài vừa đọc (Hoàn tác)"
                >
                  <Delete className="w-3 h-3 text-amber-300" />
                </button>
              )}

              {/* Nút Reset toàn bộ ván */}
              <button
                type="button"
                onClick={handleResetRound}
                className="h-6 px-1.5 rounded bg-red-600/80 hover:bg-red-500 border border-red-400 text-white text-[10px] font-bold flex items-center gap-0.5 transition-colors cursor-pointer"
                title="Reset toàn bộ ván bài"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Reset</span>
              </button>

              {/* Nút chuyển về bàn phím bấm tay */}
              <button
                type="button"
                onClick={() => {
                  setIsSyncVoice(false);
                  try { localStorage.setItem('live_keypad_sync_voice', 'false'); } catch {}
                }}
                className="h-6 px-1.5 rounded bg-slate-800 hover:bg-slate-700 border border-white/20 text-slate-300 hover:text-white text-[10px] font-bold flex items-center gap-1 transition-colors cursor-pointer"
                title="Chuyển sang chế độ bàn phím bấm tay"
              >
                <span>⌨️ Phím</span>
              </button>

              {/* Nút đóng */}
              <button
                type="button"
                onClick={onClose}
                className="w-6 h-6 rounded bg-slate-800 hover:bg-red-600 text-slate-300 hover:text-white border border-white/10 transition-colors flex items-center justify-center cursor-pointer"
                title="Đóng bảng"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          </div>

          {/* Lưới hiển thị các lá bài: Cứ 5 con một hàng */}
          <div
            ref={voiceGridScrollRef}
            className="grid grid-cols-5 gap-1.5 max-h-[250px] overflow-y-auto no-scrollbar py-0.5"
          >
            {pressedCards.length === 0 ? (
              <div className="col-span-5 py-4 text-center text-slate-400 text-xs italic select-none">
                🎙️ Đang đợi đọc bài từ App...
              </div>
            ) : (
              pressedCards.map((card, idx) => {
                const displayName = getCardDisplayName(card);
                return (
                  <div
                    key={idx}
                    style={{ minHeight: `${Math.max(26, Math.min(52, Math.round(size.width / 7.5)))}px`, fontSize: `${Math.max(11, Math.min(20, Math.round(size.width / 20)))}px` }}
                    className={`rounded-lg border font-black flex items-center justify-center shadow-md animate-fadeIn transition-all select-none ${
                      card === '0'
                        ? 'bg-blue-900/80 border-blue-400/80 text-blue-200 shadow-[0_0_8px_rgba(59,130,246,0.3)]'
                        : card === '13' || card === 'K'
                        ? 'bg-slate-800/90 border-amber-400/60 text-amber-300'
                        : card === '12' || card === 'Q'
                        ? 'bg-slate-800/90 border-pink-400/60 text-pink-300'
                        : card === '11' || card === 'J'
                        ? 'bg-slate-800/90 border-cyan-400/60 text-cyan-300'
                        : card === '1' || card === 'A'
                        ? 'bg-slate-800/90 border-emerald-400/60 text-emerald-300'
                        : 'bg-slate-800/90 border-white/25 text-white hover:border-amber-400'
                    }`}
                  >
                    {displayName}
                  </div>
                );
              })
            )}
          </div>

          {/* Tóm tắt nhanh Top 3 nhà cao nhất ngay dưới lưới số khi có kết quả */}
          {roundResult && roundResult.topPlayers && roundResult.topPlayers.length > 0 && (
            <div className="mt-auto pt-1 border-t border-amber-400/30 space-y-1 flex-shrink-0">
              <div className="flex items-center gap-1 text-[10px] font-black text-amber-300">
                <Trophy className="w-3 h-3 text-amber-400" />
                <span>TOP 3 CAO NHẤT</span>
              </div>
              <div className="grid grid-cols-3 gap-1">
                {roundResult.topPlayers.slice(0, 3).map((p, idx) => (
                  <div
                    key={`${p.name}-${idx}`}
                    className={`rounded-md px-1.5 py-1 border text-center ${
                      idx === 0
                        ? 'bg-amber-500/25 border-amber-400/70 text-amber-200'
                        : idx === 1
                        ? 'bg-slate-400/20 border-slate-300/50 text-slate-100'
                        : 'bg-orange-500/20 border-orange-400/50 text-orange-200'
                    }`}
                  >
                    <div className="text-[10px] font-black truncate">
                      {idx === 0 ? '🥇' : idx === 1 ? '🥈' : '🥉'} {p.name}
                    </div>
                    <div className="text-[9px] font-bold truncate opacity-90">{p.resultTitle}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      ) : (
        /* ================= GIAO DIỆN BÀN PHÍM BẤM TAY 16 NÚT ================= */
        <>
          {/* 1. Màn hình hiển thị số + Tên user + Nút đóng (1 hàng duy nhất) */}
          <div className="flex items-center gap-1.5 flex-shrink-0 cursor-move">
            <div
              ref={displayScrollRef}
              className="flex-1 h-8 px-1.5 py-0.5 rounded-lg bg-black/60 border border-white/20 flex items-center gap-1 overflow-x-auto no-scrollbar shadow-inner"
            >
              {pressedCards.length === 0 ? (
                <span className="text-slate-400 text-[11px] font-medium px-1 italic select-none">
                  Chưa bấm số nào
                </span>
              ) : (
                pressedCards.map((card, idx) => (
                  <div
                    key={idx}
                    className="w-6.5 h-6.5 flex-shrink-0 rounded-md bg-slate-800/90 border border-white/30 text-white font-black text-xs flex items-center justify-center shadow-md animate-fadeIn"
                  >
                    {getCardDisplayName(card)}
                  </div>
                ))
              )}
            </div>

            {/* Nút công tắc Bật/Tắt Đồng bộ Giọng Nói Realtime */}
            <button
              type="button"
              onClick={() => {
                const next = !isSyncVoice;
                setIsSyncVoice(next);
                try { localStorage.setItem('live_keypad_sync_voice', String(next)); } catch {}
              }}
              className="h-7 px-1.5 rounded-md text-[10px] font-bold border flex items-center gap-1 transition-all flex-shrink-0 cursor-pointer bg-slate-800/80 border-slate-600 text-slate-400 hover:text-white"
              title="Chạm để BẬT chế độ nhận bài bằng giọng nói"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-slate-500" />
              <span>🎙️ Đồng bộ</span>
            </button>

            {roomName && (
              <span className="text-[10px] px-1.5 py-1 rounded-md bg-amber-400/20 text-amber-300 font-mono font-bold border border-amber-400/30 flex-shrink-0" title="Tài khoản nhận số">
                {roomName}
              </span>
            )}

            <button
              type="button"
              onClick={onClose}
              className="w-7 h-7 rounded-md bg-slate-800/80 hover:bg-red-600 text-slate-300 hover:text-white border border-white/10 transition-colors flex items-center justify-center flex-shrink-0 cursor-pointer"
              title="Đóng bảng nhập"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* 2. Hàng chức năng 4 cột: 0 (Xanh), 13 (Xám), Xóa (Cam) và Reset (Đỏ) */}
          <div className="grid grid-cols-4 gap-1.5 flex-shrink-0">
            {/* Nút 0 */}
            <button
              type="button"
              onClick={() => handleCardClick('0')}
              className="h-8.5 rounded-lg bg-blue-900/80 hover:bg-blue-800 active:scale-95 border border-blue-400/60 text-blue-200 hover:text-white font-black text-base flex items-center justify-center shadow-md transition-all cursor-pointer"
              title="Bấm số 0 (Lá bài ẩn)"
            >
              0
            </button>

            {/* Nút 13 */}
            <button
              type="button"
              onClick={() => handleCardClick('13')}
              className="h-8.5 rounded-lg bg-slate-800/90 hover:bg-slate-700 active:scale-95 border border-white/25 hover:border-amber-400 text-white font-black text-base flex items-center justify-center shadow-md transition-all cursor-pointer"
              title="Bấm số 13"
            >
              13
            </button>

            {/* Nút Xóa */}
            <button
              type="button"
              onClick={handleDeleteClick}
              className="h-8.5 rounded-lg bg-amber-950/80 hover:bg-amber-900 active:scale-95 border border-amber-500/60 text-amber-200 hover:text-white font-bold text-xs flex items-center justify-center space-x-1 shadow-md transition-all cursor-pointer"
              title="Xóa lùi 1 số vừa nhập (Hoàn tác)"
            >
              <Delete className="w-3.5 h-3.5 text-amber-300" />
              <span>Xóa</span>
            </button>

            {/* Nút Reset đỏ */}
            <button
              type="button"
              onClick={handleResetRound}
              className="h-8.5 rounded-lg bg-red-600/90 hover:bg-red-500 active:scale-95 border border-red-400 text-white font-bold text-xs flex items-center justify-center space-x-1 shadow-md transition-all cursor-pointer"
              title="Reset toàn bộ số đã bấm và reset ván bài trên App"
            >
              <RotateCcw className="w-3.5 h-3.5 text-white" />
              <span>Reset</span>
            </button>
          </div>

          {/* 3. Lưới 4 cột: 1 -> 12 (3 hàng x 4 cột) */}
          <div className="grid grid-cols-4 gap-1.5 flex-1 min-h-0">
            {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((num) => (
              <button
                key={num}
                type="button"
                onClick={() => handleCardClick(String(num))}
                className="rounded-lg bg-slate-900/80 hover:bg-slate-800/95 active:scale-95 border border-white/25 hover:border-amber-400 text-white font-bold text-base flex items-center justify-center shadow-md transition-all cursor-pointer"
                title={`Bấm số ${num}`}
              >
                {num}
              </button>
            ))}
          </div>


        </>
      )}
          {/* Resize Handle ở góc dưới bên phải */}
          <div
            data-resize-handle="true"
            onMouseDown={handleResizeMouseDown}
            className="absolute bottom-1 right-1 w-6 h-6 flex items-center justify-center cursor-se-resize text-slate-400 hover:text-amber-400 transition-colors"
            title="Kéo góc để phóng to/thu nhỏ kích thước bảng phím"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor">
              <path d="M10 0L10 10L0 10Z" opacity="0.5" />
              <circle cx="8.5" cy="8.5" r="1.2" />
              <circle cx="5.5" cy="8.5" r="1.2" />
              <circle cx="8.5" cy="5.5" r="1.2" />
            </svg>
          </div>
    </div>
  );

  if (typeof document === 'undefined') return null;
  const target = container || (document.fullscreenElement as HTMLElement) || document.body;
  return createPortal(content, target);
};
