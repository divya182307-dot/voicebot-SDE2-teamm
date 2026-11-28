"""Regression fixture and Provider Setup verification suite for CI (Days 28-29).

Validates:
1. Environment-based ProviderSettings resolution (default mock mode vs real providers).
2. Missing credential enforcement for non-mock providers without leaking secrets.
3. Canonical regression fixtures executing end-to-end cleanly offline:
   - Out-of-order W1 AudioEvent jitter resolution.
   - Dropped/missing W1 audio chunk gap compensation.
   - Confidence threshold tagging & filtering alongside interim revision counters.
   - Mid-turn duplicate suppression, stale interim dropping, and final chronological ordering.
4. Presence and completeness of provider setup guide, known limitations doc, and CI workflow.
"""

from __future__ import annotations

from pathlib import Path
import pytest

from src.voice.exceptions import TranscriberAuthenticationError
from src.voice.fixtures import (
    regression_confidence_and_revision_events,
    regression_jitter_audio_events,
    regression_mid_turn_duplicate_and_stale_events,
    regression_missing_chunk_audio_events,
)
from src.voice.orchestrator import OrchestratorConfig, TranscriptionOrchestrator
from src.voice.provider_config import SUPPORTED_PROVIDERS, ProviderSettings
from src.voice.reconciliation import ReconciliationConfig, TranscriptReconciler
from src.voice.schemas import TranscriptEventType


PROJECT_ROOT = Path(__file__).resolve().parent.parent


# ==============================================================================
# 1. Provider Setup & Environment Configuration Tests
# ==============================================================================

class TestProviderSettingsConfig:
    """Validate environment-based provider configuration (mock vs real)."""

    def test_defaults_to_offline_mock_without_api_key(self) -> None:
        settings = ProviderSettings.from_env(env={})
        assert settings.provider == "mock"
        assert settings.is_mock is True
        assert settings.api_key is None
        assert settings.language == "en-US"
        assert settings.sample_rate_hertz == 16000
        assert settings.enable_mock_fallback is True

        orch_cfg = settings.to_orchestrator_config()
        assert orch_cfg.enable_mock_fallback is True

    def test_real_provider_requires_credentials(self) -> None:
        with pytest.raises(TranscriberAuthenticationError):
            ProviderSettings.from_env(env={"VOICEBOT_STT_PROVIDER": "deepgram"})

    def test_real_provider_resolves_vendor_env_var_and_masks_secret(self) -> None:
        settings = ProviderSettings.from_env(
            env={
                "VOICEBOT_STT_PROVIDER": "deepgram",
                "DEEPGRAM_API_KEY": "dg_super_secret_token_value",
                "VOICEBOT_STT_MODEL": "nova-2",
                "VOICEBOT_STT_ENABLE_PREPROCESSING": "true",
                "VOICEBOT_STT_CONFIDENCE_THRESHOLD": "0.85",
                "VOICEBOT_STT_LOW_CONFIDENCE_ACTION": "filter",
            }
        )
        assert settings.provider == "deepgram"
        assert settings.is_mock is False
        assert settings.model == "nova-2"
        assert settings.enable_preprocessing is True
        assert settings.confidence_threshold == 0.85
        assert settings.low_confidence_action == "filter"
        # SecretStr must not expose raw credential in repr or str
        assert "dg_super_secret_token_value" not in repr(settings)
        assert settings.api_key is not None
        assert settings.api_key.get_secret_value() == "dg_super_secret_token_value"

    def test_unsupported_provider_raises_value_error(self) -> None:
        with pytest.raises(ValueError, match="Unsupported VOICEBOT_STT_PROVIDER"):
            ProviderSettings.from_env(env={"VOICEBOT_STT_PROVIDER": "unknown_vendor"})
        assert "mock" in SUPPORTED_PROVIDERS


# ==============================================================================
# 2. Canonical Regression Fixtures (Executed in CI)
# ==============================================================================

