from __future__ import annotations

import asyncio
import logging
import math
from collections.abc import Awaitable, Callable
from contextlib import AsyncExitStack
from datetime import timedelta
from functools import wraps
from pathlib import Path

import typer
from aioesphomeapi.model import EntityState, MediaPlayerInfo

from hub.adapters.agent.psfn_streaming import PsfnStreamingProvider
from hub.adapters.stt.deepgram_live import DeepgramLiveSTTProvider
from hub.adapters.tts.elevenlabs_streaming import ElevenLabsStreamingTTS
from hub.devices.esphome_session import ESPHomeSession
from hub.devices.interaction_runtime import (
    ESPHomeInteractionRecorder,
    SatelliteInteraction,
    deliver_interaction,
    find_headpat_signal_key,
)
from hub.devices.realtime_server import RealtimeVoiceServer
from hub.devices.voice_runtime_streaming import StreamingVoiceAssistantRuntime
from hub.media.http_audio import StaticAudioServer
from hub.runtime import load_runtime_config
from hub.security.device_assertion import HubDeviceAssertionIssuer
from hub.storage.session_cache import SessionCache
from hub.storage.artifacts import ArtifactStore
from hub.util import join_task


class _VoiceCallbacks:
    def __init__(self) -> None:
        self._tasks: set[asyncio.Task] = set()
        self._closed = False

    def wrap(self, callback):
        @wraps(callback)
        async def owned(*args, **kwargs):
            if self._closed:
                return None
            task = asyncio.current_task()
            assert task is not None
            self._tasks.add(task)
            try:
                return await callback(*args, **kwargs)
            finally:
                self._tasks.discard(task)

        return owned

    def close(self) -> None:
        self._closed = True

    async def aclose(self) -> None:
        self.close()
        async with AsyncExitStack() as resources:
            for task in tuple(self._tasks):
                if not task.cancelling():
                    task.cancel()
                resources.push_async_callback(_cancel_runtime_task, task)


class _HeadpatCallbacks:
    """Own one running delivery and coalesce at most one pending headpat."""

    def __init__(
        self,
        *,
        recorder: ESPHomeInteractionRecorder,
        deliver: Callable[[SatelliteInteraction], Awaitable[None]],
    ) -> None:
        self._recorder = recorder
        self._deliver = deliver
        self._worker: asyncio.Task[None] | None = None
        self._pending: EntityState | None = None
        self._closed = False

    def handle_state(self, state: EntityState) -> None:
        if self._closed or not self._recorder.accepts(state):
            return
        if self._worker is not None:
            self._pending = state
            return
        self._worker = asyncio.create_task(self._run(state), name="hub-esphome-headpat")

    async def _run(self, state: EntityState) -> None:
        try:
            while not self._closed:
                try:
                    interaction = self._recorder.handle_state(state)
                except Exception:
                    typer.echo("Headpat recording failed")
                    interaction = None
                if interaction is not None:
                    typer.echo("Interaction received")
                    await self._deliver(interaction)
                if self._closed or self._pending is None:
                    return
                state, self._pending = self._pending, None
        finally:
            self._worker = None
            self._pending = None

    def close(self) -> None:
        self._closed = True
        self._pending = None

    async def aclose(self) -> None:
        self.close()
        worker = self._worker
        if worker is not None:
            await _cancel_runtime_task(worker)


