"""
End-to-end verification & benchmark for server1 VoiceSessionProcessor v2
(Rolling-Context Progressive Decoding + Discord DPDFNet2 16kHz/48kHz).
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

EXPECTED_48 = ["A", "3", "5", "7", "9", "J", "Q", "K", "A", "3", "5", "7", "9", "J", "Q", "K"]
EXPECTED_49 = [
    "5", "5", "7", "8", "J", "Q", "K", "0",
    "5", "5", "7", "8", "9", "10", "J", "Q", "K", "0",
    "K", "K", "0", "0",
    "7", "8", "9", "10", "J", "Q", "K", "0",
]


def load_m4a_pcm16(path: Path, sr: int = 16000) -> bytes:
    cmd = [
        "ffmpeg", "-v", "error", "-i", str(path),
        "-ac", "1", "-ar", str(sr), "-f", "s16le", "pipe:1",
    ]
    return subprocess.check_output(cmd)


def stream_audio(proc: VoiceSessionProcessor, pcm: bytes, sr: int = 16000) -> tuple[list[dict], list[dict], float]:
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
    pad = bytes(int(sr * 0.6) * 2)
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
    white = rng.standard_normal(len(x)).astype(np.float32)
    fan = np.convolve(white, np.ones(8, dtype=np.float32) / 8.0, mode="same")
    sig_rms = float(np.sqrt(np.mean(x * x)))
    fan_rms = float(np.sqrt(np.mean(fan * fan))) + 1e-6
    scale = (sig_rms / (10.0 ** (snr_db / 20.0))) / fan_rms
    y = np.clip(x + fan * scale, -0.99, 0.99)
    return (y * 32767.0).astype("<i2").tobytes()


def main() -> None:
    print("Health:", MODELS.health_info())
    rec48_path = list(VOICE_DIR.glob("*48.m4a"))[0]
    rec49_path = list(VOICE_DIR.glob("*49.m4a"))[0]

    pcm48_16k = load_m4a_pcm16(rec48_path, 16000)
    pcm49_16k = load_m4a_pcm16(rec49_path, 16000)

    for label, pcm, sr, mode, avi, exp in [
        ("rec_48 16k Discord", pcm48_16k, 16000, "discord_server", False, EXPECTED_48),
        ("rec_48 16k AppleHW", pcm48_16k, 16000, "apple_hw", True, EXPECTED_48),
        ("rec_48 + FAN 8dB 16k", add_fan_noise(pcm48_16k, 8.0), 16000, "discord_server", False, EXPECTED_48),
        ("rec_49 rapid 16k Discord", pcm49_16k, 16000, "discord_server", False, EXPECTED_49),
        ("rec_49 rapid 16k AppleHW", pcm49_16k, 16000, "apple_hw", True, EXPECTED_49),
    ]:
        proc = VoiceSessionProcessor(
            MODELS, room_id="bench", sample_rate=sr, denoise_mode=mode, apple_voice_isolation=avi
        )
        cards, rej, dt = stream_audio(proc, pcm, sr)
        displays = [c["display"] for c in cards]
        avg_lat = sum(c["latencyMs"] for c in cards) / max(1, len(cards))
        stream_cnt = sum(1 for c in cards if ":stream:" in c["sourceTag"])
        exact = displays == exp
        print(
            f"[{label:26s} | {proc.active_denoiser_tag:12s}] "
            f"cards={len(cards)}/{len(exp)} exact={exact} (stream={stream_cnt}) "
            f"avg_asr={avg_lat:.1f}ms total={dt:.0f}ms rej={len(rej)}"
        )
        if not exact:
            print("  GOT:", " ".join(displays))
            print("  EXP:", " ".join(exp))

    # 10s steady fan noise FP test
    rng = np.random.default_rng(7)
    fan_only = np.convolve(rng.standard_normal(16000 * 10).astype(np.float32), np.ones(8) / 8.0, mode="same")
    fan_pcm = (np.clip(fan_only * 0.03, -0.95, 0.95) * 32767.0).astype("<i2").tobytes()
    proc_fp = VoiceSessionProcessor(MODELS, room_id="bench_fp", sample_rate=16000, denoise_mode="discord_server")
    fp_cards, fp_rej, _ = stream_audio(proc_fp, fan_pcm, 16000)
    print(f"[10s FAN ONLY FP TEST      | {proc_fp.active_denoiser_tag:12s}] FP={len(fp_cards)} (expected 0), rej={len(fp_rej)}")
    assert len(fp_cards) == 0, f"Unexpected FP: {fp_cards}"

    # 10s pure silence FP test
    sil_pcm = bytes(16000 * 10 * 2)
    proc_sil = VoiceSessionProcessor(MODELS, room_id="bench_sil", sample_rate=16000, denoise_mode="discord_server")
    sil_cards, _, _ = stream_audio(proc_sil, sil_pcm, 16000)
    print(f"[10s SILENCE FP TEST       | {proc_sil.active_denoiser_tag:12s}] FP={len(sil_cards)} (expected 0)")
    assert len(sil_cards) == 0, f"Unexpected silence FP: {sil_cards}"
    print("BENCHMARK V2 COMPLETE: OK")


if __name__ == "__main__":
    main()
