"""Ежечасные файловые логи: logs/YYYY/MM/DD/HH.log.

Путь пересчитывается на каждый emit — смена часа/дня переоткрывает файл сама,
никаких таймеров и фоновых потоков. Подключается к root-логгеру в main.py,
поэтому покрывает все логгеры tradeverse.* и uvicorn без правок модулей.
"""
from __future__ import annotations

import logging
import os
from datetime import datetime


class HourlyFileHandler(logging.Handler):
    def __init__(self, base_dir: str) -> None:
        super().__init__()
        self.base_dir = base_dir
        self._stream = None
        self._path = ""

    def _open_for(self, now: datetime) -> None:
        rel = os.path.join(
            f"{now.year:04d}", f"{now.month:02d}", f"{now.day:02d}"
        )
        path = os.path.join(self.base_dir, rel, f"{now.hour:02d}.log")
        if path != self._path:
            if self._stream:
                self._stream.close()
            os.makedirs(os.path.dirname(path), exist_ok=True)
            self._stream = open(path, "a", encoding="utf-8")
            self._path = path

    def emit(self, record: logging.LogRecord) -> None:
        try:
            # локальное время: чтобы папки совпадали с %(asctime)s из basicConfig (тоже локальное)
            self._open_for(datetime.fromtimestamp(record.created))
            self._stream.write(self.format(record) + "\n")
            self._stream.flush()
        except Exception:
            self.handleError(record)


def setup_hourly_file_logging(base_dir: str) -> None:
    handler = HourlyFileHandler(base_dir)
    handler.setFormatter(
        logging.Formatter("%(asctime)s %(levelname)s [%(name)s] %(message)s")
    )
    logging.getLogger().addHandler(handler)
