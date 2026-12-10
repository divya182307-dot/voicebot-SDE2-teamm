export interface PcmConversionResult {
  pcmData: Uint8Array;
  sampleRate: number;
  channels: number;
  sampleWidth: number;
  durationMs: number;
}

const TARGET_SAMPLE_RATE = 16000;
const TARGET_CHANNELS = 1;
const TARGET_SAMPLE_WIDTH = 2;

function getAudioContextConstructor(): typeof AudioContext | undefined {
  return (
    globalThis.AudioContext ||
    (globalThis as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext
  );
}

async function readBlobArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === "function") {
    return blob.arrayBuffer();
  }
  return new Response(blob).arrayBuffer();
}

function downmixToMono(audioBuffer: AudioBuffer): Float32Array {
  const { numberOfChannels, length } = audioBuffer;
  if (numberOfChannels <= 1) {
    return audioBuffer.getChannelData(0);
  }

  const mono = new Float32Array(length);
  for (let ch = 0; ch < numberOfChannels; ch += 1) {
    const channelData = audioBuffer.getChannelData(ch);
    for (let i = 0; i < length; i += 1) {
      mono[i] += channelData[i] / numberOfChannels;
    }
  }
  return mono;
}

function linearResample(
  samples: Float32Array,
  inRate: number,
  outRate: number,
): Float32Array {
  if (inRate === outRate || samples.length === 0) {
    return samples;
  }

  const ratio = outRate / inRate;
  const outLength = Math.max(1, Math.round(samples.length * ratio));
  const resampled = new Float32Array(outLength);

  for (let i = 0; i < outLength; i += 1) {
    const srcPos = i / ratio;
    const idx = Math.floor(srcPos);
    const alpha = srcPos - idx;
    if (idx + 1 < samples.length) {
      resampled[i] = (1 - alpha) * samples[idx] + alpha * samples[idx + 1];
    } else {
      resampled[i] = samples[Math.min(idx, samples.length - 1)];
    }
  }

  return resampled;
}

async function resampleAndDownmix(
  audioBuffer: AudioBuffer,
  targetSampleRate: number,
): Promise<Float32Array> {
  if (
    audioBuffer.sampleRate === targetSampleRate &&
    audioBuffer.numberOfChannels === TARGET_CHANNELS
  ) {
    return audioBuffer.getChannelData(0);
  }

  const OfflineCtx =
    globalThis.OfflineAudioContext ||
    (
      globalThis as unknown as {
        webkitOfflineAudioContext?: typeof OfflineAudioContext;
      }
    ).webkitOfflineAudioContext;

  if (typeof OfflineCtx === "function") {
    try {
      const targetLength = Math.max(
        1,
        Math.round((audioBuffer.length * targetSampleRate) / audioBuffer.sampleRate),
      );
      const offlineCtx = new OfflineCtx(
        TARGET_CHANNELS,
        targetLength,
        targetSampleRate,
      );
      const source = offlineCtx.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(offlineCtx.destination);
      source.start(0);
      const rendered = await offlineCtx.startRendering();
      return rendered.getChannelData(0);
    } catch {
      // Fall back to deterministic linear interpolation when OfflineAudioContext fails.
    }
  }

  const mono = downmixToMono(audioBuffer);
  return linearResample(mono, audioBuffer.sampleRate, targetSampleRate);
}

function float32ToPcmS16LE(samples: Float32Array): Uint8Array {
  const buffer = new ArrayBuffer(samples.length * TARGET_SAMPLE_WIDTH);
  const view = new DataView(buffer);

  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const int16 =
      clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    view.setInt16(i * 2, int16, true);
  }

  return new Uint8Array(buffer);
}

/**
 * Convert a browser-recorded audio Blob (e.g. WebM/Opus, WAV, or raw PCM)
 * into 16kHz mono 16-bit signed little-endian PCM bytes expected by the backend.
 */
export async function convertBlobToPcm16(
  blob: Blob,
  targetSampleRate = TARGET_SAMPLE_RATE,
): Promise<PcmConversionResult> {
  if (!blob || blob.size === 0) {
    throw new Error("No audio data was recorded.");
  }

  const normalizedType = (blob.type || "").toLowerCase().split(";")[0].trim();
  const arrayBuffer = await readBlobArrayBuffer(blob);

  if (arrayBuffer.byteLength === 0) {
    throw new Error("No audio data was recorded.");
  }

  if (normalizedType === "audio/pcm" || normalizedType === "audio/l16") {
    if (arrayBuffer.byteLength % TARGET_SAMPLE_WIDTH !== 0) {
      throw new Error("PCM audio payload is not aligned to 16-bit samples.");
    }
    const pcmData = new Uint8Array(arrayBuffer);
    const totalSamples = pcmData.byteLength / TARGET_SAMPLE_WIDTH;
    return {
      pcmData,
      sampleRate: targetSampleRate,
      channels: TARGET_CHANNELS,
      sampleWidth: TARGET_SAMPLE_WIDTH,
      durationMs: Math.round((totalSamples / targetSampleRate) * 1000),
    };
  }

  const AudioCtx = getAudioContextConstructor();
  if (typeof AudioCtx !== "function") {
    throw new Error(
      "Browser audio decoding (AudioContext) is not supported in this environment.",
    );
  }

  const audioContext = new AudioCtx();
  try {
    let decoded: AudioBuffer;
    try {
      decoded = await audioContext.decodeAudioData(arrayBuffer.slice(0));
    } catch (error) {
      throw new Error("Unable to decode recorded audio into PCM format.", {
        cause: error,
      });
    }

    if (decoded.length === 0) {
      throw new Error("Recorded audio contains no samples.");
    }

    const monoResampled = await resampleAndDownmix(decoded, targetSampleRate);
    if (monoResampled.length === 0) {
      throw new Error("Recorded audio contains no playable samples.");
    }

    const pcmData = float32ToPcmS16LE(monoResampled);
    return {
      pcmData,
      sampleRate: targetSampleRate,
      channels: TARGET_CHANNELS,
      sampleWidth: TARGET_SAMPLE_WIDTH,
      durationMs: Math.round((monoResampled.length / targetSampleRate) * 1000),
    };
  } finally {
    if (typeof audioContext.close === "function") {
      await audioContext.close().catch(() => {});
    }
  }
}
