"""End-to-end tests for Week 3 audio upload, transcription, and SSE TranscriptMessage streaming."""

from datetime import datetime, timedelta, timezone
import io
import json
import struct
import wave

import pytest

from app.main import (
    active_transcribers,
    active_workflows,
    event_history,
    event_subscribers,
    idempotency_store,
    session_audio_locks,
)
from app.repository import session_repository
from src.voice import orchestrator
from src.voice.fake_transcriber import FakeTranscriber


def _make_pcm16(duration_ms: int = 1300, sample_rate: int = 16000, channels: int = 1) -> bytes:
    sample_count = int((sample_rate * duration_ms) / 1000) * channels
    return struct.pack(f"<{sample_count}h", *([500] * sample_count))


def _make_wav16(duration_ms: int = 1300, sample_rate: int = 16000, channels: int = 1) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(_make_pcm16(duration_ms=duration_ms, sample_rate=sample_rate, channels=channels))
    return buf.getvalue()


@pytest.fixture(autouse=True)
def clean_backend_state():
    session_repository.sessions.clear()
    idempotency_store.clear()
    event_history.clear()
    event_subscribers.clear()
    active_transcribers.clear()
    active_workflows.clear()
    session_audio_locks.clear()
    yield
    session_repository.sessions.clear()
    idempotency_store.clear()
    event_history.clear()
    event_subscribers.clear()
    active_transcribers.clear()
    active_workflows.clear()
    session_audio_locks.clear()


@pytest.fixture
def scripted_transcriber(monkeypatch):
    def create_transcriber(*args, **kwargs):
        kwargs["script"] = "Explain quicksort complexity"
        return FakeTranscriber(*args, **kwargs)

    monkeypatch.setattr(orchestrator, "FakeTranscriber", create_transcriber)


def _create_started_session(client) -> str:
    res = client.post("/sessions")
    assert res.status_code == 200
    session_id = res.json()["session"]["id"]

    start_res = client.post(
        f"/sessions/{session_id}/events",
        json={"event_type": "start"},
    )
    assert start_res.status_code == 200
    return session_id


def test_audio_upload_streams_genuine_interim_and_final_transcript_messages_over_sse(
    authenticated_client,
    scripted_transcriber,
):
    session_id = _create_started_session(authenticated_client)
    pcm = _make_pcm16(duration_ms=1400)

    res = authenticated_client.post(
        f"/sessions/{session_id}/audio?sample_rate=16000&channels=1",
        content=pcm,
        headers={"Content-Type": "application/octet-stream"},
    )
    assert res.status_code == 200, res.text
    body = res.json()

    assert body["session_id"] == session_id
    assert body["status"] == "finalized"
    assert body["transcript"] == "Explain quicksort complexity"
    messages = body["messages"]
    assert len(messages) >= 2

    interim_msgs = [m for m in messages if m["type"] == "interim"]
    final_msgs = [m for m in messages if m["type"] == "final"]
    assert len(interim_msgs) >= 1
    assert len(final_msgs) == 1

    expected_keys = {
        "id",
        "speaker",
        "text",
        "timestamp",
        "type",
        "confidence",
        "revision",
        "isRevised",
    }
    for msg in messages:
        assert set(msg.keys()) == expected_keys
        assert isinstance(msg["id"], int)
        assert msg["speaker"] == "Student"
        assert isinstance(msg["timestamp"], str) and msg["timestamp"]
        assert 0.0 <= msg["confidence"] <= 1.0
        assert isinstance(msg["revision"], int) and msg["revision"] >= 1
        assert isinstance(msg["isRevised"], bool)

    # All interims and the final for the same utterance share one message id with increasing revision.
    shared_ids = {m["id"] for m in messages}
    assert len(shared_ids) == 1
    revisions = [m["revision"] for m in messages]
    assert revisions == sorted(revisions)
    assert len(set(revisions)) == len(revisions)
    assert final_msgs[0]["isRevised"] is True

    # Verify SSE replays those exact transcript events after the initial start event.
    with authenticated_client.stream(
        "GET",
        f"/sessions/{session_id}/events/stream",
        params={"last_event_id": 1, "max_events": len(messages), "timeout": 2},
    ) as sse_res:
        assert sse_res.status_code == 200
        lines = list(sse_res.iter_lines())

    event_lines = [line for line in lines if line.startswith("event: ")]
    assert event_lines == ["event: transcript"] * len(messages)

    data_lines = [line for line in lines if line.startswith("data: ")]
    streamed_payloads = [json.loads(line[6:])["payload"] for line in data_lines]
    assert streamed_payloads == messages


