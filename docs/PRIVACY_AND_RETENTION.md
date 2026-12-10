# Capture, Processing, Retention & Privacy Specification

This document specifies **exactly what signals the AI Voice Co-Pilot reasoning and observation modules capture, how each signal is processed and redacted, what is retained (and for how long), and how prompt versions and telemetry are recorded**.

## 1. What Is Captured

Capture is **strictly disabled by default** (`ScreenCaptureManager.is_capture_enabled == False`, `OptInCaptureAdapter.is_opted_in == False`, `ObservationManager.consent_status == ConsentStatus.OPTED_OUT`). Attempting capture or frame ingestion before explicit user consent raises `CaptureNotAuthorizedException`.

| Signal Type | Source Component | Reused Schema (`app/schemas/`) | Captured Fields | Capture Controls & Limits |
|-------------|------------------|-------------------------------|-----------------|---------------------------|
| **Screen Frame & OCR** | `OptInCaptureAdapter` / `ScreenCaptureManager` | `ScreenContext`, `BoundingBox` | `capture_id`, `timestamp` (UTC), `capture_mode`, `application_name`, `window_title`, `width`, `height`, `dpi_scale`, `bounding_box`, `image_format`, optional `image_base64`, `ocr_text`, `ocr_confidence`, `visual_elements_summary`, `contains_sensitive_data` | Requires `opt_in()` or `authorized_session()`; rate-limited (`min_interval_seconds=1.0`, `max_samples_per_minute=30`); size-bounded (`max_width=1920`, `max_height=1080`, `max_payload_bytes=5 MB`). |
| **Context Items** | `BoundedContextBuilder` / `ObservationManager.ingest_context_item` | `ContextItem`, `SourceReference` | `item_id`, `context_type`, `title`, `content`, `metadata`, `source`, `priority`, `relevance_score`, `token_count`, `timestamp` | Deduplicated by source; pruned by type-specific TTLs and strict `token_budget` ceiling (`default=2048`, `max_items=50`). |
| **Voice / Text Utterance** | `Voice CLI` / `POST /api/reason` / `ingest_voice_utterance` | `ReasoningRequest`, `Observation` | `request_id`, `session_id`, `user_query`, `modality`, `available_tools`, `temperature`, `max_tokens`, `timestamp` | Treated as untrusted user input (`<untrusted_user_input>`); checked by `is_prompt_injection` before reasoning. |
| **Vision & OCR Metadata** | `DeterministicVisionAdapter` | `OCRResult`, `VisionAnalysisResult` | Extracted `text`, `confidence`, `word_count`, `line_count`, `detected_elements`, `visual_summary`, `contains_sensitive_data`, `detected_pii_categories`, `processing_time_ms` | Executed only on authorized `ScreenContext` inputs; runs PII/secret scanner automatically. |

**Not captured by default:** Continuous background screen recording (PRD NG3), raw audio waveforms on disk, or unconsented screenshots (disabled fallback returns `[SCREEN CAPTURE DISABLED BY DEFAULT - USER PERMISSION REQUIRED]` with `image_base64=None` and `application_name=None`).

---

## 2. How Captured Data Is Processed

1. **Consent Verification (`ObservationManager._verify_consent_before_ingestion` & `OptInCaptureAdapter.capture`)**:
   - Blocks unconsented capture/ingestion with `CaptureNotAuthorizedException`.
   - Blocks post-revocation capture/ingestion with `ConsentWithdrawnException`.
2. **PII & Secret Detection + Redaction (`RuleBasedSensitiveDataScanner`)**:
   - Scans incoming text in `DeterministicVisionAdapter`, `ObservationManager.ingest_screen_frame`, `ObservationManager.ingest_context_item`, and `DeterministicMockReasoningEngine` (`UC-01`).
   - Masks matching secrets before storage or output:
     - `api_key` -> `[REDACTED_API_KEY]`
     - `password_assignment` -> `[REDACTED_PASSWORD_ASSIGNMENT]`
     - `email_address` -> `[REDACTED_EMAIL_ADDRESS]`
     - `credit_card` -> `[REDACTED_CREDIT_CARD]`
   - Records `metadata["redacted"] = True`, `metadata["contains_sensitive_data"] = True`, and `metadata["detected_pii_categories"]`.
