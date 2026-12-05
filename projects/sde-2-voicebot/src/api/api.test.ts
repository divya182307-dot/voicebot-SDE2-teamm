import { describe, it, expect, vi } from 'vitest'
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
  mockRequest,
} from './api'

describe('API Client Tests', () => {
  it('should start a session successfully', async () => {
    const response = await startSession()

    expect(response.success).toBe(true)
    expect(response.data?.status).toBe('active')
    expect(response.data?.sessionId).toBe('mock-session-001')
  })

  it('should stop a session successfully', async () => {
    const response = await stopSession()

    expect(response.success).toBe(true)
    expect(response.data?.status).toBe('stopped')
  })

  it('should handle API errors correctly', async () => {
    const response = await mockRequest(
      { message: 'Test data' },
      true
    )

    expect(response.success).toBe(false)
    expect(response.error?.statusCode).toBe(500)
    expect(response.error?.message).toBe(
      'Something went wrong. Please try again.'
    )
  })

  it('should call the real Phase 1 backend approval, stream-token, and event routes under /api', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ pending_approvals: [{ approval_id: 'appr-1' }] }))
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'succeeded' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'cancelled' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ event: { id: 2 } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ stream_token: '123.sig', expires_in: 60 })))
    vi.stubGlobal('fetch', fetchMock)

    const approved = await approveAction('session/1')
    const rejected = await rejectAction('session/1', 'appr-2')
    const workflow = await publishSessionEvent('session/1', {
      type: 'workflow',
      payload: [{ id: 'audio', label: 'Capture audio', status: 'active' }],
    })
    const tokenRes = await getStreamToken('session/1')

    expect(approved.data?.decision).toBe('approved')
    expect(rejected.data?.decision).toBe('rejected')
    expect(workflow.data?.event.id).toBe(2)
    expect(tokenRes.data?.stream_token).toBe('123.sig')
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/sessions/session%2F1/workflow',
      '/api/sessions/session%2F1/approvals/appr-1/approve',
      '/api/sessions/session%2F1/approvals/appr-2/reject',
      '/api/sessions/session%2F1/events',
      '/api/sessions/session%2F1/stream-token',
    ])
    expect(fetchMock.mock.calls[3][1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({
        type: 'workflow',
        payload: [{ id: 'audio', label: 'Capture audio', status: 'active' }],
      }),
    })
    vi.unstubAllGlobals()
  })

  it('should call startSessionWorkflow and getSessionWorkflow and reject blank transcripts', async () => {
    const emptyRes = await startSessionWorkflow('sess-1', '   ')
    expect(emptyRes.success).toBe(false)
    expect(emptyRes.error?.statusCode).toBe(400)

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: 'awaiting_approval',
            pending_approvals: [{ approval_id: 'appr-99', action_summary: 'Move file' }],
          }),
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: 'awaiting_approval',
            pending_approvals: [{ approval_id: 'appr-99' }],
          }),
        ),
      )
    vi.stubGlobal('fetch', fetchMock)

    const wfRes = await startSessionWorkflow('sess-1', 'move files')
    const getRes = await getSessionWorkflow('sess-1')

    expect(wfRes.success).toBe(true)
    expect(wfRes.data?.pending_approvals?.[0]?.approval_id).toBe('appr-99')
    expect(getRes.success).toBe(true)
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/sessions/sess-1/workflow?transcript=move%20files',
      '/api/sessions/sess-1/workflow',
    ])
    vi.unstubAllGlobals()
  })

  it('should upload PCM audio to /api/sessions/{id}/audio and extract backend ErrorEnvelope messages', async () => {
    const invalidSession = await uploadSessionAudio('   ', new Uint8Array([1, 2]))
    expect(invalidSession.success).toBe(false)
    expect(invalidSession.error?.statusCode).toBe(400)

    const emptyAudio = await uploadSessionAudio('sess-1', new Uint8Array(0))
    expect(emptyAudio.success).toBe(false)
    expect(emptyAudio.error?.statusCode).toBe(400)

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            session_id: 'sess-1',
            correlation_id: 'corr-1',
            status: 'finalized',
            transcript: 'What is quicksort?',
            messages: [
              {
                id: 1,
                speaker: 'Student',
                text: 'What is quicksort?',
                timestamp: '12:00 PM',
                type: 'final',
                confidence: 0.98,
                revision: 2,
                isRevised: true,
              },
            ],
            events_emitted: 2,
          }),
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 'INVALID_AUDIO_FORMAT',
            message_safe_for_user: 'PCM audio byte length must be a multiple of 2 bytes.',
          }),
          { status: 400 },
        ),
      )
    vi.stubGlobal('fetch', fetchMock)

    const pcm = new Uint8Array([0x01, 0x00, 0x02, 0x00])
    const okRes = await uploadSessionAudio('sess-1', pcm, {
      sampleRate: 16000,
      channels: 1,
      idempotencyKey: 'audio-key-1',
    })
    expect(okRes.success).toBe(true)
    expect(okRes.data?.transcript).toBe('What is quicksort?')
    expect(fetchMock.mock.calls[0][0]).toBe(
      '/api/sessions/sess-1/audio?sample_rate=16000&channels=1',
    )
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Idempotency-Key': 'audio-key-1',
      },
    })

    const errRes = await uploadSessionAudio('sess-1', new Uint8Array([0x01]))
    expect(errRes.success).toBe(false)
    expect(errRes.error?.statusCode).toBe(400)
    expect(errRes.error?.message).toBe(
      'PCM audio byte length must be a multiple of 2 bytes.',
    )

    vi.unstubAllGlobals()
  })
})
