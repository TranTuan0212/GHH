"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
require("./env");
const express_1 = __importDefault(require("express"));
const http_1 = __importDefault(require("http"));
const cors_1 = __importDefault(require("cors"));
const path_1 = __importDefault(require("path"));
const fs_1 = __importDefault(require("fs"));
const socket_io_1 = require("socket.io");
const ws_1 = require("ws");
const jsonwebtoken_1 = __importDefault(require("jsonwebtoken"));
const auth_1 = require("./routes/auth");
const admin_1 = require("./routes/admin");
const stream_1 = require("./routes/stream");
const license_1 = require("./routes/license");
const ai_1 = require("./routes/ai");
const voiceRelayService_1 = require("./services/voiceRelayService");
const db_1 = require("./db");
const mediaServer_1 = require("./mediaServer");
const network_1 = require("./utils/network");
const app = (0, express_1.default)();
const server = http_1.default.createServer(app);
// Gracefully handle aborted socket requests (e.g. client dropped network or switched camera)
process.on('uncaughtException', (err) => {
    if (err.type === 'request.aborted' || err.code === 'ECONNRESET' || err.code === 'EPIPE' || err.message === 'request aborted') {
        return;
    }
    console.error('[Process Error]', err);
});
const io = new socket_io_1.Server(server, {
    cors: {
        origin: '*',
        methods: ['GET', 'POST', 'PUT', 'DELETE']
    },
    maxHttpBufferSize: 1e7
});
// Kênh WebSocket điều khiển camera từ xa (/ws/control & /ws/roi cho iPhone)
const wssControl = new ws_1.WebSocketServer({ noServer: true });
const iosControlClients = new Map();
const roomLiveCards = new Map();
const roomLiveCardsUpdatedAt = new Map();
const roomRoundResults = new Map();
const roomVoiceMicStatus = new Map();
// Chống tab Web cũ chưa F5 gửi nhầm CLEAR ngay sau khi bấm Xong Phiên
const roomLastFinishRoundAt = new Map();
const roomAppInputSockets = new Map();
function broadcastAppInputStatus(roomId) {
    const count = roomAppInputSockets.get(roomId)?.size || 0;
    io.to(`room_${roomId}`).emit('app_input_status', {
        roomId,
        connected: count > 0,
        count,
        updatedAt: Date.now()
    });
}
function applyRoundResultUpdate(targetRoomId, data) {
    const rawTop = Array.isArray(data?.topPlayers) ? data.topPlayers : [];
    const topPlayers = rawTop.slice(0, 3).map((p, idx) => ({
        rank: typeof p?.rank === 'number' ? p.rank : idx + 1,
        name: String(p?.name || `Tụ ${idx + 1}`),
        resultTitle: String(p?.resultTitle || ''),
        resultDetail: String(p?.resultDetail || ''),
        score: typeof p?.score === 'number' ? p.score : 0,
        cards: Array.isArray(p?.cards) ? p.cards.map((c) => String(c)) : [],
        isLung: Boolean(p?.isLung)
    }));
    if (topPlayers.length === 0) {
        roomRoundResults.delete(targetRoomId);
        io.to(`room_${targetRoomId}`).emit('round_result_cleared', { roomId: targetRoomId });
        return null;
    }
    const payload = {
        roomId: targetRoomId,
        gameType: String(data?.gameType || ''),
        showdownSummary: String(data?.showdownSummary || ''),
        topPlayers,
        totalPlayers: typeof data?.totalPlayers === 'number' ? data.totalPlayers : topPlayers.length,
        timestamp: Date.now()
    };
    roomRoundResults.set(targetRoomId, payload);
    io.to(`room_${targetRoomId}`).emit('round_result_updated', payload);
    // Khi bảng kết quả Top 3 đã hiện lên -> báo dừng mic ngay cho mọi máy đang stream /ws/voice trong phòng (hỗ trợ cả chế độ 2 máy Mic rời)
    try {
        voiceRelay?.notifyRoundResultStopMic(targetRoomId);
    }
    catch { }
    console.log(`[LiveSync] 🏆 Top 3 updated room=${targetRoomId} game=${payload.gameType} top=${topPlayers.map((p) => `#${p.rank}:${p.name}(${p.resultTitle})`).join(', ')}`);
    return payload;
}
const voiceRelay = (0, voiceRelayService_1.attachVoiceWebSocketRelay)(server, io, {
    onCardRecognized: (ev) => {
        const val = ev.cardValue === '__hidden__' ? '0' : ev.cardValue;
        const prev = roomLiveCards.get(ev.roomId) || [];
        const next = [...prev, val].slice(-120);
        roomLiveCards.set(ev.roomId, next);
        roomLiveCardsUpdatedAt.set(ev.roomId, Date.now());
        // Cố ý KHÔNG tự xóa roomRoundResults ở đây: giữ nguyên kết quả & số trên Web cho tới khi điện thoại bấm Làm mới.
    },
    onMicStatusChanged: (status) => {
        roomVoiceMicStatus.set(status.roomId, status);
    }
});
server.on('upgrade', (request, socket, head) => {
    const pathname = request.url?.split('?')[0] || '';
    if (voiceRelay.handleUpgrade(request, socket, head)) {
        return;
    }
    if (pathname === '/ws/control' || pathname === '/ws/roi') {
        wssControl.handleUpgrade(request, socket, head, (ws) => {
            wssControl.emit('connection', ws, request);
        });
    }
});
wssControl.on('connection', (ws, req) => {
    let boundUserId = '';
    // Gửi ngay tín hiệu sẵn sàng để iOS kích hoạt receive
    try {
        ws.send(JSON.stringify({ type: 'ready', serverTime: Date.now() }));
    }
    catch { }
    ws.on('message', (raw) => {
        try {
            const msg = JSON.parse(raw.toString());
            if (msg.type === 'register_device' || msg.type === 'register_ios_client' || msg.type === 'device_telemetry') {
                const uid = msg.userId || msg.data?.userId;
                if (uid) {
                    boundUserId = uid;
                    if (!iosControlClients.has(uid)) {
                        iosControlClients.set(uid, new Set());
                    }
                    iosControlClients.get(uid).add(ws);
                    console.log(`[CameraControl] 📱 Đã đăng ký iPhone userId=${uid} vào kênh điều khiển từ xa`);
                }
            }
            if (msg.type === 'ios_ping') {
                ws.send(JSON.stringify({ type: 'ios_pong', t: msg.t }));
            }
        }
        catch { }
    });
    ws.on('close', () => {
        if (boundUserId && iosControlClients.has(boundUserId)) {
            iosControlClients.get(boundUserId).delete(ws);
            if (iosControlClients.get(boundUserId).size === 0) {
                iosControlClients.delete(boundUserId);
            }
        }
    });
});
// Middleware xác thực JWT cho mọi kết nối Socket.IO
io.use((socket, next) => {
    const token = socket.handshake.auth?.token ||
        socket.handshake.headers?.authorization?.replace(/^Bearer\s+/i, '') ||
        socket.handshake.query?.token;
    if (!token) {
        socket.user = null;
        return next();
    }
    try {
        const decoded = jsonwebtoken_1.default.verify(token, auth_1.JWT_SECRET);
        const user = db_1.db.getUserById(decoded.id);
        if (!user) {
            return next(new Error('Tài khoản không tồn tại.'));
        }
        if (user.isBlocked) {
            return next(new Error('Tài khoản đã bị khóa bởi Admin.'));
        }
        if (new Date(user.expiresAt) < new Date()) {
            return next(new Error('Tài khoản đã hết hạn sử dụng.'));
        }
        socket.user = {
            id: user.id,
            username: user.username,
            role: user.role,
            platform: decoded.platform
        };
        next();
    }
    catch (err) {
        return next(new Error('Token xác thực Socket không hợp lệ hoặc đã hết hạn.'));
    }
});
(0, stream_1.setSocketServer)(io);
(0, mediaServer_1.setStreamEndedHandler)((streamKey) => {
    let ended = db_1.db.endStreamSessionByStreamKey(streamKey);
    if (!ended) {
        ended = db_1.db.getStreams().find(s => s.streamKey === streamKey);
    }
    if (!ended)
        return;
    io.to(`room_${ended.userId}`).emit('stream_status_changed', { roomId: ended.userId, status: 'ENDED', session: ended });
    io.to('room_admin').emit('stream_status_changed', { roomId: ended.userId, status: 'ENDED', session: ended });
});
const PORT = parseInt(process.env.PORT || '4000');
app.use((0, cors_1.default)());
app.use(express_1.default.json({ limit: '25mb' }));
// TEMP DEBUG LOGGING — giúp xác định request /api có tới server không, tới qua host nào,
// và mất bao lâu để trả response. Xoá sau khi debug xong.
app.use((req, res, next) => {
    if (!req.path.startsWith('/api'))
        return next();
    const start = Date.now();
    console.log(`[REQ] ${req.method} ${req.path} | host=${req.headers.host} | from=${req.ip}`);
    res.on('finish', () => {
        console.log(`[RES] ${req.method} ${req.path} | status=${res.statusCode} | ${Date.now() - start}ms`);
    });
    res.on('close', () => {
        if (!res.writableEnded) {
            console.log(`[REQ-DROPPED] ${req.method} ${req.path} | client closed connection after ${Date.now() - start}ms`);
        }
    });
    next();
});
app.use((err, req, res, next) => {
    if (err.type === 'request.aborted' || err.code === 'ECONNRESET' || err.message === 'request aborted') {
        return res.status(400).end();
    }
    next(err);
});
// Realtime: mọi thao tác ghi (POST/PUT/PATCH/DELETE) thành công trên admin/license -> báo cho trang admin tự cập nhật.
// Xóa / khóa tài khoản -> báo 'account_revoked' tới user đó và ngắt socket của họ ngay.
const realtimeUserChanges = (req, res, next) => {
    if (req.method === 'GET')
        return next();
    const fullPath = req.baseUrl + req.path;
    res.on('finish', () => {
        if (res.statusCode >= 400)
            return;
        io.to('room_admin').emit('users_changed', { path: fullPath, method: req.method, at: Date.now() });
        const m = fullPath.match(/^\/api\/admin\/users\/([^/]+)(?:\/(toggle-block|reset-device|reset-password))?$/);
        if (!m)
            return;
        const userId = m[1];
        const action = m[2];
        const revoked = (req.method === 'DELETE' && !action) ||
            (req.method === 'POST' && action === 'toggle-block' && db_1.db.getUserById(userId)?.isBlocked === true) ||
            (req.method === 'POST' && action === 'reset-password');
        if (revoked) {
            io.to(`room_${userId}`).emit('account_revoked', { userId, reason: action || 'deleted' });
            io.in(`room_${userId}`).disconnectSockets(true);
        }
    });
    next();
};
// API Routes
app.use('/api/auth', realtimeUserChanges, auth_1.authRouter);
app.use('/api/admin', realtimeUserChanges, admin_1.adminRouter);
app.use('/api/license', realtimeUserChanges, license_1.licenseRouter);
app.use('/api/stream', stream_1.streamRouter);
app.use('/api/ai', ai_1.aiRouter);
// Health check
app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', serverTime: new Date().toISOString() });
});
// Server Voice AI Worker health check (cho App Nhập iOS & Web kiểm tra nhanh khả năng xử lý giọng nói trên server1)
app.get('/api/voice/health', async (_req, res) => {
    const status = await (0, voiceRelayService_1.fetchVoiceWorkerHealth)();
    res.json({
        ok: status.online,
        online: status.online,
        worker: status.details || null,
        error: status.error || null,
        serverTime: Date.now()
    });
});
// HTTP fallback đáng tin cậy 100% để App Nhập đẩy Top 3 nhà cao nhất lên Web Server1 kể cả khi Socket.IO vừa rớt/nối lại
app.post('/api/voice/round-result', auth_1.authMiddleware, (req, res) => {
    const user = req.user;
    if (!user)
        return res.status(401).json({ error: 'Unauthorized' });
    const reqRoomId = typeof req.body?.roomId === 'string' ? req.body.roomId : '';
    const targetRoomId = user.role === 'ADMIN' && reqRoomId ? reqRoomId : user.id;
    if (user.role !== 'ADMIN' && user.id !== targetRoomId) {
        return res.status(403).json({ error: 'Forbidden' });
    }
    const payload = applyRoundResultUpdate(targetRoomId, req.body);
    res.json({ ok: true, roomId: targetRoomId, roundResult: payload });
});
app.post('/api/voice/round-result/clear', auth_1.authMiddleware, (req, res) => {
    const user = req.user;
    if (!user)
        return res.status(401).json({ error: 'Unauthorized' });
    const reqRoomId = typeof req.body?.roomId === 'string' ? req.body.roomId : '';
    const targetRoomId = user.role === 'ADMIN' && reqRoomId ? reqRoomId : user.id;
    if (user.role !== 'ADMIN' && user.id !== targetRoomId) {
        return res.status(403).json({ error: 'Forbidden' });
    }
    if (req.body?.clearCards === true) {
        roomLiveCards.set(targetRoomId, []);
        roomLiveCardsUpdatedAt.set(targetRoomId, Date.now());
        io.to(`room_${targetRoomId}`).emit('cards_cleared', { roomId: targetRoomId });
    }
    roomRoundResults.delete(targetRoomId);
    io.to(`room_${targetRoomId}`).emit('round_result_cleared', { roomId: targetRoomId });
    res.json({ ok: true, roomId: targetRoomId, clearedCards: req.body?.clearCards === true });
});
// Quản lý Từ Đồng Âm Riêng Theo Phòng ("Học 10 lần lưu lên Server1" thay cho Khóa Giọng Chủ)
app.get('/api/voice/aliases', auth_1.authMiddleware, async (req, res) => {
    const user = req.user;
    if (!user)
        return res.status(401).json({ error: 'Unauthorized' });
    const reqRoomId = typeof req.query?.roomId === 'string' ? req.query.roomId : '';
    const targetRoomId = user.role === 'ADMIN' && reqRoomId ? reqRoomId : user.id;
    const result = await (0, voiceRelayService_1.fetchRoomVoiceAliases)(targetRoomId);
    res.status(result.ok ? 200 : 503).json(result);
});
app.post('/api/voice/aliases', auth_1.authMiddleware, async (req, res) => {
    const user = req.user;
    if (!user)
        return res.status(401).json({ error: 'Unauthorized' });
    const reqRoomId = typeof req.body?.roomId === 'string' ? req.body.roomId : '';
    const targetRoomId = user.role === 'ADMIN' && reqRoomId ? reqRoomId : user.id;
    const result = await (0, voiceRelayService_1.saveRoomVoiceAliases)(targetRoomId, {
        aliases: req.body?.aliases,
        cardValue: req.body?.cardValue,
        words: req.body?.words,
        merge: req.body?.merge !== undefined ? Boolean(req.body.merge) : true
    });
    if (result.ok) {
        io.to(`room_${targetRoomId}`).emit('voice_aliases_updated', result);
    }
    res.status(result.ok ? 200 : 503).json(result);
});
app.delete('/api/voice/aliases', auth_1.authMiddleware, async (req, res) => {
    const user = req.user;
    if (!user)
        return res.status(401).json({ error: 'Unauthorized' });
    const reqRoomId = typeof req.query?.roomId === 'string' ? req.query.roomId : '';
    const cardValue = typeof req.query?.cardValue === 'string' ? req.query.cardValue : undefined;
    const targetRoomId = user.role === 'ADMIN' && reqRoomId ? reqRoomId : user.id;
    const result = await (0, voiceRelayService_1.deleteRoomVoiceAliases)(targetRoomId, cardValue);
    if (result.ok) {
        io.to(`room_${targetRoomId}`).emit('voice_aliases_updated', result);
    }
    res.status(result.ok ? 200 : 503).json(result);
});
// Server Info (returns detected host LAN IP addresses for mobile app connection)
// QUAN TRỌNG: khi iPhone kết nối qua tunnel, trả về URL RTMP dựa trên Host header thay vì IP LAN.
app.get('/api/server-info', (req, res) => {
    const ips = (0, network_1.getLocalIpAddresses)();
    const primaryIp = ips[0] || 'localhost';
    const hostHeader = (req.headers.host || '').split(':')[0];
    const { rtmpHost, rtmpPort } = (0, network_1.resolveRtmpHostForClient)(req);
    // Phân loại kết nối để iOS app hiển thị cảnh báo phù hợp
    const connectionType = (0, network_1.classifyConnection)(hostHeader, primaryIp);
    res.json({
        status: 'ok',
        ips,
        primaryIp,
        serverUrl: `http://${primaryIp}:${PORT}`,
        // iOS cần biết cổng RTMP (1935) để push, và đường HLS (8000) để admin preview nếu cần.
        rtmpIngestUrl: `rtmp://${rtmpHost}:${rtmpPort}/live/`,
        hlsBaseUrl: resolveHlsBaseUrl(req),
        replayHlsBaseUrl: resolveReplayHlsBaseUrl(req),
        port: PORT,
        rtmpPort: 1935,
        // Thông tin giúp iOS app ra quyết định:
        connectionType,
        hostHeader,
        hints: {
            sameWifi: 'iPhone cùng Wi-Fi: dùng IP LAN vào Server URL',
            cloudflare: 'Cloudflare Tunnel HTTP: HTTP chạy được, RTMP cần tunnel riêng cho port 1935',
            ngrok: 'Ngrok TCP: HTTP + RTMP (cùng host) đều chạy qua tunnel',
            cellular: 'iPhone dùng 4G/5G: PHẢI có public RTMP URL (không dùng IP LAN)'
        }
    });
});
/**
 * QUAN TRỌNG: proxy /live/* (HLS .m3u8 + .ts do NMS/ffmpeg sinh ra ở port 8000 nội bộ) qua
 * chính port 4000 này. Lý do:
 *   - Cloudflare Quick Tunnel chỉ forward 1 port (4000). Nếu trả về link
 *     "http://<lan-ip>:8000/live/..." thì trình duyệt (đang mở trang qua HTTPS tunnel) sẽ
 *     bị chặn bởi Mixed Content (http trong trang https) VÀ CORS Private Network Access
 *     (domain public không được phép gọi thẳng vào IP LAN riêng).
 *   - Proxy qua cùng port/host mà trình duyệt đang kết nối -> luôn same-origin, same-protocol,
 *     không còn Mixed Content, không còn CORS/private-network nữa, không cần mở thêm tunnel.
 *
 * NMS serve mediaroot tại port 8000 với path prefix /live/ (vd: /live/<streamKey>/index.m3u8),
 * nên proxy chỉ cần forward nguyên originalUrl tới localhost:8000 là đúng.
/**
 * Phục vụ trực tiếp HLS (.m3u8 + .ts) từ thư mục ổ đĩa media/replay và media/live.
 * - Giải quyết triệt để lỗi 404: NodeMediaServer port 8000 không có route /replay,
 *   khiến request /replay/.../index.m3u8 bị 404 dù file đã được FFmpeg ghi trên đĩa.
 * - express.static hỗ trợ HTTP Range requests chuẩn (cực kỳ quan trọng để tua/seek video mượt).
 * - Cấu hình CORS mở và no-cache cho .m3u8 để cập nhật playlist mới nhất.
 */