def test_audio_streaming_interim_then_finalize_endpoint_and_cleanup(
    authenticated_client,
    scripted_transcriber,
):
    session_id = _create_started_session(authenticated_client)
    short_pcm = _make_pcm16(duration_ms=200)

    interim_res = authenticated_client.post(
        f"/sessions/{session_id}/audio?sample_rate=16000&channels=1&finalize=false",
        content=short_pcm,
        headers={"Content-Type": "application/octet-stream"},
    )
    assert interim_res.status_code == 200, interim_res.text
    interim_body = interim_res.json()
    assert interim_body["status"] == "interim"
    assert interim_body["transcript"] == ""
    assert any(m["type"] == "interim" for m in interim_body["messages"])
    assert session_id in active_transcribers

    finalize_res = authenticated_client.post(f"/sessions/{session_id}/audio/finalize")
    assert finalize_res.status_code == 200, finalize_res.text
    finalize_body = finalize_res.json()
    assert finalize_body["status"] == "finalized"
    assert finalize_body["transcript"] == "Explain quicksort complexity"
    assert any(m["type"] == "final" for m in finalize_body["messages"])
    assert session_id not in active_transcribers

    # Final message shares the same message id as the prior interim message.
    assert (
        finalize_body["messages"][-1]["id"]
        == interim_body["messages"][0]["id"]
    )


def test_audio_upload_avoids_id_collisions_with_existing_transcript_events_and_supports_idempotency(
    authenticated_client,
    scripted_transcriber,
):
    session_id = _create_started_session(authenticated_client)

    manual_res = authenticated_client.post(
        f"/sessions/{session_id}/events",
        json={
            "type": "transcript",
            "payload": {
                "id": 5,
                "speaker": "AI Assistant",
                "text": "Existing message",
                "timestamp": "12:00 PM",
                "type": "final",
                "confidence": 0.95,
                "revision": 1,
                "isRevised": False,
            },
        },
    )
    assert manual_res.status_code == 200

    pcm = _make_pcm16(duration_ms=1400)
    headers = {
        "Content-Type": "application/octet-stream",
        "Idempotency-Key": "upload-1",
    }
    first_res = authenticated_client.post(
        f"/sessions/{session_id}/audio",
        content=pcm,
        headers=headers,
    )
    assert first_res.status_code == 200
    first_body = first_res.json()
    assert first_body["messages"][0]["id"] == 6

    event_count_after_first = len(event_history[session_id])

    # Retrying with the same Idempotency-Key must not emit duplicate events.
    retry_res = authenticated_client.post(
        f"/sessions/{session_id}/audio",
        content=pcm,
        headers=headers,
    )
    assert retry_res.status_code == 200
    assert retry_res.json() == first_body
    assert len(event_history[session_id]) == event_count_after_first

    # Reusing the same Idempotency-Key for a lifecycle event must return 409.
    conflict_res = authenticated_client.post(
        f"/sessions/{session_id}/events",
        json={"event_type": "pause"},
        headers={"Idempotency-Key": "upload-1"},
    )
    assert conflict_res.status_code == 409

    # A second recording in the same session receives a distinct higher message id.
    second_res = authenticated_client.post(
        f"/sessions/{session_id}/audio",
        content=pcm,
        headers={"Content-Type": "application/octet-stream"},
    )
    assert second_res.status_code == 200
    assert second_res.json()["messages"][0]["id"] == 7


