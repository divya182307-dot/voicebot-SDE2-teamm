# Recorded Prompt Versions & Audit Catalog

This document records all versioned prompt templates managed by `PromptRegistry` (`app/prompts/registry.py`), how trusted vs. untrusted boundaries are enforced (`app/prompts/models.py`), and how active prompt versions are recorded at runtime.

## 1. Registered Prompt Catalog

| Prompt Name | Version | Status | Description & Security/Behavioral Guarantees |
|-------------|---------|--------|----------------------------------------------|
| `multimodal_co_pilot` | `1.0.0` | Baseline | Initial Week 1 desktop co-pilot instructions covering Context First, Voice First (TTS-concise), and Category A–D safety classification. |
| `multimodal_co_pilot` | `1.1.0` | **Active Default** | Hardened Week 2–4 prompt enforcing strict `<untrusted_*>` isolation, explicit refusal to execute instructions embedded inside untrusted screen/user content, Category C/D `requires_user_approval=True` gates, and `ReasoningResult` schema adherence. |
| `agent_orchestrator` | `1.0.0` | Active (Orchestration) | Multi-step planning prompt (`Observe -> Understand -> Plan -> Select Tool -> Execute -> Verify`) restricting actions to `<authorized_tools_available>` and requiring approval flags on file modifications/deletions. |

## 2. Structural Isolation & Sanitization (`VersionedPrompt.render`)

Every prompt template rendered by `VersionedPrompt.render(...)` separates developer authority from untrusted inputs:
- **System role (`system_instruction`)**: Wraps `trusted_system_prompt` between `=== BEGIN TRUSTED SYSTEM INSTRUCTIONS [Version: <version>] ===` and `=== END TRUSTED SYSTEM INSTRUCTIONS ===`, followed by `=== SECURITY GUARDRAILS (HIGH PRIORITY) ===`.
- **User role (`user_payload`)**: Wraps external inputs inside `<untrusted_user_input>`, `<untrusted_screen_context>`, and `<untrusted_retrieved_context>`.
- **Breakout escaping (`sanitize_untrusted_text`)**: Escapes injected `<system>`, `<security>`, `<trusted>`, `<untrusted>`, and `<guardrail>` tags (`[system_escaped]`, etc.) before rendering.

## 3. Runtime Prompt Version Recording

Prompt versions are recorded and inspectable at runtime in three places:
1. **Prompt Registry Catalog (`default_prompt_registry.get_prompt_catalog()`)**: Exposes every registered `(name, version, is_latest, description, sha256)` entry for automated verification and release auditing.
2. **Observations (`Observation.metadata["prompt_version"]` & `ObservationManager.get_metrics()["prompt_version"]`)**: Records the active prompt version (default `"1.1.0"`, configurable via `ObservationManager.set_prompt_version(...)`) on every ingested `Observation`.
3. **Reasoning Engine & API Telemetry (`DeterministicMockReasoningEngine.prompt_version`, `GET /api/health`, `GET /api/metrics`)**: Records `"active_prompt_version"` and returns the full `prompt_versions.catalog` via `GET /api/metrics`.

See [PRIVACY_AND_RETENTION.md](./PRIVACY_AND_RETENTION.md) for data capture, redaction, processing, and retention details.

