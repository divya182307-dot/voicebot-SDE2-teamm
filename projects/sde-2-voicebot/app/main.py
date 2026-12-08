
import io
import uuid
import json
import wave
import logging
import asyncio
from threading import Lock
from datetime import datetime, timezone
from typing import Any, Literal

from pydantic import BaseModel, model_validator
from fastapi import FastAPI, Request, Header, Query
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, StreamingResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from app import middleware
from app.config import settings
from app.errors import create_error
from app.gateways.transcription_gateway import TranscriptionGateway
from app.middleware import RequestIDMiddleware
from app.repository import session_repository
from app.sessions import SessionState
from src.voice.exceptions import TranscriberError


# Structured JSON logging
class JSONFormatter(logging.Formatter):

    def format(self, record):
        log_data = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
            "correlation_id": getattr(
                record,
                "correlation_id",
                None
            ),
            "session_id": getattr(record, "session_id", None),
        }

        return json.dumps(log_data)


logging.basicConfig(
    level=settings.log_level,
    handlers=[logging.StreamHandler()],
    force=True
)

for handler in logging.getLogger().handlers:
    handler.setFormatter(JSONFormatter())

logger = logging.getLogger("voicebot")

# Week 4: Prevent sensitive query parameters in access logs.
# Prevent HTTP request URLs from exposing transcripts or tokens.
logging.getLogger("uvicorn.access").disabled = True
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpx2").setLevel(logging.WARNING)

app = FastAPI(
    title="SDE 2 Voicebot Backend",
    description="Backend foundation with mock mode",
    version="1.0.0"
)

app.add_middleware(RequestIDMiddleware)


# In-memory stores
idempotency_store = {}
event_history = {}

# Active SSE subscribers, grouped by session ID.
# Each subscriber contains its event loop and asyncio queue.
event_subscribers = {}

# Active unfinalized streaming transcribers and per-session audio locks.
active_transcribers: dict[str, dict[str, Any]] = {}
session_audio_locks: dict[str, asyncio.Lock] = {}

TERMINAL_AUDIO_STATES = {
    SessionState.STOPPING,
    SessionState.COMPLETED,
    SessionState.FAILED,
    SessionState.EXPIRED,
}

idempotency_lock = Lock()


class _AudioFormatError(Exception):
    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


def _get_session_audio_lock(session_id: str) -> asyncio.Lock:
    with idempotency_lock:
        return session_audio_locks.setdefault(session_id, asyncio.Lock())


async def _cleanup_session_transcriber(
    session_id: str,
    drop_lock: bool = False,
) -> None:
    with idempotency_lock:
        entry = active_transcribers.pop(session_id, None)
        if drop_lock:
            session_audio_locks.pop(session_id, None)

    if entry is not None:
        orchestrator = entry.get("orchestrator")
        if orchestrator is not None and not orchestrator.is_closed:
            try:
                await orchestrator.cancel(reason="session_cleanup")
            except Exception:
                logger.debug(
                    "Non-critical error cancelling session transcriber",
                    extra={"session_id": session_id},
                )


def _next_transcript_message_id(session_id: str) -> int:
    with idempotency_lock:
        max_id = 0
        for ev in event_history.get(session_id, []):
            if ev.get("event_type") == "transcript":
                payload = ev.get("payload")
                if isinstance(payload, dict):
                    msg_id = payload.get("id")
                    if isinstance(msg_id, int) and not isinstance(msg_id, bool):
                        max_id = max(max_id, msg_id)
        return max_id + 1


