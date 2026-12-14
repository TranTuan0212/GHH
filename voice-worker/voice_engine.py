"""
Server1 Voice AI Engine v2 — Ultra-Low-Latency Rolling-Context Progressive ASR
+ Discord-Grade Streaming Denoising (DPDFNet2) + Zero-ITN Vietnamese Card Decoder.

Key engineering upgrades over v1:
  1. Rolling-Context Progressive Decoding (every ~128ms during active speech):
     - Keeps ~2.4s of continuous acoustic context so Zipformer-vi 6000h achieves
       100% accuracy on rapid connected speech (e.g. rec_49: 30/30 vs 20-27/30 isolated!).
     - Commits each card word IMMEDIATELY as soon as its token timestamp is >= 160ms
       behind live edge (or >= 120ms silence tail), so rapid reading pops up card-by-card
       in ~160-240ms instead of waiting 2-4 seconds for the whole breath to finish!
  2. Faster Discord-Grade Denoising (ZERO double-denoising):
     - Default 16kHz stream (32 KB/s, 3x lighter than 48kHz) + `dpdfnet2.onnx` (16kHz
       Dual-Path DeepFilterNet, 3.95ms/20ms chunk — 2x faster CPU than 48kHz HR!).
     - Optional 48kHz HR (`dpdfnet2_48khz_hr.onnx`) if client explicitly streams 48kHz.
     - Automatically bypasses server denoiser when iPhone uses Apple Hardware Voice Isolation.
  3. Card-Dominant Rapid Burst + Strict Anti-Chatter Shield:
     - Never drops an entire 5-card rapid burst if 1 word slips; still rejects ordinary
       Vietnamese conversation (< 60% valid cards in active breath) with 0 FP on silence/fan.
  4. Unique `voiceSessionId` + monotonic `seq` on every card event so App Nhập never drops
     cards after reconnect or across 2 iPhones.
"""

from __future__ import annotations

import json
import math
import os
import tempfile
import threading
import time
import unicodedata
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
from scipy.signal import butter, sosfilt, sosfilt_zi
import sherpa_onnx

SAMPLE_RATE_16K = 16000
VAD_WINDOW = 512  # 32ms @ 16kHz
HOP_SIZE = 160    # 10ms @ 16kHz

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

VALID_CARD_VALUES = set(CARD_DISPLAY_MAP.keys())

CARD_ALIAS_NORMALIZE_MAP: Dict[str, str] = {
    "0": "__hidden__", "__hidden__": "__hidden__",
    "a": "1", "1": "1", "2": "2", "3": "3", "4": "4", "5": "5",
    "6": "6", "7": "7", "8": "8", "9": "9", "10": "10",
    "j": "11", "11": "11", "q": "12", "12": "12", "k": "13", "13": "13",
}

ACE_MULTI_SUBWORD_WORDS = {"xì", "sì", "át", "ách"}
BLOCKED_CHATTER_PAIRS = {"dạ không", "không dạ", "ừ không", "à không"}
# Các từ trong bảng 14 lá trùng với thán từ / đại từ giao tiếp rất hay xuất hiện đứng riêng khi nói chuyện
# (Đã gỡ "bỏ" vì người dùng đọc nhanh "bỏ" / "bỏ không" / "không bỏ" làm lá 0 liên tục)
SOLO_CHATTER_PRONE_WORDS = {"dạ", "tư", "lăm"}
# Từ số lượng đứng liền trước có thể khiến Zipformer Vietnamese LM đổi "mười" nối tiếp thành "mươi"
# (vd: "chín mười" -> "chín mươi", "tám mười" -> "tám mươi", "mười mười" -> "mười mươi")
MUOI_PRECEDING_NUM_WORDS = {
    "hai", "ba", "bốn", "tư", "năm", "lăm", "sáu", "bảy", "bẩy", "tám", "chín", "mười",
}
# Thán từ / từ đệm 1 chữ quá dễ kích hoạt từ hơi thở hoặc câu hội thoại (tuyệt đối không cho lưu làm từ đồng âm)
BLOCKED_ALIAS_WORDS = {
    "a", "à", "á", "ạ", "ả", "ã",
    "ơ", "ờ", "ớ", "ợ", "ở", "ỡ",
    "ư", "ừ", "ứ", "ự", "ử", "ữ",
    "ê", "ề", "ế", "ệ", "ể", "ễ",
    "ô", "ồ", "ố", "ộ", "ổ", "ỗ",
    "u", "ù", "ú", "ụ", "ủ", "ũ",
    "i", "ì", "í", "ị", "ỉ", "ĩ",
    "e", "è", "é", "ẹ", "ẻ", "ẽ",
    "o", "ò", "ó", "ọ", "ỏ", "õ",
    "ừm", "ờm", "hả", "hở", "nhé", "nha", "đi", "đâu", "rồi", "vậy", "thôi", "đây",
}

