"""Подготовка рабочего окружения Суфлёра после клонирования репозитория.

Не входит в репозиторий: runtime/python, model/hub, settings.json, .venv.
Скрипт ставит зависимости в выбранный Python и скачивает модели Whisper.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import venv
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REPOS = (
    "deepdml/faster-whisper-large-v3-turbo-ct2",
    "Systran/faster-whisper-small",
)


def run(cmd: list[str], env: dict | None = None, cwd: Path | None = None) -> None:
    print("> " + " ".join(cmd), flush=True)
    subprocess.run(cmd, check=True, env=env, cwd=str(cwd or ROOT))


def works(python: str) -> bool:
    try:
        result = subprocess.run(
            [python, "-c", "import sys; print(sys.executable)"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except Exception:
        return False
    return result.returncode == 0 and bool((result.stdout or "").strip())


def has_gpu() -> bool:
    if not shutil.which("nvidia-smi"):
        return False
    try:
        result = subprocess.run(
            ["nvidia-smi", "-L"], capture_output=True, text=True, timeout=15, check=False
        )
    except Exception:
        return False
    return result.returncode == 0 and "GPU" in (result.stdout or "")


def choose_python(explicit: str | None) -> str:
    if explicit and works(explicit):
        return explicit
    cfg_path = ROOT / "settings.json"
    try:
        configured = str(json.loads(cfg_path.read_text(encoding="utf-8")).get("python_path") or "")
        if configured and works(configured):
            return configured
    except Exception:
        pass
    if works(sys.executable):
        return sys.executable
    raise SystemExit("Не нашёл рабочий Python. Укажите его: setup.bat --python \"C:\\...\\python.exe\"")


def prepare_venv(base_python: str, system_site_packages: bool) -> str:
    venv_dir = ROOT / ".venv"
    python = venv_dir / "Scripts" / "python.exe"
    if not python.exists():
        print(f"Создаю виртуальное окружение: {venv_dir}", flush=True)
        venv.EnvBuilder(
            with_pip=True,
            system_site_packages=system_site_packages,
        ).create(venv_dir)
    if not python.exists() or not works(str(python)):
        raise SystemExit("Не удалось создать .venv")
    return str(python)


def install(python: str, gpu: bool) -> None:
    run([python, "-m", "pip", "install", "-r", str(ROOT / "requirements.txt")])
    if gpu:
        run([python, "-m", "pip", "install", "-r", str(ROOT / "requirements-gpu.txt")])


def download_models(python: str) -> None:
    env = os.environ.copy()
    env["HF_HOME"] = str(ROOT / "model")
    env.pop("HF_HUB_OFFLINE", None)
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"

    code = r'''
import pathlib, sys
from huggingface_hub import snapshot_download
root = pathlib.Path(sys.argv[1])
cache = root / "model" / "hub"
cache.mkdir(parents=True, exist_ok=True)
repos = [
    "deepdml/faster-whisper-large-v3-turbo-ct2",
    "Systran/faster-whisper-small",
]
for repo in repos:
    print("MODEL", repo, flush=True)
    try:
        snapshot_download(repo_id=repo, cache_dir=str(cache), local_files_only=True)
        print("  уже есть в кэше", flush=True)
    except Exception:
        snapshot_download(repo_id=repo, cache_dir=str(cache), max_workers=4)
        print("  загружено", flush=True)
'''
    run([python, "-c", code, str(ROOT)], env=env)


def save_settings(python: str) -> None:
    path = ROOT / "settings.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            data = {}
    except Exception:
        data = {}
    data["python_path"] = python
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"settings.json: python_path = {python}", flush=True)


def main() -> None:
    p = argparse.ArgumentParser(description="Установка зависимостей и моделей Суфлёра")
    p.add_argument("--python", help="python.exe, в который ставить зависимости")
    p.add_argument("--venv", action="store_true", help="создать/использовать .venv на базе этого Python")
    p.add_argument("--system-site-packages", action="store_true", help="разрешить .venv видеть пакеты базового Python")
    p.add_argument("--gpu", action="store_true", help="принудительно поставить CUDA-пакеты")
    p.add_argument("--no-gpu", action="store_true", help="не ставить CUDA-пакеты")
    p.add_argument("--skip-models", action="store_true", help="не скачивать модели")
    p.add_argument("--models-only", action="store_true", help="только скачать модели")
    args = p.parse_args()

    base = choose_python(args.python)
    print(f"Базовый Python: {base}", flush=True)

    target = prepare_venv(base, args.system_site_packages) if args.venv else base
    print(f"Рабочий Python: {target}", flush=True)

    gpu = (not args.no_gpu) and (args.gpu or has_gpu())
    if not args.models_only:
        install(target, gpu)
    else:
        print("Пропускаю pip (--models-only)", flush=True)

    if not args.skip_models:
        download_models(target)

    save_settings(target)
    print()
    print("Готово. Запуск: start.bat  (или start-lan.bat / start-cpu.bat)", flush=True)


if __name__ == "__main__":
    main()