class TestRegressionFixturesCI:
    """Execute standardized regression fixtures against the full pipeline."""

    @pytest.mark.anyio
    async def test_regression_jitter_audio_fixture(self) -> None:
        session_id = "reg-fixture-jitter"
        events = regression_jitter_audio_events(session_id=session_id)
        orch = TranscriptionOrchestrator(
            session_id=session_id,
            script="Regression jitter fixture stabilized.",
            config=OrchestratorConfig(enable_audio_reordering=True, audio_reorder_window=5),
        )
        for ev in events:
            await orch.push_audio_event(ev)
        await orch.stop()

        assert orch.metrics.audio_chunks_reordered >= 2
        assert orch.metrics.chunks_ingested == 5
        assert "Regression jitter fixture" in orch.get_final_text()

    @pytest.mark.anyio
    async def test_regression_missing_chunk_fixture(self) -> None:
        session_id = "reg-fixture-missing"
        events = regression_missing_chunk_audio_events(session_id=session_id)
        orch = TranscriptionOrchestrator(
            session_id=session_id,
            script="Missing chunk regression passed.",
            config=OrchestratorConfig(
                enable_audio_reordering=True,
                audio_reorder_window=2,
                fill_missing_audio_gaps=True,
            ),
        )
        for ev in events:
            await orch.push_audio_event(ev)
        await orch.stop()

        assert orch.metrics.missing_audio_chunks_detected == 1
        # 4 real chunks + 1 synthetic silence chunk = 5 chunks ingested
        assert orch.metrics.chunks_ingested == 5
        assert "Missing chunk regression passed" in orch.get_final_text()

    def test_regression_confidence_and_revisions_fixture(self) -> None:
        session_id = "reg-fixture-conf-rev"
        raw_events = regression_confidence_and_revision_events(session_id=session_id)

        reconciler = TranscriptReconciler(
            session_id=session_id,
            config=ReconciliationConfig(
                confidence_threshold=0.80,
                low_confidence_action="tag",
            ),
        )
        out_events = [res for ev in raw_events if (res := reconciler.reconcile_event(ev)) is not None]
        final_events = [e for e in out_events if e.event_type == TranscriptEventType.FINAL_TRANSCRIPT]

        assert len(final_events) == 2
        # Low-confidence (0.45) final must be tagged
        assert (final_events[0].metadata or {}).get("is_low_confidence") is True
        # High-confidence (0.96) final must not be tagged as low confidence
        assert (final_events[1].metadata or {}).get("is_low_confidence") is not True
        assert reconciler.metrics.interim_revisions_count >= 1
        assert reconciler.metrics.finalizations_count == 2

    def test_regression_duplicate_and_stale_fixture(self) -> None:
        session_id = "reg-fixture-dup-stale"
        raw_events = regression_mid_turn_duplicate_and_stale_events(session_id=session_id)

        reconciler = TranscriptReconciler(session_id=session_id)
        out_events = [res for ev in raw_events if (res := reconciler.reconcile_event(ev)) is not None]

        # Only 2 unique finals should pass; duplicate event ID and stale interim dropped
        assert len(out_events) == 2
        assert reconciler.metrics.duplicates_suppressed >= 2
        assert reconciler.metrics.stale_interims_count == 1
        assert reconciler.metrics.out_of_order_resolved == 1
        ordered_texts = [s.text for s in reconciler.final_segments]
        assert ordered_texts == ["First clean segment.", "Second out-of-order segment."]


# ==============================================================================
# 3. Release Documentation & CI Presence Checks
# ==============================================================================

class TestReleaseDocsAndCIWorkflow:
    """Ensure Day 28-29 required documentation and CI configuration are committed."""

    def test_provider_setup_guide_and_known_limitations_exist(self) -> None:
        guide = PROJECT_ROOT / "docs" / "provider_setup_guide.md"
        limitations = PROJECT_ROOT / "docs" / "known_limitations.md"
        ci_cfg = PROJECT_ROOT / ".github" / "workflows" / "ci.yml"

        assert guide.exists() and guide.stat().st_size > 200
        assert limitations.exists() and limitations.stat().st_size > 200
        assert ci_cfg.exists()

        guide_text = guide.read_text(encoding="utf-8")
        assert "VOICEBOT_STT_PROVIDER" in guide_text
        assert "FakeTranscriber" in guide_text

        ci_text = ci_cfg.read_text(encoding="utf-8")
        assert "pytest" in ci_text
