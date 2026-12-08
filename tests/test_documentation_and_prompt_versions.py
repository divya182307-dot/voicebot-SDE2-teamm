"""
Tests verifying Prompt Version Recording & Capture/Processing/Retention Documentation.
Compatible with both pytest and standalone tests/run_tests.py.
"""

from datetime import datetime, timezone
from pathlib import Path

from app.main import get_metrics, health
from app.observations.manager import ObservationManager
from app.prompts.registry import default_prompt_registry
from app.reasoning.mock_engine import DeterministicMockReasoningEngine
from app.schemas.common import ContextType
from app.schemas.context import ContextItem


DOCS_DIR = Path(__file__).resolve().parent.parent / "docs"


def test_prompt_registry_catalog_records_all_versions_and_checksums():
    """PromptRegistry.get_prompt_catalog() records every prompt version, latest flag, and sha256 checksum."""
    catalog = default_prompt_registry.get_prompt_catalog()
    assert len(catalog) >= 3

    by_key = {(entry["name"], entry["version"]): entry for entry in catalog}
    assert ("multimodal_co_pilot", "1.0.0") in by_key
    assert ("multimodal_co_pilot", "1.1.0") in by_key
    assert ("agent_orchestrator", "1.0.0") in by_key

    assert by_key[("multimodal_co_pilot", "1.0.0")]["is_latest"] is False
    assert by_key[("multimodal_co_pilot", "1.1.0")]["is_latest"] is True
    assert by_key[("agent_orchestrator", "1.0.0")]["is_latest"] is True

    for entry in catalog:
        assert len(entry["sha256"]) == 64
        assert entry["description"]


def test_prompt_versions_recorded_at_runtime_and_api_telemetry():
    """Active prompt version is recorded on observations, engine telemetry, /api/health, and /api/metrics."""
    engine = DeterministicMockReasoningEngine()
    assert engine.prompt_version == "1.1.0"

    mgr = ObservationManager(mock_mode=True)
    assert mgr.prompt_version == "1.1.0"

    obs = mgr.ingest_context_item(
        ContextItem(
            item_id="ctx-ver-1",
            context_type=ContextType.CODE_SNIPPET,
            title="snippet.py",
            content="print('hello')",
            timestamp=datetime(2026, 12, 1, 10, 0, 0, tzinfo=timezone.utc),
        )
    )
    assert obs.metadata["prompt_version"] == "1.1.0"
    assert mgr.get_metrics()["prompt_version"] == "1.1.0"

    health_info = health()
    assert health_info["active_prompt_version"] == "1.1.0"
    assert "1.1.0" in health_info["registered_prompts"]

    metrics_info = get_metrics()
    pv = metrics_info["prompt_versions"]
    assert pv["active_version"] == "1.1.0"
    assert len(pv["catalog"]) >= 3


def test_capture_processing_retention_and_prompt_docs_exist_and_align():
    """Docs accurately describe capture, processing, retention, consent purge, and recorded prompt versions."""
    privacy_doc = DOCS_DIR / "PRIVACY_AND_RETENTION.md"
    prompts_doc = DOCS_DIR / "PROMPT_VERSIONS.md"
    assert privacy_doc.exists(), "docs/PRIVACY_AND_RETENTION.md is missing"
    assert prompts_doc.exists(), "docs/PROMPT_VERSIONS.md is missing"

    privacy_text = privacy_doc.read_text(encoding="utf-8")
    for required_section in (
        "What Is Captured",
        "How Captured Data Is Processed",
        "What Is Retained",
        "withdraw_consent()",
        "RuleBasedSensitiveDataScanner",
        "LatencyTracker",
    ):
        assert required_section in privacy_text

    prompts_text = prompts_doc.read_text(encoding="utf-8")
    for entry in default_prompt_registry.get_prompt_catalog():
        assert entry["name"] in prompts_text
        assert entry["version"] in prompts_text

