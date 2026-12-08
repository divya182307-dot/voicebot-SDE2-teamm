import type {
  NewSessionEvent,
  Session,
  ApiResponse,
  TranscriptMessage,
} from '../types/session'
import { getApiErrorMessage } from './apiError'

const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? '/api').replace(/\/$/, '')
const IS_MOCK_MODE =
  import.meta.env.MODE === 'test' || import.meta.env.VITE_MOCK_MODE === 'true'

let activeSessionId: string | null = null

interface BackendSession {
  id: string
  state: string
}

export interface BackendApprovalRequest {
  approval_id: string
  step_id?: string
  tool_name?: string
  risk_level?: string
  action_summary?: string
  status?: string
}

export interface BackendWorkflowResponse {
  session_id?: string
  correlation_id?: string
  plan_id?: string
  status: string
  requires_user_approval?: boolean
  pending_approvals?: BackendApprovalRequest[]
}

export interface BackendAudioTranscriptionResponse {
  session_id: string
  correlation_id: string
  status: string
  transcript: string
  interim_text?: string
  messages: TranscriptMessage[]
  events_emitted: number
}

export interface BackendSessionEventRecord {
  event_id: number
  session_id: string
  event_type: string
  timestamp?: string
  session?: BackendSession
  payload?: unknown
}

function getAuthHeaders(): Record<string, string> {
  const token = import.meta.env.VITE_API_AUTH_TOKEN
  return token ? { Authorization: `Bearer ${token}` } : {}
}

async function parseApiResponse<T>(response: Response): Promise<ApiResponse<T>> {
  const body = await response.json().catch(() => null) as
    | T
    | {
        data?: T
        error?: { message?: string }
        message_safe_for_user?: string
        detail?: string
        message?: string
      }
    | null

  if (!response.ok) {
    const errorBody = body as {
      code?: string
      error?: { message?: string }
      message_safe_for_user?: string
      detail?: string
      message?: string
    } | null
    return {
      success: false,
      error: {
        message:
          errorBody?.error?.message ||
          errorBody?.message_safe_for_user ||
          errorBody?.message ||
          errorBody?.detail ||
          `Request failed with status ${response.status}`,
        statusCode: response.status,
        ...(errorBody?.code ? { code: errorBody.code } : {}),
      },
    }
  }

  const successBody = body as { data?: T } | T | null
  const data =
    successBody && typeof successBody === 'object' && 'data' in successBody
      ? (successBody as { data: T }).data
      : (successBody as T)

  return { success: true, data }
}