3. **Staleness & Duplicate Frame Filtering (`ObservationManager` & `BoundedContextBuilder`)**:
   - `ObservationManager.ingest_screen_frame` computes a deterministic SHA-256 fingerprint (`compute_frame_hash`) over app, window title, geometry, OCR text, and visual summary.
   - Frames older than `freshness_ttl_seconds` (default `30.0s`) or matching the latest retained hash for the same window are tagged (`is_stale=True` / `is_duplicate=True`) and **dropped from `_active_observations` and `_cached_frames`** (`dropped_frames_count` incremented; stale frames do not poison `_recent_hashes`).
   - `BoundedContextBuilder` drops expired items using type-specific TTLs (`TERMINAL_OUTPUT: 120s`, `SCREEN_OCR: 180s`, `VISUAL_SUMMARY: 180s`, `CODE_SNIPPET: 600s`, `DOCUMENT_EXCERPT: 1800s`, `USER_QUERY: 3600s`, `DIALOGUE_HISTORY: 3600s`) and enforces strict token budgets via `TokenEstimator`.
4. **Source Linking & Grounded Answering**:
   - Every retained `Observation` links to a `SourceReference` (`source_id`, `source_type`, `application_name`, `window_title`, `document_uri`, `page_number`, `line_number`, `bounding_box`, `timestamp`).
   - `DeterministicMockReasoningEngine` populates `ReasoningResult.sources_used`, and `ObservationManager.generate_grounded_answer` populates `GroundedAnswer.sources_cited` and `evidence_observations`.
   - If supporting non-stale, non-duplicate evidence is missing, `generate_grounded_answer` returns `has_evidence=False`, `confidence_score=0.0`, `sources_cited=[]`, and `"No evidence observed in active screen context or retrieved documents to answer: ..."`.
5. **Prompt Injection Defense & Quarantine**:
   - `app/prompt_injection.py` (`is_prompt_injection`) blocks direct override/exfiltration attempts at `POST /api/reason` (HTTP `400`), `DeterministicMockReasoningEngine.reason` (`user_intent="prompt_injection_blocked"`, `tool_call_required=False`, `ExecutionStatus.FAILED`), and `ObservationManager.generate_grounded_answer`.
   - `VersionedPrompt.render` and `ObservationManager.quarantine_observation_for_prompt` neutralize delimiter breakouts (`[SANITIZED_DELIMITER]`, `[system_escaped]`) and override tokens (`[FLAGGED_INJECTION_TOKEN]`), wrapping untrusted text in `<untrusted_*>` delimiters.
6. **Latency Instrumentation (`app/reasoning/telemetry.py` - `LatencyTracker`)**:
   - Shared `LatencyTracker` records wall-clock `time.perf_counter()` execution latencies (`count`, `last_ms`, `mean_ms`, `min_ms`, `max_ms`, `p50_ms`, `p95_ms`, `p99_ms`) across:
     - `DeterministicMockReasoningEngine.get_latency_metrics()` (while preserving deterministic `ReasoningResult.processing_time_ms` for identical inputs).
     - `ObservationManager.get_latency_metrics()` (`ingest_screen_frame`, `generate_grounded_answer`, `quarantine_observation`), exposed via `get_metrics()["latency_ms"]`.
     - `BoundedContextBuilder.get_latency_metrics()` (`build`).
     - `LLMClientAdapter.get_latency_metrics()` (`generate`, `generate_structured`), exposed via `get_metrics()["latency_ms"]`.
   - Aggregated live via `GET /api/metrics`.

---

## 3. What Is Retained & Consent Revocation