def _extract_pcm_audio(
    raw_bytes: bytes,
    content_type: str,
    sample_rate: int,
    channels: int,
) -> tuple[bytes, int, int]:
    normalized_ct = (content_type or "").lower().split(";")[0].strip()

    if (
        normalized_ct in {"audio/webm", "audio/ogg", "audio/mp4", "video/webm"}
        or raw_bytes[:4] == b"\x1a\x45\xdf\xa3"
    ):
        raise _AudioFormatError(
            status_code=415,
            code="UNSUPPORTED_AUDIO_FORMAT",
            message="Encoded container audio must be decoded to 16-bit PCM before upload.",
        )

    is_wav = (
        normalized_ct in {"audio/wav", "audio/wave", "audio/x-wav"}
        or (len(raw_bytes) >= 12 and raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WAVE")
    )

    if is_wav:
        try:
            with wave.open(io.BytesIO(raw_bytes), "rb") as wf:
                wav_channels = wf.getnchannels()
                wav_width = wf.getsampwidth()
                wav_rate = wf.getframerate()
                pcm_frames = wf.readframes(wf.getnframes())
        except (wave.Error, EOFError) as exc:
            raise _AudioFormatError(
                status_code=400,
                code="INVALID_AUDIO_FORMAT",
                message="Invalid WAV audio payload.",
            ) from exc

        if wav_width != 2:
            raise _AudioFormatError(
                status_code=400,
                code="INVALID_AUDIO_FORMAT",
                message="WAV audio must use 16-bit PCM samples.",
            )
        if wav_channels not in (1, 2):
            raise _AudioFormatError(
                status_code=400,
                code="INVALID_AUDIO_FORMAT",
                message="WAV audio must be mono or stereo.",
            )
        if wav_rate < 8000 or wav_rate > 48000:
            raise _AudioFormatError(
                status_code=400,
                code="INVALID_AUDIO_FORMAT",
                message="WAV sample rate must be between 8000 and 48000 Hz.",
            )
        if not pcm_frames:
            raise _AudioFormatError(
                status_code=400,
                code="EMPTY_AUDIO",
                message="WAV audio payload contains no samples.",
            )
        return pcm_frames, wav_rate, wav_channels

    bytes_per_frame = 2 * channels
    if len(raw_bytes) % bytes_per_frame != 0:
        raise _AudioFormatError(
            status_code=400,
            code="INVALID_AUDIO_FORMAT",
            message=(
                f"PCM audio byte length must be a multiple of {bytes_per_frame} bytes."
            ),
        )

    return raw_bytes, sample_rate, channels


def get_correlation_id(request: Request):
    return getattr(
        request.state,
        "correlation_id",
        str(uuid.uuid4())
    )


@app.on_event("startup")
async def startup_event():
    logger.info(
        "Voicebot application started",
        extra={"correlation_id": "startup"}
    )


# Error handlers
@app.exception_handler(StarletteHTTPException)
async def http_error_handler(
    request: Request,
    exc: StarletteHTTPException
):
    error = create_error(
        code="HTTP_ERROR",
        message="The request could not be completed.",
        correlation_id=get_correlation_id(request),
        retryable=False,
        details={"status_code": exc.status_code}
    )

    return JSONResponse(
        status_code=exc.status_code,
        content=error.model_dump()
    )


@app.exception_handler(RequestValidationError)
async def request_validation_error_handler(
    request: Request,
    exc: RequestValidationError
):
    error = create_error(
        code="INVALID_REQUEST",
        message="The request contains invalid data.",
        correlation_id=get_correlation_id(request),
        retryable=False,
        details={}
    )

    return JSONResponse(
        status_code=422,
        content=error.model_dump()
    )


@app.exception_handler(ValueError)
async def validation_error_handler(
    request: Request,
    exc: ValueError
):
    error = create_error(
        code="INVALID_SESSION_TRANSITION",
        message="This session state change is not allowed.",
        correlation_id=get_correlation_id(request),
        retryable=False
    )

    return JSONResponse(
        status_code=409,
        content=error.model_dump()
    )


# Basic endpoints
@app.get("/")
def home():
    return {
        "project": "SDE 2 Voicebot Backend",
        "status": "running",
        "mode": settings.app_mode,
        "documentation": "/docs"
    }


@app.get("/health")
def health_check():
    return {"status": "healthy"}


@app.get("/ready")
def readiness_check():
    return {
        "status": "ready",
        "mode": settings.app_mode
    }


# Session endpoints
@app.post("/sessions")
def create_session(request: Request):
    session = session_repository.create()

    with idempotency_lock:
        event_history[session.id] = []

    logger.info(
        "Session created",
        extra={
            "correlation_id": get_correlation_id(request)
        }
    )

    return {
        "mode": settings.app_mode,
        "session": session.model_dump(mode="json")
    }


@app.get("/sessions/{session_id}")
def get_session(session_id: str):
    session = session_repository.get(session_id)

    if session is None:
        raise StarletteHTTPException(status_code=404)

    return session.model_dump(mode="json")


# Event schemas
LifecycleEventType = Literal[
    "start",
    "pause",
    "resume",
    "stop",
    "complete",
    "fail",
    "expire",
]

UIEventType = Literal[
    "workflow",
    "transcript",
    "approval",
    "approval-decision",
    "execution",
]


class MockEvent(BaseModel):
    event_type: Literal[
        "start",
        "pause",
        "resume",
        "stop",
        "complete",
        "fail",
        "expire",
        "workflow",
        "transcript",
        "approval",
        "approval-decision",
        "execution",
    ] | None = None
    type: UIEventType | None = None
    payload: Any = None

    @model_validator(mode="after")
    def validate_event_name(self):
        if self.event_type is None and self.type is None:
            raise ValueError("Either event_type or type is required.")
        return self

    @property
    def resolved_type(self) -> str:
        return self.event_type or self.type  # type: ignore[return-value]


EVENT_TRANSITIONS = {
    "start": SessionState.ACTIVE,
    "pause": SessionState.PAUSED,
    "resume": SessionState.ACTIVE,
    "stop": SessionState.STOPPING,
    "complete": SessionState.COMPLETED,
    "fail": SessionState.FAILED,
    "expire": SessionState.EXPIRED
}


# Record events and notify connected SSE clients
def record_event(
    session_id: str,
    event_type: str,
    session_data: dict,
    payload: Any = None,
):
    events = event_history.setdefault(session_id, [])

    event_record = {
        "event_id": len(events) + 1,
        "session_id": session_id,
        "event_type": event_type,
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "session": session_data
    }

    if payload is not None:
        event_record["payload"] = payload

    events.append(event_record)

    # Notify active subscribers in event order.
    for loop, queue in list(
        event_subscribers.get(session_id, set())
    ):
        if not loop.is_closed():
            loop.call_soon_threadsafe(
                queue.put_nowait,
                event_record
            )

    return event_record


@app.post("/sessions/{session_id}/stream-token")
def create_stream_token(session_id: str):
    if session_repository.get(session_id) is None:
        raise StarletteHTTPException(status_code=404)

    if not middleware.auth_enabled:
        return {"stream_token": None, "expires_in": 0}

    return {
        "stream_token": middleware.authorization.issue_stream_token(session_id),
        "expires_in": 60,
    }


# Process session events
@app.post("/sessions/{session_id}/events")
async def mock_session_event(
    session_id: str,
    event: MockEvent,
    request: Request,
    idempotency_key: str | None = Header(
        default=None,
        alias="Idempotency-Key"
    )
):
    resolved_event_type = event.resolved_type

    with idempotency_lock:

        existing_session = session_repository.get(session_id)
        if existing_session is None:
            raise StarletteHTTPException(status_code=404)

        store_key = None

        if idempotency_key:
            store_key = (session_id, idempotency_key)

            previous_result = idempotency_store.get(store_key)

            if previous_result is not None:

                if previous_result["event_type"] != resolved_event_type:
                    raise StarletteHTTPException(
                        status_code=409,
                        detail=(
                            "Idempotency key was already used "
                            "for another event."
                        )
                    )

                logger.info(
                    "Duplicate event command returned cached result",
                    extra={
                        "correlation_id": get_correlation_id(request)
                    }
                )

                return previous_result["response"]

        if resolved_event_type in EVENT_TRANSITIONS:
            updated_session = session_repository.update_state(
                session_id,
                EVENT_TRANSITIONS[resolved_event_type]
            )
            session_data = updated_session.model_dump(mode="json")
        else:
            session_data = existing_session.model_dump(mode="json")

        event_record = record_event(
            session_id,
            resolved_event_type,
            session_data,
            payload=event.payload,
        )

        response = {
            "mode": settings.app_mode,
            "event_type": resolved_event_type,
            "event_id": event_record["event_id"],
            "event": {
                "id": event_record["event_id"],
                "type": resolved_event_type,
                "payload": event.payload,
            },
            "session": session_data
        }

        if store_key is not None:
            idempotency_store[store_key] = {
                "event_type": resolved_event_type,
                "response": response
            }

        logger.info(
            "Session event processed",
            extra={
                "correlation_id": get_correlation_id(request)
            }
        )

    if resolved_event_type in {"stop", "complete", "fail", "expire"}:
        await _cleanup_session_transcriber(
            session_id,
            drop_lock=(resolved_event_type in {"complete", "fail", "expire"}),
        )

    return response


# Retrieve stored event history
@app.get("/sessions/{session_id}/events")
def get_session_events(session_id: str):
    if session_repository.get(session_id) is None:
        raise StarletteHTTPException(status_code=404)

    with idempotency_lock:
        events = list(event_history.get(session_id, []))

    return {
        "session_id": session_id,
        "count": len(events),
        "events": events
    }


# Week 3: Live SSE streaming with event replay and reconnect
@app.get("/sessions/{session_id}/events/stream")
async def stream_session_events(
    session_id: str,
    request: Request,
    max_events: int | None = Query(default=None, ge=1),
    timeout: float | None = Query(
        default=None,
        gt=0,
        le=300
    ),
    last_event_id: int = Query(default=0, ge=0),
    last_event_id_header: int | None = Header(
        default=None,
        alias="Last-Event-ID",
        ge=0
    )
):
    # Validate session
    if session_repository.get(session_id) is None:
        raise StarletteHTTPException(status_code=404)

    # Prefer the SSE reconnect header over the query parameter
    replay_cursor = (
        last_event_id_header
        if last_event_id_header is not None
        else last_event_id
    )

    # Retrieve the latest recorded event ID
    with idempotency_lock:
        latest_event_id = len(
            event_history.get(session_id, [])
        )

    # Reject cursors that refer to nonexistent future events
    if replay_cursor > latest_event_id:
        error = create_error(
            code="INVALID_EVENT_CURSOR",
            message="The requested event ID does not exist.",
            correlation_id=get_correlation_id(request),
            retryable=False
        )

        return JSONResponse(
            status_code=400,
            content=error.model_dump()
        )

    loop = asyncio.get_running_loop()
    queue = asyncio.Queue()

    # Use a bounded timeout when an event limit is requested
    effective_timeout = timeout

    if max_events is not None and timeout is None:
        effective_timeout = 5.0

    async def event_generator():
        sent_events = 0
        subscriber = (loop, queue)

        deadline = (
            loop.time() + effective_timeout
            if effective_timeout is not None
            else None
        )

        # Snapshot history and register subscriber atomically
        with idempotency_lock:
            events = [
                event
                for event in event_history.get(session_id, [])
                if event["event_id"] > replay_cursor
            ]

            event_subscribers.setdefault(
                session_id,
                set()
            ).add(subscriber)

        try:
            # Replay previously missed events first
            for event_record in events:

                if deadline is not None and loop.time() >= deadline:
                    return

                event_data = json.dumps(event_record)

                yield (
                    f"id: {event_record['event_id']}\n"
                    f"event: {event_record['event_type']}\n"
                    f"data: {event_data}\n\n"
                )

                sent_events += 1

                # Close when the requested event limit is reached
                if max_events is not None and sent_events >= max_events:
                    return

            # Continue waiting for newly created events
            while not await request.is_disconnected():

                wait_time = 15.0

                # Respect the overall stream timeout
                if deadline is not None:
                    remaining = deadline - loop.time()

                    if remaining <= 0:
                        return

                    wait_time = min(wait_time, remaining)

                try:
                    event_record = await asyncio.wait_for(
                        queue.get(),
                        timeout=wait_time
                    )

                    event_data = json.dumps(event_record)

                    yield (
                        f"id: {event_record['event_id']}\n"
                        f"event: {event_record['event_type']}\n"
                        f"data: {event_data}\n\n"
                    )

                    sent_events += 1

                    # Close when the event limit is reached
                    if max_events is not None and sent_events >= max_events:
                        return

                except asyncio.TimeoutError:

                    # Close the stream when its deadline is reached
                    if deadline is not None and loop.time() >= deadline:
                        return

                    # Keep normal SSE connections alive
                    yield ": keep-alive\n\n"

        finally:
            # Remove disconnected or completed subscribers
            with idempotency_lock:
                subscribers = event_subscribers.get(session_id)

                if subscribers is not None:
                    subscribers.discard(subscriber)

                    if not subscribers:
                        event_subscribers.pop(session_id, None)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no"
        }
    )


