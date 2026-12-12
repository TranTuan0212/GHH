import React, { useEffect, useState, useCallback } from 'react';
import { Mic, Plus, RefreshCw, Trash2, X, AlertCircle } from 'lucide-react';
import { User } from '../types';

interface CardAliasDef {
  value: string;
  label: string;
  name: string;
  coreWords: string[];
}

const CARD_DEFS: CardAliasDef[] = [
  { value: '1', label: 'A', name: 'Át / Một', coreWords: ['một', 'xì', 'sì', 'c', 'át', 'ách'] },
  { value: '2', label: '2', name: 'Hai', coreWords: ['hai', 'heo'] },
  { value: '3', label: '3', name: 'Ba', coreWords: ['ba'] },
  { value: '4', label: '4', name: 'Bốn', coreWords: ['bốn', 'tư'] },
  { value: '5', label: '5', name: 'Năm', coreWords: ['năm', 'lăm'] },
  { value: '6', label: '6', name: 'Sáu', coreWords: ['sáu', 'xáu'] },
  { value: '7', label: '7', name: 'Bảy', coreWords: ['bảy', 'bẩy', 'bậy'] },
  { value: '8', label: '8', name: 'Tám', coreWords: ['tám'] },
  { value: '9', label: '9', name: 'Chín', coreWords: ['chín', 'chinh'] },
  { value: '10', label: '10', name: 'Mười', coreWords: ['mười', 'chục'] },
  { value: '11', label: 'J', name: 'Bồi (J)', coreWords: ['bồi', 'ri', 'ji', 'zi', 'gi', 'di', 'j'] },
  { value: '12', label: 'Q', name: 'Đầm (Q)', coreWords: ['đầm', 'quy', 'qui'] },
  { value: '13', label: 'K', name: 'Già (K)', coreWords: ['già', 'dà', 'dạ', 'ca', 'ka', 'k'] },
  { value: '__hidden__', label: '0', name: 'Ẩn / Không', coreWords: ['ẩn', 'không', 'bỏ', 'úp'] }
];

interface RoomVoiceAliasesModalProps {
  targetUser: User | null;
  token: string;
  socket?: any;
  onClose: () => void;
}