async def _run_esphome_runtime(
    *,
    config,
    audio_server: StaticAudioServer,
    session_cache: SessionCache,
) -> None:
    assert config.esphome_target is not None
    stt = DeepgramLiveSTTProvider(api_key=config.deepgram_api_key)
    tts = ElevenLabsStreamingTTS(
        api_key=config.elevenlabs_api_key,
        voice_id=config.elevenlabs_voice_id,
        model_id=config.elevenlabs_model_id,
    )
    agent = PsfnStreamingProvider(
        api_base_url=config.psfn_api_base_url,
        api_key=config.psfn_api_key,
        provider_name=config.psfn_provider,
        model_name=config.psfn_model,
        author_id=config.psfn_author_id,
        author_name=config.psfn_author_name,
        claim_config=config.psfn_satellite_claim,
        client_certificate=config.psfn_client_certificate,
        device_assertion_issuer=(
            HubDeviceAssertionIssuer(config.hub_device_assertion)
            if config.hub_device_assertion is not None
            else None
        ),
    )
    async def deliver_headpat(interaction: SatelliteInteraction) -> None:
        try:
            await deliver_interaction(
                interaction,
                submitter=agent,
                conversation_id=config.voice_conversation_id,
            )
            typer.echo("Headpat delivered")
        except Exception:
            typer.echo("Headpat delivery failed")

    try:
        while True:
            runtime: StreamingVoiceAssistantRuntime | None = None
            callbacks = _VoiceCallbacks()
            headpats: _HeadpatCallbacks | None = None
            try:
                async with ESPHomeSession(config.esphome_target) as session:
                    await session.device_info()
                    entities, _ = await session.list_entities_services()
                    media_player_key = next(
                        (entity.key for entity in entities if isinstance(entity, MediaPlayerInfo)),
                        None,
                    )
                    headpat_signal_key = find_headpat_signal_key(entities)
                    if headpat_signal_key is not None:
                        interaction_recorder = ESPHomeInteractionRecorder(
                            headpat_signal_key=headpat_signal_key,
                            endpoint_id=config.psfn_satellite_claim.endpoint_id,
                            artifacts_root=config.artifacts_root,
                        )
                        headpats = _HeadpatCallbacks(
                            recorder=interaction_recorder,
                            deliver=deliver_headpat,
                        )
                        session.subscribe_states(headpats.handle_state)
                    runtime = StreamingVoiceAssistantRuntime(
                        session=session,
                        stt=stt,
                        agent=agent,
                        tts=tts,
                        audio_server=audio_server,
                        session_cache=session_cache,
                        artifacts_root=config.artifacts_root,
                        continue_conversation=config.continue_conversation,
                        announcement_timeout_seconds=config.announcement_timeout_seconds,
                        reply_timeout_seconds=config.reply_timeout_seconds,
                        initial_silence_timeout_seconds=config.voice_initial_silence_timeout_seconds,
                        endpointing_grace_seconds=config.voice_endpointing_grace_seconds,
                        silence_timeout_seconds=config.voice_silence_timeout_seconds,
                        max_turn_seconds=config.voice_max_turn_seconds,
                        speech_rms_threshold=config.voice_speech_rms_threshold,
                        min_speech_chunks_for_endpointing=config.voice_min_speech_chunks_for_endpointing,
                        media_player_key=media_player_key,
                        pinned_conversation_id=config.voice_conversation_id,
                    )
                    unsubscribe = session.subscribe_voice_assistant(
                        handle_start=callbacks.wrap(runtime.handle_start),
                        handle_stop=callbacks.wrap(runtime.handle_stop),
                        handle_audio=callbacks.wrap(runtime.handle_audio),
                    )
                    async with AsyncExitStack() as endpoint:
                        endpoint.callback(unsubscribe)
                        endpoint.callback(callbacks.close)
                        if headpats is not None:
                            endpoint.callback(headpats.close)
                        typer.echo("ESPHome connected")
                        await session.wait_disconnected()
                typer.echo("ESPHome connection lost; reconnecting in 2 seconds")
            except Exception:
                if asyncio.current_task().cancelling():
                    raise
                typer.echo("ESPHome connection failed; reconnecting in 5 seconds")
                await asyncio.sleep(5)
                continue
            finally:
                callbacks.close()
                if headpats is not None:
                    headpats.close()
                async with AsyncExitStack() as endpoint:
                    if runtime is not None:
                        endpoint.push_async_callback(runtime.aclose)
                    endpoint.push_async_callback(callbacks.aclose)
                    if headpats is not None:
                        endpoint.push_async_callback(headpats.aclose)
            await asyncio.sleep(2)
    finally:
        async with AsyncExitStack() as resources:
            resources.push_async_callback(tts.aclose)
            resources.push_async_callback(stt.aclose)
            resources.push_async_callback(agent.aclose)


async def _run_realtime_runtime(
    *,
    config,
    audio_server: StaticAudioServer,
    session_cache: SessionCache,
) -> None:
    async with RealtimeVoiceServer(
        host=config.realtime_target.bind_host,
        port=config.realtime_target.port,
        auth_token=config.realtime_access.token,
        developer_mode=config.realtime_access.developer_mode,
        allowed_origins=config.realtime_access.allowed_origins,
        artifacts_root=config.artifacts_root,
        audio_server=audio_server,
        session_cache=session_cache,
        deepgram_api_key=config.deepgram_api_key,
        elevenlabs_api_key=config.elevenlabs_api_key,
        elevenlabs_voice_id=config.elevenlabs_voice_id,
        elevenlabs_model_id=config.elevenlabs_model_id,
        psfn_api_base_url=config.psfn_api_base_url,
        psfn_api_key=config.psfn_api_key,
        psfn_provider=config.psfn_provider,
        psfn_model=config.psfn_model,
        psfn_author_id=config.psfn_author_id,
        psfn_author_name=config.psfn_author_name,
        psfn_satellite_claim=config.psfn_satellite_claim,
        psfn_client_certificate=config.psfn_client_certificate,
    ):
        while True:
            await asyncio.sleep(3600)


