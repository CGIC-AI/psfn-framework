from __future__ import annotations

import asyncio
from dataclasses import fields, is_dataclass
from datetime import datetime, timezone
from enum import Enum
import json
import logging
from pathlib import Path
from typing import Any


async def join_task(task: asyncio.Future[Any]) -> Any:
    """Await ``task`` without passing our own cancellation on to it.

    Same contract as ``asyncio.shield``, except for a failure raised after the
    waiter was cancelled. ``shield`` leaves that to the event loop, which logs
    the failure's text; here only the fact is logged. Joining again raises it.
    """
    try:
        await asyncio.wait({task})
    except asyncio.CancelledError:
        task.remove_done_callback(_report_late_failure)
        task.add_done_callback(_report_late_failure)
        raise
    return task.result()


def _report_late_failure(task: asyncio.Future[Any]) -> None:
    if not task.cancelled() and task.exception() is not None:
        logging.getLogger(__name__).error("Background task failed after its caller was cancelled")


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def isoformat_z(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def ensure_directory(path: Path) -> Path:
    from hub.storage.artifacts import _directory
    import os
    descriptor = _directory(path, create=True)
    try:
        os.fchmod(descriptor, 0o700)
    finally:
        os.close(descriptor)
    return path


def to_jsonable(value: Any) -> Any:
    if is_dataclass(value):
        return {field.name: to_jsonable(getattr(value, field.name)) for field in fields(value)}
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, datetime):
        return isoformat_z(value)
    if isinstance(value, Enum):
        return value.name
    if isinstance(value, dict):
        return {str(key): to_jsonable(item) for key, item in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [to_jsonable(item) for item in value]
    return value


def write_json(path: Path, data: Any) -> None:
    from hub.storage.artifacts import ArtifactStore
    ArtifactStore.write_private_bytes(path, (json.dumps(to_jsonable(data), indent=2, sort_keys=True) + "\n").encode("utf-8"))
