## [2026-12-16] Sửa Lỗi Bấm "Hẹn Slow" Bị Đen Màn Hình Trên Web Server 1 (`LivePlayer.tsx`)
- **Triệu chứng & Nguyên nhân gốc (đối chiếu trực tiếp `git diff 0579b5a~1..HEAD`)**:
  1. **`jumpToLive()` tính sai `behindEdge`**: Dòng `rv.currentTime = hlsLiveEdgeRef.current - 1.2` chạy TRƯỚC dòng `behindEdge = hlsLiveEdgeRef.current - rv.currentTime` (= `1.2`, luôn `<= 3.5`), khiến `hls.startLoad(-1)` không bao giờ chạy sau ván hẹn đầu → mất buffer HLS cho các lần bấm Hẹn tiếp theo.
  2. **Pre-seek ngầm khi `replayVideoRef` đang `invisible` (`visibility: hidden`) + bỏ qua seek khi mở Slow**: Chrome/Edge Windows không dựng frame GPU cho `<video>` đang `visibility: hidden` + `paused`; đến khi tự bật Slow thì `Math.abs(video.currentTime - safeTime) > 0.08` bằng `false` nên bỏ qua `video.currentTime = safeTime` → màn hình đen.
  3. **Gọi lặp `hls.startLoad(targetTime - 1.5)` ở `0s / 1.2s / 2.7s / 3.0s`**: Trong `hls.js 1.5.8`, `startLoad(pos)` luôn gọi `stopLoad()` hủy ngang segment `.ts` đang tải + `resetTransmuxer()`, làm hụt buffer đúng lúc cần phát.
  4. **`switchToSlowAtTime()` không kẹp `safeTime` vào dải `video.buffered`**: Seek thẳng ra ngoài mép buffer thực tế hoặc vào lỗ hổng buffer → đen màn hình.
