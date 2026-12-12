"""
Downloads all required ONNX models for server1 voice-worker if not already present:
  - DPDFNet2 48kHz HR (Discord-grade 48kHz streaming noise suppression, ~10.6MB)
  - DPDFNet2 16kHz (Discord-grade 16kHz fallback, ~3.4MB)
  - GTCRN 16kHz (ultra-lightweight fallback)
  - Silero VAD
  - Sherpa-ONNX Vietnamese Zipformer 6000h (sherpa-onnx-zipformer-vi-30M-int8-2026-02-09)
  - CAM++ Speaker Verification (optional owner voice lock)
"""

from __future__ import annotations

import shutil
import tarfile
import urllib.request
from pathlib import Path

BASE = Path(__file__).resolve().parent / "models"

FILES = [
    (
        BASE / "denoiser" / "dpdfnet2_48khz_hr.onnx",
        "https://github.com/k2-fsa/sherpa-onnx/releases/download/speech-enhancement-models/dpdfnet2_48khz_hr.onnx",
    ),
    (
        BASE / "denoiser" / "dpdfnet2.onnx",
        "https://github.com/k2-fsa/sherpa-onnx/releases/download/speech-enhancement-models/dpdfnet2.onnx",
    ),
    (
        BASE / "denoiser" / "gtcrn_simple.onnx",
        "https://github.com/k2-fsa/sherpa-onnx/releases/download/speech-enhancement-models/gtcrn_simple.onnx",
    ),
    (
        BASE / "vad" / "silero_vad.onnx",
        "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
    ),
    (
        BASE / "speaker" / "3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx",
        "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx",
    ),
]

ASR_ARCHIVE_URL = (
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/"
    "sherpa-onnx-zipformer-vi-30M-int8-2026-02-09.tar.bz2"
)


def download(url: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists() and dest.stat().st_size > 1024:
        print(f"[OK] {dest} ({dest.stat().st_size:,} bytes)")
        return
    print(f"[DL] {url} -> {dest}")
    urllib.request.urlretrieve(url, dest)
    print(f"[OK] {dest} ({dest.stat().st_size:,} bytes)")


def main() -> None:
    for dest, url in FILES:
        try:
            download(url, dest)
        except Exception as exc:
            print(f"[WARN] Could not download {dest.name}: {exc}")

    sherpa_dir = BASE / "sherpa"
    if not (sherpa_dir / "encoder.int8.onnx").exists() and not (sherpa_dir / "encoder.onnx").exists():
        archive = BASE / "zipformer_vi.tar.bz2"
        download(ASR_ARCHIVE_URL, archive)
        sherpa_dir.mkdir(parents=True, exist_ok=True)
        with tarfile.open(archive, "r:bz2") as tf:
            for member in tf.getmembers():
                if member.isfile():
                    name = Path(member.name).name
                    if name.endswith((".onnx", ".txt", ".vocab", ".model")):
                        src = tf.extractfile(member)
                        if src:
                            with open(sherpa_dir / name, "wb") as out:
                                shutil.copyfileobj(src, out)
        archive.unlink(missing_ok=True)
        print(f"[OK] Extracted Vietnamese 6000h Zipformer into {sherpa_dir}")
    else:
        print(f"[OK] Sherpa Zipformer models already present in {sherpa_dir}")


if __name__ == "__main__":
    main()
