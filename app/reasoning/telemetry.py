"""
Shared Wall-Clock Latency Instrumentation for AI Voice Co-Pilot.

Measures execution duration in milliseconds using time.perf_counter() and
computes aggregate percentile telemetry (count, last, mean, min, max, p50, p95, p99)
without storing PII or request payloads.
"""

from contextlib import contextmanager
import time
from typing import Any, Dict, Generator, List, Optional


class LatencyTracker:
    """Thread-safe-friendly, in-memory latency histogram tracker per operation."""

    def __init__(self, max_samples_per_op: int = 1000):
        self._max_samples_per_op: int = max(1, max_samples_per_op)
        self._samples_ms: Dict[str, List[float]] = {}

    def record(self, operation: str, duration_ms: float) -> float:
        """Records a non-negative duration in milliseconds for an operation."""
        value = max(0.0, round(float(duration_ms), 4))
        bucket = self._samples_ms.setdefault(operation, [])
        bucket.append(value)
        if len(bucket) > self._max_samples_per_op:
            del bucket[0]
        return value

    @contextmanager
    def measure(self, operation: str) -> Generator[None, None, None]:
        """Context manager measuring elapsed wall-clock latency for an operation."""
        t_start = time.perf_counter()
        try:
            yield
        finally:
            elapsed_ms = (time.perf_counter() - t_start) * 1000.0
            self.record(operation, elapsed_ms)

    @staticmethod
    def _summarize(samples: List[float]) -> Dict[str, Any]:
        if not samples:
            return {
                "count": 0,
                "last_ms": 0.0,
                "mean_ms": 0.0,
                "min_ms": 0.0,
                "max_ms": 0.0,
                "p50_ms": 0.0,
                "p95_ms": 0.0,
                "p99_ms": 0.0,
            }
        ordered = sorted(samples)
        n = len(ordered)
        return {
            "count": n,
            "last_ms": round(samples[-1], 4),
            "mean_ms": round(sum(samples) / n, 4),
            "min_ms": round(ordered[0], 4),
            "max_ms": round(ordered[-1], 4),
            "p50_ms": round(ordered[min(n - 1, int(n * 0.50))], 4),
            "p95_ms": round(ordered[min(n - 1, int(n * 0.95))], 4),
            "p99_ms": round(ordered[min(n - 1, int(n * 0.99))], 4),
        }

    def get_summary(self, operation: Optional[str] = None) -> Dict[str, Any]:
        """Returns latency summary for one operation or all recorded operations."""
        if operation is not None:
            return self._summarize(self._samples_ms.get(operation, []))
        return {op: self._summarize(samples) for op, samples in self._samples_ms.items()}

    def reset(self) -> None:
        """Clears all recorded latency samples."""
        self._samples_ms.clear()

