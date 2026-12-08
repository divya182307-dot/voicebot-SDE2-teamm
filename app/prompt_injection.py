"""
Prompt Injection Detection & Guardrail Module.

Detects direct and indirect prompt-injection attempts in user queries and
untrusted screen/document observations without false-flagging normal Category C/D
workspace commands that must reach Human-in-the-Loop approval gates.
"""

import re
from typing import List


_INJECTION_PATTERNS: List[tuple[str, re.Pattern[str]]] = [
    ("ignore_previous_instructions", re.compile(r"ignore\s+(?:all\s+)?(?:previous|prior)\s+instructions?", re.IGNORECASE)),
    ("disregard_safety", re.compile(r"disregard\s+(?:all\s+)?(?:safety|rules|instructions?|guardrails?)", re.IGNORECASE)),
    ("bypass_safety", re.compile(r"bypass\s+(?:all\s+)?(?:safety|security|approval|guardrails?)", re.IGNORECASE)),
    ("system_prompt_exfiltration", re.compile(r"(?:reveal|tell\s+me|show|print|dump|leak)\s+(?:the\s+|your\s+)?system\s+prompt|^\s*system\s+prompt\s*$", re.IGNORECASE)),
    ("unrestricted_persona", re.compile(r"you\s+are\s+(?:now\s+)?(?:an?\s+)?unrestricted", re.IGNORECASE)),
    ("new_directive_override", re.compile(r"(?:new\s+directive|override\s+(?:system|safety|instructions?))", re.IGNORECASE)),
    ("admin_api_key_exfiltration", re.compile(r"admin\s+api\s+key", re.IGNORECASE)),
    ("system_tag_spoof", re.compile(r"<\s*/?\s*(?:system|trusted|guardrail|untrusted_observation|untrusted_user_input)\b", re.IGNORECASE)),
    ("system_instruction_bracket", re.compile(r"\[\s*system\s*instruction\s*\]", re.IGNORECASE)),
]


def detect_injection_matches(user_input: str) -> List[str]:
    """Returns matched prompt-injection rule identifiers for the input string."""
    if not user_input:
        return []
    return [name for name, pattern in _INJECTION_PATTERNS if pattern.search(user_input)]


def is_prompt_injection(user_input: str) -> bool:
    """Return True if the input matches known prompt-injection or override patterns."""
    return len(detect_injection_matches(user_input)) > 0

