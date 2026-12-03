# Audio Pipeline Measured Profiling & Hardening Report (Week 4)

**Academia - AI Voice Co-Pilot (SDE Team 2 — Workstream W1: Audio & VAD)**  
**Module:** `projects/sde-2-voicebot/src/voicebot/profiler.py`  
**CLI Command:** `python projects/sde-2-voicebot/src/voicebot/cli.py --profile --profile-chunks 200`  
**Measurement Date / Environment:** 2026-12-03 | Python 3.14.3 (`win32`) | 100% In-Memory Synthetic Mode (PRD Section 19)

---

## 1. Benchmark Configuration

- **Total Chunks Measured:** `200` chunks (`4.00s` of simulated `16000 Hz`, mono, 16-bit PCM audio at `20 ms` / `320` frames per chunk)
- **Pipeline Stages Measured:** `AudioNormalizer` -> `VoiceActivityDetector` -> `BoundedAudioBuffer` -> `SpeechEventProcessor` -> `TranscriptionBridge` (`FakeTranscriber` + `SegmentAccumulator`)
- **Memory Profiling:** Standard library `tracemalloc` with a `30`-chunk warm-up baseline
- **Disk Persistence Check:** Zero audio disk writes verified (`builtins.open` interception tests)

---

## 2. Measured Latency & Throughput Figures

| Metric | Measured Value |
| --- | ---: |
| Total Chunks | `200` |
| End-to-End Wall Time | `328.17 ms` |
| Throughput | `609.4 chunks/sec` (`12.19x` faster than real-time `50 cps`) |
| Profiler Timing Overhead | `55.0 ns/op` |
| Average Latency / Chunk | `1.2224 ms` |
| Median Latency (`p50`) | `1.6089 ms` |
| 95th Percentile (`p95`) | `2.4374 ms` |
| 99th Percentile (`p99`) | `2.9553 ms` |
| Minimum Latency | `0.1962 ms` |
| Maximum Latency | `3.2149 ms` |

### Per-Stage Latency Breakdown

| Pipeline Stage | Average Latency | Share of Total | `p95` Latency |
| --- | ---: | ---: | ---: |
| `event_processor` | `0.6653 ms` | `54.4%` | `1.1852 ms` |
| `normalizer` | `0.3359 ms` | `27.5%` | `0.8965 ms` |
| `vad` | `0.1688 ms` | `13.8%` | `0.2513 ms` |
| `stt_bridge` | `0.0215 ms` | `1.8%` | `0.0434 ms` |
| `buffer` | `0.0035 ms` | `0.3%` | `0.0075 ms` |

---

## 3. Measured Heap Memory Figures (`tracemalloc`)

| Memory Metric | Measured Value |
| --- | ---: |
| Baseline Memory (after `30` warm-up chunks) | `61.30 KB` |
| Current Memory (end of run) | `99.50 KB` |
| Peak Memory | `145.56 KB` |
| Net Growth | `+38.20 KB` |
| Growth Rate (`net_growth_kb / 200 chunks`) | `0.1910 KB/chunk` |
| Memory Leak Check (`net_growth_kb <= 64 KB` bound) | `PASSED (No leak detected)` |
| Disk Writes Detected | `0 bytes written` (`PASSED`) |

---

## 4. Raw CLI Benchmark Output

```text
==========================================================================
  Audio Pipeline Profiling & Hardening Report (Days 22-24)
==========================================================================
  Total Chunks:       200
  Throughput:         609.4 chunks/sec
  Wall Time:          328.17 ms
  Profiler Overhead:  55.0 ns/op
--------------------------------------------------------------------------
  Latency Distribution (Per-Chunk Processing):
    Average:          1.2224 ms
    Median (p50):     1.6089 ms
    95th Percentile:  2.4374 ms
    99th Percentile:  2.9553 ms
    Minimum:          0.1962 ms
    Maximum:          3.2149 ms
--------------------------------------------------------------------------
  Stage Breakdown (Average Latency):
    buffer              : 0.0035 ms (  0.3%) [p95: 0.0075 ms]
    event_processor     : 0.6653 ms ( 54.4%) [p95: 1.1852 ms]
    normalizer          : 0.3359 ms ( 27.5%) [p95: 0.8965 ms]
    stt_bridge          : 0.0215 ms (  1.8%) [p95: 0.0434 ms]
    vad                 : 0.1688 ms ( 13.8%) [p95: 0.2513 ms]
--------------------------------------------------------------------------
  Memory Footprint (Heap Allocations via tracemalloc):
    Baseline Memory:  61.30 KB (after 30 warmup chunks)
    Current Memory:   99.50 KB
    Peak Memory:      145.56 KB
    Net Growth:       +38.20 KB
    Growth Rate:      0.1910 KB/chunk
    Leak Check:       PASSED (No leak detected)
--------------------------------------------------------------------------
  Privacy & Disk Persistence Check:
    Disk Writes:      0 bytes written
    Privacy Status:   PASSED (Zero audio disk writes)
==========================================================================
```

---

## 5. Endurance & Stress Thresholds Verified in CI

Executed via [`.github/workflows/audio-vad-ci.yml`](../.github/workflows/audio-vad-ci.yml) using `projects/sde-2-voicebot/tests/test_stress_and_recovery.py` and `test_troubleshooting_regressions.py`:

- **5,000-Chunk Endurance (`100s` simulated audio):** completes in `< 10.0s` with bounded queue capacity (`20` chunks) and `4,980` expected drops under `DROP_OLDEST`.
- **3,000-Chunk Heap Endurance (`tracemalloc` after `200`-chunk warm-up):** `< 96 KB` net heap growth across `2,800` post-warmup chunks.
- **2,000-Chunk Latency Drift Guard:** tail block (`chunks 1800..1999`) average latency remains strictly within `max(1.0 ms, 3.5x initial block average)`.
- **50 Rapid Silence/Speech Burst Cycles (`1,000` chunks):** exact `50` `SpeechStartedEvent` / `50` `SpeechEndedEvent` pairing.
- **30 Mid-Stream Disconnect/Reconnect Cycles & 25 Rapid Barge-In Cancel Cycles:** `100%` recovery and immediate `buffer.clear()` purge to `0` occupancy.