async def _artifact_cleanup(stores: tuple[ArtifactStore, ...], interval_seconds: float) -> None:
    while True:
        await asyncio.sleep(interval_seconds)
        for store in stores:
            cleanup = asyncio.create_task(asyncio.to_thread(store.cleanup))
            try:
                await join_task(cleanup)
            except asyncio.CancelledError:
                try:
                    await cleanup
                except Exception:
                    logging.getLogger(__name__).error("Artifact cleanup failed")
                raise
            except Exception:
                logging.getLogger(__name__).error("Artifact cleanup failed")


async def _finish_shutdown(shutdown: asyncio.Task[None]) -> None:
    cancelled = False
    while not shutdown.done():
        try:
            await join_task(shutdown)
        except asyncio.CancelledError:
            cancelled = True
    shutdown.result()
    if cancelled:
        raise asyncio.CancelledError


async def _cancel_runtime_task(task: asyncio.Task[None]) -> None:
    if not task.cancelling():
        task.cancel()
    try:
        await task
    except asyncio.CancelledError:
        pass  # This task's owner requested its cancellation and has joined it.


async def _shutdown_runtime(*, endpoints, maintenance, audio_server, artifacts) -> None:
    async with AsyncExitStack() as resources:
        resources.callback(artifacts.close)
        resources.callback(audio_server.stop)
        if maintenance is not None:
            resources.push_async_callback(_cancel_runtime_task, maintenance)
        if endpoints is not None:
            resources.push_async_callback(_cancel_runtime_task, endpoints)


async def _run_endpoints(*, config, audio_server, session_cache) -> None:
    async with asyncio.TaskGroup() as task_group:
        if config.device_transport in {"esphome", "hybrid"}:
            task_group.create_task(
                _run_esphome_runtime(
                    config=config,
                    audio_server=audio_server,
                    session_cache=session_cache,
                )
            )
        if config.device_transport in {"realtime", "hybrid"}:
            task_group.create_task(
                _run_realtime_runtime(
                    config=config,
                    audio_server=audio_server,
                    session_cache=session_cache,
                )
            )


async def _run_runtime(project_root: Path, *, artifact_cleanup_interval_seconds: float = 60) -> None:
    if not math.isfinite(artifact_cleanup_interval_seconds) or artifact_cleanup_interval_seconds <= 0:
        raise ValueError("Artifact cleanup interval must be positive and finite")
    config = load_runtime_config(project_root)
    artifacts = ArtifactStore(config.artifacts_root)
    audio_server = StaticAudioServer(
        host=config.audio_bind_host,
        port=config.audio_port,
        root=config.audio_root,
        public_host=config.audio_public_host,
        public_port=config.audio_public_port,
        public_base_url=config.audio_access.public_base_url,
        relay_token=config.audio_access.relay_token,
        developer_mode=config.audio_access.developer_mode,
        limits=config.audio_limits,
    )
    session_cache = SessionCache(ttl=timedelta(seconds=config.session_ttl_seconds), max_sessions=config.session_max_sessions)
    maintenance: asyncio.Task | None = None
    endpoints: asyncio.Task | None = None
    try:
        audio_server.start()
        maintenance = asyncio.create_task(
            _artifact_cleanup((artifacts, audio_server.artifact_store), artifact_cleanup_interval_seconds),
            name="hub-artifact-cleanup",
        )
        typer.echo("Voice bridge listeners started")
        typer.echo("Voice bridge is running. Press Ctrl-C to stop.")
        endpoints = asyncio.create_task(
            _run_endpoints(config=config, audio_server=audio_server, session_cache=session_cache),
            name="hub-endpoints",
        )
        await join_task(endpoints)
    finally:
        shutdown = asyncio.create_task(
            _shutdown_runtime(
                endpoints=endpoints, maintenance=maintenance, audio_server=audio_server, artifacts=artifacts,
            ),
            name="hub-runtime-shutdown",
        )
        await _finish_shutdown(shutdown)


def run() -> None:
    """Run the end-to-end voice bridge for the configured ESPHome endpoint."""
    try:
        asyncio.run(_run_runtime(Path.cwd()))
    except KeyboardInterrupt:
        typer.echo("Stopped voice bridge")
    except Exception:
        typer.echo("Voice bridge failed; verify configuration and service availability", err=True)
        raise typer.Exit(1) from None
