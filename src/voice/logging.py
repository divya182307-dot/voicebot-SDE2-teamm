"""Privacy-preserving redacted logging utilities for Speech-to-Text (Days 25-27).

Ensures that application logs NEVER expose:
1. Raw transcript text or user speech content.
2. Raw audio byte payloads (bytes, bytearray, hex/escaped byte literals).
3. Potential API keys or bearer tokens.

Provides:
- `redact_sensitive_text(message)`: Scrubs transcript fields and audio byte literals from log strings.
- `RedactingLoggingFilter`: A `logging.Filter` that sanitizes `record.msg` and `record.args` in-place
  and tracks redaction telemetry (`redactions_applied`).
- `configure_redacted_logging(logger_name="src.voice")`: Attaches the redacting filter to package loggers.
"""

from __future__ import annotations

import logging
import re
from typing import Any, Tuple, Union


# Patterns matching sensitive payloads in log strings
_BYTES_LITERAL_RE = re.compile(r"b(['\"])(?:\\x[0-9a-fA-F]{2}|\\.|(?!\1).){4,}\1")
_BYTEARRAY_RE = re.compile(r"bytearray\(b(['\"]).*?\1\)")
_TRANSCRIPT_KV_RE = re.compile(
    r"(?i)\b(text|transcript|final_text|interim_text|hypothesis|utterance|script)\s*([=:])\s*(['\"])(.*?)\3"
)
_AUDIO_KV_RE = re.compile(
    r"(?i)\b(audio|audio_data|audio_bytes|pcm|chunk|payload|data)\s*([=:])\s*(b['\"].*?['\"]|bytearray\(.*?\)|<[0-9]+ bytes>)"
)
_API_KEY_RE = re.compile(
    r"(?i)\b(api_key|apikey|authorization|bearer|token|secret)\s*([=:])\s*(['\"]?)([A-Za-z0-9_\-\.]{8,})\3"
)


def redact_value(val: Any) -> Any:
    """Redact a single log argument if it is raw audio bytes or sensitive text."""
    if isinstance(val, (bytes, bytearray, memoryview)):
        return f"[REDACTED_AUDIO_BYTES: {len(val)} bytes]"
    if isinstance(val, str):
        return redact_sensitive_text(val)
    if isinstance(val, dict):
        redacted_dict = {}
        for k, v in val.items():
            k_lower = str(k).lower()
            if k_lower in ("text", "transcript", "final_text", "interim_text", "hypothesis", "utterance", "script"):
                redacted_dict[k] = "[REDACTED_TEXT]"
            elif k_lower in ("data", "audio", "audio_data", "audio_bytes", "pcm", "chunk", "payload") and isinstance(
                v, (bytes, bytearray, str)
            ):
                redacted_dict[k] = f"[REDACTED_AUDIO: {len(v)}]"
            elif k_lower in ("api_key", "apikey", "token", "secret", "authorization"):
                redacted_dict[k] = "[REDACTED_SECRET]"
            else:
                redacted_dict[k] = redact_value(v)
        return redacted_dict
    return val


def redact_sensitive_text(message: str) -> str:
    """Scrub raw audio byte literals, transcript text fields, and secrets from a string."""
    if not message:
        return message

    out = _AUDIO_KV_RE.sub(lambda m: f"{m.group(1)}{m.group(2)}[REDACTED_AUDIO]", message)
    out = _TRANSCRIPT_KV_RE.sub(lambda m: f"{m.group(1)}{m.group(2)}{m.group(3)}[REDACTED_TEXT]{m.group(3)}", out)
    out = _BYTEARRAY_RE.sub("[REDACTED_AUDIO_BYTES]", out)
    out = _BYTES_LITERAL_RE.sub("[REDACTED_AUDIO_BYTES]", out)
    out = _API_KEY_RE.sub(lambda m: f"{m.group(1)}{m.group(2)}{m.group(3)}[REDACTED_SECRET]{m.group(3)}", out)
    return out


class RedactingLoggingFilter(logging.Filter):
    """Logging filter that scrubs transcript text, audio payloads, and secrets from all records."""

    def __init__(self, name: str = "") -> None:
        super().__init__(name)
        self.records_inspected: int = 0
        self.redactions_applied: int = 0

    def filter(self, record: logging.LogRecord) -> bool:
        self.records_inspected += 1

        # Sanitize record.msg if string
        if isinstance(record.msg, str):
            sanitized_msg = redact_sensitive_text(record.msg)
            if sanitized_msg != record.msg:
                self.redactions_applied += 1
                record.msg = sanitized_msg

        # Sanitize record.args (tuple or dict)
        if record.args:
            if isinstance(record.args, dict):
                redacted_dict = redact_value(record.args)
                if redacted_dict != record.args:
                    self.redactions_applied += 1
                    record.args = redacted_dict
            elif isinstance(record.args, tuple):
                new_tuple_list = []
                changed = False
                for arg in record.args:
                    rv = redact_value(arg)
                    if rv != arg:
                        changed = True
                    new_tuple_list.append(rv)
                if changed:
                    self.redactions_applied += 1
                    record.args = tuple(new_tuple_list)

        return True


def configure_redacted_logging(
    logger_name: str = "src.voice",
    level: int = logging.INFO,
) -> RedactingLoggingFilter:
    """Attach a RedactingLoggingFilter to the target logger (idempotent).

    Returns:
        The active RedactingLoggingFilter instance attached to the logger.
    """
    target_logger = logging.getLogger(logger_name)
    for existing_filter in target_logger.filters:
        if isinstance(existing_filter, RedactingLoggingFilter):
            return existing_filter

    redacting_filter = RedactingLoggingFilter()
    target_logger.addFilter(redacting_filter)
    if target_logger.level == logging.NOTSET:
        target_logger.setLevel(level)
    return redacting_filter
