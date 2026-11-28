"""Tests proving privacy-preserving Redacted Logging across the Voicebot pipeline (Days 25-27).

Asserts that:
1. Raw transcript text never appears in captured logs.
2. Raw audio byte payloads never appear in captured logs.
3. API keys and secrets in log arguments or messages are redacted.
4. End-to-end TranscriptionOrchestrator execution emits zero transcript text or audio bytes to logs.
"""

from __future__ import annotations

import logging
import pytest

from src.voice.event_stream import AudioEvent, BackendEventStream
from src.voice.logging import (
    RedactingLoggingFilter,
    configure_redacted_logging,
    redact_sensitive_text,
)
from src.voice.orchestrator import OrchestratorConfig, TranscriptionOrchestrator


class TestRedactedLoggingUnit:
    """Unit tests for RedactingLoggingFilter and redaction string helpers."""

    def test_redact_sensitive_text_patterns(self) -> None:
        raw_log = "Processing text='Confidential student speech' audio=b'\\x01\\x02\\x03\\x04\\x05' api_key=sk_live_1234567890"
        cleaned = redact_sensitive_text(raw_log)
        assert "Confidential student speech" not in cleaned
        assert "\\x01\\x02\\x03\\x04\\x05" not in cleaned
        assert "sk_live_1234567890" not in cleaned
        assert "[REDACTED_TEXT]" in cleaned
        assert "[REDACTED_AUDIO" in cleaned
        assert "[REDACTED_SECRET]" in cleaned

    def test_filter_redacts_bytes_and_dict_args(self, caplog: pytest.LogCaptureFixture) -> None:
        test_logger = logging.getLogger("src.voice.test_redaction_unit")
        redactor = configure_redacted_logging("src.voice.test_redaction_unit", level=logging.DEBUG)

        secret_bytes = b"\xaa\xbb\xcc\xdd\xee\xff" * 4
        with caplog.at_level(logging.DEBUG, logger="src.voice.test_redaction_unit"):
            test_logger.debug("Ingested audio chunk: %s", secret_bytes)
            test_logger.info("Received payload %s", {"text": "Private lecture transcript", "session_id": "s-1"})

        full_logs = caplog.text
        assert "Private lecture transcript" not in full_logs
        assert "\\xaa\\xbb" not in full_logs
        assert "[REDACTED_AUDIO_BYTES: 24 bytes]" in full_logs
        assert "[REDACTED_TEXT]" in full_logs
        assert redactor.redactions_applied >= 2


class TestPipelineZeroTranscriptAndAudioLeakageInLogs:
    """End-to-end test asserting full pipeline execution never logs transcript text or audio bytes."""

    @pytest.mark.anyio
    async def test_full_pipeline_logs_never_contain_transcript_or_audio(
        self, caplog: pytest.LogCaptureFixture
    ) -> None:
        secret_speech = "SUPER_SECRET_USER_TRANSCRIPT_PHRASE_XYZ"
        unique_audio_marker = b"\xde\xad\xbe\xef" * 400  # 1600 bytes

        session_id = "privacy-redaction-session"
        configure_redacted_logging("src.voice", level=logging.DEBUG)

        orch = TranscriptionOrchestrator(
            session_id=session_id,
            script=secret_speech,
            config=OrchestratorConfig(
                enable_reconciliation=True,
                enable_audio_reordering=True,
                confidence_threshold=0.5,
            ),
        )
        backend_stream = BackendEventStream(session_id=session_id)
        orch.connect_backend_stream(backend_stream)

        with caplog.at_level(logging.DEBUG, logger="src.voice"):
            await orch.push_audio_event(AudioEvent.started(session_id))
            for idx in range(5):
                await orch.push_audio_event(
                    AudioEvent.chunk(session_id, unique_audio_marker, chunk_index=idx)
                )
            await orch.push_audio_event(AudioEvent.ended(session_id))
            await orch.stop()

        # Verify pipeline actually transcribed the secret speech (sanity check)
        assert secret_speech in orch.get_final_text()

        # Assert logs NEVER contain the transcript text or raw audio payload
        captured_log_output = caplog.text
        assert secret_speech not in captured_log_output
        assert "SUPER_SECRET_USER_TRANSCRIPT" not in captured_log_output
        assert "\\xde\\xad\\xbe\\xef" not in captured_log_output
        assert "deadbeef" not in captured_log_output.lower()
