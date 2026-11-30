"""Потоковое распознавание речи через faster-whisper.

Захватывает микрофон, каждые ~0.35 с перераспознаёт последние несколько
секунд аудио и отдаёт текст через callback. Для суфлёра важна именно
скорость реакции, поэтому окно короткое, а VAD отсекает тишину.
"""

from __future__ import annotations

import functools
import os
import queue
import sys
import threading
import time
from typing import Callable, Optional

import numpy as np

SAMPLE_RATE = 16000
MAX_BUFFER_SEC = 30.0


def _resample(data: np.ndarray, rate: int) -> np.ndarray:
    """Приводит блок аудио к 16 кГц (со сглаживанием, чтобы не было алиасинга)."""
    if rate == SAMPLE_RATE or data.size == 0:
        return data.astype(np.float32, copy=False)
    n_out = max(1, int(round(data.size * SAMPLE_RATE / rate)))
    if rate > SAMPLE_RATE:
        win = max(1, int(round(rate / SAMPLE_RATE)))
        if win > 1 and data.size > win * 2:
            kernel = np.ones(win, dtype=np.float32) / win
            data = np.convolve(data, kernel, mode="same").astype(np.float32)
    x_old = np.linspace(0.0, 1.0, data.size, endpoint=False)
    x_new = np.linspace(0.0, 1.0, n_out, endpoint=False)
    return np.interp(x_new, x_old, data).astype(np.float32)


def _device_rates(info: dict | None) -> list[int]:
    """Частоты, которые стоит попробовать для устройства (по убыванию шансов)."""
    rates = [SAMPLE_RATE]
    try:
        native = int(round(float((info or {}).get("default_samplerate") or 0)))
    except Exception:
        native = 0
    for rate in (native, 48000, 44100):
        if rate and rate not in rates:
            rates.append(rate)
    return rates


def _com_init() -> None:
    """Windows: PortAudio/WASAPI требует COM в том потоке, который открывает поток.

    Без этого Pa_OpenStream падает с WdmSyncIoctl / PaErrorCode -9997, если
    микрофон открывают не из потока инициализации PortAudio (например, после
    простоя распознавание стартует в новом потоке).
    """
    if os.name != "nt":
        return
    try:
        import ctypes

        ctypes.windll.ole32.CoInitializeEx(None, 0x2)  # COINIT_MULTITHREADED
    except Exception:
        pass


def _prepare_cuda_dlls() -> None:
    """Добавляет каталоги cuBLAS/cuDNN из pip-пакетов nvidia-* (Windows)."""
    if os.name != "nt":
        return
    try:
        import site
        paths = set()
        for sp in site.getsitepackages():
            nv = os.path.join(sp, "nvidia")
            if not os.path.isdir(nv):
                continue
            for name in os.listdir(nv):
                for sub in ("bin", "lib"):
                    p = os.path.join(nv, name, sub)
                    if os.path.isdir(p):
                        paths.add(p)
        if os.path.dirname(sys.executable):
            for base in {os.path.dirname(sys.executable), os.path.dirname(os.path.dirname(sys.executable))}:
                for rel in ("Lib/site-packages/nvidia", "lib/site-packages/nvidia"):
                    nv = os.path.join(base, *rel.split("/"))
                    if os.path.isdir(nv):
                        for name in os.listdir(nv):
                            for sub in ("bin", "lib"):
                                p = os.path.join(nv, name, sub)
                                if os.path.isdir(p):
                                    paths.add(p)
        for p in paths:
            try:
                os.add_dll_directory(p)
            except OSError:
                pass
            os.environ["PATH"] = p + os.pathsep + os.environ.get("PATH", "")
    except Exception:
        pass


def list_input_devices() -> str:
    devices = get_input_devices()
    if not devices:
        return "  (входные устройства не найдены)"
    lines = []
    for d in devices:
        mark = " (по умолчанию)" if d.get("default") else ""
        lines.append(f"  [{d['index']}] {d['name']}{mark}  · {d['hostapi']}")
    return "\n".join(lines)


def get_input_devices() -> list[dict]:
    """Список микрофонов для интерфейса (WASAPI, иначе MME)."""
    _com_init()
    try:
        import sounddevice as sd
    except Exception:
        return []
    try:
        default_in = int(sd.default.device[0])
    except Exception:
        default_in = -1
    try:
        hostapis = sd.query_hostapis()
    except Exception:
        hostapis = []

    default_name = ""
    try:
        default_name = str(sd.query_devices(default_in)["name"]).strip().lower()
    except Exception:
        pass

    everything = []
    for i, dev in enumerate(sd.query_devices()):
        if int(dev.get("max_input_channels", 0)) <= 0:
            continue
        api = ""
        try:
            api = str(hostapis[int(dev.get("hostapi", -1))]["name"])
        except Exception:
            pass
        everything.append(
            {
                "index": i,
                "name": dev.get("name") or f"Микрофон {i}",
                "hostapi": api,
                "channels": int(dev.get("max_input_channels", 1)),
                "default": False,
            }
        )

    # WASAPI даёт лучший звук и нормально работает в общем режиме.
    wasapi = [d for d in everything if "WASAPI" in d["hostapi"]]
    if wasapi:
        chosen = wasapi
    else:
        mme = [d for d in everything if "MME" in d["hostapi"]]
        chosen = mme or everything

    for d in chosen:
        if default_name and str(d["name"]).strip().lower() == default_name:
            d["default"] = True
    return chosen


