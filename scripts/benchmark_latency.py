#!/usr/bin/env python3
"""CLI utility to execute Speech-to-Text latency benchmarks (Days 22-24).

Measures and records pipeline performance across approved synthetic audio fixtures:
- Time to First Transcript (TTFT).
- Finalization Latency.
- Per-Chunk Processing Latency & Quantiles (P50, P95, P99).
- Real-Time Factor (RTF = Processing Duration / Audio Duration).

Usage:
    python scripts/benchmark_latency.py
    python scripts/benchmark_latency.py --iterations 5 --export-md docs/latency_benchmarks.md
    python scripts/benchmark_latency.py --export-json docs/benchmarks/benchmark_results.json
    python scripts/benchmark_latency.py --quick
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
from pathlib import Path
import sys
import time

# Ensure project root is on sys.path
PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from src.voice.benchmark import (
    APPROVED_FIXTURES,
    BenchmarkFixture,
    LatencyBenchmarkReport,
    LatencyBenchmarker,
)

logging.basicConfig(level=logging.WARNING)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Speech-to-Text Pipeline Latency Benchmarking Suite (Days 22-24)",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument(
        "--iterations",
        type=int,
        default=5,
        help="Number of measured iterations per fixture",
    )
    parser.add_argument(
        "--warmup",
        type=int,
        default=1,
        help="Number of untimed warmup iterations per fixture",
    )
    parser.add_argument(
        "--fixtures",
        type=str,
        default="all",
        help="Comma-separated list of fixture names to test, or 'all'",
    )
    parser.add_argument(
        "--quick",
        action="store_true",
        help="Run quick 2-iteration check across subset of fixtures",
    )
    parser.add_argument(
        "--export-json",
        type=str,
        default=None,
        help="Path to save full JSON benchmark results report",
    )
    parser.add_argument(
        "--export-md",
        type=str,
        default=None,
        help="Path to save formatted Markdown benchmark report",
    )
    parser.add_argument(
        "--quiet",
        action="store_true",
        help="Suppress live progress messages",
    )
    return parser.parse_args(argv)


async def run_benchmark_cli(args: argparse.Namespace) -> int:
    iterations = 2 if args.quick else max(1, args.iterations)
    warmup = 1 if args.quick else max(0, args.warmup)

    fixtures = list(APPROVED_FIXTURES)
    if args.quick:
        # Run on the standard representative fixtures
        fixtures = [f for f in APPROVED_FIXTURES if f.name in ("short_single_turn_1s", "standard_lecture_5s", "unprocessed_stereo_48khz")]
    elif args.fixtures != "all":
        selected_names = {s.strip() for s in args.fixtures.split(",") if s.strip()}
        fixtures = [f for f in APPROVED_FIXTURES if f.name in selected_names]
        if not fixtures:
            print(f"[!] Error: No matching fixtures found for '{args.fixtures}'.", file=sys.stderr)
            print(f"    Available: {', '.join(f.name for f in APPROVED_FIXTURES)}", file=sys.stderr)
            return 1

    print("=" * 76)
    print("  SPEECH-TO-TEXT LATENCY BENCHMARK SUITE (DAYS 22-24)")
    print(f"  Fixtures: {len(fixtures)} | Iterations: {iterations} | Warmup: {warmup} | 100% Offline")
    print("=" * 76 + "\n")

    benchmarker = LatencyBenchmarker(fixtures=fixtures)

    def _progress(desc: str, current: int, total: int) -> None:
        if not args.quiet:
            pct = int((current / total) * 100)
            sys.stdout.write(f"\r[*] Progress: [{pct:3d}%] ({current}/{total}) - {desc:<45}")
            sys.stdout.flush()

    start_time = time.perf_counter()
    report: LatencyBenchmarkReport = await benchmarker.run_benchmark(
        fixtures=fixtures,
        iterations=iterations,
        warmup_runs=warmup,
        progress_callback=_progress,
    )
    elapsed = time.perf_counter() - start_time
    if not args.quiet:
        print("\n")

    # Print summary table
    print("## Benchmark Results Summary\n")
    print(report.to_summary_table())
    print(f"\n[+] Total benchmark wall-clock execution: {elapsed:.2f}s across {len(fixtures) * iterations} measured runs.\n")

    # Export outputs if requested
    if args.export_json:
        json_path = Path(args.export_json)
        json_path.parent.mkdir(parents=True, exist_ok=True)
        json_path.write_text(report.model_dump_json(indent=2), encoding="utf-8")
        print(f"[*] Exported JSON benchmark report -> {json_path.resolve()}")

    if args.export_md:
        md_path = Path(args.export_md)
        md_path.parent.mkdir(parents=True, exist_ok=True)
        md_path.write_text(report.generate_markdown_report(), encoding="utf-8")
        print(f"[*] Exported Markdown benchmark report -> {md_path.resolve()}")

    return 0


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    return asyncio.run(run_benchmark_cli(args))


if __name__ == "__main__":
    sys.exit(main())
