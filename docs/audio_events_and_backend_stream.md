# Audio Events & Backend Event Stream Integration

**Milestone:** Week 3 (Days 19â€“20)
**Modules:** `src/voice/event_stream.py`, `src/voice/orchestrator.py`
**Verification:** Week 3 integration demo â€” all 5 stages passed; 53 focused tests passed.

## 1. Overview

This integration connects incoming audio events to the speech-to-text pipeline and distributes transcript events to downstream consumers.

It covers:
1. Structured audio-event ingestion.
2. Out-of-order audio chunk handling.
3. Missing audio chunk detection and synthetic silence compensation.
4. Asynchronous transcript event distribution.
5. Session integrity and safe stream termination.

## 2. Audio Stream Reordering

`AudioStreamReorderer` in `src/voice/event_stream.py` manages incoming audio chunks.

Key responsibilities:
- Reorders chunks received out of sequence.
- Detects missing chunk gaps.
- Inserts synthetic silence when gap filling is enabled.
- Drops stale late-arriving chunks.
- Flushes remaining buffered chunks when required.

The orchestrator controls this behaviour through:
- `enable_audio_reordering`
- `audio_reorder_window`
- `fill_missing_audio_gaps`

## 3. Backend Event Stream

`BackendEventStream` provides asynchronous publish/subscribe distribution of `TranscriptEvent` objects.

Supported operations:
- `publish_nowait()` and `publish()` â€” publish transcript events.
- `consume()` â€” asynchronously consume events, with optional filtering and history replay.
- `add_consumer()` and `remove_consumer()` â€” manage callback consumers.
- `close_nowait()` and `close()` â€” terminate the stream and its consumers.

This allows different components, such as dialog management, reasoning services and UI gateways, to receive transcript events.

## 4. Orchestrator Integration

The orchestrator connects audio ingestion with transcript processing and backend event distribution.

Important methods:
- `push_audio_event(event)` â€” handles incoming audio events and their lifecycle.
- `connect_backend_stream(stream)` â€” connects the downstream event stream with session validation.

Transcript events are forwarded to the connected backend stream. Stream shutdown is coordinated with orchestrator termination and cancellation.

## 5. Metrics and Telemetry

The implementation tracks:
- `audio_events_received`
- `audio_chunks_reordered`
- `missing_audio_chunks_detected`
- `stale_audio_chunks_dropped`
- `backend_events_published`

These counters help monitor audio ingestion, packet ordering, missing chunks and downstream event delivery.

## 6. Verification

The integration demo exercises:

1. Audio chunk reordering and missing-chunk compensation.
2. Session association, interim revisions and finalization.
3. Backend event stream multiplexing.
4. In-flight cancellation.
5. Automatic mock-provider fallback.

**Observed result:** All five integration demo stages passed.

The focused Week 3 test run covering session revisions, cancellation and fallback, event stream integration and Week 3 integration reported **53 passed**.

All demo stages ran offline without external credentials.