const MEDIA_ROOT = process.env.MEDIA_ROOT ? path_1.default.resolve(process.env.MEDIA_ROOT) : path_1.default.join(__dirname, '../media');
const setHlsStaticHeaders = (res, filePath) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');
    if (filePath.endsWith('.m3u8')) {
        // Playlist phải luôn mới nhất để bắt kịp mép Live 0.5s
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    }
    else if (filePath.endsWith('.ts')) {
        // Mỗi file .ts có tên kèm sessionTag_00001.ts bất biến sau khi ghi xong -> cache immutable giúp tua đi tua lại 0ms không tải lại qua mạng
        res.setHeader('Cache-Control', 'public, max-age=3600, immutable');
        res.setHeader('Content-Type', 'video/MP2T');
    }
};
app.use('/replay', express_1.default.static(path_1.default.join(MEDIA_ROOT, 'replay'), {
    etag: true,
    lastModified: true,
    setHeaders: setHlsStaticHeaders
}));
app.use('/live', express_1.default.static(path_1.default.join(MEDIA_ROOT, 'replay'), {
    etag: true,
    lastModified: true,
    setHeaders: setHlsStaticHeaders
}));
// WebRTC WHEP Reverse Proxy (tránh lỗi Mixed Content HTTPS -> HTTP port 8888 trên slomoview.stream / VPS 157.66.100.10)
app.post('/api/whep/:streamKey', express_1.default.text({ type: ['application/sdp', 'text/plain', '*/*'], limit: '2mb' }), async (req, res) => {
    try {
        const streamKey = (req.params.streamKey || '').replace(/[^a-zA-Z0-9._-]/g, '');
        if (!streamKey) {
            return res.status(400).send('Invalid streamKey');
        }
        const sdpOffer = req.body;
        // Live có tiếng: khi relay AAC -> Opus đang chạy thì CHỈ phát path `_rtc` (có Opus).
        // Path gốc chỉ có AAC nên WebRTC mất tiếng; chỉ fallback về path gốc khi relay không chạy
        // (vd FFmpeg thiếu libopus) để live vẫn có hình. Path `_rtc` chưa sẵn sàng -> 404 -> web tự thử lại.
        // Kich hoat ngay lap tuc WebRTC Audio Relay (AAC -> Opus) khi co yeu cau xem
        (0, mediaServer_1.ensureRtcRelay)(streamKey);
        // Luon uu tien luong co tieng _rtc. Chi fallback neu relay that su bi loi
        let targetKey = (0, mediaServer_1.isRtcRelayFailed)(streamKey) ? streamKey : `${streamKey}${mediaServer_1.RTC_RELAY_SUFFIX}`;
        const ports = [8888, 8889];
        let upstreamRes = null;
        let answerText = '';
        // Nếu relay vừa khởi động, đợi tối đa 1.2s (6 lần x 200ms) để MediaMTX nhận luồng _rtc thay vì trả 404/502
        for (let retry = 0; retry < 10; retry++) {
            for (const port of ports) {
                try {
                    let resp = await fetch(`http://127.0.0.1:${port}/live/${targetKey}/whep`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/sdp' },
                        body: sdpOffer
                    });
                    if (resp.status === 404) {
                        resp = await fetch(`http://127.0.0.1:${port}/${targetKey}/whep`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/sdp' },
                            body: sdpOffer
                        });
                    }
                    if (resp.ok) {
                        upstreamRes = resp;
                        answerText = await resp.text();
                        break;
                    }
                }
                catch (e) { }
            }
            if (upstreamRes)
                break;
            if (targetKey === streamKey || (0, mediaServer_1.isRtcRelayFailed)(streamKey))
                break;
            await new Promise((r) => setTimeout(r, 200));
        }
        // Nếu sau khi đợi mà _rtc vẫn chưa có, fallback về luồng gốc streamKey để đảm bảo luôn có hình
        if (!upstreamRes && targetKey !== streamKey) {
            targetKey = streamKey;
            for (const port of ports) {
                try {
                    let resp = await fetch(`http://127.0.0.1:${port}/live/${targetKey}/whep`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/sdp' },
                        body: sdpOffer
                    });
                    if (resp.status === 404) {
                        resp = await fetch(`http://127.0.0.1:${port}/${targetKey}/whep`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/sdp' },
                            body: sdpOffer
                        });
                    }
                    if (resp.ok) {
                        upstreamRes = resp;
                        answerText = await resp.text();
                        break;
                    }
                }
                catch (e) { }
            }
        }
        if (!upstreamRes) {
            return res.status(502).send('WHEP upstream unavailable');
        }
        res.status(upstreamRes.status);
        res.setHeader('Content-Type', upstreamRes.headers.get('content-type') || 'application/sdp');
        res.setHeader('Access-Control-Allow-Origin', '*');
        const upstreamLoc = upstreamRes.headers.get('location');
        if (upstreamLoc) {
            res.setHeader('Location', upstreamLoc);
            res.setHeader('Access-Control-Expose-Headers', 'Location, Content-Type');
        }
        res.send(answerText);
    }
    catch (err) {
        res.status(502).send('WHEP upstream unavailable');
    }
});
app.all('/api/whep/:streamKey/*', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.status(200).end();
});
/**
 * Xác định base URL public mà trình duyệt/app dùng để tải HLS (.m3u8/.ts), LUÔN cùng
 * host:port + protocol với chính request đang gọi /api/... -> nhờ có proxy /live ở trên nên
 * điều này đúng cho cả 3 trường hợp: LAN, Cloudflare tunnel (HTTPS), hay override thủ công.
 */
