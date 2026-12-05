import { useEffect, useRef, useState } from "react";
import MicrophoneSelector from "./components/MicrophoneSelector";
import ScreenCapture from "./components/ScreenCapture";
import {
  AudioLifecycle,
  type AudioStatus,
} from "./audio/audioLifecycle";
import { convertBlobToPcm16 } from "./audio/pcmConverter";
import type {
  LiveConnectionStatus,
  TranscriptMessage,
  WorkflowStep,
} from "./types/session";
import { mockTranscript } from "./fixtures/transcript";
import { MockLiveBackend, RealLiveBackend } from "./api/liveBackend";
import {
  approveAction,
  getSession,
  getSessionEvents,
  getSessionWorkflow,
  getStreamToken,
  publishSessionEvent,
  rejectAction,
  startSession,
  startSessionWorkflow,
  stopSession,
  uploadSessionAudio,
  type BackendApprovalRequest,
} from "./api/api";
import "./App.css";

interface AppProps {
  backend?: MockLiveBackend | RealLiveBackend;
}

function mergeTranscriptMessage(
  previousMessages: TranscriptMessage[],
  incoming: TranscriptMessage
): TranscriptMessage[] {
  const existingIndex = previousMessages.findIndex(
    (message) => message.id === incoming.id
  );
  if (existingIndex === -1) {
    return [...previousMessages, incoming];
  }

  const existing = previousMessages[existingIndex];
  if (existing.type === "final" && incoming.type === "interim") {
    return previousMessages;
  }

  const shouldUpdate =
    (existing.type === "interim" && incoming.type === "final") ||
    incoming.revision > existing.revision ||
    (incoming.revision === existing.revision &&
      incoming.type === existing.type &&
      (incoming.text !== existing.text ||
        incoming.confidence !== existing.confidence ||
        incoming.isRevised !== existing.isRevised));

  if (!shouldUpdate) {
    return previousMessages;
  }

  const updated = [...previousMessages];
  updated[existingIndex] = incoming;
  return updated;
}

function buildWorkflowStepsForState(
  approvalStatus: "pending" | "active" | "complete" | "rejected",
  reasoningStatus: "pending" | "active" | "complete" = "complete"
): WorkflowStep[] {
  return [
    { id: "audio", label: "Capture audio", status: "complete" },
    { id: "transcript", label: "Build transcript", status: "complete" },
    { id: "reasoning", label: "Generate assistant response", status: reasoningStatus },
    { id: "approval", label: "Approval review", status: approvalStatus },
  ];
}

