# Operational Runbook – SDE 2 Voicebot Backend

## 1. Overview

The SDE 2 Voicebot Backend provides session lifecycle management, event streaming, audio transcription gateways, workflow integration, authorization, and structured logging.

Week 4 focuses on backend hardening, concurrency, malformed-request handling, reconnect reliability, log hygiene, and release readiness.

## 2. Prerequisites

- Python 3.11 or later (development tests were run using Python 3.14).
- Git
- pip
- VS Code or another code editor

## 3. Fresh Clone Setup

```powershell
git clone https://github.com/divya182307-dot/voicebot-SDE2-teamm.git
cd voicebot-SDE2-teamm
git checkout Varshini-Week4-clean
cd projects/sde-2-voicebot
```

Create an isolated Python environment:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

The Week 4 branch must be pushed before performing this fresh-clone procedure.

## 4. Configuration

The backend supports mock mode for local development.

Recommended local settings:

| Variable | Value |
|---|---|
| APP_MODE | mock |
| LOCAL_AUTH_ENABLED | true |
| RATE_LIMIT_ENABLED | true |
| RATE_LIMIT_MAX_REQUESTS | 60 |
| RATE_LIMIT_WINDOW_SECONDS | 60 |

Do not commit real credentials, API keys, or authorization tokens.

## 5. Start the Backend

```powershell
python run_mock.py
```

Alternatively:

```powershell
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log
```

## 6. Service Verification

Open the following URLs:

- Backend: http://127.0.0.1:8000/
- Health: http://127.0.0.1:8000/health
- Readiness: http://127.0.0.1:8000/ready
- Swagger UI: http://127.0.0.1:8000/docs
- OpenAPI: http://127.0.0.1:8000/openapi.json

Confirm that the backend responds successfully.

## 7. Automated Testing

Run the backend regression and hardening tests:

```powershell
python -m pytest tests/test_api.py tests/test_week3_gateways.py tests/test_week3_security.py tests/test_week4_hardening.py -v --timeout=20
```

Run the complete project test directory:

```powershell
python -m pytest tests -v --timeout=20
```

The timeout prevents individual tests from hanging indefinitely.

## 8. Week 4 Hardening

The Week 4 implementation includes:

- Thread-safe repository operations.
- Concurrent-session isolation testing.
- Malformed JSON and invalid event testing.
- Truncated WAV payload handling.
- Invalid audio configuration testing.
- SSE reconnect and missed-event replay testing.
- Sensitive-data log-hygiene testing.
- OpenAPI request and response examples.
- Automated test timeouts.

## 9. Logging and Security

Application logs use structured JSON formatting.

Logs should contain operational metadata and correlation IDs without exposing:

- Audio payloads
- Transcript content
- Screen payloads
- API keys
- Authorization tokens

Raw Uvicorn access logging is disabled to prevent sensitive query parameters from appearing in access logs.

Use synthetic data when testing and demonstrating the application.

## 10. Demonstration Scenarios

### Normal Path

1. Start the backend.
2. Verify health and readiness.
3. Create a session.
4. Start the session.
5. Pause and resume the session.
6. Retrieve session events.
7. Reconnect to the event stream and verify replay.

### Failure Path

1. Submit an invalid event type or malformed JSON.
2. Verify that a typed error envelope is returned.
3. Verify that the response contains a correlation ID.
4. Confirm that no stack trace or sensitive payload is exposed.

## 11. Troubleshooting

| Problem | Resolution |
|---|---|
| Missing Python module | Install the required dependencies. |
| Port 8000 already in use | Stop the previous server or select another port. |
| Unauthorized request | Supply the configured authorization credentials. |
| Rate limit exceeded | Wait for the rate-limit window to reset. |
| Invalid configuration | Verify environment variables before restarting. |
| SSE connection waits indefinitely | Use the supported stream event limit or timeout. |
| Test hangs | Run pytest with the timeout option enabled. |

## 12. Known Limitations

- Sessions and event histories use in-memory storage.
- Restarting the backend clears in-memory
## 15. Clean-Clone Verification

**Verification date:** 6 December 2026

**Environment:** Windows, Python 3.14

**Verified branch:** Varshini-Week4-tests

**Verified commit:** 494cfdd

### Verification Results

| Step | Outcome |
|---|---|
| Fresh Git clone | PASS |
| Isolated virtual environment creation | PASS |
| Dependency installation from requirements.txt | PASS |
| Complete automated test suite | PASS |
| Backend server startup on port 8001 | PASS |
| GET /health | PASS |
| GET /ready | PASS |
| Swagger documentation | PASS |

### Test Command

`.\.venv\Scripts\python.exe -m pytest tests -q --timeout=20`

### Actual Test Output

`320 passed, 3 warnings, 188 subtests passed in 3.81s`

### Conclusion

The backend was successfully installed, tested and started from a fresh Git clone using an isolated Python environment. Health and readiness endpoints were verified successfully.

The warnings were deprecation warnings and did not cause test failures.

This verification applies to the commit listed above. Subsequent code review corrections require regression testing.