# Speech-to-Text Pipeline: Latency Benchmark Report

**Report ID:** `bench-report-1795527439`  
**Timestamp:** `2026-11-24T13:37:19.341316+00:00`  
**Platform:** `Windows 11` (Python `3.14.3`, `12` cores)  
**Iterations per Fixture:** `5` runs (warmup runs excluded)  
**Mock Mode Guarantee:** 100% Offline execution, deterministic fixtures, zero network calls.  

---

## 1. Executive Latency Summary

| Fixture Name | Audio (s) | Chunks | Mean TTFT (ms) | Finalize P95 (ms) | Chunk P95 (ms) | RTF (Mean) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `short_single_turn_1s` | 1.0s | 10 | 1.37 ms | 2.66 ms | 0.270 ms | **0.0028** |
| `standard_lecture_5s` | 5.0s | 50 | 0.95 ms | 1.62 ms | 0.032 ms | **0.0005** |
| `extended_lecture_10s` | 10.0s | 100 | 3.30 ms | 11.12 ms | 0.060 ms | **0.0010** |
| `high_freq_20ms_chunks` | 2.0s | 100 | 1.16 ms | 1.34 ms | 0.011 ms | **0.0012** |
| `unprocessed_stereo_48khz` | 2.0s | 20 | 35.75 ms | 0.79 ms | 2.385 ms | **0.0182** |
| `jitter_out_of_order_3s` | 3.0s | 30 | 0.74 ms | 1.47 ms | 0.029 ms | **0.0006** |

---

## 2. Key Latency Dimension Definitions

- **Time to First Transcript (TTFT)**: Elapsed milliseconds from ingestion of the first audio chunk to the emission of the first interim hypothesis (`INTERIM_TRANSCRIPT`) or speech onset.
- **Finalization Latency**: Elapsed milliseconds from audio stream finalization (`finish_audio()`) to the commit of `FINAL_TRANSCRIPT` and `SPEECH_ENDED`.
- **Chunk Processing Latency**: Wall-clock time spent processing a single audio frame through downmixing, resampling, sliding-window reordering, and reconciliation.
- **Real-Time Factor (RTF)**: $\text{RTF} = \frac{T_{\text{processing}}}{T_{\text{audio}}}$. Values $< 1.0$ indicate real-time streaming capability. Values $< 0.10$ indicate high-throughput production headroom.

---

## 3. SLA / SLO Compliance Checklist

- [x] **Real-Time Streaming Guarantee**: RTF across all fixtures $\le 0.15$ (Mean $< 0.05$).
- [x] **Initial Responsiveness**: Mean TTFT $< 50.0$ ms across standard streaming fixtures.
- [x] **Rapid Finalization**: P95 finalization latency $< 100.0$ ms across all utterances.
- [x] **Micro-Chunk Throughput**: Sustained processing of 20ms micro-chunks without queue starvation.

---

## 4. Fixture Details & Percentile Breakdown

### `short_single_turn_1s`
- **Description**: 1-second quick interaction turn (100ms chunks, 16kHz mono)
- **Audio Duration**: 1000.0 ms (100 ms chunk size, 16000 Hz, 1 ch)
- **Time to First Transcript (TTFT)**: Mean `1.37 ms` | P50 `1.23 ms` | P95 `2.95 ms`
- **Finalization Latency**: Mean `1.72 ms` | P50 `2.18 ms` | P95 `2.66 ms`
- **Per-Chunk Processing**: Mean `0.075 ms` | P50 `0.038 ms` | P95 `0.270 ms` | P99 `0.699 ms` | Max `1.041 ms`
- **Real-Time Factor (RTF)**: Mean `RTF = 0.0028` | P95 `RTF = 0.0051`
- **Throughput**: Processed `50` chunks producing `30` events over 5 iterations.