def measure_input_level(device_index: int | None = None, duration: float = 0.7) -> dict:
    """Короткий замер уровня микрофона (для кнопки «Проверить»)."""
    _com_init()
    try:
        import sounddevice as sd
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    rate = SAMPLE_RATE
    info = None
    try:
        info = sd.query_devices(device_index, "input") if device_index is not None else sd.query_devices(kind="input")
        rate = int(round(float(info.get("default_samplerate") or SAMPLE_RATE)))
    except Exception:
        pass
    chunks = []
    stream = None
    for ch in (1, 2):
        for try_rate in _device_rates(info):
            try:
                stream = sd.InputStream(
                    device=device_index,
                    channels=ch,
                    samplerate=try_rate,
                    blocksize=max(256, int(try_rate * 0.05)),
                    dtype="float32",
                )
                stream.start()
                rate = try_rate
                break
            except Exception:
                stream = None
        if stream is not None:
            break
    if stream is None:
        return {"ok": False, "error": "не удалось открыть микрофон (устройство занято или не поддерживает формат)"}
    block = max(256, int(rate * 0.05))
    try:
        deadline = time.monotonic() + duration
        with stream:
            while time.monotonic() < deadline:
                data, _ = stream.read(block)
                chunks.append(np.asarray(data, dtype=np.float32).copy())
        if not chunks:
            return {"ok": False, "error": "нет данных с микрофона"}
        audio = np.concatenate(chunks)
        if audio.ndim > 1:
            audio = audio[:, 0]
        audio = _resample(audio.reshape(-1), rate)
        rms = float(np.sqrt(np.mean(audio * audio)) + 1e-9)
        peak = float(np.max(np.abs(audio)))
        return {"ok": True, "rms": rms, "peak": peak, "rate": SAMPLE_RATE}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": str(exc)}


