"""Локальный сервер суфлёра: статический интерфейс + потоковое распознавание Whisper."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import queue
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import webbrowser
from contextlib import asynccontextmanager
from pathlib import Path

import uvicorn
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT / "web"
MODEL_HOME = ROOT / "model"
CONFIG_PATH = ROOT / "settings.json"

# Если запускать app.py напрямую (не через launcher), всё равно находим
# офлайн-модели рядом с программой, а не в домашней папке пользователя.
if not os.environ.get("HF_HOME") and (MODEL_HOME / "hub").exists():
    os.environ["HF_HOME"] = str(MODEL_HOME)
if os.environ.get("HF_HUB_OFFLINE") is None:
    os.environ["HF_HUB_OFFLINE"] = "1"

from asr import WhisperStreamer, get_input_devices, list_input_devices, measure_input_level  # noqa: E402

DEFAULT_MODEL = "deepdml/faster-whisper-large-v3-turbo-ct2"


class NoCacheStaticFiles(StaticFiles):
    """Отдаёт интерфейс без кэширования: после обновления файлов не нужен Ctrl+F5."""

    def file_response(self, *args, **kwargs):  # noqa: ANN002, ANN003
        response = super().file_response(*args, **kwargs)
        response.headers["Cache-Control"] = "no-store, must-revalidate"
        return response


def _asset_stamp() -> str:
    try:
        files = [WEB_DIR / name for name in ("app.js", "align.js", "styles.css")]
        stamp = max(f.stat().st_mtime for f in files if f.exists())
        return str(int(stamp))
    except Exception:
        return "1"


def _index_html() -> str:
    """index.html с меткой версии у css/js — браузер не подхватит старую копию."""
    html = (WEB_DIR / "index.html").read_text(encoding="utf-8")
    stamp = _asset_stamp()
    return re.sub(
        r'(href|src)="([^"]+\.(?:css|js))"',
        lambda m: f'{m.group(1)}="{m.group(2)}?v={stamp}"',
        html,
    )


# ------------------------------------------------------------------------ settings
def _read_config() -> dict:
    """Читаем settings.json; отсутствующий/битый файл — пустая конфигурация."""
    try:
        data = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _write_config(data: dict) -> None:
    tmp = CONFIG_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(CONFIG_PATH)


def _python_exe(cmd: list[str]) -> str | None:
    """Проверить кандидата и вернуть реальный путь к python.exe."""
    try:
        result = subprocess.run(
            cmd + ["-c", "import sys; print(sys.executable)"],
            capture_output=True,
            text=True,
            timeout=8,
            check=False,
        )
    except Exception:
        return None
    if result.returncode != 0:
        return None
    path = (result.stdout or "").strip().splitlines()
    if not path:
        return None
    exe = path[-1].strip()
    # Store-заглушка Windows возвращает ошибку, но на всякий случай отсекаем её.
    if not exe or "WindowsApps" in exe or not Path(exe).is_file():
        return None
    return exe


def _settings_payload() -> dict:
    cfg = _read_config()
    configured = str(cfg.get("python_path") or "").strip()
    bundled = ROOT / "runtime" / "python" / "python.exe"
    return {
        "python_path": configured,
        "python_path_exists": bool(configured and Path(configured).is_file()),
        "current_python": sys.executable,
        "bundled_python": str(bundled),
        "bundled_exists": bundled.is_file(),
        "suggested_system": _suggest_system_python(),
    }


def _suggest_system_python() -> str:
    """Лучший системный Python на этом ПК (пустая строка, если не найден)."""
    env = os.environ.get("LOCALAPPDATA")
    candidates: list[str] = []
    if env:
        for name in ("Python312", "Python313", "Python311", "Python310"):
            candidates.append(str(Path(env) / "Programs" / "Python" / name / "python.exe"))
    candidates += [r"C:\Python312\python.exe", r"C:\Python313\python.exe"]
    for candidate in candidates:
        if Path(candidate).is_file():
            return candidate
    for cmd in (["py", "-3.12"], ["py", "-3"], ["python"]):
        found = _python_exe(cmd)
        if found:
            return found
    return ""


# --------------------------------------------------------------------------- hub
class Hub:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.clients: set[WebSocket] = set()
        self.queue: queue.Queue = queue.Queue()
        # Клиенты-зрители (/client) и состояние тела суфлёра, которое они показывают.
        self.client_clients: set[WebSocket] = set()
        self.client_state: dict = {
            "type": "state",
            "script_id": "",
            "words": [],
            "paras": [],
            "active": -1,
            "playing": False,
            "command": 0,
            "ts": 0,
        }
        self.streamer: WhisperStreamer | None = None
        self.state = "idle"
        self.device = "-"
        self.device_index: int | None = args.input_device
        self._lock = threading.Lock()
        self._idle_timer: threading.Timer | None = None
        self._starting = False

    # события из потока распознавания
    def emit(self, event: dict) -> None:
        self.queue.put(event)

    # --------------------------------------------------------------- клиенты
    def update_client_state(self, msg: dict) -> dict:
        """Принимаем состояние от ведущей страницы и готовим его для зрителей."""

        def as_int(value: object, fallback: int) -> int:
            try:
                return int(value)  # type: ignore[arg-type]
            except (TypeError, ValueError):
                return fallback

        script_id = str(msg.get("script_id") or "")[:80]
        state = {
            "type": "state",
            "script_id": script_id,
            "active": as_int(msg.get("active"), -1),
            "playing": bool(msg.get("playing")),
            "command": as_int(msg.get("command"), 0),
            "ts": as_int(msg.get("ts"), int(time.time() * 1000)),
        }

        words = msg.get("words")
        paras = msg.get("paras")
        if isinstance(words, list) and isinstance(paras, list):
            state["words"] = [str(w)[:120] for w in words[:20000]]
            clean_paras: list[list[int]] = []
            for para in paras[:5000]:
                if isinstance(para, list):
                    clean_paras.append(
                        [as_int(i, 0) for i in para[:2000] if isinstance(i, int)]
                    )
            state["paras"] = clean_paras
        else:
            # Позиция без текста: сохраняем последний сценарий, если id не сменился.
            old = self.client_state
            if old.get("script_id") == script_id:
                state["words"] = old.get("words", [])
                state["paras"] = old.get("paras", [])
            else:
                state["words"] = []
                state["paras"] = []

        self.client_state = state
        return state

    async def broadcast_client_state(self, state: dict) -> None:
        dead: list[WebSocket] = []
        for ws in list(self.client_clients):
            try:
                await ws.send_json(state)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.client_clients.discard(ws)

    def set_device(self, index: int | None) -> None:
        with self._lock:
            self.device_index = index
            if self.streamer is not None:
                self.streamer.set_device(index)
                # движок мог откатиться на системный микрофон
                self.device_index = self.streamer.device_index

    def ensure_started(self, lang: str) -> None:
        with self._lock:
            if self._idle_timer is not None:
                self._idle_timer.cancel()
                self._idle_timer = None

            if self.streamer is not None and self.streamer.running:
                if lang:
                    self.streamer.set_lang(lang)
                self.emit({"type": "status", "state": "listening"})
                return

            if self._starting:
                return
            self._starting = True

            if self.streamer is None:
                self.streamer = WhisperStreamer(
                    model_name=self.args.model,
                    device=self.args.device,
                    compute_type=self.args.compute_type,
                    lang=lang or self.args.lang,
                    device_index=self.device_index,
                    on_event=self.emit,
                )
            else:
                self.streamer.set_lang(lang or self.args.lang)
                self.streamer.set_device(self.device_index)

            threading.Thread(target=self._start_worker, daemon=True).start()

    def _start_worker(self) -> None:
        streamer = self.streamer
        assert streamer is not None
        try:
            self.emit({"type": "status", "state": "loading", "message": "Загружаю модель…"})
            streamer.start()
            self.device_index = streamer.device_index
            self.device = streamer.device
            self.state = "listening"
            self.emit(
                {
                    "type": "status",
                    "state": "listening",
                    "message": f"Whisper · {streamer.device}",
                }
            )
        except Exception as exc:  # noqa: BLE001
            self.state = "error"
            self.emit(
                {
                    "type": "status",
                    "state": "error",
                    "message": f"Не удалось запустить распознавание: {exc}",
                }
            )
        finally:
            self._starting = False

    def schedule_stop(self) -> None:
        with self._lock:
            if self._idle_timer is not None:
                self._idle_timer.cancel()
            self._idle_timer = threading.Timer(25.0, self._stop_capture)
            self._idle_timer.daemon = True
            self._idle_timer.start()

    def _stop_capture(self) -> None:
        with self._lock:
            self._idle_timer = None
            if self.streamer is not None:
                self.streamer.stop()
                self.state = "idle"
                self.device = self.streamer.device

    def shutdown(self) -> None:
        with self._lock:
            if self._idle_timer is not None:
                self._idle_timer.cancel()
            if self.streamer is not None:
                self.streamer.stop()

    def info(self) -> dict:
        active_device = self.device_index
        if self.streamer is not None and self.streamer.running:
            active_device = self.streamer.device_index
        return {
            "ok": True,
            "engine": "local",
            "api": 1,
            "python": sys.executable,
            "model": self.args.model,
            "device": self.device,
            "compute": self.args.compute_type or "auto",
            "state": self.state,
            "input_device": active_device,
        }


# ------------------------------------------------------------------------- server
async def broadcast_loop(hub: Hub) -> None:
    while True:
        try:
            event = hub.queue.get_nowait()
        except queue.Empty:
            await asyncio.sleep(0.04)
            continue
        for ws in list(hub.clients):
            try:
                await ws.send_json(event)
            except Exception:
                hub.clients.discard(ws)


def create_app(args: argparse.Namespace) -> FastAPI:
    hub = Hub(args)

    @asynccontextmanager
    async def lifespan(app: FastAPI):  # noqa: ARG001
        task = asyncio.create_task(broadcast_loop(hub))
        try:
            yield
        finally:
            task.cancel()
            hub.shutdown()

    app = FastAPI(title="Суфлёр · локальный движок", lifespan=lifespan)

    @app.get("/api/health")
    def health() -> JSONResponse:
        return JSONResponse(hub.info())

    @app.get("/", response_class=HTMLResponse)
    @app.get("/index.html", response_class=HTMLResponse)
    def index() -> HTMLResponse:
        return HTMLResponse(_index_html(), headers={"Cache-Control": "no-store"})

    @app.get("/client", response_class=HTMLResponse)
    @app.get("/client.html", response_class=HTMLResponse)
    @app.get("/c", response_class=HTMLResponse)
    def client() -> HTMLResponse:
        """Тонкий клиент для планшета/телефона: текст и подсветка без движка распознавания."""
        html = (WEB_DIR / "client.html").read_text(encoding="utf-8")
        return HTMLResponse(html, headers={"Cache-Control": "no-store"})

    @app.get("/api/info")
    def api_info() -> JSONResponse:
        lan = bool(getattr(args, "_lan", False))
        return JSONResponse(
            {
                "ok": True,
                "port": args.port,
                "lan": lan,
                "ips": lan_addresses() if lan else [],
                "clients": len(hub.client_clients),
            }
        )

    @app.get("/api/settings")
    def api_settings_get() -> JSONResponse:
        return JSONResponse(dict(_settings_payload(), ok=True))

    @app.post("/api/settings")
    async def api_settings_set(request: Request) -> JSONResponse:
        try:
            body = await request.json()
        except Exception:
            return JSONResponse({"ok": False, "error": "Некорректный JSON"}, status_code=400)
        if not isinstance(body, dict) or "python_path" not in body:
            return JSONResponse({"ok": False, "error": "Нужно поле python_path"}, status_code=400)
        value = body.get("python_path")
        if value is None:
            value = ""
        if not isinstance(value, str):
            return JSONResponse({"ok": False, "error": "python_path должен быть строкой"}, status_code=400)
        value = value.strip()
        if len(value) > 1000 or "\x00" in value or "\n" in value or "\r" in value:
            return JSONResponse({"ok": False, "error": "Слишком длинный или неверный путь"}, status_code=400)
        cfg = _read_config()
        cfg["python_path"] = value
        try:
            _write_config(cfg)
        except Exception as exc:  # noqa: BLE001
            return JSONResponse({"ok": False, "error": f"Не удалось сохранить: {exc}"}, status_code=500)
        return JSONResponse(dict(_settings_payload(), ok=True))

    @app.get("/api/devices")
    def devices() -> JSONResponse:
        return JSONResponse({"ok": True, "devices": get_input_devices()})

    @app.get("/api/mic-level")
    def mic_level(device: int | None = None) -> JSONResponse:
        return JSONResponse(measure_input_level(device))

    @app.websocket("/ws")
    async def ws_endpoint(ws: WebSocket) -> None:
        await ws.accept()
        hub.clients.add(ws)
        try:
            await ws.send_json(dict(hub.info(), type="hello"))
        except Exception:
            pass
        lang = ws.query_params.get("lang") or args.lang
        raw_device = ws.query_params.get("device")
        if raw_device not in (None, "", "null"):
            try:
                hub.set_device(int(raw_device))
            except ValueError:
                pass
        hub.ensure_started(lang)
        try:
            while True:
                raw = await ws.receive_text()
                try:
                    msg = json.loads(raw)
                except Exception:
                    continue
                if msg.get("cmd") == "lang":
                    value = msg.get("value") or "auto"
                    if hub.streamer is not None:
                        hub.streamer.set_lang(value)
                    hub.emit({"type": "lang", "lang": value})
                elif msg.get("cmd") == "device":
                    value = msg.get("value")
                    try:
                        hub.set_device(None if value in (None, "", "null") else int(value))
                    except (TypeError, ValueError):
                        pass
                elif msg.get("cmd") == "start":
                    hub.ensure_started(lang)
        except WebSocketDisconnect:
            pass
        except Exception:
            pass
        finally:
            hub.clients.discard(ws)
            if not hub.clients:
                hub.schedule_stop()

    @app.websocket("/ws/presenter")
    async def presenter_ws(ws: WebSocket) -> None:
        """Ведущая страница суфлёра присылает сюда текст и текущую позицию."""
        await ws.accept()
        try:
            await ws.send_json({"type": "hello", "state": hub.client_state})
            while True:
                raw = await ws.receive_text()
                try:
                    msg = json.loads(raw)
                except Exception:
                    continue
                if isinstance(msg, dict) and msg.get("type") == "state":
                    state = hub.update_client_state(msg)
                    await hub.broadcast_client_state(state)
        except WebSocketDisconnect:
            pass
        except Exception:
            pass

    @app.websocket("/ws/client")
    async def client_ws(ws: WebSocket) -> None:
        """Зритель получает состояние суфлёра; его собственные настройки живут в браузере."""
        await ws.accept()
        hub.client_clients.add(ws)
        try:
            await ws.send_json(dict(hub.client_state, type="state"))
            while True:
                await ws.receive_text()  # сообщения от клиента не нужны
        except WebSocketDisconnect:
            pass
        except Exception:
            pass
        finally:
            hub.client_clients.discard(ws)

    app.mount("/", NoCacheStaticFiles(directory=str(WEB_DIR), html=True), name="web")
    return app


# --------------------------------------------------------------------------- main
def open_app_window(url: str) -> None:
    pf = os.environ.get("ProgramFiles", r"C:\Program Files")
    pf86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
    candidates = [
        os.path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
        os.path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
    ]
    for exe in candidates:
        if os.path.exists(exe):
            try:
                subprocess.Popen([exe, f"--app={url}", "--start-maximized"])
                return
            except OSError:
                pass
    webbrowser.open(url)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Суфлёр: локальное распознавание речи (faster-whisper)")
    p.add_argument("--model", default=DEFAULT_MODEL, help="модель faster-whisper (HF id или локальный путь)")
    p.add_argument("--device", default="auto", choices=["auto", "cuda", "cpu"])
    p.add_argument("--compute-type", default=None, help="float16 / int8 / int8_float16 …")
    p.add_argument("--lang", default="auto", choices=["auto", "ru", "en", "both"])
    p.add_argument("--port", type=int, default=8766)
    p.add_argument(
        "--auto-port",
        action="store_true",
        help="взять первый свободный порт из диапазона 8766–8775 (как основной launcher)",
    )
    p.add_argument("--host", default=None, help="адрес прослушивания; 0.0.0.0 — доступ из локальной сети")
    p.add_argument("--lan", action="store_true", help="разрешить подключение с планшета или телефона (0.0.0.0)")
    p.add_argument("--input-device", type=int, default=None, help="индекс микрофона (см. --list-devices)")
    p.add_argument("--list-devices", action="store_true", help="показать микрофоны и выйти")
    p.add_argument("--no-open", action="store_true", help="не открывать окно браузера")
    return p.parse_args(argv)


def lan_addresses() -> list[str]:
    """IPv4-адреса компьютера в локальной сети (первым — основной)."""
    found: list[str] = []

    def add(ip: str) -> None:
        ip = (ip or "").strip()
        if not ip or ip.startswith("127.") or ip.startswith("169.254."):
            return
        if ip not in found:
            found.append(ip)

    # UDP-соединение не отправляет пакеты, но показывает адрес основного интерфейса.
    sock = None
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.connect(("8.8.8.8", 80))
        add(sock.getsockname()[0])
    except OSError:
        pass
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass

    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            add(info[4][0])
    except OSError:
        pass

    return found


def _port_busy(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.15)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def _our_app_on(port: int) -> bool:
    import urllib.request

    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=0.5) as resp:
            return json.loads(resp.read().decode("utf-8")).get("ok") is True
    except Exception:
        return False


def pick_port(preferred: int) -> int | None:
    """Первый свободный порт; None — суфлёр уже запущен и его нужно закрыть."""
    if not _port_busy(preferred):
        return preferred
    if _our_app_on(preferred):
        return None
    for port in range(preferred + 1, preferred + 10):
        if not _port_busy(port):
            return port
    return None


def main(argv: list[str] | None = None) -> None:
    args = parse_args(argv)
    if args.lang == "both":
        args.lang = "auto"

    if args.auto_port:
        port = pick_port(args.port)
        if port is None:
            print(
                f"Суфлёр уже запущен на порту {args.port} (или рядом с ним).\n"
                "Закройте его консоль и запустите start-lan.bat снова."
            )
            sys.exit(1)
        args.port = port

    if args.list_devices:
        print("Доступные микрофоны:")
        print(list_input_devices())
        return

    if not WEB_DIR.exists():
        print(f"Не найдена папка интерфейса: {WEB_DIR}")
        sys.exit(1)

    host = args.host or ("0.0.0.0" if args.lan else "127.0.0.1")
    lan = host not in ("127.0.0.1", "localhost")
    args._lan = lan

    app = create_app(args)
    url = f"http://127.0.0.1:{args.port}/"

    print()
    print("  Суфлёр · локальный движок")
    print(f"  Python: {sys.executable}")
    print(f"  {url}")
    if lan:
        ips = [host] if host != "0.0.0.0" else lan_addresses()
        print("  С планшета или телефона (та же сеть Wi-Fi):")
        if ips:
            for ip in ips:
                print(f"    Основной: http://{ip}:{args.port}/")
                print(f"    Клиент:   http://{ip}:{args.port}/client")
        else:
            print("    адрес не определён — посмотрите его в ipconfig")
        print("  Если страница не открывается — разрешите порт в брандмауэре Windows.")
    print(f"  Модель: {args.model}")
    print("  Остановить: Ctrl+C")
    print()

    if not args.no_open:
        threading.Timer(1.3, lambda: open_app_window(url)).start()

    uvicorn.run(app, host=host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