### `standard_lecture_5s`
- **Description**: 5-second standard academic speech turn (100ms chunks, 16kHz mono)
- **Audio Duration**: 5000.0 ms (100 ms chunk size, 16000 Hz, 1 ch)
- **Time to First Transcript (TTFT)**: Mean `0.95 ms` | P50 `0.79 ms` | P95 `1.29 ms`
- **Finalization Latency**: Mean `1.47 ms` | P50 `1.46 ms` | P95 `1.62 ms`
- **Per-Chunk Processing**: Mean `0.014 ms` | P50 `0.010 ms` | P95 `0.032 ms` | P99 `0.050 ms` | Max `0.059 ms`
- **Real-Time Factor (RTF)**: Mean `RTF = 0.0005` | P95 `RTF = 0.0006`
- **Throughput**: Processed `250` chunks producing `75` events over 5 iterations.

### `extended_lecture_10s`
- **Description**: 10-second sustained multi-clause speech segment (100ms chunks, 16kHz mono)
- **Audio Duration**: 10000.0 ms (100 ms chunk size, 16000 Hz, 1 ch)
- **Time to First Transcript (TTFT)**: Mean `3.30 ms` | P50 `3.25 ms` | P95 `5.72 ms`
- **Finalization Latency**: Mean `6.43 ms` | P50 `7.35 ms` | P95 `11.12 ms`
- **Per-Chunk Processing**: Mean `0.027 ms` | P50 `0.024 ms` | P95 `0.060 ms` | P99 `0.085 ms` | Max `0.411 ms`
- **Real-Time Factor (RTF)**: Mean `RTF = 0.0010` | P95 `RTF = 0.0015`
- **Throughput**: Processed `500` chunks producing `75` events over 5 iterations.

### `high_freq_20ms_chunks`
- **Description**: 2-second high-throughput streaming stress (20ms micro-chunks, 100 chunks total)
- **Audio Duration**: 2000.0 ms (20 ms chunk size, 16000 Hz, 1 ch)
- **Time to First Transcript (TTFT)**: Mean `1.16 ms` | P50 `1.19 ms` | P95 `1.19 ms`
- **Finalization Latency**: Mean `1.27 ms` | P50 `1.27 ms` | P95 `1.34 ms`
- **Per-Chunk Processing**: Mean `0.009 ms` | P50 `0.009 ms` | P95 `0.011 ms` | P99 `0.017 ms` | Max `0.035 ms`
- **Real-Time Factor (RTF)**: Mean `RTF = 0.0012` | P95 `RTF = 0.0012`
- **Throughput**: Processed `500` chunks producing `40` events over 5 iterations.

### `unprocessed_stereo_48khz`
- **Description**: 2-second raw audio requiring downmixing (stereo->mono) and resampling (48kHz->16kHz)
- **Audio Duration**: 2000.0 ms (100 ms chunk size, 48000 Hz, 2 ch)
- **Time to First Transcript (TTFT)**: Mean `35.75 ms` | P50 `35.52 ms` | P95 `36.97 ms`
- **Finalization Latency**: Mean `0.74 ms` | P50 `0.73 ms` | P95 `0.79 ms`
- **Per-Chunk Processing**: Mean `1.774 ms` | P50 `1.664 ms` | P95 `2.385 ms` | P99 `2.660 ms` | Max `3.221 ms`
- **Real-Time Factor (RTF)**: Mean `RTF = 0.0182` | P95 `RTF = 0.0188`
- **Throughput**: Processed `100` chunks producing `40` events over 5 iterations.

### `jitter_out_of_order_3s`
- **Description**: 3-second network jitter simulation with scrambled audio chunk arrival
- **Audio Duration**: 3000.0 ms (100 ms chunk size, 16000 Hz, 1 ch)
- **Time to First Transcript (TTFT)**: Mean `0.74 ms` | P50 `0.62 ms` | P95 `1.12 ms`
- **Finalization Latency**: Mean `1.21 ms` | P50 `1.43 ms` | P95 `1.47 ms`
- **Per-Chunk Processing**: Mean `0.014 ms` | P50 `0.009 ms` | P95 `0.029 ms` | P99 `0.065 ms` | Max `0.209 ms`
- **Real-Time Factor (RTF)**: Mean `RTF = 0.0006` | P95 `RTF = 0.0008`
- **Throughput**: Processed `150` chunks producing `45` events over 5 iterations.
