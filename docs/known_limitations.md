# Known Limitations & Architectural Boundaries

**Milestone:** Week 4 (Days 28–29)  
**Scope:** SDE 2 — Speech-to-Text (STT) Module

This document records the current technical boundaries, design trade-offs, and known limitations prior to release hardening.

---

## 1. Mock Provider Acoustic vs. Script Semantics
- **Limitation:** The default `FakeTranscriber` does not perform acoustic speech decoding on raw waveforms. When no explicit `script` is configured, it uses a deterministic SHA-256 fingerprint of the audio bytes to select reproducible utterances from an academic corpus.
- **Impact:** Feeding arbitrary real microphone recordings in `mock` mode yields deterministic corpus text rather than literal speech-to-text transcription of the recording.
- **Mitigation:** Swap in a vendor subclass of `BaseTranscriber` (see [Provider Setup Guide](file:///c:/Users/srbal/.antigravity-ide/Voicebot/docs/provider_setup_guide.md)) for acoustic recognition.

---

## 2. Linear Resampling & Uncompressed PCM Requirement
- **Limitation:** `src/voice/preprocessing.py` operates strictly on uncompressed 16-bit signed linear PCM (`PCM_S16LE`) frames and uses pure-Python linear interpolation for sample-rate conversion (to remain dependency-free and PEP 594 compliant without deprecated `audioop` or native C extensions).
- **Impact:**
  - Compressed transport codecs (`OPUS`, `MP3`, `AAC`) must be decoded to linear PCM before calling `AudioPreprocessor` or `push_audio_event()`.
  - Pure-Python linear resampling adds ~1.8 ms/chunk overhead on 48 kHz stereo audio (`unprocessed_stereo_48khz` benchmark) vs. ~0.03 ms/chunk on native 16 kHz mono, and does not apply high-order polyphase anti-aliasing filters.
- **Mitigation:** Capture directly at `16000 Hz` mono `PCM_S16LE` where hardware supports it, or disable preprocessing when upstream audio is already normalized.

---

## 3. Sliding-Window Packet Reordering Bounds
- **Limitation:** `AudioStreamReorderer` buffers out-of-order chunks up to `audio_reorder_window` (default `5` chunks; max `50`).
- **Impact:** If a delayed chunk arrives with a sequence lag $\ge \text{reorder\_window}$, the gap is declared missing, compensated with synthetic zero-byte silence (`metadata={"synthetic_fill": True}`), and the late chunk is dropped as stale (`stale_audio_chunks_dropped`) upon arrival.
- **Mitigation:** Tune `OrchestratorConfig(audio_reorder_window=...)` for high-jitter networks while balancing latency against reorder tolerance.

---

## 4. Mid-Session Mock Fallback State Scope
- **Limitation:** When `TranscriptionOrchestrator` triggers automatic fallback from a failing external vendor adapter to `FakeTranscriber`, only the chunk that encountered the failure (`failed_chunk`) is replayed to the newly initialized mock adapter.
- **Impact:** Unfinalized vendor-side acoustic buffer state accumulated immediately before a hard socket drop or HTTP 429 quota rejection cannot be migrated across providers; already-committed `final_segments` in `SegmentAccumulator` remain intact.

---

## 5. In-Process Event Bus Capacity
- **Limitation:** `BackendEventStream` distributes events in-memory using bounded `asyncio.Queue(maxsize=500)` instances per subscriber and retains session history in memory (`_history`).
- **Impact:** Slow subscribers that fall more than 500 events behind drop live updates (logging a queue-full warning), and `BackendEventStream` does not span multiple OS processes or containers.
- **Mitigation:** For multi-node deployments, attach an async consumer callback (`stream.add_consumer(...)`) forwarding events to an external message broker (Redis Streams / Kafka / NATS).

---

## 6. Redacted Logging Overhead & Regex Boundaries
- **Limitation:** `RedactingLoggingFilter` inspects log message templates and structured arguments (`bytes`, `bytearray`, `dict`, and key-value pairs like `text='...'` or `api_key=...`).
- **Impact:** Free-form unstructured strings logged directly by third-party libraries that contain arbitrary sentences *without* recognized field markers (`text=`, `transcript=`, etc.) cannot be syntactically distinguished from normal diagnostic messages unless passed as structured arguments or kept out of log calls.
- **Mitigation:** Always log only structural identifiers (`session_id`, `segment.id`, character lengths, byte counts) in `src/voice/` modules—verified across the codebase and enforced by `tests/test_redacted_logging.py`.
