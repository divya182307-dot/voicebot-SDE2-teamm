"""Tests for Long-Session Consistency and Mid-Stream Cancellation Invariants (Days 25-27).

Verifies:
1. Long-session streaming (50+ turns, 1,000+ audio chunks):
   - Zero duplicated final segments.
   - Zero lost final segments.
   - Strict chronological ordering (`start_time_ms` non-decreasing).
   - Strictly monotonic sequence numbers across all emitted events.
2. Mid-stream cancellation consistency:
   - Cancelling mid-utterance leaves committed final segments intact and consistent.
   - Zero segments (interim or final) are emitted after `cancel()` completes.
   - Even if a misbehaving adapter attempts to emit events after cancel, they are blocked.
"""

from __future__ import annotations

import asyncio
from typing import List
import pytest

from src.voice.adapter import BaseTranscriber
from src.voice.event_stream import AudioEvent, BackendEventStream
from src.voice.orchestrator import OrchestratorConfig, OrchestratorState, TranscriptionOrchestrator
from src.voice.schemas import TranscriptEvent, TranscriptEventType, TranscriptSegment


# ==============================================================================
# 1. Long-Session Consistency Tests
# ==============================================================================

class TestLongSessionConsistency:
    """Stress tests proving zero duplicates, zero losses, and strict order over long sessions."""

    @pytest.mark.anyio
    async def test_long_session_50_utterances_1000_chunks(self) -> None:
        """Stream 50 distinct utterances across 1,000+ chunks and verify all invariants."""
        num_turns = 50
        chunks_per_turn = 20  # 50 * 20 = 1,000 chunks (100 seconds of simulated audio)
        session_id = "long-session-50-turns"

        scripts = [f"Turn number {i} discusses algorithmic complexity." for i in range(num_turns)]

        orch = TranscriptionOrchestrator(
            session_id=session_id,
            script=scripts,
            config=OrchestratorConfig(
                chunk_buffer_size=500,
                enable_reconciliation=True,
                enforce_session_id=True,
            ),
        )
        backend_stream = BackendEventStream(session_id=session_id)
        orch.connect_backend_stream(backend_stream)

        await orch.push_audio_event(AudioEvent.started(session_id))

        chunk_bytes = b"\x01\x00" * 1600  # 100ms chunk @ 16kHz mono
        total_chunks = num_turns * chunks_per_turn
        for idx in range(total_chunks):
            await orch.push_audio_event(AudioEvent.chunk(session_id, chunk_bytes, chunk_index=idx))

        await orch.push_audio_event(AudioEvent.ended(session_id))
        await orch.stop()

        snapshot = orch.get_snapshot()
        final_segments = snapshot.final_segments

        # 1. No lost final segments: every turn must be finalized
        assert len(final_segments) == num_turns
        assert orch.metrics.chunks_ingested == total_chunks

        # 2. No duplicated final segment IDs or texts
        seen_ids = set()
        for idx, seg in enumerate(final_segments):
            assert seg.id not in seen_ids, f"Duplicate segment ID {seg.id} at index {idx}"
            seen_ids.add(seg.id)
            assert f"Turn number {idx}" in seg.text

        # 3. Strict chronological ordering (start_time_ms non-decreasing)
        for i in range(1, len(final_segments)):
            assert final_segments[i].start_time_ms >= final_segments[i - 1].start_time_ms
            assert final_segments[i].end_time_ms >= final_segments[i].start_time_ms

        # 4. Strictly monotonic sequence numbers across emitted events
        events = orch.events_history
        assert len(events) > num_turns
        seq_nums = [ev.sequence_number for ev in events if ev.sequence_number is not None]
        for i in range(1, len(seq_nums)):
            assert seq_nums[i] > seq_nums[i - 1]

        # 5. Backend stream parity
        assert backend_stream.events_published == len(events)
        assert all(ev.session_id == session_id for ev in backend_stream.history)


# ==============================================================================
# 2. Mid-Stream Cancellation Consistency Tests
# ==============================================================================

class TestCancellationConsistency:
    """Verify consistent transcript state and zero post-cancel segment emissions."""

    @pytest.mark.anyio
    async def test_mid_stream_cancel_leaves_consistent_transcript_and_blocks_post_cancel_emissions(self) -> None:
        """Commit turn 1, start turn 2, cancel mid-stream, and prove no segments emit after cancel."""
        session_id = "cancel-consistency-sess"
        scripts = [
            "First completed utterance stays committed.",
            "Second utterance will be interrupted mid-stream.",
        ]

        orch = TranscriptionOrchestrator(
            session_id=session_id,
            script=scripts,
        )
        backend_stream = BackendEventStream(session_id=session_id)
        orch.connect_backend_stream(backend_stream)

        emitted_events: List[TranscriptEvent] = []
        orch.add_event_listener(lambda ev: emitted_events.append(ev))

        await orch.start()
        chunk = b"\x02\x00" * 1600  # 100ms chunk

        # Push enough chunks to complete first utterance (1500ms default -> 16 chunks)
        for _ in range(18):
            await orch.push_audio(chunk)
        await asyncio.sleep(0.05)

        # Start second utterance (push 3 chunks), then cancel mid-stream
        for _ in range(3):
            await orch.push_audio(chunk)
        await asyncio.sleep(0.02)

        # Perform mid-stream cancellation
        await orch.cancel(reason="Mid-stream user interruption")
        count_at_cancel = len(emitted_events)
        snapshot_at_cancel = orch.get_snapshot()

        # Verify state at cancel
        assert orch.state == OrchestratorState.CANCELLED
        assert orch.is_cancelled
        assert backend_stream.is_closed
        assert "First completed utterance" in snapshot_at_cancel.final_text
        assert "Second utterance" not in snapshot_at_cancel.final_text

        # Simulate a rogue late event arriving from adapter AFTER cancellation
        late_segment = TranscriptSegment(
            id="late-rogue-seg",
            start_time_ms=2000,
            end_time_ms=2500,
            text="Rogue post-cancel segment that must never appear.",
            confidence=0.99,
            is_final=True,
        )
        late_event = TranscriptEvent(
            session_id=session_id,
            event_type=TranscriptEventType.FINAL_TRANSCRIPT,
            segment=late_segment,
        )
        orch._on_transcriber_event(late_event)

        await asyncio.sleep(0.02)

        # Assert ZERO segments emitted or committed after cancel
        assert len(emitted_events) == count_at_cancel
        assert orch.get_snapshot().final_text == snapshot_at_cancel.final_text
        assert len(orch.get_snapshot().final_segments) == len(snapshot_at_cancel.final_segments)
        assert all(ev.segment is None or ev.segment.id != "late-rogue-seg" for ev in backend_stream.history)
