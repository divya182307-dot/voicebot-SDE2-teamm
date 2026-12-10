import { describe, expect, it, vi } from "vitest";
import { MockLiveBackend, RealLiveBackend } from "./liveBackend";
import type { NewSessionEvent, SessionEvent, WorkflowStep } from "../types/session";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  listeners = new Map<string, EventListener>();
  close = vi.fn();
  readonly url: string;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  emit(event: SessionEvent | Record<string, unknown>, eventName?: string): void {
    const message = {
      data: JSON.stringify(event),
      lastEventId: String((event as { id?: number; event_id?: number }).id ?? (event as { event_id?: number }).event_id ?? ""),
    } as MessageEvent;

    if (eventName) {
      this.listeners.get(eventName)?.(message);
    } else {
      this.onmessage?.(message);
    }
  }

  addEventListener(type: string, listener: EventListener): void {
    this.listeners.set(type, listener);
  }

  emitNamed(type: string): void {
    this.listeners.get(type)?.(new Event(type));
  }
}

describe("MockLiveBackend", () => {
  it("publishes events while connected", () => {
    const backend = new MockLiveBackend();
    const handler = vi.fn();
    backend.connect();
    backend.subscribe(handler);

    backend.publish({
      type: "workflow",
      payload: [{ id: "audio", label: "Capture audio", status: "complete" }],
    });

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("buffers events while disconnected and replays them on reconnect", async () => {
    vi.useFakeTimers();
    const backend = new MockLiveBackend();
    const handler = vi.fn();

    backend.connect();
    backend.subscribe(handler);
    backend.disconnect();

    const missedEvent: NewSessionEvent = {
      type: "approval",
      payload: {
        message: "Approval requested",
        action: "Execute the pending action",
        reason: "This action changes external state.",
        screenContextEnabled: false,
      },
    };
    backend.publish(missedEvent);

    expect(handler).not.toHaveBeenCalled();

    expect(backend.reconnect()).toBe(1);
    await vi.runAllTimersAsync();

    expect(handler).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("replays only missed events and never redelivers acknowledged events", async () => {
    vi.useFakeTimers();
    const backend = new MockLiveBackend();
    const handler = vi.fn();

    backend.connect();
    backend.subscribe(handler);

    const payload: WorkflowStep[] = [
      { id: "audio", label: "Capture audio", status: "active" },
    ];
    backend.publish({ type: "workflow", payload });
    backend.disconnect();
    backend.publish({
      type: "workflow",
      payload: [{ id: "audio", label: "Capture audio", status: "complete" }],
    });

    expect(backend.reconnect()).toBe(1);
    await vi.runAllTimersAsync();

    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler.mock.calls[0][1]).toEqual({ replayed: false });
    expect(handler.mock.calls[1][1]).toEqual({ replayed: true });
    expect(backend.reconnect()).toBe(0);
    vi.useRealTimers();
  });
});

describe("RealLiveBackend", () => {
  it("connects to /api/sessions/{id}/events/stream, normalizes named SSE payloads, and reconnects with last_event_id and stream_token", () => {
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);

    const backend = new RealLiveBackend("session/1");
    backend.setStreamToken("999.sig");
    const handler = vi.fn();
    const statuses: string[] = [];
    backend.subscribe(handler);
    backend.subscribeStatus((status) => statuses.push(status));
    backend.connect();

    const firstSource = FakeEventSource.instances[0];
    expect(firstSource.url).toBe("/api/sessions/session%2F1/events/stream?stream_token=999.sig");
    firstSource.onopen?.(new Event("open"));
    firstSource.emit(
      {
        event_id: 1,
        session_id: "session/1",
        event_type: "workflow",
        session: { id: "session/1", state: "active" },
        payload: [{ id: "audio", label: "Capture audio", status: "active" }],
      },
      "workflow",
    );

    firstSource.onerror?.(new Event("error"));
    backend.reconnect();
    const replaySource = FakeEventSource.instances[1];
    expect(replaySource.url).toBe(
      "/api/sessions/session%2F1/events/stream?last_event_id=1&stream_token=999.sig",
    );
    replaySource.onopen?.(new Event("open"));
    replaySource.emit(
      {
        event_id: 1,
        session_id: "session/1",
        event_type: "workflow",
        session: { id: "session/1", state: "active" },
        payload: [{ id: "audio", label: "Capture audio", status: "active" }],
      },
      "workflow",
    );
    replaySource.emit(
      {
        event_id: 2,
        session_id: "session/1",
        event_type: "workflow",
        session: { id: "session/1", state: "active" },
        payload: [{ id: "audio", label: "Capture audio", status: "complete" }],
      },
      "workflow",
    );
    replaySource.emitNamed("replay-complete");
    replaySource.emit(
      {
        event_id: 3,
        session_id: "session/1",
        event_type: "complete",
        session: { id: "session/1", state: "completed" },
      },
      "complete",
    );

    expect(handler).toHaveBeenCalledTimes(3);
    expect(handler.mock.calls[0][0]).toEqual({
      id: 1,
      type: "workflow",
      payload: [{ id: "audio", label: "Capture audio", status: "active" }],
    });
    expect(handler.mock.calls[1][0].id).toBe(2);
    expect(handler.mock.calls[1][1].replayed).toBe(true);
    expect(handler.mock.calls[2][0]).toEqual({
      id: 3,
      type: "session",
      payload: { sessionId: "session/1", status: "stopped" },
    });
    expect(handler.mock.calls[2][1].replayed).toBe(false);
    expect(statuses).toContain("reconnecting");
    expect(statuses.at(-1)).toBe("connected");
    expect(firstSource.close).toHaveBeenCalledOnce();

    backend.setSessionId("new-session");
    backend.reconnect();
    expect(FakeEventSource.instances[2].url).toBe("/api/sessions/new-session/events/stream");

    backend.disconnect();
    vi.unstubAllGlobals();
  });
});
