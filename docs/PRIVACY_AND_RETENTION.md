# Privacy, Capture, Processing, Retention & Prompt Version Record

This document specifies **exactly what signals the AI Voice Co-Pilot reasoning and observation modules capture, how they are processed and redacted, what is retained in memory, and which prompt versions are active**.

## 1. What Is Captured

Capture is **disabled by default** across both `ScreenCaptureManager` (`app/vision/synthetic_frames.py`) and `OptInCaptureAdapter` (`app/vision/capture_adapter.py`). Attempting capture before `opt_in()` raises `CaptureNotAuthorizedException`.

| Signal | Source Component | Schema Model (`app/schemas/`) | Capture Gate |
|--------|------------------|-------------------------------|--------------|
| Screen Frame & OCR | `OptInCaptureAdapter` / `ScreenCaptureManager` | `ScreenContext` | Explicit `opt_in()` or `authorized_session()`, rate-limited (`min_interval_seconds=1.0`, `max_samples_per_minute=30`), size-bounded (`1920x1080`, `5 MB`). |
| Context Items (code, terminal, docs) | `BoundedContextBuilder` / caller | `ContextItem` + `SourceReference` | Caller-submitted contextual snippets with type-specific TTLs. |
| Voice Utterance | Voice CLI / API `/api/reason` | `ReasoningRequest` / `Observation` | Transcribed text for the active request (`InputModality.VOICE` / `TEXT` / `MULTIMODAL`). |
| Visual/OCR Analysis | `DeterministicVisionAdapter` | `OCRResult` / `VisionAnalysisResult` | Executed on authorized `ScreenContext` inputs only. |

## 2. How Captured Data Is Processed

1. **Consent Verification (`ObservationManager._verify_consent_before_ingestion`)**:
   - Rejects unconsented ingestion with `CaptureNotAuthorizedException`.
   - Rejects post-revocation ingestion with `ConsentWithdrawnException`.
2. **Sensitive Data Detection & Redaction (`RuleBasedSensitiveDataScanner`)**:
   - Scans incoming text in `DeterministicVisionAdapter`, `ObservationManager.ingest_screen_frame`, `ObservationManager.ingest_context_item`, and `DeterministicMockReasoningEngine` (`UC-01`).
   - Detects and masks `api_key`, `password_assignment`, `email_address`, `credit_card`, and explicit `[REDACTED_*]` markers before active buffer storage or response emission.
3. **Deduplication & Staleness Filtering (`ObservationManager` & `BoundedContextBuilder`)**:
   - Screen frames are fingerprinted via SHA-256 (`compute_frame_hash`).
   - Frames exceeding `freshness_ttl_seconds` (default `30.0s`) or matching the latest frame hash for the same window are flagged (`is_stale` / `is_duplicate`) and **dropped from `_active_observations` and `_cached_frames`**.
   - `BoundedContextBuilder` drops expired items using type-specific TTLs (`TERMINAL_OUTPUT: 120s`, `SCREEN_OCR: 180s`, `CODE_SNIPPET: 600s`, `DOCUMENT_EXCERPT: 1800s`) and enforces strict token budgets.
4. **Source Linking & Grounding**:
   - Retained observations and `ReasoningResult` attach `SourceReference` entries (`source_id`, `source_type`, `application_name`, `window_title`, `document_uri`, `page_number`, `line_number`, `bounding_box`, `timestamp`).
   - When supporting non-stale, non-duplicate evidence is missing, `ObservationManager.generate_grounded_answer` returns `has_evidence=False`, `confidence_score=0.0`, `sources_cited=[]`, and an honest `"No evidence observed..."` response.
5. **Prompt Injection Defense**:
   - `app/prompt_injection.py` (`is_prompt_injection`) rejects direct override/exfiltration attempts at `POST /api/reason` (HTTP 400), `DeterministicMockReasoningEngine.reason` (`user_intent="prompt_injection_blocked"`, `tool_call_required=False`), and `ObservationManager.generate_grounded_answer`.
   - `VersionedPrompt.render` and `ObservationManager.quarantine_observation_for_prompt` escape XML delimiter breakouts (`<system>`, `</untrusted_*>`) and wrap untrusted text inside `<untrusted_*>` delimiters.
6. **Latency Instrumentation (`app/reasoning/telemetry.py` - `LatencyTracker`)**:
   - Shared `LatencyTracker` records wall-clock `time.perf_counter()` execution latencies (`count`, `last_ms`, `mean_ms`, `min_ms`, `max_ms`, `p50_ms`, `p95_ms`, `p99_ms`) across:
     - `DeterministicMockReasoningEngine.get_latency_metrics()` (while preserving deterministic `ReasoningResult.processing_time_ms` for identical inputs).
     - `ObservationManager.get_latency_metrics()` (`ingest_screen_frame`, `generate_grounded_answer`, `quarantine_observation`), exposed via `get_metrics()["latency_ms"]`.
     - `BoundedContextBuilder.get_latency_metrics()` (`build`).
     - `LLMClientAdapter.get_latency_metrics()` (`generate`, `generate_structured`), exposed via `get_metrics()["latency_ms"]`.
   - Aggregated live via `GET /api/metrics`.

## 3. What Is Retained & Consent Revocation

| Store | Contents | Retention Lifetime | Purged on `withdraw_consent()`? |
|-------|----------|--------------------|----------------------------------|
| `ObservationManager._active_observations` | Redacted, non-stale, non-duplicate `Observation` objects | Process memory only (no disk persistence by default) | **Yes** (`purge_buffers()` clears immediately) |
| `ObservationManager._cached_frames` | Authorized `ScreenContext` snapshots | Process memory only | **Yes** (`purge_buffers()` clears immediately) |
| `ObservationManager._recent_hashes` | SHA-256 deduplication fingerprints | Process memory only | **Yes** (`purge_buffers()` clears immediately) |
| `OptInCaptureAdapter._sample_timestamps` | Sliding-window capture timestamps | Process memory only (rolling 60s window) | **Yes** (`withdraw_consent()` clears immediately) |
| Operational & Latency Counters | Aggregate counts & ms timings (no PII/content) | Process memory only | Counters preserved for audit (`consent_withdrawals_count` incremented) |

- Calling `withdraw_consent()` (or `opt_out()`) immediately sets state to `CONSENT_WITHDRAWN`, revokes capture tokens, clears all frame/observation/hash buffers, and blocks any subsequent capture or ingestion.

## 4. Recorded Prompt Versions (`app/prompts/registry.py`)

| Prompt Name | Version | Purpose & Guardrail Behavior |
|-------------|---------|------------------------------|
| `multimodal_co_pilot` | `1.0.0` | Baseline Week 1 multimodal assistant prompt with Category A–D safety tiers. |
| `multimodal_co_pilot` | `1.1.0` | **Default active version.** Hardened delimiter isolation (`<untrusted_user_input>`, `<untrusted_screen_context>`, `<untrusted_retrieved_context>`), XML breakout escaping via `sanitize_untrusted_text`, and strict Category C/D approval rules. |
| `agent_orchestrator` | `1.0.0` | Multi-step tool planning prompt constrained to `<authorized_tools_available>` and explicit approval flags. |

Both `ObservationManager` (`Observation.metadata["prompt_version"]`) and `DeterministicMockReasoningEngine` (`engine.prompt_version` / `/api/metrics`) record the active prompt version (`1.1.0` by default).

