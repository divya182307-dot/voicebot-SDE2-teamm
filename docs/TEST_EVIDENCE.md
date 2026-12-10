# Release Gate Test Evidence

Verification record for `projects/sde-2-voicebot` (branch `divya`).

## 1. Automated Test Suites

### `python -m pytest -v`
- **Result:** `134 passed, 1 warning in 3.15s`
- **Suites covered (14 files):**
  - `tests/test_bounded_context_builder.py` (11)
  - `tests/test_capture_and_vision_adapters.py` (15)
  - `tests/test_day2_integration.py` (1)
  - `tests/test_documentation_and_prompt_versions.py` (3)
  - `tests/test_golden_reasoning.py` (8)
  - `tests/test_llm_client_adapter.py` (12)
  - `tests/test_malformed_output.py` (13)
  - `tests/test_mock_reasoning.py` (5)
  - `tests/test_observations_and_consent.py` (11)
  - `tests/test_privacy_redaction_consent_and_latency.py` (7)
  - `tests/test_prompt_injection.py` (3)
  - `tests/test_reasoning_validation.py` (33)
  - `tests/test_synthetic_frames.py` (8)
  - `tests/test_versioned_prompts.py` (4)

### `python tests/run_tests.py`
- **Result:** `TEST RUN SUMMARY: 134/134 PASSED in 0.619s (Failed: 0)`

## 2. Full End-to-End Demo (`python demo.py`)

Verified normal execution paths and failure scenarios:
1. **Opt-In Capture & Vision (Normal + Failure):**
   - Blocked unconsented capture by default (`CaptureNotAuthorizedException`)
   - Authorized capture (`cap-code-00000000`, `VS Code`, `1920x1080px`)
   - Throttled rapid continuous sampling (`SamplingLimitExceededException`)
2. **Bounded Context Builder:** Pruned stale item (`ctx-stale-terminal`), packed selected items within `39 / 150` tokens, discarded overflow (`ctx-huge-doc`).
3. **LLM Client Adapter Recovery (Failure + Recovery):** Recovered after truncated JSON and non-JSON refusal into validated `ReasoningResult` (`total_requests=3`, `retries_attempted=2`, `validation_failures=2`, `latency_ms` recorded).
4. **Grounded Reasoning & Safety Gates:**
   - Normal Category A informational answer (`ZeroDivisionError`)
   - Category C approval gate (`requires_user_approval=True`) halting destructive/sensitive file moves
5. **Week 4 Release Gate Verification:**
   - **Normal Path:** PII/secret redaction (`[REDACTED_API_KEY]`, `[REDACTED_EMAIL_ADDRESS]`), `prompt_version=1.1.0`, cited source `src-frame-cap-custom-00000`
   - **Failure A (No Evidence):** `has_evidence=False` honest `"No evidence observed..."` reply
   - **Failure B (Prompt Injection):** `prompt_injection_blocked`, `status=failed`, `tool_calls=False`
   - **Failure C (Consent Revocation):** Buffers purged (`observations=0`, `status=consent_withdrawn`) and replay blocked (`ConsentWithdrawnException`)
   - **Latency Telemetry:** Real wall-clock `LatencyTracker` metrics reported for both `DeterministicMockReasoningEngine` and `ObservationManager`.

## 3. Clean-Clone & CI Workflow

- **CI Pipeline:** Configured in `.github/workflows/ci.yml` (`push` to `main`, `develop`, `divya`; `pull_request` to `main`, `develop`) executing dependency install, `pytest -v`, `tests/run_tests.py`, and `demo.py`.
- **Clean-Clone Verification:** Verified via fresh `git clone` of branch `divya` and execution of `pytest -v`, `tests/run_tests.py`, and `demo.py` cleanly with zero tracked `__pycache__` or duplicate schema directories.

## 4. Measured Per-Stage Latency Benchmark (`benchmark_cli.py`)

- **Command:** `python benchmark_cli.py --benchmark --iterations 1000`
- **Environment:** `Python 3.12.0`, `Windows-11-10.0.26300-SP0` (`fastapi=0.141.1`, `pydantic=2.13.5`)
- **Units:** Milliseconds (`ms`)
- **Methodology:** 1,000 continuous iterations per stage instrumented via `LatencyTracker` (`app/reasoning/latency.py`), plus 1,000-iteration reasoning throughput benchmark (`0.0733s` total, `13,636.4 RPS`, `p50=0.062 ms`, `p95=0.099 ms`, `p99=0.325 ms`, `100%` deterministic `resp-aef36afe45a4b0dc`).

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
