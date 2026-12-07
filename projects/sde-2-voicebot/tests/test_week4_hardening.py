
import json
import logging
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app import middleware


pytestmark = pytest.mark.timeout(20)


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(middleware, "auth_enabled", False)
    monkeypatch.setattr(middleware, "rate_limit_enabled", False)

    with TestClient(app) as test_client:
        yield test_client


def create_session(client):
    response = client.post("/sessions")
    assert response.status_code == 200
    return response.json()["session"]["id"]


def send_event(client, session_id, event_type):
    response = client.post(
        f"/sessions/{session_id}/events",
        json={"event_type": event_type},
    )
    assert response.status_code == 200, response.text
    return response.json()


def assert_error_envelope(response, status_code):
    assert response.status_code == status_code

    payload = response.json()

    assert "correlation_id" in payload
    assert "Traceback" not in response.text
    assert "Internal Server Error" not in response.text

    assert payload["correlation_id"] == response.headers[
        "X-Correlation-ID"
    ]


def parse_sse(response):
    return [
        json.loads(line[6:])
        for line in response.text.splitlines()
        if line.startswith("data: ")
    ]


# 1. Concurrent session isolation

def test_concurrent_session_isolation(client):

    def run_session(index):
        session_id = create_session(client)

        for event_type in ("start", "pause", "resume"):
            send_event(client, session_id, event_type)

        response = client.get(
            f"/sessions/{session_id}/events/stream",
            params={"max_events": 3},
        )

        assert response.status_code == 200

        events = parse_sse(response)

        assert len(events) == 3

        assert all(
            event["session_id"] == session_id
            for event in events
        )

        event_ids = [
            event["event_id"] for event in events
        ]

        assert event_ids == sorted(set(event_ids))

        return session_id

    with ThreadPoolExecutor(max_workers=5) as executor:
        session_ids = list(
            executor.map(run_session, range(5))
        )

    assert len(set(session_ids)) == 5


# 2. Malformed JSON

def test_malformed_json_returns_typed_error(client):
    session_id = create_session(client)

    response = client.post(
        f"/sessions/{session_id}/events",
        content=b'{"event_type":',
        headers={"Content-Type": "application/json"},
    )

    assert_error_envelope(response, 422)


# 3. Invalid event type

def test_invalid_event_type_returns_typed_error(client):
    session_id = create_session(client)

    response = client.post(
        f"/sessions/{session_id}/events",
        json={"event_type": "invalid_event"},
    )

    assert_error_envelope(response, 422)


# 4. Missing required event field

def test_missing_event_field_returns_typed_error(client):
    session_id = create_session(client)

    response = client.post(
        f"/sessions/{session_id}/events",
        json={},
    )

    assert_error_envelope(response, 422)


# 5. Truncated WAV payload

def test_truncated_wav_returns_typed_error(client):
    session_id = create_session(client)

    send_event(client, session_id, "start")

    response = client.post(
        f"/sessions/{session_id}/audio",
        content=b"RIFF",
        headers={"Content-Type": "audio/wav"},
    )

    assert_error_envelope(response, 400)

    assert "INVALID_AUDIO_FORMAT" in response.text


# 6. Invalid audio sample rate

def test_invalid_audio_sample_rate(client):
    session_id = create_session(client)

    response = client.post(
        f"/sessions/{session_id}/audio",
        params={"sample_rate": 0},
        content=b"\x00\x00",
        headers={
            "Content-Type": "application/octet-stream"
        },
    )

    assert_error_envelope(response, 422)


# 7. Reconnect and replay missed events

def test_reconnect_replays_missed_events(client):
    session_id = create_session(client)

    send_event(client, session_id, "start")

    initial_response = client.get(
        f"/sessions/{session_id}/events/stream",
        params={"max_events": 1},
    )

    assert initial_response.status_code == 200

    initial_events = parse_sse(initial_response)

    assert len(initial_events) == 1

    last_event_id = initial_events[-1]["event_id"]

    # Events created while the client is disconnected.
    send_event(client, session_id, "pause")
    send_event(client, session_id, "resume")

    reconnect_response = client.get(
        f"/sessions/{session_id}/events/stream",
        headers={
            "Last-Event-ID": str(last_event_id)
        },
        params={"max_events": 2},
    )

    assert reconnect_response.status_code == 200

    replayed = parse_sse(reconnect_response)

    assert len(replayed) == 2

    assert [
        event["event_type"] for event in replayed
    ] == ["pause", "resume"]

    assert all(
        event["event_id"] > last_event_id
        for event in replayed
    )

    assert all(
        event["session_id"] == session_id
        for event in replayed
    )


# 8. Sensitive-data log hygiene

def test_sensitive_payloads_are_not_logged(
    client, caplog, capsys
):
    session_id = create_session(client)

    sensitive_values = [
        "PRIVATE_AUDIO_93821",
        "PRIVATE_TRANSCRIPT_93821",
        "PRIVATE_SCREEN_93821",
        "PRIVATE_API_KEY_93821",
        "PRIVATE_TOKEN_93821",
    ]

    with caplog.at_level(logging.DEBUG):

        response = client.post(
            f"/sessions/{session_id}/events",
            json={
                "event_type": "invalid_event",
                "audio": sensitive_values[0],
                "transcript": sensitive_values[1],
                "screen": sensitive_values[2],
                "api_key": sensitive_values[3],
            },
            headers={
                "Authorization":
                    f"Bearer {sensitive_values[4]}"
            },
        )

        assert response.status_code == 422

    captured = capsys.readouterr()

    log_output = (
        caplog.text
        + captured.out
        + captured.err
    )

    for value in sensitive_values:
        assert value not in log_output


