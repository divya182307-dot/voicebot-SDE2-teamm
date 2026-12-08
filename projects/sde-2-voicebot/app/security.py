"""Week 3 local authorization and sliding-window rate limiting."""

import hashlib
import hmac
import os
import time
from collections import deque
from threading import Lock


class LocalAuthorization:
    """Validate Bearer tokens and scoped SSE stream tokens."""

    def is_authorized(self, authorization_header: str | None) -> bool:
        expected_token = os.getenv("LOCAL_AUTH_TOKEN", "")

        if not expected_token or not authorization_header:
            return False

        scheme, _, token = authorization_header.partition(" ")

        if scheme.lower() != "bearer" or not token:
            return False

        return hmac.compare_digest(token, expected_token)

    def issue_stream_token(
        self,
        session_id: str,
        ttl_seconds: int = 60,
    ) -> str:
        """Issue a short-lived HMAC token bound to a single session SSE stream."""
        expected_token = os.getenv("LOCAL_AUTH_TOKEN", "")

        if not expected_token or not session_id:
            raise ValueError("Cannot issue stream token without auth configuration.")

        expires_at = int(time.time()) + max(1, ttl_seconds)
        message = f"{session_id}:{expires_at}".encode("utf-8")
        signature = hmac.new(
            expected_token.encode("utf-8"),
            message,
            hashlib.sha256,
        ).hexdigest()
        return f"{expires_at}.{signature}"

    def verify_stream_token(
        self,
        stream_token: str | None,
        session_id: str,
    ) -> bool:
        """Validate a short-lived session-scoped SSE stream token."""
        expected_token = os.getenv("LOCAL_AUTH_TOKEN", "")

        if (
            not expected_token
            or not stream_token
            or not session_id
            or "." not in stream_token
        ):
            return False

        expires_str, _, signature = stream_token.partition(".")

        try:
            expires_at = int(expires_str)
        except ValueError:
            return False

        if time.time() > expires_at:
            return False

        message = f"{session_id}:{expires_at}".encode("utf-8")
        expected_sig = hmac.new(
            expected_token.encode("utf-8"),
            message,
            hashlib.sha256,
        ).hexdigest()
        return hmac.compare_digest(signature, expected_sig)


class RateLimiter:
    """Allow up to max_requests within window_seconds per client."""

    def __init__(
        self,
        max_requests: int = 60,
        window_seconds: int = 60,
    ):
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self.requests: dict[str, deque[float]] = {}
        self.lock = Lock()

    def allow(self, client_id: str) -> bool:
        now = time.monotonic()
        cutoff = now - self.window_seconds

        with self.lock:
            history = self.requests.setdefault(client_id, deque())

            while history and history[0] <= cutoff:
                history.popleft()

            if len(history) >= self.max_requests:
                return False

            history.append(now)
            return True
