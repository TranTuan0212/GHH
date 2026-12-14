"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.fetchVoiceWorkerHealth = fetchVoiceWorkerHealth;
exports.fetchRoomVoiceAliases = fetchRoomVoiceAliases;
exports.saveRoomVoiceAliases = saveRoomVoiceAliases;
exports.deleteRoomVoiceAliases = deleteRoomVoiceAliases;
exports.attachVoiceWebSocketRelay = attachVoiceWebSocketRelay;
const url_1 = require("url");
const jsonwebtoken_1 = __importDefault(require("jsonwebtoken"));
const ws_1 = require("ws");
const db_1 = require("../db");
const auth_1 = require("../routes/auth");
const VOICE_WORKER_WS_URL = process.env.VOICE_WORKER_WS_URL || 'ws://127.0.0.1:4010/ws';
const VOICE_WORKER_HEALTH_URL = process.env.VOICE_WORKER_HEALTH_URL || 'http://127.0.0.1:4010/health';
const VOICE_WORKER_HTTP_BASE = VOICE_WORKER_HEALTH_URL.replace(/\/health\/?$/, '');
async function fetchVoiceWorkerHealth() {
    try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 1800);
        const resp = await fetch(VOICE_WORKER_HEALTH_URL, { signal: ctrl.signal });
        clearTimeout(timer);
        if (!resp.ok) {
            return { online: false, error: `HTTP ${resp.status}` };
        }
        const details = await resp.json();
        return { online: Boolean(details?.ready), details };
    }
    catch (err) {
        return { online: false, error: err?.message || 'Voice worker unavailable' };
    }
}
async function fetchRoomVoiceAliases(roomId) {
    try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 2500);
        const resp = await fetch(`${VOICE_WORKER_HTTP_BASE}/aliases/${encodeURIComponent(roomId)}`, { signal: ctrl.signal });
        clearTimeout(timer);
        const data = await resp.json();
        if (!resp.ok) {
            return { ok: false, roomId, aliases: {}, wordCount: 0, updatedAt: 0, error: data?.error || `HTTP ${resp.status}` };
        }
        return data;
    }
    catch (err) {
        return { ok: false, roomId, aliases: {}, wordCount: 0, updatedAt: 0, error: err?.message || 'Voice worker unavailable' };
    }
}
async function saveRoomVoiceAliases(roomId, payload) {
    try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 3000);
        const resp = await fetch(`${VOICE_WORKER_HTTP_BASE}/aliases/${encodeURIComponent(roomId)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: ctrl.signal
        });
        clearTimeout(timer);
        const data = await resp.json();
        if (!resp.ok) {
            return { ok: false, roomId, aliases: {}, wordCount: 0, updatedAt: 0, error: data?.error || `HTTP ${resp.status}` };
        }
        return data;
    }
    catch (err) {
        return { ok: false, roomId, aliases: {}, wordCount: 0, updatedAt: 0, error: err?.message || 'Voice worker unavailable' };
    }
}
async function deleteRoomVoiceAliases(roomId, cardValue) {
    try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 2500);
        const qs = cardValue ? `?cardValue=${encodeURIComponent(cardValue)}` : '';
        const resp = await fetch(`${VOICE_WORKER_HTTP_BASE}/aliases/${encodeURIComponent(roomId)}${qs}`, {
            method: 'DELETE',
            signal: ctrl.signal
        });
        clearTimeout(timer);
        const data = await resp.json();
        if (!resp.ok) {
            return { ok: false, roomId, aliases: {}, wordCount: 0, updatedAt: 0, error: data?.error || `HTTP ${resp.status}` };
        }
        return data;
    }
    catch (err) {
        return { ok: false, roomId, aliases: {}, wordCount: 0, updatedAt: 0, error: err?.message || 'Voice worker unavailable' };
    }
}
function attachVoiceWebSocketRelay(server, io, hooks) {
    const wssVoice = new ws_1.WebSocketServer({ noServer: true });
    const activeMicSocketsByRoom = new Map();
    const lastRelayCardByRoom = new Map();
    const handleUpgrade = (request, socket, head) => {
        const pathname = request.url?.split('?')[0] || '';
        if (pathname !== '/ws/voice')
            return false;
        wssVoice.handleUpgrade(request, socket, head, (ws) => {
            wssVoice.emit('connection', ws, request);
        });
        return true;
    };
    // Gửi lệnh dừng mic trực tiếp xuống các iPhone đang stream /ws/voice trong phòng khi đã hiện bảng kết quả
    const notifyRoundResultStopMic = (roomId) => {
        const set = activeMicSocketsByRoom.get(roomId);
        if (!set || set.size === 0)
            return 0;
        const payload = JSON.stringify({
            type: 'round_result_stop_mic',
            roomId,
            message: 'Đã hiện bảng kết quả — tự động dừng mic.'
        });
        let sent = 0;
        for (const ws of Array.from(set)) {
            try {
                if (ws.readyState === ws_1.WebSocket.OPEN) {
                    ws.send(payload);
                    sent += 1;
                }
            }
            catch { }
        }
        return sent;
    };
    wssVoice.on('connection', (clientWs, req) => {
        const parsedUrl = new url_1.URL(req.url || '/ws/voice', 'http://localhost');
        const authHeader = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
        const token = parsedUrl.searchParams.get('token') || authHeader;
        if (!token) {
            clientWs.close(4001, 'Missing auth token');
            return;
        }
        let user;
        try {
            const decoded = jsonwebtoken_1.default.verify(token, auth_1.JWT_SECRET);
            const dbUser = db_1.db.getUserById(decoded.id);
            if (!dbUser || dbUser.isBlocked || new Date(dbUser.expiresAt) < new Date()) {
                clientWs.close(4003, 'Account invalid or expired');
                return;
            }
            user = dbUser;
        }
        catch {
            clientWs.close(4001, 'Invalid auth token');
            return;
        }
        const reqRoomId = parsedUrl.searchParams.get('roomId') || '';
        const targetRoomId = user.role === 'ADMIN' && reqRoomId ? reqRoomId : user.id;
        const sampleRate = parseInt(parsedUrl.searchParams.get('sampleRate') || '16000', 10) || 16000;
        const denoiseMode = parsedUrl.searchParams.get('denoiseMode') || 'auto';
        const appleVoiceIsolation = parsedUrl.searchParams.get('appleVoiceIsolation') === 'true';
        const isBluetooth = parsedUrl.searchParams.get('isBluetooth') === 'true';
        const sensitivity = parsedUrl.searchParams.get('sensitivity') || 'balanced';
        const ownerLock = parsedUrl.searchParams.get('ownerLock') === 'true';
        const probeMode = parsedUrl.searchParams.get('probeMode') === 'true';
        const deviceName = parsedUrl.searchParams.get('deviceName') || 'iPhone Mic';
        if (!probeMode) {
            if (!activeMicSocketsByRoom.has(targetRoomId)) {
                activeMicSocketsByRoom.set(targetRoomId, new Set());
            }
            const existingSet = activeMicSocketsByRoom.get(targetRoomId);
            // Chỉ giữ 1 Mic hoạt động trên mỗi phòng để tránh 2 iPhone cùng đọc hoặc dội giọng làm dup lá trên Web
            for (const oldWs of Array.from(existingSet)) {
                existingSet.delete(oldWs);
                try {
                    if (oldWs.readyState === ws_1.WebSocket.OPEN) {
                        oldWs.send(JSON.stringify({
                            type: 'error',
                            code: 'MIC_REPLACED',
                            message: 'Đã có Mic khác kết nối vào phòng này.'
                        }));
                        oldWs.close(4009, 'Replaced by newer mic in room');
                    }
                }
                catch { }
            }
            existingSet.add(clientWs);
        }
        // Connect upstream to local Python Voice AI Worker
        const workerUrl = new url_1.URL(VOICE_WORKER_WS_URL);
        workerUrl.searchParams.set('roomId', targetRoomId);
        workerUrl.searchParams.set('sampleRate', String(sampleRate));
        workerUrl.searchParams.set('denoiseMode', denoiseMode);
        workerUrl.searchParams.set('appleVoiceIsolation', String(appleVoiceIsolation));
        workerUrl.searchParams.set('isBluetooth', String(isBluetooth));
        workerUrl.searchParams.set('sensitivity', sensitivity);
        workerUrl.searchParams.set('ownerLock', String(ownerLock));
        workerUrl.searchParams.set('probeMode', String(probeMode));
        const workerWs = new ws_1.WebSocket(workerUrl.toString());
        const pendingToWorker = [];
        let workerOpen = false;
        let lastMicStatus = {
            roomId: targetRoomId,
            active: true,
            activeDenoiser: denoiseMode === 'apple_hw' ? 'apple_hw' : 'dpdfnet2_16k',
            sampleRate,
            denoiseMode,
            deviceName,
            updatedAt: Date.now()
        };
        console.log(`[VoiceRelay] 🎙️ Mic connected user=${user.username} room=${targetRoomId} sr=${sampleRate} mode=${denoiseMode} appleVI=${appleVoiceIsolation} probe=${probeMode}`);
        workerWs.on('open', () => {
            workerOpen = true;
            while (pendingToWorker.length > 0) {
                const item = pendingToWorker.shift();
                if (workerWs.readyState === ws_1.WebSocket.OPEN) {
                    workerWs.send(item.data, { binary: item.isBinary });
                }
            }
        });
        workerWs.on('message', (raw, isBinary) => {
            if (isBinary)
                return;
            const text = raw.toString('utf8');
            let ev;
            try {
                ev = JSON.parse(text);
            }
            catch {
                return;
            }
            // Forward every event (ready, config_ack, card, probe_word, rejected, telemetry) to the Mic iPhone
            if (clientWs.readyState === ws_1.WebSocket.OPEN) {
                clientWs.send(text);
            }
            // Trong chế độ Học Từ Đồng Âm (probeMode=true): KHÔNG broadcast lá bài lên Web / App Nhập
            if (probeMode) {
                return;
            }
            if (ev.type === 'ready' || ev.type === 'config_ack') {
                lastMicStatus = {
                    roomId: targetRoomId,
                    active: true,
                    activeDenoiser: ev.activeDenoiser || lastMicStatus.activeDenoiser,
                    sampleRate: ev.sampleRate || lastMicStatus.sampleRate,
                    denoiseMode: ev.denoiseMode || lastMicStatus.denoiseMode,
                    deviceName,
                    asrModel: ev.asrModel || lastMicStatus.asrModel,
                    updatedAt: Date.now()
                };
                hooks.onMicStatusChanged(lastMicStatus);
                io.to(`room_${targetRoomId}`).emit('voice_mic_status', lastMicStatus);
            }
            else if (ev.type === 'card' && ev.cardValue) {
                const nowTs = ev.timestamp || Date.now();
                const cardVal = String(ev.cardValue);
                const sid = String(ev.voiceSessionId || '');
                const prevRelay = lastRelayCardByRoom.get(targetRoomId);
                // Chặn trùng lá tức thì giữa 2 phiên mic khác nhau (không bao giờ chặn 2 lá đọc liên tiếp trong cùng 1 phiên mic)
                if (prevRelay && prevRelay.voiceSessionId !== sid && prevRelay.cardValue === cardVal && nowTs - prevRelay.ts < 650) {
                    return;
                }
                lastRelayCardByRoom.set(targetRoomId, { cardValue: cardVal, voiceSessionId: sid, ts: nowTs });
                const cardEvent = {
                    roomId: targetRoomId,
                    voiceSessionId: sid,
                    cardValue: cardVal,
                    display: ev.display,
                    rawWord: ev.rawWord,
                    confidence: ev.confidence,
                    sourceTag: ev.sourceTag,
                    latencyMs: ev.latencyMs,
                    seq: ev.seq,
                    timestamp: nowTs
                };
                hooks.onCardRecognized(cardEvent);
                // Broadcast to BOTH App Nhập (iOS) AND Web (server1) in this room!
                // Source is "SERVER_VOICE", so App Nhập accepts it directly without echoing back.
                io.to(`room_${targetRoomId}`).emit('remote_card_received', {
                    cardValue: cardEvent.cardValue,
                    action: 'ADD',
                    roomId: targetRoomId,
                    voiceSessionId: cardEvent.voiceSessionId,
                    source: 'SERVER_VOICE',
                    rawWord: cardEvent.rawWord,
                    display: cardEvent.display,
                    confidence: cardEvent.confidence,
                    sourceTag: cardEvent.sourceTag,
                    latencyMs: cardEvent.latencyMs,
                    seq: cardEvent.seq,
                    timestamp: cardEvent.timestamp
                });
            }
        });
        workerWs.on('error', (err) => {
            console.error(`[VoiceRelay] ❌ Voice Worker connection error (room=${targetRoomId}):`, err.message);
            if (clientWs.readyState === ws_1.WebSocket.OPEN) {
                clientWs.send(JSON.stringify({
                    type: 'error',
                    code: 'VOICE_WORKER_UNAVAILABLE',
                    message: 'Server Voice AI chưa chạy. Tự động chuyển về AI trên máy.'
                }));
                clientWs.close(1011, 'Voice worker unavailable');
            }
        });
        workerWs.on('close', () => {
            if (clientWs.readyState === ws_1.WebSocket.OPEN) {
                clientWs.close(1000, 'Voice worker closed');
            }
        });
        clientWs.on('message', (data, isBinary) => {
            if (workerOpen && workerWs.readyState === ws_1.WebSocket.OPEN) {
                workerWs.send(data, { binary: isBinary });
            }
            else if (pendingToWorker.length < 40) {
                pendingToWorker.push({ data, isBinary });
            }
        });
        const cleanup = () => {
            try {
                if (workerWs.readyState === ws_1.WebSocket.OPEN || workerWs.readyState === ws_1.WebSocket.CONNECTING) {
                    workerWs.close();
                }
            }
            catch { }
            if (!probeMode) {
                const set = activeMicSocketsByRoom.get(targetRoomId);
                if (set) {
                    set.delete(clientWs);
                    if (set.size === 0) {
                        activeMicSocketsByRoom.delete(targetRoomId);
                        const offStatus = {
                            ...lastMicStatus,
                            active: false,
                            updatedAt: Date.now()
                        };
                        hooks.onMicStatusChanged(offStatus);
                        io.to(`room_${targetRoomId}`).emit('voice_mic_status', offStatus);
                    }
                }
            }
            console.log(`[VoiceRelay] ⏹️ Mic disconnected room=${targetRoomId} probe=${probeMode}`);
        };
        clientWs.on('close', cleanup);
        clientWs.on('error', cleanup);
    });
    return { handleUpgrade, notifyRoundResultStopMic };
}
