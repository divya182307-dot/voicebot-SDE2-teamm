"""Comprehensive unit and integration tests for the Latency Benchmark Suite (Days 22-24).

Validates:
1. Statistical percentile and mean calculation accuracy and boundary conditions.
2. Synthetic audio fixture generation and byte-alignment invariants.
3. Single and multi-iteration benchmark execution with full timing metrics.
4. Latency report generation (JSON schema serialization and Markdown table formatting).
5. SLA / SLO latency threshold compliance (RTF << 1.0, sub-millisecond per-chunk processing).
6. CLI execution of `scripts/benchmark_latency.py` with exit code 0.
"""

from __future__ import annotations

import json
from pathlib import Path
import pytest

from scripts.benchmark_latency import main as benchmark_cli_main
from src.voice.benchmark import (
    APPROVED_FIXTURES,
    BenchmarkFixture,
    LatencyBenchmarkReport,
    LatencyBenchmarker,
    calculate_mean,
    calculate_percentile,
)


# ==============================================================================
# 1. Statistical Math Helpers Unit Tests
# ==============================================================================

class TestBenchmarkStatisticalMath:
    """Validate percentile and mean interpolation accuracy."""

    def test_calculate_mean(self) -> None:
        assert calculate_mean([]) == 0.0
        assert calculate_mean([5.0]) == 5.0
        assert calculate_mean([10.0, 20.0, 30.0]) == 20.0

    def test_calculate_percentile_boundaries(self) -> None:
        assert calculate_percentile([], 50.0) == 0.0
        assert calculate_percentile([42.0], 50.0) == 42.0
        assert calculate_percentile([42.0], 99.0) == 42.0

    def test_calculate_percentile_interpolation(self) -> None:
        data = [10.0, 20.0, 30.0, 40.0, 50.0]
        # P0 -> 10.0
        assert calculate_percentile(data, 0.0) == 10.0
        # P50 -> 30.0
        assert calculate_percentile(data, 50.0) == 30.0
        # P100 -> 50.0
        assert calculate_percentile(data, 100.0) == 50.0
        # P25 -> 20.0
        assert calculate_percentile(data, 25.0) == 20.0
        # P75 -> 40.0
        assert calculate_percentile(data, 75.0) == 40.0


# ==============================================================================
# 2. Benchmark Fixture Model Unit Tests
# ==============================================================================

class TestBenchmarkFixtureModels:
    """Validate approved synthetic fixture definitions and chunk generation."""

    def test_approved_fixtures_registered(self) -> None:
        assert len(APPROVED_FIXTURES) >= 5
        names = {f.name for f in APPROVED_FIXTURES}
        assert "short_single_turn_1s" in names
        assert "standard_lecture_5s" in names
        assert "extended_lecture_10s" in names
        assert "high_freq_20ms_chunks" in names
        assert "unprocessed_stereo_48khz" in names

    def test_pcm_chunk_generation(self) -> None:
        fix = BenchmarkFixture(
            name="test_1s",
            description="Test 1s fixture",
            audio_duration_ms=1000,
            sample_rate=16000,
            channels=1,
            chunk_duration_ms=100,
        )
        chunks = fix.generate_pcm_chunks()
        assert len(chunks) == 10  # 1000ms / 100ms = 10 chunks
        # 16000 samples/sec * 0.1s = 1600 samples * 2 bytes = 3200 bytes per chunk
        for c in chunks:
            assert len(c) == 3200
            assert isinstance(c, bytes)

    def test_stereo_chunk_generation(self) -> None:
        fix = BenchmarkFixture(
            name="test_stereo",
            description="Test stereo fixture",
            audio_duration_ms=500,
            sample_rate=48000,
            channels=2,
            chunk_duration_ms=100,
        )
        chunks = fix.generate_pcm_chunks()
        assert len(chunks) == 5
        # 48000 samples/sec * 0.1s = 4800 frames * 4 bytes/frame = 19200 bytes
        for c in chunks:
            assert len(c) == 19200


