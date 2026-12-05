import type { NewSessionEvent, SessionEvent } from "../types/session";

export type LiveEventHandler = (
  event: SessionEvent,
  delivery: { replayed: boolean },
) => void;

const BACKEND_SSE_EVENT_TYPES = [
  "start",
  "pause",
  "resume",
  "stop",
  "complete",
  "fail",
  "expire",
  "workflow",
  "transcript",
  "approval",
  "approval-decision",
  "execution",
] as const;

const STOPPED_BACKEND_STATES = new Set([
  "completed",
  "stopping",
  "failed",
  "expired",
]);

function normalizeSseEvent(
  rawData: unknown,
  fallbackSessionId: string,
): SessionEvent | null {
  if (!rawData || typeof rawData !== "object") {
    return null;
  }

  const raw = rawData as Record<string, unknown>;

  if (
    typeof raw.id === "number" &&
    Number.isInteger(raw.id) &&
    typeof raw.type === "string" &&
    "payload" in raw
  ) {
    return raw as SessionEvent;
  }

  const eventId = raw.event_id;
  const eventType = raw.event_type;
  if (
    typeof eventId !== "number" ||
    !Number.isInteger(eventId) ||
    typeof eventType !== "string"
  ) {
    return null;
  }

  if (
    eventType === "workflow" ||
    eventType === "transcript" ||
    eventType === "approval" ||
    eventType === "approval-decision" ||
    eventType === "execution"
  ) {
    return {
      id: eventId,
      type: eventType,
      payload: raw.payload,
    } as SessionEvent;
  }

  const sessionObj = (raw.session && typeof raw.session === "object"
    ? raw.session
    : {}) as { id?: string; state?: string };
  const resolvedSessionId =
    (typeof raw.session_id === "string" && raw.session_id) ||
    sessionObj.id ||
    fallbackSessionId;
  const state = typeof sessionObj.state === "string" ? sessionObj.state : "";

  const payload: { sessionId: string; status: "active" | "stopped"; expired?: boolean } = {
    sessionId: resolvedSessionId,
    status: STOPPED_BACKEND_STATES.has(state) ? "stopped" : "active",
  };
  if (state === "expired") {
    payload.expired = true;
  }

  return {
    id: eventId,
    type: "session",
    payload,
  };
}

export class RealLiveBackend {
  private source: EventSource | null = null;
  private listeners = new Set<LiveEventHandler>();
  private statusListeners = new Set<(status: "connected" | "disconnected" | "reconnecting") => void>();
  private lastEventId = 0;
  private connected = false;
  private isResuming = false;
  private sessionId: string;
  private streamToken: string | null = null;

  constructor(sessionId: string = "") {
    this.sessionId = sessionId;
  }

  setSessionId(sessionId: string): void {
    if (this.sessionId !== sessionId) {
      this.lastEventId = 0;
      this.isResuming = false;
      this.streamToken = null;
    }
    this.sessionId = sessionId;
  }

  setStreamToken(streamToken: string | null): void {
    this.streamToken = streamToken;
  }

  setLastEventId(eventId: number): void {
    if (Number.isInteger(eventId) && eventId >= 0) {
      this.lastEventId = eventId;
    }
  }

  connect(): void {
    if (this.source) {
      return;
    }

    if (typeof EventSource === "undefined") {
      this.setConnected(false, "disconnected");
      return;
    }

    const baseUrl = (import.meta.env.VITE_API_BASE_URL ?? "/api").replace(/\/$/, "");

    if (!this.sessionId) {
      this.setConnected(false, "disconnected");
      return;
    }

    const params = new URLSearchParams();
    if (this.lastEventId > 0) {
      params.set("last_event_id", String(this.lastEventId));
    }
    if (this.streamToken) {
      params.set("stream_token", this.streamToken);
    }

    const queryString = params.toString();
    const url = `${baseUrl}/sessions/${encodeURIComponent(this.sessionId)}/events/stream${queryString ? `?${queryString}` : ""}`;
    this.setConnected(false, "reconnecting");
    this.source = new EventSource(url);

    this.source.onopen = () => {
      this.setConnected(true, "connected");
    };

    const handleIncomingMessage = (message: Event) => {
      const msgEvent = message as MessageEvent;
      if (typeof msgEvent.data !== "string") {
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(msgEvent.data);
      } catch {
        return;
      }

      const event = normalizeSseEvent(parsed, this.sessionId);
      if (!event || !Number.isInteger(event.id) || event.id <= this.lastEventId) {
        return;
      }

      this.lastEventId = event.id;
      for (const listener of this.listeners) {
        listener(event, { replayed: this.isResuming });
      }
      this.isResuming = false;
    };

    this.source.onmessage = handleIncomingMessage;

    for (const namedEvent of BACKEND_SSE_EVENT_TYPES) {
      this.source.addEventListener(namedEvent, handleIncomingMessage);
    }

    this.source.addEventListener("replay-complete", () => {
      this.isResuming = false;
    });

    this.source.onerror = () => {
      this.setConnected(false, "reconnecting");
      this.isResuming = true;
    };
  }

  disconnect(): void {
    this.source?.close();
    this.source = null;
    this.isResuming = false;
    this.setConnected(false, "disconnected");
  }

  subscribe(handler: LiveEventHandler): () => void {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  subscribeStatus(
    handler: (status: "connected" | "disconnected" | "reconnecting") => void,
  ): () => void {
    this.statusListeners.add(handler);
    return () => this.statusListeners.delete(handler);
  }

  reconnect(): number {
    this.source?.close();
    this.source = null;
    this.connected = false;
    this.isResuming = true;
    this.connect();
    return 0;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  private setConnected(
    connected: boolean,
    status: "connected" | "disconnected" | "reconnecting",
  ): void {
    this.connected = connected;
    for (const listener of this.statusListeners) {
      listener(status);
    }
  }
}

export class MockLiveBackend {
  private listeners = new Map<LiveEventHandler, number>();
  private events: SessionEvent[] = [];
  private connected = false;

  connect(): void {
    this.connected = true;
  }

  disconnect(): void {
    this.connected = false;
  }

  subscribe(handler: LiveEventHandler): () => void {
    this.listeners.set(handler, 0);

    return () => {
      this.listeners.delete(handler);
    };
  }

  publish(event: NewSessionEvent): void {
    const publishedEvent: SessionEvent = {
      ...event,
      id: this.events.length + 1,
    };

    this.events.push(publishedEvent);

    if (this.connected) {
      this.deliver(publishedEvent, false);
    }
  }

  reconnect(): number {
    this.connected = true;
    let replayedEvents = 0;

    for (const event of this.events) {
      if ([...this.listeners.values()].some((lastEventId) => event.id > lastEventId)) {
        replayedEvents += 1;
      }

      this.deliver(event, true);
    }

    return replayedEvents;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  private deliver(event: SessionEvent, replayed: boolean): void {
    for (const [listener, lastEventId] of this.listeners) {
      if (event.id <= lastEventId) {
        continue;
      }

      listener(event, { replayed });
      this.listeners.set(listener, event.id);
    }
  }
}
