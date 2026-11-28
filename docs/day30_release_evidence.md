# Week 4 (Day 30) Release Evidence & Acceptance Report

**Milestone:** Week 4 (Day 30 – Final Demo, Merged Pull Request & Release Gate)  
**Track:** SDE 2 — Speech-to-Text (STT) Module (`src/voice/`)  
**Feature Branch:** `sneha-balur`  
**Target Integration Branch:** `team/sde-2-voicebot` / `develop` (never `main`)  
**Repository:** `https://github.com/srbalur2007-sys/Voicebot.git` (Upstream: `https://github.com/divya182307-dot/voicebot-SDE2-teamm.git`)

---

## 1. Day 30 Release Gate Verification

| Release Gate Criterion | Verification Evidence | Status |
| :--- | :--- | :--- |
| **Clean-clone setup succeeds** | `pyproject.toml` defines pure-Python runtime dependencies (`pydantic>=2.0`, dev `pytest`, `pytest-asyncio`, `anyio`). Runs 100% offline with zero native C dependencies or API keys (`VOICEBOT_STT_PROVIDER=mock`). | **VERIFIED** |
| **Full demo shows normal path + failure scenarios** | `python demo.py --fast` executes all 5 integration stages in 0.36s: normal W1 audio -> STT revisions -> W5 backend stream, **plus** mid-stream barge-in cancellation (Stage 4) and HTTP 429 quota automatic mock fallback (Stage 5). | **VERIFIED** |
| **Latency benchmark runs on synthetic fixtures & recorded** | `python scripts/benchmark_latency.py --iterations 5` completed 30 measured runs in 1.80s (Mean RTF <= 0.0182 across all 6 fixtures). Recorded in [`docs/latency_benchmarks.md`](file:///c:/Users/srbal/.antigravity-ide/Voicebot/docs/latency_benchmarks.md). | **VERIFIED** |
| **Long-session consistency (no dupes/losses/reordering)** | [`tests/test_long_session_and_cancellation.py`](file:///c:/Users/srbal/.antigravity-ide/Voicebot/tests/test_long_session_and_cancellation.py) streams 50 utterances / 1,000 chunks with zero lost segments, zero duplicate IDs, non-decreasing timestamps, and monotonic sequence numbers. | **VERIFIED** |
| **Mid-stream cancellation consistency** | `orchestrator.cancel()` detaches listeners before stopping and blocks all post-cancel segment emissions; proven by test injecting a late `FINAL_TRANSCRIPT` after cancel. | **VERIFIED** |
| **Redacted logging (no transcript or audio in logs)** | [`src/voice/logging.py`](file:///c:/Users/srbal/.antigravity-ide/Voicebot/src/voice/logging.py) attaches `RedactingLoggingFilter` to `src.voice`; [`tests/test_redacted_logging.py`](file:///c:/Users/srbal/.antigravity-ide/Voicebot/tests/test_redacted_logging.py) proves full `DEBUG`-level execution emits zero transcript text or audio bytes. | **VERIFIED** |
| **Provider setup guide & known limitations committed** | [`docs/provider_setup_guide.md`](file:///c:/Users/srbal/.antigravity-ide/Voicebot/docs/provider_setup_guide.md), [`src/voice/provider_config.py`](file:///c:/Users/srbal/.antigravity-ide/Voicebot/src/voice/provider_config.py), and [`docs/known_limitations.md`](file:///c:/Users/srbal/.antigravity-ide/Voicebot/docs/known_limitations.md) committed. | **VERIFIED** |
| **Regression fixtures run in CI** | [`tests/test_regression_fixtures.py`](file:///c:/Users/srbal/.antigravity-ide/Voicebot/tests/test_regression_fixtures.py) and [`.github/workflows/ci.yml`](file:///c:/Users/srbal/.antigravity-ide/Voicebot/.github/workflows/ci.yml) run full offline suite, quick benchmark, and demo smoke checks. | **VERIFIED** |
| **No API keys and no duplicate schemas committed** | Secrets masked with `SecretStr`; zero credentials or recordings in repository; `src/voice/schemas.py` reused cleanly across all modules. | **VERIFIED** |

---

## 2. Final Automated Test Suite Evidence

Executed via `python -m pytest -v`:

```
245 passed in 3.08s
```

Across all 18 test modules (`tests/test_*.py`):
- `test_accumulator.py` (25 passed)
- `test_adapter.py` (16 passed)
- `test_benchmark.py` (10 passed)
- `test_cancellation_and_fallback.py` (11 passed)
- `test_contract.py` (14 passed)
- `test_demo.py` (10 passed)
- `test_event_stream_integration.py` (21 passed)
- `test_fake_transcriber.py` (17 passed)
- `test_long_session_and_cancellation.py` (2 passed)
- `test_orchestrator.py` (16 passed)
- `test_preprocessing.py` (13 passed)
- `test_reconciliation.py` (14 passed)
- `test_redacted_logging.py` (3 passed)
- `test_regression_fixtures.py` (9 passed)
- `test_resilience.py` (17 passed)
- `test_schemas.py` (26 passed)
- `test_session_and_revisions.py` (14 passed)
- `test_week3_integration.py` (7 passed)

---

## 3. Final Demo & Benchmark Verification Output

### Week 3 & Week 4 Integration Demo (`python demo.py --fast`)
- **Stage 1 (W1 Audio Events & Reorderer):** 4 shuffled chunks `[0, 2, 4, 3]` -> resolved out-of-order + synthetic fill for missing chunk 1 -> 5 delivered chunks.
- **Stage 2 (Session Revisions & Finalization):** 4 revisions + 1 finalized segment (`conf=0.9800`) bound to session.
- **Stage 3 (W5 Backend Event Stream):** 6 events published and multiplexed to Dialog Manager (6), Reasoning Agent (1 final), and UI callback (6).
- **Stage 4 (Failure Scenario 1 — User Barge-In Cancellation):** Transitioned cleanly to `cancelled`, closed backend bus, telemetry `cancellations_count=1`.
- **Stage 5 (Failure Scenario 2 — Provider HTTP 429 Quota Fallback):** Exhausted retries cleanly and transitioned to `FakeTranscriber` with normalized error propagation (`normalized_errors=1`).
- **Total Runtime:** `0.36s` offline.

### Latency Benchmark Quick Smoke (`python scripts/benchmark_latency.py --quick`)
- `short_single_turn_1s`: Mean TTFT `0.39 ms` | Finalize P95 `0.59 ms` | Chunk P95 `0.029 ms` | Mean RTF `0.0009`
- `standard_lecture_5s`: Mean TTFT `0.88 ms` | Finalize P95 `1.46 ms` | Chunk P95 `0.012 ms` | Mean RTF `0.0004`
- `unprocessed_stereo_48khz`: Mean TTFT `39.40 ms` | Finalize P95 `1.36 ms` | Chunk P95 `2.278 ms` | Mean RTF `0.0202`
- **Total Runtime:** `0.42s` across 6 measured runs.
