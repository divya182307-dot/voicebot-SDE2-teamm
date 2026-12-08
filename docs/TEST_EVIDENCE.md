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
