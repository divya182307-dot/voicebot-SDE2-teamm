export interface Session {
  sessionId: string;
  status: "active" | "stopped";
  message: string;
  expired?: boolean;
}

export interface ApiError {
  message: string;
  statusCode?: number;
  code?: string;
}

export interface TranscriptMessage {
  id: number;
  speaker: "Student" | "AI Assistant";
  text: string;
  timestamp: string;

  // Transcript status
  type: "interim" | "final";

  // Speech recognition confidence score
  confidence: number;

  // Revision tracking
  revision: number;
  isRevised: boolean;
}

export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: ApiError;
}

export type WorkflowStepStatus = "pending" | "active" | "complete" | "rejected";

export interface WorkflowStep {
  id: string;
  label: string;
  status: WorkflowStepStatus;
}

export type LiveConnectionStatus = "connected" | "disconnected" | "reconnecting";

export type SessionEvent =
  | {
      id: number;
      type: "session";
      payload: Pick<Session, "sessionId" | "status"> & { expired?: boolean };
    }
  | { id: number; type: "workflow"; payload: WorkflowStep[] }
  | { id: number; type: "transcript"; payload: TranscriptMessage }
  | {
      id: number;
      type: "approval";
      payload: {
        message: string;
        action: string;
        reason: string;
        screenContextEnabled: boolean;
        approvalId?: string;
      };
    }
  | {
      id: number;
      type: "approval-decision";
      payload: { decision: "approved" | "rejected"; approvalId?: string };
    }
  | { id: number; type: "execution"; payload: { message: string; approvalId?: string } };

export type NewSessionEvent = SessionEvent extends infer Event
  ? Event extends SessionEvent
    ? Omit<Event, "id">
    : never
  : never;