function App({ backend: injectedBackend }: AppProps = {}) {
  const [isSessionActive, setIsSessionActive] = useState(false);
  const [isSessionExpired, setIsSessionExpired] = useState(false);

  const [recordingStatus, setRecordingStatus] =
    useState<AudioStatus>("idle");

  const [isLoading, setIsLoading] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [selectedMicrophoneId, setSelectedMicrophoneId] = useState("");
  const [errorMessage, setErrorMessage] = useState("");

  // Screen context is OFF by default.
  const [isScreenContextEnabled, setIsScreenContextEnabled] =
    useState(false);

  // Internet connection status.
  const [isOnline, setIsOnline] = useState(navigator.onLine);

  const [liveConnectionStatus, setLiveConnectionStatus] =
    useState<LiveConnectionStatus>(
      import.meta.env.MODE === "test" && !injectedBackend
        ? "connected"
        : "disconnected"
    );
  const [workflowSteps, setWorkflowSteps] = useState<WorkflowStep[]>([
    { id: "audio", label: "Capture audio", status: "pending" },
    { id: "transcript", label: "Build transcript", status: "pending" },
    { id: "reasoning", label: "Generate assistant response", status: "pending" },
    { id: "approval", label: "Approval review", status: "pending" },
  ]);
  const [isApprovalOpen, setIsApprovalOpen] = useState(false);
  const [approvalDecision, setApprovalDecision] = useState("");
  const [pendingApprovalId, setPendingApprovalId] = useState<string | undefined>(undefined);
  const [approvalScreenContextEnabled, setApprovalScreenContextEnabled] =
    useState(false);
  const [approvalAction, setApprovalAction] = useState("execute the pending workflow action");
  const [approvalReason, setApprovalReason] = useState(
    "The action requires your explicit permission before execution."
  );
  const [executionCount, setExecutionCount] = useState(0);
  const [replayedEventCount, setReplayedEventCount] = useState(0);
  const [lastEventId, setLastEventId] = useState(0);
  const [sessionId, setSessionId] = useState("");
  const [messages, setMessages] = useState<TranscriptMessage[]>([
    ...(import.meta.env.MODE === "test" && !injectedBackend
      ? [mockTranscript[0], mockTranscript[1], mockTranscript[2], mockTranscript[4]]
      : []),
  ]);

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  useEffect(() => {
    if (!isApprovalOpen) {
      return;
    }

    const dialog = approvalDialogRef.current;
    const previousFocus = document.activeElement as HTMLElement | null;
    const focusableElements = () =>
      dialog?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      );

    focusableElements()?.[0]?.focus();

    const handleDialogKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsApprovalOpen(false);
        return;
      }

      if (event.key !== "Tab") {
        return;
      }

      const focusable = focusableElements();
      if (!focusable?.length) {
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];

      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", handleDialogKeyDown);

    return () => {
      document.removeEventListener("keydown", handleDialogKeyDown);
      if (previousFocus?.isConnected) {
        previousFocus.focus();
      }
    };
  }, [isApprovalOpen]);

  const audioLifecycle = useRef<AudioLifecycle | null>(null);
  const liveBackend = useRef<MockLiveBackend | RealLiveBackend | null>(null);
  const reconnectTimer = useRef<number | null>(null);
  const recordingStartVersion = useRef(0);
  const audioUploadVersion = useRef(0);
  const workflowStepsRef = useRef(workflowSteps);
  const messagesRef = useRef(messages);
  const isScreenContextEnabledRef = useRef(isScreenContextEnabled);
  const executedApprovalIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    workflowStepsRef.current = workflowSteps;
  }, [workflowSteps]);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);
  useEffect(() => {
    isScreenContextEnabledRef.current = isScreenContextEnabled;
  }, [isScreenContextEnabled]);
  const approvalDialogRef = useRef<HTMLElement | null>(null);

  if (liveBackend.current === null) {
    liveBackend.current =
      injectedBackend ??
      (import.meta.env.MODE === "test"
        ? new MockLiveBackend()
        : new RealLiveBackend());
  }

  useEffect(() => {
    const backend = liveBackend.current!;
    if (backend instanceof MockLiveBackend) {
      backend.connect();
    }

    const unsubscribe = backend.subscribe((event, delivery) => {
      if (event.type === "session") {
        const active = event.payload.status === "active";
        const expired = Boolean(event.payload.expired);
        setIsSessionActive(active);
        setIsSessionExpired(expired);
        setSessionId(event.payload.sessionId);

        if (!active && backend instanceof RealLiveBackend) {
          window.sessionStorage.removeItem("voicebot.activeSessionId");
          setPendingApprovalId(undefined);
          setIsApprovalOpen(false);
          if (expired) {
            backend.disconnect();
            setLiveConnectionStatus("disconnected");
            setErrorMessage("This session has expired. Click Start Session to start a new session.");
          }
        }
      }

      setLastEventId(event.id);

      if (event.type === "workflow") {
        setWorkflowSteps(event.payload);
      } else if (event.type === "transcript") {
        setMessages((previousMessages) =>
          mergeTranscriptMessage(previousMessages, event.payload)
        );
      } else if (event.type === "approval") {
        setApprovalScreenContextEnabled(event.payload.screenContextEnabled);
        setApprovalAction(event.payload.action || event.payload.message);
        setApprovalReason(
          event.payload.reason || "This action requires your explicit approval."
        );
        setPendingApprovalId(event.payload.approvalId);
        if (!delivery.replayed) setIsApprovalOpen(true);
      } else if (event.type === "approval-decision") {
        setApprovalDecision(
          event.payload.decision === "approved"
            ? "Approved"
            : "Rejected: execution was not started"
        );
        setPendingApprovalId(undefined);
        setIsApprovalOpen(false);
      } else if (event.type === "execution") {
        const execKey = event.payload.approvalId || `event-${event.id}`;
        if (!executedApprovalIdsRef.current.has(execKey)) {
          executedApprovalIdsRef.current.add(execKey);
          setExecutionCount((count) => count + 1);
        }
      }

      if (delivery.replayed) {
        setReplayedEventCount((count) => count + 1);
      }
    });
    const unsubscribeStatus =
      backend instanceof RealLiveBackend
        ? backend.subscribeStatus(setLiveConnectionStatus)
        : () => {};

    return () => {
      if (reconnectTimer.current !== null) {
        window.clearTimeout(reconnectTimer.current);
      }
      audioUploadVersion.current += 1;
      audioLifecycle.current?.stop();
      unsubscribe();
      unsubscribeStatus();
      backend.disconnect();
    };
  }, []);

  useEffect(() => {
    if (import.meta.env.MODE === "test" && !injectedBackend) return;

    const backend = liveBackend.current;
    if (!(backend instanceof RealLiveBackend)) return;

    let cancelled = false;
    const savedSessionId = window.sessionStorage.getItem("voicebot.activeSessionId");
    if (!savedSessionId) return;

    const restoreSession = async () => {
      const sessionRes = await getSession(savedSessionId);
      if (cancelled) return;

      if (!sessionRes.success || !sessionRes.data) {
        if (sessionRes.error?.statusCode === 404) {
          window.sessionStorage.removeItem("voicebot.activeSessionId");
        } else {
          setErrorMessage(sessionRes.error?.message || "Unable to restore session.");
        }
        return;
      }

      if (sessionRes.data.status !== "active") {
        window.sessionStorage.removeItem("voicebot.activeSessionId");
        if (sessionRes.data.expired) {
          setIsSessionExpired(true);
          setIsSessionActive(false);
          setSessionId(savedSessionId);
          setErrorMessage("Your previous session expired. Click Start Session to start a new session.");
        }
        return;
      }

      setIsSessionExpired(false);
      setSessionId(savedSessionId);
      setIsSessionActive(true);
      backend.setSessionId(savedSessionId);

      const tokenRes = await getStreamToken(savedSessionId);
      if (cancelled) return;

      if (tokenRes.success && tokenRes.data?.stream_token) {
        backend.setStreamToken(tokenRes.data.stream_token);
      }

      const eventsRes = await getSessionEvents(savedSessionId);
      if (cancelled) return;

      let restoredMessages: TranscriptMessage[] = [];
      let restoredWorkflowSteps: WorkflowStep[] | null = null;
      let restoredDecision = "";
      let maxEventId = 0;

      if (eventsRes.success && Array.isArray(eventsRes.data?.events)) {
        for (const ev of eventsRes.data.events) {
          if (typeof ev.event_id === "number" && ev.event_id > maxEventId) {
            maxEventId = ev.event_id;
          }
          if (ev.event_type === "transcript" && ev.payload && typeof ev.payload === "object") {
            restoredMessages = mergeTranscriptMessage(
              restoredMessages,
              ev.payload as TranscriptMessage
            );
          } else if (ev.event_type === "workflow" && Array.isArray(ev.payload)) {
            restoredWorkflowSteps = ev.payload as WorkflowStep[];
          } else if (ev.event_type === "execution" && ev.payload && typeof ev.payload === "object") {
            const payloadObj = ev.payload as { approvalId?: string };
            const execKey = payloadObj.approvalId || `event-${ev.event_id}`;
            executedApprovalIdsRef.current.add(execKey);
          } else if (ev.event_type === "approval-decision" && ev.payload && typeof ev.payload === "object") {
            const decisionPayload = ev.payload as { decision?: string };
            restoredDecision =
              decisionPayload.decision === "approved"
                ? "Approved"
                : "Rejected: execution was not started";
          } else if (ev.event_type === "approval") {
            restoredDecision = "";
          }
        }

        if (maxEventId > 0) {
          setLastEventId(maxEventId);
          backend.setLastEventId(maxEventId);
        }
        if (restoredMessages.length > 0) {
          setMessages(restoredMessages);
        }
        if (executedApprovalIdsRef.current.size > 0) {
          setExecutionCount(executedApprovalIdsRef.current.size);
        }
        if (restoredDecision) {
          setApprovalDecision(restoredDecision);
        }
      }

      const workflowRes = await getSessionWorkflow(savedSessionId);
      if (cancelled) return;

      const pending = workflowRes.success
        ? workflowRes.data?.pending_approvals?.[0]
        : undefined;

      if (pending?.approval_id) {
        setPendingApprovalId(pending.approval_id);
        setApprovalAction(
          pending.action_summary || "Execute the pending workflow action"
        );
        setApprovalReason(
          `Backend workflow flagged this ${pending.risk_level || "sensitive"} tool action${pending.tool_name ? ` (${pending.tool_name})` : ""} for explicit approval.`
        );
        setApprovalScreenContextEnabled(isScreenContextEnabledRef.current);
        setWorkflowSteps(buildWorkflowStepsForState("active"));
        setIsApprovalOpen(true);
      } else if (workflowRes.success && workflowRes.data?.status === "succeeded") {
        setPendingApprovalId(undefined);
        setIsApprovalOpen(false);
        setApprovalDecision("Approved");
        setWorkflowSteps(buildWorkflowStepsForState("complete"));
      } else if (workflowRes.success && workflowRes.data?.status === "cancelled") {
        setPendingApprovalId(undefined);
        setIsApprovalOpen(false);
        setApprovalDecision("Rejected: execution was not started");
        setWorkflowSteps(buildWorkflowStepsForState("rejected"));
      } else {
        setPendingApprovalId(undefined);
        setIsApprovalOpen(false);
        if (restoredWorkflowSteps) {
          setWorkflowSteps(restoredWorkflowSteps);
        }
      }

      backend.connect();
    };

    void restoreSession().catch((error) => {
      if (!cancelled) {
        setErrorMessage(
          error instanceof Error ? error.message : "Session recovery failed."
        );
      }
    });

    return () => {
      cancelled = true;
    };
  }, [injectedBackend]);

  if (audioLifecycle.current === null) {
    audioLifecycle.current = new AudioLifecycle();
  }

  const publishWorkflow = async (steps: WorkflowStep[], targetSessionId = sessionId) => {
    if (liveBackend.current instanceof MockLiveBackend) {
      liveBackend.current.publish({ type: "workflow", payload: steps });
      return;
    }

    if (targetSessionId) {
      const response = await publishSessionEvent(targetSessionId, {
        type: "workflow",
        payload: steps,
      });
      if (!response.success) {
        setErrorMessage(response.error?.message || "Unable to update workflow.");
      }
    }
  };

  // Start a real session or create the mock session in tests.
  const handleStart = async () => {
    audioUploadVersion.current += 1;
    executedApprovalIdsRef.current.clear();
    setIsTranscribing(false);
    setIsLoading(true);
    setErrorMessage("");

    if (liveBackend.current instanceof MockLiveBackend) {
      liveBackend.current.publish({
        type: "session",
        payload: { sessionId: "mock-session-001", status: "active" },
      });
      setIsLoading(false);
      await publishWorkflow([
        { id: "audio", label: "Capture audio", status: "active" },
        { id: "transcript", label: "Build transcript", status: "pending" },
        { id: "reasoning", label: "Generate assistant response", status: "pending" },
        { id: "approval", label: "Approval review", status: "pending" },
      ]);
      return;
    }

    const response = await startSession();
    if (!response.success || !response.data) {
      setErrorMessage(response.error?.message || "Unable to start session.");
      setIsLoading(false);
      return;
    }

    if (liveBackend.current instanceof RealLiveBackend) {
      setIsSessionExpired(false);
      setMessages([]);
      setExecutionCount(0);
      setReplayedEventCount(0);
      setLastEventId(0);
      setApprovalDecision("");
      setPendingApprovalId(undefined);
      setIsApprovalOpen(false);
      setSessionId(response.data.sessionId);
      window.sessionStorage.setItem("voicebot.activeSessionId", response.data.sessionId);
      setIsSessionActive(true);
      liveBackend.current.setSessionId(response.data.sessionId);
      const tokenRes = await getStreamToken(response.data.sessionId);
      if (tokenRes.success && tokenRes.data?.stream_token) {
        liveBackend.current.setStreamToken(tokenRes.data.stream_token);
      }
      liveBackend.current.connect();
    }

    await publishWorkflow([
      { id: "audio", label: "Capture audio", status: "active" },
      { id: "transcript", label: "Build transcript", status: "pending" },
      { id: "reasoning", label: "Generate assistant response", status: "pending" },
      { id: "approval", label: "Approval review", status: "pending" },
    ], response.data.sessionId);
    setIsLoading(false);
  };

  // Stop recording and the backend session.
  const handleStop = async () => {
    recordingStartVersion.current += 1;
    audioUploadVersion.current += 1;
    setIsTranscribing(false);

    if (recordingStatus === "recording" || recordingStatus === "paused") {
      audioLifecycle.current!.stop();
      setRecordingStatus("stopped");
    }

    setIsLoading(true);
    setErrorMessage("");
    const response = await stopSession(sessionId);
    setIsLoading(false);

    if (!response.success) {
      setErrorMessage(response.error?.message || "Unable to stop session.");
      return;
    }

    setIsSessionActive(false);
    window.sessionStorage.removeItem("voicebot.activeSessionId");
    executedApprovalIdsRef.current.clear();
    setPendingApprovalId(undefined);
    setIsApprovalOpen(false);
    if (liveBackend.current instanceof MockLiveBackend) {
      liveBackend.current.publish({
        type: "session",
        payload: { sessionId: response.data?.sessionId || sessionId || "mock-session-001", status: "stopped" },
      });
    } else {
      liveBackend.current?.disconnect();
      setLiveConnectionStatus("disconnected");
    }
  };

  // Start recording.
  const handleStartRecording = async () => {
    const startVersion = recordingStartVersion.current;
    setIsLoading(true);
    setErrorMessage("");

    try {
      await audioLifecycle.current!.start(selectedMicrophoneId || undefined);

      if (startVersion !== recordingStartVersion.current) {
        audioLifecycle.current!.stop();
        setRecordingStatus("stopped");
        return;
      }

      setRecordingStatus("recording");
      const currentSteps = workflowStepsRef.current;
      if (isSessionActive && currentSteps[0]?.status === "active") {
        await publishWorkflow([
          { ...currentSteps[0], status: "complete" },
          { ...currentSteps[1], status: "active" },
          ...currentSteps.slice(2),
        ]);
      }
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : "Unable to start recording."
      );
    } finally {
      setIsLoading(false);
    }
  };

  // Pause recording.
  const handlePauseRecording = () => {
    audioLifecycle.current!.pause();
    setRecordingStatus(audioLifecycle.current!.status);
  };

  // Resume recording.
  const handleResumeRecording = () => {
    audioLifecycle.current!.resume();
    setRecordingStatus(audioLifecycle.current!.status);
  };

  const handleDisconnectLiveBackend = () => {
    liveBackend.current!.disconnect();
    setLiveConnectionStatus("disconnected");
  };

  const handleReconnectLiveBackend = () => {
    if (liveBackend.current instanceof RealLiveBackend) {
      const backend = liveBackend.current;
      if (sessionId) {
        void getStreamToken(sessionId).then((tokenRes) => {
          if (tokenRes.success && tokenRes.data?.stream_token) {
            backend.setStreamToken(tokenRes.data.stream_token);
          }
          backend.reconnect();
        });
      } else {
        backend.reconnect();
      }
      return;
    }

    setLiveConnectionStatus("reconnecting");

    reconnectTimer.current = window.setTimeout(() => {
      const replayed = liveBackend.current!.reconnect();
      setReplayedEventCount(replayed);
      setLiveConnectionStatus("connected");
      reconnectTimer.current = null;
    }, 300);
  };

  const getLatestFinalizedTranscript = (): string => {
    const finalized = messagesRef.current.filter(
      (message) => message.type === "final" && message.text.trim().length > 0
    );
    if (finalized.length === 0) {
      return "";
    }

    const latestStudent = [...finalized]
      .reverse()
      .find((message) => message.speaker === "Student");
    return (latestStudent ?? finalized[finalized.length - 1]).text.trim();
  };

  const handleExpiredError = (error?: { code?: string; message?: string }) => {
    if (error?.code !== "SESSION_EXPIRED") {
      return false;
    }

    setIsSessionExpired(true);
    setIsSessionActive(false);
    setPendingApprovalId(undefined);
    setIsApprovalOpen(false);
    window.sessionStorage.removeItem("voicebot.activeSessionId");
    if (liveBackend.current instanceof RealLiveBackend) {
      liveBackend.current.disconnect();
      setLiveConnectionStatus("disconnected");
    }
    setErrorMessage(
      error.message || "This session has expired. Click Start Session to start a new session."
    );
    return true;
  };

  const applyPendingApproval = (approval: BackendApprovalRequest) => {
    setPendingApprovalId(approval.approval_id);
    if (approval.action_summary) {
      setApprovalAction(approval.action_summary);
    }
    if (approval.risk_level || approval.tool_name) {
      const riskLabel = approval.risk_level || "sensitive";
      const toolLabel = approval.tool_name ? ` (${approval.tool_name})` : "";
      setApprovalReason(
        `Backend workflow flagged this ${riskLabel} tool action${toolLabel} for explicit approval.`
      );
    }
  };

  const triggerWorkflowForTranscript = async (
    targetSessionId: string,
    transcriptText: string
  ): Promise<boolean> => {
    if (!(liveBackend.current instanceof RealLiveBackend)) {
      return false;
    }

    const trimmed = transcriptText.trim();
    if (!targetSessionId || !trimmed) {
      return false;
    }

    setWorkflowSteps(buildWorkflowStepsForState("pending", "active"));
    setIsLoading(true);
    setErrorMessage("");
    const screenEnabled = isScreenContextEnabledRef.current;
    let workflowRes = await startSessionWorkflow(
      targetSessionId,
      trimmed,
      screenEnabled
    );

    if (!workflowRes.success && workflowRes.error?.statusCode === 409) {
      workflowRes = await getSessionWorkflow(targetSessionId);
    }
    setIsLoading(false);

    if (!workflowRes.success || !workflowRes.data) {
      if (!handleExpiredError(workflowRes.error)) {
        setErrorMessage(
          workflowRes.error?.message || "Unable to start backend workflow."
        );
      }
      return false;
    }

    const pendingApproval = workflowRes.data.pending_approvals?.[0];
    if (pendingApproval?.approval_id) {
      applyPendingApproval(pendingApproval);
      setApprovalDecision("");
      setApprovalScreenContextEnabled(screenEnabled);
      setWorkflowSteps(buildWorkflowStepsForState("active"));
      setIsApprovalOpen(true);
      return true;
    }

    if (
      workflowRes.data.status === "completed" ||
      workflowRes.data.status === "succeeded"
    ) {
      setPendingApprovalId(undefined);
      setIsApprovalOpen(false);
      setWorkflowSteps(buildWorkflowStepsForState("complete"));
      return true;
    }

    setErrorMessage(
      "Backend workflow did not return a pending approval ID or completed status."
    );
    return false;
  };

  const handleAdvanceWorkflow = async () => {
    const activeIndex = workflowSteps.findIndex(
      (step) => step.status === "active"
    );

    if (
      activeIndex === -1 ||
      workflowSteps[activeIndex]?.id === "approval"
    ) {
      return;
    }

    if (
      liveBackend.current instanceof RealLiveBackend &&
      workflowSteps[activeIndex]?.id === "reasoning"
    ) {
      if (!sessionId) {
        setErrorMessage("Start a session before starting the backend workflow.");
        return;
      }

      const finalizedTranscript = getLatestFinalizedTranscript();
      if (!finalizedTranscript) {
        setErrorMessage("A finalized transcript is required before starting the backend workflow.");
        return;
      }

      await triggerWorkflowForTranscript(sessionId, finalizedTranscript);
      return;
    }

    const updatedSteps = workflowSteps.map((step, index) => {
      if (index < activeIndex) {
        return { ...step, status: "complete" as const };
      }

      if (index === activeIndex) {
        return { ...step, status: "complete" as const };
      }

      if (index === activeIndex + 1) {
        return { ...step, status: "active" as const };
      }

      return step;
    });

    await publishWorkflow(updatedSteps);
  };

  const handleOpenApproval = async () => {
    if (!workflowSteps.some((step) => step.id === "approval" && step.status === "active")) {
      return;
    }

    setApprovalDecision("");

    if (liveBackend.current instanceof MockLiveBackend) {
      liveBackend.current.publish({
        type: "approval",
        payload: {
          message: "The assistant is requesting permission to save a study plan.",
          action: "Save a study plan generated from this session's transcript",
          reason: "Saving creates persistent study-plan content from your transcript, so review it before it is added to your account.",
          screenContextEnabled: isScreenContextEnabled,
        },
      });
      return;
    }

    if (!sessionId) {
      setErrorMessage("Start a session before requesting approval.");
      return;
    }

    let resolvedAction = approvalAction;
    let resolvedReason = approvalReason;

    if (!pendingApprovalId) {
      setIsLoading(true);
      const existingWorkflow = await getSessionWorkflow(sessionId);
      let pendingApproval = existingWorkflow.data?.pending_approvals?.[0];

      if (!pendingApproval?.approval_id) {
        const finalizedTranscript = getLatestFinalizedTranscript();
        if (!finalizedTranscript) {
          setIsLoading(false);
          setErrorMessage("A finalized transcript is required before requesting backend approval.");
          return;
        }
        const startedWorkflow = await startSessionWorkflow(
          sessionId,
          finalizedTranscript,
          isScreenContextEnabled
        );
        if (!startedWorkflow.success || !startedWorkflow.data) {
          setIsLoading(false);
          setErrorMessage(startedWorkflow.error?.message || "Unable to retrieve backend approval.");
          return;
        }
        pendingApproval = startedWorkflow.data.pending_approvals?.[0];
      }

      setIsLoading(false);

      if (!pendingApproval?.approval_id) {
        setErrorMessage("No pending approval ID was returned by the backend workflow.");
        return;
      }

      if (pendingApproval.action_summary) {
        resolvedAction = pendingApproval.action_summary;
      }
      if (pendingApproval.risk_level || pendingApproval.tool_name) {
        const riskLabel = pendingApproval.risk_level || "sensitive";
        const toolLabel = pendingApproval.tool_name ? ` (${pendingApproval.tool_name})` : "";
        resolvedReason = `Backend workflow flagged this ${riskLabel} tool action${toolLabel} for explicit approval.`;
      }
      applyPendingApproval(pendingApproval);
    }

    setApprovalScreenContextEnabled(isScreenContextEnabled);
    setApprovalAction(resolvedAction);
    setApprovalReason(resolvedReason);
    setIsApprovalOpen(true);
  };

  const handleApprove = async () => {
    if (liveBackend.current instanceof RealLiveBackend && sessionId) {
      if (!pendingApprovalId) {
        setErrorMessage("No pending approval ID was found for this workflow.");
        return;
      }
      const currentApprovalId = pendingApprovalId;
      setIsLoading(true);
      const response = await approveAction(sessionId, currentApprovalId);
      setIsLoading(false);
      if (!response.success) {
        if (!handleExpiredError(response.error)) {
          setErrorMessage(response.error?.message || "Unable to approve action.");
        }
        return;
      }
      setApprovalDecision("Approved");
      if (!executedApprovalIdsRef.current.has(currentApprovalId)) {
        executedApprovalIdsRef.current.add(currentApprovalId);
        setExecutionCount((count) => count + 1);
      }
      setPendingApprovalId(undefined);
      setIsApprovalOpen(false);
      setWorkflowSteps(buildWorkflowStepsForState("complete"));
      return;
    } else if (liveBackend.current instanceof MockLiveBackend) {
      liveBackend.current.publish({
        type: "execution",
        payload: { message: "Approved action execution started." },
      });
      liveBackend.current.publish({
        type: "approval-decision",
        payload: { decision: "approved" },
      });
    }
    await publishWorkflow(
      workflowSteps.map((step) =>
        step.status === "pending" || step.status === "active"
          ? { ...step, status: "complete" as const }
          : step
      )
    );
  };

  const handleReject = async () => {
    if (liveBackend.current instanceof RealLiveBackend && sessionId) {
      if (!pendingApprovalId) {
        setErrorMessage("No pending approval ID was found for this workflow.");
        return;
      }
      setIsLoading(true);
      const response = await rejectAction(sessionId, pendingApprovalId);
      setIsLoading(false);
      if (!response.success) {
        if (!handleExpiredError(response.error)) {
          setErrorMessage(response.error?.message || "Unable to reject action.");
        }
        return;
      }
      setApprovalDecision("Rejected: execution was not started");
      setPendingApprovalId(undefined);
      setIsApprovalOpen(false);
      setWorkflowSteps(buildWorkflowStepsForState("rejected"));
      return;
    } else if (liveBackend.current instanceof MockLiveBackend) {
      liveBackend.current.publish({
        type: "approval-decision",
        payload: { decision: "rejected" },
      });
    }
    await publishWorkflow(
      workflowSteps.map((step) =>
        step.status === "active" || step.status === "pending"
          ? { ...step, status: "rejected" as const }
          : step
      )
    );
  };

  // Stop recording, convert WebM audio to PCM, and upload to backend transcription.
  const handleStopRecording = async () => {
    if (
      isTranscribing ||
      (recordingStatus !== "recording" && recordingStatus !== "paused")
    ) {
      return;
    }

    const uploadVersion = audioUploadVersion.current;
    setIsTranscribing(true);
    setErrorMessage("");

    try {
      const recordedBlob = await audioLifecycle.current!.stopAndGetBlob();
      setRecordingStatus("stopped");

      if (uploadVersion !== audioUploadVersion.current) {
        return;
      }

      if (liveBackend.current instanceof MockLiveBackend) {
        return;
      }

      if (!sessionId) {
        setErrorMessage("Start a session before transcribing recorded audio.");
        return;
      }

      if (!recordedBlob || recordedBlob.size === 0) {
        setErrorMessage("No audio data was recorded.");
        return;
      }

      const pcmAudio = await convertBlobToPcm16(recordedBlob);
      if (uploadVersion !== audioUploadVersion.current) {
        return;
      }

      const response = await uploadSessionAudio(sessionId, pcmAudio.pcmData, {
        sampleRate: pcmAudio.sampleRate,
        channels: pcmAudio.channels,
      });

      if (uploadVersion !== audioUploadVersion.current) {
        return;
      }

      if (!response.success || !response.data) {
        if (!handleExpiredError(response.error)) {
          setErrorMessage(
            response.error?.message || "Unable to transcribe recorded audio."
          );
        }
        return;
      }

      if (response.data.messages?.length) {
        setMessages((previousMessages) =>
          response.data!.messages.reduce(
            (acc, msg) => mergeTranscriptMessage(acc, msg),
            previousMessages
          )
        );
      }

      const transcribedText =
        response.data.transcript.trim() ||
        [...(response.data.messages || [])]
          .reverse()
          .find((m) => m.type === "final" && m.text.trim())?.text.trim() ||
        "";

      if (transcribedText) {
        await triggerWorkflowForTranscript(sessionId, transcribedText);
      }
    } catch (error) {
      setRecordingStatus("stopped");
      if (uploadVersion === audioUploadVersion.current) {
        setErrorMessage(
          error instanceof Error
            ? error.message
            : "Unable to process recorded audio."
        );
      }
    } finally {
      if (uploadVersion === audioUploadVersion.current) {
        setIsTranscribing(false);
      }
    }
  };

  // Add transcript message.
  const handleAddMessage = async () => {
    const newMessage: TranscriptMessage = {
      id: Math.max(0, ...messagesRef.current.map((message) => message.id)) + 1,
      speaker: "AI Assistant",
      text: "Here is another example of an AI-generated transcript message.",
      timestamp: new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      }),
      type: "final",
      confidence: 0.95,
      revision: 1,
      isRevised: false,
    };

    if (liveBackend.current instanceof MockLiveBackend) {
      liveBackend.current.publish({
        type: "transcript",
        payload: newMessage,
      });
    } else if (sessionId) {
      const response = await publishSessionEvent(sessionId, {
        type: "transcript",
        payload: newMessage,
      });
      if (!response.success) {
        setErrorMessage(response.error?.message || "Unable to publish transcript.");
        return;
      }
      if (isSessionActive) {
        await triggerWorkflowForTranscript(sessionId, newMessage.text);
      }
    }
  };

  // Finalize interim transcript.
  const handleFinalizeTranscript = async () => {
    const interimMessages = messages.filter(
      (message) => message.type === "interim"
    );
    if (interimMessages.length === 0) {
      return;
    }

    const finalizedMessages: TranscriptMessage[] = interimMessages.map(
      (message) => ({
        ...message,
        type: "final",
        confidence: 0.94,
        revision: message.revision + 1,
        isRevised: true,
      })
    );

    const finalizedById = new Map(
      finalizedMessages.map((message) => [message.id, message])
    );

    setMessages((previousMessages) =>
      previousMessages.map(
        (message) => finalizedById.get(message.id) ?? message
      )
    );

    if (liveBackend.current instanceof MockLiveBackend) {
      for (const finalized of finalizedMessages) {
        liveBackend.current.publish({
          type: "transcript",
          payload: finalized,
        });
      }
    } else if (sessionId) {
      for (const finalized of finalizedMessages) {
        const response = await publishSessionEvent(sessionId, {
          type: "transcript",
          payload: finalized,
        });
        if (!response.success) {
          setErrorMessage(
            response.error?.message || "Unable to finalize transcript."
          );
          return;
        }
      }

      const latestFinalized =
        [...finalizedMessages]
          .reverse()
          .find((m) => m.speaker === "Student" && m.text.trim()) ??
        finalizedMessages[finalizedMessages.length - 1];
      if (isSessionActive && latestFinalized?.text.trim()) {
        await triggerWorkflowForTranscript(sessionId, latestFinalized.text);
      }
    }
  };

  return (
    <div className="app-container">
      <header className="app-header">
        <h1>Academia AI Voice Co-Pilot</h1>
        <p>Your AI-powered academic voice assistant</p>
      </header>

      <main className="app-main">

        {/* Offline warning */}
        {!isOnline && (
          <div
            role="alert"
            style={{
              backgroundColor: "#ffe0e0",
              color: "#b00020",
              padding: "12px",
              borderRadius: "8px",
              marginBottom: "15px",
            }}
          >
            You are offline. Please check your internet connection.
          </div>
        )}

        {/* Backend mode */}
        <div className="mock-banner">
          <strong>
            {import.meta.env.MODE === "test"
              ? "Test Mock Backend Session and Event Stream Active"
              : "Live Backend API and Event Stream"}
          </strong>
          <p>
            {import.meta.env.MODE === "test"
              ? "Tests use an in-memory event stream."
              : "Session, workflow, approval, and transcript updates use the configured backend."}
          </p>
        </div>

        {/* Session controls */}
        <section className="session-section">
          <h2>Session Controls</h2>

          <p>
            Session Status:{" "}
            {isSessionActive
              ? "active"
              : isSessionExpired
                ? "expired"
                : "stopped"}
          </p>
          {sessionId && <p>Session ID: {sessionId}</p>}

          <div className="session-buttons">
            <button
              type="button"
              onClick={handleStart}
              disabled={isSessionActive}
            >
              Start Session
            </button>

            <button
              type="button"
              onClick={handleStop}
              disabled={!isSessionActive}
            >
              Stop Session
            </button>
          </div>

          {isSessionActive && (
            <p role="status">Session started successfully</p>
          )}

          {!isSessionActive && isSessionExpired && (
            <p role="status">
              Session expired. Click Start Session to start a new session.
            </p>
          )}

          {!isSessionActive && !isSessionExpired && (
            <p role="status">Session stopped successfully</p>
          )}
        </section>

        {/* Voice recording controls */}
        <section className="recording-section">
          <h2>Voice Recording Controls</h2>

          <p>
            Recording Status: <strong>{recordingStatus}</strong>
          </p>

          {recordingStatus === "recording" && (
            <p role="status">● Recording in progress</p>
          )}

          {recordingStatus === "paused" && (
            <p role="status">Recording paused</p>
          )}

          {recordingStatus === "stopped" && (
            <p role="status">Recording stopped</p>
          )}

          {isLoading && (
            <p role="status">Starting microphone...</p>
          )}

          {isTranscribing && (
            <p role="status">Transcribing recorded audio...</p>
          )}

          <div className="session-buttons">
            <button
              type="button"
              onClick={handleStartRecording}
              disabled={
                isLoading ||
                isTranscribing ||
                recordingStatus === "recording" ||
                recordingStatus === "paused"
              }
            >
              Start Recording
            </button>

            <button
              type="button"
              onClick={handlePauseRecording}
              disabled={recordingStatus !== "recording"}
            >
              Pause Recording
            </button>

            <button
              type="button"
              onClick={handleResumeRecording}
              disabled={recordingStatus !== "paused"}
            >
              Resume Recording
            </button>

            <button
              type="button"
              onClick={handleStopRecording}
              disabled={
                isTranscribing ||
                (recordingStatus !== "recording" &&
                  recordingStatus !== "paused")
              }
            >
              Stop Recording
            </button>
          </div>

          {errorMessage && (
            <p role="alert">Error: {errorMessage}</p>
          )}
        </section>

        {/* Live backend connection */}
        <section className="live-section">
          <h2>Live Backend Connection</h2>
          <p>
            <span>{`Live Connection Status: ${liveConnectionStatus}`}</span>
          </p>
          <p>Last event received: {lastEventId || "none"}</p>

          {liveConnectionStatus === "reconnecting" && (
            <p role="status">Reconnecting and replaying missed events...</p>
          )}

          {liveConnectionStatus === "disconnected" && (
            <p role="status">The live backend is disconnected.</p>
          )}

          {replayedEventCount > 0 && liveConnectionStatus === "connected" && (
            <p role="status">
              Replayed {replayedEventCount} missed event{replayedEventCount === 1 ? "" : "s"}.
            </p>
          )}

          <div className="session-buttons">
            <button
              type="button"
              onClick={handleReconnectLiveBackend}
              disabled={liveConnectionStatus === "connected"}
            >
              Reconnect
            </button>
            <button
              type="button"
              onClick={handleDisconnectLiveBackend}
              disabled={liveConnectionStatus !== "connected"}
            >
              Disconnect
            </button>
          </div>
        </section>

        {/* Workflow progress */}
        <section className="workflow-section">
          <h2>Workflow Progress</h2>
          <ol className="workflow-list" aria-live="polite">
            {workflowSteps.map((step) => (
              <li key={step.id}>
                <span>{step.label}</span>
                <strong className={`workflow-status ${step.status}`}>
                  {step.status}
                </strong>
              </li>
            ))}
          </ol>
          {approvalDecision && (
            <p role="status">Approval Decision: {approvalDecision}</p>
          )}
          <div className="session-buttons">
            <button
              type="button"
              onClick={handleAdvanceWorkflow}
              disabled={
                !workflowSteps.some(
                  (step) => step.status === "active" && step.id !== "approval"
                )
              }
            >
              Advance Workflow
            </button>
            <button
              type="button"
              onClick={handleOpenApproval}
              disabled={
                !workflowSteps.some(
                  (step) => step.id === "approval" && step.status === "active"
                ) || isApprovalOpen
              }
            >
              Open Approval Dialog
            </button>
          </div>
          <p role="status">Actions executed: {executionCount}</p>
        </section>

        {/* Microphone selection */}
        <MicrophoneSelector onDeviceChange={setSelectedMicrophoneId} />

        {/* Context and source panel */}
        <section className="context-section">
          <h2>Context / Source Panel</h2>

          <p className="context-description">
            Manage screen context and view the information sources
            used by the voice assistant.
          </p>

          <p
            className={
              isScreenContextEnabled
                ? "context-status enabled"
                : "context-status"
            }
            role="status"
          >
            Screen Context:{" "}
            {isScreenContextEnabled ? "ON" : "OFF"}
          </p>

          {!isScreenContextEnabled && (
            <p>
              Screen context is disabled. No screen content is being
              accessed.
            </p>
          )}

          {isScreenContextEnabled && (
            <>
              <p>
                Screen context is enabled. You can start screen
                sharing below when you are ready.
              </p>

              {/* Actual screen capture component */}
              <ScreenCapture />
            </>
          )}

          <div className="source-card">
            <h3>Available Sources</h3>

            <p>
              <strong>Source 1:</strong> Transcript messages
            </p>

            <p>
              <strong>Source 2:</strong> Microphone input
            </p>

            <p>
              <strong>Source 3:</strong>{" "}
              {isScreenContextEnabled
                ? "Screen context enabled (sharing requires your permission)"
                : "Screen context disabled"}
            </p>
          </div>
        </section>

        {/* Privacy settings */}
        <section className="privacy-section">
          <h2>Privacy Settings</h2>
          <p>
            <span>{`Screen context is ${isScreenContextEnabled ? "ON" : "OFF"}.`}</span>
            {" "}Screen content is only considered when enabled and explicitly shared.
          </p>
          <label htmlFor="screen-context">
            <input
              id="screen-context"
              type="checkbox"
              checked={isScreenContextEnabled}
              onChange={(event) =>
                setIsScreenContextEnabled(event.target.checked)
              }
            />
            Enable Screen Context
          </label>
        </section>

        {/* Transcript timeline */}
        <section className="transcript-section">
          <h2>
            Transcript Timeline ({messages.length} messages)
          </h2>

          {messages.map((message) => (
            <article
              key={message.id}
              className="transcript-message"
            >
              <h3>{message.speaker}</h3>

              <p>{message.text}</p>

              <p>
                <strong>Time:</strong> {message.timestamp}
              </p>

              <p>
                <strong>Transcript Type:</strong>{" "}
                {message.type === "interim" ? "Interim" : "Final"}
              </p>

              <p>
                <strong>Confidence:</strong>{" "}
                {Math.round(message.confidence * 100)}%
              </p>

              <p>
                <strong>Revision:</strong> {message.revision}
              </p>

              {message.isRevised && (
                <p>
                  <strong>Revised Transcript</strong>
                </p>
              )}

              <hr />
            </article>
          ))}

          <button
            type="button"
            onClick={handleFinalizeTranscript}
            disabled={
              !messages.some((message) => message.type === "interim")
            }
          >
            Finalize Interim Transcript
          </button>

          <button
            type="button"
            onClick={handleAddMessage}
          >
            Add Transcript Message
          </button>
        </section>

        {isApprovalOpen && (
          <div
            className="approval-overlay"
            role="presentation"
          >
            <section
              className="approval-dialog"
              ref={approvalDialogRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby="approval-title"
            >
              <h2 id="approval-title">Approve or Reject Action</h2>
              <p>
                <strong>Action:</strong> {approvalAction}
              </p>
              <p>
                <strong>Why approval is required:</strong> {approvalReason}
              </p>
              <p>
                <strong>Risk if approved:</strong> The assistant will perform
                this action: {approvalAction}, using the transcript
                {approvalScreenContextEnabled
                  ? " and screen context you explicitly shared."
                  : ". Screen context is disabled and will not be used."}
              </p>
              <p>
                Rejecting records the decision and prevents execution.
              </p>
              <p>
                Screen context for this action:{" "}
                <strong>{approvalScreenContextEnabled ? "ON" : "OFF"}</strong>
              </p>

              <div className="session-buttons">
                <button type="button" onClick={handleApprove} disabled={isLoading}>
                  Approve
                </button>
                <button type="button" onClick={handleReject} disabled={isLoading}>
                  Reject
                </button>
              </div>
            </section>
          </div>
        )}

      </main>

      <footer className="app-footer">
        <p>
          Academia AI Voice Co-Pilot | Development Mode
        </p>
      </footer>
    </div>
  );
}

export default App;