export const RoomVoiceAliasesModal: React.FC<RoomVoiceAliasesModalProps> = ({
  targetUser,
  token,
  socket,
  onClose
}) => {
  const [aliases, setAliases] = useState<Record<string, string[]>>({});
  const [wordCount, setWordCount] = useState(0);
  const [updatedAt, setUpdatedAt] = useState(0);
  const [loading, setLoading] = useState(false);
  const [savingCard, setSavingCard] = useState<string | null>(null);
  const [onlyShowAdded, setOnlyShowAdded] = useState(false);
  const [newWordByCard, setNewWordByCard] = useState<Record<string, string>>({});
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  const loadAliases = useCallback(async () => {
    if (!targetUser || !token) return;
    setLoading(true);
    setErrorMsg(null);
    try {
      const resp = await fetch(`/api/voice/aliases?roomId=${encodeURIComponent(targetUser.id)}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) {
        setErrorMsg(data?.error || 'Không tải được từ đồng âm từ Voice Worker.');
      } else {
        setAliases(data.aliases || {});
        setWordCount(Number(data.wordCount || 0));
        setUpdatedAt(Number(data.updatedAt || 0));
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Lỗi kết nối Server.');
    } finally {
      setLoading(false);
    }
  }, [targetUser, token]);

  useEffect(() => {
    if (!targetUser) return;
    setNoticeMsg(null);
    setNewWordByCard({});
    loadAliases();
  }, [targetUser, loadAliases]);

  useEffect(() => {
    if (!socket || !targetUser) return;
    const handleUpdated = (payload: any) => {
      if (payload?.roomId && payload.roomId !== targetUser.id) return;
      if (payload?.aliases && typeof payload.aliases === 'object') {
        setAliases(payload.aliases);
        setWordCount(Number(payload.wordCount || 0));
        setUpdatedAt(Number(payload.updatedAt || Date.now()));
      }
    };
    socket.on('voice_aliases_updated', handleUpdated);
    return () => {
      socket.off('voice_aliases_updated', handleUpdated);
    };
  }, [socket, targetUser]);

  if (!targetUser) return null;

  const updateCardWords = async (cardValue: string, nextWords: string[], addedCandidate?: string) => {
    setSavingCard(cardValue);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const resp = await fetch('/api/voice/aliases', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          roomId: targetUser.id,
          cardValue,
          words: nextWords,
          merge: true
        })
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) {
        setErrorMsg(data?.error || 'Không lưu được thay đổi.');
        return;
      }
      const savedMap: Record<string, string[]> = data.aliases || {};
      setAliases(savedMap);
      setWordCount(Number(data.wordCount || 0));
      setUpdatedAt(Number(data.updatedAt || Date.now()));
      if (addedCandidate) {
        const savedList = savedMap[cardValue] || [];
        if (!savedList.includes(addedCandidate)) {
          setNoticeMsg(
            `Từ "${addedCandidate}" bị bỏ qua (trùng từ lõi của lá khác hoặc thuộc nhóm thán từ bị chặn).`
          );
        }
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Lỗi kết nối Server.');
    } finally {
      setSavingCard(null);
    }
  };

  const handleAddWord = (cardValue: string) => {
    const raw = (newWordByCard[cardValue] || '').trim().toLowerCase();
    if (!raw || raw.includes(' ')) return;
    const current = aliases[cardValue] || [];
    if (current.includes(raw)) {
      setNewWordByCard((prev) => ({ ...prev, [cardValue]: '' }));
      return;
    }
    setNewWordByCard((prev) => ({ ...prev, [cardValue]: '' }));
    updateCardWords(cardValue, [...current, raw], raw);
  };

  const handleRemoveWord = (cardValue: string, wordToRemove: string) => {
    const current = aliases[cardValue] || [];
    updateCardWords(
      cardValue,
      current.filter((w) => w !== wordToRemove)
    );
  };

  const handleClearAll = async () => {
    if (!window.confirm(`Xóa sạch toàn bộ từ đồng âm đã add của "${targetUser.username}"?`)) return;
    setLoading(true);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const resp = await fetch(`/api/voice/aliases?roomId=${encodeURIComponent(targetUser.id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) {
        setErrorMsg(data?.error || 'Không xóa được từ đồng âm.');
      } else {
        setAliases({});
        setWordCount(0);
        setUpdatedAt(Number(data.updatedAt || Date.now()));
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Lỗi kết nối Server.');
    } finally {
      setLoading(false);
    }
  };

  const visibleCards = onlyShowAdded
    ? CARD_DEFS.filter((c) => (aliases[c.value] || []).length > 0)
    : CARD_DEFS;

  return (
    <div className="fixed inset-0 bg-slate-950/85 backdrop-blur-md flex items-center justify-center p-2.5 sm:p-4 z-50">
      <div className="glass-panel max-w-4xl w-full max-h-[90vh] flex flex-col rounded-2xl border border-indigo-500/35 shadow-2xl overflow-hidden bg-slate-950/95">
        {/* Header */}
        <div className="px-4 py-3 border-b border-white/10 bg-slate-900/90 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-indigo-500/20 border border-indigo-400/40 flex items-center justify-center shrink-0">
              <Mic className="w-4 h-4 text-indigo-300" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm sm:text-base font-black text-white flex items-center gap-2 flex-wrap">
                <span>Từ Đồng Âm Giọng Nói:</span>
                <span className="font-mono text-indigo-300">{targetUser.username}</span>
                <span className="px-2 py-0.5 rounded-md text-xs font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-400/40">
                  {wordCount} từ đã add
                </span>
              </h3>
              <p className="text-[11px] text-slate-400">
                {updatedAt > 0
                  ? `Cập nhật lúc ${new Date(updatedAt).toLocaleString('vi-VN')} • Đồng bộ tức thì xuống iPhone`
                  : 'Chưa có từ tự add — hiện đang dùng bộ từ chuẩn mặc định'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              type="button"
              onClick={() => setOnlyShowAdded((v) => !v)}
              className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border transition-all cursor-pointer ${
                onlyShowAdded
                  ? 'bg-emerald-500/20 text-emerald-200 border-emerald-400/50'
                  : 'bg-slate-800 text-slate-300 border-white/10 hover:text-white'
              }`}
            >
              {onlyShowAdded ? 'Đang lọc: Lá đã add' : 'Hiện đủ 14 lá'}
            </button>

            <button
              type="button"
              onClick={loadAliases}
              disabled={loading}
              className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold inline-flex items-center gap-1 border border-white/10 cursor-pointer"
              title="Tải lại từ Server1"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>Tải lại</span>
            </button>

            {wordCount > 0 && (
              <button
                type="button"
                onClick={handleClearAll}
                disabled={loading}
                className="px-2.5 py-1.5 rounded-lg bg-red-600/25 hover:bg-red-600/45 text-red-200 border border-red-500/40 text-xs font-bold inline-flex items-center gap-1 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Xóa hết</span>
              </button>
            )}

            <button
              type="button"
              onClick={onClose}
              className="w-8 h-8 rounded-lg bg-slate-800 hover:bg-red-600 text-slate-300 hover:text-white flex items-center justify-center cursor-pointer"
              title="Đóng"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Alerts */}
        {(errorMsg || noticeMsg) && (
          <div className="px-4 pt-2.5 space-y-1.5">
            {errorMsg && (
              <div className="px-3 py-2 rounded-xl bg-red-500/15 border border-red-500/40 text-red-200 text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{errorMsg}</span>
              </div>
            )}
            {noticeMsg && (
              <div className="px-3 py-2 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-200 text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{noticeMsg}</span>
              </div>
            )}
          </div>
        )}

        {/* Body: 14 cards list */}
        <div className="p-3 sm:p-4 overflow-y-auto space-y-2.5">
          {visibleCards.length === 0 ? (
            <div className="py-10 text-center text-slate-400 text-sm">
              Tài khoản <strong className="text-white">{targetUser.username}</strong> chưa add thêm từ đồng âm nào.
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              {visibleCards.map((card) => {
                const addedWords = aliases[card.value] || [];
                const isBusy = savingCard === card.value;
                return (
                  <div
                    key={card.value}
                    className={`rounded-xl border p-3 space-y-2 ${
                      addedWords.length > 0
                        ? 'bg-slate-900/95 border-emerald-500/45 shadow-[0_0_12px_rgba(16,185,129,0.12)]'
                        : 'bg-slate-900/60 border-white/10'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="min-w-[34px] h-8 px-2 rounded-lg bg-white text-slate-950 font-black text-base inline-flex items-center justify-center shadow">
                          {card.label}
                        </span>
                        <div>
                          <div className="text-xs font-bold text-white">{card.name}</div>
                          <div className="text-[11px] text-slate-400">
                            {addedWords.length > 0
                              ? `${addedWords.length} từ add thêm`
                              : 'Chưa add thêm'}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-1">
                        <input
                          type="text"
                          value={newWordByCard[card.value] || ''}
                          onChange={(e) =>
                            setNewWordByCard((prev) => ({ ...prev, [card.value]: e.target.value }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleAddWord(card.value);
                            }
                          }}
                          placeholder="Thêm từ..."
                          disabled={isBusy}
                          className="w-24 sm:w-28 px-2 py-1 rounded-lg bg-slate-950 border border-white/15 text-xs text-white focus:border-indigo-400 outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => handleAddWord(card.value)}
                          disabled={isBusy || !(newWordByCard[card.value] || '').trim()}
                          className="px-2 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-bold inline-flex items-center gap-0.5 cursor-pointer"
                        >
                          <Plus className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* Custom added words */}
                    {addedWords.length > 0 && (
                      <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                        <span className="text-[10px] font-bold text-emerald-300 uppercase">Đã add:</span>
                        {addedWords.map((w) => (
                          <span
                            key={w}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/20 border border-emerald-400/50 text-emerald-200 text-xs font-bold"
                          >
                            <span>{w}</span>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleRemoveWord(card.value, w)}
                              className="text-emerald-300 hover:text-red-300 cursor-pointer"
                              title={`Xóa từ "${w}"`}
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}

                    {/* Core built-in words */}
                    <div className="flex items-center gap-1 flex-wrap">
                      <span className="text-[10px] font-semibold text-slate-500">Mặc định:</span>
                      {card.coreWords.map((w) => (
                        <span
                          key={w}
                          className="px-1.5 py-0.5 rounded bg-slate-800/90 border border-white/10 text-slate-300 text-[11px] font-medium"
                        >
                          {w}
                        </span>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