def test_audio_upload_accepts_wav_and_stereo_48khz_pcm(
    authenticated_client,
    scripted_transcriber,
):
    session_id = _create_started_session(authenticated_client)

    wav_bytes = _make_wav16(duration_ms=1300, sample_rate=48000, channels=2)
    wav_res = authenticated_client.post(
        f"/sessions/{session_id}/audio",
        content=wav_bytes,
        headers={"Content-Type": "audio/wav"},
    )
    assert wav_res.status_code == 200, wav_res.text
    assert wav_res.json()["transcript"] == "Explain quicksort complexity"


def test_audio_upload_validation_errors_and_session_stop_cleanup(
    authenticated_client,
    scripted_transcriber,
):
    # Unknown session
    missing_res = authenticated_client.post(
        "/sessions/does-not-exist/audio",
        content=_make_pcm16(100),
    )
    assert missing_res.status_code == 404

    session_id = _create_started_session(authenticated_client)

    # Empty audio payload
    empty_res = authenticated_client.post(
        f"/sessions/{session_id}/audio",
        content=b"",
    )
    assert empty_res.status_code == 400
    assert empty_res.json()["code"] == "EMPTY_AUDIO"

    # Unaligned PCM payload
    bad_pcm_res = authenticated_client.post(
        f"/sessions/{session_id}/audio?sample_rate=16000&channels=1",
        content=b"\x01\x02\x03",
    )
    assert bad_pcm_res.status_code == 400
    assert bad_pcm_res.json()["code"] == "INVALID_AUDIO_FORMAT"

    # Raw WebM rejected with 415
    webm_res = authenticated_client.post(
        f"/sessions/{session_id}/audio",
        content=b"\x1a\x45\xdf\xa3\x00\x00",
        headers={"Content-Type": "audio/webm"},
    )
    assert webm_res.status_code == 415
    assert webm_res.json()["code"] == "UNSUPPORTED_AUDIO_FORMAT"

    # Start unfinalized stream, then stop & complete session -> transcriber cleaned up
    interim_res = authenticated_client.post(
        f"/sessions/{session_id}/audio?finalize=false",
        content=_make_pcm16(200),
    )
    assert interim_res.status_code == 200
    assert session_id in active_transcribers

    assert authenticated_client.post(
        f"/sessions/{session_id}/events",
        json={"event_type": "stop"},
    ).status_code == 200
    assert session_id not in active_transcribers

    assert authenticated_client.post(
        f"/sessions/{session_id}/events",
        json={"event_type": "complete"},
    ).status_code == 200

    # Uploading to completed session is rejected with 409
    stopped_res = authenticated_client.post(
        f"/sessions/{session_id}/audio",
        content=_make_pcm16(200),
    )
    assert stopped_res.status_code == 409


def test_audio_to_workflow_to_approval_sse_and_browser_refresh_recovery(
    authenticated_client,
    monkeypatch,
):
    def create_consequential_transcriber(*args, **kwargs):
        kwargs["script"] = "Move these files into the project folder"
        return FakeTranscriber(*args, **kwargs)

    monkeypatch.setattr(orchestrator, "FakeTranscriber", create_consequential_transcriber)

    session_id = _create_started_session(authenticated_client)

    audio_res = authenticated_client.post(
        f"/sessions/{session_id}/audio?sample_rate=16000&channels=1",
        content=_make_pcm16(duration_ms=1400),
        headers={"Content-Type": "application/octet-stream"},
    )
    assert audio_res.status_code == 200
    transcript_text = audio_res.json()["transcript"]
    assert transcript_text == "Move these files into the project folder"

    wf_res = authenticated_client.post(
        f"/sessions/{session_id}/workflow",
        params={"transcript": transcript_text, "screen_context_enabled": "true"},
    )
    assert wf_res.status_code == 200, wf_res.text
    wf_body = wf_res.json()
    assert wf_body["status"] == "awaiting_approval"
    assert len(wf_body["pending_approvals"]) == 1
    approval_id = wf_body["pending_approvals"][0]["approval_id"]

    # Backend emitted workflow (approval=active) and approval events into event_history for SSE & refresh recovery.
    history_types = [ev["event_type"] for ev in event_history[session_id]]
    assert "transcript" in history_types
    assert "workflow" in history_types
    assert "approval" in history_types
    approval_event = next(ev for ev in event_history[session_id] if ev["event_type"] == "approval")
    assert approval_event["payload"]["approvalId"] == approval_id
    assert approval_event["payload"]["screenContextEnabled"] is True

    # GET /workflow returns the pending approval for browser refresh recovery.
    get_wf_res = authenticated_client.get(f"/sessions/{session_id}/workflow")
    assert get_wf_res.status_code == 200
    assert get_wf_res.json()["pending_approvals"][0]["approval_id"] == approval_id

    # Approving emits execution, approval-decision, and completed workflow events.
    approve_res = authenticated_client.post(
        f"/sessions/{session_id}/approvals/{approval_id}/approve"
    )
    assert approve_res.status_code == 200
    assert approve_res.json()["status"] == "succeeded"
    assert approve_res.json()["pending_approvals"] == []

    post_history_types = [ev["event_type"] for ev in event_history[session_id]]
    assert "execution" in post_history_types
    assert "approval-decision" in post_history_types
    assert post_history_types[-1] == "workflow"
    assert event_history[session_id][-1]["payload"][-1] == {
        "id": "approval",
        "label": "Approval review",
        "status": "complete",
    }


