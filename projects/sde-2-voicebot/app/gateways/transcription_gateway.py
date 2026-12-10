"""Gateway connecting backend sessions to transcription."""

from __future__ import annotations

from datetime import datetime, timezone
import logging
from typing import Any, Callable, Optional

from src.voice.exceptions import TranscriberError
from src.voice.orchestrator import (
    OrchestratorConfig,
    OrchestratorState,
    TranscriptionOrchestrator,
)
from src.voice.preprocessing import AudioPreprocessorConfig
from src.voice.schemas import TranscriptEvent, TranscriptEventType


logger = logging.getLogger("voicebot.transcription_gateway")


def _format_transcript_timestamp(event_timestamp: datetime | None = None) -> str:
    """Format timestamp to match frontend TranscriptMessage display (e.g. '10:04 AM')."""
    now_local = datetime.now(timezone.utc).astimezone()
    formatted = now_local.strftime("%I:%M %p")
    return formatted.lstrip("0") or formatted


class TranscriptMessageMapper:
    """Maps backend TranscriptEvent objects to frontend TranscriptMessage payloads."""

    def __init__(self, initial_next_id: int = 1, speaker: str = "Student") -> None:
        self._next_id = max(1, initial_next_id)
        self._speaker = speaker
        self._segment_message_ids: dict[str, int] = {}
        self._last_revisions: dict[str, int] = {}
        self._finalized_segments: set[str] = set()
        self._seen_event_ids: set[str] = set()

    @property
    def next_id(self) -> int:
        return self._next_id

    def to_message(self, event: TranscriptEvent) -> Optional[dict[str, Any]]:
        """Convert an interim/final TranscriptEvent to a TranscriptMessage dict, or None if skipped/duplicate."""
        if event.event_id in self._seen_event_ids:
            return None
        self._seen_event_ids.add(event.event_id)

        if event.event_type not in (
            TranscriptEventType.INTERIM_TRANSCRIPT,
            TranscriptEventType.FINAL_TRANSCRIPT,
        ):
            return None

        if event.segment is None:
            return None

        segment = event.segment
        is_final = event.event_type == TranscriptEventType.FINAL_TRANSCRIPT

        # Suppress duplicate or stale interim events once a segment is finalized.
        if segment.id in self._finalized_segments:
            return None

        message_id = self._segment_message_ids.get(segment.id)
        if message_id is None:
            message_id = self._next_id
            self._next_id += 1
            self._segment_message_ids[segment.id] = message_id

        meta = event.metadata or {}
        prev_revision = self._last_revisions.get(segment.id, 0)

        if is_final:
            self._finalized_segments.add(segment.id)
            if prev_revision > 0:
                revision = prev_revision + 1
                is_revised = True
            else:
                prior_meta_revs = meta.get("total_revisions_for_segment")
                if isinstance(prior_meta_revs, int) and prior_meta_revs > 0:
                    revision = prior_meta_revs + 1
                    is_revised = True
                else:
                    revision = 1
                    is_revised = False
        else:
            meta_revision = meta.get("revision")
            if isinstance(meta_revision, int) and meta_revision > prev_revision:
                revision = meta_revision
            else:
                revision = prev_revision + 1
            is_revised = revision > 1

        self._last_revisions[segment.id] = revision

        return {
            "id": message_id,
            "speaker": self._speaker,
            "text": segment.text,
            "timestamp": _format_transcript_timestamp(event.timestamp),
            "type": "final" if is_final else "interim",
            "confidence": round(float(segment.confidence), 4),
            "revision": revision,
            "isRevised": is_revised,
        }


