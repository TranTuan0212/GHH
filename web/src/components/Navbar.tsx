import React, { useState, useEffect } from 'react';
import { User, SplitLayoutMode } from '../types';
import { Radio, Shield, LogOut, Calendar, Eye, Key, X, Smartphone, Wifi, Columns, Square, FlaskConical, Lock } from 'lucide-react';
import { IosInstallModal } from './IosInstallModal';

interface NavbarProps {
  user: User;
  onLogout: () => void;
  activeTab: 'viewer' | 'admin';
  setActiveTab: (tab: 'viewer' | 'admin') => void;
  appMode?: 'mode1' | 'mode2';
  setAppMode?: (mode: 'mode1' | 'mode2') => void;
  splitLayout?: SplitLayoutMode;
  setSplitLayout?: (layout: SplitLayoutMode) => void;
  isAiLabUnlocked?: boolean;
  onUnlockAiLab?: (password: string) => Promise<{ ok: boolean; error?: string }>;
  onLockAiLab?: () => void;
}

export const Navbar: React.FC<NavbarProps> = ({
  user,
  onLogout,
  activeTab,
  setActiveTab,
  appMode = 'mode2',
  setAppMode,
  splitLayout = '60-40',
  setSplitLayout,
  isAiLabUnlocked = false,
  onUnlockAiLab,
  onLockAiLab
}) => {
  const [showAiUnlock, setShowAiUnlock] = useState(false);
  const [aiPass, setAiPass] = useState('');
  const [aiPassErr, setAiPassErr] = useState<string | null>(null);
  const [aiUnlocking, setAiUnlocking] = useState(false);
  const [showChangePw, setShowChangePw] = useState(false);
  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [pwMsg, setPwMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [pwLoading, setPwLoading] = useState(false);
  const [showIosModal, setShowIosModal] = useState(false);
  const [serverLanIp, setServerLanIp] = useState<string>('');
  const [copiedIp, setCopiedIp] = useState<boolean>(false);

  useEffect(() => {
    fetch('/api/server-info')
      .then((r) => r.json())
      .then((d) => {
        if (d.primaryIp) setServerLanIp(d.primaryIp);
      })
      .catch(() => {
        setServerLanIp(window.location.hostname);
      });
  }, []);

  const handleCopyIp = () => {
    const ip = serverLanIp || window.location.hostname;
    const isDomain = window.location.hostname.includes('slomoview.stream');
    navigator.clipboard.writeText(isDomain ? 'https://slomoview.stream' : `http://${ip}:4000`);
    setCopiedIp(true);
    setTimeout(() => setCopiedIp(false), 2000);
  };


  const openChangePw = () => {
    setCurrentPw(''); setNewPw(''); setConfirmPw(''); setPwMsg(null);
    setShowChangePw(true);
  };

  const handleChangePw = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPw !== confirmPw) { setPwMsg({ text: 'Mật khẩu mới và xác nhận không khớp.', ok: false }); return; }
    if (newPw.length < 6) { setPwMsg({ text: 'Mật khẩu mới phải có ít nhất 6 ký tự.', ok: false }); return; }

    setPwLoading(true);
    try {
      const token = localStorage.getItem('token') || '';
      const res = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ currentPassword: currentPw, newPassword: newPw })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setPwMsg({ text: data.message, ok: true });
      setTimeout(() => { setShowChangePw(false); onLogout(); }, 1500);
    } catch (err: any) {
      setPwMsg({ text: err.message, ok: false });
    } finally {
      setPwLoading(false);
    }
  };

  return (
    <>
      <header className="glass-panel border-b border-white/5 sticky top-0 z-40">
        <div className="max-w-[1700px] mx-auto px-2.5 sm:px-4">
          <div className="h-12 sm:h-13 flex items-center justify-between">
            {/* Brand Logo */}
            <div className="flex items-center space-x-2 sm:space-x-3">
              <div className="w-7 h-7 sm:w-8 sm:h-8 rounded-lg bg-gradient-to-tr from-indigo-600 to-indigo-400 flex items-center justify-center text-white shadow shadow-indigo-600/40 flex-shrink-0">
                <Radio className="w-4 h-4 sm:w-4.5 sm:h-4.5 animate-pulse" />
              </div>
              <div>
                <h1 className="font-bold text-xs sm:text-base text-white tracking-tight flex items-center gap-1.5">
                  SloMo Live <span className="text-indigo-400 font-mono text-[9px] sm:text-[10px] px-1 py-0.2 rounded bg-indigo-500/20">120FPS PRO</span>
                </h1>
              </div>


              {/* Role Navigation Tabs - Desktop */}
              {user.role === 'ADMIN' && (
                <div className="hidden md:flex items-center space-x-1 bg-slate-900/80 p-1 rounded-xl border border-white/10 ml-6">
                  <button
                    onClick={() => setActiveTab('viewer')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                      activeTab === 'viewer'
                        ? 'bg-indigo-600 text-white shadow-md'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Màn Hình Xem (Viewer)
                  </button>
                  <button
                    onClick={() => setActiveTab('admin')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center space-x-1 transition-all ${
                      activeTab === 'admin'
                        ? 'bg-indigo-600 text-white shadow-md'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <Shield className="w-3.5 h-3.5 mr-1" />
                    Quản Lý Admin
                  </button>
                </div>
              )}
            </div>

            {/* User Info & Actions */}
            <div className="flex items-center space-x-2 sm:space-x-3">
              {/* Chế độ Thử nghiệm AI (chỉ hiện AI khi đã nhập đúng mật khẩu) */}
              {activeTab === 'viewer' && onUnlockAiLab && !isAiLabUnlocked && (
                <button
                  type="button"
                  onClick={() => {
                    setAiPass('');
                    setAiPassErr(null);
                    setShowAiUnlock(true);
                  }}
                  className="px-2.5 py-1.5 rounded-xl bg-slate-800/90 hover:bg-emerald-600/25 text-slate-300 hover:text-emerald-300 border border-white/10 hover:border-emerald-500/40 text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95"
                  title="Mở Chế độ Thử nghiệm AI (yêu cầu mật khẩu)"
                >
                  <FlaskConical className="w-3.5 h-3.5 text-emerald-400" />
                  <span className="hidden sm:inline">Thử nghiệm</span>
                </button>
              )}

              {/* Bộ chuyển bố cục Chia 2 Màn Hình AI + Nút Thoát AI (chỉ hiện khi đã mở khóa) */}
              {activeTab === 'viewer' && isAiLabUnlocked && (
                <div className="flex items-center gap-1.5">
                  {setSplitLayout && (
                    <div className="hidden lg:inline-flex items-center bg-slate-900/90 border border-emerald-500/30 rounded-xl p-0.5 text-[11px] font-bold">
                      <button
                        type="button"
                        onClick={() => setSplitLayout('60-40')}
                        className={`px-2 py-1 rounded-lg flex items-center gap-1 transition-all ${
                          splitLayout === '60-40'
                            ? 'bg-emerald-600 text-white shadow'
                            : 'text-slate-400 hover:text-white'
                        }`}
                        title="Chia đôi màn hình: 60% Video + 40% AI Nhận diện lá bài"
                      >
                        <Columns className="w-3.5 h-3.5" />
                        <span>AI 60/40</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setSplitLayout('50-50')}
                        className={`px-2 py-1 rounded-lg transition-all ${
                          splitLayout === '50-50'
                            ? 'bg-emerald-600 text-white shadow'
                            : 'text-slate-400 hover:text-white'
                        }`}
                        title="Chia đôi màn hình cân bằng 50/50"
                      >
                        50/50
                      </button>
                      <button
                        type="button"
                        onClick={() => setSplitLayout('single')}
                        className={`px-2 py-1 rounded-lg flex items-center gap-1 transition-all ${
                          splitLayout === 'single'
                            ? 'bg-slate-700 text-white shadow'
                            : 'text-slate-400 hover:text-white'
                        }`}
                        title="Ẩn bảng AI, chỉ xem Video 1 cột lớn"
                      >
                        <Square className="w-3 h-3" />
                        <span>1 Cột</span>
                      </button>
                    </div>
                  )}
                  {onLockAiLab && (
                    <button
                      type="button"
                      onClick={onLockAiLab}
                      className="px-2 py-1.5 rounded-xl bg-emerald-600/20 hover:bg-red-600/25 text-emerald-300 hover:text-red-300 border border-emerald-500/40 hover:border-red-500/40 text-[11px] font-bold flex items-center gap-1 transition-all active:scale-95"
                      title="Thoát và khóa lại Chế độ Thử nghiệm AI"
                    >
                      <Lock className="w-3.5 h-3.5" />
                      <span className="hidden sm:inline">Thoát AI</span>
                    </button>
                  )}
                </div>
              )}

              <div className="hidden sm:flex flex-col items-end text-xs">
                <div className="flex items-center space-x-1.5">
                  <span className="font-bold text-slate-200">{user.username}</span>
                  <span className="px-2 py-0.5 rounded text-[10px] bg-indigo-500/20 text-indigo-300 font-mono">
                    {user.role}
                  </span>
                </div>
                <span className="text-slate-400 flex items-center text-[10px]">
                  <Calendar className="w-3 h-3 mr-1 text-slate-500" />
                  Hạn: {new Date(user.expiresAt).toLocaleDateString('vi-VN')}
                </span>
              </div>

              {/* Cài App iOS button */}
              <button
                onClick={() => setShowIosModal(true)}
                className="p-2 sm:px-3 sm:py-2 rounded-xl bg-slate-800 hover:bg-indigo-600/20 hover:text-indigo-300 text-slate-400 border border-white/10 transition-all active:scale-95 flex items-center space-x-1 text-xs"
                title="Cài đặt App iPhone (iOS có chứng chỉ)"
              >
                <Smartphone className="w-4 h-4 text-indigo-400" />
                <span className="hidden md:inline">Cài App iOS</span>
              </button>

              {/* Đổi mật khẩu button */}
              <button
                onClick={openChangePw}
                className="p-2 sm:px-3 sm:py-2 rounded-xl bg-slate-800 hover:bg-sky-600/20 hover:text-sky-300 text-slate-300 border border-white/10 transition-all flex items-center space-x-1 text-xs active:scale-95"
                title="Đổi mật khẩu tài khoản hiện tại"
              >
                <Key className="w-4 h-4 text-sky-400" />
                <span className="hidden sm:inline">Đổi Mật Khẩu</span>
              </button>

              <button
                onClick={onLogout}
                className="p-2 sm:px-3 sm:py-2 rounded-xl bg-slate-800 hover:bg-red-600/20 hover:text-red-300 text-slate-400 border border-white/10 transition-all flex items-center space-x-1 text-xs active:scale-95"
                title="Đăng xuất"
              >
                <LogOut className="w-4 h-4" />
                <span className="hidden sm:inline">Đăng xuất</span>
              </button>
            </div>
          </div>

          {/* Mobile Sub Navigation Bar for ADMIN users */}
          {user.role === 'ADMIN' && (
            <div className="flex md:hidden items-center justify-center space-x-2 py-2 border-t border-white/5">
              <button
                onClick={() => setActiveTab('viewer')}
                className={`flex-1 py-1.5 rounded-lg text-xs font-bold flex items-center justify-center space-x-1 transition-all ${
                  activeTab === 'viewer'
                    ? 'bg-indigo-600 text-white shadow-md'
                    : 'bg-slate-900/60 text-slate-400 border border-white/5'
                }`}
              >
                <Eye className="w-3.5 h-3.5" />
                <span>Viewer</span>
              </button>
              <button
                onClick={() => setActiveTab('admin')}
                className={`flex-1 py-1.5 rounded-lg text-xs font-bold flex items-center justify-center space-x-1 transition-all ${
                  activeTab === 'admin'
                    ? 'bg-indigo-600 text-white shadow-md'
                    : 'bg-slate-900/60 text-slate-400 border border-white/5'
                }`}
              >
                <Shield className="w-3.5 h-3.5" />
                <span>Admin</span>
              </button>
            </div>
          )}
        </div>
      </header>

      {/* Modal Đổi Mật Khẩu */}
      {showChangePw && (
        <div className="fixed inset-0 bg-slate-950/85 backdrop-blur-md flex items-center justify-center p-3 sm:p-4 z-50">
          <div className="glass-panel max-w-sm w-full p-4 sm:p-5 rounded-2xl border border-sky-500/30 space-y-3 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base sm:text-lg font-bold text-white flex items-center gap-2">
                <Key className="w-4 h-4 sm:w-5 sm:h-5 text-sky-400" />
                Đổi Mật Khẩu
              </h3>
              <button onClick={() => setShowChangePw(false)} className="text-slate-400 hover:text-white p-1">
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleChangePw} className="space-y-2.5">
              <input
                type="password"
                required
                autoFocus
                value={currentPw}
                onChange={(e) => setCurrentPw(e.target.value)}
                placeholder="Mật khẩu hiện tại"
                className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-white/10 text-white font-mono text-xs sm:text-sm focus:border-sky-500 outline-none"
              />
              <input
                type="password"
                required
                value={newPw}
                onChange={(e) => setNewPw(e.target.value)}
                placeholder="Mật khẩu mới (ít nhất 6 ký tự)"
                className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-white/10 text-white font-mono text-xs sm:text-sm focus:border-sky-500 outline-none"
              />
              <input
                type="password"
                required
                value={confirmPw}
                onChange={(e) => setConfirmPw(e.target.value)}
                placeholder="Xác nhận mật khẩu mới"
                className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-white/10 text-white font-mono text-xs sm:text-sm focus:border-sky-500 outline-none"
              />

              {pwMsg && (
                <p className={`text-[11px] sm:text-xs font-medium px-2.5 py-1.5 rounded-lg ${pwMsg.ok ? 'bg-emerald-500/20 text-emerald-300' : 'bg-red-500/20 text-red-300'}`}>
                  {pwMsg.text}
                </p>
              )}

              <div className="flex items-center justify-end space-x-2.5 pt-1">
                <button
                  type="button"
                  onClick={() => setShowChangePw(false)}
                  className="px-3.5 py-1.5 rounded-xl bg-slate-800 text-slate-300 hover:bg-slate-700 text-xs sm:text-sm font-semibold transition-all"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={pwLoading}
                  className="px-4 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white font-bold text-xs sm:text-sm shadow-lg shadow-sky-600/30 transition-all"
                >
                  {pwLoading ? 'Đang lưu...' : 'Xác nhận'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Mở khóa Chế độ Thử nghiệm AI */}
      {showAiUnlock && onUnlockAiLab && (
        <div
          className="fixed inset-0 bg-slate-950/85 backdrop-blur-md flex items-center justify-center p-3 sm:p-4 z-50"
          onClick={() => setShowAiUnlock(false)}
        >
          <div
            className="glass-panel max-w-sm w-full p-4 sm:p-5 rounded-2xl border border-emerald-500/40 space-y-3 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-white flex items-center gap-2">
                <FlaskConical className="w-5 h-5 text-emerald-400" />
                Chế Độ Thử Nghiệm AI
              </h3>
              <button
                type="button"
                onClick={() => setShowAiUnlock(false)}
                className="text-slate-400 hover:text-white p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-400">
              Nhập mật khẩu quản trị để kích hoạt chế độ chia đôi màn hình &amp; AI nhận diện lá bài 3 trọng số.
            </p>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!aiPass) return;
                setAiUnlocking(true);
                setAiPassErr(null);
                try {
                  const res = await onUnlockAiLab(aiPass);
                  if (res.ok) {
                    setShowAiUnlock(false);
                    setAiPass('');
                  } else {
                    setAiPassErr(res.error || 'Mật khẩu không chính xác.');
                  }
                } finally {
                  setAiUnlocking(false);
                }
              }}
              className="space-y-2.5"
            >
              <input
                type="password"
                required
                autoFocus
                value={aiPass}
                onChange={(e) => setAiPass(e.target.value)}
                placeholder="Nhập mật khẩu chế độ thử nghiệm..."
                className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-white/15 text-white font-mono text-xs sm:text-sm focus:border-emerald-500 outline-none"
              />
              {aiPassErr && (
                <p className="text-xs font-medium px-2.5 py-1.5 rounded-lg bg-red-500/20 text-red-300 border border-red-500/30">
                  {aiPassErr}
                </p>
              )}
              <div className="flex items-center justify-end space-x-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowAiUnlock(false)}
                  className="px-3.5 py-1.5 rounded-xl bg-slate-800 text-slate-300 hover:bg-slate-700 text-xs font-semibold transition-all"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={aiUnlocking || !aiPass}
                  className="px-4 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-bold text-xs shadow-lg shadow-emerald-600/30 transition-all"
                >
                  {aiUnlocking ? 'Đang xác thực...' : 'Mở khóa AI'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Cài đặt App iOS */}
      <IosInstallModal
        isOpen={showIosModal}
        onClose={() => setShowIosModal(false)}
      />
    </>
  );
};