from app.module_health import get_module_health


async def _process_session_audio_upload(
    session_id: str,
    request: Request,
    raw_body: bytes,
    sample_rate: int,
    channels: int,
    finalize: bool,
    idempotency_key: str | None,
):
    correlation_id = get_correlation_id(request)
    session_lock = _get_session_audio_lock(session_id)

    async with session_lock:
        existing_session = session_repository.get(session_id)
        if existing_session is None:
            raise StarletteHTTPException(status_code=404)

        if existing_session.state == SessionState.EXPIRED:
            await _cleanup_session_transcriber(session_id, drop_lock=False)
            return JSONResponse(
                status_code=409,
                content=create_error(
                    code="SESSION_EXPIRED",
                    message="This session has expired. Start a new session to continue.",
                    correlation_id=correlation_id,
                    retryable=False,
                ).model_dump(),
            )

        if existing_session.state in TERMINAL_AUDIO_STATES:
            await _cleanup_session_transcriber(session_id, drop_lock=False)
            raise ValueError(
                "Cannot upload audio for a stopped, completed, failed, or expired session."
            )

        store_key = None
        if idempotency_key:
            store_key = (session_id, idempotency_key)
            with idempotency_lock:
                previous_result = idempotency_store.get(store_key)

            if previous_result is not None:
                if previous_result["event_type"] != "audio":
                    raise StarletteHTTPException(
                        status_code=409,
                        detail="Idempotency key was already used for another event.",
                    )
                return previous_result["response"]

        with idempotency_lock:
            existing_entry = active_transcribers.get(session_id)

        if not raw_body:
            if finalize and existing_entry is not None:
                pcm_audio = b""
                effective_rate = sample_rate
                effective_channels = channels
            else:
                error = create_error(
                    code="EMPTY_AUDIO",
                    message="Audio payload cannot be empty.",
                    correlation_id=correlation_id,
                    retryable=False,
                )
                return JSONResponse(status_code=400, content=error.model_dump())
        else:
            try:
                pcm_audio, effective_rate, effective_channels = _extract_pcm_audio(
                    raw_bytes=raw_body,
                    content_type=request.headers.get("content-type", ""),
                    sample_rate=sample_rate,
                    channels=channels,
                )
            except _AudioFormatError as exc:
                error = create_error(
                    code=exc.code,
                    message=exc.message,
                    correlation_id=correlation_id,
                    retryable=False,
                )
                return JSONResponse(
                    status_code=exc.status_code,
                    content=error.model_dump(),
                )

        initial_message_id = _next_transcript_message_id(session_id)

        def publish_transcript_message(message: dict[str, Any]) -> None:
            with idempotency_lock:
                current_session = session_repository.get(session_id)
                if current_session is None or current_session.state in TERMINAL_AUDIO_STATES:
                    return
                record_event(
                    session_id=session_id,
                    event_type="transcript",
                    session_data=current_session.model_dump(mode="json"),
                    payload=message,
                )

        gateway = TranscriptionGateway()
        try:
            result = await gateway.transcribe_with_events(
                session_id=session_id,
                correlation_id=correlation_id,
                audio_data=pcm_audio,
                sample_rate=effective_rate,
                channels=effective_channels,
                initial_message_id=initial_message_id,
                on_message=publish_transcript_message,
                finalize=finalize,
                orchestrator=(
                    existing_entry["orchestrator"] if existing_entry else None
                ),
                mapper=existing_entry["mapper"] if existing_entry else None,
            )
        except (TranscriberError, Exception):
            with idempotency_lock:
                active_transcribers.pop(session_id, None)
            error = create_error(
                code="TRANSCRIPTION_FAILED",
                message="Audio transcription failed.",
                correlation_id=correlation_id,
                retryable=True,
            )
            return JSONResponse(status_code=500, content=error.model_dump())

        returned_orchestrator = result.get("orchestrator")
        returned_mapper = result.get("mapper")

        with idempotency_lock:
            if (
                finalize
                or returned_orchestrator is None
                or returned_orchestrator.is_closed
            ):
                active_transcribers.pop(session_id, None)
            else:
                active_transcribers[session_id] = {
                    "orchestrator": returned_orchestrator,
                    "mapper": returned_mapper,
                }

        response = {
            "mode": settings.app_mode,
            "session_id": session_id,
            "correlation_id": correlation_id,
            "status": "finalized" if finalize else "interim",
            "transcript": result["transcript"],
            "interim_text": result["interim_text"],
            "messages": result["messages"],
            "events_emitted": len(result["messages"]),
        }

        if store_key is not None:
            with idempotency_lock:
                idempotency_store[store_key] = {
                    "event_type": "audio",
                    "response": response,
                }

        return response