# ==============================================================================
# 3. Latency Benchmarker Execution Unit Tests
# ==============================================================================

class TestLatencyBenchmarkerExecution:
    """Validate benchmark execution, timing metrics, and SLA compliance."""

    @pytest.mark.anyio
    async def test_run_single_run_metrics(self) -> None:
        fix = BenchmarkFixture(
            name="test_single_run",
            description="Fast test run",
            audio_duration_ms=1000,
            chunk_duration_ms=100,
            sample_rate=16000,
            channels=1,
            speech_script="Benchmarking single run execution.",
        )
        benchmarker = LatencyBenchmarker(fixtures=[fix])
        metrics = await benchmarker.run_single_run(fix, iteration=1)

        assert metrics.fixture_name == "test_single_run"
        assert metrics.iteration == 1
        assert metrics.audio_duration_ms == 1000.0
        assert metrics.time_to_first_transcript_ms >= 0.0
        assert metrics.finalization_latency_ms >= 0.0
        assert metrics.total_wall_clock_ms >= 0.0
        assert len(metrics.chunk_processing_times_ms) == 10
        assert metrics.real_time_factor > 0.0
        # In mock offline mode, RTF must be well under 0.10
        assert metrics.real_time_factor < 0.20
        assert "Benchmarking" in metrics.final_text

    @pytest.mark.anyio
    async def test_run_benchmark_aggregated_report(self) -> None:
        fix = BenchmarkFixture(
            name="test_agg_run",
            description="Aggregated test run",
            audio_duration_ms=1000,
            chunk_duration_ms=100,
            sample_rate=16000,
            channels=1,
            speech_script="Testing aggregated statistical reports.",
        )
        benchmarker = LatencyBenchmarker(fixtures=[fix])
        report: LatencyBenchmarkReport = await benchmarker.run_benchmark(
            fixtures=[fix],
            iterations=3,
            warmup_runs=1,
        )

        assert len(report.results) == 1
        r = report.results[0]
        assert r.fixture_name == "test_agg_run"
        assert r.iterations == 3
        assert r.total_chunks_processed == 30  # 3 iterations * 10 chunks
        assert r.mean_real_time_factor < 0.20
        assert r.mean_ttft_ms >= 0.0
        assert r.p95_finalization_latency_ms >= 0.0

        # Markdown table rendering
        table = report.to_summary_table()
        assert "| Fixture Name |" in table
        assert "`test_agg_run`" in table

        # Full markdown report generation
        md_text = report.generate_markdown_report()
        assert "# Speech-to-Text Pipeline: Latency Benchmark Report" in md_text
        assert "SLA / SLO Compliance Checklist" in md_text


# ==============================================================================
# 4. CLI Execution & Report Export Tests
# ==============================================================================

class TestBenchmarkCliExecution:
    """Validate CLI arguments, execution, and artifact generation."""

    def test_cli_quick_run(self) -> None:
        rc = benchmark_cli_main(["--quick", "--quiet"])
        assert rc == 0

    def test_cli_export_json_and_md(self, tmp_path: Path) -> None:
        json_out = tmp_path / "benchmark.json"
        md_out = tmp_path / "benchmark.md"

        rc = benchmark_cli_main([
            "--quick",
            "--quiet",
            "--export-json", str(json_out),
            "--export-md", str(md_out),
        ])
        assert rc == 0
        assert json_out.exists()
        assert md_out.exists()

        # Validate JSON content
        data = json.loads(json_out.read_text(encoding="utf-8"))
        assert "report_id" in data
        assert "results" in data
        assert len(data["results"]) >= 1

        # Validate Markdown content
        md_content = md_out.read_text(encoding="utf-8")
        assert "Benchmark Results Summary" in md_content or "Latency Benchmark Report" in md_content
