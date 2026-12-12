"""
End-to-end verification & benchmark for server1 VoiceSessionProcessor:
  1. Real 48kHz recording (rec_48, 16 cards) across Discord DPDFNet2-48k-HR vs Apple HW bypass
  2. Real 48kHz rapid-connected recording (rec_49, 30 cards)
  3. Stress test: rec_48 + synthetic loud fan noise (8 dB SNR) through DPDFNet2-48k-HR
  4. Zero False Positive test: 10s room noise / fan / silence
"""

from __future__ import annotations

import subprocess
import time
from pathlib import Path

import numpy as np

from voice_engine import SharedVoiceModels, VoiceSessionProcessor

BASE = Path(__file__).resolve().parent
MODELS = SharedVoiceModels(BASE / "models", BASE / "data", asr_threads=2)
VOICE_DIR = Path(r"C:\Users\sonhu\Downloads\voice")


def load_m4a_pcm16(path: Path, sr: int = 48000) -> bytes:
    cmd = [
        "ffmpeg", "-v", "error", "-i", str(path),
        "-ac", "1", "-ar", str(sr), "-f", "s16le", "pipe:1",
    ]
    return subprocess.check_output(cmd)


def stream_audio(proc: VoiceSessionProcessor, pcm: bytes, sr: int = 48000) -> tuple[list[dict], list[dict], float]:
    chunk_bytes = (sr // 50) * 2  # 20ms chunks
    cards: list[dict] = []
    rejected: list[dict] = []
    t0 = time.perf_counter()
    for i in range(0, len(pcm), chunk_bytes):
        evs = proc.process_pcm16_bytes(pcm[i : i + chunk_bytes])
        for ev in evs:
            if ev["type"] == "card":
                cards.append(ev)
            elif ev["type"] == "rejected":
                rejected.append(ev)
    # 0.8s trailing silence + flush
    pad = bytes(int(sr * 0.8) * 2)
    for i in range(0, len(pad), chunk_bytes):
        for ev in proc.process_pcm16_bytes(pad[i : i + chunk_bytes]):
            if ev["type"] == "card":
                cards.append(ev)
            elif ev["type"] == "rejected":
                rejected.append(ev)
    for ev in proc.flush():
        if ev["type"] == "card":
            cards.append(ev)
        elif ev["type"] == "rejected":
            rejected.append(ev)
    dt = (time.perf_counter() - t0) * 1000.0
    return cards, rejected, dt


def add_fan_noise(pcm: bytes, snr_db: float = 8.0) -> bytes:
    x = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
    rng = np.random.default_rng(42)
    # Pink-ish fan noise (low-pass filtered white noise)
    white = rng.standard_normal(len(x)).astype(np.float32)
    fan = np.convolve(white, np.ones(16, dtype=np.float32) / 16.0, mode="same")
    sig_rms = float(np.sqrt(np.mean(x * x)))
    fan_rms = float(np.sqrt(np.mean(fan * fan))) + 1e-6
    scale = (sig_rms / (10.0 ** (snr_db / 20.0))) / fan_rms
    y = np.clip(x + fan * scale, -0.99, 0.99)
    return (y * 32767.0).astype("<i2").tobytes()


def main() -> None:
    print("Health:", MODELS.health_info())
    rec48_matches = list(VOICE_DIR.glob("*48.m4a"))
    rec49_matches = list(VOICE_DIR.glob("*49.m4a"))

    if rec48_matches:
        pcm48 = load_m4a_pcm16(rec48_matches[0], 48000)
        dur = len(pcm48) / (48000 * 2)

        for mode, apple_vi in [("discord_server", False), ("apple_hw", True)]:
            proc = VoiceSessionProcessor(
                MODELS, room_id="bench", sample_rate=48000,
                denoise_mode=mode, apple_voice_isolation=apple_vi,
            )
            cards, rej, dt = stream_audio(proc, pcm48, 48000)
            displays = [c["display"] for c in cards]
            avg_lat = sum(c["latencyMs"] for c in cards) / max(1, len(cards))
            print(
                f"[rec_48 {dur:.1f}s | {mode:14s} -> {proc.active_denoiser_tag:16s}] "
                f"cards={len(cards)} ({' '.join(displays)}) avg_asr={avg_lat:.1f}ms total={dt:.0f}ms rej={len(rej)}"
            )

        noisy48 = add_fan_noise(pcm48, snr_db=8.0)
        proc_n = VoiceSessionProcessor(
            MODELS, room_id="bench_fan", sample_rate=48000, denoise_mode="discord_server"
        )
        cards_n, rej_n, dt_n = stream_audio(proc_n, noisy48, 48000)
        print(
            f"[rec_48 + FAN 8dB | {proc_n.active_denoiser_tag:16s}] "
            f"cards={len(cards_n)} ({' '.join(c['display'] for c in cards_n)}) total={dt_n:.0f}ms rej={len(rej_n)}"
        )

    if rec49_matches:
        pcm49 = load_m4a_pcm16(rec49_matches[0], 48000)
        dur49 = len(pcm49) / (48000 * 2)
        proc49 = VoiceSessionProcessor(
            MODELS, room_id="bench49", sample_rate=48000, denoise_mode="discord_server"
        )
        cards49, rej49, dt49 = stream_audio(proc49, pcm49, 48000)
        print(
            f"[rec_49 rapid {dur49:.1f}s | {proc49.active_denoiser_tag}] "
            f"cards={len(cards49)} ({' '.join(c['display'] for c in cards49)}) total={dt49:.0f}ms rej={len(rej49)}"
        )

    # Silence + steady fan noise FP test (10 seconds @ 48kHz)
    rng = np.random.default_rng(7)
    fan_only = np.convolve(rng.standard_normal(48000 * 10).astype(np.float32), np.ones(16) / 16.0, mode="same")
    fan_only = np.clip(fan_only * 0.03, -0.95, 0.95)
    fan_pcm = (fan_only * 32767.0).astype("<i2").tobytes()
    proc_fp = VoiceSessionProcessor(MODELS, room_id="bench_fp", sample_rate=48000, denoise_mode="discord_server")
    fp_cards, fp_rej, _ = stream_audio(proc_fp, fan_pcm, 48000)
    print(f"[10s FAN ONLY FP TEST | {proc_fp.active_denoiser_tag}] FP_cards={len(fp_cards)} (expected 0), rej={len(fp_rej)}")
    assert len(fp_cards) == 0, f"Unexpected false positives on fan noise: {fp_cards}"
    print("BENCHMARK COMPLETE: OK")


if __name__ == "__main__":
    main()
