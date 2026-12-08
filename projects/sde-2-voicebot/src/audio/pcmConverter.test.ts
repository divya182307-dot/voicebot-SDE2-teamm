import { afterEach, describe, expect, it, vi } from "vitest";
import { convertBlobToPcm16 } from "./pcmConverter";

describe("convertBlobToPcm16", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("rejects empty audio blobs", async () => {
    const emptyBlob = new Blob([], { type: "audio/webm" });
    await expect(convertBlobToPcm16(emptyBlob)).rejects.toThrow(
      "No audio data was recorded.",
    );
  });

  it("passes through aligned 16-bit PCM blobs directly", async () => {
    const pcmBytes = new Uint8Array([0x00, 0x01, 0xff, 0x7f]);
    const pcmBlob = new Blob([pcmBytes], { type: "audio/pcm" });

    const result = await convertBlobToPcm16(pcmBlob);
    expect(result.sampleRate).toBe(16000);
    expect(result.channels).toBe(1);
    expect(result.sampleWidth).toBe(2);
    expect(Array.from(result.pcmData)).toEqual([0x00, 0x01, 0xff, 0x7f]);
  });

  it("decodes WebM audio via AudioContext, downmixes stereo, resamples to 16kHz PCM_S16LE, and closes context", async () => {
    const closeMock = vi.fn().mockResolvedValue(undefined);
    const left = new Float32Array([0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
    const right = new Float32Array([-0.5, -0.5, 0.5, 0.5, 0.0, 0.0]);
    const fakeBuffer = {
      sampleRate: 48000,
      numberOfChannels: 2,
      length: 6,
      duration: 6 / 48000,
      getChannelData: vi.fn((ch: number) => (ch === 0 ? left : right)),
    } as unknown as AudioBuffer;

    const decodeAudioDataMock = vi.fn().mockResolvedValue(fakeBuffer);
    vi.stubGlobal(
      "AudioContext",
      vi.fn(function () {
        return {
          decodeAudioData: decodeAudioDataMock,
          close: closeMock,
        };
      }),
    );

    const webmBlob = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], {
      type: "audio/webm;codecs=opus",
    });

    const result = await convertBlobToPcm16(webmBlob);

    expect(decodeAudioDataMock).toHaveBeenCalledTimes(1);
    expect(closeMock).toHaveBeenCalledTimes(1);
    expect(result.sampleRate).toBe(16000);
    expect(result.channels).toBe(1);
    expect(result.sampleWidth).toBe(2);
    // 6 samples at 48kHz -> 2 samples at 16kHz -> 4 bytes
    expect(result.pcmData.byteLength).toBe(4);
    const view = new DataView(
      result.pcmData.buffer,
      result.pcmData.byteOffset,
      result.pcmData.byteLength,
    );
    // First sample: average(0.5, -0.5) = 0
    expect(view.getInt16(0, true)).toBe(0);
    // Second sample at srcPos=3: average(0.5, 0.5) = 0.5 -> ~16384
    expect(view.getInt16(2, true)).toBeGreaterThan(16000);
  });

  it("closes AudioContext and surfaces descriptive error when decoding fails", async () => {
    const closeMock = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      "AudioContext",
      vi.fn(function () {
        return {
          decodeAudioData: vi.fn().mockRejectedValue(new Error("Invalid codec")),
          close: closeMock,
        };
      }),
    );

    const webmBlob = new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" });
    await expect(convertBlobToPcm16(webmBlob)).rejects.toThrow(
      "Unable to decode recorded audio into PCM format.",
    );
    expect(closeMock).toHaveBeenCalledTimes(1);
  });
});