@app.post("/sessions/{session_id}/audio")
async def upload_session_audio(
    session_id: str,
    request: Request,
    sample_rate: int = Query(default=16000, ge=8000, le=48000),
    channels: int = Query(default=1, ge=1, le=2),
    finalize: bool = Query(default=True),
    idempotency_key: str | None = Header(
        default=None,
        alias="Idempotency-Key",
    ),
):
    raw_body = await request.body()
    return await _process_session_audio_upload(
        session_id=session_id,
        request=request,
        raw_body=raw_body,
        sample_rate=sample_rate,
        channels=channels,
        finalize=finalize,
        idempotency_key=idempotency_key,
    )


@app.post("/sessions/{session_id}/audio/finalize")
async def finalize_session_audio(
    session_id: str,
    request: Request,
    idempotency_key: str | None = Header(
        default=None,
        alias="Idempotency-Key",
    ),
):
    return await _process_session_audio_upload(
        session_id=session_id,
        request=request,
        raw_body=b"",
        sample_rate=16000,
        channels=1,
        finalize=True,
        idempotency_key=idempotency_key,
    )


@app.get("/health/modules")
def module_health():
    return get_module_health()


# Week 3 mock session pipeline endpoint
from app.session_pipeline import SessionPipeline
from voicebot.device import MockAudioDeviceAdapter


