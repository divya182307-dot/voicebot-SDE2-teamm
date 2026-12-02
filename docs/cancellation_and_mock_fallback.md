# In-Flight Cancellation & Automatic Mock Provider Fallback

**Milestone:** Week 3 (Days 17â€“18)
**Modules:** `src/voice/orchestrator.py`, `src/voice/resilience.py`, `src/voice/exceptions.py`

## 1. Overview

This integration improves reliability when a user interrupts speech processing or an external transcription provider fails.

It covers:
- Safe cancellation of in-flight transcription.
- Automatic fallback to a mock transcription provider.
- Retry handling for retryable provider failures.
- Normalization of errors into application-level events.

## 2. In-Flight Cancellation

The orchestrator provides `cancel(reason)` to stop active processing.

Cancellation supports user barge-in scenarios, where a user interrupts an ongoing interaction.

The integration verifies that:
- The orchestrator enters the cancelled state.
- Pending ingestion work is cleaned up.
- The connected backend event stream is closed.
- Cancellation telemetry is updated.

## 3. Automatic Mock Provider Fallback

When the primary transcription provider encounters a supported failure, the resilience layer can switch to `FakeTranscriber`.

This allows development and testing to continue without depending on an external provider.

The fallback flow includes:
1. Attempt transcription with the primary provider.
2. Retry retryable failures according to the configured policy.
3. Activate the mock provider after the primary provider fails.
4. Continue processing with the fallback provider.

## 4. Error Normalization

`ErrorNormalizer` converts provider-specific exceptions into normalized application errors.

Normalized errors can be represented as `TranscriptEvent` error events, avoiding raw provider exceptions leaking into downstream consumers.

## 5. Verification

The Week 3 integration demo verifies:
- In-flight cancellation and cleanup.
- Backend stream closure.
- Automatic fallback after a simulated provider quota failure.
- Successful transcript recovery through `FakeTranscriber`.
- Normalized error event delivery.

The focused cancellation and fallback tests passed as part of the combined **53-test Week 3 verification run**.