# Card-specific BPE hotwords ONLY (intentionally excludes common Vietnamese digits MỘT..MƯỜI, KHÔNG, BỎ
# because sherpa-onnx modified_beam_search context_graph collapses early timestamps & log-probs on
# common sequences like "một hai ba" -> ('hai', 0.06s, lp=-5.24) and fights custom aliases like "bò").
HOTWORDS_LIST = [
    "XÌ", "SÌ", "ÁT", "ÁCH",
    "HEO",
    "BỒI", "RI", "GI", "DI", "ZI", "JI",
    "ĐẦM", "QUY",
    "GIÀ", "DÀ", "DẠ", "CA", "KA", "K",
    "ẨN", "ÚP",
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
    owner_min_sim: float


SENSITIVITY_PRESETS: Dict[str, SensitivityPreset] = {
    "strict": SensitivityPreset(
        name="strict",
        live_min_peak_rms=0.015,
        live_faint_peak_rms=0.026,
        live_min_raw_room_snr=4.2,
        zip_max_decode_gain=12.0,
        zip_core_min_lp=-1.20,
        zip_ace_subword_min_lp=-1.75,
        owner_min_sim=0.32,
    ),
    "balanced": SensitivityPreset(
        name="balanced",
        live_min_peak_rms=0.010,
        live_faint_peak_rms=0.020,
        live_min_raw_room_snr=3.5,
        zip_max_decode_gain=14.0,
        zip_core_min_lp=-1.55,
        zip_ace_subword_min_lp=-2.05,
        owner_min_sim=0.27,
    ),
    "sensitive": SensitivityPreset(
        name="sensitive",
        live_min_peak_rms=0.005,
        live_faint_peak_rms=0.012,
        live_min_raw_room_snr=2.6,
        zip_max_decode_gain=18.0,
        zip_core_min_lp=-1.85,
        zip_ace_subword_min_lp=-2.25,
        owner_min_sim=0.22,
    ),
}


@dataclass
class WordSpan:
    word: str
    start_sec: float   # relative to decode buffer start (after removing leading pad)
    end_sec: float
    avg_log_prob: float
    has_log_prob: bool


@dataclass
class DecodeWordsResult:
    words: List[WordSpan]
    text: str
    elapsed_ms: float


class SharedVoiceModels:
    """Thread-safe shared ONNX models loaded once into RAM on AMD EPYC server."""

    def __init__(self, models_dir: Path, data_dir: Path, asr_threads: int = 2):
        self.models_dir = models_dir
        self.data_dir = data_dir
        self.voiceprints_dir = data_dir / "voiceprints"
        self.voiceprints_dir.mkdir(parents=True, exist_ok=True)
        self.aliases_dir = data_dir / "aliases"
        self.aliases_dir.mkdir(parents=True, exist_ok=True)
        self.asr_threads = max(1, asr_threads)
        self._speaker_lock = threading.Lock()
        self._aliases_lock = threading.Lock()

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

        self.vad_path = self._first_existing([
            models_dir / "vad" / "silero_vad.onnx",
            models_dir / "silero_vad.onnx",
        ])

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

        sp_dir = models_dir / "speaker"
        self.speaker_model_path = self._first_existing([
            sp_dir / "3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx",
            sp_dir / "campplus_sv_zh_en_int8.onnx",
        ])

        self.hotwords_file = Path(tempfile.gettempdir()) / "server1_voice_card_hotwords.txt"
        self.hotwords_file.write_text("\n".join(HOTWORDS_LIST) + "\n", encoding="utf-8")

        if not (self.encoder_path and self.decoder_path and self.joiner_path and self.tokens_path.exists()):
            raise FileNotFoundError(
                f"Missing Sherpa Zipformer models in {sh_dir}. Run download_models.py first."
            )

        # Build set of single-token BPE words from tokens.txt so 2+ subword words/aliases
        # (e.g. "bò", "úp", "xì", "át") automatically receive multi-subword tolerance.
        self._single_bpe_words: set = set()
        try:
            for line in self.tokens_path.read_text(encoding="utf-8").splitlines():
                parts = line.split()
                if not parts:
                    continue
                tok = parts[0]
                if tok.startswith("\u2581") or tok.startswith(" "):
                    w_norm = unicodedata.normalize("NFC", tok.lstrip(" \u2581").lower())
                    if w_norm:
                        self._single_bpe_words.add(w_norm)
        except Exception:
            pass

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
            # Keep hotwords_score=1.0: higher values (1.3+) hurt rapid 2x/3x repeat hands (see DEBUG_LOG.md)
            hotwords_score=1.0,
            modeling_unit="bpe" if self.bpe_vocab_path.exists() else "cjkchar",
            bpe_vocab=str(self.bpe_vocab_path) if self.bpe_vocab_path.exists() else "",
            provider="cpu",
        )

        self.speaker_extractor: Optional[sherpa_onnx.SpeakerEmbeddingExtractor] = None
        if self.speaker_model_path:
            sp_cfg = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
                model=str(self.speaker_model_path),
                num_threads=1,
                provider="cpu",
            )
            self.speaker_extractor = sherpa_onnx.SpeakerEmbeddingExtractor(sp_cfg)

        self._voiceprints: Dict[str, dict] = {}
        self._load_all_voiceprints()

        self._room_aliases_by_card: Dict[str, Dict[str, List[str]]] = {}
        self._room_word_maps: Dict[str, Dict[str, str]] = {}
        self._room_aliases_updated_at: Dict[str, int] = {}
        self._load_all_aliases()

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
            min_silence_duration=0.10,
            min_speech_duration=0.032,
            window_size=VAD_WINDOW,
            max_speech_duration=8.0,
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
        """Selects optimal denoiser while strictly preventing double-denoising."""
        mode = (denoise_mode or "auto").lower()
        if mode == "apple_hw":
            return None, "apple_hw", sample_rate
        if mode == "auto" and apple_voice_isolation and not is_bluetooth:
            return None, "apple_hw", sample_rate

        # Prefer fast Discord 16kHz DPDFNet2 when streaming 16kHz (2x faster CPU, 3x less bandwidth!)
        if sample_rate == 16000 and self.dpdfnet_16k_path:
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
            return sherpa_onnx.OnlineSpeechDenoiser(sherpa_onnx.OnlineSpeechDenoiserConfig(model=mcfg)), "dpdfnet2_16k", 16000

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

    def create_gtcrn_guard(self) -> Optional[sherpa_onnx.OnlineSpeechDenoiser]:
        """Lightweight 16kHz GTCRN guard running in parallel with DPDFNet2 to prevent
        stateful RNN over-suppression of isolated loud words after >=1.5s pauses."""
        if not self.gtcrn_16k_path:
            return None
        mcfg = sherpa_onnx.OfflineSpeechDenoiserModelConfig(
            gtcrn=sherpa_onnx.OfflineSpeechDenoiserGtcrnModelConfig(
                model=str(self.gtcrn_16k_path),
            ),
            num_threads=1,
            provider="cpu",
        )
        return sherpa_onnx.OnlineSpeechDenoiser(sherpa_onnx.OnlineSpeechDenoiserConfig(model=mcfg))

    def decode_words_with_timestamps(
        self,
        samples_16k: np.ndarray,
        pad_count: int = 960,
        max_gain: float = 18.0,
    ) -> DecodeWordsResult:
        """
        Decodes audio window with Zipformer-vi 6000h and groups BPE subword tokens into
        exact Vietnamese words with per-word timestamps & per-word average log-prob.
        """
        if len(samples_16k) < HOP_SIZE:
            return DecodeWordsResult(words=[], text="", elapsed_ms=0.0)

        t0 = time.perf_counter()
        seg = np.array(samples_16k, dtype=np.float32, copy=True)

        fade = min(len(seg) // 4, 160)
        if fade > 1:
            ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
            seg[:fade] *= ramp
            seg[-fade:] *= ramp[::-1]

        abs_sub = np.abs(seg[::2])
        p95_amp = float(np.percentile(abs_sub, 95)) if len(abs_sub) > 0 else 0.0
        gain = min(float(max_gain), 0.22 / max(p95_amp, 1e-4))
        seg = np.tanh(seg * (gain / 0.92)) * 0.92

        pad_sec = pad_count / float(SAMPLE_RATE_16K)
        seg_dur = len(seg) / float(SAMPLE_RATE_16K)
        padded = np.zeros(pad_count + len(seg) + pad_count, dtype=np.float32)
        padded[pad_count : pad_count + len(seg)] = seg

        stream = self.recognizer.create_stream()
        stream.accept_waveform(SAMPLE_RATE_16K, padded)
        self.recognizer.decode_stream(stream)
        res = stream.result
        elapsed_ms = (time.perf_counter() - t0) * 1000.0

        tokens = list(res.tokens or [])
        timestamps = list(res.timestamps or [])
        lps = list(res.ys_log_probs or [])

        word_spans: List[WordSpan] = []
        cur_chars: List[str] = []
        cur_ts: List[float] = []
        cur_lps: List[float] = []

        def flush_word() -> None:
            if not cur_chars:
                return
            w = unicodedata.normalize("NFC", "".join(cur_chars).strip().lower())
            if not w:
                cur_chars.clear()
                cur_ts.clear()
                cur_lps.clear()
                return
            t_start = max(0.0, (cur_ts[0] - pad_sec)) if cur_ts else 0.0
            t_end = min(seg_dur, max(t_start, (cur_ts[-1] - pad_sec))) if cur_ts else t_start
            valid_lps = [float(v) for v in cur_lps if math.isfinite(v)]
            avg_lp = (sum(valid_lps) / len(valid_lps)) if valid_lps else -9.9
            new_ws = WordSpan(
                word=w,
                start_sec=t_start,
                end_sec=t_end,
                avg_log_prob=avg_lp,
                has_log_prob=len(valid_lps) > 0,
            )
            # Sherpa Zipformer modified_beam_search occasionally emits a co-located duplicate/prefix
            # ghost token at the exact same onset (e.g. ('không', 0.0, -0.00) + ('không', 0.04, -7.74)).
            # Keep only the stronger span so word count and log-prob gates are not polluted.
            if word_spans:
                prev_ws = word_spans[-1]
                same_or_prefix = (
                    new_ws.word == prev_ws.word
                    or prev_ws.word.startswith(new_ws.word)
                    or new_ws.word.startswith(prev_ws.word)
                )
                if same_or_prefix and abs(new_ws.start_sec - prev_ws.start_sec) <= 0.14:
                    prefer_new = (
                        (new_ws.avg_log_prob > prev_ws.avg_log_prob + 0.35)
                        or (new_ws.word == prev_ws.word and new_ws.avg_log_prob > prev_ws.avg_log_prob)
                    )
                    if prefer_new:
                        word_spans[-1] = new_ws
                    cur_chars.clear()
                    cur_ts.clear()
                    cur_lps.clear()
                    return
            word_spans.append(new_ws)
            cur_chars.clear()
            cur_ts.clear()
            cur_lps.clear()

        for idx, tok in enumerate(tokens):
            ts = float(timestamps[idx]) if idx < len(timestamps) else 0.0
            lp = float(lps[idx]) if idx < len(lps) else float("nan")
            starts_new = tok.startswith(" ") or tok.startswith("\u2581")
            piece = tok.lstrip(" \u2581")
            if starts_new and cur_chars:
                flush_word()
            if piece:
                cur_chars.append(piece)
                cur_ts.append(ts)
                cur_lps.append(lp)
        flush_word()

        # Fallback if tokens empty but text present
        raw_text = unicodedata.normalize("NFC", (res.text or "").strip().lower())
        if not word_spans and raw_text:
            parts = raw_text.split()
            valid_all = [float(v) for v in lps if math.isfinite(v)]
            avg_all = (sum(valid_all) / len(valid_all)) if valid_all else -9.9
            step = seg_dur / max(1, len(parts))
            for idx, w in enumerate(parts):
                word_spans.append(
                    WordSpan(
                        word=w,
                        start_sec=idx * step,
                        end_sec=(idx + 1) * step,
                        avg_log_prob=avg_all,
                        has_log_prob=len(valid_all) > 0,
                    )
                )

        return DecodeWordsResult(words=word_spans, text=raw_text, elapsed_ms=elapsed_ms)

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
        (self.voiceprints_dir / f"{key}.json").write_text(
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
    ) -> Tuple[bool, bool, bool, float, float]:
        key = self._safe_room_key(room_id)
        entry = self._voiceprints.get(key)
        if not entry or not entry.get("clips") or not self.speaker_extractor:
            return False, True, False, 0.0, 0.0
        emb = self.extract_speaker_embedding(samples_16k)
        if emb is None:
            return True, True, False, 0.0, 0.0
        centroid = entry["centroid"]
        clips = entry["clips"]
        sim = 0.60 * float(np.dot(emb, centroid)) + 0.40 * max(float(np.dot(emb, c)) for c in clips)
        th = sens.owner_min_sim
        return True, sim >= th, sim >= (th + 0.06), sim, th

    # MARK: - Per-Room Custom Card Homophones / Aliases ("Học Từ Đồng Âm 10 Lần Lên Server1")
    @staticmethod
    def normalize_card_value(raw_card: str) -> Optional[str]:
        return CARD_ALIAS_NORMALIZE_MAP.get(str(raw_card or "").strip().lower())

    def is_multi_subword(self, word: str) -> bool:
        if not self._single_bpe_words:
            return word in ACE_MULTI_SUBWORD_WORDS
        w_norm = unicodedata.normalize("NFC", str(word or "").strip().lower())
        return (w_norm in ACE_MULTI_SUBWORD_WORDS) or (w_norm not in self._single_bpe_words)

    @staticmethod
    def normalize_alias_word(raw_word: str) -> Optional[str]:
        cleaned = unicodedata.normalize("NFC", str(raw_word or "").strip().lower())
        cleaned = cleaned.strip(".,!?;:\"'()[]{}<>-_/\\")
        if not cleaned or len(cleaned) > 24 or " " in cleaned:
            return None
        return cleaned

    def _rebuild_room_word_map_locked(self, key: str) -> None:
        by_card = self._room_aliases_by_card.get(key, {})
        if not by_card:
            self._room_word_maps.pop(key, None)
            return
        merged = dict(CORE_CARD_WORD_MAP)
        for card_val, words in by_card.items():
            for w in words:
                # Never overwrite a built-in core word that belongs to a DIFFERENT card
                core_owner = CORE_CARD_WORD_MAP.get(w)
                if core_owner is not None and core_owner != card_val:
                    continue
                merged[w] = card_val
        self._room_word_maps[key] = merged

    def _load_all_aliases(self) -> None:
        for fp in self.aliases_dir.glob("*.json"):
            try:
                data = json.loads(fp.read_text(encoding="utf-8"))
                raw_aliases = data.get("aliases", {})
                if not isinstance(raw_aliases, dict):
                    continue
                cleaned_by_card: Dict[str, List[str]] = {}
                for raw_card, raw_words in raw_aliases.items():
                    card_val = self.normalize_card_value(raw_card)
                    if not card_val or not isinstance(raw_words, list):
                        continue
                    valid_words: List[str] = []
                    seen = set()
                    for rw in raw_words:
                        w = self.normalize_alias_word(rw)
                        if not w or w in seen or w in BLOCKED_ALIAS_WORDS:
                            continue
                        core_owner = CORE_CARD_WORD_MAP.get(w)
                        if core_owner is not None and core_owner != card_val:
                            continue
                        seen.add(w)
                        valid_words.append(w)
                    if valid_words:
                        cleaned_by_card[card_val] = valid_words
                if cleaned_by_card:
                    self._room_aliases_by_card[fp.stem] = cleaned_by_card
                    self._room_aliases_updated_at[fp.stem] = int(data.get("updatedAt", 0))
                    self._rebuild_room_word_map_locked(fp.stem)
            except Exception:
                pass

    def get_room_word_map(self, room_id: str) -> Dict[str, str]:
        key = self._safe_room_key(room_id)
        with self._aliases_lock:
            return self._room_word_maps.get(key) or CORE_CARD_WORD_MAP

    def get_room_aliases_info(self, room_id: str) -> dict:
        key = self._safe_room_key(room_id)
        with self._aliases_lock:
            by_card = {k: list(v) for k, v in self._room_aliases_by_card.get(key, {}).items()}
            updated_at = self._room_aliases_updated_at.get(key, 0)
        word_count = sum(len(v) for v in by_card.values())
        return {
            "ok": True,
            "roomId": room_id,
            "aliases": by_card,
            "wordCount": word_count,
            "updatedAt": updated_at,
        }

    def set_room_aliases(
        self,
        room_id: str,
        aliases_by_card: Dict[str, List[str]],
        merge: bool = True,
    ) -> dict:
        key = self._safe_room_key(room_id)
        now_ms = int(time.time() * 1000)
        with self._aliases_lock:
            current: Dict[str, List[str]] = (
                {k: list(v) for k, v in self._room_aliases_by_card.get(key, {}).items()}
                if merge
                else {}
            )
            for raw_card, raw_words in (aliases_by_card or {}).items():
                card_val = self.normalize_card_value(raw_card)
                if not card_val or not isinstance(raw_words, list):
                    continue
                valid_words: List[str] = []
                seen = set()
                for rw in raw_words:
                    w = self.normalize_alias_word(rw)
                    if not w or w in seen or w in BLOCKED_ALIAS_WORDS:
                        continue
                    core_owner = CORE_CARD_WORD_MAP.get(w)
                    if core_owner is not None and core_owner != card_val:
                        continue
                    seen.add(w)
                    valid_words.append(w)
                if valid_words:
                    # Remove any of these words from other custom cards so 1 word maps unambiguously
                    for other_card in list(current.keys()):
                        if other_card != card_val:
                            current[other_card] = [w for w in current[other_card] if w not in seen]
                            if not current[other_card]:
                                current.pop(other_card, None)
                    current[card_val] = valid_words
                else:
                    current.pop(card_val, None)

            if current:
                self._room_aliases_by_card[key] = current
                self._room_aliases_updated_at[key] = now_ms
                self._rebuild_room_word_map_locked(key)
                out_path = self.aliases_dir / f"{key}.json"
                out_path.write_text(
                    json.dumps({"roomId": room_id, "aliases": current, "updatedAt": now_ms}, ensure_ascii=False, indent=2),
                    encoding="utf-8",
                )
            else:
                self._room_aliases_by_card.pop(key, None)
                self._room_word_maps.pop(key, None)
                self._room_aliases_updated_at[key] = now_ms
                out_path = self.aliases_dir / f"{key}.json"
                if out_path.exists():
                    out_path.unlink()

            saved_copy = {k: list(v) for k, v in current.items()}

        return {
            "ok": True,
            "roomId": room_id,
            "aliases": saved_copy,
            "wordCount": sum(len(v) for v in saved_copy.values()),
            "updatedAt": now_ms,
        }

    def delete_room_aliases(self, room_id: str, card_value: Optional[str] = None) -> dict:
        if card_value:
            norm = self.normalize_card_value(card_value)
            if norm:
                return self.set_room_aliases(room_id, {norm: []}, merge=True)
        return self.set_room_aliases(room_id, {}, merge=False)

    def health_info(self) -> dict:
        return {
            "ready": True,
            "engine": "rolling-progressive-v3",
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
    Ultra-low-latency Rolling-Context Progressive Voice Processor (1 per active mic stream).
    Emits cards incrementally DURING rapid continuous speech (zero waiting for breath end),
    while maintaining full ~2.6s acoustic context so rapid sequences achieve ~99-100% accuracy!
    """

    def __init__(
        self,
        models: SharedVoiceModels,
        room_id: str,
        sample_rate: int = 16000,
        denoise_mode: str = "auto",
        apple_voice_isolation: bool = False,
        is_bluetooth: bool = False,
        sensitivity: str = "balanced",
        owner_lock: bool = False,
        attenuation_limit_db: float = 0.0,
        probe_mode: bool = False,
    ):
        self.models = models
        self.room_id = room_id
        self.voice_session_id = uuid.uuid4().hex[:10]
        self.sample_rate = 48000 if sample_rate >= 32000 else 16000
        self.denoise_mode = denoise_mode
        self.apple_voice_isolation = bool(apple_voice_isolation)
        self.is_bluetooth = bool(is_bluetooth)
        self.sensitivity = SENSITIVITY_PRESETS.get(sensitivity, SENSITIVITY_PRESETS["balanced"])
        self.owner_lock = bool(owner_lock)
        self.attenuation_limit_db = float(attenuation_limit_db)
        self.enroll_mode = False
        self.probe_mode = bool(probe_mode)

        self.denoiser, self.active_denoiser_tag, self.denoiser_sr = models.create_denoiser(
            denoise_mode=self.denoise_mode,
            sample_rate=self.sample_rate,
            apple_voice_isolation=self.apple_voice_isolation,
            is_bluetooth=self.is_bluetooth,
            attenuation_limit_db=self.attenuation_limit_db,
        )
        self.guard_denoiser = (
            models.create_gtcrn_guard()
            if (self.denoiser is not None and self.active_denoiser_tag.startswith("dpdfnet"))
            else None
        )
        self.vad = models.create_vad()
        self.guard_vad = models.create_vad() if self.guard_denoiser is not None else None
        self._guard_pool: Optional[ThreadPoolExecutor] = (
            ThreadPoolExecutor(max_workers=1, thread_name_prefix="gtcrn-guard")
            if self.guard_denoiser is not None
            else None
        )

        self._hp_sos = butter(2, 80.0 / (self.sample_rate * 0.5), btype="highpass", output="sos")
        self._hp_zi = sosfilt_zi(self._hp_sos) * 0.0

        self._decim_sos = butter(6, 7400.0 / 24000.0, btype="lowpass", output="sos")
        self._decim_zi_clean = sosfilt_zi(self._decim_sos) * 0.0
        self._decim_zi_raw = sosfilt_zi(self._decim_sos) * 0.0
        self._decim_rem_clean = np.zeros(0, dtype=np.float32)
        self._decim_rem_raw = np.zeros(0, dtype=np.float32)

        self._denoise_in_buf = np.zeros(0, dtype=np.float32)
        self._guard_in_buf = np.zeros(0, dtype=np.float32)
        self._clean_align_buf = np.zeros(0, dtype=np.float32)
        self._guard_align_buf = self._make_raw_align_buf()
        self._raw_align_buf = self._make_raw_align_buf()

        # Continuous 16kHz ring buffers (10s capacity)
        self._pending_clean_16k = np.zeros(0, dtype=np.float32)
        self._pending_guard_16k = np.zeros(0, dtype=np.float32)
        self._pending_raw_16k = np.zeros(0, dtype=np.float32)
        self._clean_ring = np.zeros(0, dtype=np.float32)
        self._guard_ring = np.zeros(0, dtype=np.float32)
        self._raw_ring = np.zeros(0, dtype=np.float32)
        self._ring_base_sample = 0
        self._total_16k_samples = 0

        # Pre-filter & post-filter noise floor estimation (delayed 5 chunks = 160ms)
        self._bg_clean_rms = 0.0015
        self._bg_guard_rms = 0.0015
        self._bg_raw_rms = 0.0015
        self._bg_initialized = False
        self._noise_delay_clean: List[float] = []
        self._noise_delay_guard: List[float] = []
        self._noise_delay_raw: List[float] = []
        self._vad_gain = 1.0
        self._guard_vad_gain = 1.0

        # Rolling-context progressive decoding state
        self._speech_active = False
        self._speech_start_sample = 0
        self._speech_trigger_sample = 0
        self._last_speech_sample = 0
        self._quiet_chunks_after_speech = 0
        self._quiet_chunks_total = 0
        self._energy_quiet_chunks = 0
        self._early_quiet_fired_for_burst = False
        self._chunks_since_last_decode = 0
        self._committed_until_sample = 0
        self._last_emitted_end_sample = 0
        self._last_emitted_word_info: Optional[Tuple[str, int]] = None  # (card_val, abs_sample)
        self._pending_stream_words: List[Tuple[str, int]] = []  # 2-tick stability consensus buffer
        self._recent_chatter_until_sample = 0
        self._breath_emitted_cards = 0  # Cards emitted during the current unbroken speech breath
        self._recent_streak_cards = 0   # Cards emitted within active 2.5s hand streak (survives short 130ms pauses)
        self._last_emitted_at_sample = 0

        # Sequence & telemetry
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
        if "probeMode" in cfg:
            self.probe_mode = bool(cfg["probeMode"])

        if reinit_denoiser:
            self.denoiser, self.active_denoiser_tag, self.denoiser_sr = self.models.create_denoiser(
                denoise_mode=self.denoise_mode,
                sample_rate=self.sample_rate,
                apple_voice_isolation=self.apple_voice_isolation,
                is_bluetooth=self.is_bluetooth,
                attenuation_limit_db=self.attenuation_limit_db,
            )
            self.guard_denoiser = (
                self.models.create_gtcrn_guard()
                if (self.denoiser is not None and self.active_denoiser_tag.startswith("dpdfnet"))
                else None
            )
            self.guard_vad = self.models.create_vad() if self.guard_denoiser is not None else None
            if self.guard_denoiser is not None and self._guard_pool is None:
                self._guard_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="gtcrn-guard")
            elif self.guard_denoiser is None and self._guard_pool is not None:
                self._guard_pool.shutdown(wait=False)
                self._guard_pool = None
            self._denoise_in_buf = np.zeros(0, dtype=np.float32)
            self._guard_in_buf = np.zeros(0, dtype=np.float32)
            self._clean_align_buf = np.zeros(0, dtype=np.float32)
            self._guard_align_buf = self._make_raw_align_buf()
            self._raw_align_buf = self._make_raw_align_buf()
            self._guard_vad_gain = 1.0

    def _make_raw_align_buf(self) -> np.ndarray:
        """
        Pre-seed FIFO delay buffer so `_raw_ring` aligns to 0ms envelope lag with `_clean_ring`
        without dropping any raw samples (DPDFNet2 16k/48k has +40ms = 640-sample STFT lag; GTCRN = 0ms).
        """
        if self.denoiser is not None and self.active_denoiser_tag.startswith("dpdfnet"):
            return np.zeros(640, dtype=np.float32)
        return np.zeros(0, dtype=np.float32)

    def reset_round(self) -> None:
        self._seq = 0
        self.voice_session_id = uuid.uuid4().hex[:10]
        self._committed_until_sample = self._total_16k_samples
        self._last_emitted_end_sample = self._total_16k_samples
        self._last_emitted_word_info = None
        self._pending_stream_words.clear()
        self._recent_chatter_until_sample = 0
        self._speech_trigger_sample = 0
        self._breath_emitted_cards = 0
        self._recent_streak_cards = 0
        self._last_emitted_at_sample = 0
        self._energy_quiet_chunks = 0
        self._early_quiet_fired_for_burst = False

    def close(self) -> None:
        if self._guard_pool is not None:
            try:
                self._guard_pool.shutdown(wait=False)
            except Exception:
                pass
            self._guard_pool = None

    def _decimate_48k_to_16k(self, x: np.ndarray, is_raw: bool) -> np.ndarray:
        if len(x) == 0:
            return np.zeros(0, dtype=np.float32)
        if is_raw:
            filtered, self._decim_zi_raw = sosfilt(self._decim_sos, x, zi=self._decim_zi_raw)
            buf = np.concatenate([self._decim_rem_raw, filtered.astype(np.float32)])
            n_out = (len(buf) // 3) * 3
            self._decim_rem_raw = buf[n_out:]
            return buf[:n_out:3]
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

        hp_in, self._hp_zi = sosfilt(self._hp_sos, samples.astype(np.float32), zi=self._hp_zi)
        hp_in = hp_in.astype(np.float32)

        if self.denoiser is None:
            clean_16k = self._decimate_48k_to_16k(hp_in, is_raw=False) if self.sample_rate == 48000 else hp_in
            guard_16k = clean_16k
            raw_16k = clean_16k
        elif self.denoiser_sr == 48000 and self.sample_rate == 48000:
            shift = max(1, int(self.denoiser.frame_shift_in_samples))
            self._denoise_in_buf = np.concatenate([self._denoise_in_buf, hp_in])
            n_proc = (len(self._denoise_in_buf) // shift) * shift
            if n_proc == 0:
                return events
            to_denoise = self._denoise_in_buf[:n_proc]
            self._denoise_in_buf = self._denoise_in_buf[n_proc:]
            raw_16k_step = self._decimate_48k_to_16k(to_denoise, is_raw=True)
            g_future = None
            if self.guard_denoiser is not None:
                g_shift = max(1, int(self.guard_denoiser.frame_shift_in_samples))
                self._guard_in_buf = np.concatenate([self._guard_in_buf, raw_16k_step])
                ng_proc = (len(self._guard_in_buf) // g_shift) * g_shift
                if ng_proc > 0:
                    g_in_slice = self._guard_in_buf[:ng_proc]
                    self._guard_in_buf = self._guard_in_buf[ng_proc:]
                    if self._guard_pool is not None:
                        g_future = self._guard_pool.submit(self.guard_denoiser.run, g_in_slice, SAMPLE_RATE_16K)
                    else:
                        g_out = np.asarray(self.guard_denoiser.run(g_in_slice, SAMPLE_RATE_16K).samples, dtype=np.float32)
                        self._guard_align_buf = np.concatenate([self._guard_align_buf, g_out])
            clean_48k = np.asarray(self.denoiser.run(to_denoise, 48000).samples, dtype=np.float32)
            clean_16k_step = self._decimate_48k_to_16k(clean_48k, is_raw=False)
            self._clean_align_buf = np.concatenate([self._clean_align_buf, clean_16k_step])
            self._raw_align_buf = np.concatenate([self._raw_align_buf, raw_16k_step])
            if self.guard_denoiser is not None:
                if g_future is not None:
                    g_out = np.asarray(g_future.result().samples, dtype=np.float32)
                    self._guard_align_buf = np.concatenate([self._guard_align_buf, g_out])
                m = min(len(self._clean_align_buf), len(self._guard_align_buf), len(self._raw_align_buf))
                clean_16k = self._clean_align_buf[:m]
                guard_16k = self._guard_align_buf[:m]
                raw_16k = self._raw_align_buf[:m]
                self._clean_align_buf = self._clean_align_buf[m:]
                self._guard_align_buf = self._guard_align_buf[m:]
                self._raw_align_buf = self._raw_align_buf[m:]
            else:
                m = min(len(self._clean_align_buf), len(self._raw_align_buf))
                clean_16k = self._clean_align_buf[:m]
                guard_16k = clean_16k
                raw_16k = self._raw_align_buf[:m]
                self._clean_align_buf = self._clean_align_buf[m:]
                self._raw_align_buf = self._raw_align_buf[m:]
        else:
            raw_16k_in = self._decimate_48k_to_16k(hp_in, is_raw=True) if self.sample_rate == 48000 else hp_in
            shift = max(1, int(self.denoiser.frame_shift_in_samples))
            self._denoise_in_buf = np.concatenate([self._denoise_in_buf, raw_16k_in])
            n_proc = (len(self._denoise_in_buf) // shift) * shift
            if n_proc == 0:
                return events
            to_denoise = self._denoise_in_buf[:n_proc]
            self._denoise_in_buf = self._denoise_in_buf[n_proc:]
            g_future = None
            if self.guard_denoiser is not None:
                g_shift = max(1, int(self.guard_denoiser.frame_shift_in_samples))
                self._guard_in_buf = np.concatenate([self._guard_in_buf, to_denoise])
                ng_proc = (len(self._guard_in_buf) // g_shift) * g_shift
                if ng_proc > 0:
                    g_in_slice = self._guard_in_buf[:ng_proc]
                    self._guard_in_buf = self._guard_in_buf[ng_proc:]
                    if self._guard_pool is not None:
                        # Run GTCRN Guard in parallel with DPDFNet2 on a 2nd CPU core (ONNX releases GIL!)
                        # -> bit-for-bit identical output with ~30% lower wall-clock time per PCM chunk!
                        g_future = self._guard_pool.submit(self.guard_denoiser.run, g_in_slice, SAMPLE_RATE_16K)
                    else:
                        g_out = np.asarray(self.guard_denoiser.run(g_in_slice, SAMPLE_RATE_16K).samples, dtype=np.float32)
                        self._guard_align_buf = np.concatenate([self._guard_align_buf, g_out])
            clean_16k_step = np.asarray(self.denoiser.run(to_denoise, SAMPLE_RATE_16K).samples, dtype=np.float32)
            self._clean_align_buf = np.concatenate([self._clean_align_buf, clean_16k_step])
            self._raw_align_buf = np.concatenate([self._raw_align_buf, to_denoise])
            if self.guard_denoiser is not None:
                if g_future is not None:
                    g_out = np.asarray(g_future.result().samples, dtype=np.float32)
                    self._guard_align_buf = np.concatenate([self._guard_align_buf, g_out])
                m = min(len(self._clean_align_buf), len(self._guard_align_buf), len(self._raw_align_buf))
                clean_16k = self._clean_align_buf[:m]
                guard_16k = self._guard_align_buf[:m]
                raw_16k = self._raw_align_buf[:m]
                self._clean_align_buf = self._clean_align_buf[m:]
                self._guard_align_buf = self._guard_align_buf[m:]
                self._raw_align_buf = self._raw_align_buf[m:]
            else:
                m = min(len(self._clean_align_buf), len(self._raw_align_buf))
                clean_16k = self._clean_align_buf[:m]
                guard_16k = clean_16k
                raw_16k = self._raw_align_buf[:m]
                self._clean_align_buf = self._clean_align_buf[m:]
                self._raw_align_buf = self._raw_align_buf[m:]

        if len(clean_16k) == 0:
            return events

        now = time.monotonic()
        if now - self._last_telemetry_ts >= 0.16:
            self._last_telemetry_ts = now
            rms_c = float(np.sqrt(np.mean(clean_16k * clean_16k)))
            rms_g = float(np.sqrt(np.mean(guard_16k * guard_16k))) if self.guard_denoiser is not None else rms_c
            raw_rms = float(np.sqrt(np.mean(raw_16k * raw_16k)))
            rms = (
                rms_g
                if (self.guard_denoiser is not None and rms_g >= 0.014 and rms_c < rms_g * 0.55 and raw_rms >= max(self._bg_raw_rms, 0.0005) * 2.2)
                else rms_c
            )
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

        events.extend(self._feed_rolling_pipeline(clean_16k, guard_16k, raw_16k))
        return events

    def flush(self) -> List[dict]:
        """Finalize any uncommitted trailing speech at the end of a stream."""
        events: List[dict] = []
        if self._speech_active or self._total_16k_samples > self._committed_until_sample + 1600:
            events.extend(self._decode_and_commit(is_final_pause=True))
            self._speech_active = False
            self._quiet_chunks_after_speech = 0
            self._breath_emitted_cards = 0
        return events

    def _format_clarity(self, rms: float, raw_rms: float) -> Tuple[str, str]:
        if rms >= 0.040:
            return "🟢 Nghe rất rõ", "green"
        if rms >= 0.014:
            return "🟢 Nghe tốt", "green"
        if raw_rms >= 0.012:
            return "🟡 Đang lọc ồn Discord", "orange"
        return "⚪ Phòng yên tĩnh", "gray"

    def _feed_rolling_pipeline(self, clean_16k: np.ndarray, guard_16k: np.ndarray, raw_16k: np.ndarray) -> List[dict]:
        events: List[dict] = []
        self._pending_clean_16k = np.concatenate([self._pending_clean_16k, clean_16k])
        self._pending_guard_16k = np.concatenate([self._pending_guard_16k, guard_16k])
        self._pending_raw_16k = np.concatenate([self._pending_raw_16k, raw_16k])

        while len(self._pending_clean_16k) >= VAD_WINDOW:
            c_chunk = self._pending_clean_16k[:VAD_WINDOW]
            g_chunk = self._pending_guard_16k[:VAD_WINDOW]
            r_chunk = self._pending_raw_16k[:VAD_WINDOW]
            self._pending_clean_16k = self._pending_clean_16k[VAD_WINDOW:]
            self._pending_guard_16k = self._pending_guard_16k[VAD_WINDOW:]
            self._pending_raw_16k = self._pending_raw_16k[VAD_WINDOW:]
            is_last_chunk_in_batch = len(self._pending_clean_16k) < VAD_WINDOW

            chunk_start = self._total_16k_samples
            self._clean_ring = np.concatenate([self._clean_ring, c_chunk])
            self._guard_ring = np.concatenate([self._guard_ring, g_chunk])
            self._raw_ring = np.concatenate([self._raw_ring, r_chunk])
            self._total_16k_samples += VAD_WINDOW

            # Keep up to 10 seconds in ring buffer
            max_ring = SAMPLE_RATE_16K * 10
            if len(self._clean_ring) > max_ring:
                drop = len(self._clean_ring) - max_ring
                self._clean_ring = self._clean_ring[drop:]
                self._guard_ring = self._guard_ring[drop:]
                self._raw_ring = self._raw_ring[drop:]
                self._ring_base_sample += drop

            c_rms = float(np.sqrt(np.mean(c_chunk * c_chunk)))
            g_rms = float(np.sqrt(np.mean(g_chunk * g_chunk))) if self.guard_denoiser is not None else c_rms
            r_rms = float(np.sqrt(np.mean(r_chunk * r_chunk)))

            # Feed primary Silero VAD on DPDFNet2 (adaptive gain capped at 5.0x)
            target_gain = min(5.0, max(1.0, 0.045 / max(c_rms, 0.004)))
            self._vad_gain = 0.85 * self._vad_gain + 0.15 * target_gain
            vad_in = np.clip(c_chunk * self._vad_gain, -0.95, 0.95)

            silero_speech = False
            if self.vad is not None:
                self.vad.accept_waveform(vad_in)
                silero_speech = bool(self.vad.is_speech_detected())
                # Drain Silero internal queue so memory never grows (we drive decoding via rolling window)
                while not self.vad.empty():
                    self.vad.pop()

            dpdf_chunk_crushed = (
                self.guard_denoiser is not None
                and g_rms >= max(0.014, self._bg_guard_rms * 3.5)
                and c_rms < g_rms * 0.55
                and r_rms >= max(self._bg_raw_rms, 0.0005) * 2.2
            )

            # Feed parallel Anti-Crush Guard Silero VAD on GTCRN (immune to DPDFNet2 2s-pause over-suppression!)
            guard_silero_speech = False
            if self.guard_vad is not None:
                g_target_gain = min(5.0, max(1.0, 0.045 / max(g_rms, 0.004)))
                self._guard_vad_gain = 0.85 * self._guard_vad_gain + 0.15 * g_target_gain
                g_vad_in = np.clip(g_chunk * self._guard_vad_gain, -0.95, 0.95)
                self.guard_vad.accept_waveform(g_vad_in)
                raw_g_speech = bool(self.guard_vad.is_speech_detected())
                while not self.guard_vad.empty():
                    self.guard_vad.pop()
                # Only allow GTCRN VAD to open/rescue speech when DPDFNet2 ACTUALLY crushed this chunk
                # (keeps healthy uncrushed speech timing 100% unchanged and 0 FP on 10s heavy fan).
                if raw_g_speech and dpdf_chunk_crushed:
                    guard_silero_speech = True

            eff_c_rms = g_rms if dpdf_chunk_crushed else c_rms
            eff_bg_clean = self._bg_guard_rms if dpdf_chunk_crushed else self._bg_clean_rms

            # Strict Silero VAD onset: non-speech knocks/breaths/rustles NEVER open a speech window!
            # Only use clean energy to hold an already-active speech tail so final consonants aren't clipped.
            energy_hold = eff_c_rms >= max(self.sensitivity.live_min_peak_rms * 0.85, eff_bg_clean * 2.6)
            if self.vad is not None:
                is_chunk_speech = silero_speech or guard_silero_speech or (self._speech_active and energy_hold)
            else:
                is_chunk_speech = energy_hold

            # Track sustained silence (>= 6 chunks = 192ms) before updating noise floor so fast 64ms pause finalize
            # NEVER lets decaying speech tails poison `_bg_raw_rms` under heavy fan noise!
            if is_chunk_speech or energy_hold or self._speech_active:
                self._quiet_chunks_total = 0
            else:
                self._quiet_chunks_total += 1

            # Update delayed pre-filter & post-filter noise floor ONLY during sustained quiet non-speech
            self._noise_delay_clean.append(c_rms)
            self._noise_delay_guard.append(g_rms)
            self._noise_delay_raw.append(r_rms)
            if len(self._noise_delay_clean) > 5:
                dc = self._noise_delay_clean.pop(0)
                dg = self._noise_delay_guard.pop(0)
                dr = self._noise_delay_raw.pop(0)
                if not is_chunk_speech and not energy_hold and not self._speech_active and self._quiet_chunks_total >= 6:
                    if not self._bg_initialized:
                        self._bg_clean_rms = max(0.0004, dc)
                        self._bg_guard_rms = max(0.0004, dg)
                        self._bg_raw_rms = max(0.0005, dr)
                        self._bg_initialized = True
                    else:
                        ac = 0.08 if dc < self._bg_clean_rms else 0.02
                        ag = 0.08 if dg < self._bg_guard_rms else 0.02
                        ar = 0.08 if dr < self._bg_raw_rms else 0.02
                        self._bg_clean_rms = (1.0 - ac) * self._bg_clean_rms + ac * dc
                        self._bg_guard_rms = (1.0 - ag) * self._bg_guard_rms + ag * dg
                        self._bg_raw_rms = (1.0 - ar) * self._bg_raw_rms + ar * dr

            if is_chunk_speech:
                if not self._speech_active:
                    self._speech_active = True
                    # Pre-roll 240ms (3840 samples): Silero VAD triggers ~70-100ms after onset,
                    # so 240ms guarantees ~140-170ms clean air before voiceless initial consonants (/h/, /k/, /t/, /kh/, /ch/, /s/)
                    # without reaching way back into unrelated breaths/clicks.
                    self._speech_trigger_sample = chunk_start
                    self._speech_start_sample = max(self._ring_base_sample, chunk_start - 3840)
                    self._chunks_since_last_decode = 0
                    self._energy_quiet_chunks = 0
                    self._early_quiet_fired_for_burst = False
                self._last_speech_sample = self._total_16k_samples
                self._quiet_chunks_after_speech = 0
                self._chunks_since_last_decode += 1
                if energy_hold or dpdf_chunk_crushed:
                    self._energy_quiet_chunks = 0
                    self._early_quiet_fired_for_burst = False
                else:
                    self._energy_quiet_chunks += 1

                # EARLY QUIET-TAIL SPECULATIVE COMMIT & PROGRESSIVE STREAMING:
                # Only run speculative / progressive Zipformer on the LAST chunk of the current coalesced batch
                # so a CPU hiccup NEVER snowballs into multiple stale mid-batch Zipformer decodes (eliminates 100% CPU spiral!).
                if is_last_chunk_in_batch:
                    uncommitted = self._total_16k_samples - max(self._committed_until_sample, self._speech_trigger_sample - 1920)
                    has_active_flow = (
                        self._breath_emitted_cards >= 1
                        or (self._last_emitted_end_sample > 0 and (self._total_16k_samples - self._last_emitted_end_sample) <= int(SAMPLE_RATE_16K * 6.0))
                    )
                    is_heavy_fan_bg = self._bg_initialized and self._bg_raw_rms >= 0.008
                    if self.denoiser is not None:
                        early_quiet_target = 3 if is_heavy_fan_bg else (2 if has_active_flow else 3)
                    else:
                        early_quiet_target = 4
                    if (
                        not self._early_quiet_fired_for_burst
                        and self._energy_quiet_chunks >= early_quiet_target
                        and uncommitted >= int(SAMPLE_RATE_16K * 0.18)
                    ):
                        self._early_quiet_fired_for_burst = True
                        self._chunks_since_last_decode = 0
                        events.extend(self._decode_and_commit(is_final_pause=False, early_quiet_tail=True))
                    # PROGRESSIVE DECODE: every 3 chunks (96ms) on the freshest chunk of the current batch!
                    elif self._chunks_since_last_decode >= 3 and uncommitted >= int(SAMPLE_RATE_16K * 0.30):
                        self._chunks_since_last_decode = 0
                        events.extend(self._decode_and_commit(is_final_pause=False))
            elif self._speech_active:
                self._quiet_chunks_after_speech += 1
                self._chunks_since_last_decode += 1
                self._energy_quiet_chunks += 1

                # FAST PAUSE FINALIZE: 2 quiet chunks (~64ms) on denoised Discord stream (smooth tail, ~112ms faster Ting!)
                # and 4 quiet chunks (~128ms) on unsmoothed apple_hw (preserves 16/16 on 0.65x slow speech & 11/11 0-phantom on 2_ca_48k).
                pause_quiet_target = 2 if self.denoiser is not None else 4
                if self._quiet_chunks_after_speech >= pause_quiet_target:
                    events.extend(self._decode_and_commit(is_final_pause=True))
                    self._speech_active = False
                    self._quiet_chunks_after_speech = 0
                    self._chunks_since_last_decode = 0
                    self._energy_quiet_chunks = 0
                    self._early_quiet_fired_for_burst = False
                    self._pending_stream_words.clear()
                    self._breath_emitted_cards = 0
                    if self.vad is not None:
                        self.vad.reset()
                    if self.guard_vad is not None:
                        self.guard_vad.reset()
                elif is_last_chunk_in_batch and not self._early_quiet_fired_for_burst:
                    uncommitted = self._total_16k_samples - max(self._committed_until_sample, self._speech_trigger_sample - 1920)
                    has_active_flow = (
                        self._breath_emitted_cards >= 1
                        or (self._last_emitted_end_sample > 0 and (self._total_16k_samples - self._last_emitted_end_sample) <= int(SAMPLE_RATE_16K * 6.0))
                    )
                    is_heavy_fan_bg = self._bg_initialized and self._bg_raw_rms >= 0.008
                    if self.denoiser is not None:
                        early_quiet_target = 3 if is_heavy_fan_bg else (2 if has_active_flow else 3)
                    else:
                        early_quiet_target = 4
                    if self._energy_quiet_chunks >= early_quiet_target and uncommitted >= int(SAMPLE_RATE_16K * 0.18):
                        self._early_quiet_fired_for_burst = True
                        self._chunks_since_last_decode = 0
                        events.extend(self._decode_and_commit(is_final_pause=False, early_quiet_tail=True))

        return events

    def _get_clean_ring(self, use_guard_clean: bool = False) -> Tuple[np.ndarray, float]:
        if use_guard_clean and self.guard_denoiser is not None:
            return self._guard_ring, self._bg_guard_rms
        return self._clean_ring, self._bg_clean_rms

    def _slice_abs(self, ring: np.ndarray, start_abs: int, end_abs: int) -> np.ndarray:
        lo = max(0, start_abs - self._ring_base_sample)
        hi = min(len(ring), end_abs - self._ring_base_sample)
        if hi <= lo:
            return np.zeros(0, dtype=np.float32)
        return ring[lo:hi]

    @staticmethod
    def _peak_rms(samples: np.ndarray) -> float:
        nf = len(samples) // HOP_SIZE
        if nf < 2:
            return float(np.sqrt(np.mean(samples * samples))) if len(samples) > 0 else 0.0
        frames = samples[: nf * HOP_SIZE].reshape(nf, HOP_SIZE)
        return float(np.max(np.sqrt(np.mean(frames * frames, axis=1))))

    def _find_word_acoustic_end(
        self,
        abs_start: int,
        abs_end: int,
        win_end: int,
        next_word_abs_start: Optional[int] = None,
        use_raw_ring: bool = False,
        use_guard_clean: bool = False,
    ) -> int:
        """
        Zipformer single-token BPE words carry point timestamps near syllable ONSET (end_sec == start_sec),
        leaving 150-260ms of vowel/coda tail after `abs_end`. Walk the 10ms RMS envelope on the matching
        decode ring to find the word's true acoustic end without ever crossing into the next rapid word!
        """
        if use_raw_ring:
            ring, bg_floor = self._raw_ring, self._bg_raw_rms
        else:
            ring, bg_floor = self._get_clean_ring(use_guard_clean)
        max_scan = abs_end + int(SAMPLE_RATE_16K * 0.42)
        if next_word_abs_start is not None and next_word_abs_start > abs_end + 320:
            max_scan = min(max_scan, next_word_abs_start - 480)
        scan_end = min(win_end, max(abs_end + 640, max_scan))

        pk_slice = self._slice_abs(
            ring,
            max(self._ring_base_sample, self._last_emitted_end_sample + 160, abs_start - 480),
            min(scan_end, abs_end + 4800),
        )
        peak_e = self._peak_rms(pk_slice)
        if peak_e < 0.002:
            return min(scan_end, abs_end + 640)

        tail = self._slice_abs(ring, abs_end, scan_end)
        nf = len(tail) // HOP_SIZE
        if nf < 3:
            return min(scan_end, abs_end + 640)

        frames = tail[: nf * HOP_SIZE].reshape(nf, HOP_SIZE)
        frms = np.sqrt(np.mean(frames * frames, axis=1))
        quiet_th = max(bg_floor * 2.2, peak_e * 0.16, 0.004)
        peak_idx = int(np.argmax(frms[: min(nf, 28)]))

        quiet_run = 0
        min_after_peak = float(frms[peak_idx])
        found_idx = nf - 1
        for i in range(peak_idx + 1, nf):
            val = float(frms[i])
            if val <= quiet_th:
                quiet_run += 1
                if quiet_run >= 2:
                    found_idx = i
                    break
            else:
                quiet_run = 0
                if val < min_after_peak:
                    min_after_peak = val
                elif min_after_peak <= peak_e * 0.36 and val > min_after_peak * 1.9 and val > peak_e * 0.30:
                    # Next rapid syllable onset detected after valley -> stop well before onset (-20ms)!
                    found_idx = max(peak_idx + 1, i - 2)
                    break

        return min(scan_end, max(abs_end + 640, abs_end + (found_idx + 1) * HOP_SIZE))

    def _has_energy_valley_between(self, pos_a: int, pos_b: int, use_raw_ring: bool = False, use_guard_clean: bool = False) -> bool:
        """Returns True if there is a clear inter-syllable RMS dip between two candidate centers."""
        if pos_b <= pos_a + 640:
            return False
        if use_raw_ring:
            ring, bg_floor = self._raw_ring, self._bg_raw_rms
        else:
            ring, bg_floor = self._get_clean_ring(use_guard_clean)
        seg = self._slice_abs(ring, pos_a + 320, pos_b - 160)
        nf = len(seg) // HOP_SIZE
        if nf < 3:
            return False
        frames = seg[: nf * HOP_SIZE].reshape(nf, HOP_SIZE)
        frms = np.sqrt(np.mean(frames * frames, axis=1))
        pk_a = self._peak_rms(self._slice_abs(ring, pos_a - 640, pos_a + 1280))
        pk_b = self._peak_rms(self._slice_abs(ring, pos_b - 640, pos_b + 1280))
        ref_pk = min(pk_a, pk_b)
        if ref_pk < 0.004:
            return False
        return float(np.min(frms)) <= max(bg_floor * 2.4, ref_pk * 0.25)

    def _find_acoustic_bursts(self, start_abs: int, end_abs: int, use_guard_clean: bool = False) -> List[Tuple[int, int]]:
        """
        Detect distinct spoken syllable bursts (energy peak + >=30ms inter-syllable dip)
        on `_clean_ring` (or `_guard_ring` when DPDFNet2 over-suppressed an isolated loud word).
        """
        c_ring, c_bg = self._get_clean_ring(use_guard_clean)
        seg = self._slice_abs(c_ring, start_abs, end_abs)
        nf = len(seg) // HOP_SIZE
        if nf < 10:
            return []
        frames = seg[: nf * HOP_SIZE].reshape(nf, HOP_SIZE)
        frm = np.sqrt(np.mean(frames * frames, axis=1))
        sm = np.convolve(frm, np.array([0.25, 0.5, 0.25], dtype=np.float32), mode="same")
        pk_all = float(np.max(sm))
        bg = max(c_bg, 0.001)
        on_th = max(bg * 3.0, pk_all * 0.14, 0.012)
        off_th = max(bg * 2.0, pk_all * 0.06, 0.006)
        bursts: List[Tuple[int, int]] = []
        in_b = False
        s0 = 0
        quiet = 0
        for i in range(nf):
            v = float(sm[i])
            if not in_b and v >= on_th:
                in_b = True
                s0 = max(0, i - 3)
                quiet = 0
            elif in_b:
                if v < off_th:
                    quiet += 1
                    if quiet >= 3:
                        e = min(nf, i + 1)
                        if e - s0 >= 10:
                            bursts.append((start_abs + s0 * HOP_SIZE, start_abs + e * HOP_SIZE))
                        in_b = False
                else:
                    quiet = 0
        if in_b and nf - s0 >= 10:
            bursts.append((start_abs + s0 * HOP_SIZE, start_abs + nf * HOP_SIZE))
        return bursts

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
            "voiceSessionId": self.voice_session_id,
            "cardValue": card_value,
            "display": CARD_DISPLAY_MAP.get(card_value, card_value),
            "rawWord": raw_word,
            "confidence": int(confidence),
            "sourceTag": f"server:{self.active_denoiser_tag}:{source_tag}",
            "latencyMs": round(latency_ms, 1),
            "seq": self._seq,
            "timestamp": int(time.time() * 1000),
        }

    def _eval_window(
        self,
        win_start: int,
        win_end: int,
        is_final_pause: bool,
        force_isolated: bool,
        allow_context_lookback: bool,
        sens: SensitivityPreset,
        bg_raw: float,
        has_owner_vp: bool,
        eff_min_pk: float,
        uncomm_pk: float,
        active_word_map: Dict[str, str],
        has_recent_context_global: bool,
        use_raw_asr: bool = False,
        use_guard_clean: bool = False,
        early_quiet_tail: bool = False,
    ) -> dict:
        """
        Read-only evaluation of one staggered time window [win_start, win_end] (Cut A or Cut B)
        for W-pattern dual-window merging. Never mutates session commit state.
        When `use_raw_asr=True`, ASR reads from `_raw_ring` (preserving >2.5kHz fricatives /s/, /kh/, /b/
        in clean/high-SNR rooms) while energy/VAD noise gates still enforce denoised ring.
        When `use_guard_clean=True`, denoised energy/ASR uses `_guard_ring` (GTCRN) because DPDFNet2
        over-suppressed an isolated loud word after a >=1.5s pause.
        """
        empty_res = {
            "dec_words": [],
            "dec_text": "",
            "elapsed_ms": 0.0,
            "win_start": win_start,
            "chatter_reason": None,
            "held_single_word": False,
            "valid_cands": [],
            "rejected_events": [],
            "consume_cands": [],
            "pending_pos": [],
            "first_uncomm_abs_start": None,
            "uncomm_count": 0,
            "uncomm_hit_ratio": 0.0,
            "anchor_idx": None,
        }
        clean_ring_eff, bg_clean_eff = self._get_clean_ring(use_guard_clean)
        asr_ring = self._raw_ring if use_raw_asr else clean_ring_eff
        seg_clean = self._slice_abs(asr_ring, win_start, win_end)
        if len(seg_clean) < int(SAMPLE_RATE_16K * 0.14):
            return empty_res

        dec = self.models.decode_words_with_timestamps(
            seg_clean,
            pad_count=960,
            max_gain=sens.zip_max_decode_gain,
        )
        if not dec.words:
            return empty_res

        def _resolve_word_card(w_idx: int) -> Optional[str]:
            w_txt = dec.words[w_idx].word
            cv = active_word_map.get(w_txt)
            if cv is not None:
                return cv
            # Contextual LM repair: Vietnamese ASR turns rapid "<num> mười" into "<num> mươi"
            # ONLY map "mươi" -> "10" when directly preceded by a numeric card word in the same window.
            if (
                w_txt == "mươi"
                and w_idx > 0
                and dec.words[w_idx - 1].word in MUOI_PRECEDING_NUM_WORDS
            ):
                return "10"
            return None

        win_dur_sec = len(seg_clean) / float(SAMPLE_RATE_16K)
        stable_cutoff_sec = win_dur_sec if (is_final_pause or early_quiet_tail) else max(0.0, win_dur_sec - 0.20)

        window_has_prior_commit = (
            not force_isolated
            and allow_context_lookback
            and self._last_emitted_end_sample > 0
            and self._committed_until_sample > (win_start + int(SAMPLE_RATE_16K * 0.02))
            and self._last_emitted_end_sample >= (win_start - int(SAMPLE_RATE_16K * 0.06))
        )
        token0_is_prior_commit = False
        if window_has_prior_commit and dec.words[0].start_sec <= 0.02:
            tok0 = dec.words[0]
            prev_info = self._last_emitted_word_info
            tok0_same_card = (
                prev_info is not None
                and active_word_map.get(tok0.word) == prev_info[0]
            )
            prev_mid_inside_window = (
                prev_info is not None
                and prev_info[1] >= (win_start - int(SAMPLE_RATE_16K * 0.08))
            )
            token0_is_prior_commit = tok0_same_card or prev_mid_inside_window
        commit_rel_sec = max(0.0, (self._committed_until_sample - win_start) / float(SAMPLE_RATE_16K))

        # Sequence-Anchored Uncommitted Detection (Cut A):
        # When rolling context includes the previously emitted word (last_card, last_mid), anchor directly
        # onto that word in `dec.words` so word N+1 (e.g. "đầm" after "bồi", "mười" after "chín",
        # "sáu" after "năm") is NEVER silently dropped when `acoustic_end + 30ms` overshoots its onset!
        anchor_idx: Optional[int] = None
        last_emit_mid: int = 0
        if window_has_prior_commit and self._last_emitted_word_info is not None:
            last_card, last_emit_mid = self._last_emitted_word_info
            best_anchor_diff = 1 << 30
            for i, w in enumerate(dec.words):
                if _resolve_word_card(i) != last_card:
                    continue
                if i == 0 and w.start_sec <= 0.02:
                    continue
                w_mid = win_start + int((w.start_sec + w.end_sec) * 0.5 * SAMPLE_RATE_16K)
                diff = abs(w_mid - last_emit_mid)
                if diff <= int(SAMPLE_RATE_16K * 0.32) and diff <= best_anchor_diff:
                    best_anchor_diff = diff
                    anchor_idx = i
            if (
                anchor_idx is None
                and token0_is_prior_commit
                and _resolve_word_card(0) == last_card
                and last_emit_mid >= (win_start - int(SAMPLE_RATE_16K * 0.08))
                and (
                    len(dec.words) == 1
                    or (win_start + int(dec.words[1].start_sec * SAMPLE_RATE_16K)) >= (last_emit_mid + int(SAMPLE_RATE_16K * 0.10))
                )
            ):
                anchor_idx = 0

        first_uncomm_abs_start: Optional[int] = None
        candidates: List[Tuple[int, WordSpan, int, int]] = []
        for idx, wsp in enumerate(dec.words):
            if anchor_idx is not None:
                if idx <= anchor_idx:
                    continue
                abs_s = win_start + int(wsp.start_sec * SAMPLE_RATE_16K)
                abs_e = win_start + int(wsp.end_sec * SAMPLE_RATE_16K)
                abs_m = (abs_s + abs_e) // 2
                if abs_m < last_emit_mid + int(SAMPLE_RATE_16K * 0.14):
                    continue
                if first_uncomm_abs_start is None:
                    first_uncomm_abs_start = abs_s
                if wsp.end_sec <= stable_cutoff_sec + 1e-4:
                    candidates.append((idx, wsp, abs_s, abs_e))
            elif idx == 0 and wsp.start_sec <= 0.02:
                if token0_is_prior_commit:
                    continue
                est_start = max(win_start, self._speech_start_sample)
                if len(dec.words) > 1 and dec.words[1].start_sec > 0.12:
                    est_end = min(win_end, win_start + int(dec.words[1].start_sec * SAMPLE_RATE_16K) - int(SAMPLE_RATE_16K * 0.08))
                    est_end = max(est_start, est_end)
                else:
                    est_end = max(est_start, min(win_end, self._last_speech_sample))
                # Anchor est_start to true speech energy onset when VAD opened early on leading room air
                # (prevents Cut A mid=0.74s vs Cut B mid=1.36s splitting one "một" into duplicate A A!).
                if est_end - est_start > int(SAMPLE_RATE_16K * (0.16 if early_quiet_tail else 0.28)):
                    e0_seg = self._slice_abs(clean_ring_eff, est_start, est_end)
                    nf0 = len(e0_seg) // HOP_SIZE
                    if nf0 >= 6:
                        f0_rms = np.sqrt(np.mean(e0_seg[: nf0 * HOP_SIZE].reshape(nf0, HOP_SIZE) ** 2, axis=1))
                        pk0 = float(np.max(f0_rms))
                        th0 = max(bg_clean_eff * 3.0, pk0 * 0.14, 0.012)
                        act0 = np.where(f0_rms >= th0)[0]
                        if len(act0) > 0:
                            raw_e0_start = est_start
                            if est_end - est_start > int(SAMPLE_RATE_16K * 0.28) and int(act0[0]) > 10:
                                est_start = min(est_end - 1280, raw_e0_start + max(0, int(act0[0]) - 8) * HOP_SIZE)
                            if early_quiet_tail and len(dec.words) == 1 and (nf0 - 1 - int(act0[-1])) >= 2:
                                # Trim Silero's 100ms silence-hold tail from est_end so isolated spaced words
                                # reflect true acoustic word end during early_quiet_tail fast-commit!
                                est_end = max(est_start + 1280, min(est_end, raw_e0_start + int(act0[-1]) * HOP_SIZE))
                if first_uncomm_abs_start is None:
                    first_uncomm_abs_start = est_start
                # In Cut B (not allow_context_lookback), if win_start was pulled back into the tail
                # of the already-emitted word (e.g. via onset_safe or comm-20ms) and words[0] is
                # STILL that exact same already-emitted card with no new burst after _last_emitted_end_sample,
                # skip it so Cut B never re-emits the previous word or collides with Cut A's next word!
                if (
                    not allow_context_lookback
                    and not force_isolated
                    and self._last_emitted_word_info is not None
                    and _resolve_word_card(0) == self._last_emitted_word_info[0]
                    and win_start <= self._last_emitted_end_sample + 160
                    and est_start <= self._last_emitted_end_sample + 160
                    and ((est_start + est_end) // 2) <= self._last_emitted_end_sample + 1280
                ):
                    continue
                est_end_rel = (est_end - win_start) / float(SAMPLE_RATE_16K)
                if est_end_rel <= stable_cutoff_sec + 1e-4:
                    candidates.append((idx, wsp, est_start, est_end))
            else:
                mid_sec = (wsp.start_sec + wsp.end_sec) * 0.5
                min_mid = (commit_rel_sec + 0.025) if self._committed_until_sample > win_start else -0.01
                if mid_sec > min_mid:
                    abs_s = win_start + int(wsp.start_sec * SAMPLE_RATE_16K)
                    abs_e = win_start + int(wsp.end_sec * SAMPLE_RATE_16K)
                    if first_uncomm_abs_start is None:
                        first_uncomm_abs_start = abs_s
                    if wsp.end_sec <= stable_cutoff_sec + 1e-4:
                        candidates.append((idx, wsp, abs_s, abs_e))

        uncomm_entries: List[Tuple[int, WordSpan]] = []
        for idx, w in enumerate(dec.words):
            if anchor_idx is not None:
                if idx <= anchor_idx:
                    continue
                w_abs_m = win_start + int((w.start_sec + w.end_sec) * 0.5 * SAMPLE_RATE_16K)
                if w_abs_m < last_emit_mid + int(SAMPLE_RATE_16K * 0.14):
                    continue
            elif idx == 0 and w.start_sec <= 0.02:
                if token0_is_prior_commit:
                    continue
            else:
                mid_s = (w.start_sec + w.end_sec) * 0.5
                if window_has_prior_commit and mid_s <= max(0.0, commit_rel_sec - 0.02):
                    continue
            uncomm_entries.append((idx, w))

        uncomm_card_hits = sum(1 for u_idx, _ in uncomm_entries if _resolve_word_card(u_idx) is not None)
        uncomm_hit_ratio = uncomm_card_hits / float(max(1, len(uncomm_entries)))

        active_streak = self._breath_emitted_cards
        if self._last_emitted_at_sample > 0 and (win_end - self._last_emitted_at_sample) <= int(SAMPLE_RATE_16K * 2.5):
            active_streak = max(active_streak, self._recent_streak_cards)

        if len(uncomm_entries) >= 2:
            if (
                len(uncomm_entries) == 2
                and f"{uncomm_entries[0][1].word} {uncomm_entries[1][1].word}" in BLOCKED_CHATTER_PAIRS
            ):
                return {
                    **empty_res,
                    "dec_words": dec.words,
                    "dec_text": dec.text,
                    "elapsed_ms": dec.elapsed_ms,
                    "chatter_reason": f'Câu hội thoại ("{dec.text}")',
                }
            # Mid-hand tail protection: if the user already emitted >= 2 cards in this active hand streak
            # (even across a brief 130ms breath pause!) and the 2-word tail has 1 crystal-clear card + 1
            # misheard OOV (e.g. "bảy mù" after "4 8 2 6 0"), keep the clear card and skip only the OOV.
            in_breath_tail_salvage = (
                active_streak >= 2
                and len(uncomm_entries) == 2
                and uncomm_card_hits == 1
                and any(
                    _resolve_word_card(u_idx) is not None
                    and uw.word not in SOLO_CHATTER_PRONE_WORDS
                    and ((not uw.has_log_prob) or uw.avg_log_prob >= -0.80)
                    for u_idx, uw in uncomm_entries
                )
            )
            if uncomm_hit_ratio < 0.65 and not in_breath_tail_salvage:
                return {
                    **empty_res,
                    "dec_words": dec.words,
                    "dec_text": dec.text,
                    "elapsed_ms": dec.elapsed_ms,
                    "chatter_reason": f'Câu nói chuyện ("{dec.text}")',
                }
        elif not is_final_pause and not early_quiet_tail and not has_recent_context_global and len(uncomm_entries) <= 1 and self._quiet_chunks_after_speech == 0:
            return {
                **empty_res,
                "dec_words": dec.words,
                "dec_text": dec.text,
                "elapsed_ms": dec.elapsed_ms,
                "held_single_word": True,
                "first_uncomm_abs_start": first_uncomm_abs_start,
            }

        if not candidates:
            return {
                **empty_res,
                "dec_words": dec.words,
                "dec_text": dec.text,
                "elapsed_ms": dec.elapsed_ms,
                "first_uncomm_abs_start": first_uncomm_abs_start,
            }

        old_age_abs = max(win_start, win_end - int(SAMPLE_RATE_16K * 0.75))
        in_chatter_cooldown = win_end < self._recent_chatter_until_sample
        uncomm_oov_count = len(uncomm_entries) - uncomm_card_hits

        valid_cands: List[dict] = []
        rejected_events: List[Tuple[int, int, dict]] = []
        consume_cands: List[int] = []

        for idx, wsp, abs_start, abs_end in candidates:
            # Guard against Zipformer collapsed early-emission artifact (words[1] stacked <= 120ms on words[0]
            # with garbage log-prob < -2.5): never let it emit a bogus Mơ hồ rejection that jumps comm!
            if (
                not is_final_pause
                and idx > 0
                and dec.words[0].start_sec <= 0.02
                and wsp.start_sec <= 0.12
                and wsp.has_log_prob
                and wsp.avg_log_prob < -2.5
            ):
                continue

            abs_mid = (abs_start + abs_end) // 2
            is_old_token = is_final_pause or (abs_end <= old_age_abs)
            next_abs_s = (
                win_start + int(dec.words[idx + 1].start_sec * SAMPLE_RATE_16K)
                if idx + 1 < len(dec.words)
                else None
            )
            acoustic_end = self._find_word_acoustic_end(abs_start, abs_end, win_end, next_abs_s, use_raw_ring=use_raw_asr, use_guard_clean=use_guard_clean)
            word_advance = acoustic_end + 480
            if next_abs_s is not None and next_abs_s > abs_end + 320:
                # Never let word_advance overshoot into the onset of a known rapid next word!
                word_advance = min(word_advance, max(abs_end + 160, next_abs_s - 640))

            resolved_card = _resolve_word_card(idx)
            if resolved_card is None:
                if is_old_token:
                    rejected_events.append((
                        abs_mid,
                        word_advance,
                        {
                            "type": "rejected",
                            "reason": f'Ngoài 14 lá ("{wsp.word}", lp={wsp.avg_log_prob:.2f})',
                            "rms": round(uncomm_pk, 5),
                        },
                    ))
                continue

            if len(uncomm_entries) >= 2 and uncomm_hit_ratio < 0.78:
                strong_in_breath_card = (
                    active_streak >= 2
                    and uncomm_oov_count <= 1
                    and wsp.word not in SOLO_CHATTER_PRONE_WORDS
                    and ((not wsp.has_log_prob) or wsp.avg_log_prob >= -0.80)
                )
                if not strong_in_breath_card:
                    has_nearby_oov = any(
                        (_resolve_word_card(u_idx) is None)
                        and abs(((win_start + int((uw.start_sec + uw.end_sec) * 0.5 * SAMPLE_RATE_16K)) - abs_mid)) <= int(SAMPLE_RATE_16K * 0.48)
                        for u_idx, uw in uncomm_entries
                    )
                    if has_nearby_oov:
                        if is_old_token:
                            consume_cands.append(word_advance)
                        continue

            prev_end_guard = (
                max(self._last_emitted_end_sample, valid_cands[-1]["acoustic_end"])
                if valid_cands
                else self._last_emitted_end_sample
            )
            if anchor_idx is not None and idx > anchor_idx and not valid_cands:
                # Previous word's acoustic_end may have overshot into this anchored new word's onset:
                # clamp prev_end_guard so this new word's own RMS peak is never sliced away!
                prev_end_guard = min(prev_end_guard, max(last_emit_mid + 960, abs_start + 320))
            if idx == 0 and wsp.start_sec <= 0.02:
                w_lo = max(self._ring_base_sample, prev_end_guard + 160, abs_start - 640)
                fwd_cap0 = (next_abs_s - 320) if (next_abs_s is not None and next_abs_s > abs_start + 480) else win_end
                w_hi = min(win_end, fwd_cap0, abs_end + 1600)
            else:
                w_lo = max(self._ring_base_sample, prev_end_guard + 160, abs_start - 960)
                fwd_cap = (next_abs_s - 320) if (next_abs_s is not None and next_abs_s > abs_end + 480) else win_end
                w_hi = min(win_end, fwd_cap, abs_end + 4800)
            w_clean = self._slice_abs(clean_ring_eff, w_lo, w_hi)
            w_raw = self._slice_abs(self._raw_ring, w_lo, w_hi)
            w_pk = self._peak_rms(w_clean)
            w_raw_pk = self._peak_rms(w_raw)
            w_room_snr = w_raw_pk / bg_raw

            if w_pk < eff_min_pk or w_room_snr < 1.65:
                if is_old_token:
                    consume_cands.append(word_advance)
                continue
            # In Cut B starting right at `_committed_until_sample`, a token0 squeezed into <= 150ms
            # before words[1] with only faint decaying-coda energy (< 0.05) is a clipped coda ghost
            # from the already-committed word (e.g. R04 tail of "bốn" -> "một"), NEVER a real rapid word!
            if (
                idx == 0
                and wsp.start_sec <= 0.02
                and not allow_context_lookback
                and self._last_emitted_end_sample > 0
                and win_start <= self._committed_until_sample
                and len(dec.words) > 1
                and dec.words[1].start_sec <= 0.15
                and w_pk < 0.05
            ):
                continue
            is_faint = w_pk < sens.live_faint_peak_rms
            if is_faint and w_room_snr < sens.live_min_raw_room_snr:
                if is_old_token:
                    consume_cands.append(word_advance)
                continue
            is_ambient_faint = is_faint and (w_room_snr < 7.0)
            if is_ambient_faint and wsp.word in {"k", "c", "j"}:
                if is_old_token:
                    consume_cands.append(word_advance)
                continue

            owner_boost = False
            if has_owner_vp:
                o_lo = max(self._ring_base_sample, abs_start - 2400)
                o_hi = min(win_end, abs_end + 2400)
                o_slice = self._slice_abs(clean_ring_eff, o_lo, o_hi)
                active, allowed, boosted, sim, th = self.models.evaluate_owner_match(self.room_id, o_slice, sens)
                if active and not allowed:
                    if is_old_token:
                        rejected_events.append((
                            abs_mid,
                            word_advance,
                            {
                                "type": "rejected",
                                "reason": f'🔒 Khác giọng chủ ("{wsp.word}", sim={sim:.2f} < {th:.2f})',
                                "rms": round(w_pk, 5),
                            },
                        ))
                    continue
                owner_boost = boosted

            has_other_confident_card = any(
                u_idx != idx
                and _resolve_word_card(u_idx) is not None
                and ((not uw.has_log_prob) or uw.avg_log_prob >= -1.80)
                for u_idx, uw in uncomm_entries
            )
            has_multi_card_window = (
                len(uncomm_entries) >= 2
                and uncomm_card_hits >= 2
                and uncomm_hit_ratio >= 0.78
                and has_other_confident_card
            )
            in_card_sequence = (
                (len(valid_cands) > 0 or has_recent_context_global or has_multi_card_window)
                and not in_chatter_cooldown
                and (len(uncomm_entries) <= 1 or uncomm_hit_ratio >= 0.78)
            )

            def _calc_min_lp(word_txt: str) -> float:
                # User confirmed removing strict Mơ hồ (-1.55) for clear real speech (OOV/chatter/fan
                # stay 0 FP via Silero VAD + energy/SNR + 65% chatter gate + trailing-echo gate).
                # Keep strict thresholds ONLY for distant ambient whispers (< 0.020), solo chatter-prone
                # interjections ("dạ/tư/lăm"), chatter cooldown, and extreme garbage tokens (< -3.50).
                is_multi_sub = self.models.is_multi_subword(word_txt)
                if is_ambient_faint:
                    return -0.70
                if not in_card_sequence and len(uncomm_entries) <= 1 and word_txt in SOLO_CHATTER_PRONE_WORDS:
                    return -1.15 if sens.name == "sensitive" else -0.95
                if in_chatter_cooldown:
                    if w_pk >= 0.035 and w_room_snr >= 5.0 and word_txt not in SOLO_CHATTER_PRONE_WORDS:
                        return -2.50
                    return -1.25
                base_floor = -3.75 if (is_multi_sub or owner_boost) else -3.50
                if w_pk >= 0.030 and w_room_snr >= 5.0:
                    return base_floor
                return -2.75 if is_multi_sub else -2.40

            min_lp = _calc_min_lp(wsp.word)
            card_val = resolved_card
            is_custom_alias = (wsp.word not in CORE_CARD_WORD_MAP) and (wsp.word != "mươi")

            tail_ref = (
                (valid_cands[-1]["card_val"], valid_cands[-1]["abs_mid"])
                if valid_cands
                else self._last_emitted_word_info
            )
            is_trailing_echo = False
            if tail_ref is not None:
                prev_val, prev_mid = tail_ref
                gap_tail = abs(abs_mid - prev_mid)
                related_echo = (prev_val == card_val) or (prev_val == "__hidden__" and wsp.word in {"k", "c"})
                if related_echo and gap_tail <= int(SAMPLE_RATE_16K * 0.55) and not self._has_energy_valley_between(prev_mid, abs_mid, use_raw_ring=use_raw_asr, use_guard_clean=use_guard_clean):
                    is_trailing_echo = True

            if is_trailing_echo and wsp.has_log_prob and wsp.avg_log_prob < -1.55:
                if is_old_token:
                    consume_cands.append(word_advance)
                continue

            if wsp.has_log_prob and wsp.avg_log_prob < min_lp:
                rescued_wsp: Optional[WordSpan] = None
                can_isolate_rescue = (
                    not force_isolated
                    and is_old_token
                    and not is_trailing_echo
                    and not is_ambient_faint
                    and w_pk >= 0.05
                    and (has_recent_context_global or window_has_prior_commit or len(valid_cands) > 0 or idx > 0 or has_multi_card_window)
                )
                if can_isolate_rescue:
                    prev_emit_guard = (
                        (valid_cands[-1]["abs_mid"] + 960)
                        if valid_cands
                        else ((self._last_emitted_word_info[1] + 960) if self._last_emitted_word_info is not None else 0)
                    )
                    end_guard = valid_cands[-1]["acoustic_end"] if valid_cands else self._last_emitted_end_sample
                    iso_start = max(
                        self._ring_base_sample,
                        prev_emit_guard,
                        end_guard - 960,
                        abs_start - 2240,
                    )
                    if next_abs_s is not None and next_abs_s > abs_end + 480:
                        iso_end = min(win_end, max(acoustic_end + 1600, next_abs_s - 160))
                    else:
                        iso_end = win_end
                    iso_clean = self._slice_abs(asr_ring, iso_start, iso_end)
                    if len(iso_clean) >= int(SAMPLE_RATE_16K * 0.14):
                        iso_dec = self.models.decode_words_with_timestamps(
                            iso_clean,
                            pad_count=960,
                            max_gain=sens.zip_max_decode_gain,
                        )
                        if iso_dec.words:
                            iso_hits = sum(1 for w in iso_dec.words if w.word in active_word_map)
                            if len(iso_dec.words) == 1 or (iso_hits / len(iso_dec.words)) >= 0.65:
                                cand_rw = max(
                                    (w for w in iso_dec.words if w.word in active_word_map),
                                    key=lambda w: w.avg_log_prob,
                                    default=None,
                                )
                                if cand_rw is not None:
                                    r_min_lp = _calc_min_lp(cand_rw.word)
                                    same_card = active_word_map[cand_rw.word] == card_val
                                    min_req = r_min_lp if same_card else max(r_min_lp, -0.80)
                                    if (not cand_rw.has_log_prob) or cand_rw.avg_log_prob >= min_req:
                                        rescued_wsp = cand_rw

                if rescued_wsp is not None:
                    wsp = rescued_wsp
                    card_val = active_word_map[wsp.word]
                    is_custom_alias = wsp.word not in CORE_CARD_WORD_MAP
                else:
                    if is_old_token:
                        if not is_trailing_echo:
                            rejected_events.append((
                                abs_mid,
                                word_advance,
                                {
                                    "type": "rejected",
                                    "reason": f'Mơ hồ ("{wsp.word}", lp={wsp.avg_log_prob:.2f} < {min_lp:.2f})',
                                    "rms": round(w_pk, 5),
                                },
                            ))
                        else:
                            consume_cands.append(word_advance)
                    continue

            has_distinct_prev_in_win = False
            if idx > 0 and _resolve_word_card(idx - 1) == card_val:
                if idx == 1 and dec.words[0].start_sec <= 0.02:
                    # Zipformer raw timestamp for words[0] is 0.00s; use its true mid position!
                    if valid_cands and valid_cands[-1]["card_val"] == card_val:
                        prev_win_mid = valid_cands[-1]["abs_mid"]
                    elif self._last_emitted_word_info is not None and self._last_emitted_word_info[0] == card_val:
                        prev_win_mid = self._last_emitted_word_info[1]
                    else:
                        prev_win_mid = max(win_start, self._speech_start_sample)
                else:
                    prev_win_mid = win_start + int((dec.words[idx - 1].start_sec + dec.words[idx - 1].end_sec) * 0.5 * SAMPLE_RATE_16K)
                has_distinct_prev_in_win = abs(abs_mid - prev_win_mid) <= int(SAMPLE_RATE_16K * 0.40)

            has_distinct_next_same = (
                idx == 0
                and not allow_context_lookback
                and len(dec.words) >= 2
                and _resolve_word_card(1) == card_val
                and dec.words[1].start_sec >= 0.14
                and ((not wsp.has_log_prob) or wsp.avg_log_prob >= -0.80)
            )

            valid_cands.append({
                "word": wsp.word,
                "card_val": card_val,
                "abs_start": abs_start,
                "abs_end": abs_end,
                "abs_mid": abs_mid,
                "acoustic_end": acoustic_end,
                "word_advance": word_advance,
                "avg_lp": wsp.avg_log_prob,
                "has_lp": wsp.has_log_prob,
                "w_pk": w_pk,
                "w_room_snr": w_room_snr,
                "is_ambient_faint": is_ambient_faint,
                "has_next_word_in_win": (idx + 1 < len(dec.words)),
                "dec_ms": dec.elapsed_ms,
                "is_custom_alias": is_custom_alias,
                "has_distinct_prev_token": has_distinct_prev_in_win or has_distinct_next_same,
            })

        return {
            "dec_words": dec.words,
            "dec_text": dec.text,
            "elapsed_ms": dec.elapsed_ms,
            "win_start": win_start,
            "chatter_reason": None,
            "held_single_word": False,
            "valid_cands": valid_cands,
            "rejected_events": rejected_events,
            "consume_cands": consume_cands,
            "first_uncomm_abs_start": first_uncomm_abs_start,
            "uncomm_count": len(uncomm_entries),
            "uncomm_hit_ratio": uncomm_hit_ratio,
            "anchor_idx": anchor_idx,
        }

    def _decode_and_commit(
        self,
        is_final_pause: bool,
        force_isolated: bool = False,
        early_quiet_tail: bool = False,
    ) -> List[dict]:
        """
        Full Staggered Dual-Window W-Decoder (A + complementary 50%-shifted B):
        Evaluates two phase-shifted windows over live audio so boundaries clipped in Cut A
        fall safely inside the center of Cut B (and vice versa), merges & deduplicates by
        absolute position, and runs 2-Tick Consensus + anti-chatter filtering.
        """
        events: List[dict] = []
        win_end = self._total_16k_samples

        has_recent_context = (
            not force_isolated
            and self._last_emitted_end_sample > 0
            and (self._speech_start_sample - self._last_emitted_end_sample) <= int(SAMPLE_RATE_16K * 1.5)
        )
        # On speculative `early_quiet_tail`, when >= 0.35s silence separates this new card from the prior card,
        # decode ONLY the tight ~0.6s window around the new word (cuts Zipformer latency & CPU in half!).
        # Uncertain speech safely falls back to `is_final_pause` with full 1.35s rolling context.
        early_tight_isolated = (
            early_quiet_tail
            and has_recent_context
            and (self._speech_start_sample - self._last_emitted_end_sample) >= int(SAMPLE_RATE_16K * 0.35)
        )
        if has_recent_context and not early_tight_isolated:
            frontier = max(self._committed_until_sample, self._speech_start_sample)
            # Keep ~1.35s rolling context behind frontier (covers slow 0.65x speech while NEVER
            # pinning to `_speech_start_sample` 3.6s ago which poisons Zipformer LM on R04/H04!)
            win_start_a = max(
                self._ring_base_sample,
                frontier - int(SAMPLE_RATE_16K * 1.35),
                win_end - int(SAMPLE_RATE_16K * 2.4),
            )
        else:
            win_start_a = max(
                self._ring_base_sample,
                self._committed_until_sample,
                self._speech_start_sample - int(SAMPLE_RATE_16K * 0.08),
                win_end - int(SAMPLE_RATE_16K * 2.6),
            )

        seg_clean = self._slice_abs(self._clean_ring, win_start_a, win_end)
        if len(seg_clean) < int(SAMPLE_RATE_16K * 0.14):
            return events

        # Enrollment mode
        if self.enroll_mode and is_final_pause:
            enroll_slice = self._slice_abs(self._clean_ring, self._speech_start_sample, win_end)
            ok, count = self.models.enroll_room_voiceprint(self.room_id, enroll_slice)
            self._committed_until_sample = win_end
            self._last_emitted_end_sample = win_end
            return [{"type": "enroll_result", "ok": ok, "clipsCount": count, "roomId": self.room_id}]

        sens = self.sensitivity
        bg_raw = max(self._bg_raw_rms, 0.0005)
        has_owner_vp = self.owner_lock and self.models.get_room_voiceprint_count(self.room_id) > 0
        eff_min_pk = sens.live_min_peak_rms * (0.70 if has_owner_vp else 1.0)

        # Quick gate strictly on UNCOMMITTED audio tail
        uncomm_start = max(win_start_a, self._committed_until_sample)
        uncomm_clean = self._slice_abs(self._clean_ring, uncomm_start, win_end)
        uncomm_guard = self._slice_abs(self._guard_ring, uncomm_start, win_end) if self.guard_denoiser is not None else uncomm_clean
        uncomm_raw = self._slice_abs(self._raw_ring, uncomm_start, win_end)
        uncomm_clean_pk = self._peak_rms(uncomm_clean)
        uncomm_guard_pk = self._peak_rms(uncomm_guard) if self.guard_denoiser is not None else uncomm_clean_pk
        uncomm_raw_pk = self._peak_rms(uncomm_raw)
        uncomm_room_snr = uncomm_raw_pk / bg_raw

        # Anti-Crush Guard: detect when DPDFNet2 stateful RNN mistakenly crushes a loud isolated word
        # after a >=1.5s pause (e.g. raw=0.17 -> clean=0.002..0.018 while GTCRN preserves 0.14+!).
        # When triggered, seamlessly route energy/envelope & denoised ASR to aligned `_guard_ring` (GTCRN)
        # with zero phase-mixing and zero impact on heavy-fan suppression when DPDFNet2 is healthy.
        dpdf_crushed = (
            self.guard_denoiser is not None
            and uncomm_guard_pk >= max(eff_min_pk, 0.015)
            and uncomm_clean_pk < uncomm_guard_pk * 0.55
            and uncomm_room_snr >= 2.2
        )
        uncomm_pk = uncomm_guard_pk if dpdf_crushed else uncomm_clean_pk
        eff_clean_ring, eff_bg_clean_val = self._get_clean_ring(dpdf_crushed)

        if uncomm_pk < eff_min_pk or uncomm_room_snr < 1.65:
            if is_final_pause:
                self._pending_stream_words.clear()
            return events
        if uncomm_pk < sens.live_faint_peak_rms and uncomm_room_snr < sens.live_min_raw_room_snr:
            if is_final_pause:
                self._pending_stream_words.clear()
            return events

        active_word_map = self.models.get_room_word_map(self.room_id)

        # SNR-Adaptive ASR source selection (anti-distortion for DPDFNet2):
        # DPDFNet2 attenuates ~65% of >2.5kHz fricative energy (/s/, /kh/) in clean/quiet rooms.
        # Keep denoised VAD + energy/noise gates 100% active (0 FP on fan/room),
        # while feeding crisp un-warped `_raw_ring` to Zipformer ASR when the room is quiet & SNR is high.
        use_raw_primary = (
            self.denoiser is not None
            and self._bg_initialized
            and bg_raw < 0.006
            and uncomm_room_snr >= 14.0
        )

        # PROBE MODE (Học Từ Đồng Âm 10 Lần): giữ nguyên cơ chế 1 luồng trả từ thật AI nghe được
        if self.probe_mode:
            probe_seg = self._slice_abs(self._raw_ring if use_raw_primary else eff_clean_ring, win_start_a, win_end)
            dec = self.models.decode_words_with_timestamps(
                probe_seg,
                pad_count=960,
                max_gain=sens.zip_max_decode_gain,
            )
            if not dec.words:
                if is_final_pause:
                    self._pending_stream_words.clear()
                return events
            win_dur_sec = len(probe_seg) / float(SAMPLE_RATE_16K)
            stable_cutoff_sec = win_dur_sec if is_final_pause else max(0.0, win_dur_sec - 0.28)
            window_has_prior_commit = (
                not force_isolated
                and has_recent_context
                and self._last_emitted_end_sample > 0
                and self._committed_until_sample > (win_start_a + int(SAMPLE_RATE_16K * 0.02))
                and self._last_emitted_end_sample >= (win_start_a - int(SAMPLE_RATE_16K * 0.06))
            )
            commit_rel_sec = max(0.0, (self._committed_until_sample - win_start_a) / float(SAMPLE_RATE_16K))
            candidates: List[Tuple[int, WordSpan, int, int]] = []
            for idx, wsp in enumerate(dec.words):
                if idx == 0 and wsp.start_sec <= 0.02:
                    if window_has_prior_commit:
                        continue
                    est_start = max(win_start_a, self._speech_start_sample)
                    if len(dec.words) > 1 and dec.words[1].start_sec > 0.12:
                        est_end = max(est_start, min(win_end, win_start_a + int(dec.words[1].start_sec * SAMPLE_RATE_16K) - int(SAMPLE_RATE_16K * 0.08)))
                    else:
                        est_end = max(est_start, min(win_end, self._last_speech_sample))
                    if ((est_end - win_start_a) / float(SAMPLE_RATE_16K)) <= stable_cutoff_sec + 1e-4:
                        candidates.append((idx, wsp, est_start, est_end))
                else:
                    mid_sec = (wsp.start_sec + wsp.end_sec) * 0.5
                    min_mid = (commit_rel_sec + 0.025) if self._committed_until_sample > win_start_a else -0.01
                    if wsp.end_sec <= stable_cutoff_sec + 1e-4 and mid_sec > min_mid:
                        candidates.append((idx, wsp, win_start_a + int(wsp.start_sec * SAMPLE_RATE_16K), win_start_a + int(wsp.end_sec * SAMPLE_RATE_16K)))
            if not candidates:
                if is_final_pause:
                    self._pending_stream_words.clear()
                return events
            prev_pending = list(self._pending_stream_words)
            next_pending: List[Tuple[str, int]] = []
            max_committed_abs = self._committed_until_sample
            emitted_probe = False
            for idx, wsp, abs_start, abs_end in candidates:
                abs_mid = (abs_start + abs_end) // 2
                next_abs_s = (
                    win_start_a + int(dec.words[idx + 1].start_sec * SAMPLE_RATE_16K)
                    if idx + 1 < len(dec.words)
                    else None
                )
                acoustic_end = self._find_word_acoustic_end(abs_start, abs_end, win_end, next_abs_s, use_raw_ring=use_raw_primary, use_guard_clean=dpdf_crushed)
                word_advance = acoustic_end + 480
                if idx == 0:
                    w_lo = max(self._ring_base_sample, self._last_emitted_end_sample + 160, abs_start - 640)
                    w_hi = min(win_end, abs_end + 1600)
                else:
                    w_lo = max(self._ring_base_sample, self._last_emitted_end_sample + 160, abs_start - 960)
                    fwd_cap = (next_abs_s - 320) if (next_abs_s is not None and next_abs_s > abs_end + 480) else win_end
                    w_hi = min(win_end, fwd_cap, abs_end + 4800)
                w_clean = self._slice_abs(eff_clean_ring, w_lo, w_hi)
                w_raw = self._slice_abs(self._raw_ring, w_lo, w_hi)
                w_pk = self._peak_rms(w_clean)
                w_room_snr = self._peak_rms(w_raw) / bg_raw
                if w_pk < eff_min_pk or w_room_snr < 1.65:
                    if is_final_pause:
                        max_committed_abs = max(max_committed_abs, word_advance)
                    continue
                norm_w = self.models.normalize_alias_word(wsp.word)
                if not norm_w:
                    max_committed_abs = max(max_committed_abs, word_advance)
                    continue
                if not is_final_pause:
                    matched_prev = any(
                        pw == norm_w and abs(abs_mid - pmid) <= int(SAMPLE_RATE_16K * 0.24)
                        for pw, pmid in prev_pending
                    )
                    if not matched_prev:
                        next_pending.append((norm_w, abs_mid))
                        continue
                if self._last_emitted_word_info is not None:
                    prev_w, prev_mid = self._last_emitted_word_info
                    if prev_w == norm_w and abs(abs_mid - prev_mid) < int(SAMPLE_RATE_16K * 0.22):
                        max_committed_abs = max(max_committed_abs, word_advance)
                        continue
                self._last_emitted_word_info = (norm_w, abs_mid)
                self._last_emitted_end_sample = max(self._last_emitted_end_sample, acoustic_end)
                max_committed_abs = max(max_committed_abs, word_advance)
                emitted_probe = True
                events.append({
                    "type": "probe_word",
                    "roomId": self.room_id,
                    "word": norm_w,
                    "matchedCard": active_word_map.get(norm_w),
                    "coreCard": CORE_CARD_WORD_MAP.get(norm_w),
                    "isCoreWord": norm_w in CORE_CARD_WORD_MAP,
                    "isBlockedAlias": norm_w in BLOCKED_ALIAS_WORDS,
                    "logProb": round(wsp.avg_log_prob, 2),
                    "rms": round(w_pk, 5),
                    "latencyMs": round(dec.elapsed_ms, 1),
                    "timestamp": int(time.time() * 1000),
                })
            if is_final_pause:
                self._pending_stream_words.clear()
                if emitted_probe:
                    safe_tail = min(win_end - 1280, self._last_speech_sample)
                    max_committed_abs = max(max_committed_abs, safe_tail)
            else:
                self._pending_stream_words = next_pending
            self._committed_until_sample = max_committed_abs
            return events

        # ---- FULL STAGGERED DUAL-WINDOW (CHỮ W): CUT A + PHASE-SHIFTED CUT B ----
        res_a = self._eval_window(
            win_start=win_start_a,
            win_end=win_end,
            is_final_pause=is_final_pause,
            force_isolated=force_isolated,
            allow_context_lookback=(has_recent_context and not early_tight_isolated),
            sens=sens,
            bg_raw=bg_raw,
            has_owner_vp=has_owner_vp,
            eff_min_pk=eff_min_pk,
            uncomm_pk=uncomm_pk,
            active_word_map=active_word_map,
            has_recent_context_global=has_recent_context,
            use_raw_asr=use_raw_primary,
            use_guard_clean=dpdf_crushed,
            early_quiet_tail=early_quiet_tail,
        )

        # Fast-path skip of redundant Cut B when Cut A already produced crystal-clear card(s):
        # 1) Early speculative quiet-tail pass (always lightweight 1-pass Cut A; uncertain speech falls back to is_final_pause)
        # 2) Isolated single-card utterances (<= 0.95s window, avg_lp >= -0.45)
        # 3) Anchored live-context single-card utterances (cards #2..#15 spaced ~1-1.5s apart -> saves ~45-55ms/card!)
        # 4) Ultra-clean continuous streaming ticks where all candidates are high-confidence cards (0 OOV/chatter)
        uncomm_span_samples = win_end - max(self._committed_until_sample, self._speech_start_sample)
        a_single_crisp = (
            res_a["chatter_reason"] is None
            and len(res_a["rejected_events"]) == 0
            and len(res_a["valid_cands"]) == 1
            and res_a["valid_cands"][0]["word"] not in SOLO_CHATTER_PRONE_WORDS
            and ((not res_a["valid_cands"][0]["has_lp"]) or res_a["valid_cands"][0]["avg_lp"] >= -0.45)
        )
        a_stream_all_crisp = (
            not is_final_pause
            and res_a["chatter_reason"] is None
            and len(res_a["rejected_events"]) == 0
            and len(res_a["valid_cands"]) >= 1
            and res_a["uncomm_hit_ratio"] >= 0.99
            and all(
                c["word"] not in SOLO_CHATTER_PRONE_WORDS
                and ((not c["has_lp"]) or c["avg_lp"] >= -0.45)
                for c in res_a["valid_cands"]
            )
        )
        skip_redundant_cut_b = (
            early_quiet_tail
            or a_stream_all_crisp
            or (
                is_final_pause
                and a_single_crisp
                and not has_recent_context
                and len(res_a["dec_words"]) == 1
                and (win_end - win_start_a) <= int(SAMPLE_RATE_16K * 0.95)
            )
            or (
                is_final_pause
                and a_single_crisp
                and has_recent_context
                and res_a["anchor_idx"] is not None
                and res_a["uncomm_count"] == 1
                and uncomm_span_samples <= int(SAMPLE_RATE_16K * 0.95)
                and res_a["valid_cands"][0]["w_pk"] >= max(eff_min_pk, 0.025)
            )
        )

        # Compute complementary 50%-shifted Cut B start (never reach deep back into already-committed words,
        # and NEVER slice into the consonant onset of the first uncommitted word spotted by Cut A!)
        win_start_b: Optional[int] = None
        if not force_isolated and not skip_redundant_cut_b:
            prev_guard = (self._last_emitted_word_info[1] + 960) if self._last_emitted_word_info is not None else 0
            commit_floor = max(
                self._ring_base_sample,
                prev_guard,
                self._committed_until_sample - 320,
                self._last_emitted_end_sample - 320,
            )
            first_new_a = res_a.get("first_uncomm_abs_start")
            if first_new_a is not None and has_recent_context:
                onset_safe = max(self._ring_base_sample, prev_guard, first_new_a - int(SAMPLE_RATE_16K * 0.10))
                if onset_safe < commit_floor:
                    commit_floor = onset_safe
            if has_recent_context:
                cand_b = max(
                    commit_floor,
                    self._speech_start_sample - int(SAMPLE_RATE_16K * 0.14),
                    win_end - int(SAMPLE_RATE_16K * 3.0),
                )
                if (
                    abs(cand_b - win_start_a) >= int(SAMPLE_RATE_16K * 0.14)
                    and (win_end - cand_b) >= int(SAMPLE_RATE_16K * 0.22)
                    and self._peak_rms(self._slice_abs(eff_clean_ring, cand_b, win_end)) >= eff_min_pk
                ):
                    win_start_b = cand_b
                elif len(res_a["dec_words"]) >= 2 and res_a["dec_words"][1].start_sec > 0.16:
                    cand_b2 = min(
                        win_end - int(SAMPLE_RATE_16K * 0.18),
                        win_start_a + max(int(SAMPLE_RATE_16K * 0.16), int(res_a["dec_words"][1].start_sec * SAMPLE_RATE_16K) - int(SAMPLE_RATE_16K * 0.14)),
                    )
                    cand_b2 = max(cand_b2, commit_floor)
                    if abs(cand_b2 - win_start_a) >= int(SAMPLE_RATE_16K * 0.14) and (win_end - cand_b2) >= int(SAMPLE_RATE_16K * 0.18):
                        win_start_b = cand_b2
            else:
                if len(res_a["dec_words"]) >= 2 and res_a["dec_words"][1].start_sec > 0.16:
                    cand_b = min(
                        win_end - int(SAMPLE_RATE_16K * 0.18),
                        win_start_a + max(int(SAMPLE_RATE_16K * 0.16), int(res_a["dec_words"][1].start_sec * SAMPLE_RATE_16K) - int(SAMPLE_RATE_16K * 0.14)),
                    )
                    if abs(cand_b - win_start_a) >= int(SAMPLE_RATE_16K * 0.14) and (win_end - cand_b) >= int(SAMPLE_RATE_16K * 0.18):
                        win_start_b = cand_b
                else:
                    cand_left = max(commit_floor, win_start_a - int(SAMPLE_RATE_16K * 0.10))
                    if (win_start_a - cand_left) >= int(SAMPLE_RATE_16K * 0.08):
                        win_start_b = cand_left

        res_b: Optional[dict] = None
        if win_start_b is not None and (win_end - win_start_b) >= int(SAMPLE_RATE_16K * 0.14):
            res_b = self._eval_window(
                win_start=win_start_b,
                win_end=win_end,
                is_final_pause=is_final_pause,
                force_isolated=force_isolated,
                allow_context_lookback=False,
                sens=sens,
                bg_raw=bg_raw,
                has_owner_vp=has_owner_vp,
                eff_min_pk=eff_min_pk,
                uncomm_pk=uncomm_pk,
                active_word_map=active_word_map,
                has_recent_context_global=has_recent_context,
                use_raw_asr=use_raw_primary,
                use_guard_clean=dpdf_crushed,
            )

        can_raw_crosscheck = (
            self.denoiser is not None
            and not use_raw_primary
            and not force_isolated
            and uncomm_room_snr >= 4.5
        )
        res_raw_cc: Optional[dict] = None
        res_guard_cc: Optional[dict] = None

        # Anti-chatter arbitration across Cut A & Cut B:
        # Never let a cropped Cut B single-word bypass Cut A's multi-word OOV chatter block;
        # only override if Cut B spans >= 2 words with 100% high-confidence cards!
        if res_a["chatter_reason"] is not None:
            b_clean_override = (
                res_b is not None
                and res_b["chatter_reason"] is None
                and len(res_b["dec_words"]) >= 2
                and len(res_b["valid_cands"]) == len(res_b["dec_words"])
                and min(c["avg_lp"] for c in res_b["valid_cands"]) >= -1.20
            )
            raw_clean_override = False
            if not b_clean_override and can_raw_crosscheck and self._breath_emitted_cards >= 1:
                res_raw_cc = self._eval_window(
                    win_start=win_start_a,
                    win_end=win_end,
                    is_final_pause=is_final_pause,
                    force_isolated=force_isolated,
                    allow_context_lookback=has_recent_context,
                    sens=sens,
                    bg_raw=bg_raw,
                    has_owner_vp=has_owner_vp,
                    eff_min_pk=eff_min_pk,
                    uncomm_pk=uncomm_pk,
                    active_word_map=active_word_map,
                    has_recent_context_global=has_recent_context,
                    use_raw_asr=True,
                    use_guard_clean=dpdf_crushed,
                )
                raw_clean_override = (
                    res_raw_cc["chatter_reason"] is None
                    and len(res_raw_cc["dec_words"]) >= 2
                    and len(res_raw_cc["valid_cands"]) == len(res_raw_cc["dec_words"])
                    and min(c["avg_lp"] for c in res_raw_cc["valid_cands"]) >= -1.00
                )
            if not b_clean_override and not raw_clean_override:
                self._pending_stream_words.clear()
                if is_final_pause:
                    self._breath_emitted_cards = 0
                    self._recent_streak_cards = 0
                    self._recent_chatter_until_sample = max(
                        self._recent_chatter_until_sample, win_end + int(SAMPLE_RATE_16K * 1.00)
                    )
                    safe_tail = min(win_end - 1280, self._last_speech_sample)
                    self._committed_until_sample = max(self._committed_until_sample, safe_tail)
                    return [{"type": "rejected", "reason": res_a["chatter_reason"], "rms": round(uncomm_pk, 5)}]
                return events
            if raw_clean_override and res_raw_cc is not None:
                res_a = res_raw_cc
                res_b = None
            else:
                # Discard noisy A, promote clean B
                res_a = {**res_a, "valid_cands": [], "rejected_events": [], "consume_cands": [], "chatter_reason": None}

        if (
            res_b is not None
            and res_b["chatter_reason"] is not None
            and len(res_a["valid_cands"]) == 0
        ):
            self._pending_stream_words.clear()
            if is_final_pause:
                self._breath_emitted_cards = 0
                self._recent_streak_cards = 0
                self._recent_chatter_until_sample = max(
                    self._recent_chatter_until_sample, win_end + int(SAMPLE_RATE_16K * 1.00)
                )
                safe_tail = min(win_end - 1280, self._last_speech_sample)
                self._committed_until_sample = max(self._committed_until_sample, safe_tail)
                return [{"type": "rejected", "reason": res_b["chatter_reason"], "rms": round(uncomm_pk, 5)}]
            return events

        if res_a["held_single_word"] and not (res_b is not None and len(res_b["valid_cands"]) >= 2):
            return events

        # Merge valid candidates from Cut A & Cut B (W-Merger: deduplicate overlapping detections)
        raw_pool: List[dict] = [{**c, "src": "A", "merged_srcs": {"A"}} for c in res_a["valid_cands"]]
        if res_b is not None and res_b["chatter_reason"] is None:
            raw_pool.extend({**c, "src": "B", "merged_srcs": {"B"}} for c in res_b["valid_cands"])

        # Anti-Crush Partial/Empty Cross-Check (GTCRN):
        # Even when overall window wasn't below 0.55x, if DPDFNet2 suppressed a word enough to return
        # empty `dec_words` at pause or partially crushed an OOV burst (< 0.72x GTCRN), verify on GTCRN!
        if (
            self.guard_denoiser is not None
            and not dpdf_crushed
            and not use_raw_primary
            and not force_isolated
            and uncomm_guard_pk >= max(eff_min_pk, 0.015)
            and uncomm_room_snr >= 2.5
        ):
            empty_pause_miss = is_final_pause and len(res_a["dec_words"]) == 0 and len(raw_pool) == 0
            existing_mids_g = [c["abs_mid"] for c in raw_pool]
            crushed_oov_mids: List[int] = []
            for rej_mid, _, rej_ev in res_a["rejected_events"]:
                if not str(rej_ev.get("reason", "")).startswith("Ngoài 14 lá"):
                    continue
                if any(abs(rej_mid - em) <= int(SAMPLE_RATE_16K * 0.26) for em in existing_mids_g):
                    continue
                loc_c = self._peak_rms(self._slice_abs(self._clean_ring, rej_mid - 2400, rej_mid + 2400))
                loc_g = self._peak_rms(self._slice_abs(self._guard_ring, rej_mid - 2400, rej_mid + 2400))
                if loc_g >= max(eff_min_pk, 0.015) and loc_c < loc_g * 0.72:
                    crushed_oov_mids.append(rej_mid)
            if empty_pause_miss or crushed_oov_mids:
                res_guard_cc = self._eval_window(
                    win_start=win_start_a,
                    win_end=win_end,
                    is_final_pause=is_final_pause,
                    force_isolated=force_isolated,
                    allow_context_lookback=has_recent_context,
                    sens=sens,
                    bg_raw=bg_raw,
                    has_owner_vp=has_owner_vp,
                    eff_min_pk=eff_min_pk,
                    uncomm_pk=uncomm_guard_pk,
                    active_word_map=active_word_map,
                    has_recent_context_global=has_recent_context,
                    use_raw_asr=False,
                    use_guard_clean=True,
                )
                if res_guard_cc["chatter_reason"] is None:
                    for gc in res_guard_cc["valid_cands"]:
                        if (
                            gc["word"] not in SOLO_CHATTER_PRONE_WORDS
                            and ((not gc["has_lp"]) or gc["avg_lp"] >= -1.10)
                            and (
                                empty_pause_miss
                                or any(abs(gc["abs_mid"] - om) <= int(SAMPLE_RATE_16K * 0.24) for om in crushed_oov_mids)
                            )
                        ):
                            raw_pool.append({**gc, "src": "G", "merged_srcs": {"G"}})

        # Smart Raw Cross-Check for DPDFNet2 OOV distortion or empty decode in moderate noise
        if can_raw_crosscheck and res_raw_cc is None and (res_a["rejected_events"] or (is_final_pause and len(res_a["dec_words"]) == 0 and len(raw_pool) == 0)):
            existing_mids = [c["abs_mid"] for c in raw_pool]
            unrescued_oov_mids = [
                rej_mid
                for rej_mid, _, rej_ev in res_a["rejected_events"]
                if str(rej_ev.get("reason", "")).startswith("Ngoài 14 lá")
                and not any(abs(rej_mid - em) <= int(SAMPLE_RATE_16K * 0.26) for em in existing_mids)
            ]
            empty_raw_rescue = is_final_pause and len(res_a["dec_words"]) == 0 and len(raw_pool) == 0
            if unrescued_oov_mids or empty_raw_rescue:
                res_raw_cc = self._eval_window(
                    win_start=win_start_a,
                    win_end=win_end,
                    is_final_pause=is_final_pause,
                    force_isolated=force_isolated,
                    allow_context_lookback=has_recent_context,
                    sens=sens,
                    bg_raw=bg_raw,
                    has_owner_vp=has_owner_vp,
                    eff_min_pk=eff_min_pk,
                    uncomm_pk=uncomm_pk,
                    active_word_map=active_word_map,
                    has_recent_context_global=has_recent_context,
                    use_raw_asr=True,
                    use_guard_clean=dpdf_crushed,
                )
                if res_raw_cc["chatter_reason"] is None:
                    for rc in res_raw_cc["valid_cands"]:
                        if (
                            rc["word"] not in SOLO_CHATTER_PRONE_WORDS
                            and ((not rc["has_lp"]) or rc["avg_lp"] >= -0.95)
                            and (
                                empty_raw_rescue
                                or any(abs(rc["abs_mid"] - om) <= int(SAMPLE_RATE_16K * 0.24) for om in unrescued_oov_mids)
                            )
                        ):
                            raw_pool.append({**rc, "src": "R", "merged_srcs": {"R"}})

        raw_pool.sort(key=lambda c: (c["abs_mid"], 0 if c["src"] == "A" else (1 if c["src"] == "B" else 2)))

        merged_cands: List[dict] = []
        for c in raw_pool:
            matched_idx: Optional[int] = None
            best_diff = 1 << 30
            for mi, ex in enumerate(merged_cands):
                # Strict 1-to-1 matching across Cut A & Cut B: pick NEAREST valid match, never greedy first!
                if c["src"] in ex["merged_srcs"]:
                    continue
                mid_diff = abs(c["abs_mid"] - ex["abs_mid"])
                if mid_diff >= best_diff:
                    continue
                no_valley = not self._has_energy_valley_between(
                    min(ex["abs_mid"], c["abs_mid"]),
                    max(ex["abs_mid"], c["abs_mid"]),
                    use_raw_ring=use_raw_primary,
                    use_guard_clean=dpdf_crushed,
                )
                start_diff = abs(c["abs_start"] - ex["abs_start"])
                if c["card_val"] == ex["card_val"] and (
                    mid_diff <= int(SAMPLE_RATE_16K * 0.24)
                    or start_diff <= int(SAMPLE_RATE_16K * 0.16)
                    or (mid_diff <= int(SAMPLE_RATE_16K * 0.42) and no_valley)
                ):
                    matched_idx = mi
                    best_diff = mid_diff
                elif (
                    c["card_val"] != ex["card_val"]
                    and (
                        mid_diff <= int(SAMPLE_RATE_16K * 0.14)
                        or (mid_diff <= int(SAMPLE_RATE_16K * 0.22) and no_valley)
                    )
                ):
                    matched_idx = mi
                    best_diff = mid_diff

            if matched_idx is None:
                merged_cands.append(c)
            else:
                ex = merged_cands[matched_idx]
                combined_srcs = ex["merged_srcs"] | c["merged_srcs"]
                same_card = c["card_val"] == ex["card_val"]
                if same_card:
                    better_c = c if c["avg_lp"] > ex["avg_lp"] + 0.05 else ex
                    merged_cands[matched_idx] = {
                        **better_c,
                        "merged_srcs": combined_srcs,
                        "has_distinct_prev_token": bool(ex["has_distinct_prev_token"] or c["has_distinct_prev_token"]),
                    }
                else:
                    # Cut A & Cut B disagree on card identity at the same syllable (e.g. A='một' vs B='bốn').
                    # Run a crisp 1-word isolated tie-breaker on this exact burst so stale context never wins!
                    winner = None
                    asr_ring_tb = self._raw_ring if use_raw_primary else eff_clean_ring
                    tb_lo = max(
                        self._ring_base_sample,
                        self._last_emitted_end_sample + 160,
                        min(ex["abs_start"], c["abs_start"]) - 1280,
                    )
                    tb_hi = min(win_end, max(ex["acoustic_end"], c["acoustic_end"]) + 960)
                    next_starts = [
                        rp["abs_start"]
                        for rp in raw_pool
                        if rp["abs_mid"] > max(ex["abs_mid"], c["abs_mid"]) + int(SAMPLE_RATE_16K * 0.16)
                    ]
                    if next_starts:
                        tb_hi = min(tb_hi, min(next_starts) - 320)
                    tb_seg = self._slice_abs(asr_ring_tb, tb_lo, tb_hi)
                    if len(tb_seg) >= int(SAMPLE_RATE_16K * 0.12):
                        tb_dec = self.models.decode_words_with_timestamps(
                            tb_seg,
                            pad_count=960,
                            max_gain=sens.zip_max_decode_gain,
                        )
                        if len(tb_dec.words) == 1:
                            tb_w = tb_dec.words[0]
                            tb_card = active_word_map.get(tb_w.word)
                            if (not tb_w.has_log_prob) or tb_w.avg_log_prob >= -1.20:
                                if tb_card == c["card_val"]:
                                    winner = c
                                elif tb_card == ex["card_val"]:
                                    winner = ex
                    if winner is c or (winner is None and c["avg_lp"] >= ex["avg_lp"] + 0.25):
                        merged_cands[matched_idx] = {**c, "merged_srcs": combined_srcs}
                    else:
                        ex["merged_srcs"] = combined_srcs

        # Secondary Cut-B head conflict tie-breaker:
        # Even when Cut B's first word was held by stable_cutoff_sec (so not in valid_cands yet),
        # if Cut B's dec_words[0] is a DIFFERENT valid card from Cut A's candidate at win_start_b
        # (e.g. R04: A='một' vs B='bốn'), run the 1-word isolated tie-breaker right now!
        if (
            res_b is not None
            and res_b["chatter_reason"] is None
            and len(res_b["dec_words"]) >= 1
            and win_start_b is not None
        ):
            b0_w = res_b["dec_words"][0]
            b0_card = active_word_map.get(b0_w.word)
            if b0_card is not None and b0_w.word not in SOLO_CHATTER_PRONE_WORDS:
                asr_ring_tb2 = self._raw_ring if use_raw_primary else eff_clean_ring
                for mi, mc in enumerate(merged_cands):
                    if (
                        "B" not in mc["merged_srcs"]
                        and mc["card_val"] != b0_card
                        and abs(mc["abs_mid"] - win_start_b) <= int(SAMPLE_RATE_16K * 0.30)
                    ):
                        tb_lo = max(self._ring_base_sample, self._last_emitted_end_sample + 160, mc["abs_start"] - 1280)
                        tb_hi = min(win_end, mc["acoustic_end"] + 960)
                        if mi + 1 < len(merged_cands):
                            tb_hi = min(tb_hi, merged_cands[mi + 1]["abs_start"] - 320)
                        tb_seg = self._slice_abs(asr_ring_tb2, tb_lo, tb_hi)
                        if len(tb_seg) >= int(SAMPLE_RATE_16K * 0.12):
                            tb_dec = self.models.decode_words_with_timestamps(
                                tb_seg,
                                pad_count=960,
                                max_gain=sens.zip_max_decode_gain,
                            )
                            if len(tb_dec.words) == 1:
                                tb_w = tb_dec.words[0]
                                if active_word_map.get(tb_w.word) == b0_card and ((not tb_w.has_log_prob) or tb_w.avg_log_prob >= -1.20):
                                    merged_cands[mi] = {
                                        **mc,
                                        "word": tb_w.word,
                                        "card_val": b0_card,
                                        "avg_lp": tb_w.avg_log_prob,
                                        "has_lp": tb_w.has_log_prob,
                                        "is_custom_alias": tb_w.word not in CORE_CARD_WORD_MAP,
                                    }
                        break

        # Acoustic Burst Gap & Repeat Verifier:
        # Rescue distinct spoken syllable bursts that Zipformer LM collapsed in rapid 2x/3x repeats
        # (e.g. "0 0 0", "K K K", "3 3 3"), skipped at utterance start under fan, or warped slightly
        # in tone ("đầm"->"đâm", "bồi"->"bôi", "bốn"->"bộ"). Strictly NEVER runs on chatter/OOV utterances!
        prev_pending = list(self._pending_stream_words)
        in_chatter_cooldown_now = win_end < self._recent_chatter_until_sample
        ready_commit_edge: Optional[int] = None
        if is_final_pause:
            ready_commit_edge = win_end
        else:
            for mc in merged_cands:
                if any(
                    p_card == mc["card_val"] and abs(mc["abs_mid"] - p_mid) <= int(SAMPLE_RATE_16K * 0.24)
                    for p_card, p_mid in prev_pending
                ):
                    ready_commit_edge = mc["abs_mid"]
                else:
                    break
            # Also trigger burst check BEFORE an unrescued OOV rejection advances `_committed_until_sample`
            # mid-breath (e.g. R03_FAN8 rejecting "bộ" and burying the clean "bốn" burst!).
            if self._breath_emitted_cards >= 1 and res_a["rejected_events"]:
                for rej_mid, rej_adv, rej_ev in res_a["rejected_events"]:
                    if str(rej_ev.get("reason", "")).startswith("Ngoài 14 lá"):
                        ready_commit_edge = max(ready_commit_edge or 0, rej_adv)

        if (
            not force_isolated
            and not early_quiet_tail
            and not in_chatter_cooldown_now
            and ready_commit_edge is not None
            and (self._breath_emitted_cards >= 1 or has_recent_context or len(merged_cands) >= 1)
            and res_a["chatter_reason"] is None
            and (res_b is None or res_b["chatter_reason"] is None)
        ):
            scan_lo = max(self._ring_base_sample, self._committed_until_sample - 160, self._speech_start_sample)
            scan_hi = win_end if is_final_pause else min(win_end - int(SAMPLE_RATE_16K * 0.24), ready_commit_edge + 160)
            if scan_hi - scan_lo >= int(SAMPLE_RATE_16K * 0.16):
                bursts = self._find_acoustic_bursts(scan_lo, scan_hi, use_guard_clean=dpdf_crushed)
                asr_ring_b = self._raw_ring if use_raw_primary else eff_clean_ring
                burst_rescues: List[dict] = []
                for b_start, b_end in bursts:
                    b_dur = b_end - b_start
                    if b_dur < int(SAMPLE_RATE_16K * 0.10) or b_dur > int(SAMPLE_RATE_16K * 0.56):
                        continue
                    if (not is_final_pause) and b_end > ready_commit_edge + 160:
                        continue
                    b_mid = (b_start + b_end) // 2
                    # Must sit strictly AFTER previously emitted word (never rescue a decaying tail
                    # that was already active at frame 0 of scan_lo right after `_last_emitted_end_sample`!)
                    if self._last_emitted_end_sample > 0 and (b_start <= scan_lo + 160 or b_start < self._last_emitted_end_sample + 320):
                        continue
                    if self._last_emitted_word_info is not None:
                        prev_mid_e = self._last_emitted_word_info[1]
                        if abs(b_mid - prev_mid_e) < int(SAMPLE_RATE_16K * 0.18):
                            continue
                        if not self._has_energy_valley_between(min(prev_mid_e, b_mid), max(prev_mid_e, b_mid), use_raw_ring=use_raw_primary, use_guard_clean=dpdf_crushed):
                            continue
                    # Must NOT overlap ANY already-detected candidate in merged_cands or burst_rescues.
                    # Handle stretched idx==0 spans (> 0.52s) strictly by center containment so they
                    # never swallow earlier/later distinct repeat bursts (e.g. "0 0 0" or R09 "3 5").
                    covered = False
                    for ec in merged_cands + burst_rescues:
                        ec_span = ec["acoustic_end"] - ec["abs_start"]
                        if ec_span > int(SAMPLE_RATE_16K * 0.52):
                            if b_start <= ec["abs_mid"] <= b_end + 320:
                                covered = True
                                break
                            if (
                                not (b_end <= ec["abs_start"] or b_start >= ec["acoustic_end"])
                                and not self._has_energy_valley_between(
                                    min(b_mid, ec["abs_mid"]), max(b_mid, ec["abs_mid"]), use_raw_ring=use_raw_primary, use_guard_clean=dpdf_crushed
                                )
                            ):
                                covered = True
                                break
                        else:
                            if b_start - 320 <= ec["abs_mid"] <= b_end + 320:
                                covered = True
                                break
                            if not (b_end - 480 <= ec["abs_start"] or b_start + 480 >= ec["acoustic_end"]):
                                covered = True
                                break
                        if abs(b_mid - ec["abs_mid"]) < int(SAMPLE_RATE_16K * 0.16) and not self._has_energy_valley_between(
                            min(b_mid, ec["abs_mid"]), max(b_mid, ec["abs_mid"]), use_raw_ring=use_raw_primary, use_guard_clean=dpdf_crushed
                        ):
                            covered = True
                            break
                    if covered:
                        continue

                    b_clean = self._slice_abs(eff_clean_ring, b_start, b_end)
                    b_raw = self._slice_abs(self._raw_ring, b_start, b_end)
                    b_pk = self._peak_rms(b_clean)
                    b_snr = self._peak_rms(b_raw) / bg_raw
                    if b_pk < max(eff_min_pk, 0.022) or b_snr < max(sens.live_min_raw_room_snr, 3.0):
                        continue

                    if has_owner_vp:
                        o_slice = self._slice_abs(eff_clean_ring, max(self._ring_base_sample, b_start - 1600), min(win_end, b_end + 1600))
                        active, allowed, _, _, _ = self.models.evaluate_owner_match(self.room_id, o_slice, sens)
                        if active and not allowed:
                            continue

                    pad_b = 480
                    b_dec_seg = self._slice_abs(asr_ring_b, max(self._ring_base_sample, b_start - pad_b), min(win_end, b_end + pad_b))
                    if len(b_dec_seg) < int(SAMPLE_RATE_16K * 0.12):
                        continue
                    b_dec = self.models.decode_words_with_timestamps(
                        b_dec_seg,
                        pad_count=960,
                        max_gain=sens.zip_max_decode_gain,
                    )
                    bw = b_dec.words[0] if len(b_dec.words) == 1 else None
                    bw_card = active_word_map.get(bw.word) if bw is not None else None
                    # If DPDFNet2 warped this single burst to OOV under moderate fan, try raw cross-check
                    if bw_card is None and can_raw_crosscheck:
                        b_raw_seg = self._slice_abs(self._raw_ring, max(self._ring_base_sample, b_start - pad_b), min(win_end, b_end + pad_b))
                        if len(b_raw_seg) >= int(SAMPLE_RATE_16K * 0.12):
                            b_dec_r = self.models.decode_words_with_timestamps(
                                b_raw_seg,
                                pad_count=960,
                                max_gain=sens.zip_max_decode_gain,
                            )
                            if len(b_dec_r.words) == 1:
                                bw = b_dec_r.words[0]
                                bw_card = active_word_map.get(bw.word)
                    burst_min_lp = -1.65 if (bw is not None and self.models.is_multi_subword(bw.word)) else -1.45
                    if (
                        bw is None
                        or bw_card is None
                        or bw.word in SOLO_CHATTER_PRONE_WORDS
                        or (bw.has_log_prob and bw.avg_log_prob < burst_min_lp)
                    ):
                        continue

                    burst_rescues.append({
                        "word": bw.word,
                        "card_val": bw_card,
                        "abs_start": b_start,
                        "abs_end": b_end,
                        "abs_mid": b_mid,
                        "acoustic_end": b_end,
                        "word_advance": b_end + 320,
                        "avg_lp": bw.avg_log_prob,
                        "has_lp": bw.has_log_prob,
                        "w_pk": b_pk,
                        "dec_ms": b_dec.elapsed_ms,
                        "is_custom_alias": bw.word not in CORE_CARD_WORD_MAP,
                        "has_distinct_prev_token": True,
                        "burst_rescued": True,
                        "src": "G",
                        "merged_srcs": {"G"},
                    })
                if burst_rescues:
                    merged_cands.extend(burst_rescues)
                    merged_cands.sort(key=lambda x: x["abs_mid"])

        # Atomic commit loop over merged W-candidates
        next_pending: List[Tuple[str, int]] = []
        max_committed_abs = self._committed_until_sample
        emitted_any = False
        prior_emitted_info = self._last_emitted_word_info
        rescued_or_emitted_mids: List[int] = [c["abs_mid"] for c in merged_cands]

        tail_check_samples = 640 if early_quiet_tail else 1024
        tail_clean_slice = self._slice_abs(eff_clean_ring, max(win_start_a, win_end - tail_check_samples), win_end)
        tail_is_quiet = (
            len(tail_clean_slice) >= 480
            and self._peak_rms(tail_clean_slice) < max(eff_min_pk * 0.85, eff_bg_clean_val * 2.5)
        )
        all_clean_cards_win = (
            res_a["chatter_reason"] is None
            and (res_b is None or res_b["chatter_reason"] is None)
            and len(res_a["rejected_events"]) == 0
            and not in_chatter_cooldown_now
            and res_a["uncomm_hit_ratio"] >= 0.99
        )

        stream_blocked_by_pending = False
        for c in merged_cands:
            card_val = c["card_val"]
            abs_mid = c["abs_mid"]
            acoustic_end = c["acoustic_end"]
            word_advance = c["word_advance"]

            if not is_final_pause:
                if stream_blocked_by_pending:
                    # Preserve strict chronological order: never jump ahead and bury a pending earlier word!
                    if not early_quiet_tail:
                        next_pending.append((card_val, abs_mid))
                    continue
                if not c.get("burst_rescued", False):
                    matched_prev = (not early_quiet_tail) and any(
                        p_card == card_val and abs(abs_mid - p_mid) <= int(SAMPLE_RATE_16K * 0.24)
                        for p_card, p_mid in prev_pending
                    )
                    word_finished_quiet = (
                        (win_end - acoustic_end) >= int(SAMPLE_RATE_16K * (0.032 if early_quiet_tail else 0.096))
                        and tail_is_quiet
                    )
                    is_crisp_card = (
                        all_clean_cards_win
                        and c["word"] not in SOLO_CHATTER_PRONE_WORDS
                        and not c["is_custom_alias"]
                        and not c.get("is_ambient_faint", False)
                        and ((not c["has_lp"]) or c["avg_lp"] >= -0.45)
                        and c["w_pk"] >= max(eff_min_pk * 1.5, 0.025)
                        and c.get("w_room_snr", 9.9) >= 3.5
                    )
                    if early_quiet_tail:
                        fast_commit_ready = is_crisp_card and word_finished_quiet
                    else:
                        proven_done = word_finished_quiet or (
                            c.get("has_next_word_in_win", False)
                            and (has_recent_context or self._breath_emitted_cards >= 1 or res_a["uncomm_count"] >= 2)
                        )
                        fast_commit_ready = is_crisp_card and proven_done

                    if not matched_prev and not fast_commit_ready:
                        if not early_quiet_tail:
                            next_pending.append((card_val, abs_mid))
                        stream_blocked_by_pending = True
                        continue

            if prior_emitted_info is not None:
                prev_val, prev_mid = prior_emitted_info
                if prev_val == card_val:
                    gap_samples = abs(abs_mid - prev_mid)
                    if gap_samples < int(SAMPLE_RATE_16K * 0.16):
                        max_committed_abs = max(max_committed_abs, word_advance)
                        continue
                    if gap_samples < int(SAMPLE_RATE_16K * 0.34) and not c["has_distinct_prev_token"] and not self._has_energy_valley_between(prev_mid, abs_mid, use_raw_ring=use_raw_primary, use_guard_clean=dpdf_crushed):
                        max_committed_abs = max(max_committed_abs, word_advance)
                        continue
            elif self._last_emitted_word_info is not None:
                prev_val, prev_mid = self._last_emitted_word_info
                if prev_val == card_val and abs(abs_mid - prev_mid) < int(SAMPLE_RATE_16K * 0.10):
                    max_committed_abs = max(max_committed_abs, word_advance)
                    continue

            self._last_emitted_word_info = (card_val, abs_mid)
            prior_emitted_info = None
            self._last_emitted_end_sample = max(self._last_emitted_end_sample, acoustic_end)
            max_committed_abs = max(max_committed_abs, word_advance)
            self._recent_chatter_until_sample = 0
            self._breath_emitted_cards += 1
            if self._last_emitted_at_sample > 0 and (win_end - self._last_emitted_at_sample) <= int(SAMPLE_RATE_16K * 2.5):
                self._recent_streak_cards += 1
            else:
                self._recent_streak_cards = 1
            self._last_emitted_at_sample = win_end
            emitted_any = True
            q = max(0.0, min(1.0, 1.0 + c["avg_lp"] / 2.2))
            conf = max(76, min(99, round(76.0 + q * 23.0))) if c["has_lp"] else 95
            mode_tag = "final" if is_final_pause else "stream"
            alias_prefix = "alias:" if c["is_custom_alias"] else ""
            events.append(
                self._emit_card(
                    card_value=card_val,
                    raw_word=c["word"],
                    confidence=conf,
                    source_tag=f"{mode_tag}:{alias_prefix}{c['word']}",
                    latency_ms=max(
                        res_a["elapsed_ms"],
                        res_b["elapsed_ms"] if res_b else 0.0,
                        res_raw_cc["elapsed_ms"] if res_raw_cc else 0.0,
                        res_guard_cc["elapsed_ms"] if res_guard_cc else 0.0,
                    ),
                )
            )

        # Propagate rejection logs & silent consumes from Cut A ONLY when not rescued by Cut B.
        # On speculative `early_quiet_tail` pass, NEVER emit rejections or silently consume audio —
        # leave uncertain/noisy audio untouched for the normal `is_final_pause` pass!
        if not early_quiet_tail:
            # Never let a streaming rejection jump max_committed_abs past an earlier pending valid card!
            pending_floor = min((p_mid for _, p_mid in next_pending), default=None) if (not is_final_pause and next_pending) else None
            for rej_mid, rej_adv, rej_ev in res_a["rejected_events"]:
                if any(abs(rej_mid - rm) <= int(SAMPLE_RATE_16K * 0.26) for rm in rescued_or_emitted_mids):
                    continue
                if pending_floor is not None and rej_mid >= pending_floor - 320:
                    continue
                safe_rej_adv = min(rej_adv, pending_floor - 640) if pending_floor is not None else rej_adv
                max_committed_abs = max(max_committed_abs, safe_rej_adv)
                events.append(rej_ev)

            if not rescued_or_emitted_mids and pending_floor is None:
                for c_adv in res_a["consume_cands"]:
                    max_committed_abs = max(max_committed_abs, c_adv)

        if is_final_pause:
            self._pending_stream_words.clear()
            if (
                not force_isolated
                and has_recent_context
                and not emitted_any
                and uncomm_pk >= eff_min_pk
            ):
                return self._decode_and_commit(is_final_pause=True, force_isolated=True)
            if emitted_any or self._last_emitted_end_sample >= self._speech_start_sample:
                safe_tail = min(win_end - 1280, self._last_speech_sample)
                max_committed_abs = max(max_committed_abs, safe_tail)
        elif early_quiet_tail:
            if emitted_any:
                self._pending_stream_words.clear()
        else:
            self._pending_stream_words = next_pending

        self._committed_until_sample = max_committed_abs
        return events