def test_expired_pending_approval_allows_new_workflow(authenticated_client):
    session_id = _create_started_session(authenticated_client)

    wf_res = authenticated_client.post(
        f"/sessions/{session_id}/workflow",
        params={"transcript": "Move these files into the project folder"},
    )
    assert wf_res.status_code == 200
    approval_id = wf_res.json()["pending_approvals"][0]["approval_id"]

    # Expire the pending approval TTL
    gateway = active_workflows[session_id]
    gateway.executor.pending_approvals[approval_id].expires_at = (
        datetime.now(timezone.utc) - timedelta(seconds=10)
    )

    # A new workflow request must expire the stale workflow instead of returning 409 forever.
    next_wf_res = authenticated_client.post(
        f"/sessions/{session_id}/workflow",
        params={"transcript": "Delete files in directory"},
    )
    assert next_wf_res.status_code == 200, next_wf_res.text
    assert next_wf_res.json()["status"] == "awaiting_approval"
    assert next_wf_res.json()["pending_approvals"][0]["tool_name"] == "delete_files"


def test_expired_session_rejects_workflow_and_approval_with_session_expired(
    authenticated_client,
):
    session_id = _create_started_session(authenticated_client)

    wf_res = authenticated_client.post(
        f"/sessions/{session_id}/workflow",
        params={"transcript": "Move these files into the project folder"},
    )
    assert wf_res.status_code == 200
    approval_id = wf_res.json()["pending_approvals"][0]["approval_id"]

    exp_res = authenticated_client.post(
        f"/sessions/{session_id}/events",
        json={"event_type": "expire"},
    )
    assert exp_res.status_code == 200
    assert exp_res.json()["session"]["state"] == "expired"

    wf_after = authenticated_client.post(
        f"/sessions/{session_id}/workflow",
        params={"transcript": "Delete files in directory"},
    )
    assert wf_after.status_code == 409
    assert wf_after.json()["code"] == "SESSION_EXPIRED"

    approve_after = authenticated_client.post(
        f"/sessions/{session_id}/approvals/{approval_id}/approve"
    )
    assert approve_after.status_code == 409
    assert approve_after.json()["code"] == "SESSION_EXPIRED"

    reject_after = authenticated_client.post(
        f"/sessions/{session_id}/approvals/{approval_id}/reject"
    )
    assert reject_after.status_code == 409
    assert reject_after.json()["code"] == "SESSION_EXPIRED"

    audio_after = authenticated_client.post(
        f"/sessions/{session_id}/audio",
        content=_make_pcm16(200),
        headers={"Content-Type": "application/octet-stream"},
    )
    assert audio_after.status_code == 409
    assert audio_after.json()["code"] == "SESSION_EXPIRED"
