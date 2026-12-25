from __future__ import annotations

import asyncio
import gc

import pytest

from hub.util import join_task


PRIVATE_DETAIL = "InventedPrivateProviderDetail_4tK"


async def settle() -> None:
    for _ in range(5):
        await asyncio.sleep(0)


@pytest.mark.anyio
async def test_failure_after_the_caller_was_cancelled_is_reported_without_its_text(caplog) -> None:
    reported_by_loop: list[dict] = []
    asyncio.get_running_loop().set_exception_handler(lambda _loop, context: reported_by_loop.append(context))
    waiting, release = asyncio.Event(), asyncio.Event()

    async def work() -> None:
        waiting.set()
        await release.wait()
        raise RuntimeError(PRIVATE_DETAIL)

    async def caller() -> None:
        # Like the TTS context cleanup: nobody else joins this task afterwards.
        await join_task(asyncio.create_task(work()))

    cancelled = asyncio.create_task(caller())
    await waiting.wait()
    cancelled.cancel()
    with pytest.raises(asyncio.CancelledError):
        await cancelled
    del cancelled
    release.set()
    await settle()
    gc.collect()
    await settle()

    assert reported_by_loop == []
    assert PRIVATE_DETAIL not in caplog.text
    assert caplog.messages == ["Background task failed after its caller was cancelled"]


@pytest.mark.anyio
async def test_cancelled_caller_leaves_the_task_running_for_the_next_join() -> None:
    waiting, release = asyncio.Event(), asyncio.Event()

    async def work() -> str:
        waiting.set()
        await release.wait()
        return "settled"

    task = asyncio.create_task(work())
    first = asyncio.create_task(join_task(task))
    await waiting.wait()
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    assert not task.done()
    release.set()
    assert await join_task(task) == "settled"


@pytest.mark.anyio
async def test_waiting_caller_still_gets_the_failure() -> None:
    async def work() -> None:
        raise RuntimeError(PRIVATE_DETAIL)

    with pytest.raises(RuntimeError, match=PRIVATE_DETAIL):
        await join_task(asyncio.create_task(work()))
