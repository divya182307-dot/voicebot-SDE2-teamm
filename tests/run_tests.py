"""
Standalone Test Runner for SDE-2 Automated Test Suite.
Discovers and executes all test_* functions across:
- test_synthetic_frames
- test_mock_reasoning
- test_versioned_prompts
- test_day2_integration
- test_reasoning_validation
- test_capture_and_vision_adapters
- test_bounded_context_builder
- test_llm_client_adapter
- test_malformed_output
- test_observations_and_consent
- test_prompt_injection
- test_golden_reasoning
- test_privacy_redaction_consent_and_latency
- test_documentation_and_prompt_versions

Zero external test runner dependencies required (works with standard Python or pytest).
"""

import inspect
import os
import sys
import time

# Ensure project paths are on sys.path
current_dir = os.path.dirname(os.path.abspath(__file__))
project_dir = os.path.abspath(os.path.join(current_dir, ".."))
if project_dir not in sys.path:
    sys.path.insert(0, project_dir)

import test_synthetic_frames
import test_mock_reasoning
import test_versioned_prompts
import test_day2_integration
import test_reasoning_validation
import test_capture_and_vision_adapters
import test_bounded_context_builder
import test_llm_client_adapter
import test_malformed_output
import test_observations_and_consent
import test_prompt_injection
import test_golden_reasoning
import test_privacy_redaction_consent_and_latency
import test_documentation_and_prompt_versions


def run_all_tests():
    modules = [
        ("Task 1: Synthetic Frames (Screen Capture Disabled by Default)", test_synthetic_frames),
        ("Task 2: Deterministic Mock Reasoning Engine", test_mock_reasoning),
        ("Task 3: Versioned Prompts with Trusted/Untrusted Separation", test_versioned_prompts),
        ("Task 4: Complete End-to-End Pipeline Integration", test_day2_integration),
        ("Task 5: Reasoning Request & Result Validation Suite", test_reasoning_validation),
        ("Task 6: Opt-In Capture Adapter & OCR/Vision Adapter Interface", test_capture_and_vision_adapters),
        ("Task 7: Bounded Context Builder (Recency, Relevance & Budget)", test_bounded_context_builder),
        ("Task 8: LLM Client Adapter (Timeout, Retry & Structured Output)", test_llm_client_adapter),
        ("Task 9: Malformed Output & Schema Error Handling Tests", test_malformed_output),
        ("Task 10: Observations, Frame Deduplication/Staleness & Consent Withdrawal", test_observations_and_consent),
        ("Task 11: Prompt Injection Guardrail & FastAPI Endpoint Tests", test_prompt_injection),
        ("Task 12: Golden Test Set (Grounding, Injection Resistance, Sources, Privacy & Latency)", test_golden_reasoning),
        ("Task 13: Privacy, Redaction, Consent Revocation & Latency Instrumentation", test_privacy_redaction_consent_and_latency),
        ("Task 14: Capture/Processing/Retention Docs & Prompt Version Recording", test_documentation_and_prompt_versions),
    ]

    total_run = 0
    total_passed = 0
    total_failed = 0
    start_time = time.time()

    print("=" * 75)
    print(" SDE-2 VOICEBOT: DAY 2 & DAY 3 AUTOMATED TEST SUITE")
    print("=" * 75)

    for suite_name, module in modules:
        print(f"\n[SUITE] Running: {suite_name}")
        test_funcs = [
            (name, func)
            for name, func in inspect.getmembers(module, inspect.isfunction)
            if name.startswith("test_")
        ]

        for name, func in test_funcs:
            total_run += 1
            try:
                sig = inspect.signature(func)
                if "engine" in sig.parameters:
                    from test_mock_reasoning import fixed_time, engine as make_engine
                    ft_fn = getattr(fixed_time, "__wrapped__", fixed_time)
                    ft = ft_fn()
                    eng_fn = getattr(make_engine, "__wrapped__", make_engine)
                    eng = eng_fn(ft)
                    func(eng)
                else:
                    func()

                total_passed += 1
                print(f"  [PASS] {name}")
            except Exception:
                import traceback
                total_failed += 1
                print(f"  [FAIL] {name}")
                traceback.print_exc()

    elapsed = round(time.time() - start_time, 3)
    print("\n" + "=" * 75)
    print(f" TEST RUN SUMMARY: {total_passed}/{total_run} PASSED in {elapsed}s (Failed: {total_failed})")
    print("=" * 75)

    if total_failed > 0:
        sys.exit(1)


if __name__ == "__main__":
    run_all_tests()