function resolveHlsBaseUrl(req) {
    const forwardedProto = req.headers['x-forwarded-proto']?.split(',')[0]?.trim();
    const proto = forwardedProto || req.protocol || 'http';
    const host = req.headers.host || `localhost:${PORT}`;
    return `${proto}://${host}/live`;
}
function resolveReplayHlsBaseUrl(req) {
    const forwardedProto = req.headers['x-forwarded-proto']?.split(',')[0]?.trim();
    const proto = forwardedProto || req.protocol || 'http';
    const host = req.headers.host || `localhost:${PORT}`;
    return `${proto}://${host}/replay`;
}
// ==========================================
// Apple OTA iOS IPA Installation Service
// ==========================================
const appDir = fs_1.default.existsSync(path_1.default.resolve(__dirname, '../../app'))
    ? path_1.default.resolve(__dirname, '../../app')
    : path_1.default.resolve(process.cwd(), 'app');
app.get('/ios/manifest.plist', (req, res) => {
    const host = req.headers.host || 'streamslo.date';
    const forwardedProto = req.headers['x-forwarded-proto']?.split(',')[0]?.trim();
    const proto = forwardedProto || req.protocol || 'https';
    // Apple itms-services bắt buộc HTTPS (trừ localhost test)
    const scheme = proto === 'http' && !host.includes('localhost') && !host.includes('127.0.0.1') ? 'https' : proto;
    // Tìm file .ipa trong thư mục app
    let ipaFilename = 'SloMoLive.ipa';
    if (fs_1.default.existsSync(appDir)) {
        const files = fs_1.default.readdirSync(appDir);
        const found = files.find(f => f.toLowerCase().endsWith('.ipa'));
        if (found)
            ipaFilename = found;
    }
    const ipaUrl = `${scheme}://${host}/ios/${ipaFilename}`;
    const iconUrl = `${scheme}://${host}/vite.svg`;
    const plistXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>items</key>
    <array>
        <dict>
            <key>assets</key>
            <array>
                <dict>
                    <key>kind</key>
                    <string>software-package</string>
                    <key>url</key>
                    <string>${ipaUrl}</string>
                </dict>
                <dict>
                    <key>kind</key>
                    <string>display-image</string>
                    <key>needs-shine</key>
                    <false/>
                    <key>url</key>
                    <string>${iconUrl}</string>
                </dict>
                <dict>
                    <key>kind</key>
                    <string>full-size-image</string>
                    <key>needs-shine</key>
                    <false/>
                    <key>url</key>
                    <string>${iconUrl}</string>
                </dict>
            </array>
            <key>metadata</key>
            <dict>
                <key>bundle-identifier</key>
                <string>com.slomo.live</string>
                <key>bundle-version</key>
                <string>1.0.0</string>
                <key>kind</key>
                <string>software</string>
                <key>title</key>
                <string>SloMo Live 240FPS</string>
            </dict>
        </dict>
    </array>
</dict>
</plist>`;
    res.setHeader('Content-Type', 'application/xml');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.send(plistXml);
});
// Phục vụ trực tiếp file IPA từ folder app
app.use('/ios', express_1.default.static(appDir, {
    setHeaders: (res, filePath) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (filePath.toLowerCase().endsWith('.ipa')) {
            res.setHeader('Content-Type', 'application/octet-stream');
            res.setHeader('Content-Disposition', 'attachment; filename="' + path_1.default.basename(filePath) + '"');
        }
    }
}));
const webDistPath = path_1.default.resolve(__dirname, '../../web/dist');
app.use(express_1.default.static(webDistPath, {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            // Luôn tải index.html mới nhất để trình duyệt/Safari không bao giờ chạy nhầm bundle JS cũ sau khi deploy
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        }
        else if (filePath.includes(`${path_1.default.sep}assets${path_1.default.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
    }
}));
app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/replay') || req.path.startsWith('/live') || req.path.startsWith('/ios')) {
        return res.status(404).json({ error: 'Not found' });
    }
    const indexPath = path_1.default.join(webDistPath, 'index.html');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.sendFile(indexPath, (err) => {
        if (err)
            next();
    });
});
function normalizeDataItem(rawStr) {
    let s = rawStr.trim();
    if (!s)
        return '';
    s = s.replace(/\s+/g, ' ');
    return s.toUpperCase();
}
// Socket.io chỉ lo: room join, card add/edit/delete, GPS, stream lifecycle.
// Toàn bộ video đi qua NMS/RTMP -> HLS (.ts + .m3u8) và web player tự fetch playlist, không
// broadcast frame qua socket nữa.
/** Giới hạn tối đa số viewer (không tính ADMIN và chủ phòng) được vào mỗi phòng */
const MAX_VIEWERS_PER_ROOM = 2;
/** Map<roomId, Map<socketId, userId>> — chỉ chứa socket của viewer thường */
const roomViewers = new Map();
io.on('connection', (socket) => {
    const user = socket.user;
    console.log(`[Socket] Client connected: ${socket.id} | User: ${user ? `${user.username} (${user.role})` : 'Anonymous'}`);
    // Admin tự động tham gia phòng quản trị ngay khi vừa kết nối, không chờ join_room
    if (user?.role === 'ADMIN') {
        socket.join('room_admin');
    }
    const canControlRoom = (targetRoomId) => {
        if (!user)
            return false;
        return user.role === 'ADMIN' || user.id === targetRoomId;
    };
    socket.on('join_room', (data) => {
        if (!user) {
            console.warn(`[Socket] Từ chối kết nối Socket chưa xác thực token: ${socket.id}`);
            socket.emit('error_message', 'Bạn cần đăng nhập với tài khoản hợp lệ.');
            socket.disconnect(true);
            return;
        }
        // Nếu là ADMIN: được phép chuyển sang bất kỳ phòng nào; nếu là USER thường: cố định ở phòng của chính mình
        const roomId = (user.role === 'ADMIN' && data?.roomId) ? data.roomId : user.id;
        // Rời tất cả phòng cũ trước khi vào phòng mới (giữ lại room_admin nếu là Admin)
        Array.from(socket.rooms).forEach((r) => {
            if (r !== socket.id && r !== 'room_admin')
                socket.leave(r);
        });
        // Dọn viewer tracking ở phòng cũ nếu có
        const prevRoomId = socket._viewerRoomId;
        if (prevRoomId && socket._isViewer) {
            const prev = roomViewers.get(prevRoomId);
            if (prev) {
                prev.delete(socket.id);
                if (prev.size === 0)
                    roomViewers.delete(prevRoomId);
            }
        }
        socket._viewerRoomId = undefined;
        socket._isViewer = false;
        const isAdmin = user.role === 'ADMIN';
        const isMobileApp = user.platform === 'mobile';
        // Dọn tracking App Nhập ở phòng cũ nếu có
        const prevAppRoom = socket._appInputRoomId;
        if (prevAppRoom) {
            roomAppInputSockets.get(prevAppRoom)?.delete(socket.id);
            if (roomAppInputSockets.get(prevAppRoom)?.size === 0)
                roomAppInputSockets.delete(prevAppRoom);
            broadcastAppInputStatus(prevAppRoom);
            socket._appInputRoomId = undefined;
        }
        // Giới hạn tối đa 2 thiết bị WEB cùng mở xem phòng (Miễn giới hạn cho Admin VÀ App Nhập iOS mobile để không bao giờ bị đá mất đồng bộ!)
        if (!isAdmin && !isMobileApp) {
            if (!roomViewers.has(roomId))
                roomViewers.set(roomId, new Map());
            const viewers = roomViewers.get(roomId);
            if (viewers.size >= MAX_VIEWERS_PER_ROOM) {
                console.log(`[Socket] Phòng ${roomId} đã đủ tối đa ${MAX_VIEWERS_PER_ROOM} người xem Web. Từ chối ${socket.id}`);
                socket.emit('viewer_limit_reached', { max: MAX_VIEWERS_PER_ROOM, current: viewers.size });
                socket.disconnect(true);
                return;
            }
            viewers.set(socket.id, user.id);
            socket._viewerRoomId = roomId;
            socket._isViewer = true;
            console.log(`[Socket] Web Viewer ${user.username} (${socket.id}) vào phòng ${roomId}: ${viewers.size}/${MAX_VIEWERS_PER_ROOM}`);
        }
        socket.join(`room_${roomId}`);
        if (isMobileApp) {
            if (!roomAppInputSockets.has(roomId))
                roomAppInputSockets.set(roomId, new Set());
            roomAppInputSockets.get(roomId).add(socket.id);
            socket._appInputRoomId = roomId;
            broadcastAppInputStatus(roomId);
            console.log(`[Socket] 📱 App Nhập ${user.username} (${socket.id}) đã vào phòng ${roomId}`);
        }
        if (isAdmin) {
            socket.join('room_admin');
        }
        const activeStream = db_1.db.getLatestStream(roomId);
        const latestGps = db_1.db.getLatestGpsLog(roomId);
        const cardEntries = db_1.db.getCardEntries(roomId);
        const ips = (0, network_1.getLocalIpAddresses)();
        const primaryIp = ips[0] || 'localhost';
        const fakeReq = { headers: socket.handshake.headers };
        const { rtmpHost, rtmpPort } = (0, network_1.resolveRtmpHostForClient)(fakeReq);
        socket.emit('initial_state', {
            roomId,
            activeStream: activeStream || null,
            latestGps: latestGps || null,
            cardEntries,
            liveCards: roomLiveCards.get(roomId) || [],
            liveCardsUpdatedAt: roomLiveCardsUpdatedAt.get(roomId) || 0,
            roundResult: roomRoundResults.get(roomId) || null,
            voiceMicStatus: roomVoiceMicStatus.get(roomId) || null,
            appInputConnected: (roomAppInputSockets.get(roomId)?.size || 0) > 0,
            groupNames: db_1.db.getGroupNames(roomId),
            serverIps: ips,
            serverUrl: `http://${primaryIp}:${PORT}`,
            rtmpIngestUrl: `rtmp://${rtmpHost}:${rtmpPort}/live/`,
            hlsBaseUrl: resolveHlsBaseUrl(fakeReq)
        });
    });
    socket.on('send_gps', (data) => {
        if (!user)
            return;
        const targetRoomId = (user.role === 'ADMIN' && data?.roomId) ? data.roomId : user.id;
        const { lat, lng } = data;
        if (lat && lng) {
            const gpsLog = {
                id: 'gps-' + Date.now(),
                streamId: targetRoomId,
                userId: targetRoomId,
                lat,
                lng,
                recordedAt: new Date().toISOString()
            };
            db_1.db.addGpsLog(gpsLog);
            io.to(`room_${targetRoomId}`).emit('gps_updated', gpsLog);
        }
    });
    socket.on('add_card', (data) => {
        if (!user)
            return;
        const targetRoomId = (user.role === 'ADMIN' && data?.roomId) ? data.roomId : user.id;
        if (!canControlRoom(targetRoomId)) {
            console.warn(`[Socket] Từ chối add_card trái phép từ ${user.username} vào phòng ${targetRoomId}`);
            return;
        }
        const { cardValue, groupCount, targetGroup } = data;
        if (cardValue) {
            const rawItems = cardValue.toString().split(',').map((c) => c.trim()).filter((c) => c.length > 0);
            const numGroups = parseInt(groupCount) || 3;
            rawItems.forEach((itemStr) => {
                const existingEntries = db_1.db.getCardEntries(targetRoomId);
                const normalized = normalizeDataItem(itemStr);
                const sequenceOrder = existingEntries.length + 1;
                const groupIndex = targetGroup ? parseInt(targetGroup) : (((sequenceOrder - 1) % numGroups) + 1);
                const newEntry = {
                    id: 'item-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
                    streamId: targetRoomId,
                    userId: targetRoomId,
                    cardValue: normalized,
                    groupIndex,
                    sequenceOrder,
                    createdAt: new Date().toISOString()
                };
                db_1.db.addCardEntry(newEntry);
            });
            const updated = db_1.db.getCardEntries(targetRoomId);
            io.to(`room_${targetRoomId}`).emit('card_added', { roomId: targetRoomId, allEntries: updated });
        }
    });
    socket.on('edit_card', (data) => {
        if (!user)
            return;
        const targetRoomId = (user.role === 'ADMIN' && data?.roomId) ? data.roomId : user.id;
        if (!canControlRoom(targetRoomId))
            return;
        const { id, newCardValue } = data;
        if (id && newCardValue) {
            db_1.db.updateCardEntry(id, newCardValue);
            const updated = db_1.db.getCardEntries(targetRoomId);
            io.to(`room_${targetRoomId}`).emit('card_added', { roomId: targetRoomId, allEntries: updated });
        }
    });
    socket.on('delete_card', (data) => {
        if (!user)
            return;
        const targetRoomId = (user.role === 'ADMIN' && data?.roomId) ? data.roomId : user.id;
        if (!canControlRoom(targetRoomId))
            return;
        const { id } = data;
        if (id) {
            db_1.db.deleteCardEntry(id);
            const updated = db_1.db.getCardEntries(targetRoomId);
            io.to(`room_${targetRoomId}`).emit('card_added', { roomId: targetRoomId, allEntries: updated });
        }
    });
    socket.on('set_group_names', (data) => {
        if (!user)
            return;
        const targetRoomId = (user.role === 'ADMIN' && data?.roomId) ? data.roomId : user.id;
        if (!canControlRoom(targetRoomId))
            return;
        const { groupNames } = data;
        if (groupNames) {
            db_1.db.setGroupNames(targetRoomId, groupNames);
            io.to(`room_${targetRoomId}`).emit('group_names_updated', { roomId: targetRoomId, groupNames });
        }
    });
    socket.on('undo_card', (data) => {
        if (!user)
            return;
        const targetRoomId = (user.role === 'ADMIN' && data?.roomId) ? data.roomId : user.id;
        if (!canControlRoom(targetRoomId))
            return;
        db_1.db.popCardEntry(targetRoomId);
        const updated = db_1.db.getCardEntries(targetRoomId);
        io.to(`room_${targetRoomId}`).emit('card_added', { roomId: targetRoomId, allEntries: updated });
    });
    socket.on('live_remote_card', (data) => {
        if (!user)
            return;
        const targetRoomId = (user.role === 'ADMIN' && data?.roomId) ? data.roomId : user.id;
        if (!canControlRoom(targetRoomId))
            return;
        const action = data.action || 'ADD';
        const prevCards = roomLiveCards.get(targetRoomId) || [];
        if (action === 'ADD' && data.cardValue) {
            const nowMs = Date.now();
            const prevEmit = socket._lastAppAdd;
            if ((data.source || 'WEB') === 'APP' && prevEmit && prevEmit.val === String(data.cardValue) && nowMs - prevEmit.ts < 45) {
                return;
            }
            socket._lastAppAdd = { val: String(data.cardValue), ts: nowMs };
            const val = data.cardValue === '__hidden__' ? '0' : String(data.cardValue);
            roomLiveCards.set(targetRoomId, [...prevCards, val].slice(-120));
            roomLiveCardsUpdatedAt.set(targetRoomId, nowMs);
        }
        else if (action === 'DELETE') {
            roomLiveCards.set(targetRoomId, prevCards.slice(0, -1));
            roomLiveCardsUpdatedAt.set(targetRoomId, Date.now());
            if (roomRoundResults.has(targetRoomId)) {
                roomRoundResults.delete(targetRoomId);
                io.to(`room_${targetRoomId}`).emit('round_result_cleared', { roomId: targetRoomId });
            }
        }
        else if (action === 'CLEAR') {
            // Chặn các tab Web cũ chưa F5 bắn nhầm CLEAR ngay sau khi bấm Xong Phiên (trong 3 giây)
            const lastFinishTs = roomLastFinishRoundAt.get(targetRoomId) || 0;
            if ((data.source || 'WEB') === 'WEB' && Date.now() - lastFinishTs < 3000) {
                return;
            }
            roomLiveCards.set(targetRoomId, []);
            roomLiveCardsUpdatedAt.set(targetRoomId, Date.now());
            if (roomRoundResults.has(targetRoomId)) {
                roomRoundResults.delete(targetRoomId);
                io.to(`room_${targetRoomId}`).emit('round_result_cleared', { roomId: targetRoomId });
            }
        }
        io.to(`room_${targetRoomId}`).emit('remote_card_received', {
            cardValue: data.cardValue,
            action,
            roomId: targetRoomId,
            source: data.source || 'WEB',
            timestamp: Date.now()
        });
    });
    // Đồng bộ Top 3 nhà cao nhất từ App Nhập lên Web server1 ngay sau khi tính ra kết quả
    socket.on('live_round_result', (data) => {
        if (!user || !data)
            return;
        const targetRoomId = (user.role === 'ADMIN' && data?.roomId) ? data.roomId : user.id;
        if (!canControlRoom(targetRoomId))
            return;
        applyRoundResultUpdate(targetRoomId, data);
    });
    socket.on('live_round_result_clear', (data) => {
        if (!user)
            return;
        const targetRoomId = (user.role === 'ADMIN' && data?.roomId) ? data.roomId : user.id;
        if (!canControlRoom(targetRoomId))
            return;
        roomRoundResults.delete(targetRoomId);
        io.to(`room_${targetRoomId}`).emit('round_result_cleared', { roomId: targetRoomId });
    });
    socket.on('clear_cards', (data) => {
        if (!user)
            return;
        const targetRoomId = (user.role === 'ADMIN' && data?.roomId) ? data.roomId : user.id;
        if (!canControlRoom(targetRoomId))
            return;
        db_1.db.clearCardEntries(targetRoomId);
        roomLiveCards.set(targetRoomId, []);
        roomRoundResults.delete(targetRoomId);
        io.to(`room_${targetRoomId}`).emit('cards_cleared', { roomId: targetRoomId });
        io.to(`room_${targetRoomId}`).emit('round_result_cleared', { roomId: targetRoomId });
    });
    socket.on('finish_round', (data) => {
        if (!user)
            return;
        const targetRoomId = (user.role === 'ADMIN' && data?.roomId) ? data.roomId : user.id;
        if (!canControlRoom(targetRoomId))
            return;
        roomLastFinishRoundAt.set(targetRoomId, Date.now());
        // Xong phiên trên Web chỉ làm mới bộ đệm video Replay (HLS/RAM) & nhảy về Live;
        // GIỮ NGUYÊN dãy số (roomLiveCards) và bảng kết quả Top 3 (roomRoundResults) cho tới khi bấm Làm mới trên điện thoại.
        const liveSession = db_1.db.getActiveStream(targetRoomId);
        const latestSession = db_1.db.getLatestStream(targetRoomId);
        if (liveSession && liveSession.streamKey) {
            (0, mediaServer_1.resetReplaySession)(liveSession.streamKey);
            db_1.db.resetStreamStartTime(liveSession.streamKey);
            const updated = db_1.db.getActiveStream(targetRoomId) || liveSession;
            io.to(`room_${targetRoomId}`).emit('stream_status_changed', { roomId: targetRoomId, status: 'LIVE', session: updated });
            io.to('room_admin').emit('stream_status_changed', { roomId: targetRoomId, status: 'LIVE', session: updated });
        }
        else if (latestSession) {
            if (latestSession.streamKey) {
                (0, mediaServer_1.resetReplaySession)(latestSession.streamKey);
            }
            db_1.db.removeEndedStreams(targetRoomId);
            io.to(`room_${targetRoomId}`).emit('stream_status_changed', { roomId: targetRoomId, status: 'IDLE', session: null });
            io.to('room_admin').emit('stream_status_changed', { roomId: targetRoomId, status: 'IDLE', session: null });
        }
        const ts = Date.now();
        io.to(`room_${targetRoomId}`).emit('round_finished', { roomId: targetRoomId, timestamp: ts });
    });
    // Điều khiển camera từ xa (Focus, Zoom, Exposure) từ Web -> iPhone (Đúng theo room của user)
    socket.on('camera_control', (data) => {
        if (!data)
            return;
        const roomId = data.roomId || (user?.role === 'ADMIN' ? '' : user?.id) || '';
        console.log(`[CameraControl] Room ${roomId} action=${data.action}:`, data);
        // 1. Phát lại cho các web viewer khác trong phòng để đồng bộ trạng thái (khung vàng / mức zoom / mức sáng)
        if (roomId) {
            socket.to(`room_${roomId}`).emit('camera_control_state', data);
        }
        // 2. Chuyển tiếp tới iPhone đang live trong phòng này qua WebSocket
        const payload = JSON.stringify({
            type: 'camera_control',
            action: data.action,
            x: data.x,
            y: data.y,
            factor: data.factor,
            bias: data.bias
        });
        // Ưu tiên tìm đúng iPhone thuộc phòng (roomId hoặc userId)
        let targets = roomId ? iosControlClients.get(roomId) : undefined;
        // Nếu roomId là streamKey, tìm userId của stream đó
        if ((!targets || targets.size === 0) && roomId) {
            const activeStream = db_1.db.getStreams().find(s => s.streamKey === roomId || s.id === roomId);
            if (activeStream && activeStream.userId) {
                targets = iosControlClients.get(activeStream.userId);
            }
        }
        if (targets && targets.size > 0) {
            targets.forEach((client) => {
                if (client.readyState === ws_1.WebSocket.OPEN)
                    client.send(payload);
            });
            console.log(`[CameraControl] ✅ Đã chuyển tiếp lệnh ${data.action} tới ${targets.size} iPhone thuộc room ${roomId}`);
        }
        else if (iosControlClients.size === 1) {
            // Fallback nếu hệ thống chỉ có 1 iPhone đang kết nối
            iosControlClients.forEach((clients) => {
                clients.forEach((client) => {
                    if (client.readyState === ws_1.WebSocket.OPEN)
                        client.send(payload);
                });
            });
            console.log(`[CameraControl] ⚠️ Chuyển tiếp lệnh ${data.action} tới iPhone duy nhất đang online`);
        }
        else {
            console.warn(`[CameraControl] ❌ Không tìm thấy iPhone nào thuộc room: ${roomId}`);
        }
    });
    socket.on('disconnect', () => {
        const appRoomId = socket._appInputRoomId;
        if (appRoomId) {
            const appSet = roomAppInputSockets.get(appRoomId);
            if (appSet) {
                appSet.delete(socket.id);
                if (appSet.size === 0)
                    roomAppInputSockets.delete(appRoomId);
            }
            broadcastAppInputStatus(appRoomId);
        }
        const roomId = socket._viewerRoomId;
        if (roomId && socket._isViewer) {
            const viewers = roomViewers.get(roomId);
            if (viewers) {
                viewers.delete(socket.id);
                if (viewers.size === 0)
                    roomViewers.delete(roomId);
                console.log(`[Socket] Viewer left room ${roomId}: ${viewers?.size ?? 0}/${MAX_VIEWERS_PER_ROOM}`);
            }
        }
        console.log(`[Socket] Client disconnected: ${socket.id}`);
    });
});
// Start Native RTMP/HLS Media Server — đây là nơi duy nhất lưu trữ video (segment .ts + playlist .m3u8).
(0, mediaServer_1.startNativeMediaServer)();
server.listen(PORT, '0.0.0.0', () => {
    const ips = (0, network_1.getLocalIpAddresses)();
    console.log(`Backend Server running on port ${PORT} (Bound to 0.0.0.0)`);
    console.log(`Địa chỉ kết nối từ iPhone trong cùng mạng Wi-Fi:`);
    ips.forEach(ip => {
        console.log(`   -> http://${ip}:${PORT}`);
        console.log(`   -> RTMP ingest: rtmp://${ip}:1935/live`);
        console.log(`   -> HLS playlist: http://${ip}:8000/live/<streamKey>/index.m3u8`);
    });
});
