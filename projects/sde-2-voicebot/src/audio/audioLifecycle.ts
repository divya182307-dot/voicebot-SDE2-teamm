
export type AudioStatus = "idle" | "recording" | "paused" | "stopped";

export class AudioLifecycle {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];

  public status: AudioStatus = "idle";

  async start(deviceId?: string): Promise<void> {
    if (this.status === "recording" || this.status === "paused") {
      return;
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: deviceId ? { deviceId: { exact: deviceId } } : true,
      video: false,
    });

    try {
      this.stream = stream;
      this.chunks = [];

      const recorder = new MediaRecorder(stream);
      this.recorder = recorder;

      recorder.ondataavailable = (event: BlobEvent) => {
        if (event.data.size > 0) {
          this.chunks.push(event.data);
        }
      };

      recorder.start();
      this.status = "recording";
    } catch (error) {
      stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
      this.recorder = null;
      this.status = "idle";
      throw error;
    }
  }

  pause(): void {
    if (this.recorder?.state === "recording") {
      this.recorder.pause();
      this.status = "paused";
    }
  }

  resume(): void {
    if (this.recorder?.state === "paused") {
      this.recorder.resume();
      this.status = "recording";
    }
  }

  stop(): void {
    if (this.recorder && this.recorder.state !== "inactive") {
      this.recorder.stop();
    }

    this.stream?.getTracks().forEach((track) => track.stop());

    this.stream = null;
    this.status = "stopped";
  }

  async stopAndGetBlob(): Promise<Blob> {
    const recorder = this.recorder;

    if (!recorder) {
      this.stream?.getTracks().forEach((track) => track.stop());
      this.stream = null;
      this.status = "stopped";
      return new Blob(this.chunks);
    }

    try {
      if (recorder.state !== "inactive") {
        await new Promise<void>((resolve) => {
          if (typeof recorder.addEventListener === "function") {
            recorder.addEventListener("stop", () => resolve(), { once: true });
            recorder.stop();
          } else {
            const prevOnStop = recorder.onstop;
            recorder.onstop = function (event: Event) {
              if (typeof prevOnStop === "function") {
                prevOnStop.call(this, event);
              }
              resolve();
            };
            recorder.stop();
            if (recorder.state === "inactive") {
              resolve();
            }
          }
        });
      }
    } finally {
      this.stream?.getTracks().forEach((track) => track.stop());
      this.stream = null;
      this.status = "stopped";
    }

    return new Blob(this.chunks, {
      type: recorder.mimeType || "audio/webm",
    });
  }

  getAudioChunks(): Blob[] {
    return [...this.chunks];
  }
}