@app.post("/sessions/{session_id}/run")
async def run_session_pipeline(
    session_id: str,
    request: Request
):
    if session_repository.get(session_id) is None:
        raise StarletteHTTPException(status_code=404)

    correlation_id = get_correlation_id(request)

    try:
        pipeline = SessionPipeline(
            MockAudioDeviceAdapter()
        )

        result = await pipeline.run(
            session_id=session_id,
            correlation_id=correlation_id
        )

        if pipeline.workflow is not None:
            with workflow_lock:
                existing = active_workflows.get(session_id)

                if existing and existing.plan.state.value not in {
                    "succeeded", "failed", "cancelled"
                }:
                    return JSONResponse(
                        status_code=409,
                        content=create_error(
                            code="WORKFLOW_ALREADY_ACTIVE",
                            message="A workflow is already active.",
                            correlation_id=correlation_id
                        ).model_dump()
                    )

                active_workflows[session_id] = pipeline.workflow

        return result

    except Exception:
        error = create_error(
            code="PIPELINE_FAILED",
            message="Session processing failed.",
            correlation_id=correlation_id,
            retryable=False
        )

        return JSONResponse(
            status_code=500,
            content=error.model_dump()
        )


# Week 3 workflow and approval endpoints

from app.gateways.reasoning_gateway import ReasoningGateway
from app.gateways.workflow_gateway import (
    WorkflowGateway,
    build_workflow_plan
)