# 9. Access logging must not expose query tokens

def test_sensitive_access_logging_disabled():
    assert logging.getLogger(
        "uvicorn.access"
    ).disabled



# Week 4 code review: successful-request log hygiene

def test_normal_path_sensitive_payloads_are_not_logged(
    client, caplog, capfd, monkeypatch
):
    import base64
    import os

    audio_marker = "PRIVATE_AUDIO_7319"
    transcript_marker = "PRIVATE_TRANSCRIPT_7319"
    screen_marker = "PRIVATE_SCREEN_7319"
    api_key = "PRIVATE_API_KEY_7319"
    token = "PRIVATE_TOKEN_7319"

    audio_data = audio_marker.encode("ascii") * 320

    monkeypatch.setenv("LOCAL_AUTH_TOKEN", token)
    monkeypatch.setenv("OPENAI_API_KEY", api_key)

    monkeypatch.setattr(
        middleware, "auth_enabled", True
    )

    headers = {
        "Authorization": f"Bearer {token}",
        "X-Correlation-ID": "week4-log-review",
    }

    caplog.clear()

    with caplog.at_level(logging.INFO):

        # Create an authenticated session.
        response = client.post(
            "/sessions",
            headers=headers,
        )
        assert response.status_code == 200

        session_id = response.json()["session"]["id"]

        # Start the session.
        response = client.post(
            f"/sessions/{session_id}/events",
            json={"event_type": "start"},
            headers=headers,
        )
        assert response.status_code == 200

        # Send actual binary audio through the audio gateway.
        audio_response = client.post(
            f"/sessions/{session_id}/audio",
            params={
                "sample_rate": 16000,
                "channels": 1,
                "finalize": True,
            },
            content=audio_data,
            headers={
                **headers,
                "Content-Type": "application/octet-stream",
            },
        )

        assert audio_response.status_code == 200

        # Send transcript data through the event pipeline.
        transcript_response = client.post(
            f"/sessions/{session_id}/events",
            json={
                "type": "transcript",
                "payload": {
                    "text": transcript_marker,
                    "is_final": True,
                },
            },
            headers=headers,
        )

        assert transcript_response.status_code == 200

        # Send synthetic screen context through the UI event
        # interface. There is no separate screen upload route.
        screen_response = client.post(
            f"/sessions/{session_id}/events",
            json={
                "type": "workflow",
                "payload": {
                    "screen_text": screen_marker,
                    "screenContextEnabled": True,
                },
            },
            headers=headers,
        )

        assert screen_response.status_code == 200

        # Exercise the actual session processing pipeline.
        pipeline_response = client.post(
            f"/sessions/{session_id}/run",
            headers=headers,
        )

        assert pipeline_response.status_code == 200

        # Send a synthetic transcript to the reasoning gateway.
        reasoning_session = client.post(
            "/sessions",
            headers=headers,
        )

        assert reasoning_session.status_code == 200

        reasoning_id = reasoning_session.json()["session"]["id"]

        response = client.post(
            f"/sessions/{reasoning_id}/events",
            json={"event_type": "start"},
            headers=headers,
        )
        assert response.status_code == 200

        workflow_response = client.post(
            f"/sessions/{reasoning_id}/workflow",
            params={
                "transcript": transcript_marker,
                "screen_context_enabled": True,
            },
            headers=headers,
        )

        assert workflow_response.status_code == 200

        # Obtain event history to determine a bounded SSE replay.
        history_response = client.get(
            f"/sessions/{session_id}/events",
            headers=headers,
        )

        assert history_response.status_code == 200

        history = history_response.json()["events"]
        assert history

        # Verify the sensitive synthetic payloads actually
        # passed through the event system.
        history_text = json.dumps(history)

        assert transcript_marker in history_text
        assert screen_marker in history_text

        # Obtain a genuine session-scoped SSE token.
        token_response = client.post(
            f"/sessions/{session_id}/stream-token",
            headers=headers,
        )

        assert token_response.status_code == 200

        stream_token = token_response.json()["stream_token"]
        assert stream_token

        # Replay the events using stream-token authentication.
        stream_response = client.get(
            f"/sessions/{session_id}/events/stream",
            params={
                "stream_token": stream_token,
                "max_events": len(history),
            },
        )

        assert stream_response.status_code == 200
        assert transcript_marker in stream_response.text
        assert screen_marker in stream_response.text

    captured = capfd.readouterr()

    log_output = (
        caplog.text
        + captured.out
        + captured.err
    )

    sensitive_values = [
        audio_marker,
        repr(audio_data),
        audio_data.hex(),
        base64.b64encode(audio_data).decode("ascii"),
        transcript_marker,
        screen_marker,
        api_key,
        token,
        stream_token,
    ]

    # Ensure the logging test is not passing on empty logs.
    assert log_output.strip()

    for value in sensitive_values:
        assert value not in log_output, (
            "Sensitive information was found in logs"
        )