class WhisperStreamer:
    def __init__(
        self,
        model_name: str = "deepdml/faster-whisper-large-v3-turbo-ct2",
        device: str = "auto",
        compute_type: Optional[str] = None,
        lang: str = "auto",
        device_index: Optional[int] = None,
        on_event: Optional[Callable[[dict], None]] = None,
        window_sec: float = 6.0,
        hop_sec: float = 0.35,
        silence_rms: float = 0.0045,
    ) -> None:
        self.model_name = model_name
        self.requested_device = device
        self.requested_compute = compute_type
        self.lang_mode = lang if lang in ("ru", "en") else "auto"
        self.device_index = device_index
        self.on_event = on_event or (lambda ev: None)
        self.window_sec = window_sec
        self.hop_sec = hop_sec
        self.silence_rms = silence_rms

        self.model = None
        self.device = "cpu"
        self.compute_type = "int8"
        self.running = False
        self.level = 0.0

        self._buf = np.zeros(0, dtype=np.float32)
        self._lock = threading.Lock()
        self._stream = None
        self._stream_gen = 0
        self._capture_rate = SAMPLE_RATE
        self._thread: Optional[threading.Thread] = None
        self._detected_lang: Optional[str] = None
        self._lang_streak = 0
        self._last_text = ""
        self._last_change = 0.0

    # ------------------------------------------------------------------ модель
    def _resolve_device(self) -> tuple[str, str]:
        if self.requested_device not in ("auto", "", None):
            return self.requested_device, self.requested_compute or (
                "float16" if self.requested_device == "cuda" else "int8"
            )
        try:
            import ctranslate2

            if ctranslate2.get_cuda_device_count() > 0:
                return "cuda", self.requested_compute or "float16"
        except Exception:
            pass
        return "cpu", self.requested_compute or "int8"

    def load(self) -> None:
        _prepare_cuda_dlls()
        from faster_whisper import WhisperModel

        device, compute = self._resolve_device()
        try:
            self._emit_status("loading", f"Загружаю модель ({device})…")
            self.model = WhisperModel(self.model_name, device=device, compute_type=compute)
            self.device = device
            self.compute_type = compute
            if device != "cpu":
                # Первый проход проверяет, что CUDA-библиотеки реально работают.
                self._warmup()
        except Exception as exc:
            if device != "cpu":
                self._emit_status("loading", "GPU недоступен, переключаюсь на CPU…")
                self.model = WhisperModel(self.model_name, device="cpu", compute_type="int8")
                self.device = "cpu"
                self.compute_type = "int8"
                self._warmup()
            else:
                raise exc
        self._emit({"type": "model", "model": self.model_name, "device": self.device, "compute": self.compute_type})

    def _warmup(self) -> None:
        """Короткий прогон: заодно прогревает модель и ловит ошибки CUDA."""
        if self.model is None:
            return
        silence = np.zeros(SAMPLE_RATE, dtype=np.float32)
        segments, _ = self.model.transcribe(
            silence,
            language="ru",
            beam_size=1,
            vad_filter=False,
            condition_on_previous_text=False,
            without_timestamps=True,
        )
        for _seg in segments:
            break

    # ------------------------------------------------------------------- поток
    def start(self) -> None:
        if self.running:
            return
        if self.model is None:
            self.load()
        try:
            self._open_stream()
        except Exception as exc:  # noqa: BLE001
            if self.device_index is not None:
                self._emit_status("loading", f"Микрофон недоступен ({exc}), беру системный…")
                self.device_index = None
                self._open_stream()
            else:
                raise
        self.running = True
        self._emit({"type": "device", "device": self.device_index})
        self._thread = threading.Thread(target=self._loop, name="asr", daemon=True)
        self._thread.start()

    def _open_stream(self) -> None:
        _com_init()
        import sounddevice as sd

        try:
            info = (
                sd.query_devices(self.device_index, "input")
                if self.device_index is not None
                else sd.query_devices(kind="input")
            )
        except Exception:
            info = None
        max_in = int((info or {}).get("max_input_channels", 1) or 1)
        channels = [1] if max_in < 2 else [1, 2]
        last_exc: Exception | None = None
        tried: list[str] = []
        self._stream_gen += 1
        gen = self._stream_gen
        for ch in channels:
            for rate in _device_rates(info):
                tried.append(f"{ch}×{rate}")
                stream = None
                try:
                    stream = sd.InputStream(
                        device=self.device_index,
                        channels=ch,
                        samplerate=rate,
                        blocksize=max(256, int(rate * 0.05)),
                        dtype="float32",
                        callback=functools.partial(self._audio_cb, capture_rate=rate, gen=gen),
                    )
                    stream.start()
                except Exception as exc:  # noqa: BLE001
                    last_exc = exc
                    if stream is not None:
                        try:
                            stream.close()
                        except Exception:
                            pass
                    continue
                self._stream = stream
                self._capture_rate = rate
                return
        reason = f"{last_exc}" if last_exc else "не удалось открыть микрофон"
        raise RuntimeError(f"{reason} (пробовал {', '.join(tried)})")

    @staticmethod
    def _close_stream(stream) -> None:  # noqa: ANN001
        if stream is None:
            return
        try:
            if not getattr(stream, "stopped", True):
                stream.stop()
        except Exception:
            pass
        try:
            stream.close()
        except Exception:
            pass

    def _audio_cb(
        self,
        indata,  # noqa: ANN001
        frames,  # noqa: ANN001, ARG002
        time_info,  # noqa: ANN001, ARG002
        status,  # noqa: ANN001, ARG002
        capture_rate: int | None = None,
        gen: int | None = None,
    ) -> None:
        if gen is not None and gen != self._stream_gen:
            return  # блок от уже закрытого потока
        rate = capture_rate or self._capture_rate
        data = np.asarray(indata, dtype=np.float32)
        if data.ndim > 1:
            data = data[:, 0]
        data = _resample(data.reshape(-1), rate).copy()
        self.level = float(np.sqrt(np.mean(data * data)) + 1e-9)
        with self._lock:
            self._buf = np.concatenate((self._buf, data))[-int(SAMPLE_RATE * MAX_BUFFER_SEC) :]

    # ------------------------------------------------------------------- цикл
    def _loop(self) -> None:
        last_text = ""
        last_change = 0.0
        while self.running:
            time.sleep(self.hop_sec)
            try:
                self._tick(last_text, last_change, time.monotonic())
            except Exception as exc:  # не роняем поток из-за одного сбоя
                self._emit({"type": "status", "state": "error", "message": f"Сбой распознавания: {exc}"})
                time.sleep(1.0)
            # значения обновляются внутри _tick через self._last_*
            last_text = getattr(self, "_last_text", last_text)
            last_change = getattr(self, "_last_change", last_change)

    def _tick(self, last_text: str, last_change: float, now_ts: float) -> None:
        with self._lock:
            if len(self._buf) < int(SAMPLE_RATE * 0.9):
                return
            take = min(len(self._buf), int(SAMPLE_RATE * self.window_sec))
            window = self._buf[-take:].copy()

        rms = float(np.sqrt(np.mean(window[-int(SAMPLE_RATE * 0.5) :] ** 2)) + 1e-9)
        self.level = rms
        if rms < self.silence_rms:
            if last_text and now_ts - last_change > 1.0:
                self._emit(
                    {
                        "type": "text",
                        "text": last_text,
                        "lang": self._detected_lang or (self.lang_mode if self.lang_mode != "auto" else "ru"),
                        "final": True,
                        "rms": rms,
                    }
                )
                self._last_text = ""
            return

        lang, use_detect = self._language_for_request()
        segments, info = self.model.transcribe(
            window,
            language=lang,
            beam_size=1,
            best_of=1,
            temperature=0.0,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 250, "speech_pad_ms": 120},
            condition_on_previous_text=False,
            without_timestamps=True,
            no_speech_threshold=0.7,
        )
        text = " ".join(seg.text.strip() for seg in segments).strip()
        self._track_language(info, use_detect)

        if not text:
            return
        if text == last_text:
            return
        self._last_text = text
        self._last_change = now_ts
        self._emit(
            {
                "type": "text",
                "text": text,
                "lang": getattr(info, "language", None) or lang or "ru",
                "final": False,
                "rms": rms,
            }
        )

    def _language_for_request(self) -> tuple[Optional[str], bool]:
        if self.lang_mode in ("ru", "en"):
            return self.lang_mode, False
        if self._detected_lang and self._lang_streak >= 2:
            return self._detected_lang, False
        return None, True

    def _track_language(self, info, use_detect: bool) -> None:
        if self.lang_mode in ("ru", "en"):
            self._detected_lang = self.lang_mode
            return
        if not use_detect:
            return
        lang = getattr(info, "language", None)
        prob = float(getattr(info, "language_probability", 0) or 0)
        if not lang or prob < 0.55:
            return
        if lang == self._detected_lang:
            self._lang_streak = min(10, self._lang_streak + 1)
        else:
            self._detected_lang = lang
            self._lang_streak = 1
        if self._lang_streak == 3:
            self._emit({"type": "lang", "lang": lang})

    # --------------------------------------------------------------- управление
    def set_lang(self, lang: str) -> None:
        self.lang_mode = lang if lang in ("ru", "en") else "auto"
        self._detected_lang = None
        self._lang_streak = 0

    def set_device(self, index: Optional[int]) -> None:
        """Переключает микрофон на лету (индекс sounddevice)."""
        if index == self.device_index:
            return
        prev_index = self.device_index
        self.device_index = index
        if not self.running:
            return
        with self._lock:
            self._buf = np.zeros(0, dtype=np.float32)
        old = self._stream
        self._stream = None

        # Новый поток открываем до закрытия старого: WASAPI на Windows иногда
        # отказывается открывать устройство сразу после Pa_CloseStream
        # (AUDCLNT_E_UNSUPPORTED_FORMAT / WdmSyncIoctl), а рядом с уже
        # работающим потоком открывается нормально.
        first_exc: Exception | None = None
        try:
            self._open_stream()
        except Exception as exc:  # noqa: BLE001
            first_exc = exc
            self._close_stream(old)
            old = None
            try:
                self._open_stream()
            except Exception:  # noqa: BLE001
                self.device_index = None
                try:
                    self._open_stream()
                except Exception as exc2:  # noqa: BLE001
                    self.device_index = prev_index
                    self._emit(
                        {
                            "type": "status",
                            "state": "error",
                            "message": f"Микрофон не открывается: {exc2}",
                        }
                    )
                    return
                self._emit({"type": "device", "device": None})
                self._emit(
                    {
                        "type": "status",
                        "state": "listening",
                        "message": f"Микрофон недоступен ({first_exc}), выбран системный",
                    }
                )
                return

        self._close_stream(old)
        self._emit({"type": "device", "device": self.device_index})
        self._emit({"type": "status", "state": "listening", "message": self.device_name()})

    def device_name(self) -> str:
        try:
            import sounddevice as sd

            if self.device_index is None:
                info = sd.query_devices(kind="input")
            else:
                info = sd.query_devices(self.device_index, "input")
            return str(info.get("name") or "микрофон")
        except Exception:
            return "микрофон"

    def stop(self) -> None:
        self.running = False
        if self._stream is not None:
            self._close_stream(self._stream)
            self._stream = None
        thread = self._thread
        if thread and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=2.0)
        self._thread = None
        with self._lock:
            self._buf = np.zeros(0, dtype=np.float32)
        self._last_text = ""

    def _emit(self, event: dict) -> None:
        try:
            self.on_event(event)
        except Exception:
            pass

    def _emit_status(self, state: str, message: str) -> None:
        self._emit({"type": "status", "state": state, "message": message})