No captured screen frames, observations, or user queries are persisted to disk by default. All retained state lives strictly in process memory:

| In-Memory Store | Stored Data | Retention Lifetime | Cleared on `withdraw_consent()` / `opt_out()`? |
|-----------------|-------------|--------------------|------------------------------------------------|
| `ObservationManager._active_observations` | Redacted, fresh, non-duplicate `Observation` records | Process lifetime or until overwritten/purged | **Yes** (immediately cleared via `purge_buffers()`) |
| `ObservationManager._cached_frames` | Authorized, fresh, non-duplicate `ScreenContext` snapshots | Process lifetime or until purged | **Yes** (immediately cleared via `purge_buffers()`) |
| `ObservationManager._recent_hashes` | SHA-256 content hashes per window for deduplication | Process lifetime or until purged | **Yes** (immediately cleared via `purge_buffers()`) |
| `OptInCaptureAdapter._sample_timestamps` | Floating-point capture timestamps for rate limiting | Rolling 60-second sliding window | **Yes** (immediately cleared on `withdraw_consent()`) |
| `BoundedContextBuilder._pool` | Caller-curated `ContextItem` candidates | Process lifetime or until `clear()` | Caller-controlled (`builder.clear()`) |
| `LatencyTracker._samples_ms` & Metrics Counters | Aggregate durations (ms) and numeric counters only (zero PII/content) | Process lifetime (capped at `1000` samples/op) | Preserved for operational/audit telemetry (`consent_withdrawals_count` incremented) |

**Consent Revocation Guarantee:** Calling `withdraw_consent()` (or `opt_out()`) immediately transitions consent to `CONSENT_WITHDRAWN`, invalidates `_consent_token`, purges all in-memory frames, observations, and hash maps, forces subsequent `generate_grounded_answer()` calls to return no evidence, and raises `ConsentWithdrawnException` on any further capture/ingestion attempts until the user explicitly opts in again.

---

## 4. Prompt Version Recording

All active prompt templates and versions are maintained in `PromptRegistry` (`app/prompts/registry.py`) and documented in full in [PROMPT_VERSIONS.md](./PROMPT_VERSIONS.md):
- `multimodal_co_pilot` `1.0.0` (baseline)
- `multimodal_co_pilot` `1.1.0` (**active default**, hardened delimiter isolation)
- `agent_orchestrator` `1.0.0` (multi-step planning)

Runtime prompt versions and SHA-256 checksums are recorded on every `Observation` (`metadata["prompt_version"]`), on `DeterministicMockReasoningEngine.prompt_version`, and exposed via `GET /api/health` and `GET /api/metrics`.

## 6. Measured Per-Stage Latency Results

Measured via `python benchmark_cli.py --benchmark --iterations 1000` on `Python 3.12.0` (`Windows-11-10.0.26300-SP0`), `1,000` iterations per stage in milliseconds (`ms`) using `LatencyTracker`:

| Stage | Count | Mean (ms) | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `capture_adapter` | 1000 | 0.1049 | 0.0942 | 0.1419 | 0.3992 | 1.0794 |
| `vision_ocr` | 1000 | 0.1306 | 0.1159 | 0.1755 | 0.6143 | 1.7947 |
| `observation_ingest` | 1000 | 0.1923 | 0.1639 | 0.2682 | 0.9109 | 4.4564 |
| `context_build` | 1000 | 0.2218 | 0.1920 | 0.3235 | 1.1410 | 2.3048 |
| `reasoning_engine` | 1000 | 0.1678 | 0.1510 | 0.2486 | 0.4901 | 1.6991 |
| `grounded_answer` | 1000 | 0.1743 | 0.1553 | 0.2940 | 0.7155 | 2.3696 |
| `llm_structured` | 1000 | 2.1913 | 1.1143 | 7.1446 | 16.9516 | 61.6970 |
| `e2e_pipeline` | 1000 | 3.3329 | 2.2163 | 8.5489 | 18.1533 | 63.0671 |
