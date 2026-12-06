
import json

from fastapi.openapi.utils import get_openapi

from app.errors import create_error
from app.sessions import Session


SESSION_ID = "demo-session-001"
CORRELATION_ID = "demo-correlation-001"

SESSION_EXAMPLE = Session(
    id=SESSION_ID,
    created_at="2026-01-01T10:00:00Z",
    updated_at="2026-01-01T10:00:00Z",
    expires_at="2026-01-01T10:30:00Z",
).model_dump(mode="json")

ACTIVE_SESSION = {
    **SESSION_EXAMPLE,
    "state": "active",
}

ERROR_EXAMPLE = create_error(
    code="INVALID_REQUEST",
    message="The request contains invalid data.",
    correlation_id=CORRELATION_ID,
).model_dump()

EVENT_EXAMPLE = {
    "event_id": 1,
    "session_id": SESSION_ID,
    "event_type": "start",
    "timestamp": "2026-01-01T10:00:00+00:00",
    "session": ACTIVE_SESSION,
}

WORKFLOW_EXAMPLE = {
    "session_id": SESSION_ID,
    "correlation_id": CORRELATION_ID,
    "plan_id": "demo-plan-001",
    "status": "succeeded",
    "pending_approvals": [],
    "result": None,
}

AUDIO_EXAMPLE = {
    "mode": "mock",
    "session_id": SESSION_ID,
    "correlation_id": CORRELATION_ID,
    "status": "finalized",
    "transcript": "Example transcript",
    "interim_text": "",
    "messages": [],
    "events_emitted": 0,
}

MODULE_HEALTH_EXAMPLE = {
    "status": "healthy",
    "check_type": "import_availability",
    "modules": {
        "backend": {"status": "healthy"},
        "audio": {"status": "available"},
        "transcription": {"status": "available"},
        "reasoning": {"status": "available"},
        "workflow": {"status": "available"},
    },
}

SSE_EXAMPLE = (
    "id: 1\n"
    "event: start\n"
    f"data: {json.dumps(EVENT_EXAMPLE)}\n\n"
)

RESPONSE_EXAMPLES = {
    ("get", "/"): {
        "project": "SDE 2 Voicebot Backend",
        "status": "running",
        "mode": "mock",
        "documentation": "/docs",
    },

    ("get", "/health"): {
        "status": "healthy",
    },

    ("get", "/ready"): {
        "status": "ready",
        "mode": "mock",
    },

    ("post", "/sessions"): {
        "mode": "mock",
        "session": SESSION_EXAMPLE,
    },

    ("get", "/sessions/{session_id}"):
        SESSION_EXAMPLE,

    ("post", "/sessions/{session_id}/stream-token"): {
        "stream_token": "example-token-not-valid",
        "expires_in": 60,
    },

    ("post", "/sessions/{session_id}/events"): {
        "mode": "mock",
        "event_type": "start",
        "event_id": 1,
        "event": {
            "id": 1,
            "type": "start",
            "payload": None,
        },
        "session": ACTIVE_SESSION,
    },

    ("get", "/sessions/{session_id}/events"): {
        "session_id": SESSION_ID,
        "count": 1,
        "events": [EVENT_EXAMPLE],
    },

    ("get", "/sessions/{session_id}/events/stream"):
        SSE_EXAMPLE,

    ("post", "/sessions/{session_id}/audio"):
        AUDIO_EXAMPLE,

    ("post", "/sessions/{session_id}/audio/finalize"):
        AUDIO_EXAMPLE,

    ("get", "/health/modules"):
        MODULE_HEALTH_EXAMPLE,

    ("post", "/sessions/{session_id}/run"): {
        "session_id": SESSION_ID,
        "correlation_id": CORRELATION_ID,
        "status": "completed",
        "audio_chunks": 1,
        "transcript": "Example transcript",
        "reasoning": {},
        "workflow": None,
        "requires_user_approval": False,
    },

    ("post", "/sessions/{session_id}/workflow"): {
        "session_id": SESSION_ID,
        "correlation_id": CORRELATION_ID,
        "status": "completed",
        "requires_user_approval": False,
    },

    ("get", "/sessions/{session_id}/workflow"):
        WORKFLOW_EXAMPLE,

    (
        "post",
        "/sessions/{session_id}/approvals/{approval_id}/approve",
    ): WORKFLOW_EXAMPLE,

    (
        "post",
        "/sessions/{session_id}/approvals/{approval_id}/reject",
    ): {
        **WORKFLOW_EXAMPLE,
        "status": "cancelled",
    },
}

