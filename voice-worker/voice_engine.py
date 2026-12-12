"""
Server1 Voice AI Engine (Discord-Grade Denoising + Rapid Non-ITN Vietnamese Card ASR)

Pipeline:
  iPhone Mic (48kHz raw for Discord mode OR 16kHz/48kHz Apple VPIO Voice Isolation)
    -> High-Pass 80Hz (stateful) + True Pre-Filter Room SNR tracking (prevents fake-SNR silence FP)
    -> Denoiser (Auto-Adaptive, ZERO double-denoising):
         * Apple Voice Isolation active (non-BT) -> bypass server DNN denoiser
         * Discord Server mode (48kHz)           -> DPDFNet2 48kHz HR (Dual-Path DeepFilterNet) + stateful 3:1 decimation
         * Discord Server mode (16kHz)           -> DPDFNet2 16kHz (fallback GTCRN 16kHz)
    -> Silero VAD (96ms pre-roll, safe Fast Clean-Reset that never chops /b/,/s/,/t/,/k/)
    -> 6000h Vietnamese Zipformer Transducer (0% ITN, strict closed-set 14 cards, rapid multi-card burst 1..10 cards)
    -> Optional CAM++ Owner Voice Lock (Discord BVC equivalent: blocks nearby voices)
"""

from __future__ import annotations

import json
import math
import os
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
from scipy.signal import butter, sosfilt, sosfilt_zi
import sherpa_onnx

SAMPLE_RATE_16K = 16000
VAD_WINDOW = 512  # 32ms @ 16kHz
HOP_SIZE = 160    # 10ms @ 16kHz
PRE_ROLL_SAMPLES = 1536  # 96ms @ 16kHz

# Strict closed-set Vietnamese card mapping -> remoteCardValue ("1".."13", "__hidden__")
# Zero ITN: words are ALWAYS decoded individually ("mười" + "bốn" -> "10", "4", NEVER "14").
CORE_CARD_WORD_MAP: Dict[str, str] = {
    # A (1)
    "một": "1", "xì": "1", "sì": "1", "c": "1", "át": "1", "ách": "1",
    # 2
    "hai": "2", "heo": "2",
    # 3
    "ba": "3",
    # 4
    "bốn": "4", "tư": "4",
    # 5
    "năm": "5", "lăm": "5",
    # 6
    "sáu": "6", "xáu": "6",
    # 7
    "bảy": "7", "bẩy": "7", "bậy": "7",
    # 8
    "tám": "8",
    # 9
    "chín": "9", "chinh": "9",
    # 10
    "mười": "10", "chục": "10",
    # J (11)
    "bồi": "11", "ri": "11", "ji": "11", "zi": "11", "gi": "11", "di": "11", "j": "11",
    # Q (12)
    "đầm": "12", "quy": "12", "qui": "12",
    # K (13)
    "già": "13", "dà": "13", "dạ": "13", "ca": "13", "ka": "13", "k": "13",
    # Hidden / 0
    "ẩn": "__hidden__", "không": "__hidden__", "bỏ": "__hidden__", "úp": "__hidden__",
}

CARD_DISPLAY_MAP: Dict[str, str] = {
    "1": "A", "2": "2", "3": "3", "4": "4", "5": "5", "6": "6", "7": "7",
    "8": "8", "9": "9", "10": "10", "11": "J", "12": "Q", "13": "K", "__hidden__": "0",
}

ACE_MULTI_SUBWORD_WORDS = {"xì", "sì", "át", "ách"}
HAI_BLUR_WORDS = {"thôi", "rồi", "hay", "ha", "ai", "hơi", "ơi", "ờ", "à"}
ACE_BLUR_WORDS = {
    "ngô", "mô", "mộ", "cát", "tắt", "gắt", "app", "ap", "áp", "á", "ad", "đắt", "đất", "ớt"
}
ACE_EXACT_WORDS = {"một", "xì", "sì", "át", "ách"}
CA_FAMILY = {"k", "ca", "ka", "cao", "cá", "cà"}
RAW_FALLBACK_TRIGGERS = {"", "cao", "cá", "cà", "gian", "thôi", "ờ", "rồi", "ha", "ai", "à"}
RESCUE_WORDS = HAI_BLUR_WORDS | ACE_BLUR_WORDS | {"cao", "cá", "cà"}
BLOCKED_CHATTER_PAIRS = {"dạ không", "không bỏ", "bỏ không", "không không"}

# Verified 38 Vietnamese BPE hotwords (intentionally omits single "C" to keep 0 FP)
HOTWORDS_LIST = [
    "MỘT", "XÌ", "SÌ", "ÁT", "ÁCH",
    "HAI", "HEO",
    "BA",
    "BỐN", "TƯ",
    "NĂM", "LĂM",
    "SÁU",
    "BẢY", "BẨY",
    "TÁM",
    "CHÍN",
    "MƯỜI", "CHỤC",
    "BỒI", "RI", "GI", "DI", "ZI", "JI",
    "ĐẦM", "QUY",
    "GIÀ", "DÀ", "DẠ", "CA", "KA", "K",
    "ẨN", "KHÔNG", "BỎ", "ÚP",
]


@dataclass(frozen=True)
class SensitivityPreset:
    name: str
    live_min_peak_rms: float
    live_faint_peak_rms: float
    live_min_raw_room_snr: float
    zip_max_decode_gain: float
    zip_core_min_lp: float
    zip_ace_subword_min_lp: float
    zip_dual_agree_min_lp: float
    zip_burst_min_lp: float
    owner_min_sim_short: float
    owner_min_sim_burst: float


SENSITIVITY_PRESETS: Dict[str, SensitivityPreset] = {
    "strict": SensitivityPreset(
        name="strict",
        live_min_peak_rms=0.015,
        live_faint_peak_rms=0.026,
        live_min_raw_room_snr=4.2,
        zip_max_decode_gain=14.0,
        zip_core_min_lp=-1.15,
        zip_ace_subword_min_lp=-1.65,
        zip_dual_agree_min_lp=-2.05,
        zip_burst_min_lp=-1.05,
        owner_min_sim_short=0.32,
        owner_min_sim_burst=0.36,
    ),
    "balanced": SensitivityPreset(
        name="balanced",
        live_min_peak_rms=0.010,
        live_faint_peak_rms=0.020,
        live_min_raw_room_snr=3.5,
        zip_max_decode_gain=18.0,
        zip_core_min_lp=-1.45,
        zip_ace_subword_min_lp=-1.90,
        zip_dual_agree_min_lp=-2.45,
        zip_burst_min_lp=-1.35,
        owner_min_sim_short=0.27,
        owner_min_sim_burst=0.31,
    ),
    "sensitive": SensitivityPreset(
        name="sensitive",
        live_min_peak_rms=0.005,
        live_faint_peak_rms=0.012,
        live_min_raw_room_snr=2.6,
        zip_max_decode_gain=24.0,
        zip_core_min_lp=-1.75,
        zip_ace_subword_min_lp=-2.15,
        zip_dual_agree_min_lp=-2.75,
        zip_burst_min_lp=-1.65,
        owner_min_sim_short=0.22,
        owner_min_sim_burst=0.26,
    ),
}


@dataclass
class DecodeResult:
    text: str
    avg_log_prob: float
    has_log_prob: bool
    elapsed_ms: float = 0.0


