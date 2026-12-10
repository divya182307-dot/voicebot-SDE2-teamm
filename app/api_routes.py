import asyncio
import json
import logging
from datetime import datetime, timezone
from threading import Lock
from typing import Literal

from fastapi import APIRouter, Header, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.repository import session_repository
from app.sessions import SessionState

router = APIRouter()
logger = logging.getLogger("voicebot.sessions")

idempotency_store = {}
event_history = {}
event_subscribers = {}
idempotency_lock = Lock()


class JSONFormatter(logging.Formatter):
    def format(self, record):
        log_data = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
            "correlation_id": getattr(record, "correlation_id", None),
        }
        return json.dumps(log_data)


def correlation_id(request: Request) -> str:
    return getattr(request.state, "correlation_id", "unknown")


def session_data(session):
    return session.model_dump(mode="json")


def record_event(session_id, event_type, session):
    events = event_history.setdefault(session_id, [])
    event_record = {
        "event_id": len(events) + 1,
        "session_id": session_id,
        "event_type": event_type,
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "session": session_data(session),
    }
    events.append(event_record)

    for loop, queue in list(event_subscribers.get(session_id, [])):
        loop.call_soon_threadsafe(queue.put_nowait, event_record)

    return event_record


class MockEvent(BaseModel):
    event_type: Literal[
        "start", "pause", "resume", "stop",
        "complete", "fail", "expire"
    ]


EVENT_TRANSITIONS = {
    "start": SessionState.ACTIVE,
    "pause": SessionState.PAUSED,
    "resume": SessionState.ACTIVE,
    "stop": SessionState.STOPPING,
    "complete": SessionState.COMPLETED,
    "fail": SessionState.FAILED,
    "expire": SessionState.EXPIRED,
}


@router.get("/health")
def health():
    return {"status": "healthy"}


@router.get("/ready")
def ready():
    from app.config import settings
    return {"status": "ready", "mode": settings.app_mode}


@router.post("/sessions")
def create_session(request: Request):
    session = session_repository.create()
    event_history[session.id] = []
    logger.info(
        "Session created",
        extra={"correlation_id": correlation_id(request),
               "session_id": session.id},
    )
    return {"mode": "mock", "session": session_data(session)}


@router.get("/sessions/{session_id}")
def get_session(session_id: str):
    session = session_repository.get(session_id)
    if session is None:
        raise StarletteHTTPException(status_code=404, detail="Session not found")
    return session_data(session)


@router.post("/sessions/{session_id}/events")
def post_event(
    session_id: str,
    payload: MockEvent,
    request: Request,
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
):
    with idempotency_lock:
        session = session_repository.get(session_id)
        if session is None:
            raise StarletteHTTPException(status_code=404, detail="Session not found")

        cache_key = (session_id, idempotency_key) if idempotency_key else None
        if cache_key:
            cached = idempotency_store.get(cache_key)
            if cached is not None:
                old_event, old_response = cached
                if old_event != payload.event_type:
                    raise StarletteHTTPException(
                        status_code=409,
                        detail="Idempotency key reused for a different event",
                    )
                return old_response

        new_state = EVENT_TRANSITIONS[payload.event_type]
        session_repository.update_state(session_id, new_state)
        session = session_repository.get(session_id)
        event_record = record_event(session_id, payload.event_type, session)

        response = {
            "event": event_record,
            "session": session_data(session),
        }
        if cache_key:
            idempotency_store[cache_key] = (payload.event_type, response)

        logger.info(
            "Session event recorded",
            extra={"correlation_id": correlation_id(request),
                   "session_id": session_id},
        )
        return response


@router.get("/sessions/{session_id}/events")
def get_events(session_id: str):
    if session_repository.get(session_id) is None:
        raise StarletteHTTPException(status_code=404, detail="Session not found")
    events = event_history.get(session_id, [])
    return {"count": len(events), "events": events}


@router.get("/sessions/{session_id}/events/stream")
async def stream_events(
    session_id: str,
    request: Request,
    max_events: int | None = Query(default=None, ge=1),
    timeout: float | None = Query(default=None, gt=0, le=300),
    last_event_id: int = Query(default=0, ge=0),
    last_event_header: int | None = Header(default=None, alias="Last-Event-ID", ge=0),
):
    if session_repository.get(session_id) is None:
        raise StarletteHTTPException(status_code=404, detail="Session not found")

    replay_cursor = (
        last_event_header if last_event_header is not None else last_event_id
    )

    with idempotency_lock:
        latest_event_id = len(event_history.get(session_id, []))

    if replay_cursor > latest_event_id:
        raise StarletteHTTPException(
            status_code=400, detail="Invalid event cursor"
        )

    loop = asyncio.get_running_loop()
    queue = asyncio.Queue()
    effective_timeout = timeout

    if max_events is not None and timeout is None:
        effective_timeout = 5.0

    async def event_generator():
        sent_events = 0
        subscriber = (loop, queue)
        deadline = (
            loop.time() + effective_timeout
            if effective_timeout is not None else None
        )

        # Snapshot history and register atomically with event publishing.
        with idempotency_lock:
            events = [
                event
                for event in event_history.get(session_id, [])
                if event["event_id"] > replay_cursor
            ]
            event_subscribers.setdefault(session_id, []).append(subscriber)

        try:
            for event_record in events:
                if deadline is not None and loop.time() >= deadline:
                    return

                yield (
                    f"id: {event_record['event_id']}\n"
                    f"event: {event_record['event_type']}\n"
                    f"data: {json.dumps(event_record)}\n\n"
                )
                sent_events += 1

                if max_events is not None and sent_events >= max_events:
                    return

            while not await request.is_disconnected():
                wait_time = 15.0

                if deadline is not None:
                    remaining = deadline - loop.time()
                    if remaining <= 0:
                        return
                    wait_time = min(wait_time, remaining)

                try:
                    event_record = await asyncio.wait_for(
                        queue.get(), timeout=wait_time
                    )
                    yield (
                        f"id: {event_record['event_id']}\n"
                        f"event: {event_record['event_type']}\n"
                        f"data: {json.dumps(event_record)}\n\n"
                    )
                    sent_events += 1

                    if max_events is not None and sent_events >= max_events:
                        return

                except asyncio.TimeoutError:
                    if deadline is not None and loop.time() >= deadline:
                        return
                    yield ": keep-alive\n\n"

        finally:
            with idempotency_lock:
                subscribers = event_subscribers.get(session_id)
                if subscribers is not None:
                    if subscriber in subscribers:
                        subscribers.remove(subscriber)
                    if not subscribers:
                        event_subscribers.pop(session_id, None)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )
