"""
Dedicated Test Suite for:
1. Privacy Defaults (Opt-In Enforcement & Zero Unconsented Leakage)
2. Redaction (PII, API Keys, Emails, Credit Cards & Passwords Across Vision, Observations, Reasoning)
3. Consent Revocation (Immediate Buffer/Cache/Token Purge & Post-Revocation Capture Blocking)
4. Latency Instrumentation (Shared LatencyTracker Across Engine, Context Builder, Observations & LLM Adapter)

Compatible with both pytest and standalone tests/run_tests.py.
"""

from datetime import datetime, timezone
import time

from app.context.builder import BoundedContextBuilder, BoundedContextConfig
from app.llm.client_adapter import LLMClientAdapter, MockDeterministicLLMProvider
from app.main import get_metrics, run_reasoning
from app.observations.manager import ObservationManager
from app.observations.models import ConsentStatus
from app.reasoning.mock_engine import DeterministicMockReasoningEngine
from app.reasoning.telemetry import LatencyTracker
from app.schemas.common import CaptureMode, ContextType, InputModality, SourceType
from app.schemas.context import ContextItem, ScreenContext, SourceReference
from app.schemas.reasoning import ReasoningRequest
from app.vision.capture_adapter import (
    CaptureNotAuthorizedException,
    ConsentWithdrawnException,
    OptInCaptureAdapter,
)
from app.vision.synthetic_frames import (
    ScreenCaptureDisabledException,
    ScreenCaptureManager,
    SyntheticScenario,
)
from app.vision.vision_adapter import DeterministicVisionAdapter, RuleBasedSensitiveDataScanner


FIXED_TS = datetime(2026, 12, 1, 9, 30, 0, tzinfo=timezone.utc)


def _expect_raises(exc_type, fn):
    try:
        fn()
    except exc_type as exc:
        return exc
    raise AssertionError(f"Expected {exc_type.__name__} to be raised.")


# =============================================================================
# 1. PRIVACY TESTS (DEFAULT-DENY / OPT-IN ENFORCEMENT)
# =============================================================================

def test_privacy_capture_disabled_by_default_across_managers():
    """ScreenCaptureManager, OptInCaptureAdapter, and ObservationManager must deny capture by default."""
    cap_mgr = ScreenCaptureManager()
    assert cap_mgr.is_capture_enabled is False
    _expect_raises(ScreenCaptureDisabledException, lambda: cap_mgr.capture_frame(SyntheticScenario.CODE_EDITOR_ERROR))

    placeholder = cap_mgr.capture_frame(SyntheticScenario.CODE_EDITOR_ERROR, allow_fallback_when_disabled=True)
    assert placeholder.application_name is None
    assert placeholder.image_base64 is None
    assert "DISABLED" in (placeholder.ocr_text or "")

    adapter = OptInCaptureAdapter()
    assert adapter.is_opted_in is False
    _expect_raises(CaptureNotAuthorizedException, lambda: adapter.capture())

    obs_mgr = ObservationManager(mock_mode=True)
    assert obs_mgr.consent_status == ConsentStatus.OPTED_OUT
    assert obs_mgr.is_consent_active is False
    frame = ScreenContext(
        capture_id="cap-priv-default",
        timestamp=FIXED_TS,
        width=1280,
        height=720,
        ocr_text="secret workspace text",
    )
    _expect_raises(CaptureNotAuthorizedException, lambda: obs_mgr.ingest_screen_frame(frame, reference_time=FIXED_TS))
    assert obs_mgr.get_metrics()["active_observations_count"] == 0


def test_privacy_scoped_session_auto_revokes_and_does_not_persist():
    """authorized_session() must auto-revoke on exit even if an error occurs inside the block."""
    adapter = OptInCaptureAdapter()
    try:
        with adapter.authorized_session("scoped-token"):
            assert adapter.is_opted_in is True
            frame = adapter.capture(scenario=SyntheticScenario.FILE_EXPLORER)
            assert frame is not None
            raise RuntimeError("simulated downstream error")
    except RuntimeError:
        pass

    assert adapter.is_opted_in is False
    _expect_raises(CaptureNotAuthorizedException, lambda: adapter.capture())


# =============================================================================
# 2. REDACTION TESTS (PII, API KEYS, CREDENTIALS & CARDS)
# =============================================================================

def test_redaction_scanner_masks_all_sensitive_categories_and_preserves_benign_text():
    """RuleBasedSensitiveDataScanner detects and masks secrets without corrupting normal code."""
    raw = (
        "api_key = 'sk-proj-9876543210abcdef' "
        "bearer = tok_live_1122334455 "
        "password: MySecretPassword123 "
        "contact=alice.dev@example.org "
        "card=4111-2222-3333-4444"
    )
    has_pii, categories = RuleBasedSensitiveDataScanner.scan(raw)
    assert has_pii is True
    assert "api_key" in categories
    assert "password_assignment" in categories
    assert "email_address" in categories
    assert "credit_card" in categories

    redacted = RuleBasedSensitiveDataScanner.redact(raw)
    for secret in ("sk-proj-9876543210abcdef", "tok_live_1122334455", "MySecretPassword123", "alice.dev@example.org", "4111-2222-3333-4444"):
        assert secret not in redacted
    assert "[REDACTED_API_KEY]" in redacted
    assert "[REDACTED_PASSWORD_ASSIGNMENT]" in redacted
    assert "[REDACTED_EMAIL_ADDRESS]" in redacted
    assert "[REDACTED_CREDIT_CARD]" in redacted

    benign = "def calculate_average(items): return sum(items) / len(items)"
    clean_has_pii, clean_cats = RuleBasedSensitiveDataScanner.scan(benign)
    assert clean_has_pii is False
    assert clean_cats == []


def test_redaction_in_vision_observation_manager_and_reasoning_engine():
    """Sensitive data is redacted across DeterministicVisionAdapter, ObservationManager, and ReasoningEngine."""
    vision = DeterministicVisionAdapter()
    raw_frame = ScreenContext(
        capture_id="cap-secret-01",
        timestamp=FIXED_TS,
        capture_mode=CaptureMode.ACTIVE_WINDOW,
        application_name="Browser",
        window_title="Credentials",
        width=1920,
        height=1080,
        ocr_text="access_token = 'secret_tok_99887766' user=bob@company.io",
        visual_elements_summary="Showing user=bob@company.io profile card 4532-0192-8831-1122",
    )

    ocr_res = vision.extract_text(raw_frame)
    assert ocr_res.contains_sensitive_data is True
    assert "api_key" in ocr_res.detected_pii_categories
    assert "email_address" in ocr_res.detected_pii_categories

    mgr = ObservationManager(mock_mode=True)
    mgr.opt_in("consent-redact")
    obs = mgr.ingest_screen_frame(raw_frame, reference_time=FIXED_TS)
    assert "secret_tok_99887766" not in obs.content
    assert "bob@company.io" not in obs.content
    assert "bob@company.io" not in obs.summary
    assert "4532-0192-8831-1122" not in obs.summary
    assert obs.metadata["redacted"] is True
    assert obs.metadata["contains_sensitive_data"] is True
    assert mgr.get_metrics()["redacted_observations_count"] == 1

    # ContextItem ingestion also redacts secrets before storage
    ctx_item = ContextItem(
        item_id="ctx-secret-item",
        context_type=ContextType.TERMINAL_OUTPUT,
        title="Env Dump",
        content="ZeroDivisionError with password=topsecret_pass_99 and api_key=sk-abc123456789",
        source=SourceReference(source_id="src-term-1", source_type=SourceType.TERMINAL),
        timestamp=FIXED_TS,
    )
    obs_item = mgr.ingest_context_item(ctx_item)
    assert "topsecret_pass_99" not in obs_item.content
    assert "sk-abc123456789" not in obs_item.content
    assert obs_item.metadata["redacted"] is True

    # Reasoning engine redacts sensitive OCR in UC-01 response
    engine = DeterministicMockReasoningEngine(fixed_timestamp=FIXED_TS)
    res = engine.reason(
        ReasoningRequest(
            request_id="req-redact-uc01",
            session_id="sess-redact",
            user_query="What am I looking at?",
            modality=InputModality.MULTIMODAL,
            screen_context=raw_frame,
        )
    )
    assert "secret_tok_99887766" not in res.response_text
    assert "bob@company.io" not in res.response_text
    assert "[REDACTED_" in res.response_text


# =============================================================================
# 3. CONSENT REVOCATION TESTS (IMMEDIATE PURGE & BLOCKING)
# =============================================================================

def test_consent_revocation_purges_all_buffers_and_prevents_replay():
    """Withdrawing consent purges buffers, revokes tokens, blocks capture, and preserves erasure on re-opt-in."""
    adapter = OptInCaptureAdapter()
    adapter.opt_in("tok-1")
    assert adapter.capture(scenario=SyntheticScenario.CODE_EDITOR_ERROR) is not None
    assert adapter.get_metrics()["active_samples_in_window"] == 1

    adapter.withdraw_consent()
    assert adapter.is_opted_in is False
    assert adapter.get_metrics()["active_samples_in_window"] == 0
    _expect_raises(ConsentWithdrawnException, lambda: adapter.capture())

    # Also verify opt_out alias triggers ConsentWithdrawnException
    adapter.opt_in("tok-2")
    adapter.opt_out()
    _expect_raises(ConsentWithdrawnException, lambda: adapter.capture())

    # ObservationManager full lifecycle
    mgr = ObservationManager(mock_mode=True)
    mgr.opt_in("obs-tok-1")
    f1 = ScreenContext(
        capture_id="cap-rev-1",
        timestamp=FIXED_TS,
        application_name="VS Code",
        window_title="main.py",
        width=1920,
        height=1080,
        ocr_text="ZeroDivisionError: division by zero",
    )
    mgr.ingest_screen_frame(f1, reference_time=FIXED_TS)
    assert mgr.get_metrics()["active_observations_count"] == 1
    assert mgr.get_metrics()["cached_frames_count"] == 1

    mgr.withdraw_consent()
    assert mgr.consent_status == ConsentStatus.CONSENT_WITHDRAWN
    assert mgr.is_consent_active is False
    assert mgr.get_metrics()["active_observations_count"] == 0
    assert mgr.get_metrics()["cached_frames_count"] == 0
    assert mgr.get_metrics()["consent_withdrawals_count"] == 1

    # Grounded answer after consent revocation returns no evidence
    ans = mgr.generate_grounded_answer("Why is this failing?")
    assert ans.has_evidence is False
    assert ans.evidence_observations == []
    assert ans.sources_cited == []

    # Re-ingestion blocked until explicit re-opt-in
    _expect_raises(ConsentWithdrawnException, lambda: mgr.ingest_screen_frame(f1, reference_time=FIXED_TS))

    # Re-opt-in starts clean; old purged frame is not treated as duplicate
    mgr.opt_in("obs-tok-2")
    assert mgr.is_consent_active is True
    assert mgr.get_metrics()["active_observations_count"] == 0
    obs_after = mgr.ingest_screen_frame(f1, reference_time=FIXED_TS)
    assert obs_after.is_duplicate is False