async function apiRequest<T>(path: string, init?: RequestInit): Promise<ApiResponse<T>> {
  try {
    const response = await fetch(`${API_BASE_URL}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
        ...init?.headers,
      },
    })

    return await parseApiResponse<T>(response)
  } catch (error) {
    return {
      success: false,
      error: {
        message: getApiErrorMessage(error),
      },
    }
  }
}

function toFrontendSession(
  session: BackendSession,
  message: string,
): Session {
  const isExpired = session.state === 'expired'
  return {
    sessionId: session.id,
    status:
      session.state === 'completed' ||
      session.state === 'stopping' ||
      session.state === 'failed' ||
      isExpired
        ? 'stopped'
        : 'active',
    message: isExpired ? 'Session expired' : message,
    ...(isExpired ? { expired: true } : {}),
  }
}

export async function mockRequest<T>(
  data: T,
  shouldFail = false
): Promise<ApiResponse<T>> {
  return new Promise((resolve) => {
    setTimeout(() => {
      if (shouldFail) {
        resolve({
          success: false,
          error: {
            message: getApiErrorMessage(
              new Error('Something went wrong. Please try again.')
            ),
            statusCode: 500,
          },
        })
      } else {
        resolve({
          success: true,
          data,
        })
      }
    }, 500)
  })
}

export async function startSession(): Promise<ApiResponse<Session>> {
  if (IS_MOCK_MODE) {
    return mockRequest({
      sessionId: 'mock-session-001',
      status: 'active',
      message: 'Session started successfully',
    })
  }

  const created = await apiRequest<{ session: BackendSession }>('/sessions', {
    method: 'POST',
  })
  if (!created.success || !created.data?.session) {
    return {
      success: false,
      error: created.error || { message: 'Unable to create session.', statusCode: 500 },
    }
  }

  const started = await apiRequest<{ session: BackendSession }>(
    `/sessions/${encodeURIComponent(created.data.session.id)}/events`,
    {
      method: 'POST',
      body: JSON.stringify({ event_type: 'start' }),
    },
  )
  if (!started.success || !started.data?.session) {
    return {
      success: false,
      error: started.error || { message: 'Unable to start session.', statusCode: 500 },
    }
  }

  activeSessionId = created.data.session.id

  return {
    success: true,
    data: toFrontendSession(started.data.session, 'Session started successfully'),
  }
}

export async function getSession(
  sessionId: string,
): Promise<ApiResponse<Session>> {
  const response = await apiRequest<BackendSession>(
    `/sessions/${encodeURIComponent(sessionId)}`,
  )

  if (!response.success || !response.data) {
    return {
      success: false,
      error: response.error || {
        message: 'Unable to recover session.',
        statusCode: 500,
      },
    }
  }

  if (response.data.state === 'active') {
    activeSessionId = response.data.id
  }

  return {
    success: true,
    data: toFrontendSession(response.data, 'Session restored successfully'),
  }
}
export async function stopSession(sessionId?: string): Promise<ApiResponse<Session>> {
  const targetSessionId = sessionId || activeSessionId || 'mock-session-001'

  if (IS_MOCK_MODE) {
    return mockRequest({
      sessionId: targetSessionId,
      status: 'stopped',
      message: 'Session stopped successfully',
    })
  }

  if (!sessionId && !activeSessionId) {
    return {
      success: false,
      error: {
        message: 'No active session was found.',
        statusCode: 400,
      },
    }
  }

  const stopping = await apiRequest<{ session: BackendSession }>(
    `/sessions/${encodeURIComponent(targetSessionId)}/events`,
    {
      method: 'POST',
      body: JSON.stringify({ event_type: 'stop' }),
    },
  )
  if (!stopping.success) {
    return {
      success: false,
      error: stopping.error || { message: 'Unable to stop session.', statusCode: 500 },
    }
  }

  const completed = await apiRequest<{ session: BackendSession }>(
    `/sessions/${encodeURIComponent(targetSessionId)}/events`,
    {
      method: 'POST',
      body: JSON.stringify({ event_type: 'complete' }),
    },
  )
  if (!completed.success || !completed.data?.session) {
    return {
      success: false,
      error: completed.error || { message: 'Unable to complete session.', statusCode: 500 },
    }
  }

  activeSessionId = null

  return {
    success: true,
    data: toFrontendSession(completed.data.session, 'Session stopped successfully'),
  }
}

export async function getStreamToken(
  sessionId: string,
): Promise<ApiResponse<{ stream_token: string | null; expires_in: number }>> {
  return apiRequest<{ stream_token: string | null; expires_in: number }>(
    `/sessions/${encodeURIComponent(sessionId)}/stream-token`,
    { method: 'POST' },
  )
}

export async function publishSessionEvent(
  sessionId: string,
  event: Extract<NewSessionEvent, { type: 'workflow' | 'transcript' | 'approval' }>,
): Promise<ApiResponse<{ event: { id: number } }>> {
  return apiRequest<{ event: { id: number } }>(
    `/sessions/${encodeURIComponent(sessionId)}/events`,
    {
      method: 'POST',
      body: JSON.stringify(event),
    },
  )
}

export async function getSessionEvents(
  sessionId: string,
): Promise<ApiResponse<{ session_id: string; count: number; events: BackendSessionEventRecord[] }>> {
  return apiRequest<{ session_id: string; count: number; events: BackendSessionEventRecord[] }>(
    `/sessions/${encodeURIComponent(sessionId)}/events`,
  )
}

export async function startSessionWorkflow(
  sessionId: string,
  transcript: string,
  screenContextEnabled = false,
): Promise<ApiResponse<BackendWorkflowResponse>> {
  const trimmed = transcript.trim()
  if (!trimmed) {
    return {
      success: false,
      error: {
        message: 'A finalized transcript is required to start the workflow.',
        statusCode: 400,
      },
    }
  }

  const screenParam = screenContextEnabled ? '&screen_context_enabled=true' : ''
  return apiRequest<BackendWorkflowResponse>(
    `/sessions/${encodeURIComponent(sessionId)}/workflow?transcript=${encodeURIComponent(trimmed)}${screenParam}`,
    { method: 'POST' },
  )
}

export async function getSessionWorkflow(
  sessionId: string,
): Promise<ApiResponse<BackendWorkflowResponse>> {
  return apiRequest<BackendWorkflowResponse>(
    `/sessions/${encodeURIComponent(sessionId)}/workflow`,
  )
}

export async function runSessionPipeline(
  sessionId: string,
): Promise<ApiResponse<Record<string, unknown>>> {
  return apiRequest<Record<string, unknown>>(
    `/sessions/${encodeURIComponent(sessionId)}/run`,
    { method: 'POST' },
  )
}

export async function uploadSessionAudio(
  sessionId: string,
  pcmAudio: Uint8Array | ArrayBuffer,
  options?: {
    sampleRate?: number
    channels?: number
    finalize?: boolean
    idempotencyKey?: string
  },
): Promise<ApiResponse<BackendAudioTranscriptionResponse>> {
  if (!sessionId.trim()) {
    return {
      success: false,
      error: {
        message: 'A valid session ID is required to upload audio.',
        statusCode: 400,
      },
    }
  }

  const payloadBytes = new Uint8Array(pcmAudio)
  if (payloadBytes.byteLength === 0) {
    return {
      success: false,
      error: {
        message: 'Recorded audio payload is empty.',
        statusCode: 400,
      },
    }
  }

  const sampleRate = options?.sampleRate ?? 16000
  const channels = options?.channels ?? 1
  const params = new URLSearchParams({
    sample_rate: String(sampleRate),
    channels: String(channels),
  })
  if (options?.finalize !== undefined) {
    params.set('finalize', String(options.finalize))
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
    ...getAuthHeaders(),
  }
  if (options?.idempotencyKey) {
    headers['Idempotency-Key'] = options.idempotencyKey
  }

  try {
    const response = await fetch(
      `${API_BASE_URL}/sessions/${encodeURIComponent(sessionId)}/audio?${params.toString()}`,
      {
        method: 'POST',
        headers,
        body: payloadBytes,
      },
    )

    return await parseApiResponse<BackendAudioTranscriptionResponse>(response)
  } catch (error) {
    return {
      success: false,
      error: {
        message: getApiErrorMessage(error),
      },
    }
  }
}

async function resolveApprovalId(
  sessionId: string,
  approvalId?: string,
): Promise<ApiResponse<string>> {
  if (approvalId) {
    return { success: true, data: approvalId }
  }

  const workflow = await apiRequest<BackendWorkflowResponse>(
    `/sessions/${encodeURIComponent(sessionId)}/workflow`,
  )
  if (!workflow.success) {
    return {
      success: false,
      error: workflow.error || {
        message: 'No active workflow approval was found.',
        statusCode: 404,
      },
    }
  }

  const pendingId = workflow.data?.pending_approvals?.[0]?.approval_id
  if (!pendingId) {
    return {
      success: false,
      error: {
        message: 'No pending workflow approval was found.',
        statusCode: 404,
      },
    }
  }

  return { success: true, data: pendingId }
}

export async function approveAction(
  sessionId: string,
  approvalId?: string,
): Promise<ApiResponse<{ decision: 'approved' }>> {
  const resolved = await resolveApprovalId(sessionId, approvalId)
  if (!resolved.success || !resolved.data) {
    return { success: false, error: resolved.error }
  }

  const result = await apiRequest<BackendWorkflowResponse>(
    `/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(resolved.data)}/approve`,
    { method: 'POST' },
  )
  if (!result.success) {
    return { success: false, error: result.error }
  }

  return { success: true, data: { decision: 'approved' } }
}

export async function rejectAction(
  sessionId: string,
  approvalId?: string,
): Promise<ApiResponse<{ decision: 'rejected' }>> {
  const resolved = await resolveApprovalId(sessionId, approvalId)
  if (!resolved.success || !resolved.data) {
    return { success: false, error: resolved.error }
  }

  const result = await apiRequest<BackendWorkflowResponse>(
    `/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(resolved.data)}/reject`,
    { method: 'POST' },
  )
  if (!result.success) {
    return { success: false, error: result.error }
  }

  return { success: true, data: { decision: 'rejected' } }
}