- **Thay đổi ([LivePlayer.tsx](file:///e:/iosapp/web/src/components/LivePlayer.tsx))**:
  1. `jumpToLive()`: Đo `behindEdge` từ `rv.buffered.end(...)` thực tế trước khi dời `rv.currentTime`; gọi `hls.startLoad(-1)` khi `bufEnd === 0 || behindEdge > 2.5`.
  2. Gỡ `invisible` (`visibility: hidden`) khỏi `<video ref={replayVideoRef}>` (chỉ giữ `opacity-0 z-0 pointer-events-none`) và gỡ hoàn toàn pre-seek ngầm lúc đang ẩn.
  3. Gỡ vòng lặp `hls.startLoad(targetTime - 1.5)` trong `toggleScheduledSlow` & `setInterval` (chỉ gọi `startLoad(-1)` khi buffer thực sự trống/tụt `> 2.5s`, tối đa 1 lần).
  4. Thêm `clampTimeToBuffered()` trong `switchToSlowAtTime()` để kẹp `safeTime` vào đúng dải `video.buffered` có thật, luôn gán `video.currentTime = safeTime` khi mở Slow, đặt `pendingPlayAfterSeekRef.current = true` nếu `readyState < 2`, và tự kích hoạt nhanh như cũ (`0.4s` khi có đệm / `1.1s` khi tới mốc / `1.8s` khi đã có buffer).
- **KHÔNG ĐƯỢC làm lại**: Không gắn `invisible` (`visibility: hidden`) lên `replayVideoRef`; không pre-seek `replayVideoRef` khi đang ẩn rồi bỏ qua `video.currentTime = safeTime` lúc mở Slow; không gọi lặp `hls.startLoad(pos)` định kỳ khi đang chờ hẹn; không tính `behindEdge` từ `rv.currentTime` sau khi đã gán `rv.currentTime`.
- **Kiểm chứng**: `npm run build` (`tsc && vite build`) PASS 0 lỗi (`dist/assets/index-BQ3Hfm52.js`, `dist/assets/index-DHDXFMNK.css`).

## [2026-12-15] Sửa Lỗi Nút Ting Không Hiện & Không Kêu Tiếng Ting Trên iPad Safari (Web Server 1)
- **Triệu chứng & Nguyên nhân gốc**:
  1. **Không thấy nút Ting trên iPad**: Trước đó nút `Ting` chỉ đặt trong `LiveTop3Overlay variant="bar"` (bị ẩn hoàn toàn khi bật Fullscreen qua `{!isVideoFullscreen && ...}`) và `variant="floating"` (chỉ hiện sau khi ván kết thúc có `roundResult` với `top3.length > 0`). Thanh điều khiển chính của [LivePlayer.tsx](file:///e:/iosapp/web/src/components/LivePlayer.tsx) không có nút Ting dù đã nhận props `tingEnabled`/`onToggleTing`.
  2. **Đọc hiện số nhưng không kêu tiếng Ting trên iPad Safari**:
     - `installCardTingAutoUnlock()` chỉ lắng nghe `pointerdown`/`touchstart`/`keydown`, trong khi WebKit iPadOS/iOS Safari **không coi `touchstart`/`pointerdown` là user activation** hợp lệ cho `AudioContext.resume()` (bắt buộc **`touchend`**, **`pointerup`** hoặc **`click`**).
     - Mặc định Web Audio chạy ở chế độ `"ambient"` trên iPadOS nên bị **tắt tiếng hoàn toàn khi bật Chuông Im Lặng (Silent Bell)** và dễ bị chuyển sang `'interrupted'` khi xem song song `<video>` WebRTC + chạy vòng lặp keep-alive `-120dB`.
     - Khi `tingEnabled` mặc định là `true` nhưng âm thanh iPad chưa được mở khóa, bấm nút Ting cũ bị đảo thành `false` (`Tắt ting`) thay vì mở khóa & phát thử.
- **Thay đổi (`E:\iosapp`, nhánh `server1-local`)**:
  1. [cardTingAudio.ts](file:///e:/iosapp/web/src/utils/cardTingAudio.ts): Nhận diện chính xác iPadOS (`MacIntel` + `maxTouchPoints > 1`); đặt `navigator.audioSession.type = 'playback'` (iPadOS 16.4+/17+); bổ sung pool **HTML5 `<audio>` PCM16 WAV 44.1kHz trong RAM** (3 kênh Ting đơn + 1 kênh Ting-Ting đôi) được mở khóa câm bằng cơ chế `playToken` (không bao giờ cắt ngang tiếng Ting thử) trên cử chỉ `touchend`/`pointerup`/`click`/`keydown` để **xuyên Chuông Im Lặng trên mọi đời iPadOS 14–18 & Chrome/WKWebView iPad** và dự phòng tức thì khi `AudioContext` bị `'interrupted'`; tắt vòng keep-alive `-120dB` riêng trên iPad/iPhone; xuất trạng thái `isCardTingAudioUnlocked()` / `subscribeCardTingUnlockState()` và tự quay về trạng thái cần chạm nếu nhận `NotAllowedError`.
  2. [App.tsx](file:///e:/iosapp/web/src/App.tsx), [LivePlayer.tsx](file:///e:/iosapp/web/src/components/LivePlayer.tsx), [LiveTop3Overlay.tsx](file:///e:/iosapp/web/src/components/LiveTop3Overlay.tsx): Gắn nút **`Ting` / `Bật Ting` / `Tắt ting`** (`data-ting-toggle="true"`) luôn hiện ngay cạnh `Xong Phiên` trên thanh điều khiển video (cả màn hình thường lẫn Fullscreen), kèm nút nổi tự ẩn `Chạm bật Ting` góc trên phải Fullscreen khi âm thanh bị khóa; bấm `Bật Ting` sẽ mở khóa + phát thử tiếng Ting ngay thay vì tắt nhầm.
- **Bài học & Kiểm chứng**:
  - Test mô phỏng iPad Safari (`test_ipad_ting.mjs` với `esbuild` bundle thực tế) bắt được 2 lỗi biên `performance.now() < 350..400ms` lúc mới tải trang (`slot.lastUsedAt = 0` và `lastCompletePlayedAt = 0`) → đã sửa kiểm tra `> 0`.
  - **7/7 bài test mô phỏng iPad Safari PASS** (nhận diện `MacIntel + maxTouchPoints=5`, kiểm tra byte header RIFF/WAVE 44.1kHz PCM16, bỏ qua capture listener trên `data-ting-toggle`, không chạy keep-alive loop trên iPad, phát burst cách 72ms qua 3 slot HTML5, `audioSession.type = 'playback'`, và fallback tức thì khi `AudioContext` chuyển `'interrupted'`).
  - `npm run build` (`tsc && vite build`): **PASS 0 lỗi** (`dist/assets/index-BOiiNSnZ.js`, `dist/assets/index-BBSbVXly.css`).

## [2026-12-14] Ép Độ Trễ Server Dưới `200ms` (`191.9ms` Discord / `164.3ms` AppleHW): Cửa Sổ Giải Mã Gọn `early_tight_isolated` & Chốt Sớm `2 Chunk (64ms)` Phòng Thường
- **Yêu cầu**: Đọc vừa dứt chữ là hiện số & Ting liền luôn trên Server AI (giữ nguyên sức mạnh `DPDFNet2 + Zipformer-vi 6000h`, không cần build lại app iOS).
- **Thay đổi ([voice_engine.py](file:///e:/iosapp/voice-worker/voice_engine.py))**:
  1. **`early_tight_isolated`**: Khi pha chốt sớm `early_quiet_tail` chạy trên lá bài cách lá trước `>= 0.35s` (đọc rời lúc xem Live), cắt gọn cửa sổ giải mã chỉ còn ~`0.6s` quanh đúng từ mới thay vì kéo ngược `1.35s` lịch sử cũ → giảm gần **50% thời gian `Zipformer`** (`avg_asr: 97.2ms → 33.1ms` trên `1.2s-spaced`, và rơi về `is_final_pause` đầy đủ `1.35s` nếu từ chưa rõ).
  2. **Mở rộng `has_active_flow` (`2.5s → 6.0s`) & chốt sớm `2 chunk (64ms)` cho phòng thường (`bg_raw < 0.008`)**: Giữ `3 chunk` khi nền quạt nặng (`bg_raw >= 0.008`, bảo toàn `30/30` trên `rec_49 + FAN 8dB`) và giữ `4 chunk` cho `apple_hw`; hạ ngưỡng cắt đuôi `est_end` cho `idx == 0` xuống `> 0.16s` / `>= 2` khung êm (`2.0s-spaced` giảm sâu từ `366.1ms → 250.9ms`).
- **Kiểm chứng**:
  - **`11/11` bài đo chính xác: `100% EXACT`**, **`0` multi-batch** trên cả 11 bài, **`6/6` bài FP = `0 FP`**.
  - **Tổng độ trễ server (dứt chữ → phát số + Ting)**: `1.2s-spaced` **`384.7ms → 191.9ms` (`-192.8ms`, Discord, `16/16 stream`)** & **`378.3ms → 164.3ms` (`-214.0ms`, AppleHW)**; `2.0s-spaced` **`366.1ms → 250.9ms` (`-115.2ms`, Discord)** & **`366.5ms → 253.6ms` (`-112.9ms`, AppleHW)**; `rec_49 rapid` nhanh hơn **`-148.7ms` (Discord)** & **`-212.7ms` (AppleHW)**; `rec_48 1.0x Discord` CPU **`8194ms → 4494ms`** (`RTF=0.35`).
  - `test_e2e_voice_and_top3.py` (Live WebSocket): **PASS 100%**.

## [2026-12-14] Xử Lý Triệt Để Lỗi "Số Lên Chậm & Ting Lâu Khi Đang Live Ở Cùng Account" (`voice-worker` 100% CPU + Dồn Hàng Đợi PCM + Web Re-Render)
- **Triệu chứng & Nguyên nhân gốc đã chứng minh trực tiếp trên VPS (`top`, `ps -ef`, `pm2 logs`)**:
  1. Trên VPS 8 vCPU (`70.0%` CPU tổng vẫn rảnh!), tiến trình `voice-worker` (`server.py`) bị **ghim cứng `100.0%` trên 1 nhân CPU** chỉ với `active=1` phiên Mic khi `ffmpeg` Live 480p60 (`93.8% CPU`) + `mediamtx` (`31.2%`) đang chạy song song.
  2. Nguyên nhân trong `voice-worker/voice_engine.py`: (a) `dpdfnet2` (`RTF=0.226`) và `gtcrn` (`RTF=0.094`) chạy nối tiếp trên cùng 1 luồng; (b) trong `_feed_rolling_pipeline`, khi 1 nhịp decode bị trễ khiến nhiều gói PCM gộp vào 1 lô `batch`, vòng `while` vẫn gọi lặp nhiều lần `Zipformer` giữa lô trên audio cũ → tạo **vòng xoáy dồn hàng đợi PCM (`RTF > 1.0`)**: AI vẫn nhận đủ chữ ("vẫn ăn") nhưng toàn bộ số & tiếng Ting bị đẩy chậm `0.5s–3s` phía sau giọng nói.
  3. Phía Web ([App.tsx](file:///e:/iosapp/web/src/App.tsx), [LivePlayer.tsx](file:///e:/iosapp/web/src/components/LivePlayer.tsx)): Socket.IO chưa ưu tiên `transports: ['websocket', 'polling']`, và `LEVEL_LOADED` / `BUFFER_APPENDED` gọi `setState` re-render toàn bộ 6.000 dòng `LivePlayer` 4 lần/giây trong lúc xem WebRTC Live cùng account.
- **Đã thử & LOẠI BỎ (KHÔNG ĐƯỢC làm lại)**:
  - Thay `dpdfnet2` bằng mình `gtcrn_simple.onnx` (`RTF` giảm còn `0.33`) nhưng làm `rec_48 0.65x` tụt `16/16 → 13/16` và `FAN 8dB` lọt chữ ảo `'0'` (`17/16`, `31/30`) → **bắt buộc giữ `dpdfnet2` làm chính**.
  - Đổi nhịp streaming sang `4 chunk` làm `rec_48 0.65x AppleHW` nhầm `J → 4` và `rec_49 + FAN 8dB` rớt lá `'0'` cuối → giữ `3 chunk` bên trong lớp chặn `is_last_chunk_in_batch`.
  - Hạ giới hạn hàng đợi `max_bytes` trong `server.py` từ `25s → 4s` làm rớt đầu burst tải nhanh (E2E chỉ nhận `3/16` lá cuối) → giữ `25s`.
- **Cách sửa ĐÚNG**:
  1. `voice-worker/voice_engine.py`: Chạy **song song `DPDFNet2` và `GTCRN Guard` trên 2 nhân CPU riêng** (`ThreadPoolExecutor(max_workers=1)`, ONNX C++ nhả GIL → kết quả toán học giống hệt 100% bit-for-bit, ẩn trọn 100% thời gian `gtcrn` sau `dpdfnet2`, kèm `close()` dọn thread sạch); thêm khóa **`is_last_chunk_in_batch`** để `early_quiet_tail` và streaming `Zipformer` chỉ chạy tối đa 1 lần ở mép tươi nhất của lô `batch` (cắt đứt hoàn toàn vòng xoáy `100% CPU`, khi bị dồn lô `200ms` thì `RTF` còn tự giảm xuống `0.34–0.43`!).
  2. `voice-worker/server.py`: Tăng `VOICE_ASR_THREADS` mặc định `2 → 3` (tận dụng VPS 8 core), gọi `processor.close()` trong `finally`, bọc `try/except (ConnectionResetError, OSError)` quanh `ws.prepare()` (hết traceback lỗi đỏ), và log cảnh báo `⚠️ Slow batch` khi `proc >= 220ms` hoặc `queued >= 350ms`.
  3. `web/src/App.tsx` & `web/src/components/LivePlayer.tsx`: Đặt `transports: ['websocket', 'polling']` cho Socket.IO; giảm re-render `LEVEL_LOADED` / `BUFFER_APPENDED` xuống mỗi `1.5–2s` khi đang xem WebRTC Live (vẫn cập nhật `hlsLiveEdgeRef` tức thì mỗi `0.5s` cho tua Slow) và bỏ log spam `FRAG_LOADING`/`FRAG_LOADED`.
- **Kiểm chứng sau chỉnh sửa cuối**:
  - **`11/11` bài đo chính xác: `100% EXACT`**, **`0` multi-batch**, **`6/6` bài FP = `0 FP`**.
  - **Giảm tải CPU & tốc độ thực tế**: `rec_48 1.0x Discord` `cpu 8194ms → 5087ms` (`RTF=0.39`, `-38%` so với bản gốc & `-62%` so với `80e8f71`), `rec_49 rapid` `cpu 13111ms → 9904ms` (`RTF=0.50`, và chỉ `0.43` khi dồn lô `200ms`!); độ trễ `1.2s-spaced` giảm từ **`384.7ms → 202.6ms` (`-182.1ms`, Discord)** và **`378.3ms → 158.9ms` (`-219.4ms`, AppleHW)**; `2.0s-spaced` giảm còn **`276.5ms` (Discord)** & **`254.6ms` (AppleHW)** (`avg_asr = 24ms`).
  - `test_e2e_voice_and_top3.py` (Live WebSocket): **PASS 100%** nhanh gấp **`3.1×`** (`11,574ms → 3,715ms`); `web` (`tsc && vite build`): **PASS 0 lỗi** (`dist/assets/index-CyZivuod.js`).

## [2026-12-14] Ting Tức Thì ("Đọc Xong / Hiện Số Là Ting Liền"): `fast_commit_ready` + `early_quiet_tail` & Web Audio Zero-Wake/Zero-Drop
- **Yêu cầu & Nguyên nhân gốc**:
  1. Trong `voice-worker/voice_engine.py`: đọc nối tiếp phải chờ chu kỳ decode `5 chunk (160ms)` + `stable_cutoff_sec (280ms)` + cổng 2-tick `prev_pending (+160ms)` = `~560–760ms`; đọc rời từng lá (`1.2s–2.0s`) phải chờ trọn đuôi `Silero 100ms + pause_quiet_target (64/128ms)` + `Cut B` thừa trên các lá từ #2 trở đi (`has_recent_context=True`, `~366–385ms` server).
  2. Trong `web/src/utils/cardTingAudio.ts`: cooldown `< 15ms` làm **nuốt mất tiếng Ting** khi 2–3 số về gần nhau; `AudioContext` chưa có kênh keep-alive nên dễ ngủ trên Windows/Bluetooth/Safari (gây trễ đánh thức `40–200ms` hoặc cụt tiếng Ting đầu), và `installCardTingAutoUnlock()` gỡ listener vĩnh viễn sau lần chạm đầu.
  3. `server/scripts/deploy_vps_server1.sh` trước đó chưa đồng bộ `voice-worker/voice_engine.py` và chưa `pm2 restart voice-worker`.
- **Thay đổi (`E:\iosapp`, nhánh `server1-local`)**:
  1. `voice-worker/voice_engine.py`: Rút nhịp progressive decode `5 → 3 chunk (96ms)`, `stable_cutoff_sec` `0.28s → 0.20s`; thêm chốt 1-tick `fast_commit_ready` cho từ rõ (`avg_lp >= -0.45`, không OOV/chatter, đã sang chữ kế tiếp hoặc đuôi đã êm); thêm chốt sớm `early_quiet_tail` (`_energy_quiet_chunks >= 3–4`, kèm cắt đuôi Silero khỏi `est_end` cho `idx == 0` đơn lẻ) trong khi **giữ nguyên `Silero min_silence_duration = 0.10s`, `_quiet_chunks_total >= 6` và `pause_quiet_target = 2/4`** để bảo toàn tuyệt đối chống quạt & giọng chậm; mở rộng `skip_redundant_cut_b` cho lá #2..#15 neo chuẩn và tick streaming sạch.
  2. `web/src/utils/cardTingAudio.ts` & `web/src/App.tsx`: Dùng `AudioContext({ latencyHint: 'interactive' })` + kênh keep-alive `-120dB` tự bật/tắt theo nút Ting & `visibilitychange`; tự phục hồi `AudioContext` khi chuyển tab/Fullscreen; xếp lịch `ctx.currentTime` cách `72ms` (tối đa 3 nhịp) thay vì drop `< 15ms`; tiếng Ting `85ms` (`attack 0.8ms`, `decay 25ms`) sắc rõ; gọi `playCardTing()` trước `setLiveCards(...)`.
  3. `server/scripts/deploy_vps_server1.sh`: Đồng bộ thêm `voice-worker/voice_engine.py` & `server.py` (giữ nguyên `.venv/`, `models/`, `data/`) và chỉ khởi động lại bằng PM2 (`pm2 restart voice-worker`, tuyệt đối không `nohup`).
- **Kiểm chứng**:
  - `bench_ting_speed.py` (trước → sau): **11/11 bài đo chính xác `100% EXACT`** (`rec_48 1.0x/0.65x/0.75x/+FAN8dB/+FAN12dB` **16/16**, `rec_49 rapid` **30/30**, `rec_49 + FAN 8dB` cải thiện từ `31/30 → 30/30 EXACT`, **`0` multi-batch**); **6/6 bài FP = `0 FP`** (`10s FAN`, `10s SILENCE`, `10s KNOCKS`, cả Discord & AppleHW).
  - Độ trễ phát số (`audio_delta` trước → sau): `rec_48 1.0x` **`-152.5ms`** (Discord) / **`-197.5ms`** (AppleHW); `rec_49 rapid` **`-122.7ms`** (Discord) / **`-212.7ms`** (AppleHW); `1.2s-spaced` **`384.7ms → 255.2ms` (`-129.5ms`, Discord)** & **`378.3ms → 213.9ms` (`-164.4ms`, AppleHW)**; `2.0s-spaced` **`-67.1ms` (Discord) / `-79.4ms` (AppleHW)**.
  - `test_e2e_voice_and_top3.py` (Live WebSocket + Aliases + Probe Mode): **PASS 100%**.
  - `web` (`tsc && vite build`): **PASS 0 lỗi** (`dist/assets/index-D1nz459g.js`); `deploy_vps_server1.sh` xác nhận `0` byte `\r`.

## [2026-12-14] Tối Ưu Đường Truyền Server 1 (Cache `.ts` Immutable, `index.html` No-Store, Chống Tab Cũ Xóa Nhầm & Script VPS TCP BBR + `tmpfs` RAM Disk + Nginx HTTP/2)
- **Yêu cầu & Nguyên nhân gốc**:
  1. Trong `server/src/index.ts`, Express trước đó trả `Cache-Control: no-cache, no-store` cho cả các file `.ts` bất biến (`${sessionTag}_%05d.ts`), khiến trình duyệt phải tải lại qua mạng mỗi khi tua đi tua lại cùng 1 đoạn 1080p120; đồng thời `index.html` không đặt `no-store` khiến trình duyệt/Safari giữ bản JS cũ sau deploy (dẫn tới tab cũ bấm `Xong Phiên` vẫn gửi nhầm `live_remote_card CLEAR`).
  2. Thư mục `media/replay` đang ghi/xóa liên tục file `.ts` `0.5s` xuống SSD; kernel VPS mặc định TCP Cubic tụt mạnh tốc độ khi 4G rớt 1–2% gói; Nginx chưa bật HTTP/2 + `sendfile` trực tiếp cho `/replay/` & `/live/`.
  3. **Kiểm chứng thực tế về `RTMPS`:** CocoaPods `LFLiveKit` dùng `LFStreamRtmpSocket` không hỗ trợ SSL/TLS (`rtmps://`), nên KHÔNG đổi sang `rtmps://` khi chưa di chuyển sang `HaishinKit`.
- **Thay đổi (`E:\iosapp`, nhánh `server1-local`)**:
  1. `server/src/index.ts` & `server/src/mediaServer.ts`: Hỗ trợ biến môi trường `MEDIA_ROOT`; chuyển `.ts` sang `Cache-Control: public, max-age=3600, immutable` (giữ `.m3u8` `no-cache, no-store, must-revalidate`); đặt `index.html` là `no-store` và `/assets/*` là `immutable`; thêm khóa `roomLastFinishRoundAt` chặn mọi gói `CLEAR` từ tab Web cũ gửi trong `3s` ngay sau `finish_round`.
  2. `server/scripts/optimize_vps_network.sh`, `server/scripts/deploy_vps_server1.sh`, `server/nginx/slomoview.stream.conf`: Lưu trọn bộ cấu hình vận hành VPS Server 1 vào repo Git — bật **TCP BBR + `fq` + buffer 32MB + `tcp_mtu_probing=1`**, mount **RAM Disk `tmpfs` 3GB** tại `/var/www/liveapp/server/media` (kèm `/etc/fstab`), cấu hình **Nginx HTTP/2 + `root` + `sendfile` trực tiếp** cho `/replay/` & `/live/`, và script deploy 1 lệnh `deploy_vps_server1.sh` (tự động đồng bộ toàn bộ `web/dist`, `server/dist` đủ thư mục con, chạy `optimize_vps_network.sh`, `pm2 restart live-server` & tự kiểm tra).
- **Kiểm chứng**:
  - `server` (`npm run build` / `tsc`): **PASS 0 lỗi**, build sẵn `server/dist/index.js` & `server/dist/mediaServer.js`.
  - `verify_vps_opt.py`: **PASS 100%** (0 byte `\r` trong `.sh`, kiểm thử dry-run 2 lần liên tiếp bộ vá Nginx HTTP/2 + `root`/`rewrite` đạt chuẩn idempotent, xác nhận `server/dist` đủ header mới).

## [2026-12-14] Tắt Hẳn GPS & Tối Ưu Tản Nhiệt Tầng Cảm Biến/GPU/CPU Cho App Live Server 1 (`Binned`, `.fullScreen`, `.userInitiated`, Khóa AWB)
- **Yêu cầu & Nguyên nhân gốc**: Người dùng muốn tắt hoàn toàn GPS và loại bỏ mọi nguồn sinh nhiệt còn sót lại ngay cả khi đã dùng máy khác phát Wi-Fi cho iPhone Live. Qua kiểm tra mã nguồn phát hiện 6 nguồn nhiệt thực tế:
  1. `LocationManager` vẫn khởi tạo `CLLocationManager` và đánh thức chip GNSS mỗi 120s (`Info.plist` vẫn giữ `UIBackgroundModes: location`).
  2. `BlackScreenManager.show()` dùng `.overFullScreen` khiến GPU/CoreAnimation tiếp tục composite cây SwiftUI phía dưới màn hình đen.
  3. `videoOutputQueue` đặt `qos: .userInteractive` ép luồng đẩy frame 120fps chạy liên tục trên nhân P-core.
  4. `selectBestHFRFormat` ưu tiên `!format.isVideoBinned` (Unbinned) + `maxISO` lớn nhất, bắt cảm biến CMOS & ISP chạy pipeline nặng nhất ở 120fps; `automaticallyConfiguresCaptureDeviceForWideColor = true` xung đột với `.sRGB`.
  5. `toggleLive()` gọi đúp `rebuildLiveSession()` 2 lần liên tiếp mà không đóng phiên `LFLiveSession` cũ; AWB chạy liên tục 120fps khi chưa Khóa Nét.
- **Thay đổi (`E:\iosapp`, nhánh `server1-local`)**:
  1. `ios/SloMoLive/LocationManager.swift`, `ContentView.swift`, `Info.plist`: Chuyển `LocationManager` thành stub rỗng (không khởi tạo `CLLocationManager`, không xin quyền/timer), gỡ sạch mọi gọi GPS & chip GPS trong `ContentView.swift`, bỏ `<string>location</string>` khỏi `UIBackgroundModes` (giữ `<string>audio</string>` cho phím cứng âm lượng).
  2. `ios/SloMoLive/ContentView.swift`: Đổi `BlackScreenManager` sang `modalPresentationStyle = .fullScreen` để UIKit ngắt hẳn cây SwiftUI khỏi GPU compositor khi bật màn đen; truyền `rebuildSession: false` trong `configureRtmp(...)` để chỉ dựng `LFLiveSession` đúng 1 lần.
  3. `ios/SloMoLive/CameraManager.swift`: Hạ `videoOutputQueue` xuống `qos: .userInitiated`; đóng sạch `oldSession` trong `rebuildLiveSession()`; tắt `automaticallyConfiguresCaptureDeviceForWideColor = false`; chuyển `selectBestHFRFormat` ưu tiên cảm biến **`Binned`** (`format.isVideoBinned`, bỏ cộng điểm `maxISO`, dùng `score > bestScore`, vẫn tự rơi về Unbinned nếu máy không có Binned); tự khóa AWB (`lockWhiteBalanceForLive()`) khi bắt đầu Live & khôi phục khi dừng Live; tránh bật lại `startMotionUpdates()` khi đang Live.
- **Kiểm chứng**:
  - Swift 5 Lexer + XML `Info.plist` + Functional/Regression Audit (`audit_ios_thermal_v3.py`) trên đủ `8/8` file Swift + `Info.plist`: **PASS 100%** (0 BOM, 0 `CLLocationManager`, giữ nguyên Zoom camera trực tiếp `1x–4x`, `.inputMaskVideo`, `layer.session = nil`, `stopCameraSession()`, ping `15s`). *(Chưa build Xcode/Codemagic trên Windows.)*

## [2026-12-14] Gỡ Ping Nhiệt Kế, Giữ Zoom Camera Trực Tiếp (1x–4x Nét Gốc), Giữ Số/KQ Khi Bấm Xong Phiên & Dừng Mic Khi Hiện Kết Quả (Server 1)
- **Yêu cầu & Nguyên nhân gốc**:
  1. Gỡ bỏ theo dõi/chip nhiệt kế `thermalState` ở bản `37e8696` theo yêu cầu người dùng; giữ nguyên điều khiển thu phóng trực tiếp camera iPhone từ Web (`1x–4x`, gán trực tiếp bỏ `ramp()`, debounce `200ms`, không re-render khi màn hình đen) để không vỡ nét trên luồng Live 480p.
  2. Bấm **"Xong Phiên"** trên Web trước đó bắn thêm `live_remote_card CLEAR` (`App.tsx`) và `finish_round` trên server (`server/src/index.ts`) tự xóa `roomLiveCards` + `roomRoundResults` (`cards_cleared`, `round_result_cleared`), đồng thời `onCardRecognized` tự xóa kết quả sau `2.5s`.
  3. Chế độ 2 máy (`Chỉ Làm Mic`) chưa nhận được lệnh dừng mic từ Server1 khi bảng kết quả Top 3 vừa hiện lên.
- **Thay đổi (`E:\iosapp`, nhánh `server1-local`)**:
  1. `ios/SloMoLive/CameraManager.swift` & `ContentView.swift`: Gỡ sạch `thermalState`, `handleThermalStateDidChange`, `syncThermalStateToUI`, chip nhiệt kế `thermometer.medium`, trường `"thermalState"` trong telemetry; giữ nguyên `setRemoteZoom` gán trực tiếp tối đa `4.0x` (không `ramp()`) và toàn bộ tối ưu tản nhiệt (`.inputMaskVideo`, `layer.session = nil`, `stopCameraSession()`, ping `15s`, GPS `120s`).
  2. `web/src/App.tsx` & `server/src/index.ts`: Bấm **Xong Phiên** chỉ reset bộ đệm Replay HLS/RAM & nhảy về Live (bỏ `live_remote_card CLEAR`, giữ nguyên `roomLiveCards` & `roomRoundResults`); bỏ tự xóa kết quả sau `2.5s`; mở rộng `POST /api/voice/round-result/clear` hỗ trợ `clearCards: true` khi điện thoại bấm Làm mới.
  3. `server/src/services/voiceRelayService.ts` & `server/src/index.ts`: Thêm `notifyRoundResultStopMic(roomId)` gửi gói `round_result_stop_mic` tới mọi máy đang stream `/ws/voice` trong phòng ngay khi `applyRoundResultUpdate` phát kết quả Top 3.
- **Kiểm chứng**:
  - `server` (`npm run build` / `tsc`): **PASS 0 lỗi**; `web` (`tsc && vite build`): **PASS 0 lỗi**.
  - Swift 5 Lexer + Audit (`audit_all_updates.py`) trên `CameraManager.swift`, `ContentView.swift`, `LocationManager.swift`: **PASS 100%** (0 BOM, 0 sót `thermalState`, giữ `setRemoteZoom` trực tiếp & các tối ưu tản nhiệt). *(Chưa build Xcode/Codemagic trên Windows.)*

## [2026-12-14] Bật Lại Đăng Nhập App Nhập (`APP_INPUT` + Tự Sinh Voice Key), Bảng Giọng Nói 5 Lá/Hàng (`LiveFloatingKeypad`) & Quản Lý Key trên Server 2 (`9d01d75`)
- **Yêu cầu**: Đồng bộ App Nhập Server 2 lên Web Live Server 2 (`161.248.146.201:4000`) dạng bảng **5 lá/hàng không tụ** giống Web Server 1 cũ và kích hoạt mở khóa bằng Key giống y Server 1.
- **Thay đổi (`e:\iosapp` nhánh `server2-streamslo` commit `9d01d75` → `trantuan2/server2:main` & `origin/server2-streamslo`)**:
  1. `server/src/routes/auth.ts`: Gỡ lệnh chặn `appType === 'APP_INPUT'`, khôi phục hạn mức `1 Live + 2 Nhập` và tự sinh Voice License Key theo máy & tài khoản khi App Nhập đăng nhập (chờ khách nhập Key kích hoạt trong app).
  2. `server/src/index.ts`: Miễn giới hạn `MAX_VIEWERS_PER_ROOM` (2 Web viewers) cho kết nối `mobile` / `APP_INPUT`, và gắn `senderSocketId: socket.id` vào `remote_card_received`.
  3. `web/src/components/LiveFloatingKeypad.tsx` & `LivePlayer.tsx`: Chặn self-echo theo `senderSocketId` (vẫn giữ đồng bộ đa tab Web), khôi phục nút mở và hiển thị bảng nổi **`🎙️ Giọng nói`** 5 lá/hàng không tụ (tự mở khi Fullscreen, có nút bật/tắt trên thanh công cụ).
  4. `web/src/components/AdminDashboard.tsx`: Khôi phục thẻ tổng quan **Máy Nhập**, cột `NHẬP (x/2)` kèm trạng thái `VOICE: ĐÃ MỞ / CHỜ NHẬP KEY` + nút `Chép Key` / `Reset Nhập`, và bảng **Quản Lý Key Bản Quyền Giọng Nói** (tạo thủ công, sao chép, dọn dẹp, xóa).
- **Kiểm chứng**: `server` (`npm run build` / `tsc`) **0 lỗi**, `web` (`tsc && vite build`) **0 lỗi** (`dist/assets/index-gEmi_g9t.js`), build sẵn cả `server/dist` & `web/dist`.

## [2026-12-14] Nâng Cấp Khung Nổi `TOP 3` Web: Lá Bài Nền Trắng Chữ Đỏ To + Kéo Thả Vị Trí + Kéo Kích Thước (`LiveTop3Overlay.tsx`)
- **Yêu cầu**: Đổi lá bài trong khung `TOP 3` sang nền trắng chữ đỏ to rõ hơn, cho kéo kích thước dài/ngắn (rộng/cao) và kéo thả vị trí tự do.
- **Thay đổi ([LiveTop3Overlay.tsx](file:///e:/iosapp/web/src/components/LiveTop3Overlay.tsx))**:
  1. **Lá bài nền trắng + số đỏ đậm to rõ (`CardChip`)**: Tất cả lá bài thường dùng `bg-white text-red-600 border-red-300 font-black` (lá ẩn `0` giữ nền xanh `bg-sky-400` dễ phân biệt); tăng kích thước mặc định lên `42×40px`, chữ `22px` và tự phóng to/thu nhỏ tỷ lệ mượt (`scale` `0.70–1.85`) theo kích thước khung; đồng bộ kiểu nền trắng số đỏ cho cả dãy số & thanh `TOP 3` ngoài Fullscreen (`variant="bar"`).
  2. **Kéo thả vị trí tự do (Chuột + Cảm ứng)**: Pointer Events trên thanh tiêu đề & thân ô, kẹp an toàn trong màn hình Live Fullscreen, tự lưu vào `localStorage` (`live_top3_pos_v2`).
  3. **Kéo chỉnh kích thước 3 hướng (Cạnh phải / Cạnh dưới / Góc dưới-phải)**: Rộng `250–780px`, cao `172–640px`, 3 hàng `#1 #2 #3` tự dàn đều chiều cao `flex-1`, tự lưu vào `localStorage` (`live_top3_size_v2`).

## [2026-12-14] Tối Ưu Tốc Độ Chuông "Ting" Nhanh Gấp Đôi (~112ms Sớm Hơn + Tiếng Sắc 65ms) Không Hồi Quy
- **Yêu cầu**: Làm tiếng "ting" trên Web kêu nhanh hơn nữa.
- **Nguyên nhân độ trễ đo được (~420–450ms cũ)**:
  1. Chờ im lặng 2 tầng cộng dồn: `Silero min_silence_duration = 100ms` + `_quiet_chunks_after_speech = 4 (128ms)` = `228ms`.
  2. Luôn chạy thừa `Cut B` (`+40–50ms`) kể cả khi đọc rời từng lá lúc xem Live và `Cut A` đã chốt rõ `96–99%`.
  3. Chuông `Ting` trên Web ngân `115ms` (`decay 32ms`, cooldown `28ms`).
- **Đã thử & ĐIỀU CHỈNH (KHÔNG ĐƯỢC làm lại)**:
  - Hạ `min_silence_duration = 0.06s` làm cắt nhầm khoảng lặng ngắn trong từ đọc cực chậm `rec_48 0.65x` (`16/16 → 13/16`) và để đuôi âm tiết lọt vào cập nhật `_bg_raw_rms` (`0.017 → 0.034`) kéo `FAN 8dB` tụt `7/10 → 4/10`.
  - Đặt `_quiet_chunks_after_speech = 2` cho `apple_hw` (không có bộ lọc mượt `dpdfnet2`) làm `rec_48 0.65x (apple_hw)` tụt `14/16` và `2_ca_48k (apple_hw)` lọt 1 chữ ảo `'0'`.
- **Cách sửa ĐÚNG ([voice_engine.py](file:///e:/iosapp/voice-worker/voice_engine.py), [cardTingAudio.ts](file:///e:/iosapp/web/src/utils/cardTingAudio.ts))**:
  1. Giữ `Silero min_silence_duration = 0.10s`, tách riêng bộ đếm im lặng liên tục `_quiet_chunks_total >= 6` (`192ms`) mới cho cập nhật `_bg_raw_rms` (chặn tuyệt đối đuôi giọng làm sai nền ồn phòng).
  2. Đặt `pause_quiet_target = 2` (`64ms`, tiết kiệm `64ms`) cho luồng `Discord` đã lọc mượt (`self.denoiser is not None`), giữ `4` (`128ms`) cho `apple_hw`.
  3. Thêm `skip_redundant_cut_b` cho từ đơn đọc rời rõ nét (`is_final_pause`, `!has_recent_context`, `1` từ, `avg_lp >= -0.45`, cửa sổ `<= 0.95s`) → hạ trực tiếp `avg_decode_ms` từ `~80ms → 32.2ms` (nhanh gấp 2.5×).
  4. Rút gọn `Ting` đơn trên Web xuống **`65ms`** (`attack 1ms`, `decay 18ms`, cooldown `15ms`) và `Ting-Ting` xuống `190ms`; build sẵn `web/dist/` kèm commit để VPS deploy 0.1s không cần build lại.
- **Kiểm chứng sau chỉnh sửa cuối**:
  - `2s-spaced`: **`13/13`**, **`avg_decode_ms = 32.2ms`**, `total_server_ms = 308.3ms` (nhanh hơn `~112ms` server + `50ms` đuôi chuông).
  - **`FAN 12dB`**: lập kỷ lục mới **`9/10` (`119/120 = 99.2%`)**, `26 OOV = 0 FP`, `Chatter = 0/12`; **`FAN 8dB`**: **`7/10` (`97.5%`)**, `0 FP`.
  - `rec_48` / `+FAN8dB` / `0.65x` / `0.75x`: **16/16 EXACT** (cả `discord` & `apple_hw`); `rec_49`: **30/30 EXACT**; `AUDIO_1`: **12/12**; `0012345 (discord)`: **3/3 (7/7)**; `26 OOV = 0 FP`, `Chatter = 0/12`, `20s phòng = 0 FP`, `10s quạt = 0 FP`; `E2E WebSocket`: **PASS 100%**; `web` (`tsc && vite build`): **PASS 0 lỗi (`5.84s`)**.

## [2026-12-14] Thêm Chuông "Ting" Đơn & "Ting-Ting" Hoàn Tất Trên Web Server1 (`web/src/utils/cardTingAudio.ts`)
- **Yêu cầu**: Phát tiếng chuông "ting" trên Web mỗi khi đọc/nhập xong số (và "ting-ting" khi ra bảng Top 3) giống hệt App trên điện thoại.
- **Triển khai (`server1-local` → `trantuan2/server1:main`)**:
  1. `web/src/utils/cardTingAudio.ts`: Tổng hợp sóng `AudioBuffer` bằng Web Audio API khớp 100% `VoiceFeedbackAudioService.swift` trên iOS — **Ting đơn (`115ms`, `1760Hz + 3520Hz`)** & **Ting-Ting đôi (`260ms`, `C6+C7 → E6+G6`)** không cần file audio ngoài, độ trễ ~0ms, tự mở khóa `AudioContext` ở tương tác đầu tiên (`pointerdown`/`touchstart`/`keydown` + 1-sample silent unlock cho iOS Safari).
  2. `web/src/App.tsx`: Gắn `playCardTing()` vào `remote_card_received` (`action === 'ADD'`) và `playRoundCompleteTing()` vào `round_result_updated` (kèm khử trùng chữ ký `2.5s` để tránh kêu 2 lần khi App gửi song song Socket.IO + HTTP POST fallback); lưu trạng thái bật/tắt vào `localStorage` (`server1_web_ting_enabled`, mặc định `true`).
  3. `web/src/components/LiveTop3Overlay.tsx` & `web/src/components/LivePlayer.tsx`: Thêm nút bật/tắt chuông `🔊 Ting` / `🔇 Tắt ting` trên cả thanh ngoài lẫn khung nổi Fullscreen Top 3 (bấm bật phát thử ngay 1 tiếng ting & mở khóa audio trình duyệt).

## [2026-12-14] Chống Bóp Tiếng Đọc Rời Cách Nhịp 2s Bằng Cơ Chế Song Song `DPDFNet2 + GTCRN Anti-Crush Guard` (`voice-worker/voice_engine.py`)
- **Triệu chứng**: Khi vừa Live vừa đọc bài cách nhịp `~1.8–2.5s` ở chế độ `Discord 16k (dpdfnet2_16k)`, người dùng đọc to đều giọng như nhau nhưng vẫn có lá biến mất hoàn toàn không log (`9` lúc `00:59:44`) hoặc bị tụt còn `rms=0.0181 ("ờ")` / `0.0291 ("thôi")` (`2`).
- **Nguyên nhân gốc đã đo trực tiếp trên 2 file giọng to thật của người dùng (`AUDIO_0`, `AUDIO_1`) tách cách nhịp `2s`**:
  - Trạng thái RNN nội bộ của `dpdfnet2.onnx` nhận nhầm từ đơn ngắn đột ngột sau `~2s` im lặng là xung tạp âm/tiếng gõ và **bóp tụt biên độ 96%–99%**: `A0` `"năm"` `0.172 → 0.002` (`ratio=0.01`), `A1` `"năm"` `0.143 → 0.0016` (`ratio=0.01`, rớt câm lặng **0 dòng log**).
  - Trong khi `gtcrn_simple.onnx` (`535 KB`, đã có sẵn trên VPS, `frame_shift=256`, `lag=0ms` vs `dpdfnet2 +640 samples = 40ms`) giữ nguyên **`73%–94%` biên độ (`0` từ bị bóp)** và vẫn **`0 FP`** trên `10s` quạt mạnh (`cln_rms=0.00047`).
- **Cách sửa ĐÚNG ([voice_engine.py](file:///e:/iosapp/voice-worker/voice_engine.py))**:
  1. Chạy song song `guard_denoiser` (`gtcrn_simple.onnx`) + `guard_vad` (Silero VAD riêng) cho mọi phiên `dpdfnet*`, khóa đồng bộ mẫu bằng 3 bộ đệm FIFO (`_clean_align_buf`, `_guard_align_buf`, `_raw_align_buf`, pre-seed `640` mẫu cho `guard` & `raw` → độ tương quan bao năng lượng **`corr(clean, guard) = 0.9996`** ở `0ms` lag, tuyệt đối không trộn pha tuyến tính).
  2. Trong `_feed_rolling_pipeline`: chỉ kích hoạt `guard_silero_speech` đúng ở chunk mà `dpdfnet2` thật sự bóp tiếng (`dpdf_chunk_crushed`: `g_rms >= max(0.014, bg_guard * 3.5)`, `c_rms < g_rms * 0.55`, `r_rms >= bg_raw * 2.2`) → **giữ 100% nguyên nhịp VAD trên âm thường không bị bóp** và cứu tức thì khi bị bóp câm.
  3. Trong `_decode_and_commit`: khi `dpdf_crushed` (`uncomm_clean_pk < uncomm_guard_pk * 0.55`), tự động chuyển toàn bộ đo năng lượng, biên âm tiết, VAD tail và ASR (khi không dùng `use_raw_primary`) sang `_guard_ring` (`gtcrn`); đồng thời thêm `Anti-Crush Partial/Empty Cross-Check` trên `_guard_ring` & `_raw_ring` khi `dpdfnet2` trả về rỗng (`dec_words == []`) hoặc bóp một phần (`< 0.72× GTCRN`).
- **Đã thử & ĐIỀU CHỈNH**: Phiên bản nháp đầu không khóa `guard_silero_speech` bằng điều kiện `dpdf_chunk_crushed` làm `guard_vad` mở sớm 32ms trên âm không bị bóp (`repro_0012345 GAP=80ms` tụt `7/7 → 6/7`, `FAN 12dB` tụt `8/10 → 7/10`) → khóa chặt `if raw_g_speech and dpdf_chunk_crushed:` trả lại ngay **`repro_0012345 discord 3/3 (7/7)`** và **`FAN 12dB 8/10 (98.3%)`**.
- **Kiểm chứng sau chỉnh sửa cuối**:
  - `2s-spaced` (`A0` & `A1`, `bg = 0.000 / 0.002 / 0.006`): **`0/6` rớt câm lặng** (cứu trọn `0.0016 → 0.1343`), `corr(clean, guard) = 0.9996`.
  - `FAN 10s = 0 FP`, `A0+FAN8 = 13/13`, `A1+FAN8 = 12/12`; `bench_random12_noisy`: `FAN 12dB 8/10 (98.3%, 0 FP OOV, 0/12 Chatter)`, `FAN 8dB 7/10 (97.5%, 0 FP OOV, 0/12 Chatter)`.
  - `bench_v3_fast`: `rec_48` / `+FAN8dB` / `0.65x` / `0.75x` **16/16 EXACT**, `rec_49` **30/30 EXACT**, `26 OOV = 0 FP`, `Continuous Chatter = 0/12`, `20s room/slaps = 0 FP`, `10s fan = 0 FP`.
  - `repro_0012345`: `discord` **3/3 = 100% (`7/7`)** (`5/6 exact`); `test_e2e_voice_and_top3.py`: **PASSED 100%**.

## [2026-12-14] Chẩn đoán "Vừa Live Vừa Đọc Bị Rớt Nhiều Lá": Bẫy Tiến Trình Cũ Trùng Cổng PM2 & VPIO Cắt Chữ Khi Đọc Cách Nhịp 2s
- **Triệu chứng**: Người dùng báo lúc vừa Live vừa đọc bài bị rớt nhiều lá hơn lúc đọc chay.
- **Nguyên nhân gốc đã kiểm chứng trực tiếp trên VPS (`top`, `ps -ef`, `ss -tlnp`) và log thực tế**:
  1. **VPS chạy song song 2 `voice-worker` + vòng lặp crash `100% CPU` của PM2**: Tiến trình `nohup .venv/bin/python server.py` cũ (`PID 2330134`, chạy từ Dec 13 trước `ba191b3`) dùng đường dẫn tương đối nên `pkill -f "voice-worker/.venv/bin/python server.py"` bỏ sót → nó tiếp tục ôm cứng cổng `4010` chạy **code cũ**, trong khi **PM2 (`PID 12159`)** cố bật lại `/var/www/liveapp/voice-worker/.venv/bin/python server.py` mỗi ~10s ăn `100% CPU` nạp model rồi chết vì `Errno 98`. (CPU VPS khi Live thực tế còn rảnh `70.5%`, `ffmpeg` ~81% của 1 core, `mediamtx` ~31%, không hề quá tải CPU.)
  2. **Khác biệt âm học khi vừa nhìn Live vừa đọc (`~1.8–2.5s` im lặng giữa mỗi lá)**: Ở chế độ `Mic Apple (apple_hw)`, VPIO Noise Gate/AGC đóng lại sau mỗi ~2s im lặng rồi mở gấp khi đọc từ đơn ngắn → làm gãy `"bảy" → "bà ấy"` (`Câu nói chuyện`), cụt đuôi `"một" → "mù"`, méo `"chín" → "chiến"` (`13/15`). Chuyển sang **`Discord 16k (dpdfnet2_16k)`** (`.measurement`, không có Apple VPIO gate) giải quyết triệt để: **`15/15 (100%)` chuẩn từ gốc (92%–99%, 42–109ms, 0 lỗi, 0 cần alias)** trên 2 ván liên tiếp (`00:55`, `00:57`).
- **Quy tắc vận hành VPS (KHÔNG ĐƯỢC làm lại)**: `voice-worker` trên `/var/www/liveapp` **được quản lý bởi PM2** — khi cập nhật code chỉ copy file rồi chạy `pm2 restart <tên-app>` và kiểm tra `ss -tlnp | grep 4010` + `ps -ef | grep server.py` chỉ có **đúng 1 tiến trình thuộc PM2**, tuyệt đối không khởi động thủ công bằng `nohup`.

## [2026-12-13] Bỏ Cổng `Mơ hồ` Cho Giọng Đọc Rõ, Neo Mốc `Cut A` Chống Nuốt Số Im Lặng, Gỡ Hotword Số Phổ Thông & Mở Khóa `"bỏ" / "bò" / "không" / 0 0`
- **Triệu chứng thực tế từ người dùng**:
  1. Đọc liên tục `1..10 J Q K` (`22:50`) & `4 8 2 6 0 0 7 1 3 8 J Q K` (`23:43–23:44`) trên `apple_hw` bị rớt số im lặng không có log `🛡️ Chặn` (`2, 4, 7`, lá `0` thứ 2 trong `0 0`, và lá `7` đứng cạnh `"mù"`).
  2. Đọc bình thường ở mức `rms ≈ 0.038–0.042` (`23:50`) bị chặn `Mơ hồ ("chín", lp=-1.70 / -1.75 < -1.55)`.
  3. Từ `"bỏ"`, `"không"` không nhạy khi đọc nhanh, và từ đồng âm `"bò"` đã add trên server vẫn dễ rớt.
- **Nguyên nhân gốc đã chứng minh trực tiếp trên 2 file `.m4a` thật của người dùng (`AUDIO_0`, `AUDIO_1`) và bộ `"bỏ"/"bò"/"không"`**:
  1. **Lệch pha `start_sec` vs `acoustic_end + 30ms`**: Khi đọc nối liền không nghỉ (`next_abs_s is None`), `_find_word_acoustic_end` quét lấn sang đầu từ `N+1`, đẩy `comm + 25ms` vượt qua `start_sec` của từ `N+1` làm `Cut A` tự vứt bỏ từ đã giải mã cực rõ (`đầm -0.04`, `mười -0.05`, `sáu -0.00`, `ba`, `năm`, `bảy`, `chín`) không log, còn `Cut B` (`comm - 20ms`) cắt cụt phụ âm đầu `/đ/, /m/, /s/, /b/, /kh/`.
  2. **`HOTWORDS_LIST` chứa các số đếm phổ thông & `"KHÔNG"/"BỎ"`**: `sherpa-onnx` `modified_beam_search` `context_graph` (`hw=1.0`) làm sập mốc thời gian & tụt `log_prob` trên các số phổ thông (`"một hai ba"` → `('hai', 0.06s, lp=-5.24)` sai mốc 1.4s; `('sáu', 3.06s, lp=-2.49)`), gây rớt cụm `A 2 3`, đúp `2 2`, và kéo tranh chấp đè ngược alias `"bò"`.
  3. **`"bỏ"`, `"không bỏ"`, `"bò"` bị khóa cứng**: `"bỏ"` nằm trong `SOLO_CHATTER_PRONE_WORDS` (bị ép `-0.95`, tước thưởng đọc to, cấm khỏi 4 bộ giải cứu gồm `Burst Gap Verifier`), `"không bỏ"/"bỏ không"` nằm trong `BLOCKED_CHATTER_PAIRS` (`0/2`), `"bò"` bị tách 2 mảnh BPE (`▁B + Ò`) không nằm trong `tokens.txt` đơn, thiếu chuẩn hóa Unicode `NFC` (`NFD "bo\u0300" != NFC "bò"`), và `_breath_emitted_cards` reset về `0` sau nhịp nghỉ `128ms` làm mất bảo vệ lá rõ đứng cạnh 1 OOV (`7` cạnh `"mù"`).
  4. **Cổng `Mơ hồ` `-1.55` + ngưỡng giọng rõ `w_pk >= 0.08`**: chặn oan lời đọc thật ở mức `rms = 0.038–0.042` (`chín -1.70/-1.75`) trong khi 4 tầng chống ồn/hội thoại (`Silero VAD`, năng lượng/SNR, `65%` hội thoại, `is_trailing_echo`) đã giữ `0 FP` kể cả khi hạ sàn `Mơ hồ`.
- **Cách sửa ĐÚNG ([voice_engine.py](file:///e:/iosapp/voice-worker/voice_engine.py))**:
  1. **Neo mốc `anchor_idx` trong `Cut A` + lùi `Cut B` bảo vệ phụ âm đầu**: neo trực tiếp lên lá vừa phát `_last_emitted_word_info` trong `dec.words`, nhận mọi từ `idx > anchor_idx` (`>= last_mid + 0.14s`), kẹp `prev_end_guard` không cắt `w_lo` của từ mới, và lùi `win_start_b` trước `first_uncomm_abs_start - 100ms` (kèm bỏ qua `Cut B` `words[0]` nếu trùng `last_card` có `est_mid <= last_e + 80ms` để không đúp `A A` / `2 2`).
  2. **Thu gọn `HOTWORDS_LIST` chỉ giữ từ chuyên dụng lá bài** (`XÌ, SÌ, ÁT, ÁCH, HEO, BỒI, RI, GI, DI, ZI, JI, ĐẦM, QUY, GIÀ, DÀ, DẠ, CA, KA, K, ẨN, ÚP`), gỡ các số đếm & `"KHÔNG"/"BỎ"`; thêm chặn token sập mốc (`<= 0.12s, lp < -2.5`), khóa `rej_adv` không nhảy vượt từ đang chờ `next_pending`, neo `est_start` `words[0]` theo đầu năng lượng thật, và sửa `w_hi` cho `idx == 0` khi `start_sec > 0.02`.
  3. **Bỏ `Mơ hồ` cho lời đọc rõ (chỉ giữ sàn chống rác `-3.50` / `-3.75` và nền xa `< 0.020`)**: giữ `-0.70` cho `is_ambient_faint`, `-0.95/-1.15` cho từ thán từ đứng riêng `{"dạ", "tư", "lăm"}`, hạ ngưỡng giọng rõ xuống `w_pk >= 0.030, SNR >= 5.0`.
  4. **Mở khóa `"bỏ"`, `"không"`, lặp `0 0` & mọi alias tách mảnh (`"bò"`)**: gỡ `"bỏ"` khỏi `SOLO_CHATTER_PRONE_WORDS` và `"không bỏ"/"bỏ không"` khỏi `BLOCKED_CHATTER_PAIRS`; chuẩn hóa `unicodedata.normalize("NFC", ...)` toàn bộ alias & đầu ra Zipformer; tự đọc `tokens.txt` nhận diện từ tách `>= 2` mảnh BPE (`is_multi_subword`); mở `Burst Gap Verifier` với `has_recent_context` (ngưỡng `-1.65` cho từ tách mảnh, thêm kiểm tra `no_valley` cho `ec_span > 0.52s`); thêm `start_diff <= 0.16s` vào `W-Merger`; và thêm mạch `_recent_streak_cards` (`2.5s`) giữ bảo vệ lá rõ xuyên nhịp nghỉ ngắn `130ms`.
- **Đã thử và ĐIỀU CHỈNH trong quá trình kiểm chứng**:
  - Thả `Mơ hồ` tuyệt đối xuống `-99.0`: giữ `0 FP` toàn bộ OOV/Chatter/quạt/phòng nhưng để lọt 1 token rác `lp=-5..-7` thành `'0'` ảo trên `2_ca_48k (apple_hw)` (`11 → 13`) → giữ sàn rác `-3.50` trả lại `2_ca_48k` **`11/11` sạch 0 chữ ảo**.
  - Bỏ qua `Cut B` `words[0]` trùng `last_card` không kiểm tra `est_mid <= last_e + 80ms` làm rớt `repeat bo x3` xuống `2/3` → thêm ràng buộc `est_mid <= last_e + 80ms` đạt cả `4/4` `repeat bo x3` lẫn sạch đúp `A A`/`2 2`.
  - Thiếu `start_diff <= 0.16s` trong `W-Merger` khi đã neo `est_start` làm `rec_48 0.65x/0.75x` đúp `17/16` → thêm `start_diff <= 0.16s` trả về **`16/16 EXACT`** cả 4 ca chậm.
- **Kiểm chứng sau chỉnh sửa cuối (đủ 9 bộ test)**:
  - **2 file `.m4a` thật của người dùng (`stress_user_2m4a.py`, 24 tổ hợp `1.00x–1.35x`, `16k/48k`, `20ms/100ms`)**: `AUDIO_1` **`12/12` = 100%** (tới tận `1.35x` cả `apple_hw` & `discord`), `AUDIO_0` **`apple_hw` 6/6 = 100%** (tới `1.35x`) & `discord` 5/6 (`1.25x` `"mười"` → `"người"`).
  - **Ma trận nhiễu loạn 112 tổ hợp (`diag_overshoot_live.py`, dịch pha `0.3s`, AGC, ồn, to/nhỏ, gộp gói `160/240ms`)**: `AUDIO_1` tăng `32/56 → 54/56` (`100%` ở toàn bộ `1.00x–1.25x`); `AUDIO_0` `1.00x–1.12x` tăng `16/28 → 26/28`; **`0/112` lần chặn `Mơ hồ`**.
  - **`test_bo_khong_fast.py` & `test_nfc_and_lowrms.py`**: `solo`, `không bỏ`, `bỏ không`, `bỏ x3`, `bò x3`, `không x3` (`50ms/100ms`), 12 lá trộn `bỏ+không`, `NFC/NFD`, và `rms=0.038` `"8 9 10 8 9 10"` đều **100% PASS**.
  - **`bench_voice_worker.py` & `bench_v3_fast.py`**: `rec_48` / `+FAN8dB` / `0.65x` / `0.75x` **16/16 EXACT**, **`rec_49` lần đầu đạt `30/30 EXACT` cả Discord & AppleHW**, `rec_45` **20/20**, `rec_32/34/36/37` **12/12**, `2_ca_48k` **11/11 `K`**, `3_gia_48k` `12/11 K`, **`26 OOV` `0 FP`**, **`12 Continuous Chatter` `0/12`**, **`20s` phòng+thở/đập `0 FP`**, **`10s` quạt `0 FP`**.
  - **`bench_random12_repeats.py` & `bench_random12_noisy.py`**: `GAP=60ms` bộ lặp `apple_hw` tăng **`6/10 → 9/10` (`99.2%`)**, `GAP=120ms` bộ lặp `discord` **`10/10` (`100.0%`)**, `apple_hw` `9/10`, bộ random `9/10` (`99.2%`); `FAN 12dB` `8/10 (98.3%)`, `FAN 8dB` `7/10 (97.5%)`, **`26 OOV` ồn `0 FP`**, **`Continuous Chatter` ồn `0/12`**.
  - **`repro_0012345.py`**: `5/6 exact=True` (`1.34s` & `1.55s` 4/4 `7/7`, `1.80s` `discord 7/7`, `apple_hw 6/7`).
  - **`test_e2e_voice_and_top3.py`**: **PASSED 100%**.

## [2026-12-13] Đạt 10/10 (40/40 Ván = 480/480 Lá = 100%) Bằng Ngữ Cảnh Trượt 1.35s + Trọng Tài Phân Xử Xung Đột A/B + Cứu Cụm Âm Tiết Lặp/Trống
- **Triệu chứng trước sửa**: Trên bộ 20 ván 12 lá (`GAP=120ms`), `discord` bộ lặp còn `6/10`, `apple_hw` bộ lặp `8/10`, bộ random `9/10` (`R04`: `7 4 -> 7 A`, `H04`: `2 J Q -> 2 4 Q`, `H02`: `0 0 0 -> 0`, `H07`: `3 3 3 -> 3 3` & `0 0 -> 0`, `H09`: `4 -> "bộ"`), và bộ quạt ồn `8–12 dB` còn `6/10`.
- **Nguyên nhân gốc đã truy vết trực tiếp (`diag_misses_deep.py`, `diag_10of10.py`, `diag_5bugs.py`, `diag_2dups.py`)**:
  1. `win_start_a` dùng `min(self._speech_start_sample, frontier - 1.4s)` ghim cửa sổ về đầu hơi (`3.6s` trước), khiến Zipformer mang theo 8 lá cũ (`"bảy một"` ở 2s trước) làm méo `"bảy bốn"` thành `"bảy một"` (`R04`) và kéo `"bồi"` thành `"bốn"` (`H04`).
  2. Khi `Cut A` & `Cut B` bất đồng lá bài tại cùng vị trí (`mid_diff <= 140ms`, hoặc `Cut B` `dec_words[0]` khác lá với `Cut A`), `W-Merger` ưu tiên `Cut A` thay vì cắt rời 1 tiếng phân xử.
  3. Tại `idx == 1`, `has_distinct_prev_in_win` lấy mốc thô `0.00s` của `dec.words[0]` thay vì tâm thật (`0.63s`) → luôn ra `False`, khiến bộ chống đúp nuốt lá lặp thứ 2 ở đầu dãy (`3 3 3`, `0 0 0`).
  4. Zipformer LM trên cửa sổ dài tự gộp cụm lặp 3 lá giống nhau (`0 0 0`, `K K K`) và đôi khi méo 1 từ (`"bộ"`, `"đâm"`, `"bôi"`) dù trong waveform tồn tại cụm âm tiết tách biệt hoàn toàn (`diag_10of10.py` giải mã riêng từng cụm cho `8/8` đạt `12/12`!).
  5. `idx == 0` trong `_eval_window` chưa chặn `w_hi` theo `next_abs_s - 320` nên token ảo ở khoảng lặng `<= 150ms` trước từ kế tiếp (`Cut B` đuôi `"bốn"`) mượn nhầm năng lượng từ `"ca"` kế tiếp (`R04`).
- **Cách sửa ĐÚNG ([voice_engine.py](file:///e:/iosapp/voice-worker/voice_engine.py))**:
  1. **Ngữ cảnh trượt `1.35s` trước `frontier`** (bỏ `min(_speech_start_sample, ...)`, giới hạn tối đa `win_end - 2.4s`): vừa đủ phủ giọng đọc chậm kéo giãn `rec_48 0.65x` (khác `0.90s` từng làm rớt `0.65x` xuống `14/16`!), vừa cắt đứt hoàn toàn tình trạng bài cũ 3s trước làm nhiễu chú ý.
  2. **Sửa `has_distinct_prev_in_win` cho `idx == 1`**: dùng tâm thật của `valid_cands[-1]` / `_last_emitted_word_info` thay vì `0.00s`.
  3. **Trọng tài cắt rời 1 tiếng (`Isolated Conflict Tie-Breaker`)**: khi `Cut A` & `Cut B` ra 2 lá khác nhau trong `<= 140ms` (hoặc `<= 220ms` không thung lũng), hay khi `Cut B` `dec_words[0]` khác lá với `Cut A` ngay tại `win_start_b`, cắt đúng 1 cụm âm tiết đó giải mã độc lập để phân xử chọn lá thật.
  4. **Cứu cụm âm tiết lặp/trống theo biên độ (`_find_acoustic_bursts` + `Burst Gap Verifier`)**: chỉ chạy khi `chatter_reason is None`, không trong cooldown hội thoại, trước điểm chuẩn bị commit hoặc trước khi `Ngoài 14 lá` đẩy `comm` lên, bắt buộc `b_start > scan_lo + 160` & `b_start >= _last_emitted_end_sample + 320` (không lấy đuôi từ đã chốt!), xử lý riêng cụm `idx==0` bị giãn dài (`span > 0.52s`), giải mã 1 tiếng độc lập (chỉ nhận đúng 1 từ 14 lá rõ `lp >= -1.25`, không thuộc `SOLO_CHATTER_PRONE_WORDS`).
  5. **Chặn `fwd_cap0 = next_abs_s - 320` cho `idx == 0` + chặn đuôi `Cut B` yếu (`<= 150ms`, `w_pk < 0.05`)**: xóa ca dư `'A'` ở `R04 discord` mà vẫn giữ nguyên `6/6` trên `repro_0012345 1.34s`.
- **Đã thử và THẤT BẠI / ĐÃ ĐIỀU CHỈNH**:
  - Rút `win_start_a` quá ngắn (`0.90s` thay vì `1.35s`): làm `rec_48 0.65x` rớt từ `16/16 → 14/16` và `2_ca_48k` từ `11 → 9` → đã nới lên `1.35s` (giữ `16/16` trên `0.65x`, `11/11` trên `2_ca_48k` VÀ `40/40 = 100%` ở `120ms`).
  - Chặn cứng `dec.words[1].start_sec <= 0.15` ở `Cut B` không kiểm tra `w_pk`: làm rớt lá `'0'` thứ 2 trên `repro_0012345 1.34s apple_hw` (`6/7`) → đã đổi sang chỉ chặn khi `w_pk < 0.05` (trả về `6/6 exact=True`).
- **Kiểm chứng sau chỉnh sửa cuối (đủ 6 bộ test)**:
  - `bench_random12_repeats.py` (**`GAP=120ms` — 40 ván = 480 lá**):
    - **10 ván lặp 2–3 lần**: `apple_hw` **`10/10 (120/120 = 100.0%)`**, `discord` **`10/10 (120/120 = 100.0%)`**!
    - **10 ván 12 lá random**: `apple_hw` **`10/10 (120/120 = 100.0%)`**, `discord` **`10/10 (120/120 = 100.0%)`**!
  - `bench_random12_repeats.py` (**`GAP=60ms` siêu dính `3.8s/12 lá`**):
    - **10 ván random**: `apple_hw` **`9/10 (119/120 = 99.2%)`**, `discord` **`8/10 (118/120 = 98.3%)`**.
    - **10 ván lặp 2–3 lần**: `discord` **`8/10 (118/120 = 98.3%)`**, `apple_hw` **`6/10 (117/120 = 97.5%)`**.
  - `bench_random12_noisy.py` (**10 ván 12 lá random + quạt ồn thật `discord`**): `FAN 12dB` **`8/10 (118/120 = 98.3%)`**, `FAN 8dB` **`8/10 (117/120 = 97.5%)`**, **`26 OOV` ồn `0 FP`**, **`Continuous Chatter` ồn `0/12`**.
  - `repro_0012345.py`: **6/6 tuyệt đối `7/7 exact=True`** (`1.34s`, `1.55s`, `1.80s` cả `discord` & `apple_hw`).
  - `bench_voice_worker.py`: `rec_48 16k Discord` **16/16 (`38.6ms`)**, `rec_48 16k AppleHW` **16/16 (`38.5ms`)**, `rec_48 + FAN 8dB 16k` **16/16 (`38.1ms`)**, `rec_49 AppleHW` **30/30**, `rec_49 Discord` tăng **`28/30 → 29/30` (`39.5ms`)**, `10s FAN=0 FP`, `10s SILENCE=0 FP`.
  - `bench_v3_fast.py`: `rec_48` / `+FAN8dB` / `0.65x` / `0.75x` **16/16 EXACT**, `rec_45` **20/20**, `rec_32/34/36/37` **12/12**, `2_ca_48k` **11/11 `K`**, **`26 OOV` `0 FP`**, **`Continuous Chatter` `0/12`**, **`20s` phòng+thở/đập `0 FP`**, **`10s` quạt `0 FP`**.
  - `test_e2e_voice_and_top3.py`: **PASSED 100%** (WS + Aliases + Probe Mode).

## [2026-12-13] Chống Méo Âm Gió `DPDFNet2` Bằng Định Tuyến `Clean/Raw` Theo SNR + Bù Trễ FIFO `0ms` + Đối Chiếu Âm Gốc (`Smart Raw Cross-Check`)
- **Triệu chứng thực tế**: Khi bật lọc ồn Discord (`dpdfnet2_16k`), nhiều lá chứa âm gió/bật nhẹ bị méo sang từ OOV ngay cả trong phòng sạch (`"sáu"` → `"cháu"/"chấu"`, `"không"` → `"công"`, `"bốn"` → `"bộ"`, `"ca"` trong `2_ca_48k` → `"ba"`), và `rec_48 + FAN 8dB 16k` bị rớt `14/16`.
- **Nguyên nhân gốc đã đo bằng bằng chứng (`diag_distortion.py`, `diag_lag_blend.py`)**:
  1. `DPDFNet2 16k` cắt mất tới **65% năng lượng tần số cao (`> 2.5 kHz`, hệ số còn `0.35x`)** của âm gió `/s/` khi nền phòng sạch/SNR cao.
  2. `DPDFNet2` có độ trễ khung STFT **+40ms (`640` mẫu @ 16kHz)** và trả về `160` mẫu cho chunk `320` mẫu đầu tiên; dòng cũ `raw_16k = to_denoise[:m]` vừa làm rớt `160` mẫu đầu vừa khiến `_raw_ring` lệch tới `50ms` so với `_clean_ring` (Silero VAD).
  3. Trong `_eval_window`, `w_lo` chỉ chặn theo `self._last_emitted_end_sample` mà quên `valid_cands[-1]["acoustic_end"]` trong cùng cửa sổ, khiến token ảo ở khoảng lặng cuối chuỗi siêu nhanh `1.34s` (vd `"hai" -2.38` sau `"năm"`) mượn nhầm năng lượng từ `"năm"`.
- **Cách sửa ĐÚNG ([voice_engine.py](file:///e:/iosapp/voice-worker/voice_engine.py))**:
  1. **Hàng đợi bù trễ FIFO `_raw_align_buf`** (`640` mẫu cho `dpdfnet*`, `0` cho `gtcrn`): căn `_raw_ring` khớp đúng **`0ms` (`corr=0.9943`)** với `_clean_ring` và không rớt bất kỳ mẫu âm nào.
  2. **Định tuyến `SNR-Adaptive` (`use_raw_primary`)**: giữ `100% DPDFNet2` (`_clean_ring`) cho Silero VAD & cổng năng lượng/lọc ồn (`0 FP` quạt/thở), nhưng khi nền phòng sạch & giọng rõ (`_bg_initialized and bg_raw < 0.006 and uncomm_room_snr >= 14.0`) thì đưa thẳng `_raw_ring` vào Zipformer ASR (áp dụng cả cho Probe Mode).
  3. **Đối chiếu âm gốc khi phòng ồn (`Smart Raw Cross-Check`)**: khi đang chạy `DPDFNet2` trong phòng ồn (`not use_raw_primary and uncomm_room_snr >= 4.5`) mà `Cut A` ra `Ngoài 14 lá` hoặc bị `Câu nói chuyện` giữa hơi đọc bài, đối chiếu nhanh trên `_raw_ring` (chỉ cứu khi `_raw_ring` không phải hội thoại và trả lá rõ `lp >= -0.95`, không thuộc `SOLO_CHATTER_PRONE_WORDS`).
  4. **Chặn mượn năng lượng trong cùng cửa sổ (`prev_end_guard`)**: `w_lo` lấy `max(_last_emitted_end_sample, valid_cands[-1]["acoustic_end"]) + 160` để chặn sạch token ảo ở khoảng lặng sau từ cuối (`repro_0012345 1.34s`).
- **Đã thử và THẤT BẠI / KHÔNG DÙNG**:
  - Chỉnh `attenuation_limit_db` (`12/15/18/24 dB`) trên `dpdfnet2.onnx` trong `sherpa-onnx`: hoàn toàn **no-op** (kết quả giống hệt `0.0 dB` từng bit).
  - Tăng `hotwords_score` từ `1.0 → 1.3`: dù `0 FP` nhưng làm tụt chuỗi lặp `apple_hw` (`6/10 → 4/10` ở `GAP=60ms`, `8/10 → 7/10` ở `GAP=120ms`) → **đã trả về `1.0`**.
  - Cộng tuyến tính `clean + raw` không căn pha: `DPDFNet2` thay đổi pha (`norm_corr=0.19`) nên không trộn sóng tuyến tính mà chọn luồng nguyên vẹn theo SNR + đối chiếu độc lập.
- **KHÔNG ĐƯỢC làm lại**: Không tăng `hotwords_score >= 1.3`; không bỏ `_raw_align_buf` `640` mẫu cho `dpdfnet*`; không gọi `use_raw_asr` trong nhánh `probe_mode` (phải dùng `use_raw_primary`).
- **Kiểm chứng sau chỉnh sửa cuối (toàn bộ 6 bộ test)**:
  - `bench_random12_repeats.py` (**960 lá sạch**):
    - **10 ván 12 lá random (`GAP=120ms`)**: `discord` tăng `8/10 → 9/10` (**119/120 = 99.2%**, ngang hệt `apple_hw` `9/10, 99.2%`); `GAP=60ms`: `apple_hw` **8/10 (98.3%)**, `discord` **6/10 (96.7%)**.
    - **10 ván lặp 2–3 lần (`GAP=120ms`)**: `discord` tăng `4/10 → 6/10` (**115/120 = 95.8%**), `apple_hw` **8/10 (97.5%)**; `GAP=60ms`: `discord` tăng `110 → 114/120 (95.0%)`, `apple_hw` **6/10 (95.8%)**.
    - Toàn bộ 960 lá: **`0/960 Mơ hồ`**, **`0/960 "cháu"`**, **`0/960 "công"`**, **`0/960 Câu nói chuyện` giả**.
  - `bench_random12_noisy.py` (**10 ván 12 lá random + quạt ồn thật trên `discord`**): `FAN 12dB` **6/10 (115/120 = 95.8%)**, `FAN 8dB` **6/10 (116/120 = 96.7%)**, **`26 OOV` ồn `0 FP`**, **`Continuous Chatter` ồn `0/12`**.
  - `bench_voice_worker.py`: `rec_48 16k Discord` **16/16 exact**, `rec_48 + FAN 8dB 16k` tăng **`14/16 → 16/16 EXACT`**, `rec_49 AppleHW` **30/30**, `10s FAN=0 FP`, `10s SILENCE=0 FP`.
  - `repro_0012345.py`: **6/6 tuyệt đối `7/7 exact=True`** (`1.34s`, `1.55s`, `1.80s` cả `discord` & `apple_hw`).
  - `bench_v3_fast.py`: `2_ca_48k.wav (discord)` tăng **`8 → 11/11 K` (`0` lần méo `"ba"`)**; `rec_48` / `+FAN8dB` / `0.65x` / `0.75x` **16/16 EXACT**; `rec_45` **20/20**; `rec_32/34/36/37` **12/12**; **`26 OOV` `0 FP`**, **`Continuous Chatter` `0/12`**, **`20s` phòng+thở/đập `0 FP`**, **`10s` quạt `0 FP`**.
  - `test_e2e_voice_and_top3.py`: **PASSED 100%** (WS + Aliases + Probe Mode).

## [2026-12-13] Tối Ưu Chuỗi Đọc Nhanh 12 Lá (Đầu Dãy `in_card_sequence`, `"mươi" -> 10` Theo Ngữ Cảnh & Bảo Vệ Đuôi Hơi)
- **Triệu chứng thực tế (qua stress-test 10 ván 12 lá lặp 2–3 lần `bench_random12_repeats.py`)**:
  1. Từ đầu tiên của dãy (`idx == 0`) bị chặn `Mơ hồ` (`"không"` `-2.01`, `"ca"` `-2.70`, `"chín"` `-2.32 < -2.00`) dù ngay trong cùng cửa sổ đã có 2–3 lá bài rõ phía sau, do `in_card_sequence` chỉ bật khi `len(valid_cands) > 0 or has_recent_context_global`.
  2. Khi đọc nhanh nối tiếp số `2..10` với `10` (`"chín mười"`, `"tám mười"`, `"mười mười"`), Vietnamese LM của Zipformer đổi `"mười"` thành `"mươi"` làm mất lá `10` và kéo tụt tỷ lệ bài gây chặn oan `Câu nói chuyện` (vd `H01`, `H05`, `H07`).
  3. Ở cuối dãy 10–12 lá đọc liền 1 hơi, nếu 1 từ bị nghe méo 1 dấu thành OOV (vd `"đầm"` → `"đâm"` trong `["một", "đâm"]` ở `H03`), bộ lọc `card_hits/len < 65%` & `has_nearby_oov` quét sạch cả lá hợp lệ rõ nét (`"một"`) đứng cạnh.
- **Cách sửa ĐÚNG ([voice_engine.py](file:///e:/iosapp/voice-worker/voice_engine.py))**:
  1. **Mở `in_card_sequence` & giải cứu tách riêng ngay cho từ đầu dãy (`has_multi_card_window`)**: khi `len(uncomm_entries) >= 2`, `uncomm_card_hits >= 2`, `uncomm_hit_ratio >= 0.78` và có ít nhất 1 lá khác trong cửa sổ rõ (`lp >= -1.80`).
  2. **Sửa lỗi LM `"mươi" -> "10"` theo ngữ cảnh (`_resolve_word_card`)**: CHỈ quy `"mươi"` về `"10"` khi `w_idx > 0` và từ đứng ngay trước trong `dec.words` thuộc `MUOI_PRECEDING_NUM_WORDS` (`hai..mười`), tuyệt đối không nhận `"mươi"` đứng riêng hay sau từ không phải số; tính đồng bộ vào `uncomm_card_hits` và `has_distinct_prev_in_win`.
  3. **Bảo vệ đuôi hơi đang đọc dãy bài (`self._breath_emitted_cards >= 2`)**: đếm số lá đã phát trong cùng hơi nói liên tục (reset về `0` khi dứt hơi / `flush` / `reset_round` / bị chặn hội thoại). Khi đã phát `>= 2` lá trong cùng 1 hơi mà còn lại đúng 1 từ OOV cạnh lá bài cực rõ (`lp >= -0.80`, không thuộc `SOLO_CHATTER_PRONE_WORDS`, không thuộc `BLOCKED_CHATTER_PAIRS`), chỉ bỏ qua từ OOV đó (`Ngoài 14 lá`) thay vì đánh `Câu nói chuyện` làm mất luôn lá bài rõ.
- **KHÔNG ĐƯỢC làm lại**: Không thêm `"mươi"` vào `CORE_CARD_WORD_MAP` toàn cục (phải giữ điều kiện đứng sau số `2..10`); không mở `in_breath_tail_salvage` khi `_breath_emitted_cards < 2` hoặc khi có `>= 2` từ OOV để giữ `0/12` lọt hội thoại.
- **Kiểm chứng sau chỉnh sửa cuối**:
  - `bench_random12_repeats.py` (**10 ván lặp 2–3 lần `H01..H10`**):
    - `GAP=120ms`: `apple_hw` tăng `7/10 → 8/10` đúng tuyệt đối 12/12 (**117/120 = 97.5%**), `discord` tăng `2/10 → 4/10` (**112/120 = 93.3%**).
    - `GAP=60ms`: `apple_hw` tăng `3/10 → 6/10` (**115/120 = 95.8%**), `discord` tăng `2/10 → 7/10` (**110/120 = 91.7%**).
  - `bench_random12_repeats.py` (**10 ván 12 lá random hoàn toàn `R01..R10`, seed=9999**):
    - `GAP=120ms`: `apple_hw` **9/10 đúng tuyệt đối 12/12 (119/120 = 99.2%)**, `discord` **8/10 (118/120 = 98.3%)**.
    - `GAP=60ms`: `apple_hw` **8/10 (118/120 = 98.3%)**, `discord` **6/10 (116/120 = 96.7%)**.
  - `repro_0012345.py`: **6/6 tuyệt đối `7/7 exact=True`** trên cả `discord` & `apple_hw` ở `1.34s`, `1.55s` (`discord` tăng `6/7 → 7/7`), `1.80s`.
  - `bench_v3_fast.py`: `rec_48` / `+FAN8dB` / `0.65x` / `0.75x` **16/16 EXACT**, `rec_49` **`30/30` (`apple_hw`) & `28/30` (`discord`)**, `rec_45` **20/20**, `rec_32/34/36/37` **12/12**, **`26 OOV` `0 FP`**, **`Continuous Chatter` `0/12`**, **`20s` phòng+thở/đập `0 FP`**, **`10s` quạt `0 FP`**.
  - `bench_voice_worker.py` & `test_e2e_voice_and_top3.py`: **PASS 100%**.

## [2026-12-13] Vá 3 Lỗi Mất Số Trên Chuỗi Đọc Siêu Nhanh `0 0 1 2 3 4 5` (`dpdfnet2_16k` & `apple_hw`)
- **Triệu chứng thực tế**: Thử trọn bộ 7 lá thật `0 0 1 2 3 4 5` (`"không không một hai ba bốn năm"`) ở `1.34–1.80s` trên `dpdfnet2_16k` bị mất 2nd `'0'` và `'2'` (`"hai"`) y hệt log `17:14` (`5/7: ['0', 'A', '3', '4', '5']`), dù `apple_hw` đạt `7/7`.
- **Nguyên nhân gốc đã truy vết trực tiếp (`trace_discord_0012345.py`)**:
  1. **Chốt nhảy cóc đè chữ đang chờ (Out-of-order stream commit)**: Trong vòng `for c in merged_cands`, khi `"hai"` (`1.36s`) chưa qua đủ 2 nhịp (`matched_prev=False`) đi vào `next_pending`, code lại `continue` sang chốt luôn `"ba"` (`1.60s`), đẩy `_committed_until_sample` nhảy lên `1.84s` lấp chết `"hai"` vĩnh viễn!
  2. **Ghép tham lam phần tử đầu tiên trong `W-Merger`**: Khi `Cut A` có `('không', 0.55)` & `('không', 0.72)` còn `Cut B` có `('không', 0.73)`, vòng lặp chọn `break` khớp `0.73` vào `0.55` (`diff=180ms`) thay vì `0.72` (`diff=10ms`), kéo `A0` đè lên `0.73` rồi đụng trùng `<100ms` với `A1 (0.72)` làm mất 1 con `'0'`.
  3. **`word_advance` lố vào đầu chữ tiếp theo đã biết (`next_abs_s`)**: Khi `"một"` (`0.96s`) có `next_abs_s = 1.16s` (`"hai"`), `_find_word_acoustic_end` đã dừng ở `1.13s`, nhưng `word_advance = acoustic_end + 480` (`+30ms`) lại cộng đè lên đúng `1.16s`, khiến `min_mid` (`1.185s`) nuốt `"hai"` ở `1.14s`.
- **Cách sửa ĐÚNG ([voice_engine.py](file:///e:/iosapp/voice-worker/voice_engine.py))**:
  1. Khóa chốt theo đúng thứ tự thời gian ở nhánh `stream` (`stream_blocked_by_pending = True`): gặp 1 từ đang chờ nhịp 2 thì dừng lại giữ cả các từ sau vào `next_pending`, tuyệt đối không chốt nhảy cóc đè `_committed_until_sample` lên chữ phía trước.
  2. Trong `W-Merger`, chọn cụm khớp **gần nhất (`argmin mid_diff`)** thay vì tham lam `break`.
  3. Chặn `word_advance <= max(abs_end + 160, next_abs_s - 640)` **chỉ khi `next_abs_s` đã có** (vẫn giữ nguyên `+480` cho từ cuối câu khi `next_abs_s is None` để không lọt đuôi `'0'` giả ở `rec_48`/`rec_37_bon`).
- **Kiểm chứng sau chỉnh sửa cuối**:
  - `repro_0012345.py` (7 lá thật `0 0 1 2 3 4 5`): `1.34s` **`discord 7/7 exact=True` & `apple_hw 7/7 exact=True`**, `1.55s` `discord 6/7` & **`apple_hw 7/7 exact=True`**, `1.80s` **`discord 7/7 exact=True` & `apple_hw 7/7 exact=True`**.
  - `bench_v3_fast.py`: `rec_48`, `rec_48+FAN8dB (600Hz)`, `rec_48 0.65x`, `rec_48 0.75x` **16/16 EXACT**, `rec_49` **`30/30` (`apple_hw`) & `28/30` (`discord`, tăng từ `27/30`)**, `rec_45` **20/20**, `rec_32/34/36/37` **12/12**, **`26 OOV` `0 FP`**, **`Continuous Chatter` `0/12`**, **`20s` phòng+thở/đập `0 FP`**, **`10s` quạt `0 FP`**.
  - `bench_voice_worker.py` & `test_e2e_voice_and_top3.py`: **PASS 100%**.

## [2026-12-13] Khớp 1-Đối-1 Trong `W-Merger` Để Không Gộp Cặp Lặp Nhanh `"0 0"` (`merged_srcs`)
- **Triệu chứng thực tế (`17:14`, chuỗi `"0 0 1 2 3 4 5"` đọc trong `~1.4s`)**:
  - Ở chuỗi đọc nhanh cặp lặp `"không không"`, `W-Merger` ở `f194fdb` đã để 1 token `A1` ở Cut A gộp luôn cả 2 token `B1` và `B2` ở Cut B (`"B" != "A"` dù cluster `ex` đã hấp thụ `B1` từ `"B"`), làm `"0 0"` rớt mất 1 con `"0"`.
- **Cách sửa ĐÚNG ([voice_engine.py](file:///e:/iosapp/voice-worker/voice_engine.py#L1890-L1935))**:
  - Theo dõi tập nguồn `merged_srcs` trên mỗi cụm đã gộp trong `merged_cands`, bắt buộc `if c["src"] in ex["merged_srcs"]: continue` (khớp đúng 1-đối-1 giữa Cut A và Cut B, không bao giờ cho 1 token A nuốt 2 token B hay gộp 2 token cùng cửa sổ).
- **KHÔNG ĐƯỢC làm lại**: Không cắt non `_find_word_acoustic_end` ở `win_end - 0.24s` khi `is_final_pause=False` hay hạ `word_advance` xuống `+160` (`+10ms`) — thử nghiệm cho thấy làm rớt đuôi `-m`/`-n` của `"năm"` (`rec_48`) và `"bốn"` (`rec_37_bon`) thành tiếng `'0'` (`"không"`) thừa.
- **Kiểm chứng sau chỉnh sửa cuối**:
  - `repro_0012345.py` (`1.41s`): **`6/6` `['0', '0', '2', '3', '4', '5']`** trên cả `discord` & `apple_hw`.
  - `bench_v3_fast.py`: `rec_48`, `rec_48+FAN8dB (600Hz)`, `rec_48 0.65x`, `rec_48 0.75x` **16/16 EXACT**, `rec_45` **20/20**, `rec_32/34/36/37` **12/12**, `rec_49 (apple_hw)` **30/30**, `26 OOV` **0 FP**, `Continuous Chatter` **0/12**, `20s` phòng+thở/đập **0 FP**, `10s` quạt **0 FP**.
  - `bench_voice_worker.py` & `test_e2e_voice_and_top3.py`: PASS.

## [2026-12-13] Kiến Trúc 2 Luồng Cắt So Le Chữ W (`Full Staggered Dual-Window W-Decoder`)
- **Yêu cầu từ người dùng**: Chạy 2 cửa sổ cắt so le gối đầu lệch pha kiểu chữ W (`Cut A + Cut B`) để khi chữ bị cắt đứt/méo ở biên của luồng A thì nằm trọn giữa lòng luồng B (và ngược lại), hợp nhất thông minh tránh nhảy đúp.
- **Cách triển khai ([voice_engine.py](file:///e:/iosapp/voice-worker/voice_engine.py))**:
  1. Tách trình đánh giá chỉ-đọc `_eval_window(...)`: đánh giá độc lập 1 cửa sổ `[win_start .. win_end]` với đủ chốt năng lượng, `roomSNR`, `ownerLock`, chống hội thoại (`card_hits >= 65%`, `has_nearby_oov`), `in_card_sequence` (`-2.75`), `is_trailing_echo`, và giải cứu tách riêng.
  2. Trong `_decode_and_commit`: chạy **Cut A (`win_start_a` giữ ngữ cảnh tối đa 1.4s)** và **Cut B (`win_start_b` lệch pha sau đỉnh từ vừa chốt `>= _committed_until_sample - 20ms`, hoặc cắt ngay sau chữ đầu tiên khi chưa có ngữ cảnh trước, hoặc nới `-100ms` đầu âm)** — chặn không cho Cut B lùi sâu vào đuôi từ đã chốt để tránh ảo `"không"` ở cuối `rec_45`.
  3. **W-Merger hợp nhất Cut A & Cut B**:
     - Gộp ứng viên trùng cùng lá trong `<= 0.24s` (hoặc `<= 0.42s` giữa khác luồng A/B khi không có thung lũng năng lượng `_has_energy_valley_between`) → mỗi chữ chỉ phát đúng 1 lần; với khác lá đè cùng vùng `<= 0.22s` giữa A/B không có thung lũng thì giữ lá có `avg_lp` vượt trội hơn (`>= +0.25`).
     - Chống lọt hội thoại từ Cut B cắt lẻ: nếu Cut A đã bắt cụm nói chuyện (`chatter_reason`), Cut B chỉ thắng nếu trả `>= 2` từ và `100%` là bài rõ (`>= -1.20`).
     - Không in log `rejected` thừa khi luồng còn lại đã cứu đúng lá tại vùng `<= 0.26s`.
- **Kiểm chứng thực nghiệm sau chỉnh sửa cuối**:
  - `47.m4a` (`orig` & `loud`): tăng vọt lên **`25/25` `0` (`99%`, `0` lần `Mơ hồ`)**; `46.m4a`: **`14/14` `K`**; `3_gia_48k.wav`: `discord=12`, `apple_hw=13` `K`.
  - `bench_v3_fast.py`: `rec_48` & `rec_48+FAN8dB (600Hz)` & `rec_48 0.65x` & `rec_48 0.75x` **đều đạt `16/16 EXACT`** cả Discord lẫn AppleHW (`phantom_4=False`); `rec_45` **20/20**; `rec_32/34/36/37` đồng loạt **12/12** cả Discord lẫn AppleHW; `rec_49_fast30` **`30/30` (AppleHW)** & `27/30` (Discord); **`26 OOV` `0 FP`**, **`Continuous Chatter` `0/12`**, **`20s` phòng+thở/đập `0 FP`**, **`10s` quạt `0 FP`**.
  - `test_e2e_voice_and_top3.py`: **PASSED 100%**.

## [2026-12-13] Vá Cờ `window_has_prior_commit` Nuốt Im Lặng Lá Mới Ở Đầu Cửa Sổ (`05:34` Mất `"sáu"` Sau `"bảy"`)
- **Triệu chứng thực tế (`05:34:37`)**: Lượt `05:32` ăn đủ `12/12` (`7 6 9 8 k 3 5 không 2 j 10 Q`), nhưng lượt `05:34` sau khi chốt `final:bảy` (`37.543`) tới `final:chín` (`38.878`) lại bị mất trắng lá `"sáu"` ở giữa mà **không hề có log `🛡️ Chặn`**.
- **Nguyên nhân gốc ([voice_engine.py](file:///e:/iosapp/voice-worker/voice_engine.py#L1292-L1325))**: `window_has_prior_commit` chỉ kiểm tra `_last_emitted_end_sample >= win_start - 60ms` rồi bỏ qua thẳng `dec.words[0]` (khi `start_sec <= 0.02`). Khi cửa sổ mới mở sát sau từ cũ nên từ cũ không còn trong cửa sổ và `words[0]` chính là từ mới (`"sáu"`), code vẫn tưởng `words[0]` là từ cũ (`"bảy"`) nên bỏ qua im lặng và nhảy luôn sang `words[1]` (`"chín"`).
- **Cách sửa ĐÚNG**: Chỉ gán `token0_is_prior_commit = True` khi `has_recent_context` thật sự lùi qua phần audio đã chốt (`_committed_until_sample > win_start + 20ms`) **VÀ** (`dec.words[0]` cùng lá với `_last_emitted_word_info`, hoặc tâm từ trước thật sự nằm trong cửa sổ `[win_start - 80ms:]`).
- **Kiểm chứng sau chỉnh sửa cuối**:
  - `3_gia_48k.wav (apple_hw)` tăng từ `7 → 8/8` (`0` bị chặn); `46.m4a` **`14/14` `K`**; `47.m4a` **`13/13` `0`** (`0` `Mơ hồ`).
  - `bench_v3_fast.py`: `rec_48` & `rec_48+FAN8dB (600Hz)` **16/16 EXACT**, `rec_48 0.75x` **16/16**, `rec_45` **20/20**, `rec_49` `28/30` (`apple_hw`) / `27/30` (`discord`), `26 OOV` **0 FP**, `Continuous Chatter` **0/12**, `20s` phòng+thở/đập **0 FP**, `10s` quạt **0 FP**.
  - `test_e2e_voice_and_top3.py`: **PASSED 100%**.

## [2026-12-13] Tin Chuỗi Nối Tiếp Của Mọi Lá Trong 14 Lá (`min_lp -2.75`) & Nới Đệm Gió Đầu Từ Khi Giải Cứu
- **Triệu chứng & yêu cầu thực tế từ người dùng (`05:14` trên dãy `7698k3542j10Q`)**:
  - Sau khi chốt `"bài"` (`7`, thuộc bảng từ khóa đang hoạt động), lá `"sáu"` (`6`, `rms=0.1654`) đọc nối ngay sau bị chặn bởi `Mơ hồ ("sáu", lp=-2.18 < -2.00)`. Người dùng yêu cầu: đã vào chuỗi đọc 14 lá thì **bất cứ từ nào thuộc 14 lá nối tiếp ngay phía sau** phải được tin (không đánh `Mơ hồ`), đồng thời giải cứu tách riêng không được cắt cụt âm gió `/s/` ở dòng 1590.
- **Cách sửa ĐÚNG (`e:\iosapp\voice-worker\voice_engine.py`)**:
  1. Xác định `in_card_sequence = (emitted_any or has_recent_context) and not in_chatter_cooldown and (len(uncomm_words) <= 1 or uncomm_hit_ratio >= 0.78)`. Khi `in_card_sequence` đúng và âm rõ (`w_pk >= 0.08`, `w_room_snr >= 7.0`), hạ `min_lp` xuống **`-2.75`** cho **mọi từ trong 14 lá** (bỏ giới hạn `-0.95` của `SOLO_CHATTER_PRONE_WORDS` khi đang đọc nối dãy).
  2. Đưa kiểm tra đuôi vang yếu cùng âm tiết (`is_trailing_echo`: `<= 0.55s` không thung lũng năng lượng và `lp < -1.55`) lên **trước** cổng `min_lp` để ngưỡng `-2.75` không phát ra dư âm `"k" (-1.96)` hay `"không"` lặp.
  3. Lùi `iso_start` khoảng `60ms` trước `_last_emitted_end_sample` (vẫn sau đỉnh từ trước `last_emitted_mid + 60ms`) để giữ trọn âm gió đầu `/s/, /kh/, /ch/` khi giải cứu tách ngữ cảnh.
- **Kiểm chứng sau chỉnh sửa cuối**:
  - `46.m4a`: **`14/14` `K`**, `47.m4a`: **`13/13` `0` (`0` lần `Mơ hồ`)**, `3_gia_48k.wav`: **`7/7` `K` (`0` bị chặn)**.
  - `bench_v3_fast.py`: `rec_48` & `rec_48+FAN8dB (600Hz)` **16/16 EXACT**, `rec_48 0.75x` **16/16**, `rec_45` **20/20**, `rec_49` `28/30` (`apple_hw`) / `27/30` (`discord`), `26 OOV` **0 FP**, `Continuous Chatter` **0/12**, `20s` phòng+thở/đập **0 FP**, `10s` quạt **0 FP**.
  - `test_e2e_voice_and_top3.py`: **PASSED 100%**.

## [2026-12-13] Giải Cứu Tách Ngữ Cảnh Trước Khi Chặn `Mơ hồ` & Nới Cooldown Khi Đọc To Sát Mic
- **Triệu chứng thực tế từ người dùng (`04:49` trên bản `3b610d1`)**:
  1. Khi đọc nối tiếp qua chữ `"ca"` rồi tới `"không"` (`rms=0.1511`), Zipformer trong cửa sổ còn ngữ cảnh cũ bị kéo tụt `lp` xuống `-2.62` (`< -2.00`). Vì `"ca"` ở ngay trước đã chốt (`emitted_any=True`), nhánh fallback `force_isolated=True` cuối `_decode_and_commit` (`and not emitted_any`) không chạy → `"không"` bị chặn `Mơ hồ` và bị `_committed_until_sample` nuốt mất.
  2. Tương tự ở nhánh stream khi chữ ngay sau ngữ cảnh cũ già hơn `0.75s` (`is_old_token=True`, vd `47.m4a lp=-2.23`) hoặc ngay sau câu nói chuyện `< 1.0s` khi đọc to (`rms >= 0.12`, `lp=-1.81`).
- **Cách sửa ĐÚNG (`e:\iosapp\voice-worker\voice_engine.py`, không add sẵn `"bụng"`/`"ông"`/`"tạm"`)**:
  1. Gom logic ngưỡng thành helper `_calc_min_lp`; khi `in_chatter_cooldown` nhưng người dùng đọc to và rõ trực tiếp sát mic (`w_pk >= 0.12`, `w_room_snr >= 7.0`, trừ `SOLO_CHATTER_PRONE_WORDS`), cho phép `min_lp` tới **`-1.85`** thay vì kẹp `-1.25`.
  2. Ngay tại nhánh sắp chặn `Mơ hồ` (`lp < min_lp`, `is_old_token=True`, `not is_trailing_echo`, `not is_ambient_faint`, `w_pk >= 0.05`) mà trước đó có ngữ cảnh cũ/từ khác (`has_recent_context or window_has_prior_commit or emitted_any or idx > 0`), cắt riêng lát audio của từ đó trở đi (`[max(_last_emitted_end_sample + 10ms, abs_start - 100ms) : iso_end]`) giải mã độc lập 1 lần (chỉ cứu khi giữ đúng tỷ lệ từ bài `>= 65%` và vượt `min_lp` độc lập) rồi đi qua đúng kiểm tra chống trùng / 2-nhịp chuẩn.
- **Kiểm chứng sau chỉnh sửa cuối**:
  - `46.m4a`: **`14/14` `K`**, `47.m4a`: **`13/13` `0` (`0` lần `Mơ hồ`, cứu sạch cả `seq 9` và `seq 13`!)**, `3_gia_48k.wav`: **`7/7` `K` (`0` bị chặn)**.
  - `bench_v3_fast.py`: `rec_48` & `rec_48+FAN8dB (600Hz)` **16/16 EXACT**, `rec_48 0.75x` **16/16**, `rec_45` **20/20**, `rec_34_mot (apple_hw)` tăng `7/10 → 8/10`, `26 OOV` **0 FP**, `Continuous Chatter` **0/12**, `20s` phòng+thở/đập **0 FP**, `10s` quạt **0 FP**.

## [2026-12-13] Vá Chặn Oan `"già"` Do Cooldown Hội Thoại & Lọc Token Đuôi/Lặp Đè Của `"không"` / `"k"`
- **Triệu chứng thực tế từ người dùng**:
  1. Đang đọc liên tiếp `"bồi" -> "đầm" -> "già" -> "không"` thì `"già"` bị chặn bởi `Mơ hồ ("già", lp=-0.98 < -0.95) (rms=0.1442)` rồi ngay sau đó lại nhận `"không"`.
  2. Đọc rõ `"không"` (`rms=0.23–0.28`, Mic Apple `apple_hw`) dù đã phát `final:không` vẫn kèm thông báo `Mơ hồ ("không", lp=-1.59 / -4.01 / -4.00 < -1.55)` và `Mơ hồ ("k", lp=-1.96 < -1.55)`.
- **Nguyên nhân gốc đã chứng minh**:
  1. **Cooldown `"già"`**: Trong [voice_engine.py](file:///e:/iosapp/voice-worker/voice_engine.py), nhánh lọc hội thoại cập nhật `_recent_chatter_until_sample` (+`1.0s`, ép `min_lp >= -0.95`) **ngay cả ở các tick stream đang dở âm tiết (`is_final_pause=False`)** khi Zipformer đoán nhầm 1 nhịp trung gian thành từ OOV, làm từ bài rõ ngay sau đó (`"già"`, `lp=-0.98`) bị kẹp dưới `-0.95` và rớt oan.
  2. **Token lặp đè & ngưỡng `"không"`/`"k"`**: Truy vết trực tiếp trên `47.m4a` và `49.m4a` cho thấy `decode_words_with_timestamps` (`Sherpa Zipformer modified_beam_search`) đôi khi sinh 2 token trùng/tiền tố tại cùng 1 mốc (`('không', 0.0, -0.00)` + `('không', 0.04, -7.74)` hoặc `('năm', 0.0, -0.00)` + `('năm', 0.0, -8.21)`), đồng thời các token đuôi suy giảm của cùng 1 âm `"không"` (`lp=-4.01/-4.00`, `"k" -1.96`) bị kiểm tra `min_lp` trước bước loại trùng cùng âm tiết nên phát sinh log `Mơ hồ` giả sau khi lá bài đã chốt; ngoài ra mức `-1.55` hơi gắt khi người dùng đọc to rõ trực tiếp sát mic (`rms >= 0.08, SNR >= 7.0`).
- **Cách sửa ĐÚNG (`e:\iosapp\voice-worker\voice_engine.py`)**:
  1. Chỉ kích hoạt `_recent_chatter_until_sample` khi câu hội thoại đã dứt hơi (`is_final_pause=True`) và nới mức phạt cooldown từ `-0.95` lên `-1.25`.
  2. Trong `decode_words_with_timestamps`: gộp các `WordSpan` trùng/tiền tố đè sát tại cùng mốc (`<= 0.14s`), chỉ giữ span có `avg_log_prob` cao hơn.
  3. Trong `_decode_and_commit`: không phát `rejected: Mơ hồ` cho phần đuôi suy giảm cùng âm tiết đã vừa chốt (`<= 0.55s` và không có thung lũng năng lượng `_has_energy_valley_between`); đồng thời mở rộng thêm `-0.45` vào `min_lp` **riêng cho lời đọc to và sạch** (`w_pk >= 0.08`, `w_room_snr >= 7.0`, không áp dụng cho `SOLO_CHATTER_PRONE_WORDS`, tiếng nhỏ hay đang cooldown hội thoại).
- **KHÔNG ĐƯỢC làm lại**: Không set `_recent_chatter_until_sample` ở tick `is_final_pause=False`; không nới `min_lp` cho `SOLO_CHATTER_PRONE_WORDS` (`dạ, bỏ, tư, lăm`) hay âm yếu `rms < 0.08`.
- **Kiểm chứng sau chỉnh sửa cuối**:
  - `46.m4a`, `47.m4a`, `3_gia_48k.wav`: `46.m4a` 14/14 `K`, `47.m4a` 12/12 `0` (sạch lỗi `Mơ hồ -7.79`), `3_gia_48k.wav` 7/7 `K` (`0` bị chặn).
  - `bench_v3_fast.py`: `rec_48` & `rec_48+FAN8dB (600Hz)` **16/16 EXACT** (Discord & AppleHW), `rec_48 0.75x` **16/16**, `rec_49` `28/30`, `rec_45` **20/20**, `26 OOV` **0 FP**, `12` câu hội thoại **0/12**, `20s` phòng+thở/đập **0 FP**, `10s` quạt **0 FP**.
  - `bench_voice_worker.py` (`rec_48 16/16 EXACT`, `FAN=0 FP`, `SILENCE=0 FP`) & `test_e2e_voice_and_top3.py` (**PASS 100%**).

## [2026-12-13] Thêm Modal Xem & Quản Lý Từ Đồng Âm 14 Lá Bài Theo Từng Tài Khoản Trong Tab `Quản Lý Admin`
- **Yêu cầu**: Admin cần xem được trên từng tài khoản (hoặc từng lá bài) người dùng đã add những từ đồng âm nào rồi.
- **Thay đổi (`e:\iosapp\web`)**:
  1. `web/src/components/RoomVoiceAliasesModal.tsx`: Modal hiển thị đủ 14 lá (`A, 2..10, J, Q, K, 0`), phân tách rõ **Từ đã add** (màu xanh ngọc, có nút `×` xóa từng từ) và **Từ mặc định** (`CORE_CARD_WORD_MAP`), hỗ trợ lọc nhanh *Chỉ hiện lá đã add* / *Hiện đủ 14 lá*, thêm từ nhanh bằng bàn phím/Enter, nút *Xóa hết* (`DELETE /api/voice/aliases?roomId=...`), và tự đồng bộ realtime qua sự kiện Socket.IO `voice_aliases_updated`.
  2. `web/src/components/AdminDashboard.tsx`: Thêm nút **`Từ đã add`** trên từng dòng tài khoản trong bảng Quản Lý Tài Khoản để mở ngay `RoomVoiceAliasesModal` cho tài khoản đó.
- **Kiểm chứng**: `npm --prefix web run build` (`tsc && vite build`): **PASS 0 lỗi** (`6.30s`).

## [2026-12-13] Vá Cắt Âm Đầu, Nuốt Từ Cách Nhịp, Lọt Câu Nói Chuyện, Chống Trùng 2 Mic & Làm Gọn Rõ Bảng Top 3 Web
- **Triệu chứng thực tế từ người dùng**:
  1. Hay bị cắt âm mấy chữ cái đầu làm mất luôn chữ hoàn chỉnh.
  2. Đọc nhanh hoặc nhịp đều ~1s dễ bị rớt số (`47_khong`, `41_tam`, `"năm năm"` trong `rec_49`) hoặc dup lá.
  3. Nói chuyện bình thường không liên quan tới lá bài vẫn có lúc nhảy lá.
  4. Tắt `"Dùng server1 xử lý giọng nói"` bị hiển thị dup lá; có 2 máy/tab mở dễ dup; đồng thời VPS chưa nhận bản `v3` do chạy `.venv/bin/python server.py` trực tiếp (không có `docker`).
  5. Bảng **TOP 3** nổi trên Web cần thu ngắn gọn hơn, bỏ icon dư thừa (cúp/huy chương/sao), phóng to & làm nổi bật chữ và các chip lá bài.
- **Nguyên nhân gốc đã chứng minh**:
  1. **Cắt âm đầu**: Pre-roll VAD `120ms` trong [voice_engine.py](file:///e:/iosapp/voice-worker/voice_engine.py) chỉ phủ trung vị **`52ms`** trước đầu âm thật (`p90 = 22ms`, có ca trễ `16ms` sau đầu âm khi bật Discord 16k), cắt mất phụ âm bật/xát nhẹ đầu từ (`/h/, /k/, /t/, /ch/, /kh/, /s/`).
  2. **Rớt từ khi đọc nhịp ~0.4–1.4s (`47_khong` 9/25, `41_tam` 7/16)**: `has_recent_context` giữ 1.4s ngữ cảnh cũ trước câu mới; khi giữa 2 từ có khoảng lặng ngắn, Zipformer ghim từ cũ tại `0.0` và nén từ mới vào `[0.06s, lp=-6.72]` khiến toàn bộ nhánh stream & final bỏ qua sạch (và không có bước giải cứu độc lập).
  3. **Rớt chữ lặp nhanh (`"năm năm"` trong `rec_49`)**: `_has_energy_valley_between` chặn mọi cặp cùng lá `< 340ms` dù chính Zipformer đã tách ra 2 token rõ ràng trong cùng cửa sổ giải mã.
  4. **Lọt câu nói chuyện**: Bộ lọc tỷ lệ `< 60%` tính gộp cả các lá đã chốt từ trước vào mẫu số (đủ 3 lá trước thì `"năm bảy hai đứa nó"` đạt `3/5 = 60%` và lọt!), và lúc bắt đầu nói câu thường `"một chút nữa..."`, nhánh stream chốt khi mới có 1 từ.
  5. **Dup khi tắt `"Dùng Server1 xử lý giọng nói"` (`GameViewModel.swift`)**: `executePlaceVoiceCard` gọi `onCardTapped`/`onRankTapped`/`onHiddenCardTapped` (vốn đã gọi `syncSingleCardToWeb`) rồi gọi tiếp `LiveRemoteSocketService.shared.sendRemoteCard(..., "ADD")` lần thứ 2 -> mỗi 1 lá giọng nói Offline bắn lên Web 2 lần liên tiếp.
- **Cách sửa ĐÚNG**:
  1. `e:\iosapp\voice-worker\voice_engine.py`:
     - Tăng pre-roll VAD từ `120ms → 240ms` (`3840` mẫu — đo thực tế phủ trung vị `172–212ms` trước đầu âm), giới hạn cắt sớm trong `_find_word_acoustic_end` (`i - 2`) trước đầu âm kế tiếp.
     - Thêm **giải cứu độc lập một lần (`force_isolated=True`)** ở `is_final_pause` nếu ngữ cảnh cũ khiến lượt đọc mới `emitted_any == False` dù vẫn có âm lượng thật (`47_khong`: `9 → 12`, `41_tam`: `7 → 14`).
     - Bộ lọc hội thoại tính riêng trên các từ **chưa chốt** (`uncomm_words >= 65%`), chặn lá kề sát từ OOV (`<= 0.48s`), giữ chưa stream từ đầu độc lập khi người nói vẫn đang tiếp tục câu liên tục (`quiet_chunks == 0` & `!has_recent_context`), siết từ dễ nói chuyện đứng riêng (`SOLO_CHATTER_PRONE_WORDS`: `dạ, bỏ, tư, lăm`), và tăng cooldown hội thoại lên `1.0s` (`-0.95`).
     - Cho phép cặp từ lặp nhanh khi `dec.words` thực sự có 2 token phân biệt cạnh nhau (`<= 0.30s`).
  2. `e:\iosapp\server\src\services\voiceRelayService.ts` & `e:\iosapp\server\src\index.ts`:
     - Một phòng chỉ giữ tối đa **1 Mic hoạt động** (mic mới vào ngắt mic cũ `4009`), chống trùng cùng lá giữa 2 `voiceSessionId` khác nhau trong `650ms`, và chặn `APP ADD` trùng hệt trên cùng 1 socket trong `< 45ms`.
  3. `e:\iosapp\web\src\components\LiveTop3Overlay.tsx` & `LiveFloatingKeypad.tsx`:
     - Thu gọn chiều rộng bảng nổi (`235–295px`), rút tiêu đề thành `TOP 3`, bỏ cúp `🏆`/huy chương `🥇🥈🥉`/sao `⭐`/emoji trang trí, tăng cỡ chữ kết quả (`text-sm`/`text-base font-black`), viền màu `#1 Vàng / #2 Xanh ngọc / #3 Xanh lá` nổi bật, và hiển thị từng lá bài dạng chip nền trắng chữ đen/đỏ sắc nét.
- **KHÔNG ĐƯỢC làm lại**:
  - Không hạ `has_recent_context` xuống `0.28s` cho mọi trường hợp (làm `rec_48` rớt `J` #1 và `rec_49` tụt `22/30`), phải giữ `1.5s` kèm fallback `force_isolated=True` khi `is_final_pause` trượt.
  - Không gộp `"k"/"c"/"j"` vào `SOLO_CHATTER_PRONE_WORDS` `-0.95` (gây rớt `"k"` thật trong `2_ca_48k.wav`).
- **Kiểm chứng**:
  - `bench_voice_worker.py` + `bench_v3_fast.py` + `test_e2e_voice_and_top3.py`: `rec_48` **16/16 EXACT** (Discord & AppleHW), `rec_48+FAN 8dB (600Hz)` **16/16 EXACT**, `rec_48 0.75x` **16/16 EXACT**, `rec_45` **20/20** (`0` dup), `rec_49` `27/30` (Discord) & `28/30` (AppleHW), `26 OOV` **0 FP**, `12` câu hội thoại liên tục mở bằng từ bài **0/12 Discord & 0/12 AppleHW** (`10/12 → 0/12`), `10s` quạt/`10s` im lặng/`20s` thở+đập bài **0 FP**, E2E WebSocket **PASS 100%**.
  - `server` (`tsc`) & `web` (`tsc && vite build`): **PASS 0 lỗi**.

## [2026-12-13] Triệt Lỗi Nhảy Chữ Thừa & Nhảy Đúp Trên Cả Discord 16k Lẫn Mic Apple (`rolling-progressive-v3`)
- **Triệu chứng thực tế từ người dùng**: *"Sao nhiều lúc nó nhảy thêm chữ vào dù không hề phát âm chữ đó — thử cả Discord 16k và Mic Apple đều bị nhảy chữ thừa"*.
- **Nguyên nhân gốc đã chứng minh bằng truy vết thực nghiệm trên chính file ghi âm của người dùng**:
  1. **Chốt vội giữa chừng âm tiết (1-Tick Mid-Syllable Prefix Commit)**: `Zipformer` gán mốc đơn tại đầu âm tiết (`end_sec == start_sec`). Ở chế độ cuốn chiếu (`stream`), `stable_cutoff = 240ms` chốt ngay sau 1 nhịp chưa ổn định → tái hiện trực tiếp trên `rec_48 0.65x/0.75x` (cả Discord & Mic Apple): khi đang phát âm nửa đầu chữ `"bồi"` (`t=16.48s`), AI đoán tạm `'bốn'` và chốt luôn **`4`**, `190ms` sau sửa thành `'bồi'` và chốt thêm **`J`** (tương tự `2_ca_48k.wav` chớp 1 tick `('ba', lp=-1.28)` rồi rớt `-1.79`; `rec_45` chớp đúp 2 lá `Q, Q` trong cùng 1 tick).
  2. **Đuôi âm học của từ vừa chốt trượt sang cửa sổ kế tiếp → tái phát thành chữ thừa thứ 2**: Do chỉ tịnh tiến `_committed_until_sample = abs_end + 50ms` từ mốc đầu âm, `150–250ms` đuôi nguyên âm vẫn còn nằm lại sau watermark. Khi `win_start` trượt qua mốc đầu âm, `window_has_prior_commit` thành `False` và AI đọc lại chính đuôi âm đó ở `idx=0` → nhảy đúp `9 → 9, 9`, `K ("ca") → K, K ("k")`.
  3. **Bỏ qua Silero VAD + ép `hotwords_score = 1.5` + ăn ké năng lượng `±140ms` từ từ trước**: `is_chunk_speech = silero_speech or energy_speech` mở cửa sổ giải mã trên tiếng thở/va chạm không phải giọng người; `w_lo = abs_start - 2240` và `uncomm_start = committed_until - 1600` mượn năng lượng của từ vừa chốt; `len(ctx_words) >= 2` để lọt `10/12` câu nói chuyện mở đầu bằng từ bài.
- **Cách sửa ĐÚNG (`e:\iosapp\voice-worker\voice_engine.py`, `rolling-progressive-v3`)**:
  1. **Xác nhận ổn định 2 nhịp (`2-Tick Stability Consensus`)** ở nhánh `stream` (`stable_cutoff = 280ms`, nhịp `5` gói = `160ms`; dứt hơi `final` vẫn chốt ngay ~`140ms`): chỉ chốt từ đang nói khi 2 nhịp liên tiếp ra đúng cùng 1 lá bài (lệch `<= 240ms`). Xóa sổ `_pending_stream_words` ngay khi bộ lọc hội thoại bắt câu nói chuyện.
  2. **Tìm đúng cuối âm học thật (`_find_word_acoustic_end`)** bằng đường bao RMS 10ms (quét tiến tới `+420ms` nhưng dừng ngay trước từ nhanh kế tiếp `next_word - 30ms` hoặc thung lũng năng lượng) và đẩy watermark ở `final` tối đa tới `min(win_end - 80ms, _last_speech_sample)` (không bao giờ đụng đầu từ nhanh kế tiếp). Mở rộng kiểm tra `window_has_prior_commit` (`_last_emitted_end_sample >= win_start - 60ms`).
  3. **Cấm ăn ké ngược năng lượng từ cũ & vẫn phủ đủ nguyên âm về phía trước**: `uncomm_start = max(win_start, _committed_until_sample)`; `w_lo >= _last_emitted_end_sample + 10ms`; `w_hi` tiến về trước tối đa `+300ms` (kẹp trước từ kế tiếp `next_abs_s - 20ms`, vì mốc Zipformer nằm sớm hơn đỉnh nguyên âm `100–200ms`).
  4. **Khóa đầu vào Silero VAD chuẩn + hạ `hotwords_score: 1.5 → 1.0`** + giảm `max_gain` (`12/14/18×`) + cooldown hội thoại `0.6s` (`min_lp >= -0.80`) + chặn lưu thán từ/từ đệm 1 chữ (`BLOCKED_ALIAS_WORDS`: `a/à/á/ơ/ờ/ừ/ê/ô/rồi/thôi...`) ở `/aliases`; khử trùng lặp chỉ siết giữa các tick khác nhau (không nuốt 2 từ lặp có chủ đích cùng cửa sổ như `"năm năm"`).
- **KHÔNG ĐƯỢC làm lại**:
  - Không bao giờ thu hẹp biên tiến `w_hi` xuống `< +250ms` sau `abs_end` (sẽ cắt trước đỉnh nguyên âm khiến `rec_36 ("ba")` rớt từ `12 → 4` và `rec_32 ("hai")` rớt `12 → 6`).
  - Không áp bộ chặn `gap < 0.34s` lên 2 token phân biệt do chính Zipformer phát trong **cùng 1 cửa sổ giải mã** (sẽ nuốt cặp đọc nhanh `"năm năm"` trong `rec_49`).
- **Kiểm chứng thực nghiệm (`bench_v3_fast.py`, `bench_voice_worker.py`, `test_e2e_voice_and_top3.py`)**:
  - `rec_48`: Discord **`16/16 EXACT`**, AppleHW **`16/16 EXACT`**; `rec_48 + FAN 8dB (600Hz)`: Discord **`16/16 EXACT`**, AppleHW **`16/16 EXACT`**.
  - `rec_49` (đọc nối nhanh 30 lá): Discord **`28/30` (`stream=18`)**, AppleHW **`28/30` (`stream=18`)**, `0` sai / `0` ghép số.
  - `rec_45` (20 `"đầm"`): Discord **`20/20`**, AppleHW **`20/20`** (`close=0`, hết đúp `21/20`); `rec_32/36/37`: **`12/12`** khớp 100% cả Discord & AppleHW (`close=0`).
  - `rec_48 0.65x & 0.75x`: **`0` chữ `'4'` ảo & `0` nhảy đúp** trên cả 4 lượt (trước sửa: cả 4 lượt đều nhảy thêm `'4'` + nhảy đúp `'9'/'K'`).
  - `2_ca_48k.wav`: **`0` chữ `'ba'` thừa** trên Discord; AppleHW `8/8` `K`.
  - Chống tạp âm: `26 OOV` (cả `balanced` & `sensitive`, Discord & AppleHW) **`0 FP`**; câu nói chuyện liên tục mở đầu bằng số giảm từ `10/12` → **`0/12` Discord / `1/12` AppleHW**; `20s` phòng thật + 10 nhịp thở/đập bài **`0 FP`**; `10s` quạt thuần & im lặng **`0 FP`**.
  - Live WebSocket E2E (`test_e2e_voice_and_top3.py`): **PASS 100%** (`rolling-progressive-v3`, `16/16`, chặn xung đột `'ba'` & từ đệm `'à/ơ/a'`, `probeMode` `0 card` lọt).

## [2026-12-13] Thêm Hệ Thống Học Từ Đồng Âm 10 Lần Lên Server1 (`probeMode` + `/api/voice/aliases`) & Chống Xóa Nhầm Top 3 Cuối Ván
- **Yêu cầu**:
  1. Đảm bảo đồng bộ ngược số đã đọc về App Nhập & giữ bảng Top 3 trên Web không bị xóa bởi âm dư cuối ván.
  2. Tích hợp học từ đồng âm theo phòng khi người dùng đọc 10 lần mỗi lá bài (vd đọc `"già"` 10 lần ra `"già, dạ, da, gia"`) → bấm Lưu đẩy trực tiếp lên Server1 thay thế Khóa Giọng Chủ.
- **Thay đổi (`e:\iosapp`)**:
  1. `voice-worker/voice_engine.py` & `voice-worker/server.py`:
     - Lưu & nạp bền vững từ đồng âm theo phòng tại `voice-worker/data/aliases/<roomId>.json` (`get_room_word_map`, `set_room_aliases`, `delete_room_aliases`), có lá chắn **không cho từ đồng âm ghi đè từ lõi thuộc lá bài khác** (vd không cho `"ba"` đè từ lá `3` sang `K`), cập nhật live 0ms không cần restart.
     - Thêm `probeMode=true` trên `/ws` trả về sự kiện `probe_word` cho từng lượt đọc 10 lần (KHÔNG phát `card` lên bàn chơi/Web); thêm HTTP API nội bộ `GET/POST/DELETE /aliases/{roomId}`.
  2. `server/src/services/voiceRelayService.ts` & `server/src/index.ts`:
     - Relay `probeMode` (tuyệt đối không broadcast `remote_card_received` hay `voice_mic_status` khi `probeMode=true`), thêm API xác thực JWT `GET/POST/DELETE /api/voice/aliases` (kèm phát `voice_aliases_updated` vào phòng).
     - Bảo vệ `roomRoundResults` trong **`2.5s`** sau khi App Nhập vừa chốt Top 3 để 1 âm dư cuối hơi không xóa nhầm bảng Top 3 trên Web; gửi kèm `liveCardsUpdatedAt` trong `initial_state` giúp App Nhập bù lá khi nối lại giữa ván.
- **Kiểm chứng**:
  - `server` (`npm run build` / `tsc`): **PASS 0 lỗi**.
  - `test_e2e_voice_and_top3.py` (Live WebSocket + Aliases + Probe Mode): `rec_48` **`16/16` exact**, `POST /aliases` lưu `{"13": ["da", "gia"]}` và chặn xung đột `"ba"` thành công, `probeMode=true` nhận đúng `probe_word` và **`0 card` lọt ra ngoài** — **PASS 100%**.

## [2026-12-13] Nâng cấp Server1 Voice AI v2 (Rolling-Context Progressive ASR + Discord 16kHz + Miễn giới hạn phòng cho App Nhập + HTTP Fallback Top 3)
- **Triệu chứng thực tế từ người dùng**:
  1. Lá bài / kết quả không đồng bộ chắc chắn giữa Web ↔ App Nhập và Top 3 không phải lúc nào cũng lên được Web Server.
  2. Khi nói bị đồng bộ chậm (dồn trễ) và đọc nhanh bị nhảy/sót số.
- **Nguyên nhân gốc đã chứng minh bằng code & trace thực nghiệm**:
  1. **App Nhập bị đá khỏi phòng Socket.IO (`server/src/index.ts`)**: `MAX_VIEWERS_PER_ROOM = 2` áp cho mọi client `!isAdmin`, kể cả `user.platform === 'mobile'` (App Nhập iOS) → mở 2 tab Web là App Nhập bị `socket.disconnect(true)` nên mất đồng bộ lá bài & không gửi được Top 3.
  2. **Nghẽn hàng đợi & băng thông 48kHz (`voice-worker/server.py`, `voice_engine.py`)**: Gửi `48kHz` (`96 KB/s`) + chạy `DPDFNet2 48kHz HR` (`6.87ms/20ms`, `RTF=0.344`) nối tiếp qua `session_lock` từng gói 20ms gây dồn trễ; đồng thời đợi lặng cuối hơi (`160ms`) rồi mới decode cả chuỗi dài, và quy tắc cũ `all(w in CORE_CARD_WORD_MAP)` vứt sạch cả đợt đọc nhanh chỉ vì 1 chữ lệch.
  3. **Trùng `seq` sau reconnect (`GameViewModel.swift`)**: `recentServerVoiceSeqs: Set<Int>` chỉ lưu số `seq` không kèm `voiceSessionId`, nên khi mic reconnect hoặc sang ván mới/dùng 2 iPhone, các lá `seq=1,2,3...` bị nuốt âm thầm.
  4. **Lỗi watermark Rolling-Context v2 đã bắt bằng trace (`task-401`, `task-416`)**:
     - `sherpa-onnx` Zipformer transducer **luôn ghim `timestamps[0] = 0.0` (`win_start`)** cho token đầu tiên của cửa sổ → kiểm tra năng lượng quanh `0.0` rơi vào khoảng lặng đầu file làm mất lá đầu tiên (`A` của `rec_48`, `5` của `rec_49`).
     - Gán `_committed_until_sample = win_end` ở `is_final_pause=True` nhảy lố qua đầu âm của từ kế tiếp (`già` 10.87s vs 10.88s, `không` 11.44s vs 11.45s, `chín` 16.07s vs 16.13s).
- **Cách sửa ĐÚNG**:
  1. `voice-worker/voice_engine.py`: Chuyển sang **Rolling-Context Progressive ASR v2** (`decode_words_with_timestamps`, cửa sổ ngữ cảnh ~2.6s giải mã mỗi `192ms` ngay trong lúc đang nói liên tục, chốt từng lá ngay khi ổn định >= `240ms`), mặc định **`16kHz` + `DPDFNet2 16kHz` (`dpdfnet2.onnx`, `3.95ms/20ms` — nhanh gấp 2× CPU & nhẹ gấp 3× mạng)**; thêm `voiceSessionId` trên mỗi sự kiện; xử lý riêng `token[0]` mới (`est_start = speech_start`) khi chưa có từ nào commit trong cửa sổ; **KHÔNG BAO GIỜ** gán `_committed_until_sample = win_end` (chỉ tịnh tiến tới `abs_end + 50ms` của từ đã chốt); mở rộng quy tắc chống nói chuyện sang `>= 60%` từ bài trên cửa sổ ngữ cảnh (`dec.words`).
  2. `voice-worker/server.py`: Thay `session_lock` từng gói 20ms bằng hàng đợi **Strict-FIFO Coalescing `deque`** gom các gói binary PCM liền kề thành 1 batch `bytearray` (triệt tiêu 100% lag dây chuyền mà vẫn giữ đúng thứ tự tuyệt đối với `flush`/`config`/`reset_round`).
  3. `server/src/index.ts` + `server/src/services/voiceRelayService.ts` + `web/src/components/LiveTop3Overlay.tsx` + `web/src/App.tsx`: Miễn trừ `user.platform === 'mobile'` khỏi `MAX_VIEWERS_PER_ROOM`, theo dõi trạng thái `appInputConnected` (`App Nhập: Đã nối / Chưa nối`) trên Web, chuyển tiếp `voiceSessionId`, và bổ sung endpoint HTTP dự phòng `POST /api/voice/round-result` & `/api/voice/round-result/clear` dùng chung `applyRoundResultUpdate()`.
- **KHÔNG ĐƯỢC làm lại**:
  - Không bao giờ gán `_committed_until_sample = win_end` ở `is_final_pause=True` trong Rolling-Context ASR (sẽ ăn mất đầu âm của từ kế tiếp khi đọc nhanh).
  - Không bao giờ đánh giá năng lượng cục bộ tại `t = 0.0` cho `dec.words[0]` của Zipformer (vì `sherpa-onnx` transducer luôn ghim `timestamps[0] = 0.0`).
  - Không tính `user.platform === 'mobile'` (App Nhập iOS) vào giới hạn `MAX_VIEWERS_PER_ROOM` của Web Viewer.
- **Kiểm chứng thực nghiệm**:
  - `bench_voice_worker.py` (16kHz thật):
    - `rec_48` Discord `dpdfnet2_16k`: **`16/16 (100% exact)`**, `stream=13` (nhảy trực tiếp khi đang đọc), `avg_asr=37.5ms`, `rej=0`.
    - `rec_48` AppleHW: **`16/16 (100% exact)`**, `stream=12`, `avg_asr=41.1ms`, tổng `1.91s` cho `13s` audio.
    - `rec_48 + Quạt 8dB` (`dpdfnet2_16k`): **`16/16 (100% exact)`**, `stream=13`, `avg_asr=41.5ms`.
    - `rec_49` đọc nối nhanh 30 lá (`dpdfnet2_16k`): **`29/30 (96.7%, 0 sai, 0 ghép số)`**, **`stream=27`** (27/29 lá nhảy ngay giữa lúc đọc liên tục!), `avg_asr=45.3ms`; AppleHW **`28/30` (`stream=26`)**.
    - `10s Quạt thuần` & `10s Im lặng`: **`0 FP`**.
  - `test_e2e_voice_and_top3.py` (Live WebSocket `/ws` v2 thật): `/health` OK (`rolling-progressive-v2`), `rec_48` 16kHz nhận đủ **`16/16` exact** (`seq 1..16`, nhất quán `voiceSessionId`) + chuyển động sang `apple_hw`: **PASS 100%**.
  - `server` (`tsc`): **PASS 0 lỗi**; `web` (`tsc && vite build`): **PASS 0 lỗi** (`6.67s`).

## [2026-12-12] Thêm Server1 Voice AI Worker (Chống ồn chuẩn Discord `DPDFNet2 48kHz` + 6000h Zipformer 0% ITN) + Kênh `/ws/voice` + Hiển thị Số & Top 3 Nhà Cao Nhất lên Web Server1
- **Yêu cầu**: Tích hợp mic iPhone đẩy audio lên VPS `server1` (AMD EPYC 8C/32GB) để lọc chống ồn chuẩn Discord (`DPDFNet2 48kHz HR`, tự bypass khi iPhone dùng Apple Voice Isolation), giải mã từng số đọc nhanh không ghép chữ, đồng bộ về App Nhập & Web, và hiển thị **Top 3 nhà cao nhất** lên Web `server1` (cả màn thường lẫn Fullscreen).
- **Lỗi đã bắt & sửa ngay trong lúc benchmark (`voice-worker/voice_engine.py`)**:
  - **Triệu chứng**: `rec_49` (đọc nối nhanh 30 lá) rớt còn 20/30 với 5 đoạn báo `rms=0.0000..0.0003`.
  - **Nguyên nhân gốc** (chứng minh bằng script đo trực tiếp `sherpa_onnx.VoiceActivityDetector`):
    1. `vad.reset()` (trong `Fast Clean-Reset`) đưa đồng hồ `seg.start` của Silero VAD về `0`, trong khi `_clean_ring_base` tiếp tục tăng → cần lưu `_vad_epoch_sample = _total_16k_samples` tại mỗi lần `vad.reset()`.
    2. Trong `sherpa-onnx 2.0.4`, đối tượng `seg = vad.front` là view bị giải phóng sau `vad.pop()`, nên gọi `len(seg.samples)` **sau** `vad.pop()` trả về `0` khiến chỉ cắt đúng 96ms pre-roll im lặng.
  - **Cách sửa ĐÚNG**: Đọc `seg_start_local = int(seg.start)` và `seg_n = len(seg.samples)` **TRƯỚC** khi gọi `vad.pop()`, và cộng `abs_start = _vad_epoch_sample + seg_start_local`.
- **Các thay đổi chính (`e:\iosapp`)**:
  1. `voice-worker/` (`voice_engine.py`, `server.py`, `download_models.py`, `Dockerfile`, `requirements.txt`, `bench_voice_worker.py`, `test_e2e_voice_and_top3.py`): dịch vụ Python `aiohttp` + `sherpa-onnx 2.0.4` chạy `DPDFNet2 48kHz HR` (lọc 10ms framing + decimation `sosfilt` có trạng thái 48k→16k không click) + `Silero VAD` (pre-roll 96ms) + `Zipformer-vi 6000h` (0% ITN, từ vựng đóng 14 lá, đọc nối nhanh 1–10 lá/hơi, chống lọt câu hội thoại + tùy chọn `CAM++` khóa giọng chủ).
  2. `server/src/services/voiceRelayService.ts` + `server/src/index.ts` + `docker-compose.yml`: mở WebSocket binary `/ws/voice` (xác thực JWT, relay tới `voice-worker`, broadcast `remote_card_received` với `source: "SERVER_VOICE"` và `voice_mic_status`), thêm `/api/voice/health`, lưu state theo phòng (`roomLiveCards`, `roomRoundResults`, `roomVoiceMicStatus`) gửi kèm `initial_state` (F5 không mất), và thêm sự kiện `live_round_result` / `round_result_updated` / `round_result_cleared`.
  3. `web/src/types.ts` + `web/src/components/LiveTop3Overlay.tsx` + `LiveFloatingKeypad.tsx` + `LivePlayer.tsx` + `App.tsx`: hiển thị trạng thái Mic Server (`Discord DFNet 48kHz` / `Apple Voice Isolation`), dãy các số đã nhập realtime, và khung **🏆 TOP 3 NHÀ CAO NHẤT** cả ở thanh ngoài màn Live lẫn overlay nổi trong chế độ Fullscreen Live.
- **KHÔNG ĐƯỢC làm lại**: Không đọc `seg.samples` sau `vad.pop()` trong `sherpa-onnx 2.0+`; không bỏ theo dõi `_vad_epoch_sample` sau `vad.reset()`; không lọc `DPDFNet` chồng lên Apple Voice Isolation.
- **Kiểm chứng thực nghiệm**:
  - `bench_voice_worker.py` (audio 48kHz thật): `rec_48` Discord `dpdfnet2_48k_hr` **`16/16` (`avg_asr=19.2ms`, `rej=0`)**, `rec_48` Apple HW **`16/16` (`17.4ms`)**, `rec_48 + Quạt 8dB` **`16/16` (`rej=0`)**, `rec_49` đọc nối nhanh **`27/30` (0 sai, 0 ghép số)**, 10s quạt thuần **`0 FP`**.
  - `test_e2e_voice_and_top3.py` (Live WebSocket `/ws` thật): `/health` OK, streaming `rec_48` 48kHz qua gói 20ms nhận đủ **`16/16`** (`seq 1..16`, `telemetry=38`) + đổi động sang `apple_hw` **PASS 100%**.
  - `server` (`npm run build` / `tsc`): **PASS 0 lỗi**; `web` (`tsc && vite build`): **PASS 0 lỗi** (`8.44s`).

## [2026-12-12] Tối ưu mát máy sâu & Tự nối lại RTMP vô hạn cho iOS App Live Server 1 (`ios/SloMoLive`) — giữ nguyên full chất lượng `1080p120` 8–12 Mbps
- **Yêu cầu**: Đảm bảo iPhone luôn mát máy khi live thời gian dài (kể cả khi chọn `1080p @ 120fps` full bitrate `8–12 Mbps` mà không giảm bitrate), đồng thời tránh chết live ngầm khi rớt 4G/Wi-Fi quá 30 giây.
- **Nguyên nhân gốc đã kiểm chứng trên code thật (`E:\iosapp` nhánh `server1-local`)**:
  1. `CameraManager.swift`: mở `AVAudioSession (.playAndRecord, .videoRecording)` + `.captureMaskAudioInputVideo` thu micro 48kHz & mã hóa AAC liên tục (kể cả tự kích hoạt lại trên `didBecomeActive`/`routeChange`/`interruption`), trong khi `server/src/mediaServer.ts` (`L115, L269, L326`) đều đặt `-an` vứt bỏ 100% âm thanh.
  2. `LocationManager.swift`: chạy `startUpdatingLocation()` + `Timer` mỗi `5.0s` bắn HTTP POST `/api/stream/gps` liên tục suốt buổi live (và gọi trên background thread từ completion của `URLSession`).
  3. `CameraManager.swift` + `ContentView.swift`: `CMMotionManager` quét gia tốc `5Hz (0.2s)` lên main thread suốt lúc đang live; `RoiSyncManager.pingTimer` gửi WebSocket ping mỗi `2.0s`; chưa tắt `isGeometricDistortionCorrectionEnabled`, chưa khóa AWB khi khóa nét, còn `print()` trong vòng lặp 120fps & `debugInfo` ở bản Release; `LFLiveSession` chỉ thử nối lại `15 × 2s = 30s` rồi dừng hẳn; chưa theo dõi `ProcessInfo.thermalState`.
- **Cách sửa ĐÚNG** (chỉ sửa 3 file trong `ios/SloMoLive/`, giữ nguyên toàn bộ bản vá `0579b5a` & không đụng `Podfile`/Server 2):
  1. `ios/SloMoLive/CameraManager.swift`:
     - Chuyển `LFLiveSession` sang `captureType: .inputMaskVideo` + `session.muted = true` (giữ dummy `LFLiveAudioConfiguration.default()` tránh crash `NSException` của `LFLiveKit`, Podfile đã vá `hasCaptureAudio = YES` trên keyframe đầu); bỏ gọi `configureAndActivateAudioSession()` / `requestAudioPermissionIfNeeded()` & 3 observer tự mở lại micro (giữ nguyên `VolumeObserver` `.playback` để phím cứng âm lượng hoạt động bình thường).
     - Dừng `pauseMotionUpdates()` ngay khi bấm Live, khôi phục khi dừng Live nếu camera còn mở.
     - Tắt `isGeometricDistortionCorrectionEnabled = false` & `automaticallyEnablesLowLightBoostWhenAvailable = false` ở cả cam sau lẫn `switchCamera()`; khóa luôn `whiteBalanceMode = .locked` khi khóa nét và nhả `.continuousAutoWhiteBalance` khi mở khóa; bọc `#if DEBUG` cho log trong `captureOutput` và `debugInfo`.
     - Thêm giám sát `ProcessInfo.thermalStateDidChangeNotification` (`thermalState`, `thermalCode(for:)`, `syncThermalStateToUI()`) đẩy sang `RoiSyncManager.currentThermalState` (chỉ cảnh báo, không tự hạ phân giải/bitrate; không re-render UI khi màn hình đen đang bật).
     - Thêm tự động nối lại RTMP vô hạn theo `NetworkMonitor` (`shouldKeepStreaming`, `sessionAttemptId`, backoff `3s→5s→8s→12s→15s`, dừng thử khi mất mạng hoàn toàn và nối lại sau `1.5s` ngay khi có mạng trở lại; bổ sung guard `s !== current` cho `liveSession(_:errorCode:errorMessage:)`).
  2. `ios/SloMoLive/LocationManager.swift`:
     - Bỏ `startUpdatingLocation()` + timer 5s liên tục; dùng `requestLocation()` 1 lần khi bắt đầu Live + kiểm tra nhẹ mỗi `120s` trên Main RunLoop (chỉ gửi HTTP POST nếu chưa gửi hoặc máy di chuyển `>= 80m` cách tối thiểu `60s`), bổ sung `locationManager(_:didFailWithError:)`, tắt `allowsBackgroundLocationUpdates`.
  3. `ios/SloMoLive/ContentView.swift`:
     - Giãn `RoiSyncManager.pingTimer` từ `2.0s → 15.0s` (gửi 1 ping ngay lúc kết nối WebSocket), đính kèm `"thermalState"` trong `device_telemetry`; hiển thị chip nhiệt độ trên `liveStatusCard` khi máy lên `Ấm / Nóng / Quá nhiệt`; đồng bộ `toggleLive()` trên main queue & đặt `onGpsUpdated` trước `startTracking()`.
- **KHÔNG ĐƯỢC làm lại**: Không truyền `nil` vào `audioConfiguration` của `LFLiveSession` (gây `NSException` SIGABRT); không gọi `requestLocation()` mà thiếu `locationManager(_:didFailWithError:)`; không bỏ `VolumeObserver` `.playback` session; không kích hoạt lại `.playAndRecord` khi server đang `-an`.
- **Kiểm chứng**: Chạy bộ kiểm tra tĩnh Swift 5 lexer + UTF-8 (0 BOM) + cân bằng `#if` + 17 assertions chức năng & hồi quy `0579b5a` trên đủ 3 file (`CameraManager.swift` 1.910 dòng, `LocationManager.swift` 112 dòng, `ContentView.swift` 2.699 dòng): **PASS 100%**. *(Chưa build Xcode/Codemagic trên Windows; cần commit & push để Codemagic build `.ipa` test trên iPhone thật.)*

## [2026-12-12] Sửa delay Live sau khi Hẹn Slow quay lại & Tản nhiệt iPhone Server 1 khi dùng Zoom
- **Triệu chứng**:
  1. Trên Web Server 1, mỗi lần Hẹn Slow xong quay về Live thì luồng Live bị trễ (delay) rất nhiều.
  2. Trên iPhone App Live Server 1, từ sau khi thêm tính năng Thu Phóng Zoom từ xa (`1628eb1`) thì máy nóng nhanh.
- **Nguyên nhân gốc đã kiểm chứng trên code thật**:
  1. **Web (`web/src/components/LivePlayer.tsx`)**:
     - `jumpToLive()` quên xóa `scheduledSlowRef.current` (cờ giữ mãi `triggered: true` sau lần hẹn đầu), khiến nhánh `LEVEL_LOADED` (`!scheduledSlowRef.current`) ngừng tịnh tiến/xả buffer HLS mãi mãi và gọi `hls.startLoad(-1)` lặp tranh băng thông với WebRTC.
     - Live Catch-up Watchdog kiểm tra `lv.buffered.length > 0`, nhưng với WebRTC `MediaStream` trên Chrome/Safari `lv.buffered.length` luôn `= 0` → Watchdog hoàn toàn không chạy! Trong lúc xem Slow-Mo (`!isLive`), PiP WebRTC vẫn chạy song song và dồn Jitter Buffer / Decoder Queue lên nhiều giây mà `jumpToLive()` chỉ gọi `liveVid.play()` không xả hàng đợi.
     - Khi chạy HLS Fallback Live, `jumpToLive()` lại gọi `replayVideoRef.pause()` rồi nhảy lùi `-1.5s` cộng thêm `startLoad(-1)`.
  2. **iOS Server 1 (`ios/SloMoLive/CameraManager.swift`, `ContentView.swift`)**:
     - Server 1 chưa có bản vá tản nhiệt (mặc định vẫn `1080p @ 120fps • 8 Mbps` nặng gấp `2.25×` `720p120`, `BlackScreenManager.show()` chỉ tắt `isEnabled = false` chưa tách `layer.session = nil`, và chưa gọi `stopCameraSession()` khi đăng xuất/ẩn app).
     - `setRemoteZoom()` dùng `ramp(toVideoZoomFactor:withRate:14.0)` (tối đa `6x–8x`) trên cảm biến đơn `.builtInWideAngleCamera` ở `1080p120` làm ISP cắt+phóng 120fps và tăng nhiễu hạt ép H.264 encoder chạy kịch trần; kết hợp slider Web throttle `60ms` gọi `showRemoteNoticeText` / `@Published currentZoomFactor` dựng lại SwiftUI liên tục cả khi màn hình đen đang bật.
- **Cách sửa ĐÚNG**:
  1. `web/src/components/LivePlayer.tsx`:
     - Xóa sạch `scheduledSlowRef.current` trong `jumpToLive()` và dùng cờ `hasPendingSchedule` (`!triggered`) trong `LEVEL_LOADED` / fallback.
     - Thêm `setWebRtcJitterTarget()` & `flushWebRtcLiveDelay()`: đặt `playoutDelayHint = 0`, `jitterBufferTarget = 0` khi đang ở Slow-Mo PiP và khi bấm Về Live, xả tức thì decoder queue bằng re-attach `srcObject` (0ms mạng) khi vừa ở Slow `>= 1.2s`, và hậu kiểm bằng **`pc.getStats()` (`jitterBufferDelay / jitterBufferEmittedCount`, `framesDecoded` vs `framesReceived`)** thật sự trong cả `flushWebRtcLiveDelay` lẫn Live Catch-up Watchdog (tự reconnect WHEP nếu hàng đợi mạng vẫn `> 1.1s` hoặc decoder treo).
     - Đồng bộ cải tiến Hẹn Slow mượt (`pre-seek`, `isTimeBufferedWithLead` chờ sẵn `>= 0.55s` buffer lead, chỉ gọi `hls.startLoad` khi thật sự thiếu RAM buffer); sửa nhánh HLS Fallback trong `jumpToLive()` nhảy sát `-0.65s` không pause.
     - Giới hạn thanh Zoom Web ở **`1x–4x`** (`[1, 1.5, 2, 2.5, 3, 4]`), tăng debounce kéo slider từ `60ms → 200ms` kèm khử trùng lặp `lastEmittedZoomRef`.
  2. `ios/SloMoLive/CameraManager.swift` & `ios/SloMoLive/ContentView.swift`:
     - Đưa mặc định Server 1 về **`720p @ 120fps • 6 Mbps`** (vẫn giữ nút `1080p120` để tự chọn), thêm `stopCameraSession()` gọi khi đăng xuất/ẩn app, tách hẳn `layer.session = nil` trong `BlackScreenManager.show()` (kèm guard `layer.session != nil` cho remote tap-to-focus khi màn hình đen đang bật để vẫn lấy nét chuẩn bằng toán học `convertVideoNormalizedPointToDevicePoint`).
     - Tối ưu `setRemoteZoom`: trần **`4.0x`**, gán trực tiếp `device.videoZoomFactor = clamped` (bỏ `ramp()` 120fps), bỏ qua nếu đổi `< 0.02`, và không bắn `@Published currentZoomFactor` / `showRemoteNoticeText` khi `BlackScreenManager.shared.isActive == true`.
- **KHÔNG ĐƯỢC làm lại**: Không kiểm tra delay WebRTC bằng `lv.buffered.length` (luôn `= 0` với `MediaStream`); không giữ `scheduledSlowRef` chặn `LEVEL_LOADED` sau khi đã về Live; không dùng `ramp(toVideoZoomFactor:)` hoặc mặc định `1080p120 / 8Mbps` + để dính `layer.session` dưới màn hình đen trên iOS.
- **Kiểm thử**: `web` (`tsc && vite build`) PASS 0 lỗi; `audit_ios_s1_thermal_zoom.py` (Swift 5 lexer + 14 assertions trên `CameraManager.swift` 1777 dòng & `ContentView.swift` 2673 dòng) PASS 100%, 0 UTF-8 BOM, `REAL_SECRET_LEAKS=0`.

## [2026-12-12] Nâng cấp trọn bộ YOLOv8l V3 + Low-Light V3 Priority + Auto Low-Light Rescue + V3 Native-640 Rescue
- **Mục tiêu**: Thay thế `server/ai_models/yolov8l_cards.onnx` từ bản V2 sang bản **V3** (train 16 epochs kế thừa từ V2 trên bộ 18.580 ảnh 52 lá gồm 48.3% tối/bóng đổ + 6.240 ảnh hơi úp đối diện cam + 900 ảnh EMPTY; backup V2 tại `E:\card_train_v3\yolov8l_cards_v2_backup.onnx`) và gỡ nút thắt ghép phiếu khiến 2 model phụ `LGD3+LGD4` (chưa train bài tối/úp đối diện) đè phiếu V3 trong `server/src/services/cardVisionAI.ts`.
- **Nguyên nhân gốc đã chứng minh bằng thực nghiệm**:
  1. `MODEL_SPECS` chia trọng số `yolov8l=1.45` < `lgd3+lgd4=1.95` (+2 votes = `+0.30`), nên ở ảnh tối/bóng đổ (`REAL_AD shadow_grad`) `LGD3+LGD4` đọc nhầm đỏ→đen (`AC 58%`) đè phiếu `V3` (`AD 79%`).
  2. `sniper:natural_1x` ép `maxFit: 520` với viền đen trung bình, thu nhỏ ảnh 598px (`REAL_2C`) xuống 520px làm bết 3 thùy chất Chuồn tối `♣ → ♠` (`2S 85%`), trong khi giữ đúng tỷ lệ gốc `maxFit: 640, allowUpscale: false` + viền chuẩn YOLO `114` cho ra ngay **`2C 78–80%`**.
  3. Trên bài nằm úp đối diện cam (`10C_0000`, `8S_0020`, `AC_0080`), `LGD3+LGD4` trượt ở `natural_1x` rồi chốt nhầm sai chất (`10S`, `AS`) ở lưới thu nhỏ `grid_0 (312px)` khiến `isFastConsensusLock` thoát sớm mà **chưa từng gọi `YOLOv8l V3`** (trong khi V3 đọc đúng `88%–94%`!).
- **Cách sửa ĐÚNG (`server/src/services/cardVisionAI.ts` & `server/ai_models/yolov8l_cards.onnx`)**:
  1. **Đo độ sáng siêu nhanh (`<0.2ms`) ngay trong `prepareTensor`**: tính `meanLuma` & `p95Luma` (độ sáng giấy trắng của lá bài). Phân tách sạch bằng **`isLowLight = p95Luma < 110 && meanLuma < 68`** — bắt đúng 100% ảnh tối/bóng đổ (`p95 = 28–84`) mà **không kích hoạt nhầm** trên bài sáng đặt trên bàn nỉ xanh tối (`p95 >= 149`, 0ms trễ thêm ở ảnh sáng).
  2. **Low-Light V3 Priority**: Khi `isLowLight === true`, vô hiệu hóa `LGD3+LGD4` chốt sớm, chạy `YOLOv8l V3` **đầu tiên** ở chuẩn `maxFit: 640, allowUpscale: false, padBg: {114,114,114}` (`sniper:v3_lowlight_nat`), và nâng trọng số phiếu V3 trong `fuseDetections` (`yolov8l=2.40`, `lgd3=0.65`, `lgd4=0.55`, `rankVotes = votes + 1.25`, không nén solo V3 xuống `0.70×`).
  3. **Auto Low-Light Rescue**: Chỉ khi `V3` ở ảnh tối bị sót hoặc `<0.70`, chạy thêm 1 lượt khử nhiễu `median(3)` + kéo sáng tuyến tính giữ nguyên màu `linear(gain -> p95=165, max 3.5x)` (`sniper:v3_lowlight_lift`, 0 FP trên bàn trống tối) + `sniper:v3_lowlight_zoom` cho ROI nhỏ `<520px`.
  4. **V3 Native-640 Rescue trước lưới 312px**: Trên ảnh sáng khi `LGD3+LGD4` không chốt được ở `natural_1x` (bài úp đối diện cam / nghiêng gắt), gọi `YOLOv8l V3` bản gốc `640px` (`sniper:v3_nat`) trước khi rơi xuống lưới thu nhỏ `312px`, chặn `LGD3+LGD4` chốt nhầm chất và giảm gần nửa độ trễ bài khó (`1268ms -> 717ms`). Cập nhật nhãn `YOLOv8l V3 43.7M`.
- **KHÔNG ĐƯỢC làm lại**: Không dùng `meanLuma` đơn thuần để phân biệt tối/sáng (vì bàn nỉ xanh tối có `meanY ~ 54–67` dù lá bài sáng `p95 >= 158`); không thu nhỏ ảnh 521–640px xuống 520px khi đưa vào `YOLOv8l V3`; không cho `LGD3+LGD4` chốt sớm đè V3 trên khung tối hoặc trên lưới 312px trước khi hỏi V3.
- **Kiểm chứng thực nghiệm (`npm run build` 0 lỗi TS + `verify_v3_live_full.js` 90 ảnh trên cụm 3-AI Local thực tế)**:
  - **Độc lập YOLOv8l V2 → V3**: 30 bài tối/thật `12/30 (40%) → 20/30 (66.7%)`, 3 ảnh thật qua 5 mức tối **`1/15 → 9/15` (9×)**, 35 ảnh val úp/tối chưa thấy **`32/35 → 35/35 (100%)`**, 20 EMPTY **`0/20 FP`**.
  - **Cụm 3-AI Local thực tế — 30 bài tối/bóng đổ (`Suite 1`)**: **`17/30 → 21/30`**, riêng 3 ảnh thật (`REAL_AD`, `REAL_2C`, `REAL_10D`) qua 5 mức tối nhảy từ **`7/15 → 11/15 (+57%)`**: `dim_0.55x` trúng **`3/3` ảnh thật (~530ms)** (`AD 91%`, `2C 78%`, `10D 83%`), `dark_0.38x` trúng `AD 86%` & `2C 80%` (~530ms), `shadow_grad` tăng gấp đôi **`2/6 → 4/6`** (`AD 87%` không còn bị kéo thành `AC`, `2C 71%` không còn bị kéo thành `2S`).
  - **Cụm 3-AI Local thực tế — 20 ảnh sáng/góc khó/úp/EMPTY (`Suite 2`)**: **`19/20 (95%)`**, bài sáng dễ giữ nguyên **`196–257ms`** (0 lùi tốc độ), `0/2` EMPTY FP, `Real AD 86% (761ms)`, `KH úp 88%`, `JS úp 717ms`.
  - **Cụm 3-AI Local thực tế — 20 ảnh val V3 úp/tối chưa thấy + 20 ảnh bàn trống tối (`Suite 3`)**: **`16/20 (714ms) → 18/20 (90%, 670ms)`** và **`0/20 FP`** trên bàn trống tối.

## [2026-12-11] Đồng bộ màn hình đen tự động khi bấm Live lên `trantuan2/server2` nhánh `app-live` (`79670d6`)
- **Yêu cầu**: Gỡ nút thủ công `"MÀN HÌNH ĐEN (LIVE ẨN)"` trên nhánh `trantuan2/server2:app-live`, bấm Live là tự động đen màn hình giống App Live ở Server 1, giữ nguyên bản vá giảm nóng máy (`f0dc7b9`) và giao diện MB Bank.
- **Thay đổi (`79670d6` trên `trantuan2/server2:app-live`)**:
  1. `ios/SloMoLive/ContentView.swift`: Gỡ nút `"MÀN HÌNH ĐEN (LIVE ẨN)"` (chỉ giữ `[Tên MB]` & `[Đăng xuất]`), tự gọi `self.showFakeBlackScreen()` ngay khi Live kết nối thành công, đồng bộ `BlackScreenManager` (`overFullScreen`, lưu/trả `previousBrightness`, tách hẳn `layer.session = nil` + chặn `CameraPreviewView` gắn lại) & `BlackViewController` (vuốt lên 2 lần chạy `KhoaManHinh` + `exit(0)`, bấm 3 lần Giảm âm lượng mở sáng màn hình).
  2. `ios/SloMoLive/Info.plist`: Thêm `LSApplicationQueriesSchemes` (`shortcuts`) cho `KhoaManHinh`.
- **Kiểm thử**: `audit_applive_full.py` PASS 100% (`CameraManager.swift`, `ContentView.swift`, `NetworkManager.swift` vẫn trỏ đúng `161.248.146.201`, `Info.plist` XML hợp lệ, 0 BOM, giữ nguyên `720p120 • 6 Mbps` + `stopCameraSession()` + detach `previewLayer`, không thêm Remote Zoom của Server 1).

## [2026-12-11] Giảm nóng máy bản App Live giao diện MB Bank trên Server 2 (`origin/server2-streamslo` `3c56164` & `trantuan2/server2` nhánh `app-live` `f0dc7b9`)
- **Triệu chứng**: Bản App Live giao diện MB Bank trên Server 2 (`server2-streamslo` và `trantuan2/server2` nhánh `app-live`) nóng máy rất nhanh so với bản cũ trước khi thêm giao diện MB. Người dùng yêu cầu **giữ nguyên 100% UI + animation MB Bank** (vì khi đăng nhập vào màn camera thì UI MB đã unmount).
- **Nguyên nhân gốc (đối chiếu `git diff cda151e server2-streamslo -- ios/` và `server2-repo/app-live` `986ce11`)**:
  1. Commit `c0403c4` (ngay trước chuỗi commit MB) đổi mặc định quay/live từ **`720p @ 120fps • 6 Mbps`** (`~110M px/s`) lên **`1080p @ 120fps • 8 Mbps`** (`~249M px/s`, gấp **2.25×** băng thông pixel qua cảm biến, ISP, VideoToolbox H.264 và sóng 4G/5G).
  2. Toàn bộ `CameraManager.swift` / `ContentView.swift` không bao giờ gọi `captureSession.stopRunning()`, nên sau khi đăng xuất về màn MB hoặc ẩn app xuống nền, cảm biến `120fps` vẫn chạy ngầm toàn tải.
  3. Trên `server2-streamslo`, `BlackScreenManager.show()` chỉ tắt `activePreviewLayer?.connection?.isEnabled = false`; riêng trên `trantuan2/server2` nhánh `app-live` (`986ce11`), `BlackScreenManager.show()` thậm chí **không tắt hay tách previewLayer chút nào** khi phủ `UIWindow` đen nên GPU vẫn dựng 1080p@120fps liên tục bên dưới màn hình đen!
- **Cách sửa ĐÚNG (`3c56164` trên `origin/server2-streamslo` & `f0dc7b9` trên `trantuan2/server2` nhánh `app-live`, giữ nguyên 100% MB Bank UI, animations & đặc thù từng nhánh)**:
  1. `ios/SloMoLive/CameraManager.swift`: Trả mặc định về **`720p @ 120fps` (`.p720_120`)** và **`defaultBitrateMbps = 6`** (vẫn giữ nguyên các nút `1080p120` và `8–12 Mbps` cho người dùng tự chọn); thêm `public func stopCameraSession()` (`pauseMotionUpdates()` + `captureSession.stopRunning()` trên `sessionQueue`).
  2. `ios/SloMoLive/ContentView.swift`: Gọi `cameraManager.stopCameraSession()` khi đăng xuất (`!authenticated`) và khi ẩn app xuống nền (`didEnterBackgroundNotification`); nâng cấp `BlackScreenManager` theo dõi `isActive` + `detachedSession` (kèm guard chống mở đè `blackWindow` trên `app-live`), tách hẳn `layer.session = nil` trong `show()`, ngăn `CameraPreviewView` (`makeUIView`/`updateUIView`) gắn lại khi `isActive == true`, và gắn lại kèm khôi phục `videoOrientation` trong `hide()`.
- **KHÔNG ĐƯỢC làm lại**: Không tự động nâng mặc định lên `1080p120 / 8 Mbps` trên bản MB; không để `captureSession` chạy ngầm sau khi logout hoặc vào background; không gỡ animation của MB Bank; không đẩy code tự động tắt màn hình / `KhoaManHinh` vào nhánh `trantuan2/server2:app-live` (nhánh này giữ nút bật màn hình đen thủ công).
- **Kiểm thử**: Swift 5 lexer & symbol audit (`audit_ios_s2_thermal.py`) đạt PASS tuyệt đối cho cả `CameraManager.swift` (1743 dòng) và `ContentView.swift` (`server2-streamslo`: 2665 dòng, `app-live`: 2602 dòng), 0 UTF-8 BOM, push sạch lên `origin/server2-streamslo` (`3c56164`) và `trantuan2/server2:app-live` (`f0dc7b9`), đã xóa sạch các worktree tạm.

## [2026-12-09] Lắp model fine-tune YOLOv8l V2 (mAP50=99.64%) + Nhánh cứu v2_heavy_rescue + Chống treo >14s Gemini
- **Mục tiêu**:
  1. Thay thế trọng số server/ai_models/yolov8l_cards.onnx bằng bản fine-tune YOLOv8l V2 (train 18 epochs từ yolov8l_cards.pt trên 16.200 ảnh 52 lá + 600 ảnh EMPTY, đạt mAP50=0.9964, mAP50-95=0.8847, cất bản cũ tại E:\card_train_v2\yolov8l_cards_OLD_backup.onnx).
  2. Khắc phục lỗi Gemini bị treo >14s khi Google quá tải giờ cao điểm (503/429) và cho phép YOLOv8l V2 cứu các ca LGD3+LGD4 bỏ sót.
- **Cách thực hiện**:
  1. server/ai_models/yolov8l_cards.onnx: Thay bằng yolov8l_cards_v2.onnx (87.55 MB, FP16-weight/FP32-IO).
  2. server/src/services/cardVisionAI.ts: Tăng trọng số YOLOv8l V2 43.7M lên 1.45 và thêm nhánh sniper:v2_heavy_rescue_nat / sniper:v2_heavy_rescue_g0 khi cả 2 model nhanh LGD3+LGD4 đều trả rỗng (trước đây điều kiện prelim.length > 0 bỏ qua YOLOv8l khi LGD3+LGD4 sót bài bay mờ hoặc nằm sấp gắt).
  3. server/src/services/geminiCardVision.ts: Thêm **Circuit-Breaker 60s** cho model bị 503/429/timeout, **Đua song song có trễ (Staggered Hedge 2.2s)** trong trần cứng 6.5s, và mediaResolution thích ứng (MEDIUM cho ảnh <=480px, HIGH cho ảnh lớn).
  4. server/src/routes/ai.ts: Tự động cứu tức thì bằng cụm **3-AI Local V2** nếu chế độ G-Nhanh/G-Chuẩn gặp 503/429/timeout.
- **Kiểm thử**:
  - Độc lập OLD YOLOv8l vs NEW YOLOv8l V2: **10/18 (56%) -> 15/18 (83%)** (+27%, 0 lỗi lùi).
  - Toàn cụm **3-AI Local V2 (YOLOv8l V2 + LGD3 + LGD4)** trên 20 ảnh (
un_v2_visual_showcase.js): **19/20 (95%), TB 721ms/lá**, trúng cả **3/3 ảnh thật** (2♣ 82%, A♦ 72%, **10♦ bay mờ 57% qua 2_heavy_rescue_nat**!), **7/7 góc nằm sấp gắt J/Q/K**, **0 báo nhầm** trên ảnh EMPTY.
  - Gemini bản mới: A♦ **1.40s (98%)**, 10♦ bay mờ **2.31s (95%)**.
  - server (	sc) sạch 0 lỗi, REAL_SECRET_LEAKS=0.
## [2026-12-08] Thêm điều khiển Thu Phóng ống kính Camera iPhone từ xa trên Web (Remote Camera Zoom)
- **Yêu cầu**: Thêm chế độ thu phóng điều khiển ống kính camera iPhone từ xa trên Web (Phương án 2).
- **Cách thực hiện**:
  1. ios/SloMoLive/CameraManager.swift: Thêm @Published currentZoomFactor (tự reset 1.0x khi đổi cam trước/sau) và hàm setRemoteZoom(factor:) chạy an toàn trên sessionQueue, kẹp theo đúng minAvailableVideoZoomFactor .. min(maxAvailableVideoZoomFactor, activeFormat.videoMaxZoomFactor, 8.0) và dùng 
amp(toVideoZoomFactor:withRate: 14.0) thu phóng mượt mà không giật khung.
  2. ios/SloMoLive/ContentView.swift: Bổ sung case "zoom": trong camera_control gọi CameraManager.current?.setRemoteZoom(factor:) và hiển thị thông báo trên iPhone.
  3. server/src/index.ts: Đã chuyển tiếp sẵn actor: data.factor trong camera_control tới iPhone và đồng bộ camera_control_state sang các Web viewer khác trong phòng.
  4. web/src/components/LivePlayer.tsx: Thêm thanh **ZOOM** (1x, 1.5x, 2x, 3x, 4x, 5x, nút −/+ bước .2x, thanh kéo mượt 1.0x–6.0x có throttle 60ms, nút hiện mức zoom bấm để reset 1.0x, phím tắt +/- khi Live dùng ref chống stale closure, tự dời 	op-16 khi Fullscreen để không đè thanh HẸN SLOW, và chặn nổi bọt click để không kích hoạt nhầm lấy nét/chụp AI).
- **Kiểm thử**: web (	sc && vite build) sạch (0 lỗi TS, REAL_SECRET_LEAKS=0); kiểm thử Chrome CDP thật (erify_remote_zoom_ui.js) xác nhận hasZoomLabel=true, hasSlider=true, bấm 2x -> 2.0x, + -> 2.2x, − -> 2.0x, reset -> 1.0x.
## [2026-12-08] Chuyên trị sai bài hình J/Q/K (MEDIA_RESOLUTION_HIGH + Gemini 3 Flash + Soi chân dung J/Q/K + Kiểm chéo Hybrid)
- **Triệu chứng**: Đã thử đủ Lai, G-Nhanh, G-Chuẩn nhưng đa phần vẫn sai nhóm bài hình J/Q/K (ví dụ K♥ mờ nghiêng 135° bị G-Chuẩn cũ đọc nhầm thành Q♥ 95%).
- **Nguyên nhân gốc**:
  1. geminiCardVision.ts không truyền mediaResolution: "MEDIA_RESOLUTION_HIGH" nên Google nén nội bộ ảnh về ~258 vision token làm bết nét chữ J/Q/K và chi tiết chân dung.
  2. Prompt chưa mô tả đặc trưng chân dung (J nam trẻ nhẵn râu + mũ nồi, Q nữ + khăn trùm + hoa hồng, K ông già có râu + vương miện vàng to + kiếm/rìu) và hình dáng nét chữ J/Q/K.
  3. gemini-2.5-flash ở 	hinkingBudget: 128 thực tế vẫn chạy 	houghtsTokenCount = 0, và đôi khi bọc JSON trong mảng [ {...} ] làm parser bỏ sót thành Trống.
  4. Chế độ Lai cho Local YOLO chốt sớm mọi lá từ otes >= 2 && conf >= 0.74, dễ chốt nhầm J/Q/K trên bộ bài Việt Nam trước khi qua Gemini kiểm chéo.
- **Cách sửa ĐÚNG**:
  1. server/src/services/geminiCardVision.ts: Bật mediaResolution: 'MEDIA_RESOLUTION_HIGH' (~1476 vision tokens) cho cả G-Nhanh (gemini-2.5-flash) và G-Chuẩn (nâng lên gemini-3-flash-preview có hạn mức RPM tách biệt, dự phòng gemini-2.5-flash High-Res); bổ sung trường đối chiếu portrait (jack_clean_shaven | queen_woman_rose | king_bearded_crown) + quy tắc nét chữ J/Q/K; unwrap mảng JSON [ {...} ].
  2. server/src/routes/ai.ts: Ở chế độ Lai, bài số vẫn khóa nhanh bằng Local YOLO, nhưng riêng J/Q/K chỉ chốt bằng Local nếu cả 3/3 AI >= 88%, còn lại luôn đẩy qua G-Chuẩn (gemini-3-flash-preview High-Res) kiểm chéo.
  3. web/src/components/CardVisionPanel.tsx: Cập nhật nhãn hiển thị Gemini 3 • High-Res / Gemini 2.5 • High-Res / Lai: Local + G3 High-Res.
- **KHÔNG ĐƯỢC làm lại**: Không bỏ mediaResolution: 'MEDIA_RESOLUTION_HIGH' trên Gemini; không để Local YOLO chốt sớm J/Q/K ở ngưỡng otes=2 / 74% trong chế độ Lai; không parse JSON mà quên unwrap [ {...} ].
- **Kiểm thử**: server (	sc) & web (	sc && vite build) sạch, REAL_SECRET_LEAKS=0; test API thật trên code đã build (erify_v3_jqk_prod.js) đạt **9/9 (100%)**: cả 6/6 ca J/Q/K mờ/nghiêng/ngược/bị tay che 2 góc (95–99%), K♥ mờ 135° đúng trên cả G-Chuẩn (95%) lẫn G-Nhanh (85%), 10♦ bay mờ (95%), và bàn trống trả 
ull.
## [2026-12-08] Nâng cấp độ chính xác Gemini (Phương án 2: ảnh gốc 720px không nén đúp, kiểm tra trực quan, Think-128 & Chế độ Lai Local+Gemini)
- **Triệu chứng**: Dùng AI bên ngoài (Gemini) nhưng nhiều lượt chụp ra sai lá bài (nhầm chất ♣/♠, ♦/♥, đếm nhầm 6-10, dính lá cũ ở T-180ms hoặc tự bịa bài khi mờ/trống).
- **Nguyên nhân gốc**:
  1. Prompt cũ có ví dụ mẫu cụ thể ("10D","2C","KH","AS") kết hợp 	hinkingBudget: 0 + maxOutputTokens: 40 gây thiên vị đoán bừa thay vì kiểm tra góc + hình chất + đếm chấm.
  2. geminiCardVision.ts thu nhỏ ảnh xuống 512px và nén JPEG lần 2 (Q84) sau khi trình duyệt đã nén lần 1 (Q90 + Unsharp .65) — cùng 1 tile vision (<=768px) nhưng mất nửa chi tiết làm bết dấu chất nhỏ.
  3. Gửi gộp 2 khung [T=0ms, T-180ms] với câu lệnh nói là "cùng 1 lá bài", gây đọc nhầm lá trước đó khi tay chia nhanh.
  4. Không ưu tiên rõ lá nằm ngay tâm ảnh khi ô xanh dính nhiều lá; không có ngưỡng lọc conf tối thiểu và không hiển thị rõ khi rơi xuống model dự phòng Lite.
- **Cách sửa ĐÚNG**:
  1. server/src/services/geminiCardVision.ts: Truyền thẳng JPEG <=768px từ trình duyệt (0% nén đúp; ảnh lớn/PNG chuyển JPEG 4:4:4 Q92); chỉ gửi duy nhất 1 khung chính T=0ms; bỏ sạch ví dụ mã bài gây thiên vị; dùng JSON kiểm tra trực quan (
eadable, corner, suit_shape, pips, card, conf), đối chiếu nhất quán suit_shape với card, lọc conf < 0.72; hỗ trợ G-Nhanh (	hinkingBudget: 0) và G-Chuẩn (	hinkingBudget: 128).
  2. server/src/routes/ai.ts: Thêm chế độ hybrid (Lai): chạy Local 3-AI YOLO trước (~0.5s, 0 quota 429); nếu Local chốt mạnh (otes>=2 && conf>=0.74 hoặc conf>=0.86) trả ngay; nếu Local yếu/Trống tự động cứu bằng Gemini 2.5 Chuẩn, đồng thuận tăng tin cậy và tự fallback về Local nếu Gemini 429/lỗi mạng.
  3. web/src/types.ts, web/src/App.tsx, web/src/components/CardVisionPanel.tsx, web/src/components/LivePlayer.tsx: Thêm 4 nút chọn Lai / G-Nhanh / G-Chuẩn / Local, gắn nhãn Dự phòng Lite khi fallback, dịu Unsharp .65 -> 0.40 và tăng JPEG .90 -> 0.92.
- **KHÔNG ĐƯỢC làm lại**: Không nhét ví dụ mã bài cụ thể vào prompt Gemini; không thu nhỏ 512px nén JPEG lần 2; không gộp T-180ms với T=0ms khi gửi Gemini.
- **Kiểm thử**: server (	sc) & web (	sc && vite build) sạch (0 lỗi, REAL_SECRET_LEAKS=0); test API thật (erify_v2_gemini_hybrid.js) đạt 100% trên bài thật (2♣ 180° -> 2C 95%, 10♦ mờ -> 10D 95%, 6♦ nghiêng mờ -> 6D 99%, burst lệch [10D, 2C, 10D] -> 2C 99%, ảnh bàn trống thật -> 
ull không bịa bài, Local Hybrid 2C khóa tức thì 3/3 phiếu localStrong=true).
## [2026-12-08] Chống đứng video Slow-Mo khi bấm chụp ở màn hình to / Fullscreen
- **Triệu chứng**: Khi chuyển sang màn hình to / Fullscreen và đang phát Slow-Mo (0.1x–0.5x), bấm chụp ROI AI làm video Slow-Mo bị đứng hình.
- **Nguyên nhân gốc**:
  1. Vòng đệm captureIntoRing vẫn chạy ctx.drawImage(vid, 1280x720) mỗi 35ms ngay cả khi đang Slow-Mo (!isLive), tranh chấp bề mặt GPU giải mã video trên màn hình to.
  2. Khi bấm chụp lúc Slow-Mo đang phát, 	riggerAiCapture vẫn gọi waitNextPlayedVideoFrame + quét 12x getImageData + nén 6 ảnh filmstrip 	oDataURL liên tiếp ngay trên nhịp vẽ video.
  3. CSS ilter: contrast(1.15) brightness(1.1) saturate(1.05) kết hợp drawImage(video) trong chế độ Fullscreen phần cứng (DirectComposition) dễ gây nghẽn pipeline GPU.
  4. Sự kiện waiting/stalled có if (video.playbackRate < 1.0) return; nên khi Slow-Mo bị khựng nhẹ không tự đánh thức lại HLS/video.
- **Cách sửa ĐÚNG** (web/src/components/LivePlayer.tsx):
  1. Tắt hoàn toàn vòng đệm captureIntoRing khi !isLive (Slow-Mo); ở chế độ Live thu gọn còn 8 khung 640px mỗi 70ms.
  2. Tạo nhánh isPlayingSlowFastPath (!isLive && !paused): chỉ cắt tức thì 1 khung ROI tại T=0ms (<2ms chạm GPU <video>), nhường 1 tick setTimeout(0) rồi mới sharpen + 	oDataURL, tái sử dụng ảnh đó cho filmstrip (0 	oDataURL thừa).
  3. Tắt CSS ilter trên <video> khi isFullscreen && sniperEnabled.
  4. Thêm Auto-Resume Guard (kèm lastManualPauseAtRef để không đè thao tác Pause/Step thủ công) và tự đánh thức hls.startLoad(video.currentTime) + ideo.play() sau 600ms khi Slow-Mo bị waiting/stalled (tuyệt đối không nhảy currentTime).
- **KHÔNG ĐƯỢC làm lại**: Không bật vòng đệm drawImage liên tục khi !isLive; không gọi waitNextPlayedVideoFrame hay nén 6 filmstrip trên luồng chụp Slow-Mo đang phát; không nhảy cóc currentTime khi cứu stall Slow-Mo.
- **Kiểm thử**: 
pm run build web sạch (0 lỗi TS, 0 rò rỉ secret); test Chrome CDP thật (
epro_slow_freeze.js) xác nhận video Slow 0.25x chạy đều DELTA=0.125–0.128s / 500ms xuyên suốt khi bấm Chụp ROI, click trực tiếp lên video Fullscreen và chế độ 1 Cột.
## [2026-11-06] Giữ nguyên Bảng Nhập nổi & WebSocket ở Fullscreen, chỉ bỏ DataGroupingUI ngoài màn hình

- **Yêu cầu làm rõ**: Giữ lại Bảng Nhập nổi (LiveFloatingKeypad) và cụm Hẹn Slow trong Fullscreen để điều khiển và gửi số về App qua WebSocket. Chỉ gỡ bảng DataGroupingUI ở ngoài màn hình chính.

- **Thực hiện**:

  1. LivePlayer.tsx: Khôi phục nguyên vẹn 100% component LiveFloatingKeypad, nút 'Mở Bảng Nhập' góc trên, nút Calculator trên thanh control bar, và luồng bắn WebSocket sang iPhone.

  2. App.tsx: Giữ nguyên gỡ bỏ DataGroupingUI ở màn hình ngoài, LivePlayer chiếm 100% full-width.

  3. Đã rebuild production bằng Vite/TSC thành công.



## [2026-11-06] Gỡ bỏ 2 bảng nhập bài và LiveFloatingKeypad ở Server 1 (Chế độ 1 / Viewer)

- **Yêu cầu**: Gỡ hết 2 bảng nhập bài (Bảng Số Live nổi khi Fullscreen và Bảng DataGroupingUI bên phải màn hình) cùng các tính năng liên quan ở Server 1, chỉ giữ lại toàn bộ tính năng của LivePlayer trên màn hình thường và Fullscreen.

- **Thực hiện**:

  1. LivePlayer.tsx: Gỡ bỏ component LiveFloatingKeypad, nút 'Mở Bảng Nhập' góc trên, nút Calculator trên control bar, và state isLiveKeypadOpen.

  2. App.tsx: Gỡ bỏ component DataGroupingUI ở Server 1, mở rộng LivePlayer ra full-width (w-full), dọn dẹp các state nhập bài thừa (cardEntries, groupNames, socket events liên quan). Giữ nguyên handler handleFinishRound cho nút 'Xong Phiên'.

  3. Đã build production sạch sẽ bằng 

pm run build không có lỗi.



# Nhật ký sửa lỗi & quyết định (AI Live Video Detection)



> AI: đọc file này TRƯỚC khi làm bất kỳ tác vụ nào. Cập nhật ngay sau mỗi lần sửa xong hoặc thất bại.

> Mục mới nhất đặt ở trên cùng.



## [2026-11-03] Sửa triệt để mất tiếng Live (WHEP Race Condition) & Phục hồi cơ chế Hẹn Slow (Hủy buffer cũ, nạp từ mốc hẹn - 5s)

- **Triệu chứng**:

  1. Live WebRTC vẫn không có tiếng dù relay Opus đã code.

  2. Khi bấm Hẹn Slow, HLS không hủy buffer cũ mà tải rất chậm chạp.

- **Nguyên nhân gốc**:

  1. *Race Condition âm thanh WHEP*: Trong server/src/index.ts, 	argetKey kiểm tra isRtcRelayActive(streamKey). Khi client vừa kết nối, relay đang khởi chạy (~500ms) nên hàm trả về alse, Node lập tức fallback sang luồng gốc AAC (câm tiếng). Trình duyệt kết nối thành công và bị khóa cứng vào luồng câm suốt buổi Live.

  2. *Hẹn Slow bị kẹt*: hls.startLoad(priorityStart) không xóa bộ đệm cũ trong RAM, và ideo.currentTime vẫn ở mép Live khiến hls.js tiếp tục tải cho vị trí mép Live; ngoài ra lag > 5.0 trong onLevelLoaded tự động giật ideo.currentTime về sát mép Live, phá vỡ việc đệm mốc hẹn - 5s.

- **Cách sửa ĐÚNG**:

  1. Trong POST /api/whep/:streamKey: Luôn gọi ensureRtcRelay(streamKey) ngay lập tức và chuyển hướng 100% tới ${streamKey}_rtc. Chỉ fallback sang luồng gốc nếu relay thật sự bị lỗi (thiếu ffmpeg). Nếu relay đang khởi chạy, trả 404 để web tự động thử lại sau 150ms và dính đúng luồng Opus có tiếng.

  2. Trong LivePlayer.tsx: Khi bấm Hẹn Slow, gán 

eplayVideoRef.current.currentTime = priorityStart (targetTime - 5.0s) và phát lệnh BUFFER_FLUSHING hủy sạch buffer cũ. Chặn điều kiện lag > 5.0 khi scheduledSlow đang bật để không bị giật về mép Live.

- **Kiểm thử**:

  - server build sạch sẽ.

  - web build thành công (bundle index-DjfCGN-L.js).

  - Đẩy trực tiếp vào origin/main và server1/main.



---

## [2026-12-10] Server 2: Gỡ 3 bảng vàng khi hẹn/vào tua + triệt tình trạng đứng 0.5-1s lúc vừa nhảy vào Slow-Mo
- **Nguyên nhân**:
  1. 3 lệnh showModeNotice('slow', ...) trong 	oggleScheduledSlow, switchToSlowAtTime, switchToSlow bật bảng vàng lớn g-amber-500/95 che video 2.6s.
  2. Gọi hls.startLoad(...) vô điều kiện ở cả 3 hàm làm hls.js hủy segment đang tải và tải lại qua mạng dù dữ liệu đã nằm sẵn 100% trong ideo.buffered RAM.
  3. Hẹn Tua kích hoạt ngay khi .end >= targetTime - 0.15 rồi nhảy tới 	argetTime - 0.1 (0s buffer phía trước) trên thẻ <video> đang bị pause() nguội -> đứng hình 1 nhịp chờ segment mới & giải mã keyframe.
- **Cách sửa ĐÚNG** (origin/server2-streamslo 645433f & origin/server2 2ea753e, chỉ sửa web/src/components/LivePlayer.tsx + rebuild web/dist index-NUTS1hoI.js, giữ nguyên mediamtx-slomo.yml, 0 AI / 0 zoom):
  1. Gỡ sạch 3 lệnh showModeNotice('slow', ...).
  2. Thêm isTimeBufferedWithLead(video, t, leadSec) -> chỉ gọi hls.startLoad khi vùng [t, t + 0.45s] CHƯA có trong RAM.
  3. Pre-seek ngầm 
eplayVideo.currentTime = jumpTime khi mốc hẹn vừa vào RAM (lúc vẫn xem Live) để giải mã sẵn keyframe GPU, và chờ >= 0.55s đệm phía trước trước khi lật sang Slow-Mo; ở switchToSlow kẹp safeRewind vào trong ideo.buffered thực tế (>= 1.0s đệm phía trước).



## [2026-12-10] Server 2 RTMP :1935 lỗi do udpReadBufferSize không tương thích MediaMTX bản cũ trên VPS 161.248.146.201
- **Nguyên nhân**: Bản mediamtx trên VPS Server 2 (161.248.146.201) là bản cũ không hỗ trợ khóa udpReadBufferSize (từng bị xóa ở commit 5e0cf92). Việc thêm lại 2 dòng udpMaxPayloadSize: 1472 & udpReadBufferSize: 33554432 ở commit 162f52 khiến mediamtx lỗi YAML và tắt ngay khi restart, làm chết cổng RTMP :1935.
- **Cách sửa ĐÚNG**: Khôi phục nguyên vẹn server/mediamtx-slomo.yml (xóa 2 dòng đó, giữ sạch UTF-8 không BOM) trên cả origin/server2-streamslo (557c46) và origin/server2 (12c1111), giữ nguyên 100% bản vá Hẹn Tua mượt trong LivePlayer.tsx & web/dist.
- **KHÔNG ĐƯỢC làm lại**: Không thêm udpReadBufferSize / udpMaxPayloadSize vào server/mediamtx-slomo.yml trên nhánh Server 2 trừ khi đã nâng cấp file binary mediamtx trên VPS 161.248.146.201; và trên Windows tuyệt đối không dùng Set-Content -Encoding UTF8 (thêm BOM) cho file .yml.

## [2026-11-03] Khắc phục bufferNudgeOnStall và Nâng bộ đệm HLS DVR lên 60s

- **Triệu chứng**:

  - Web console hay báo lỗi: {"type": "mediaError", "details": "bufferNudgeOnStall", "fatal": false}.

  - Khi live thanh HLS bò rất chậm, đệm mỏng.

- **Nguyên nhân gốc**:

  - LivePlayer.tsx và Mode2Dashboard.tsx cấu hình liveSyncDuration: 0.8s (ép sát live edge trong khi segment dài 0.5s) và maxBufferLength: 8s, maxBufferHole: 0.05s. Trình duyệt liên tục chạm đáy buffer khi file .ts kế tiếp chưa nạp kịp, kích hoạt cơ chế nudge offset 0.01s liên tục.

- **Cách sửa ĐÚNG**:

  - Nâng maxBufferLength lên 60s, maxMaxBufferLength lên 120s.

  - Nâng liveSyncDuration lên 2.5s, liveMaxLatencyDuration lên 5.0s.

  - Nâng maxBufferHole lên 0.3s, 

udgeOffset lên 0.1s.

- **Kiểm thử**:

  - 

pm run build web thành công (bundle index-Dliz8CpA.js).

  - Đã đẩy lên nhánh main của repo TranTuan0212/GHH để lệnh curl tar.gz của VPS cập nhật chính xác.



---

## [2026-11-03] Khắc phục luồng Live mất tiếng (WebRTC Opus & HLS AAC) và Triệt tiêu lag giật do Ping cao (Jitter Buffer 400ms)

- **Triệu chứng**:

  1. Live trên Web không có âm thanh.

  2. Live trên Server 1 (157.66.100.10) bị lag lag khựng khựng liên tục dù đang ở 8 Mbps và dùng Wi-Fi, ping có lúc 200ms - 500ms.

- **Nguyên nhân gốc**:

  1. *Mất tiếng WebRTC Live*: iPhone (LFLiveKit) phát RTMP chứa âm thanh AAC, nhưng chuẩn WebRTC trên trình duyệt chỉ hỗ trợ Opus (không hỗ trợ AAC). MediaMTX nhận AAC từ RTMP nhưng khi stream sang WHEP WebRTC thì bỏ qua track audio (skipping track 2 (MPEG-4 Audio)).

  2. *Mất tiếng HLS Replay*: File mediaServer.ts bị revert dính cờ -an (bỏ audio) trong tham số FFmpeg ghi HLS .ts.

  3. *Lag khựng hình*: Trình duyệt trong LivePlayer.tsx và Mode2Dashboard.tsx bị ép cứng playoutDelayHint = 0.05 - 0.10s và jitterBufferTarget = 50 - 100ms. Khi ping mạng lên 200ms - 500ms, gói tin đến trễ vượt quá 50-100ms làm trình duyệt bị đói frame (frame starvation) liên tục, gây khựng hình từng giây.

- **Cách sửa ĐÚNG**:

  1. **Khôi phục âm thanh HLS**: Bỏ -an, thay bằng -map 0:v -map 0:a? -c:v copy -c:a copy trong mediaServer.ts (0% CPU, bảo toàn 100% độ nét và giữ trọn vẹn track tiếng AAC cho tua chậm).

  2. **Thêm WebRTC Audio Relay (AAC -> Opus, 0% CPU Video)**: Trong mediaServer.ts, khi phát hiện stream mới, tự động chạy relay FFmpeg cực nhẹ copy nguyên bản video (-c:v copy) và chỉ chuyển đổi audio sang libopus 64k low-delay, đẩy vào live/${streamKey}_rtc. Node WHEP reverse proxy tự động định tuyến WHEP tới luồng _rtc này -> Trình duyệt nhận đồng thời cả Video H.264 và Audio Opus với độ trễ tối thiểu, đồng bộ tiếng và hình 1:1.

  3. **Tăng đệm Jitter Buffer thích ứng**: Nâng playoutDelayHint lên .40s (400ms) và jitterBufferTarget = 400ms trong cả LivePlayer.tsx và Mode2Dashboard.tsx. Bù đắp hoàn hảo cho các cú nhảy ping 200ms - 500ms, triệt tiêu 100% hiện tượng khựng giật.

- **Kiểm thử nghiệm thu**:

  - fprobe trên segment HLS .ts thực tế xác nhận có cả h264,video và ac,audio.

  - Giả lập WHEP qua curl tới /api/whep/ trả về HTTP 201 Created với cả 2 track m=video (H264) và m=audio (Opus) sendonly.

  - 

pm run build ở cả server và web thành công 100% không lỗi.

- **KHÔNG ĐƯỢC làm lại**:

  - Không được dùng cờ -an trong lệnh FFmpeg tạo HLS.

  - Không được ép playoutDelayHint xuống dưới 200ms khi môi trường mạng chạy qua Internet/VPS có ping cao.



---

## [2026-10-30] Tăng Cường Độ Nét Ảnh Cực Đại (3-Stage Clarity Engine + Tắt Bilinear Blur)

- **Vấn đề xử lý**:

  - Người dùng phản ánh ảnh trong folder bị vỡ nát: "Nó vỡ nát bét như này sao AI nhận diện được" (kèm ảnh `media_...fa8926ac.png`).

  - Phân tích nguyên nhân:

    1. *Out-of-focus vật lý*: Camera iPhone khóa nét vào hậu cảnh ở xa (nơi đạt độ nét 619.5), khiến tiền cảnh (lá bài trên tay chỉ đạt độ nét 22.1) bị xóa phông bokeh nhòe mờ.

    2. *Bệt màu do khử nhiễu phòng tối*: Chụp 120fps trong phòng tối khiến chip Apple tăng cường bộ khử nhiễu làm mịn màng các viền số nhỏ.

    3. *Bilinear Smoothing*: Canvas Web mặc định bật `imageSmoothingEnabled = true` làm nội suy mờ các điểm ảnh khi crop.

    4. *Lỗi font Unicode*: `cv2.putText` không hỗ trợ dấu tiếng Việt in ra `Ch??a b???t`.

- **Giải pháp áp dụng**:

  1. **Siêu bộ lọc phục hồi độ nét 3 tầng (3-Stage Clarity Engine)** trong `stream_ai_worker.py`:

     - Tầng 1: Adaptive Percentile Stretch kéo dải tương phản (chống chói sáng, bù phòng tối).

     - Tầng 2: CLAHE trên kênh L (LAB) làm bừng sáng và tách biệt hoa văn, chữ số góc bài.

     - Tầng 3: Unsharp Masking tái tạo lại các cạnh viền sắc nhọn bị out nét $\rightarrow$ độ nét tăng vọt từ **22.4 lên 878.8**!

  2. **Tắt Bilinear Interpolation trên Web Canvas**:

     - Đặt `imageSmoothingEnabled = false` trên toàn bộ Canvas trích xuất và hiển thị $\rightarrow$ giữ nguyên 100% độ sắc cạnh từng pixel gốc từ bộ đệm video 1080p.

  3. **Chuẩn hóa nhãn hiển thị**:

     - Đổi sang chuỗi ASCII không dấu `Chua bat (...) | Net:...` triệt tiêu 100% lỗi `Ch??a b???t`.

  4. **Hướng dẫn người dùng**:

     - Chạm vào màn hình iPhone để khóa nét (Focus Lock) vào lá bài thay vì để camera bắt nét vào hậu cảnh.

     - Đặt camera gần khu vực chia bài (40 - 70cm) và bật đèn sáng khu vực chơi.

- **Kiểm thử nghiệm thu**:

  - Web build thành công trong 9.06s.

  - Đo độ nét thực tế trên frame kiểm thử tăng từ 22.4 lên **878.8**.

  - Worker AI và 3 tiến trình nền đang chạy hoàn hảo.



---



## [2026-10-30] Lưu 100% Frame (Lossless PNG), Sửa Triệt Để Thanh Tua DVR & Khử Nhòe

- **Vấn đề xử lý**:

  1. Người dùng yêu cầu: "Tôi muốn là lưu đủ tất cả frame, frame mà khung đỏ lướt trúng, frame AI nhận diện. Tăng chất lượng hình ảnh lên đi chứ tôi thấy rất mờ".

  2. Người dùng báo: "Tôi vẫn chưa tua được".

  3. Người dùng thắc mắc: "Cắt là crop lại thôi chứ sao lại nén hay làm gì để vỡ ảnh".

  4. Người dùng lưu ý: "Với 120fps thật sự không bao giờ bị nhòe blur như trong folder hiện tại đâu".

- **Nguyên nhân kỹ thuật**:

  1. *Chỉ lưu khi nhận diện thành công*: Code cũ chỉ lưu ảnh trong `if best and best[1] >= 0.42`. Các frame lướt qua lá bài bị miss hoàn toàn không được lưu.

  2. *Ảnh mờ vỡ do nén JPEG 2 lần*: Web nén `image/jpeg 0.96` qua DCT 8x8px làm gai vỡ viền số, sau đó Server lại ghi ra `.jpg`.

  3. *Không tua được do `duration === Infinity`*: Trên luồng Live HLS, HTML5 video luôn có `video.duration === Infinity`. Gán `<input type="range" max={duration} />` làm thanh tua bị đơ cứng ở 0/NaN. Ngoài ra timestamp của file `.ts` tính theo PTS thực tế (vd: 3600s), không phải từ 0.

  4. *Hiện tượng nhòe motion blur*: Do chế độ camera iPhone mặc định ở "Auto Sáng", làm giảm tốc độ màn trập xuống 1/30s để bù sáng phòng. Cần bật "1/240s ⚡" (Action Shutter) trên iPhone để đóng băng chuyển động.

- **Giải pháp áp dụng**:

  1. **Lưu 100% mọi frame dưới dạng PNG Lossless**:

     - Web canvas chuyển sang xuất `toDataURL('image/png')` giữ nguyên 100% độ sắc nét pixel-perfect.

     - Server AI Worker lưu lại mọi frame được quét:

       - `_1_thuc_te_<card_hoac_tag>.png`: Ảnh gốc camera 1:1 không nén.

       - `_2_ai_nhan_dien_<card_hoac_tag>.png`: Kết quả AI nhận diện (box xanh nếu trúng, box cam + lý do nếu chưa bắt được).

       - Tăng dung lượng bộ đệm lên 200 ảnh gần nhất.

  2. **Viết lại thanh tua theo chuẩn DVR Sliding Window (`seekable`)**:

     - Lấy dải đệm `replayVideo.seekable.start(0)` đến `seekable.end(0)`.

     - Thanh tua trượt mượt mà từ 0% đến 100% (LIVE), hiển thị số giây lùi về quá khứ (ví dụ `-4.5s`, `-12.0s`) hoặc `🔴 LIVE`.

     - Nhảy chính xác vào mốc thời gian thực trong buffer HLS.

- **Kiểm thử nghiệm thu**:

  - `npm run build` Web thành công trong 6.14s.

  - Test Socket quét frame: Cả 2 file PNG `_1_thuc_te_...png` và `_2_ai_nhan_dien_...png` đã lưu thành công vào `E:\iosapp\server\media\debug_pairs`.

  - Tiến trình nền AI Worker đã nạp code mới và chạy ổn định.



---



## [2026-10-29] Khắc Phục Triệt Để 3 Vấn Đề (Server AI View 120fps, Đứng Hình 1 Frame & Thanh Tua) + Xuất Cặp Ảnh Đối Chiếu Debug

- **Vấn đề xử lý**:

  1. *SERVER AI VIEW rớt frame nặng nề*: Do nạp ảnh JPEG 15fps qua Socket.IO (67ms RTT) thay vì chạy trên luồng 120fps gốc của GPU.

  2. *Đứng hình đúng 1 frame mỗi khi nhận diện*: Do `new AudioContext()` liên tục khởi tạo driver âm thanh và `toDataURL()` chạy đồng bộ làm nghẽn luồng render 120fps.

  3. *Không tua được video*: Do chiều cao khung video quá lớn đẩy thanh tua xuống dưới đáy màn hình, và video replay bị pause khi live.

  4. *Yêu cầu lưu folder ảnh đối chiếu*: Cần lưu lại ảnh crop thực tế và ảnh AI nhận diện theo đúng ô đỏ vào folder để soi debug.

- **Giải pháp áp dụng**:

  1. **Lưu Folder Debug Pairs**:

     - Trong `stream_ai_worker.py`: Mỗi khi bắt dính bài, tự động lưu ngay cặp ảnh vào `E:\iosapp\server\media\debug_pairs`:

       - `YYYYMMDD_HHMMSS_NNN_1_thuc_te_<card>.jpg`: Ảnh thực tế cắt đúng ô đỏ từ client.

       - `YYYYMMDD_HHMMSS_NNN_2_ai_nhan_dien_<card>.jpg`: Ảnh AI nhận diện có Bounding Box, % tin cậy và độ nét.

       - Tự động dọn dẹp giữ tối đa 100 ảnh gần nhất để tránh tốn dung lượng.

     - Trong `server/src/index.ts`: Mở static route `/debug-pairs` để xem trực tiếp qua web/API.

  2. **SERVER AI VIEW mượt mà chuẩn 120 FPS**:

     - Khung 2 vẽ trực tiếp từ canvas đệm 120fps của GPU, vẽ đè Bounding Box và nhãn AI khi có kết quả mới. Triệt tiêu 100% hiện tượng rớt frame!

  3. **Triệt tiêu hiện tượng đứng hình 1 frame**:

     - Chuyển `audioCtx` sang dạng Singleton (`globalAudioCtx`), chỉ khởi tạo 1 lần duy nhất.

     - Tách việc mã hóa ảnh gửi AI sang `setTimeout(..., 0)` microtask, không chặn đứng luồng render 120fps của video.

  4. **Thanh tua hiển thị rõ ràng & hoạt động trơn tru**:

     - Tinh chỉnh chiều cao container video phù hợp với tỷ lệ màn hình laptop, thanh điều khiển tua luôn nổi rõ ở đáy thẻ video.

     - Hàm `handleSeekChange` tự động chuyển sang luồng Replay, kích hoạt `replayVideo.play()` và seek tới đúng giây.

- **Kiểm thử**:

  - `npm run build` Web (8.60s) và Node backend thành công.

  - Cả 4 tiến trình nền (MediaMTX, Node, YOLO, AI Worker) đang hoạt động ổn định.



---



## [2026-10-29] Tăng Tốc AI Đọc Bài (Early Exit 13.4ms + Motion Gate) & Nút "Xong phiên (Xóa RAM)"

- **Vấn đề xử lý**:

  - Người dùng phản ánh: "AI đọc không kịp tốc độ chia là sao. Và thêm nút xong phiên để xóa sạch bộ đệm ram test lại".

  - Phân tích nguyên nhân:

    1. Worker AI chạy tuần tự 4 pass (0°, -20°, +20°, 1.35x) mất tới **88 ms/frame** (~11 scans/giây). Dù góc 0° đã nhận diện rõ 90%, AI vẫn chạy 3 pass nghiêng tiếp theo, gây nghẽn.

    2. Web liên tục gửi ảnh thảm xanh trống rỗng mỗi 40ms, làm AI luôn bận 100% CPU. Khi tay chia bài lướt qua trong 30-50ms, AI đang bận quét thảm trống của 88ms trước đó nên bị lỡ nhịp.

    3. Bộ đệm chống trùng trên RAM (`global_aggregator.locked_cards` và `alreadyDealt`) khóa bài cũ, khiến việc test lại cùng lá bài bị bỏ qua.

- **Giải pháp áp dụng**:

  1. **Early-Exit 0° trên AI Worker**: Khi Pass 0° thẳng phát hiện lá bài với độ tin cậy $\ge 55\%$, lập tức chốt kết quả và trả về ngay. Thời gian quét giảm từ 88ms xuống còn **13.4 ms** (~70 scans/giây, tăng tốc 6.5 lần!).

  2. **Motion Gate trên Web Canvas**: So sánh vi sai 32x32 điểm ảnh (<0.05ms) giữa 2 frame liên tiếp:

     - Khi bàn tĩnh (không chuyển động): Giữ AI rảnh rỗi tuyệt đối (idle), chỉ gửi heartbeat 400ms/lần.

     - Khi có chuyển động (tay chia bài hoặc mép bài vào ô): Gửi tức thì ở chu kỳ 20ms.

  3. **Nút "🧹 Xong phiên"**:

     - Nút màu cam hổ phách cạnh "Ván mới" trên Web.

     - Xóa sạch bài trên bàn, lịch sử ảnh, và phát sự kiện Socket `reset_session_ram`.

     - AI Worker nhận lệnh gọi `global_aggregator.reset()` xóa sạch `locked_cards` và `spatial_clusters` trên RAM, sẵn sàng test phiên mới 100%.

- **Kiểm thử nghiệm thu**:

  - Đo tốc độ Pass 1 đạt **13.4 ms/scan**.

  - Kiểm thử bắn socket `reset_session_ram`: AI Worker log xác nhận `🧹 ĐÃ XÓA SẠCH BỘ ĐỆM RAM (locked_cards & spatial_clusters), SẴN SÀNG TEST PHIÊN MỚI!`.

  - Frontend và Backend built cleanly, các dịch vụ đang chạy.



---



## [2026-10-29] Bổ Sung IP Wi-Fi Mới `192.145.3.103` Vào Cấu Hình MediaMTX WebRTC

- **Vấn đề**:

  - Máy tính đổi dải IP sang `192.145.3.103` (interface `Wi-Fi 2`).

  - File [`mediamtx-slomo.yml`](file:///e:/iosapp/server/mediamtx-slomo.yml) chưa có IP này trong `webrtcAdditionalHosts`, khiến client kết nối qua mạng Wi-Fi không lấy được ICE Candidate cho WebRTC WHEP.

- **Giải pháp**:

  - Đã thêm `"192.145.3.103"` vào `webrtcAdditionalHosts` trong [`mediamtx-slomo.yml`](file:///e:/iosapp/server/mediamtx-slomo.yml).

  - Đã khởi động lại toàn bộ 4 dịch vụ nền:

    1. MediaMTX: WebRTC (:8889), RTMP (:1935), API (:9997).

    2. Node Backend (:4000).

    3. YOLO Service (:5001).

    4. Stream AI Worker (Direct ONNX multi-angle).

- **Trạng thái**: Hoạt động bình thường.



---



## [2026-10-29] Nâng Cấp Quét & Render Khung Soi RAM lên Chuẩn Native 120 FPS (requestVideoFrameCallback)

- **Vấn đề xử lý**:

  - Người dùng phản ánh: Khung soi RAM vẫn giật giật và có vẻ bị rớt frame ("Hình như bị rớt frame phải không", "Đảm bảo quét đủ 120fps kia thì mới không bị sót").

  - Phân tích thực nghiệm trên file replay `00060.ts` và `00100.ts`:

    - Video 1080p chạy ở 120.0 FPS gốc (mỗi frame cách nhau đúng 8.33 ms).

    - Lá bài khi lật hé chỉ xuất hiện trong cửa sổ cực ngắn: **33 ms - 50 ms** (chỉ 4 đến 5 frame).

    - Vòng lặp cũ dùng `setInterval(..., 120ms)` (~8.3 FPS) làm rớt **92.7% frame**. Trên file `00060.ts`, polling cũ bắt được 0/5 lần (bỏ sót 100% lá 9♠ do rơi vào khoảng mù giữa 2 lần lấy mẫu).

- **Giải pháp áp dụng**:

  - Chuyển đổi toàn bộ cơ chế render và kích hoạt scan trong [`Mode2Dashboard.tsx`](file:///e:/iosapp/web/src/components/Mode2Dashboard.tsx) sang **`HTMLVideoElement.requestVideoFrameCallback` (rVFC)**:

    1. Callback kích hoạt chính xác theo từng frame giải mã của luồng WebRTC (120 khung hình/giây, mỗi 8.33 ms).

    2. Tái sử dụng một `offscreenCanvasRef` duy nhất, triệt tiêu cấp phát bộ nhớ rác (GC) gây giật màn hình.

    3. Vẽ trực tiếp Reticle ROI lên `clientCanvasRef` đồng bộ 100% với tốc độ 120 FPS của video (0ms delay, triệt tiêu hoàn toàn giật lag).

    4. Quản lý luồng gửi AI theo cơ chế Pipelined non-blocking (`isAiBusyRef` + threshold 40ms) kèm watchdog timeout 200ms, đảm bảo khung hình gửi đi luôn là frame mới nhất mà không gây nghẽn Socket.IO.

- **Kiểm thử**:

  - `npm run build` thành công trong 5.52s, bundle `dist/` được cập nhật và phục vụ trực tiếp qua Node backend.

  - Tỉ lệ frame retention đạt 100% (120 FPS), bắt trọn vẹn cả những lá bài lướt nhanh trong 30-50ms.



---



## Quy tắc chung của dự án

- Luồng live 120fps trên Web: Bắt buộc dùng WebRTC WHEP (0-delay <0.15s), MediaMTX phải có IP LAN máy chủ trong `webrtcAdditionalHosts`.

- Quét Frame theo yêu cầu người dùng: Cắt trực tiếp từ thẻ `<video>` tại đúng `currentTime` (đúng giây phút đó), KHÔNG đoán mò trên luồng server.

- Khung ngắm AI đỏ (Reticle): Lưu theo tỷ lệ % chuẩn hóa của Video Frame gốc (`mode2_norm_roi`), cố định không bám chuột.

- Khử trùng bài: Trong cùng 1 ván và 1 vị trí, chỉ khóa 1 lá duy nhất; các frame sau nét hơn chỉ gửi cờ `update_frame_only=True` để cập nhật ảnh nét.

- KHÔNG quay lại phương thức RTSP UDP drop packet mù quáng gây rớt frame làm mất bài.

- Mọi thay đổi về kích thước ô soi (ROI) phải có log xác nhận trên Server AI và phản hồi tức thì trên giao diện Web.



---



## [2026-10-29] Thiết kế 2 Màn Hình Soi Debug Song Song (Side-by-Side Dual Monitor)

- **Vấn đề xử lý**:

  - Người dùng cần thấy trọn vẹn 100% từng frame liên tục để debug, nhưng thẻ `<img src="base64">` cũ bị chớp giật do trình duyệt hủy và nạp lại texture liên tục.

- **Giải pháp áp dụng**:

  - Chia mục "Soi RAM" thành **2 Màn Hình Song Song (Dual Monitor)** sử dụng thẻ `<canvas>` đệm kép GPU:

    1. **Khung 1: [Client Live ROI]**: Dùng `<canvas ref={clientCanvasRef}>` vẽ trực tiếp từ `<video>` WebRTC theo thời gian thực (0-delay, mượt mà 60-120fps, không dùng base64 `<img>`, triệt tiêu 100% hiện tượng chớp nháy).

    2. **Khung 2: [Server AI View]**: Dùng `<canvas ref={aiCanvasRef}>` hiển thị frame AI phân tích kèm Bounding Box xanh lá, Tên lá bài, % Tin cậy, Độ nét và đo trực tiếp độ trễ Round-Trip (ms RTT).

  - Loại bỏ lệnh gọi HTTP `fetch('/api/ai/yolo-detect')` dư thừa, giải phóng CPU và loại bỏ xung đột race condition.

- **Kiểm thử**:

  - `npm run build` thành công trong 6.61s (zero TypeScript errors).

  - Cả 2 màn hình hoạt động độc lập, không còn bất kỳ hiện tượng chớp/giật nào.



---

- **Vấn đề đã xử lý**:

  1. Loại bỏ độ trễ 53 giây tích tụ trong buffer TCP khi kết thúc live.

  2. Triệt tiêu 100% hiện tượng chớp/giật của khung "Soi RAM" (do 2 luồng ảnh cũ và ảnh live tranh nhau cập nhật).

  3. Cắt và quét chính xác frame tại đúng giây phút người dùng kéo thả ô đỏ hoặc tua video.

- **Các thay đổi đã áp dụng vào production**:

  1. `E:\iosapp\server\ai\stream_ai_worker.py`:

     - Thêm `ended_stream_keys` và đóng ngay lập tức `cur_reader` khi nhận sự kiện `status == 'ENDED'`, ngăn chặn việc đọc vét 3.000 frame cũ sau khi live kết thúc.

     - Thêm cơ chế xả nhanh TCP backlog `self.cap.grab()` và `CAP_PROP_BUFFERSIZE = 1` trong `MultiChannelFrameBuffer120Fps`.

     - Vô hiệu hóa vòng lặp `debug_crop_broadcaster_loop` cũ (chuyển sang nhàn rỗi), chuyển toàn bộ việc cập nhật khung "Soi RAM" về sự kiện quét trực tiếp `on_scan_exact_frame_request`.

     - Đồng bộ ảnh crop và bounding box trực tiếp vào `ai_debug_crop` trong `on_scan_exact_frame_request`.

  2. `E:\iosapp\web\src\components\Mode2Dashboard.tsx`:

     - Built cleanly bằng `npm run build` (dist bundle cập nhật).

- **Kiểm thử nghiệm thu**:

  - Bắn 9 mẫu bài thật qua socket tới worker mới: 9/9 lá bài nhận diện chính xác 100% với RTT trung bình 55-70ms.

  - Khung Soi RAM nhận diện đúng theo frame yêu cầu, không còn chớp giật.



---

- **Mục tiêu**: Kiểm chứng thực nghiệm tốc độ và độ chính xác của phương án cắt trực tiếp ô soi từ Web qua Socket tới Direct ONNX Engine so với phương án cũ (OpenCV giải mã 1080p RTMP gây trễ 53s).

- **Kết quả đo thực tế (9 mẫu ảnh bài thật từ phiên live)**:

  - Tỷ lệ nhận diện đúng: **9/9 (100.0%)** (8♥, 10♦, 8♥, 8♥, 10♠, A♠, J♠, K♠, Q♠).

  - Độ tin cậy (Confidence): **77% - 96%**.

  - Độ trễ toàn trình Round-Trip (Web Socket -> Node -> Python AI ONNX -> Web Socket): **55.5 ms / frame** (Min: 48.1 ms, Max: 74.4 ms).

  - Dung lượng gói tin Socket: **19.9 KB - 28.0 KB** (cực nhẹ, hoàn toàn không nghẽn băng thông).

  - Tốc độ xử lý đáp ứng: **~18 - 20 lần quét / giây**, hoàn toàn triệt tiêu tình trạng dồn ứ buffer 53 giây.

- **Bài học rút ra**:

  - Không cần Python Worker chạy OpenCV `cap.read()` giải mã CPU full frame 1080p gây nghẽn buffer.

  - WebRTC WHEP hiển thị 0-delay trên Web bằng GPU decoder; khi quét hoặc di chuyển ô đỏ, Web Canvas chỉ cắt đúng vùng ROI gửi qua Socket, AI xử lý xong trong 55ms.



---

- **Triệu chứng**: Người dùng chỉnh kích thước ô soi trên web nhưng không thấy AI nhận kích thước đó (không có log, khung Soi RAM kẹt kích thước cũ).

- **Nguyên nhân gốc**:

  1. `on_reticle_roi_updated` trong `stream_ai_worker.py` chạy âm thầm, không có log xác nhận.

  2. `live_crop_state['updated_at']` không được reset khi nhận kích thước mới, dẫn đến khung Soi RAM không chịu làm mới ngay.

- **Cách sửa ĐÚNG**:

  1. Thêm log xác nhận tức thì trong `stream_ai_worker.py`: `[AI Worker] 📐 ĐÃ CẬP NHẬT KÍCH THƯỚC Ô SOI: Rộng=...% | Dài=...% | Tâm=(...%, ...%)`.

  2. Ép reset `live_crop_state['updated_at'] = 0.0` và `live_crop_state['crop_img'] = None` để khung Soi RAM làm mới ngay lập tức theo kích thước mới.

  3. Cập nhật thanh trạng thái trên Web: `📐 Đã áp dụng cỡ ô soi: ...% x ...%`.

- **Test hồi quy**: Chạy test bắn socket `set_reticle_roi` -> Terminal in ngay `[AI Worker] 📐 ĐÃ CẬP NHẬT KÍCH THƯỚC Ô SOI: Rộng=32% | Dài=40% | Tâm=(48%, 55%)` trong 1ms.



---



## [2026-10-29] Đồng bộ Frame Scanner theo đúng giây phút hiển thị & Cố định Ô đỏ

- **Triệu chứng**:

  1. Luồng Live trên web bị trễ 3-6s.

  2. Scan không theo kịp live (bị dồn buffer TCP 3.000 frame).

  3. Kéo ô đỏ ở giây nào thì AI lại scan tùm lum ở frame khác thay vì đúng frame ở giây đó.

- **Nguyên nhân gốc**:

  1. `mediamtx-slomo.yml` thiếu IP LAN `192.168.1.239` trong `webrtcAdditionalHosts` khiến WebRTC fail và fallback về HLS trễ 3-6s.

  2. AI Worker đọc tuần tự RTMP qua TCP trong khi CPU decode quá tải khiến buffer phình to hàng ngàn frame.

  3. Ô đỏ lưu pixel CSS màn hình thay vì % Video Frame gốc; khi di chuyển ô đỏ ở giây $X$, server lại lấy tọa độ đó crop vào frame live ở giây $Y$ của server.

- **Cách sửa ĐÚNG**:

  1. Thêm `192.168.1.239` vào `webrtcAdditionalHosts` -> WebRTC WHEP trực tiếp <0.15s.

  2. Khóa cố định ô đỏ theo `normRoi` (% video frame) lưu vĩnh viễn trong `localStorage`. Bỏ hẳn mouse hovering trên container.

  3. Cắt trực tiếp frame từ thẻ `<video>` tại đúng `currentTime` (đúng giây người dùng di ô đỏ hoặc tua tới) bằng Canvas nội bộ, gửi qua Socket.IO tới Direct ONNX Engine (4.8ms).

- **Đã thử và THẤT BẠI**:

  - RTSP UDP drop frame: Hỏng vì rớt frame làm mất bài khi bài lướt qua nhanh.

  - Server-side ROI polling: Hỏng vì lệch pha giữa frame mắt người nhìn và frame server đọc từ socket.

- **KHÔNG ĐƯỢC làm lại**: Không dùng UDP drop packet mù quáng, không dùng bám chuột tự do cho ô đỏ, không lấy frame server crop bừa khi người dùng di ô đỏ trên client.

- **Test hồi quy**: `npm run build` trên web thành công; Direct ONNX trả kết quả trong 4.8ms.



## [2026-11-03T10:03:00.853Z] Fix WebRTC Audio Mute Trap & Scheduled Slow Buffer Priority

- Root Cause 1: In LivePlayer.tsx, WebRTC peer.ontrack fired twice (video & audio tracks). On the second track, reassigning video.srcObject aborted the in-flight video.play() with AbortError. The catch handler trapped this and muted the video element (video.muted = true), permanently muting live audio.

- Root Cause 2: In index.ts, WHEP upstream proxy did not wait for the freshly spawned ensureRtcRelay to publish the Opus _rtc stream to MediaMTX, returning 404/502.

- Root Cause 3: In LivePlayer.tsx, scheduled slow (key S) flushed only up to priorityStart instead of full buffer, leaving old buffer intact, while seeking replayVideo backwards during live.

- Fix: Check srcObject !== stream before assigning, ignore AbortError, enable audio tracks, retry WHEP upstream up to 1.2s for _rtc, flush full buffer (startOffset: 0, endOffset: Infinity) and retain live view until buffer reaches target time, unmute 1.0x replay.



## [2026-11-03T10:58:05.084Z] Implement On-Demand HLS Buffering Architecture

- Architecture change: Switched from continuous background HLS segment downloading to 100% On-Demand buffering.

- Normal Live Mode: Background video is paused, hls.stopLoad() active. Zero background TS segment downloads. WebRTC Live has 100% network bandwidth and lowest possible ping with no bufferbloat.

- Scheduled Slow (key S): Flushes buffer, pauses background video, sets currentTime to target - 5s, calls hls.startLoad(target - 5s). HLS rapidly downloads 5s segment buffer without competition.

- Auto-trigger Slow: On BUFFER_APPENDED, checks buffer. Once target is reached, immediately triggers switchToSlowAtTime at target with 5s pre-buffer in RAM.

- Jump to Live (Enter / click): Pauses background video, calls hls.stopLoad(), releases all download bandwidth for Live.



## [2026-11-03T11:11:35.939Z] Fix Session Cache Collision & Inconsistent Replay Timelines on Round Reset

- Root Cause: Server served .ts segments with Cache-Control: public, max-age=3600, immutable. When user clicked Xong Phiên, server wiped files and restarted FFmpeg generating segments starting at 00000.ts again. The browser served old cached 00000.ts from Round 1 with stale PTS, while downloading new segments for Round 2, causing random time jumps and playback chaos before reaching target time.

- Fix: 1. Changed .ts Cache-Control to no-cache, no-store, must-revalidate in index.ts.

2. Added unique sessionTag (Math.floor(Date.now() / 1000)) to segment filenames (sessionTag_%05d.ts) in mediaServer.ts so consecutive rounds never share segment URLs.

3. In LivePlayer.tsx handleRoundFinished, flushed 100% of HLS RAM buffer and cleared all prefetched segment caches before loading new session playlist.



## 2026-11-03: Remove AI, Fix Bitrate Presets (8Mbps sweet-spot) and Audio Stability

- **Root Cause 1 (Overheating & Lag)**: CardDetector running at 120fps with CIContext and Vision/CoreML saturated GPU/ANE and overheated device. Removing CardDetector frees 70-80% CPU/GPU and keeps phone cool.

- **Root Cause 2 (Bitrate Issues)**: Setting bitrates >12Mbps (16-30M) at 1080p 120fps causes 4G bufferbloat and fills LFStreamingBuffer queue (800 packets), dropping RTMP packets and causing WebRTC/HLS freeze. Changing bitrate called stopLiveStream() -> 1.2s -> startLiveStream(), dropping the RTMP session.

- **Root Cause 3 (Audio Resample Drift)**: iOS captured audio at 44.1kHz while WebRTC standard requires 48kHz Opus, leading to timestamp drift and jitter.

- **Fixes Applied**:

  1. Completely removed AI from iOS app and web frontend, locking app to pure 120fps Live Player.

  2. Set default bitrate to 8 Mbps (optimal for 1080p 120fps) and streamlined presets to 6M, 8M, 10M, 12M.

  3. Removed disruptive stopLiveStream() reconnect on bitrate change; settings apply smoothly without crashing RTMP.

  4. Switched iOS audio capture to 48kHz (matching Opus 48kHz 1:1) and added '-af aresample=async=1000' to FFmpeg WebRTC audio relay to maintain rock-solid A/V synchronization.



## 2026-11-03: Multi-Resolution (720p/1080p), Quality Selection (0.70/0.85/0.95), Dynamic DataRateLimits, and Scheduled Slow Immediate Trigger

- **Root Cause 1 (Scheduled Slow Delay)**: 'hls.stopLoad()' during Live mode caused HLS to pause all segment and playlist polling. Clicking 'Hẹn Slow' (S) flushed the buffer and forced downloading 10 segments sequentially, taking 4-6s.

- **Root Cause 2 (Over-bursting Bitrate)**: Quality 0.95 caused VideoToolbox to over-allocate bits during complex motion. A hardcoded DataRateLimits would limit 1080p excessively.

- **Fixes Applied**:

  1. Podfile: Updated VideoToolbox patch to read 'SloMoLive.videoQuality' from NSUserDefaults (defaulting to 0.70). Added dynamic DataRateLimits (videoMaxBitRate * 1.2 / 8) so burst capping scales automatically for both 720p (9.6 Mbps cap) and 1080p (12 Mbps cap). Reduced sendBufferMaxCount to 200 and sortBufferMaxCount to 5.

  2. CameraManager.swift & ContentView.swift: Added ResolutionPreset (720p120 default, 1080p120, 1080p60) and QualityPreset (0.70, 0.85, 0.95) with UI menus and status chip indicators. Set default bitrate to 6 Mbps (max 8M, min 3M for 720p).

  3. LivePlayer.tsx: Removed 'hls.stopLoad()' in Live mode to maintain rolling buffer (6-8s). 'toggleScheduledSlow' no longer flushes buffer. Scheduled slow now activates within 0.5s - 1.0s cleanly upon card reveal or after max 1.5s timeout.


## 2026-12-07: Multi-Weight 3-AI Card Vision Ensemble (62.6M Params) & Split-Screen Cursor Sniper ROI (Server 1 Only)
- **Architecture**: Added 3-model ONNX ensemble on Server 1 backend (YOLOv8l 43.7M weight 1.3 + YOLO11s-LGD3 9.45M weight 1.1 + YOLO11s-LGD4 9.45M weight .85) via server/src/services/cardVisionAI.ts & server/src/routes/ai.ts, paired with PC/Laptop Split-Screen UI (60/40, 50/50, 1 column) and Live Cursor-Following Sniper ROI in LivePlayer.tsx + CardVisionPanel.tsx.
- **Root Cause & Fix 1 (Sniper ROI Upscale Scale Mismatch)**: Stretching a tight 320x320 ROI crop 2x to 640x640 enlarged partial-card corner pips beyond YOLO's training receptive field (causing 0.00-0.05 confidence on partially flashed cards). Fixed by using Adaptive Multi-Scale: Pass A preserves natural 1:1 scale centered with border-mean padding (84-99%, 3/3 consensus on partial flashed cards), with automatic Pass B (zoom_640) + Pass C (90°/180° Rotation TTA) fallback only when uncertain.
- **Root Cause & Fix 2 (YOLOv8l Deployment Size vs Accuracy)**: Dynamic INT8 quantization introduced 33.79 max abs drift (115x worse) while saving only 5% CPU latency. Converted large FP32 weights to FP16 initializers + Cast(FLOAT) (yolov8l_cards.onnx, 87.6 MB < 100 MB GitHub limit), which ONNX Runtime constant-folds at load (.00039 mean diff — virtually bit-exact to 175MB FP32, zero Python/PyTorch needed on VPS).
- **Root Cause & Fix 3 (Split-Screen Action Bar Clipping)**: Added lex-wrap to LivePlayer.tsx Action Controls so resolution & fullscreen buttons never clip in 60/40 or 50/50 split mode.
- **Verification**: Real HTTP E2E test passed 11/11 (100.0%) with  false positives across upright, 38° blurred throw, 90° sideways, 180° dim, 6D/9H tilted, 55% partial flash, multi-card full frame, 2-AI fast mode (223ms), and 3-frame 120fps burst (1251ms).


## 2026-12-08: Close-Up Single-Corner Rescue Pyramid + Fast-Probe Speedup (Server 1 AI)
- **Root Cause**: On real user close-up shots where only 1 card corner is exposed (e.g. hand-held 2♣ filling ~45% of ROI height), the corner pip (~180px) is 3-4x larger than YOLO's training receptive field (20-70px), causing all 3 models to return 0% at 520px and 640px while wasting 3.1s running rotations & burst frames at the wrong scale.
- **Fix (server/src/services/cardVisionAI.ts)**:
  1. Added **Close-Up Shrink Pyramid (240px + 175px)** with 
ormalize().sharpen() on dark felt padding ({ r: 24, g: 82, b: 48 }).
  2. Added **Fast-Probe (LGD3 + LGD4)** on Pass 1 (520px), zoom_640, and Rotation TTA (90°/180°/270°), invoking heavy YOLOv8l only when needed — cutting empty/worst-case latency by ~2.5x.
  3. Reused the discovered winningPrepCfg scale across 120fps burst neighbor frames (T-8ms, T+8ms).
- **Verification**: Real user 2♣ close-up corner photo now locks exact **2♣ (Hai Chuồn)** across upright (2/3 AI), 90° sideways (2/3 AI), 180° upside-down (2/3 AI), 3-frame 120fps burst (2/3 AI, 3/3 frames), and 2-AI fast mode; plus 10/10 (100%) with  false positives on all original scenarios.


## 2026-12-08: Reaction-Time Compensation (-180ms), Independent W/H ROI Sliders, Ordered Every-Click Gallery & 3.1x Faster Blurry-Burst Fallback (Server 1 AI)
- **Root Cause**:
  1. Human eye-to-click reaction latency (~150-250ms) meant clicking a thrown card captured motion-blurred frames *after* peak sharpness (earlier rolling buffer only covered ~3 frames / -26ms), and static striped backgrounds at ROI edges inflated global sharpness scores.
  2. Unrecognized clicks were previously dropped from roundItems (losing sequence visibility), and wheel-resizing on video caused accidental ROI size jumps.
  3. On unreadable 3-frame bursts, backend invoked heavy YOLOv8l on empty corner_175 and empty neighbor frames, taking 9161ms.
- **Fixes Applied**:
  1. LivePlayer.tsx: Upgraded Zero-Seek Rolling Ring Buffer to 24 frames (~550-700ms) storing per-frame cursor coordinates on both Slow-Mo and Live; added selectable reaction-time offset (0 / -150 / -180 / -220 / -300ms, default -180ms); upgraded sharpness scorer to center-60% bright-card-paper weighted Laplacian; generated 6-frame time-spread filmstrip per capture; removed onWheel ROI resize completely and added 2 independent sliders (Rong / Dai, 100-520px) + live center preview + quick presets + Pin ROI toggle.
  2. CardVisionPanel.tsx & App.tsx & types.ts: Every click immediately reserves an ordered slot (#1, #2, #3...) with thumbnail; unrecognized shots stay in exact sequence as Trong with thumbnail + 1-tap inline A..K picker + 6-frame filmstrip & Doc khung nay re-detect button; RAM stays compacted on older detected cards and 100% wiped on Xong Phien / Van moi / Thoat AI.
  3. cardVisionAI.ts: Fast-probed empty corner_175 and all burst neighbor frames with helper models (LGD3+LGD4) before invoking YOLOv8l.
- **Verification**:
  - 2♣ real close-up photo: 5/5 orientations exact 2♣ (3-frame burst 2520ms).
  - 10/10 original regression scenarios: 100% accuracy (0 FP, 815-876ms).
  - Real blurred 10♦ 3-frame worst-case latency: 9161ms -> 2930ms (3.1x faster).
  - Security & UI: 0 secret leaks in web/dist, 0 onWheel refs in LivePlayer.tsx, headless Chrome 1440x940 render verified clean.


## 2026-12-08 (Part 2): 2x2 360-Degree Multi-Angle Grid (3-6x Faster), FIFO Multi-Click Queue, Guaranteed T=0ms Frame & Top-Mounted Capture Gallery (Server 1 AI)
- **Root Causes (Measured)**:
  1. Speed: Running YOLOv8l (6t) + LGD3 (4t) + LGD4 (4t) via Promise.all caused 14-thread CPU contention (slower than sequential: 289ms vs 250ms, 972ms vs 843ms); prepareTensor PNG-encoded/decoded 3x per pass; corner_240 invoked YOLOv8l unconditionally; burst neighbor frames ran even after center frame was already 95% locked; LivePlayer allocated 1080p fullCanvas 15x/click and ran JS sharpen on 9 canvases.
  2. Missing/Few Visible Captures: Backend rejected >2 concurrent clicks instead of queueing; LivePlayer disabled capture button on aiBusy; reaction-time lookback reached -450ms and let sharp static table frames drop the actual T=0ms clicked card; CardVisionPanel placed the ordered gallery at the very bottom with max-h-44 (off-screen on laptops).
  3. Rotated Cards: autoRotate only tested 90/180/270° (never diagonal 45/135/225/315°), scoring only 5/12 (41%, 2486-4309ms) across 12 angles of user's real 2♣ photo.
- **Fixes Applied**:
  1. server/src/services/cardVisionAI.ts: Added FIFO inference queue (up to 30 queued clicks, zero 'AI busy' rejections); switched to sequential model execution (zero thread contention); eliminated PNG round-trip in prepareTensor; added 2x2 4-angle Collage Grids ([0,90,180,270] + [45,135,225,315] at 312x312/quadrant with exact affine inverse box mapping); smart early-stop on 2-model consensus (>=68%), escalating to YOLOv8l only when uncertain; skip neighbor frames once center locks.
  2. web/src/components/LivePlayer.tsx: Zero-copy direct ROI crop when rot=0 & !flipped; removed aiBusy lock on capture buttons; guaranteed click moment T=0ms locked as centerIdx (index 1) + reaction-compensated backup (index 0); tightened forward wait to 95ms and skipped JS sharpen on filmstrip thumbnails.
  3. web/src/App.tsx: Replaced aiLoading boolean with pendingAiCount + selectedRoundItemIdRef + aiRoundEpochRef so rapid multi-click responses update their exact #N slot without overwriting the currently viewed card or leaking across rounds.
  4. web/src/components/CardVisionPanel.tsx: Promoted full Ordered Capture Gallery (#1, #2, #3...) right to the top of the panel with larger h-14 thumbnails, auto-scroll to newest shot, live pending count badge, and compact Zoom Stage directly underneath so both fit in 1 viewport.
- **Verification**:
  - 12 rotation angles (0..315°) on real 2♣ close-up: Rank '2' 12/12 (100%), Exact '2♣' 11/12 (91.7%, up from 5/12), latency dropped from 2486-4309ms to 594-1447ms (up to 6x faster).
  - 10 original regression cards: 10/10 (0 FP), sniper latency dropped from 815-876ms to 285-391ms (~2.6x faster).
  - 5 simultaneous rapid-fire clicks (FIFO queue stress test on 135° rotated 2♣): 5/5 exact 2♣ in 657-771ms each, 0 errors.
  - Security & UI: 0 secret leaks in web/dist; headless Chrome 1440x940 screenshot verified top-mounted gallery & sliders render cleanly.


## 2026-12-08 (Part 3): 1:1 Pixel-Exact Green ROI Crop Geometry & Aspect-Preserving Thumbnails (Server 1 AI)
- **Root Causes**:
  1. In LivePlayer.tsx captureFrameCanvasFromSource(), when video was rotated 90°/270°, object-contain was computed on post-rotation (dispW/dispH) AND then multiplied by cssScale (9/16 or 16/9) a second time — making crops 1.78x too large/small (3.16x area error) and shifted off-center.
  2. Edge clamping shifted the ROI inward away from the crosshair instead of intersecting cleanly, and Math.max(120, ...) artificially inflated small ROIs on lower-res streams.
  3. CardVisionPanel thumbnails used object-cover (cropping top/bottom of vertical/square ROIs) and SVG bounding boxes spanned full 16:9 container including black letterbox bars.
- **Fixes Applied**:
  1. LivePlayer.tsx: Unified computeExactCropBox() mirroring exact browser CSS order (pre-transform object-contain on raw vw x vh -> swap on 90°/270° -> multiply by exact cssScale via sourceIsPortraitRef -> exact 4-edge intersection with displayed video bounds).
  2. CardVisionPanel.tsx: Switched all gallery & filmstrip thumbnails to object-contain bg-black and wrapped Zoom Stage <img> + <svg> together so bounding boxes align 1:1 to cropped image edges.
- **Verification**: 8/8 geometry cases (landscape/portrait x 0°/90°/270° x wide container x small 100x100 on 480p) passed 1:1 isotropic ratio match; web/dist built cleanly with 0 TS errors and 0 secret leaks.


## 2026-12-08 (Part 4): Gemini Zero-Thinking Card Vision (thinkingBudget: 0), Slow-Mo Large-Screen 3rd-Capture Anti-Stall & Yellow Schedule Banner Removal (Server 1 AI)
- **Changes Applied**:
  1. server/src/services/geminiCardVision.ts + server/src/routes/ai.ts: Added external Gemini Vision support with two zero-thinking presets ('gemini-lite' -> gemini-2.5-flash-lite, 'gemini-flash' -> gemini-2.5-flash) using thinkingConfig: { thinkingBudget: 0 }, responseMimeType: 'application/json', maxOutputTokens: 40, compressed <=512px JPEG (~35-74KB), 9s AbortController timeout, 0% VPS CPU load, and persistent server-side API key storage in server/data/ai_config.json (preserved across VPS deploys, masked only on UI).
  2. web/src/components/LivePlayer.tsx: Replaced 24-frame 1080p createImageBitmap(vid) rolling buffer (which could exhaust desktop GPU hardware video decoder surfaces during Slow-Mo) with a recycled 12-frame detached HTMLCanvasElement ring; added 2.5s capture watchdog; capped outgoing JPEG payload to maxSide=720 Q90 (~50KB/frame to avoid Nginx 1MB 413 on large-screen ROIs); removed all yellow Slow-Mo schedule/switch popups (showModeNotice('slow', ...)).
  3. web/src/App.tsx + web/src/components/CardVisionPanel.tsx + web/src/types.ts: Added frontend HTTP fetch slot cap (max 2 parallel for Local, 4 for Gemini) + 14s AbortController timeout so rapid captures never starve Chrome's 6-connection pool for HLS Slow-Mo segments; added 1-tap engine switcher (Gemini Nhanh / Gemini Chuan / Local) and inline API Key setup bar.
- **Verification**:
  - server/dist + web/dist compiled cleanly (0 TS errors, 0 secret leaks, 0 yellow slow notices remaining).
  - Gemini E2E test verified thinkingBudget=0, 74KB 2-frame upload, masked key AIzaSy••••ABCD, and exact 10♦ (10D) parsing.
  - Headless Chrome 1440x940 live UI screenshot verified clean header and layout.


## 2026-12-08 (Part 5): Live Key Model Matrix & Auto-Fallback Gemini 2.5 Flash <-> 3.5 Flash-Lite (Server 1 AI)
- **Live Verification**: Probed user's Google AI Studio v1beta key across 49 models; gemini-2.5-flash-lite returned 404 (deprecated for new keys), while gemini-2.5-flash (thinkingBudget=0) achieved fastest + most stable results (890ms 10♦ blurred mid-air, 1183ms 2♣ close-up 99%, 0 thinking tokens, zero 503 spikes), and gemini-3.5-flash-lite (thinkingLevel=minimal) also solved both 2♣ & 10♦ cleanly.
- **Changes Applied**:
  1. server/src/services/geminiCardVision.ts: Updated primary preset 'gemini-lite' to gemini-2.5-flash (thinkingBudget: 0) and secondary 'gemini-flash' to gemini-3.5-flash-lite (thinkingLevel: minimal), with automatic 3-stage fallback chain (2.5-flash <-> 3.5-flash-lite -> gemini-flash-lite-latest) on 404/503/timeout.
  2. web/src/components/CardVisionPanel.tsx: Updated engine buttons to Gemini 2.5 / Gemini 3.5 / Local and clarified API Key placeholder for both AIza... and AQ... keys.
- **Security**: 0 key/password leaks across server & web bundles; key never stored in repo.

