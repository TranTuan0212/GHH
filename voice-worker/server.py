"""
Server1 Voice AI WebSocket Microservice v2 (aiohttp + Non-blocking PCM Coalescing)
Eliminates queue snowball latency: incoming 20ms PCM packets coalesce in a lock-free
bytearray buffer while the worker thread processes the previous batch.
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from aiohttp import WSMsgType, web

from voice_engine import SharedVoiceModels, VoiceSessionProcessor

BASE_DIR = Path(__file__).resolve().parent
MODELS_DIR = Path(os.environ.get("VOICE_MODELS_DIR", str(BASE_DIR / "models")))
DATA_DIR = Path(os.environ.get("VOICE_DATA_DIR", str(BASE_DIR / "data")))
HOST = os.environ.get("VOICE_WORKER_HOST", "0.0.0.0")
PORT = int(os.environ.get("VOICE_WORKER_PORT", "4010"))
ASR_THREADS = int(os.environ.get("VOICE_ASR_THREADS", "3"))
MAX_WORKERS = int(os.environ.get("VOICE_MAX_WORKERS", str(min(8, max(3, os.cpu_count() or 4)))))

print(f"[VoiceWorker] Loading models from {MODELS_DIR} (asr_threads={ASR_THREADS}, pool={MAX_WORKERS})...", flush=True)
models = SharedVoiceModels(models_dir=MODELS_DIR, data_dir=DATA_DIR, asr_threads=ASR_THREADS)
executor = ThreadPoolExecutor(max_workers=MAX_WORKERS, thread_name_prefix="voice-asr")
active_sessions = 0
print(f"[VoiceWorker] Ready: {json.dumps(models.health_info())}", flush=True)


async def handle_health(_request: web.Request) -> web.Response:
    info = models.health_info()
    info["activeSessions"] = active_sessions
    info["serverTime"] = int(time.time() * 1000)
    return web.json_response(info)


async def handle_get_aliases(request: web.Request) -> web.Response:
    room_id = request.match_info.get("roomId", "default")
    return web.json_response(models.get_room_aliases_info(room_id))


async def handle_save_aliases(request: web.Request) -> web.Response:
    room_id = request.match_info.get("roomId", "default")
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "Invalid JSON body"}, status=400)
    aliases = body.get("aliases")
    merge = bool(body.get("merge", True))
    if not isinstance(aliases, dict):
        # Also allow single-card payload { cardValue: "13", words: ["da", "gia"] }
        cv = body.get("cardValue")
        words = body.get("words")
        if cv and isinstance(words, list):
            aliases = {str(cv): words}
            merge = True
        else:
            return web.json_response({"ok": False, "error": "Missing aliases object"}, status=400)
    result = models.set_room_aliases(room_id, aliases, merge=merge)
    print(f"[VoiceWorker] Saved aliases room={room_id} words={result['wordCount']}", flush=True)
    return web.json_response(result)


async def handle_delete_aliases(request: web.Request) -> web.Response:
    room_id = request.match_info.get("roomId", "default")
    card_value = request.query.get("cardValue") or None
    result = models.delete_room_aliases(room_id, card_value=card_value)
    print(f"[VoiceWorker] Deleted aliases room={room_id} card={card_value or 'ALL'}", flush=True)
    return web.json_response(result)


async def handle_ws(request: web.Request) -> web.WebSocketResponse:
    global active_sessions
    ws = web.WebSocketResponse(max_msg_size=4 * 1024 * 1024, heartbeat=20.0)
    try:
        await ws.prepare(request)
    except (ConnectionResetError, OSError):
        return ws

    room_id = request.query.get("roomId", "default")
    sample_rate = int(request.query.get("sampleRate", "16000"))
    denoise_mode = request.query.get("denoiseMode", "auto")
    apple_vi = request.query.get("appleVoiceIsolation", "false").lower() == "true"
    is_bt = request.query.get("isBluetooth", "false").lower() == "true"
    sensitivity = request.query.get("sensitivity", "balanced")
    owner_lock = request.query.get("ownerLock", "false").lower() == "true"
    probe_mode = request.query.get("probeMode", "false").lower() == "true"

    loop = asyncio.get_running_loop()

    processor = await loop.run_in_executor(
        executor,
        lambda: VoiceSessionProcessor(
            models=models,
            room_id=room_id,
            sample_rate=sample_rate,
            denoise_mode=denoise_mode,
            apple_voice_isolation=apple_vi,
            is_bluetooth=is_bt,
            sensitivity=sensitivity,
            owner_lock=owner_lock,
            probe_mode=probe_mode,
        ),
    )

    active_sessions += 1
    alias_info = models.get_room_aliases_info(room_id)
    print(
        f"[VoiceWorker] Session OPEN room={room_id} sid={processor.voice_session_id} sr={processor.sample_rate} "
        f"mode={processor.denoise_mode} denoiser={processor.active_denoiser_tag} probe={probe_mode} "
        f"aliases={alias_info['wordCount']} (active={active_sessions})",
        flush=True,
    )

    await ws.send_json({
        "type": "ready",
        "roomId": room_id,
        "voiceSessionId": processor.voice_session_id,
        "activeDenoiser": processor.active_denoiser_tag,
        "sampleRate": processor.sample_rate,
        "asrModel": models.health_info()["asrModel"],
        "probeMode": processor.probe_mode,
        "aliasesCount": alias_info["wordCount"],
        "voiceprintClips": models.get_room_voiceprint_count(room_id),
        "serverTime": int(time.time() * 1000),
    })

    # Strict-FIFO coalescing queue: consecutive binary PCM packets merge into one bytearray
    # (eliminates per-packet queue snowball while preserving exact order vs flush/config/reset_round)
    work_items: deque = deque()  # elements: ("pcm", bytearray) or ("ctrl", dict)
    total_queued_pcm = 0
    wake_event = asyncio.Event()
    closed_flag = False

    async def worker_consumer() -> None:
        nonlocal total_queued_pcm
        while not closed_flag or work_items:
            if not work_items:
                await wake_event.wait()
                wake_event.clear()
                continue

            kind, payload = work_items.popleft()
            if kind == "pcm":
                total_queued_pcm = max(0, total_queued_pcm - len(payload))
                even_len = (len(payload) // 2) * 2
                if even_len >= 2:
                    batch = bytes(payload[:even_len])
                    t_b0 = time.perf_counter()
                    evs = await loop.run_in_executor(executor, processor.process_pcm16_bytes, batch)
                    proc_ms = (time.perf_counter() - t_b0) * 1000.0
                    queued_ms = (total_queued_pcm / float(max(1, processor.sample_rate * 2))) * 1000.0
                    if proc_ms >= 220.0 or queued_ms >= 350.0:
                        batch_ms = (even_len / float(max(1, processor.sample_rate * 2))) * 1000.0
                        print(
                            f"[VoiceWorker] ⚠️ Slow batch room={room_id} batch={batch_ms:.0f}ms "
                            f"proc={proc_ms:.0f}ms queued={queued_ms:.0f}ms",
                            flush=True,
                        )
                    for ev in evs:
                        if not ws.closed:
                            await ws.send_json(ev)
            else:
                data = payload
                mtype = data.get("type")
                if mtype == "config":
                    await loop.run_in_executor(executor, processor.update_config, data)
                    if not ws.closed:
                        await ws.send_json({
                            "type": "config_ack",
                            "roomId": processor.room_id,
                            "voiceSessionId": processor.voice_session_id,
                            "activeDenoiser": processor.active_denoiser_tag,
                            "sampleRate": processor.sample_rate,
                            "denoiseMode": processor.denoise_mode,
                            "ownerLock": processor.owner_lock,
                            "voiceprintClips": models.get_room_voiceprint_count(processor.room_id),
                        })
                elif mtype == "reset_round":
                    processor.reset_round()
                elif mtype == "clear_voiceprint":
                    models.clear_room_voiceprint(processor.room_id)
                    if not ws.closed:
                        await ws.send_json({
                            "type": "voiceprint_cleared",
                            "roomId": processor.room_id,
                            "voiceprintClips": 0,
                        })
                elif mtype == "flush":
                    evs = await loop.run_in_executor(executor, processor.flush)
                    for ev in evs:
                        if not ws.closed:
                            await ws.send_json(ev)
                elif mtype == "ping":
                    if not ws.closed:
                        await ws.send_json({"type": "pong", "t": data.get("t", int(time.time() * 1000))})

    consumer_task = asyncio.create_task(worker_consumer())

    try:
        async for msg in ws:
            if msg.type == WSMsgType.BINARY:
                chunk = msg.data
                if work_items and work_items[-1][0] == "pcm":
                    work_items[-1][1].extend(chunk)
                else:
                    work_items.append(("pcm", bytearray(chunk)))
                total_queued_pcm += len(chunk)
                # Safety cap at 25s PCM (~800KB @ 16kHz) to guard against runaway memory
                max_bytes = processor.sample_rate * 2 * 25
                while total_queued_pcm > max_bytes and work_items and work_items[0][0] == "pcm":
                    buf = work_items[0][1]
                    drop = min(len(buf), ((total_queued_pcm - max_bytes) // 2) * 2)
                    if drop > 0:
                        del buf[:drop]
                        total_queued_pcm -= drop
                    if not buf:
                        work_items.popleft()
                    else:
                        break
                wake_event.set()
            elif msg.type == WSMsgType.TEXT:
                try:
                    data = json.loads(msg.data)
                except Exception:
                    continue
                work_items.append(("ctrl", data))
                wake_event.set()
            elif msg.type == WSMsgType.ERROR:
                print(f"[VoiceWorker] WS error room={room_id}: {ws.exception()}", flush=True)
    finally:
        closed_flag = True
        wake_event.set()
        try:
            await asyncio.wait_for(consumer_task, timeout=2.0)
        except Exception:
            consumer_task.cancel()
        processor.close()
        active_sessions = max(0, active_sessions - 1)
        print(f"[VoiceWorker] Session CLOSED room={room_id} (active={active_sessions})", flush=True)

    return ws


def create_app() -> web.Application:
    app = web.Application()
    app.router.add_get("/health", handle_health)
    app.router.add_get("/ws", handle_ws)
    app.router.add_get("/aliases/{roomId}", handle_get_aliases)
    app.router.add_post("/aliases/{roomId}", handle_save_aliases)
    app.router.add_delete("/aliases/{roomId}", handle_delete_aliases)
    return app


if __name__ == "__main__":
    web.run_app(create_app(), host=HOST, port=PORT, print=lambda msg: print(f"[VoiceWorker] {msg}", flush=True))