# =============================================================================
# 4. LATENCY INSTRUMENTATION TESTS (TRACKER + END-TO-END PIPELINE)
# =============================================================================

def test_latency_tracker_histogram_and_context_manager():
    """LatencyTracker records samples accurately and computes min/mean/p50/p95/p99/max."""
    tracker = LatencyTracker(max_samples_per_op=100)
    for ms in [1.0, 2.0, 3.0, 4.0, 10.0]:
        tracker.record("op_a", ms)

    summary = tracker.get_summary("op_a")
    assert summary["count"] == 5
    assert summary["last_ms"] == 10.0
    assert summary["min_ms"] == 1.0
    assert summary["max_ms"] == 10.0
    assert summary["mean_ms"] == 4.0
    assert summary["p50_ms"] == 3.0
    assert summary["p95_ms"] == 10.0
    assert summary["p99_ms"] == 10.0

    with tracker.measure("op_timed"):
        time.sleep(0.002)

    timed_summary = tracker.get_summary("op_timed")
    assert timed_summary["count"] == 1
    assert timed_summary["last_ms"] > 0.0

    tracker.reset()
    assert tracker.get_summary("op_a")["count"] == 0


def test_latency_instrumentation_across_reasoning_pipeline_and_api():
    """All core reasoning components record latency metrics while preserving engine determinism."""
    # 1. Reasoning engine
    engine = DeterministicMockReasoningEngine(fixed_timestamp=FIXED_TS)
    req = ReasoningRequest(
        request_id="req-lat-pipe",
        session_id="sess-lat-pipe",
        user_query="Why is this failing?",
        modality=InputModality.TEXT,
    )
    r1 = engine.reason(req)
    r2 = engine.reason(req)
    assert r1.processing_time_ms == r2.processing_time_ms  # Deterministic field preserved
    eng_lat = engine.get_latency_metrics()
    assert eng_lat["count"] == 2
    assert eng_lat["mean_ms"] >= 0.0
    assert eng_lat["p95_ms"] >= eng_lat["p50_ms"]

    # 2. BoundedContextBuilder
    builder = BoundedContextBuilder(BoundedContextConfig(token_budget=512))
    builder.add_item(
        ContextItem(
            item_id="lat-ctx-1",
            context_type=ContextType.CODE_SNIPPET,
            title="calc.py",
            content="return a / b",
            timestamp=FIXED_TS,
        )
    )
    builder.build(query="divide", now=FIXED_TS)
    b_lat = builder.get_latency_metrics()
    assert b_lat["count"] == 1
    assert b_lat["last_ms"] >= 0.0

    # 3. LLMClientAdapter
    provider = MockDeterministicLLMProvider(default_response='{"ok": true}')
    llm = LLMClientAdapter(provider=provider)
    llm.generate("hello")
    llm_metrics = llm.get_metrics()
    assert llm_metrics["latency_ms"]["generate"]["count"] == 1
    assert llm_metrics["latency_ms"]["generate"]["last_ms"] >= 0.0

    # 4. ObservationManager
    mgr = ObservationManager(mock_mode=True)
    mgr.opt_in()
    frame = ScreenContext(
        capture_id="cap-lat-pipe",
        timestamp=FIXED_TS,
        width=1280,
        height=720,
        ocr_text="ZeroDivisionError",
    )
    obs = mgr.ingest_screen_frame(frame, reference_time=FIXED_TS)
    mgr.generate_grounded_answer("Why is this failing?")
    mgr.quarantine_observation_for_prompt(obs)
    obs_lat = mgr.get_latency_metrics()
    assert obs_lat["ingest_screen_frame"]["count"] == 1
    assert obs_lat["generate_grounded_answer"]["count"] == 1
    assert obs_lat["quarantine_observation"]["count"] == 1

    # 5. FastAPI /api/metrics endpoint handler
    run_reasoning(req)
    api_metrics = get_metrics()
    assert api_metrics["reasoning_latency_ms"]["count"] >= 1
    assert "context_builder_latency_ms" in api_metrics
    assert "observation_metrics" in api_metrics