active_workflows = {}
workflow_lock = Lock()


def workflow_response(gateway, result=None):

    return {
        "session_id": gateway.plan.session_id,
        "correlation_id": gateway.plan.correlation_id,
        "plan_id": gateway.plan.plan_id,
        "status": gateway.plan.state.value,
        "pending_approvals": [
            approval.model_dump(mode="json")
            for approval in gateway.pending_approvals().values()
            if approval.status.value == "pending"
        ],
        "result": (
            result.model_dump(mode="json")
            if hasattr(result, "model_dump")
            else None
        )
    }


def _workflow_steps_payload(
    approval_status: str = "pending",
) -> list[dict[str, str]]:
    return [
        {"id": "audio", "label": "Capture audio", "status": "complete"},
        {"id": "transcript", "label": "Build transcript", "status": "complete"},
        {"id": "reasoning", "label": "Generate assistant response", "status": "complete"},
        {"id": "approval", "label": "Approval review", "status": approval_status},
    ]


def _approval_event_payload(
    pending_approval: dict[str, Any],
    screen_context_enabled: bool = False,
) -> dict[str, Any]:
    action_summary = (
        pending_approval.get("action_summary")
        or "Execute the pending workflow action"
    )
    risk_label = pending_approval.get("risk_level") or "sensitive"
    tool_name = pending_approval.get("tool_name")
    tool_label = f" ({tool_name})" if tool_name else ""
    return {
        "message": action_summary,
        "action": action_summary,
        "reason": (
            f"Backend workflow flagged this {risk_label} tool action"
            f"{tool_label} for explicit approval."
        ),
        "screenContextEnabled": screen_context_enabled,
        "approvalId": pending_approval["approval_id"],
    }


