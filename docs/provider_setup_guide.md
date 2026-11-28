# Speech-to-Text Provider Setup Guide (Mock vs. Real Providers)

**Milestone:** Week 4 (Days 28–29)  
**Modules:** [`src/voice/provider_config.py`](file:///c:/Users/srbal/.antigravity-ide/Voicebot/src/voice/provider_config.py), [`src/voice/adapter.py`](file:///c:/Users/srbal/.antigravity-ide/Voicebot/src/voice/adapter.py), [`src/voice/orchestrator.py`](file:///c:/Users/srbal/.antigravity-ide/Voicebot/src/voice/orchestrator.py)

---

## 1. Overview

The Voicebot Speech-to-Text (STT) subsystem separates pipeline orchestration (`TranscriptionOrchestrator`), ordering/reconciliation (`TranscriptReconciler`), and event streaming (`BackendEventStream`) from vendor SDKs through the abstract `BaseTranscriber` contract.

- **Mock Mode (`provider="mock"`, default)**: Runs 100% offline using the deterministic `FakeTranscriber`. Requires zero API keys, network access, or microphone hardware. Used by default in local development, demos, benchmarks, and CI.
- **Real Provider Mode (`deepgram`, `whisper`, `google`, `azure`)**: Connects a vendor `BaseTranscriber` subclass configured via environment variables, while retaining automatic failover to `FakeTranscriber` when `enable_mock_fallback=True`.

---

## 2. Environment Variables Reference

| Variable | Default | Allowed / Format | Description |
| :--- | :--- | :--- | :--- |
| `VOICEBOT_STT_PROVIDER` | `mock` | `mock`, `deepgram`, `whisper`, `google`, `azure` | Selects STT backend implementation |
| `VOICEBOT_STT_API_KEY` | *(unset)* | Secret API key string | Primary override credential for non-mock providers |
| `DEEPGRAM_API_KEY` | *(unset)* | Deepgram API key | Fallback credential when `provider=deepgram` |
| `OPENAI_API_KEY` | *(unset)* | OpenAI API key | Fallback credential when `provider=whisper` |
| `GOOGLE_APPLICATION_CREDENTIALS` | *(unset)* | Path to service JSON / token | Fallback credential when `provider=google` |
| `AZURE_SPEECH_KEY` | *(unset)* | Azure Cognitive key | Fallback credential when `provider=azure` |
| `VOICEBOT_STT_MODEL` | *(unset)* | e.g. `nova-2`, `whisper-1` | Optional vendor model identifier |
| `VOICEBOT_STT_LANGUAGE` | `en-US` | ISO 639-1 / BCP-47 tag | Speech recognition language |
| `VOICEBOT_STT_SAMPLE_RATE` | `16000` | `8000`–`48000` | Input PCM sample rate in Hz |
| `VOICEBOT_STT_CHANNELS` | `1` | `1` (mono) or `2` (stereo) | Input audio channel count |
| `VOICEBOT_STT_ENABLE_PREPROCESSING` | `false` | `true` / `false` | Enables live downmixing, resampling & normalization |
| `VOICEBOT_STT_ENABLE_MOCK_FALLBACK` | `true` | `true` / `false` | Falls back to `FakeTranscriber` on quota/network faults |
| `VOICEBOT_STT_CONFIDENCE_THRESHOLD` | `0.0` | `0.0`–`1.0` | Low-confidence threshold for segment tagging/filtering |
| `VOICEBOT_STT_LOW_CONFIDENCE_ACTION` | `tag` | `tag`, `filter`, `ignore` | Action applied to segments below confidence threshold |

> [!IMPORTANT]
> Never commit `.env` files, API keys, or audio recordings to Git. Use `ProviderSettings.from_env()` which wraps credentials in `pydantic.SecretStr` and relies on `RedactingLoggingFilter` to prevent accidental secret disclosure in logs.

---

## 3. Running in Mock Mode (Default & CI)

No environment variables are needed. `ProviderSettings.from_env()` defaults to `provider="mock"`:

```python
from src.voice import ProviderSettings, TranscriptionOrchestrator

settings = ProviderSettings.from_env()  # provider='mock', zero API key needed
orch = TranscriptionOrchestrator(
    session_id="local-dev-01",
    config=settings.to_orchestrator_config(),
    script="Deterministic offline mock transcription.",
)
```

---

## 4. Configuring a Real Provider Adapter

### Step 1: Export Credentials in Your Shell (Do Not Commit)
```bash
# PowerShell
$env:VOICEBOT_STT_PROVIDER = "deepgram"
$env:VOICEBOT_STT_API_KEY = "<your-secret-key>"
$env:VOICEBOT_STT_MODEL = "nova-2"
$env:VOICEBOT_STT_ENABLE_MOCK_FALLBACK = "true"
```

### Step 2: Implement `BaseTranscriber`
Subclass `BaseTranscriber` and implement the 4 lifecycle template methods (`_on_start`, `_on_stop`, `_process_audio_chunk`, `_on_finish_audio`), emitting canonical `TranscriptEvent` models via `await self._emit_event(event)`:

```python
from src.voice import BaseTranscriber, ProviderSettings, TranscriptionOrchestrator

settings = ProviderSettings.from_env()  # Raises TranscriberAuthenticationError if key missing
# adapter = MyVendorTranscriber(session_id="prod-01", config=settings.to_transcriber_config(), api_key=settings.api_key)
# orch = TranscriptionOrchestrator(session_id="prod-01", transcriber=adapter, config=settings.to_orchestrator_config())
```

### Step 3: Automatic Failover Behavior
With `VOICEBOT_STT_ENABLE_MOCK_FALLBACK=true`:
1. Transient failures retry using bounded exponential backoff (`RetryPolicy`).
2. Exhausted quota (`HTTP 429` / `TranscriberQuotaExceededError`), network drops (`TranscriberConnectionError`), or timeouts (`TranscriberTimeoutError`) automatically trigger failover to `FakeTranscriber`.
3. A normalized `TranscriptEvent(ERROR)` (`metadata["fallback_triggered"] = True`) is emitted to `BackendEventStream`, keeping raw vendor exceptions isolated.

---

## 5. Audio Format Expectations

- **Canonical Internal Format:** 16-bit signed linear little-endian PCM (`AudioEncoding.PCM_S16LE`), `16000 Hz`, `1` channel (mono).
- **Non-Standard Capture Sources (e.g. 48 kHz Stereo):** Set `VOICEBOT_STT_ENABLE_PREPROCESSING=true` (or `OrchestratorConfig(enable_preprocessing=True)`) to automatically downmix stereo to mono, resample to 16 kHz, and normalize amplitude.