PARAMETER_EXAMPLES = {
    "session_id": SESSION_ID,
    "approval_id": "demo-approval-001",
    "transcript": "Example transcript",
    "sample_rate": 16000,
    "channels": 1,
    "finalize": True,
    "max_events": 3,
    "timeout_seconds": 5,
    "screen_context_enabled": False,
    "stream_token": "example-token-not-valid",
    "last-event-id": "1",
    "idempotency-key": "demo-command-001",
}


def install_openapi_examples(app):

    def custom_openapi():

        if app.openapi_schema:
            return app.openapi_schema

        schema = get_openapi(
            title=app.title,
            version=app.version,
            description=app.description,
            routes=app.routes,
        )

        for path, operations in schema["paths"].items():

            for method, operation in operations.items():

                if method not in {
                    "get", "post", "put",
                    "patch", "delete"
                }:
                    continue

                # Add path, query and header examples.
                for parameter in operation.get(
                    "parameters", []
                ):
                    name = parameter["name"].lower()

                    if name in PARAMETER_EXAMPLES:
                        parameter["example"] = (
                            PARAMETER_EXAMPLES[name]
                        )

                    elif "default" in parameter.get(
                        "schema", {}
                    ):
                        parameter["example"] = (
                            parameter["schema"]["default"]
                        )

                # Add JSON event request example.
                if (
                    method == "post"
                    and path.endswith("/events")
                ):
                    content = operation.setdefault(
                        "requestBody", {}
                    ).setdefault("content", {})

                    content.setdefault(
                        "application/json", {}
                    )["example"] = {
                        "event_type": "start"
                    }

                # Document binary audio requests.
                if (
                    method == "post"
                    and path.endswith("/audio")
                ):
                    operation["requestBody"] = {
                        "required": False,
                        "description": (
                            "Upload 16-bit PCM audio bytes. "
                            "An empty body is supported when "
                            "finalizing an existing audio stream."
                        ),
                        "content": {
                            "application/octet-stream": {
                                "schema": {
                                    "type": "string",
                                    "format": "binary",
                                }
                            }
                        },
                    }

                # Explain requests that require no body.
                if (
                    "requestBody" not in operation
                    and not operation.get("parameters")
                ):
                    existing_description = operation.get(
                        "description", ""
                    )

                    operation["description"] = (
                        existing_description
                        + "\n\nExample request: "
                        + method.upper()
                        + " "
                        + path
                        + " (no request body required)."
                    ).strip()

                # Add successful response examples.
                example = RESPONSE_EXAMPLES.get(
                    (method, path)
                )

                if example is not None:

                    response = operation.setdefault(
                        "responses", {}
                    ).setdefault(
                        "200",
                        {"description": "Successful response"}
                    )

                    if path.endswith("/events/stream"):
                        response["content"] = {
                            "text/event-stream": {
                                "schema": {
                                    "type": "string"
                                },
                                "example": example,
                            }
                        }

                    else:
                        response.setdefault(
                            "content", {}
                        ).setdefault(
                            "application/json", {}
                        )["example"] = example

                # Add typed validation-error examples.
                if "422" in operation.get(
                    "responses", {}
                ):
                    operation["responses"]["422"] = {
                        "description": "Invalid request",
                        "content": {
                            "application/json": {
                                "example": ERROR_EXAMPLE
                            }
                        },
                    }

        app.openapi_schema = schema

        return app.openapi_schema

    app.openapi = custom_openapi