def _ensure_workflow_session_active(
    session_id: str,
    request: Request,
) -> JSONResponse | None:
    session = session_repository.get(session_id)
    if session is None:
        raise StarletteHTTPException(status_code=404)

    if session.state == SessionState.EXPIRED:
        return JSONResponse(
            status_code=409,
            content=create_error(
                code="SESSION_EXPIRED",
                message="This session has expired. Start a new session to continue.",
                correlation_id=get_correlation_id(request),
                retryable=False,
            ).model_dump(),
        )

    if session.state in TERMINAL_AUDIO_STATES:
        return JSONResponse(
            status_code=409,
            content=create_error(
                code="SESSION_NOT_ACTIVE",
                message="This session is no longer active.",
                correlation_id=get_correlation_id(request),
                retryable=False,
            ).model_dump(),
        )

    return None


@app.post("/sessions/{session_id}/workflow")
def start_session_workflow(
    session_id: str,
    request: Request,
    transcript: str = Query(..., min_length=1, max_length=4000),
    screen_context_enabled: bool = Query(default=False),
):

    inactive_response = _ensure_workflow_session_active(session_id, request)
    if inactive_response is not None:
        return inactive_response

    correlation_id = get_correlation_id(request)
    response_payload: dict[str, Any] | None = None
    events_to_record: list[tuple[str, Any]] = []

    with workflow_lock:

        existing = active_workflows.get(session_id)
        if existing is not None:
            existing.executor.check_for_expired_approvals()

        if existing and existing.plan.state.value not in {
            "succeeded", "failed", "cancelled"
        }:
            raise StarletteHTTPException(status_code=409)

        try:
            reasoning = ReasoningGateway().reason(
                session_id,
                correlation_id,
                transcript
            )

            if not reasoning.action_plan:
                response_payload = {
                    "session_id": session_id,
                    "correlation_id": correlation_id,
                    "status": "completed",
                    "requires_user_approval": False
                }
                events_to_record.append(
                    ("workflow", _workflow_steps_payload("complete"))
                )
            else:
                plan = build_workflow_plan(
                    reasoning,
                    session_id,
                    correlation_id
                )

                gateway = WorkflowGateway(plan)
                result = gateway.execute()

                active_workflows[session_id] = gateway

                response_payload = workflow_response(gateway, result)
                pending_approvals = response_payload.get("pending_approvals") or []
                if pending_approvals:
                    events_to_record.append(
                        ("workflow", _workflow_steps_payload("active"))
                    )
                    events_to_record.append(
                        (
                            "approval",
                            _approval_event_payload(
                                pending_approvals[0],
                                screen_context_enabled=screen_context_enabled,
                            ),
                        )
                    )
                elif response_payload.get("status") == "succeeded":
                    events_to_record.append(
                        ("workflow", _workflow_steps_payload("complete"))
                    )

        except (ValueError, KeyError, PermissionError):

            error = create_error(
                code="WORKFLOW_VALIDATION_FAILED",
                message="The workflow action is not permitted.",
                correlation_id=correlation_id,
                retryable=False
            )

            return JSONResponse(
                status_code=400,
                content=error.model_dump()
            )

    if events_to_record:
        with idempotency_lock:
            current_session = session_repository.get(session_id)
            if current_session is not None:
                session_data = current_session.model_dump(mode="json")
                for ev_type, ev_payload in events_to_record:
                    record_event(
                        session_id=session_id,
                        event_type=ev_type,
                        session_data=session_data,
                        payload=ev_payload,
                    )

    return response_payload


