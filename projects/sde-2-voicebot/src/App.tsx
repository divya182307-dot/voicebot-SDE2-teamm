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

function App({ backend: injectedBackend }: AppProps = {}) {
  const [isSessionActive, setIsSessionActive] = useState(false);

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
  useEffect(() => {
    workflowStepsRef.current = workflowSteps;
  }, [workflowSteps]);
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
        setIsSessionActive(event.payload.status === "active");
        setSessionId(event.payload.sessionId);
      }

      setLastEventId(event.id);

      if (event.type === "workflow") {
        setWorkflowSteps(event.payload);
      } else if (event.type === "transcript") {
        setMessages((previousMessages) => {
          const incoming = event.payload;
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
        });
      } else if (event.type === "approval") {
        setApprovalScreenContextEnabled(event.payload.screenContextEnabled);
        setApprovalAction(event.payload.action || event.payload.message);
        setApprovalReason(
          event.payload.reason || "This action requires your explicit approval."
        );
        setPendingApprovalId(event.payload.approvalId);
        setIsApprovalOpen(true);
      } else if (event.type === "approval-decision") {
        setApprovalDecision(
          event.payload.decision === "approved"
            ? "Approved"
            : "Rejected: execution was not started"
        );
        setPendingApprovalId(undefined);
        setIsApprovalOpen(false);
      } else if (event.type === "execution") {
        setExecutionCount((count) => count + 1);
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
      setSessionId(response.data.sessionId);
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
    const finalized = messages.filter(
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

      setIsLoading(true);
      setErrorMessage("");
      const workflowRes = await startSessionWorkflow(sessionId, finalizedTranscript);
      setIsLoading(false);

      if (!workflowRes.success || !workflowRes.data) {
        setErrorMessage(workflowRes.error?.message || "Unable to start backend workflow.");
        return;
      }

      const pendingApproval = workflowRes.data.pending_approvals?.[0];
      if (pendingApproval?.approval_id) {
        applyPendingApproval(pendingApproval);
      } else if (workflowRes.data.status === "completed") {
        setPendingApprovalId(undefined);
        await publishWorkflow(
          workflowSteps.map((step) => ({ ...step, status: "complete" as const }))
        );
        return;
      } else {
        setErrorMessage("Backend workflow did not return a pending approval ID or completed status.");
        return;
      }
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

    let resolvedApprovalId = pendingApprovalId;
    let resolvedAction = approvalAction;
    let resolvedReason = approvalReason;

    if (!resolvedApprovalId) {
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
        const startedWorkflow = await startSessionWorkflow(sessionId, finalizedTranscript);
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

      resolvedApprovalId = pendingApproval.approval_id;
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

    const response = await publishSessionEvent(sessionId, {
      type: "approval",
      payload: {
        message: resolvedAction,
        action: resolvedAction,
        reason: resolvedReason,
        screenContextEnabled: isScreenContextEnabled,
        approvalId: resolvedApprovalId,
      },
    });
    if (!response.success) {
      setErrorMessage(response.error?.message || "Unable to request approval.");
      return;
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
      setIsLoading(true);
      const response = await approveAction(sessionId, pendingApprovalId);
      setIsLoading(false);
      if (!response.success) {
        setErrorMessage(response.error?.message || "Unable to approve action.");
        return;
      }
      setApprovalDecision("Approved");
      setExecutionCount((count) => count + 1);
      setPendingApprovalId(undefined);
      setIsApprovalOpen(false);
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
        setErrorMessage(response.error?.message || "Unable to reject action.");
        return;
      }
      setApprovalDecision("Rejected: execution was not started");
      setPendingApprovalId(undefined);
      setIsApprovalOpen(false);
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
        setErrorMessage(
          response.error?.message || "Unable to transcribe recorded audio."
        );
        return;
      }

      const latestSteps = workflowStepsRef.current;
      if (
        response.data.transcript.trim() &&
        latestSteps[1]?.id === "transcript" &&
        latestSteps[1]?.status === "active"
      ) {
        await publishWorkflow(
          latestSteps.map((step, index) => {
            if (index <= 1) {
              return { ...step, status: "complete" as const };
            }
            if (index === 2) {
              return { ...step, status: "active" as const };
            }
            return step;
          }),
          sessionId
        );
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
  const handleAddMessage = () => {
    const newMessage: TranscriptMessage = {
      id: Math.max(0, ...messages.map((message) => message.id)) + 1,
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
      void publishSessionEvent(sessionId, {
        type: "transcript",
        payload: newMessage,
      }).then((response) => {
        if (!response.success) {
          setErrorMessage(response.error?.message || "Unable to publish transcript.");
        }
      });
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
    }

    const latestSteps = workflowStepsRef.current;
    if (
      isSessionActive &&
      latestSteps[1]?.id === "transcript" &&
      latestSteps[1]?.status === "active"
    ) {
      await publishWorkflow(
        latestSteps.map((step, index) => {
          if (index <= 1) {
            return { ...step, status: "complete" as const };
          }
          if (index === 2) {
            return { ...step, status: "active" as const };
          }
          return step;
        }),
        sessionId
      );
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
            {isSessionActive ? "active" : "stopped"}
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

          {!isSessionActive && (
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