class TranscriptionGateway:

    def create_orchestrator(
        self,
        session_id: str,
        sample_rate: int = 16000,
        channels: int = 1,
    ) -> TranscriptionOrchestrator:
        """Create a TranscriptionOrchestrator configured for the incoming audio format."""
        needs_preprocessing = sample_rate != 16000 or channels != 1
        config = OrchestratorConfig(
            enable_preprocessing=needs_preprocessing,
            preprocessor_config=(
                AudioPreprocessorConfig(
                    target_sample_rate=16000,
                    target_channels=1,
                )
                if needs_preprocessing
                else None
            ),
        )
        return TranscriptionOrchestrator(
            session_id=session_id,
            config=config,
        )

    async def transcribe(
        self,
        session_id: str,
        correlation_id: str,
        audio_data: bytes,
        sample_rate: int = 16000,
        channels: int = 1,
    ) -> str:

        log_context = {
            "session_id": session_id,
            "correlation_id": correlation_id,
        }

        logger.info(
            "Transcription started",
            extra=log_context,
        )

        try:
            orchestrator = TranscriptionOrchestrator(
                session_id=session_id
            )

            await orchestrator.process_audio(
                audio_data=audio_data,
                sample_rate=sample_rate,
                channels=channels,
            )

            transcript = orchestrator.get_final_text()

            logger.info(
                "Transcription completed",
                extra=log_context,
            )

            return transcript

        except Exception:
            logger.exception(
                "Transcription failed",
                extra=log_context,
            )

            raise

    async def transcribe_with_events(
        self,
        session_id: str,
        correlation_id: str,
        audio_data: bytes = b"",
        sample_rate: int = 16000,
        channels: int = 1,
        initial_message_id: int = 1,
        on_message: Optional[Callable[[dict[str, Any]], None]] = None,
        finalize: bool = True,
        orchestrator: Optional[TranscriptionOrchestrator] = None,
        mapper: Optional[TranscriptMessageMapper] = None,
    ) -> dict[str, Any]:
        """Run transcription and emit genuine interim and final TranscriptMessage payloads."""
        log_context = {
            "session_id": session_id,
            "correlation_id": correlation_id,
        }

        logger.info(
            "Streaming transcription started",
            extra=log_context,
        )

        active_orchestrator = orchestrator or self.create_orchestrator(
            session_id=session_id,
            sample_rate=sample_rate,
            channels=channels,
        )
        active_mapper = mapper or TranscriptMessageMapper(
            initial_next_id=initial_message_id,
        )

        emitted_messages: list[dict[str, Any]] = []
        captured_errors: list[str] = []

        def handle_event(event: TranscriptEvent) -> None:
            if event.event_type == TranscriptEventType.ERROR and event.error is not None:
                captured_errors.append(event.error.message)
                return

            message = active_mapper.to_message(event)
            if message is None:
                return

            emitted_messages.append(message)
            if on_message is not None:
                on_message(message)

        active_orchestrator.add_event_listener(handle_event)

        try:
            if finalize:
                if audio_data:
                    await active_orchestrator.process_audio(
                        audio_data=audio_data,
                        sample_rate=sample_rate,
                        channels=channels,
                    )
                else:
                    if active_orchestrator.state == OrchestratorState.RUNNING:
                        await active_orchestrator.finish_audio()
                    if not active_orchestrator.is_closed:
                        await active_orchestrator.stop()
            else:
                if active_orchestrator.state in (
                    OrchestratorState.IDLE,
                    OrchestratorState.STOPPED,
                ):
                    await active_orchestrator.start()

                if audio_data:
                    audio_config = getattr(
                        active_orchestrator.transcriber.config,
                        "audio_config",
                        None,
                    )
                    chunk_size = getattr(audio_config, "chunk_size_bytes", 3200)
                    for offset in range(0, len(audio_data), chunk_size):
                        chunk = audio_data[offset : offset + chunk_size]
                        if chunk:
                            await active_orchestrator.push_audio(
                                chunk,
                                sample_rate=sample_rate,
                                channels=channels,
                            )

                await active_orchestrator._audio_queue.join()

            if (
                active_orchestrator.state == OrchestratorState.ERROR
                or (captured_errors and not active_orchestrator.is_fallback_active and not emitted_messages)
            ):
                error_detail = captured_errors[-1] if captured_errors else "Transcription failed."
                raise TranscriberError(error_detail)

            logger.info(
                "Streaming transcription completed",
                extra=log_context,
            )

            return {
                "transcript": active_orchestrator.get_final_text(),
                "interim_text": active_orchestrator.get_interim_text(),
                "messages": emitted_messages,
                "orchestrator": None if finalize else active_orchestrator,
                "mapper": None if finalize else active_mapper,
            }
        except Exception:
            logger.exception(
                "Streaming transcription failed",
                extra=log_context,
            )
            if not active_orchestrator.is_closed:
                try:
                    await active_orchestrator.cancel(reason="transcription_error")
                except Exception:
                    pass
            raise
        finally:
            active_orchestrator.remove_event_listener(handle_event)