@app.get("/sessions/{session_id}/workflow")
def get_session_workflow(session_id: str):

    with workflow_lock:

        gateway = active_workflows.get(session_id)

        if gateway is None:
            raise StarletteHTTPException(status_code=404)

        gateway.executor.check_for_expired_approvals()

        return workflow_response(gateway)


@app.post(
    "/sessions/{session_id}/approvals/{approval_id}/approve"
)
def approve_session_workflow(
    session_id: str,
    approval_id: str,
    request: Request,
):

    inactive_response = _ensure_workflow_session_active(session_id, request)
    if inactive_response is not None:
        return inactive_response

    with workflow_lock:

        gateway = active_workflows.get(session_id)

        if (
            gateway is None
            or session_repository.get(session_id) is None
        ):
            raise StarletteHTTPException(status_code=404)

        gateway.executor.check_for_expired_approvals()

        approval = gateway.pending_approvals().get(approval_id)

        if approval is None:
            raise StarletteHTTPException(status_code=404)

        if approval.status.value != "pending":
            raise StarletteHTTPException(status_code=409)

        result = gateway.approve(approval_id)

        response_payload = workflow_response(gateway, result)

    with idempotency_lock:
        current_session = session_repository.get(session_id)
        if current_session is not None:
            session_data = current_session.model_dump(mode="json")
            record_event(
                session_id=session_id,
                event_type="execution",
                session_data=session_data,
                payload={
                    "message": "Approved action executed.",
                    "approvalId": approval_id,
                },
            )
            record_event(
                session_id=session_id,
                event_type="approval-decision",
                session_data=session_data,
                payload={
                    "decision": "approved",
                    "approvalId": approval_id,
                },
            )
            next_approval_status = (
                "active"
                if response_payload.get("pending_approvals")
                else "complete"
            )
            record_event(
                session_id=session_id,
                event_type="workflow",
                session_data=session_data,
                payload=_workflow_steps_payload(next_approval_status),
            )

    return response_payload


@app.post(
    "/sessions/{session_id}/approvals/{approval_id}/reject"
)
def reject_session_workflow(
    session_id: str,
    approval_id: str,
    request: Request,
):

    inactive_response = _ensure_workflow_session_active(session_id, request)
    if inactive_response is not None:
        return inactive_response

    with workflow_lock:

        gateway = active_workflows.get(session_id)

        if (
            gateway is None
            or session_repository.get(session_id) is None
        ):
            raise StarletteHTTPException(status_code=404)

        gateway.executor.check_for_expired_approvals()

        approval = gateway.pending_approvals().get(approval_id)

        if approval is None:
            raise StarletteHTTPException(status_code=404)

        if approval.status.value != "pending":
            raise StarletteHTTPException(status_code=409)

        result = gateway.reject(approval_id)

        response_payload = workflow_response(gateway, result)

    with idempotency_lock:
        current_session = session_repository.get(session_id)
        if current_session is not None:
            session_data = current_session.model_dump(mode="json")
            record_event(
                session_id=session_id,
                event_type="approval-decision",
                session_data=session_data,
                payload={
                    "decision": "rejected",
                    "approvalId": approval_id,
                },
            )
            record_event(
                session_id=session_id,
                event_type="workflow",
                session_data=session_data,
                payload=_workflow_steps_payload("rejected"),
            )

    return response_payload
# Week 4: OpenAPI request and response examples
from app.openapi_examples import install_openapi_examples

install_openapi_examples(app)