class SharedVoiceModels:
    """Thread-safe shared ONNX models loaded once into RAM on AMD EPYC server."""

    def __init__(self, models_dir: Path, data_dir: Path, asr_threads: int = 2):
        self.models_dir = models_dir
        self.data_dir = data_dir
        self.voiceprints_dir = data_dir / "voiceprints"
        self.voiceprints_dir.mkdir(parents=True, exist_ok=True)
        self.asr_threads = max(1, asr_threads)
        self._decode_lock = threading.Lock()
        self._speaker_lock = threading.Lock()

        # Locate denoiser models (Discord-grade DPDFNet 48k HR -> DPDFNet 16k -> GTCRN 16k)
        den_dir = models_dir / "denoiser"
        self.dpdfnet_48k_path = self._first_existing([
            den_dir / "dpdfnet8_48khz_hr.onnx",
            den_dir / "dpdfnet2_48khz_hr.onnx",
        ])
        self.dpdfnet_16k_path = self._first_existing([
            den_dir / "dpdfnet4.onnx",
            den_dir / "dpdfnet2.onnx",
        ])
        self.gtcrn_16k_path = self._first_existing([
            den_dir / "gtcrn_simple.onnx",
            models_dir / "vad" / "gtcrn_simple.onnx",
        ])

        # Locate Silero VAD
        self.vad_path = self._first_existing([
            models_dir / "vad" / "silero_vad.onnx",
            models_dir / "silero_vad.onnx",
        ])

        # Locate 6000h Vietnamese Zipformer (prefers full FP32 if installed, falls back to INT8)
        sh_dir = models_dir / "sherpa"
        self.encoder_path = self._first_existing([
            sh_dir / "encoder.onnx",
            sh_dir / "encoder.int8.onnx",
        ])
        self.decoder_path = self._first_existing([
            sh_dir / "decoder.onnx",
            sh_dir / "decoder.int8.onnx",
        ])
        self.joiner_path = self._first_existing([
            sh_dir / "joiner.onnx",
            sh_dir / "joiner.int8.onnx",
        ])
        self.tokens_path = sh_dir / "tokens.txt"
        self.bpe_vocab_path = sh_dir / "bpe.vocab"

        # Locate CAM++ Speaker Verification (prefers FP32 if installed, falls back to INT8)
        sp_dir = models_dir / "speaker"
        self.speaker_model_path = self._first_existing([
            sp_dir / "3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx",
            sp_dir / "campplus_sv_zh_en_int8.onnx",
        ])

        # Prepare hotwords file
        self.hotwords_file = Path(tempfile.gettempdir()) / "server1_voice_card_hotwords.txt"
        self.hotwords_file.write_text("\n".join(HOTWORDS_LIST) + "\n", encoding="utf-8")

        # Load OfflineRecognizer (Zipformer-vi 6000h, 0% ITN)
        if not (self.encoder_path and self.decoder_path and self.joiner_path and self.tokens_path.exists()):
            raise FileNotFoundError(
                f"Missing Sherpa Zipformer models in {sh_dir}. "
                "Run download_models.py or copy CardGameEngine/Resources/SherpaModel."
            )

        self.asr_precision = "fp32" if self.encoder_path.name == "encoder.onnx" else "int8"
        self.recognizer = sherpa_onnx.OfflineRecognizer.from_transducer(
            encoder=str(self.encoder_path),
            decoder=str(self.decoder_path),
            joiner=str(self.joiner_path),
            tokens=str(self.tokens_path),
            num_threads=self.asr_threads,
            sample_rate=SAMPLE_RATE_16K,
            feature_dim=80,
            decoding_method="modified_beam_search",
            max_active_paths=4,
            hotwords_file=str(self.hotwords_file),
            hotwords_score=1.5,
            modeling_unit="bpe" if self.bpe_vocab_path.exists() else "cjkchar",
            bpe_vocab=str(self.bpe_vocab_path) if self.bpe_vocab_path.exists() else "",
            provider="cpu",
        )

        # Load CAM++ Speaker Embedding Extractor (optional Discord BVC owner voice lock)
        self.speaker_extractor: Optional[sherpa_onnx.SpeakerEmbeddingExtractor] = None
        if self.speaker_model_path:
            sp_cfg = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
                model=str(self.speaker_model_path),
                num_threads=1,
                provider="cpu",
            )
            self.speaker_extractor = sherpa_onnx.SpeakerEmbeddingExtractor(sp_cfg)

        # In-memory cache of room owner voiceprints: roomId -> {centroid: np.ndarray, clips: List[np.ndarray]}
        self._voiceprints: Dict[str, dict] = {}
        self._load_all_voiceprints()

    @staticmethod
    def _first_existing(candidates: List[Path]) -> Optional[Path]:
        for p in candidates:
            if p.exists() and p.is_file() and p.stat().st_size > 1024:
                return p
        return None

    def create_vad(self) -> Optional[sherpa_onnx.VoiceActivityDetector]:
        if not self.vad_path:
            return None
        silero = sherpa_onnx.SileroVadModelConfig(
            model=str(self.vad_path),
            threshold=0.40,
            min_silence_duration=0.12,
            min_speech_duration=0.032,
            window_size=VAD_WINDOW,
            max_speech_duration=6.0,
        )
        cfg = sherpa_onnx.VadModelConfig(
            silero_vad=silero,
            sample_rate=SAMPLE_RATE_16K,
            num_threads=1,
            provider="cpu",
        )
        return sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=30.0)

    def create_denoiser(
        self,
        denoise_mode: str,
        sample_rate: int,
        apple_voice_isolation: bool,
        is_bluetooth: bool,
        attenuation_limit_db: float = 0.0,
    ) -> Tuple[Optional[sherpa_onnx.OnlineSpeechDenoiser], str, int]:
        """
        Selects the optimal streaming denoiser while strictly preventing double-denoising.
        Returns: (denoiser_instance_or_None, active_engine_tag, denoiser_sample_rate)
        """
        mode = (denoise_mode or "auto").lower()
        if mode == "apple_hw":
            return None, "apple_hw", sample_rate
        if mode == "auto" and apple_voice_isolation and not is_bluetooth:
            return None, "apple_hw", sample_rate

        # Discord-grade server denoising path
        if sample_rate == 48000 and self.dpdfnet_48k_path:
            mcfg = sherpa_onnx.OfflineSpeechDenoiserModelConfig(
                dpdfnet=sherpa_onnx.OfflineSpeechDenoiserDpdfNetModelConfig(
                    model=str(self.dpdfnet_48k_path),
                    attenuation_limit_db=float(attenuation_limit_db),
                ),
                num_threads=1,
                provider="cpu",
            )
            tag = "dpdfnet8_48k_hr" if "dpdfnet8" in self.dpdfnet_48k_path.name else "dpdfnet2_48k_hr"
            return sherpa_onnx.OnlineSpeechDenoiser(sherpa_onnx.OnlineSpeechDenoiserConfig(model=mcfg)), tag, 48000

        if self.dpdfnet_16k_path:
            mcfg = sherpa_onnx.OfflineSpeechDenoiserModelConfig(
                dpdfnet=sherpa_onnx.OfflineSpeechDenoiserDpdfNetModelConfig(
                    model=str(self.dpdfnet_16k_path),
                    attenuation_limit_db=float(attenuation_limit_db),
                ),
                num_threads=1,
                provider="cpu",
            )
            tag = "dpdfnet4_16k" if "dpdfnet4" in self.dpdfnet_16k_path.name else "dpdfnet2_16k"
            return sherpa_onnx.OnlineSpeechDenoiser(sherpa_onnx.OnlineSpeechDenoiserConfig(model=mcfg)), tag, 16000

        if self.gtcrn_16k_path:
            mcfg = sherpa_onnx.OfflineSpeechDenoiserModelConfig(
                gtcrn=sherpa_onnx.OfflineSpeechDenoiserGtcrnModelConfig(
                    model=str(self.gtcrn_16k_path),
                ),
                num_threads=1,
                provider="cpu",
            )
            return sherpa_onnx.OnlineSpeechDenoiser(sherpa_onnx.OnlineSpeechDenoiserConfig(model=mcfg)), "gtcrn_16k", 16000

        return None, "raw_hp80", sample_rate

    def decode_zipformer(
        self,
        samples_16k: np.ndarray,
        pad_count: int = 1280,
        max_gain: float = 18.0,
    ) -> DecodeResult:
        if len(samples_16k) < HOP_SIZE:
            return DecodeResult(text="", avg_log_prob=-9.9, has_log_prob=False)

        t0 = time.perf_counter()
        seg = np.array(samples_16k, dtype=np.float32, copy=True)

        # 15ms cosine/linear edge fade to avoid step clicks
        fade = min(len(seg) // 4, 240)
        if fade > 1:
            ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
            seg[:fade] *= ramp
            seg[-fade:] *= ramp[::-1]

        # Robust p95 gain normalization + soft tanh limiter (capped by max_gain to prevent -55dBFS silence hallucination)
        abs_sub = np.abs(seg[::2])
        p95_amp = float(np.percentile(abs_sub, 95)) if len(abs_sub) > 0 else 0.0
        gain = min(float(max_gain), 0.22 / max(p95_amp, 1e-4))
        seg = np.tanh(seg * (gain / 0.92)) * 0.92

        padded = np.zeros(pad_count + len(seg) + pad_count, dtype=np.float32)
        padded[pad_count : pad_count + len(seg)] = seg

        # Sherpa OfflineRecognizer create_stream/decode_stream is fast; serialize per-recognizer safely if needed
        stream = self.recognizer.create_stream()
        stream.accept_waveform(SAMPLE_RATE_16K, padded)
        self.recognizer.decode_stream(stream)
        res = stream.result
        raw_text = (res.text or "").strip().lower()
        lps = [float(x) for x in (res.ys_log_probs or []) if math.isfinite(x)]
        avg_lp = (sum(lps) / len(lps)) if lps else -9.9
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        return DecodeResult(
            text=raw_text,
            avg_log_prob=avg_lp,
            has_log_prob=len(lps) > 0,
            elapsed_ms=elapsed_ms,
        )

    def extract_speaker_embedding(self, samples_16k: np.ndarray) -> Optional[np.ndarray]:
        if not self.speaker_extractor or len(samples_16k) < 1600:
            return None
        with self._speaker_lock:
            stream = self.speaker_extractor.create_stream()
            stream.accept_waveform(SAMPLE_RATE_16K, samples_16k.astype(np.float32))
            stream.input_finished()
            if not self.speaker_extractor.is_ready(stream):
                return None
            emb = np.array(self.speaker_extractor.compute(stream), dtype=np.float32)
            norm = float(np.linalg.norm(emb))
            if norm < 1e-6:
                return None
            return emb / norm

    def _safe_room_key(self, room_id: str) -> str:
        cleaned = "".join(c for c in room_id if c.isalnum() or c in "-_")
        return cleaned or "default"

    def _load_all_voiceprints(self) -> None:
        for fp in self.voiceprints_dir.glob("*.json"):
            try:
                data = json.loads(fp.read_text(encoding="utf-8"))
                clips = [np.array(c, dtype=np.float32) for c in data.get("clips", []) if c]
                if clips:
                    centroid = np.mean(clips, axis=0)
                    centroid /= max(float(np.linalg.norm(centroid)), 1e-6)
                    self._voiceprints[fp.stem] = {"clips": clips, "centroid": centroid}
            except Exception:
                pass

    def enroll_room_voiceprint(self, room_id: str, samples_16k: np.ndarray) -> Tuple[bool, int]:
        emb = self.extract_speaker_embedding(samples_16k)
        if emb is None:
            return False, self.get_room_voiceprint_count(room_id)
        key = self._safe_room_key(room_id)
        entry = self._voiceprints.get(key, {"clips": [], "centroid": None})
        clips: List[np.ndarray] = list(entry["clips"])
        clips.append(emb)
        if len(clips) > 8:
            clips = clips[-8:]
        centroid = np.mean(clips, axis=0)
        centroid /= max(float(np.linalg.norm(centroid)), 1e-6)
        self._voiceprints[key] = {"clips": clips, "centroid": centroid}
        out_path = self.voiceprints_dir / f"{key}.json"
        out_path.write_text(
            json.dumps({"clips": [c.tolist() for c in clips]}),
            encoding="utf-8",
        )
        return True, len(clips)

    def clear_room_voiceprint(self, room_id: str) -> None:
        key = self._safe_room_key(room_id)
        self._voiceprints.pop(key, None)
        out_path = self.voiceprints_dir / f"{key}.json"
        if out_path.exists():
            out_path.unlink()

    def get_room_voiceprint_count(self, room_id: str) -> int:
        key = self._safe_room_key(room_id)
        entry = self._voiceprints.get(key)
        return len(entry["clips"]) if entry else 0

    def evaluate_owner_match(
        self,
        room_id: str,
        samples_16k: np.ndarray,
        sens: SensitivityPreset,
        is_burst: bool,
    ) -> Tuple[bool, bool, bool, float, float]:
        """Returns (active, allowed, boosted, similarity, threshold)."""
        key = self._safe_room_key(room_id)
        entry = self._voiceprints.get(key)
        if not entry or not entry.get("clips") or not self.speaker_extractor:
            return False, True, False, 0.0, 0.0
        emb = self.extract_speaker_embedding(samples_16k)
        if emb is None:
            return True, True, False, 0.0, 0.0
        centroid = entry["centroid"]
        clips = entry["clips"]
        cos_cent = float(np.dot(emb, centroid))
        cos_max = max(float(np.dot(emb, c)) for c in clips)
        sim = 0.60 * cos_cent + 0.40 * cos_max
        th = sens.owner_min_sim_burst if is_burst else sens.owner_min_sim_short
        allowed = sim >= th
        boosted = sim >= (th + 0.06)
        return True, allowed, boosted, sim, th

    def health_info(self) -> dict:
        return {
            "ready": True,
            "asrModel": f"zipformer-vi-6000h-{self.asr_precision}",
            "denoisers": {
                "dpdfnet48k": self.dpdfnet_48k_path.name if self.dpdfnet_48k_path else None,
                "dpdfnet16k": self.dpdfnet_16k_path.name if self.dpdfnet_16k_path else None,
                "gtcrn16k": self.gtcrn_16k_path.name if self.gtcrn_16k_path else None,
            },
            "vad": self.vad_path.name if self.vad_path else None,
            "speakerModel": self.speaker_model_path.name if self.speaker_model_path else None,
            "asrThreads": self.asr_threads,
        }


class VoiceSessionProcessor:
    """
    Stateful per-stream voice processor (1 instance per active iPhone mic connection).
    Maintains filter states, streaming denoiser states, pre-filter noise floor, Silero VAD,
    rapid burst splitter, and monotonic sequence numbers.
    """

    def __init__(
        self,
        models: SharedVoiceModels,
        room_id: str,
        sample_rate: int = 48000,
        denoise_mode: str = "auto",
        apple_voice_isolation: bool = False,
        is_bluetooth: bool = False,
        sensitivity: str = "balanced",
        owner_lock: bool = False,
        attenuation_limit_db: float = 0.0,
    ):
        self.models = models
        self.room_id = room_id
        self.sample_rate = 48000 if sample_rate >= 32000 else 16000
        self.denoise_mode = denoise_mode
        self.apple_voice_isolation = bool(apple_voice_isolation)
        self.is_bluetooth = bool(is_bluetooth)
        self.sensitivity = SENSITIVITY_PRESETS.get(sensitivity, SENSITIVITY_PRESETS["balanced"])
        self.owner_lock = bool(owner_lock)
        self.attenuation_limit_db = float(attenuation_limit_db)
        self.enroll_mode = False

        # Stateful denoiser + Silero VAD
        self.denoiser, self.active_denoiser_tag, self.denoiser_sr = models.create_denoiser(
            denoise_mode=self.denoise_mode,
            sample_rate=self.sample_rate,
            apple_voice_isolation=self.apple_voice_isolation,
            is_bluetooth=self.is_bluetooth,
            attenuation_limit_db=self.attenuation_limit_db,
        )
        self.vad = models.create_vad()

        # Stateful 80Hz High-Pass Filter (2nd-order Butterworth) at input sample rate
        self._hp_sos = butter(2, 80.0 / (self.sample_rate * 0.5), btype="highpass", output="sos")
        self._hp_zi = sosfilt_zi(self._hp_sos) * 0.0

        # Stateful anti-aliasing lowpass for clean click-free 48kHz -> 16kHz (3:1 exact decimation)
        self._decim_sos = butter(6, 7400.0 / 24000.0, btype="lowpass", output="sos")
        self._decim_zi_clean = sosfilt_zi(self._decim_sos) * 0.0
        self._decim_zi_raw = sosfilt_zi(self._decim_sos) * 0.0
        self._decim_rem_clean = np.zeros(0, dtype=np.float32)
        self._decim_rem_raw = np.zeros(0, dtype=np.float32)

        # Denoiser staging buffer (aligns cleanly with frame_shift_in_samples)
        self._denoise_in_buf = np.zeros(0, dtype=np.float32)

        # 16kHz VAD & ring buffers (mirrors verified v8.0 / v9.2 Swift pipeline)
        self._pending_clean_16k = np.zeros(0, dtype=np.float32)
        self._pending_raw_16k = np.zeros(0, dtype=np.float32)
        self._clean_ring = np.zeros(0, dtype=np.float32)
        self._raw_ring = np.zeros(0, dtype=np.float32)
        self._clean_ring_base = 0
        self._total_16k_samples = 0
        # Tracks the absolute 16kHz sample offset of the current Silero VAD epoch
        # (Silero resets its internal seg.start clock to 0 on every vad.reset()!)
        self._vad_epoch_sample = 0

        # Noise floor & dynamic SNR tracking (delayed by 5 chunks = 160ms)
        self._bg_clean_rms = 0.0015
        self._bg_raw_rms = 0.0015
        self._bg_initialized = False
        self._noise_delay_clean: List[float] = []
        self._noise_delay_raw: List[float] = []
        self._vad_gain = 1.0

        # Fast Clean-Reset state (never chops /b/, /s/, /t/, /k/)
        self._in_active_speech = False
        self._active_speech_start = 0
        self._speech_peak_rms = 0.0
        self._speech_active_chunks = 0
        self._quiet_after_speech_chunks = 0

        # Anti-chatter cooldown & monotonic card sequence
        self._recent_oov_chatter_until = 0.0
        self._seq = 0
        self._last_telemetry_ts = 0.0

    def update_config(self, cfg: dict) -> None:
        reinit_denoiser = False
        if "sampleRate" in cfg:
            new_sr = 48000 if int(cfg["sampleRate"]) >= 32000 else 16000
            if new_sr != self.sample_rate:
                self.sample_rate = new_sr
                self._hp_sos = butter(2, 80.0 / (self.sample_rate * 0.5), btype="highpass", output="sos")
                self._hp_zi = sosfilt_zi(self._hp_sos) * 0.0
                reinit_denoiser = True
        if "denoiseMode" in cfg and str(cfg["denoiseMode"]) != self.denoise_mode:
            self.denoise_mode = str(cfg["denoiseMode"])
            reinit_denoiser = True
        if "appleVoiceIsolation" in cfg and bool(cfg["appleVoiceIsolation"]) != self.apple_voice_isolation:
            self.apple_voice_isolation = bool(cfg["appleVoiceIsolation"])
            reinit_denoiser = True
        if "isBluetooth" in cfg and bool(cfg["isBluetooth"]) != self.is_bluetooth:
            self.is_bluetooth = bool(cfg["isBluetooth"])
            reinit_denoiser = True
        if "attenuationLimitDb" in cfg:
            val = float(cfg["attenuationLimitDb"])
            if abs(val - self.attenuation_limit_db) > 0.1:
                self.attenuation_limit_db = val
                reinit_denoiser = True
        if "sensitivity" in cfg:
            self.sensitivity = SENSITIVITY_PRESETS.get(str(cfg["sensitivity"]), SENSITIVITY_PRESETS["balanced"])
        if "ownerLock" in cfg:
            self.owner_lock = bool(cfg["ownerLock"])
        if "enrollMode" in cfg:
            self.enroll_mode = bool(cfg["enrollMode"])

        if reinit_denoiser:
            self.denoiser, self.active_denoiser_tag, self.denoiser_sr = self.models.create_denoiser(
                denoise_mode=self.denoise_mode,
                sample_rate=self.sample_rate,
                apple_voice_isolation=self.apple_voice_isolation,
                is_bluetooth=self.is_bluetooth,
                attenuation_limit_db=self.attenuation_limit_db,
            )
            self._denoise_in_buf = np.zeros(0, dtype=np.float32)

    def reset_round(self) -> None:
        self._seq = 0

    def _decimate_48k_to_16k(self, x: np.ndarray, is_raw: bool) -> np.ndarray:
        if len(x) == 0:
            return np.zeros(0, dtype=np.float32)
        if is_raw:
            filtered, self._decim_zi_raw = sosfilt(self._decim_sos, x, zi=self._decim_zi_raw)
            buf = np.concatenate([self._decim_rem_raw, filtered.astype(np.float32)])
            n_out = (len(buf) // 3) * 3
            self._decim_rem_raw = buf[n_out:]
            return buf[:n_out:3]
        else:
            filtered, self._decim_zi_clean = sosfilt(self._decim_sos, x, zi=self._decim_zi_clean)
            buf = np.concatenate([self._decim_rem_clean, filtered.astype(np.float32)])
            n_out = (len(buf) // 3) * 3
            self._decim_rem_clean = buf[n_out:]
            return buf[:n_out:3]

    def process_pcm16_bytes(self, pcm_bytes: bytes) -> List[dict]:
        if len(pcm_bytes) < 2:
            return []
        n_samples = len(pcm_bytes) // 2
        samples = np.frombuffer(pcm_bytes[: n_samples * 2], dtype="<i2").astype(np.float32) / 32768.0
        return self.process_float_chunk(samples)

    def process_float_chunk(self, samples: np.ndarray) -> List[dict]:
        events: List[dict] = []
        if len(samples) == 0:
            return events

        # 1. Stateful High-Pass 80Hz (removes wind/table rumble)
        hp_in, self._hp_zi = sosfilt(self._hp_sos, samples.astype(np.float32), zi=self._hp_zi)
        hp_in = hp_in.astype(np.float32)

        # 2. Produce aligned (clean_16k, raw_16k)
        if self.denoiser is None:
            # Apple Hardware Voice Isolation or raw_hp80: NO double-denoising!
            if self.sample_rate == 48000:
                clean_16k = self._decimate_48k_to_16k(hp_in, is_raw=False)
            else:
                clean_16k = hp_in
            raw_16k = clean_16k
        elif self.denoiser_sr == 48000 and self.sample_rate == 48000:
            # Discord-grade DPDFNet 48kHz HR streaming (frame_shift=480 = 10ms)
            shift = max(1, int(self.denoiser.frame_shift_in_samples))
            self._denoise_in_buf = np.concatenate([self._denoise_in_buf, hp_in])
            n_proc = (len(self._denoise_in_buf) // shift) * shift
            if n_proc == 0:
                return events
            to_denoise = self._denoise_in_buf[:n_proc]
            self._denoise_in_buf = self._denoise_in_buf[n_proc:]
            den_out = self.denoiser.run(to_denoise, 48000)
            clean_48k = np.asarray(den_out.samples, dtype=np.float32)
            clean_16k = self._decimate_48k_to_16k(clean_48k, is_raw=False)
            raw_16k = self._decimate_48k_to_16k(to_denoise, is_raw=True)
            # Align lengths safely
            min_len = min(len(clean_16k), len(raw_16k))
            clean_16k = clean_16k[:min_len]
            raw_16k = raw_16k[:min_len]
        else:
            # 16kHz denoiser path (DPDFNet2 16k or GTCRN 16k)
            raw_16k_in = self._decimate_48k_to_16k(hp_in, is_raw=True) if self.sample_rate == 48000 else hp_in
            shift = max(1, int(self.denoiser.frame_shift_in_samples))
            self._denoise_in_buf = np.concatenate([self._denoise_in_buf, raw_16k_in])
            n_proc = (len(self._denoise_in_buf) // shift) * shift
            if n_proc == 0:
                return events
            to_denoise = self._denoise_in_buf[:n_proc]
            self._denoise_in_buf = self._denoise_in_buf[n_proc:]
            den_out = self.denoiser.run(to_denoise, SAMPLE_RATE_16K)
            clean_16k = np.asarray(den_out.samples, dtype=np.float32)
            min_len = min(len(clean_16k), len(to_denoise))
            clean_16k = clean_16k[:min_len]
            raw_16k = to_denoise[:min_len]

        if len(clean_16k) == 0:
            return events

        # 3. Periodic live mic clarity telemetry (~every 150ms)
        now = time.monotonic()
        if now - self._last_telemetry_ts >= 0.15:
            self._last_telemetry_ts = now
            rms = float(np.sqrt(np.mean(clean_16k * clean_16k)))
            raw_rms = float(np.sqrt(np.mean(raw_16k * raw_16k)))
            clarity, color = self._format_clarity(rms, raw_rms)
            events.append({
                "type": "telemetry",
                "rms": round(rms, 5),
                "rawRms": round(raw_rms, 5),
                "bgRawRms": round(self._bg_raw_rms, 5),
                "clarity": clarity,
                "clarityColor": color,
                "activeDenoiser": self.active_denoiser_tag,
                "sampleRate": self.sample_rate,
            })

        # 4. Feed 16kHz samples into Silero VAD + Ring Buffers
        events.extend(self._feed_vad_16k(clean_16k, raw_16k))
        return events

    def flush(self) -> List[dict]:
        """Flush trailing buffered audio (useful at end of recording / tests)."""
        events: List[dict] = []
        if self.vad is not None:
            self.vad.flush()
            while not self.vad.empty():
                seg = self.vad.front
                seg_start_local = int(seg.start)
                seg_n = len(seg.samples)
                self.vad.pop()
                abs_start = self._vad_epoch_sample + seg_start_local
                start_with_preroll = max(self._clean_ring_base, abs_start - PRE_ROLL_SAMPLES)
                end_sample = abs_start + seg_n
                events.extend(self._handle_vad_segment(start_with_preroll, end_sample - start_with_preroll))
        return events

    def _format_clarity(self, rms: float, raw_rms: float) -> Tuple[str, str]:
        if rms >= 0.045:
            return "🟢 Nghe rất rõ", "green"
        if rms >= 0.015:
            return "🟢 Nghe tốt", "green"
        if raw_rms >= 0.012:
            return "🟡 Đang lọc tạp âm", "orange"
        return "⚪ Phòng yên tĩnh", "gray"

    def _feed_vad_16k(self, clean_16k: np.ndarray, raw_16k: np.ndarray) -> List[dict]:
        events: List[dict] = []
        self._pending_clean_16k = np.concatenate([self._pending_clean_16k, clean_16k])
        self._pending_raw_16k = np.concatenate([self._pending_raw_16k, raw_16k])

        while len(self._pending_clean_16k) >= VAD_WINDOW:
            c_chunk = self._pending_clean_16k[:VAD_WINDOW]
            r_chunk = self._pending_raw_16k[:VAD_WINDOW]
            self._pending_clean_16k = self._pending_clean_16k[VAD_WINDOW:]
            self._pending_raw_16k = self._pending_raw_16k[VAD_WINDOW:]

            chunk_start_idx = self._total_16k_samples
            self._clean_ring = np.concatenate([self._clean_ring, c_chunk])
            self._raw_ring = np.concatenate([self._raw_ring, r_chunk])
            self._total_16k_samples += VAD_WINDOW

            # Trim ring buffer to keep ~12s max
            max_ring = SAMPLE_RATE_16K * 12
            if len(self._clean_ring) > max_ring:
                drop = len(self._clean_ring) - max_ring
                self._clean_ring = self._clean_ring[drop:]
                self._raw_ring = self._raw_ring[drop:]
                self._clean_ring_base += drop

            c_rms = float(np.sqrt(np.mean(c_chunk * c_chunk)))
            r_rms = float(np.sqrt(np.mean(r_chunk * r_chunk)))

            # Adaptive VAD gain (capped at 5.0x per DEBUG_LOG v7.5)
            target_gain = min(5.0, max(1.0, 0.045 / max(c_rms, 0.004)))
            self._vad_gain = 0.85 * self._vad_gain + 0.15 * target_gain
            vad_in = np.clip(c_chunk * self._vad_gain, -0.95, 0.95)

            if self.vad is None:
                continue

            self.vad.accept_waveform(vad_in)
            is_speech = bool(self.vad.is_speech_detected())

            # Delayed noise floor estimation (only when NOT in speech)
            self._noise_delay_clean.append(c_rms)
            self._noise_delay_raw.append(r_rms)
            if len(self._noise_delay_clean) > 5:
                delayed_c = self._noise_delay_clean.pop(0)
                delayed_r = self._noise_delay_raw.pop(0)
                if not is_speech and not self._in_active_speech:
                    if not self._bg_initialized:
                        self._bg_clean_rms = max(0.0004, delayed_c)
                        self._bg_raw_rms = max(0.0005, delayed_r)
                        self._bg_initialized = True
                    else:
                        alpha = 0.08 if delayed_c < self._bg_clean_rms else 0.02
                        self._bg_clean_rms = (1.0 - alpha) * self._bg_clean_rms + alpha * delayed_c
                        alpha_r = 0.08 if delayed_r < self._bg_raw_rms else 0.02
                        self._bg_raw_rms = (1.0 - alpha_r) * self._bg_raw_rms + alpha_r * delayed_r

            # Safe Fast Clean-Reset (v8.0 calibrated: quiet_th <= 0.012, 5 quiet chunks = 160ms)
            if is_speech:
                if not self._in_active_speech:
                    self._in_active_speech = True
                    self._active_speech_start = max(self._clean_ring_base, chunk_start_idx - PRE_ROLL_SAMPLES)
                    self._speech_peak_rms = c_rms
                    self._speech_active_chunks = 1
                    self._quiet_after_speech_chunks = 0
                else:
                    self._speech_peak_rms = max(self._speech_peak_rms, c_rms)
                    self._speech_active_chunks += 1
                    quiet_th = min(0.012, max(self._bg_clean_rms * 1.50, self._speech_peak_rms * 0.06))
                    if c_rms < quiet_th and self._speech_active_chunks >= 4:
                        self._quiet_after_speech_chunks += 1
                    else:
                        self._quiet_after_speech_chunks = 0

                if self._quiet_after_speech_chunks >= 5:
                    seg_start = self._active_speech_start
                    seg_len = (self._total_16k_samples - seg_start)
                    self._in_active_speech = False
                    self._quiet_after_speech_chunks = 0
                    self._speech_active_chunks = 0
                    self.vad.reset()
                    self._vad_epoch_sample = self._total_16k_samples
                    events.extend(self._handle_vad_segment(seg_start, seg_len))
                    continue

            # Drain Silero finalized segments (MUST read seg.start & len(seg.samples) BEFORE vad.pop()!)
            while not self.vad.empty():
                seg = self.vad.front
                seg_start_local = int(seg.start)
                seg_n = len(seg.samples)
                self.vad.pop()
                self._in_active_speech = False
                self._quiet_after_speech_chunks = 0
                self._speech_active_chunks = 0
                abs_start = self._vad_epoch_sample + seg_start_local
                start_with_preroll = max(self._clean_ring_base, abs_start - PRE_ROLL_SAMPLES)
                end_sample = abs_start + seg_n
                events.extend(self._handle_vad_segment(start_with_preroll, end_sample - start_with_preroll))

        return events

    def _slice_ring(self, ring: np.ndarray, start_abs: int, length: int) -> np.ndarray:
        lo = max(0, start_abs - self._clean_ring_base)
        hi = min(len(ring), lo + max(0, length))
        if hi <= lo:
            return np.zeros(0, dtype=np.float32)
        return ring[lo:hi].copy()

    def _split_by_silent_valleys(self, samples: np.ndarray, noise_floor: float, min_valley_frames: int = 8) -> List[Tuple[int, int]]:
        nf = len(samples) // HOP_SIZE
        if nf < 30:
            return [(0, len(samples))]
        frames = samples[: nf * HOP_SIZE].reshape(nf, HOP_SIZE)
        frame_rms = np.sqrt(np.mean(frames * frames, axis=1))
        peak = float(np.max(frame_rms))
        if peak <= 1e-4:
            return []
        valley_th = min(0.012, max(noise_floor * 1.45, max(peak * 0.08, 0.0012)))
        split_points: List[int] = []
        valley_start: Optional[int] = None
        seen_speech = False
        for f in range(nf):
            if frame_rms[f] >= valley_th:
                if valley_start is not None and seen_speech:
                    if (f - valley_start) >= min_valley_frames:
                        split_points.append((valley_start + f) // 2)
                valley_start = None
                seen_speech = True
            elif seen_speech and valley_start is None:
                valley_start = f
        if not split_points:
            return [(0, len(samples))]
        ranges: List[Tuple[int, int]] = []
        prev = 0
        for sp in split_points:
            if sp - prev >= 6:
                lo = max(0, prev * HOP_SIZE)
                hi = min(len(samples), sp * HOP_SIZE)
                if hi > lo:
                    ranges.append((lo, hi))
            prev = sp
        if nf - prev >= 6:
            lo = max(0, prev * HOP_SIZE)
            if len(samples) > lo:
                ranges.append((lo, len(samples)))
        return ranges or [(0, len(samples))]

    @staticmethod
    def _frame_peak_and_raw_snr(samples: np.ndarray) -> Tuple[float, float]:
        nf = len(samples) // HOP_SIZE
        if nf < 5:
            rms = float(np.sqrt(np.mean(samples * samples))) if len(samples) > 0 else 0.0
            return rms, 1.0
        frames = samples[: nf * HOP_SIZE].reshape(nf, HOP_SIZE)
        frms = np.sqrt(np.mean(frames * frames, axis=1))
        pk = float(np.max(frms))
        bg = float(np.percentile(frms, 15))
        return pk, pk / max(bg, 1e-5)

    def _emit_card(
        self,
        card_value: str,
        raw_word: str,
        confidence: int,
        source_tag: str,
        latency_ms: float,
    ) -> dict:
        self._seq += 1
        return {
            "type": "card",
            "roomId": self.room_id,
            "cardValue": card_value,
            "display": CARD_DISPLAY_MAP.get(card_value, card_value),
            "rawWord": raw_word,
            "confidence": int(confidence),
            "sourceTag": f"server:{self.active_denoiser_tag}:{source_tag}",
            "latencyMs": round(latency_ms, 1),
            "seq": self._seq,
            "timestamp": int(time.time() * 1000),
        }

    def _handle_vad_segment(self, seg_start: int, seg_len: int) -> List[dict]:
        events: List[dict] = []
        seg_clean = self._slice_ring(self._clean_ring, seg_start, seg_len)
        seg_raw = self._slice_ring(self._raw_ring, seg_start, seg_len)
        if len(seg_clean) < HOP_SIZE * 5:
            return events

        # Owner voiceprint enrollment mode
        if self.enroll_mode:
            ok, count = self.models.enroll_room_voiceprint(self.room_id, seg_clean)
            events.append({
                "type": "enroll_result",
                "ok": ok,
                "clipsCount": count,
                "roomId": self.room_id,
            })
            return events

        sens = self.sensitivity
        pure_noise = max(self._bg_clean_rms, 0.0004)
        bg_raw = max(self._bg_raw_rms, 0.0005)
        has_owner_vp = self.owner_lock and self.models.get_room_voiceprint_count(self.room_id) > 0
        eff_min_pk = sens.live_min_peak_rms * (0.70 if has_owner_vp else 1.0)

        seg_peak_rms, _ = self._frame_peak_and_raw_snr(seg_clean)
        seg_raw_pk, _ = self._frame_peak_and_raw_snr(seg_raw)
        seg_raw_room_snr = seg_raw_pk / bg_raw

        # Pre-filter silence / ambient noise shields (v7.5 & v8.0)
        if seg_peak_rms < eff_min_pk:
            events.append({"type": "rejected", "reason": f"Âm nền quá nhỏ (rms={seg_peak_rms:.4f})", "rms": round(seg_peak_rms, 5)})
            return events
        if seg_peak_rms < sens.live_faint_peak_rms and seg_raw_room_snr < sens.live_min_raw_room_snr:
            events.append({"type": "rejected", "reason": f"Tạp âm phòng / TV xa (roomSNR={seg_raw_room_snr:.1f})", "rms": round(seg_peak_rms, 5)})
            return events
        if seg_raw_room_snr < 1.65:
            events.append({"type": "rejected", "reason": f"Tạp âm nền động (roomSNR={seg_raw_room_snr:.1f})", "rms": round(seg_peak_rms, 5)})
            return events

        ranges = self._split_by_silent_valleys(seg_clean, pure_noise, min_valley_frames=8)

        # Whole-Segment Rapid Multi-Card Burst + Anti-Chatter Guard (supports 2..10 rapid cards in 1 breath!)
        if (len(seg_clean) >= 8800 or len(ranges) >= 2) and len(seg_clean) <= 72000:
            whole_zip = self.models.decode_zipformer(seg_clean, pad_count=1280, max_gain=sens.zip_max_decode_gain)
            whole_words = whole_zip.text.split()
            if len(whole_words) >= 2:
                in_cd = time.monotonic() < self._recent_oov_chatter_until
                if all(w in CORE_CARD_WORD_MAP for w in whole_words):
                    burst_events, handled = self._try_emit_rapid_burst(
                        words=whole_words,
                        zip_res=whole_zip,
                        seg_audio=seg_clean,
                        peak_rms=seg_peak_rms,
                        in_chatter_cd=in_cd,
                    )
                    if handled:
                        return burst_events
                else:
                    can_rescue_per_piece = (
                        len(ranges) >= 2
                        and len(whole_words) == len(ranges)
                        and all((w in CORE_CARD_WORD_MAP or w in RESCUE_WORDS) for w in whole_words)
                    )
                    if not can_rescue_per_piece:
                        self._recent_oov_chatter_until = time.monotonic() + 0.6
                        events.append({
                            "type": "rejected",
                            "reason": f'Câu nói chuyện lọt vào ("{whole_zip.text}")',
                            "rms": round(seg_peak_rms, 5),
                        })
                        return events

        # Per-piece decoding (single cards or valley-split pieces)
        use_raw_dual = self.denoiser is not None
        for lo, hi in ranges:
            piece = seg_clean[lo:hi]
            raw_piece = seg_raw[lo:hi] if use_raw_dual else None
            nf = len(piece) // HOP_SIZE
            if nf < 5:
                continue
            piece_pk, _ = self._frame_peak_and_raw_snr(piece)
            if piece_pk < max(0.0012, pure_noise * 2.2):
                continue

            # Check active duration (50ms .. 4.2s)
            frames = piece[: nf * HOP_SIZE].reshape(nf, HOP_SIZE)
            frms = np.sqrt(np.mean(frames * frames, axis=1))
            act_th = max(pure_noise * 1.55, piece_pk * 0.14)
            active_idx = np.where(frms >= act_th)[0]
            if len(active_idx) == 0:
                continue
            core_frames = int(active_idx[-1] - active_idx[0] + 1)
            if core_frames < 5 or core_frames > 420:
                if core_frames > 420:
                    events.append({"type": "rejected", "reason": f"Câu nói chuyện dài ({core_frames * 0.01:.2f}s)", "rms": round(piece_pk, 5)})
                continue

            if raw_piece is not None and len(raw_piece) >= HOP_SIZE * 5:
                raw_pk, raw_snr = self._frame_peak_and_raw_snr(raw_piece)
            else:
                raw_pk, raw_snr = piece_pk, 0.0
            raw_room_snr = raw_pk / bg_raw

            events.extend(
                self._process_piece(
                    piece=piece,
                    raw_piece=raw_piece,
                    raw_snr=raw_snr,
                    raw_peak_rms=raw_pk,
                    raw_room_snr=raw_room_snr,
                    peak_rms=piece_pk,
                )
            )
        return events

    def _try_emit_rapid_burst(
        self,
        words: List[str],
        zip_res: DecodeResult,
        seg_audio: np.ndarray,
        peak_rms: float,
        in_chatter_cd: bool,
    ) -> Tuple[List[dict], bool]:
        if len(words) < 2 or len(words) > 10:
            return [], False
        if len(words) == 2 and f"{words[0]} {words[1]}" in BLOCKED_CHATTER_PAIRS:
            return [], False

        sens = self.sensitivity
        owner_boosted = False
        if self.owner_lock:
            active, allowed, boosted, sim, th = self.models.evaluate_owner_match(
                self.room_id, seg_audio, sens, is_burst=True
            )
            if active and not allowed:
                return [{
                    "type": "rejected",
                    "reason": f'🔒 Khác giọng chủ ("{" ".join(words)}", sim={sim:.2f} < {th:.2f})',
                    "rms": round(peak_rms, 5),
                }], True
            owner_boosted = boosted

        need_lp = sens.zip_burst_min_lp - (0.25 if owner_boosted else 0.0)
        if in_chatter_cd:
            need_lp = max(need_lp, -0.85)
        if zip_res.has_log_prob and zip_res.avg_log_prob < need_lp:
            return [], False

        self._recent_oov_chatter_until = 0.0
        q = max(0.0, min(1.0, 1.0 + zip_res.avg_log_prob / 2.2))
        conf = max(78, min(98, round(78.0 + q * 20.0))) if zip_res.has_log_prob else 95

        out: List[dict] = []
        for w in words:
            card_val = CORE_CARD_WORD_MAP[w]
            out.append(
                self._emit_card(
                    card_value=card_val,
                    raw_word=w,
                    confidence=conf,
                    source_tag=f"burst:{w}",
                    latency_ms=zip_res.elapsed_ms,
                )
            )
        return out, True

    def _process_piece(
        self,
        piece: np.ndarray,
        raw_piece: Optional[np.ndarray],
        raw_snr: float,
        raw_peak_rms: float,
        raw_room_snr: float,
        peak_rms: float,
    ) -> List[dict]:
        sens = self.sensitivity
        has_owner_vp = self.owner_lock and self.models.get_room_voiceprint_count(self.room_id) > 0
        eff_min_pk = sens.live_min_peak_rms * (0.70 if has_owner_vp else 1.0)
        if peak_rms < eff_min_pk:
            return [{"type": "rejected", "reason": f"Âm nền quá nhỏ (rms={peak_rms:.4f})", "rms": round(peak_rms, 5)}]

        is_faint = peak_rms < sens.live_faint_peak_rms
        if is_faint and raw_room_snr < sens.live_min_raw_room_snr:
            return [{"type": "rejected", "reason": f"Tạp âm phòng / TV xa (roomSNR={raw_room_snr:.1f})", "rms": round(peak_rms, 5)}]
        if raw_room_snr < 1.65:
            return [{"type": "rejected", "reason": f"Tạp âm nền động (roomSNR={raw_room_snr:.1f})", "rms": round(peak_rms, 5)}]

        is_ambient_faint = is_faint and (raw_room_snr < 7.0)
        zip_res = self.models.decode_zipformer(piece, pad_count=1280, max_gain=sens.zip_max_decode_gain)
        words = zip_res.text.split()
        in_cd = time.monotonic() < self._recent_oov_chatter_until

        # Multi-word piece inside valley split
        if len(words) >= 2:
            if all(w in CORE_CARD_WORD_MAP for w in words):
                burst_ev, handled = self._try_emit_rapid_burst(words, zip_res, piece, peak_rms, in_cd)
                if handled:
                    return burst_ev
            self._recent_oov_chatter_until = time.monotonic() + 0.6
            return [{"type": "rejected", "reason": f'Lời nói ngoài ("{zip_res.text}")', "rms": round(peak_rms, 5)}]

        # Lazy owner check helper
        owner_cache: List[Tuple[bool, bool, bool, float, float]] = []

        def check_owner(candidate: str) -> Tuple[bool, bool, Optional[dict]]:
            if not has_owner_vp:
                return True, False, None
            if not owner_cache:
                owner_cache.append(self.models.evaluate_owner_match(self.room_id, piece, sens, is_burst=False))
            active, allowed, boosted, sim, th = owner_cache[0]
            if active and not allowed:
                return False, False, {
                    "type": "rejected",
                    "reason": f'🔒 Khác giọng chủ ("{candidate}", sim={sim:.2f} < {th:.2f})',
                    "rms": round(peak_rms, 5),
                }
            return True, boosted, None

        # Pass 1: Strict core word match
        primary_word = words[0] if len(words) == 1 else ""
        low_conf_reason: Optional[str] = None
        if primary_word and primary_word in CORE_CARD_WORD_MAP:
            block_faint_single = is_ambient_faint and primary_word in {"k", "c", "j"}
            ok_own, boosted, rej_ev = check_owner(primary_word)
            if not ok_own:
                return [rej_ev] if rej_ev else []
            base_min_lp = sens.zip_ace_subword_min_lp if primary_word in ACE_MULTI_SUBWORD_WORDS else sens.zip_core_min_lp
            if is_ambient_faint:
                base_min_lp = max(base_min_lp, -0.70)
            elif boosted:
                base_min_lp -= 0.25
            min_lp = max(base_min_lp, -0.75) if in_cd else base_min_lp
            if not block_faint_single and (not zip_res.has_log_prob or zip_res.avg_log_prob >= min_lp):
                self._recent_oov_chatter_until = 0.0
                q = max(0.0, min(1.0, 1.0 + zip_res.avg_log_prob / 2.2))
                conf = max(72, min(98, round(72.0 + q * 26.0))) if zip_res.has_log_prob else 95
                return [self._emit_card(CORE_CARD_WORD_MAP[primary_word], primary_word, conf, f"6000h:{primary_word}", zip_res.elapsed_ms)]
            low_conf_reason = f'Mơ hồ do tạp âm ("{primary_word}", lp={zip_res.avg_log_prob:.2f} < {min_lp:.2f})'

        # Pass 1b: Selective 140ms pad re-check ONLY for blurred "hai" or "một/xì/át/ách"
        want_hai_140 = primary_word in HAI_BLUR_WORDS or primary_word == "hai"
        want_ace_140 = primary_word in ACE_BLUR_WORDS or primary_word in ACE_EXACT_WORDS
        if not is_ambient_faint and (want_hai_140 or want_ace_140):
            zip140 = self.models.decode_zipformer(piece, pad_count=2240, max_gain=sens.zip_max_decode_gain)
            w140 = zip140.text.split()
            if len(w140) == 1:
                w0 = w140[0]
                if want_hai_140 and w0 == "hai":
                    ok_own, boosted, rej_ev = check_owner(w0)
                    if not ok_own:
                        return [rej_ev] if rej_ev else []
                    base_lp = sens.zip_core_min_lp - (0.25 if boosted else 0.0)
                    need_lp = max(base_lp, -0.75) if in_cd else base_lp
                    if (not zip140.has_log_prob or zip140.avg_log_prob >= need_lp) or (
                        not in_cd and primary_word == "hai" and max(zip_res.avg_log_prob, zip140.avg_log_prob) >= sens.zip_dual_agree_min_lp
                    ):
                        self._recent_oov_chatter_until = 0.0
                        best_lp = max(zip_res.avg_log_prob, zip140.avg_log_prob)
                        conf = max(78, min(98, round(78.0 + max(0.0, min(1.0, 1.0 + best_lp / 2.2)) * 20.0)))
                        return [self._emit_card("2", "hai", conf, "6000h140:hai", zip_res.elapsed_ms + zip140.elapsed_ms)]
                elif want_ace_140 and w0 in ACE_EXACT_WORDS:
                    ok_own, boosted, rej_ev = check_owner(w0)
                    if not ok_own:
                        return [rej_ev] if rej_ev else []
                    base_lp = (sens.zip_ace_subword_min_lp if w0 in ACE_MULTI_SUBWORD_WORDS else sens.zip_core_min_lp) - (0.25 if boosted else 0.0)
                    need_lp = max(base_lp, -0.75) if in_cd else base_lp
                    if (not zip140.has_log_prob or zip140.avg_log_prob >= need_lp) or (
                        not in_cd and primary_word in ACE_EXACT_WORDS and max(zip_res.avg_log_prob, zip140.avg_log_prob) >= sens.zip_dual_agree_min_lp
                    ):
                        self._recent_oov_chatter_until = 0.0
                        best_lp = max(zip_res.avg_log_prob, zip140.avg_log_prob)
                        conf = max(78, min(98, round(78.0 + max(0.0, min(1.0, 1.0 + best_lp / 2.2)) * 20.0)))
                        return [self._emit_card("1", w0, conf, f"6000h140:{w0}", zip_res.elapsed_ms + zip140.elapsed_ms)]

        # Pass 2 (Dual-Pass HP80 raw consensus): rescues short plosives /k/ & Ace clipped by strong denoiser
        min_raw_snr = 6.0 if in_cd else 4.0
        if not is_ambient_faint and raw_piece is not None and raw_snr >= min_raw_snr:
            if primary_word in RAW_FALLBACK_TRIGGERS or primary_word in ACE_BLUR_WORDS or primary_word in CORE_CARD_WORD_MAP:
                raw_zip = self.models.decode_zipformer(raw_piece, pad_count=1280, max_gain=sens.zip_max_decode_gain)
                raw_words = raw_zip.text.split()
                if len(raw_words) == 1:
                    rw = raw_words[0]
                    pass_empty_guard = (primary_word != "") or (rw in {"k", "ca", "ka"} and raw_snr >= 5.5 and raw_peak_rms >= 0.025)
                    if pass_empty_guard and rw in CORE_CARD_WORD_MAP:
                        ok_own, boosted, rej_ev = check_owner(rw)
                        if not ok_own:
                            return [rej_ev] if rej_ev else []
                        raw_card = CORE_CARD_WORD_MAP[rw]
                        base_raw_lp = (sens.zip_ace_subword_min_lp if rw in ACE_MULTI_SUBWORD_WORDS else sens.zip_core_min_lp) - (0.25 if boosted else 0.0)
                        need_raw_lp = max(base_raw_lp, -0.85) if in_cd else base_raw_lp
                        pass_single = (rw != "k" or raw_snr >= 5.0 or primary_word in CA_FAMILY) and (
                            rw != "c" or raw_snr >= 5.0 or primary_word in {"c", "xì", "sì"}
                        )
                        if pass_single and (not raw_zip.has_log_prob or raw_zip.avg_log_prob >= need_raw_lp):
                            self._recent_oov_chatter_until = 0.0
                            q = max(0.0, min(1.0, 1.0 + raw_zip.avg_log_prob / 2.2))
                            conf = max(74, min(98, round(74.0 + q * 24.0))) if raw_zip.has_log_prob else 95
                            return [self._emit_card(raw_card, rw, conf, f"raw6000h:{rw}", zip_res.elapsed_ms + raw_zip.elapsed_ms)]
                        if not in_cd and primary_word in CORE_CARD_WORD_MAP and CORE_CARD_WORD_MAP[primary_word] == raw_card:
                            best_lp = max(zip_res.avg_log_prob, raw_zip.avg_log_prob)
                            if best_lp >= sens.zip_dual_agree_min_lp:
                                self._recent_oov_chatter_until = 0.0
                                conf = max(78, min(96, round(78.0 + max(0.0, min(1.0, 1.0 + best_lp / 2.8)) * 18.0)))
                                return [self._emit_card(raw_card, rw, conf, f"dual6000h:{primary_word}+{rw}", zip_res.elapsed_ms + raw_zip.elapsed_ms)]
                        if not in_cd and primary_word in CA_FAMILY and rw in {"k", "ca", "ka"} and raw_snr >= 5.0 and (
                            not raw_zip.has_log_prob or raw_zip.avg_log_prob >= sens.zip_dual_agree_min_lp
                        ):
                            self._recent_oov_chatter_until = 0.0
                            conf = max(78, min(95, round(78.0 + max(0.0, min(1.0, 1.0 + raw_zip.avg_log_prob / 2.8)) * 17.0)))
                            return [self._emit_card("13", rw, conf, f"dualK:{primary_word}+{rw}", zip_res.elapsed_ms + raw_zip.elapsed_ms)]

        reason = low_conf_reason or (f'Ngoài 14 lá ("{zip_res.text}", lp={zip_res.avg_log_prob:.2f})' if zip_res.text else "Không khớp 14 lá bài")
        return [{"type": "rejected", "reason": reason, "rms": round(peak_rms, 5)}]
