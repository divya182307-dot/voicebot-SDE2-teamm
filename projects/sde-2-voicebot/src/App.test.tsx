import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  render,
  screen,
  fireEvent,
  within,
  waitFor,
  act,
} from '@testing-library/react'
import '@testing-library/jest-dom'

// Mock the audio lifecycle so tests do not need a real microphone.
const audioMock = vi.hoisted(() => ({
  start: vi.fn(),
  stopAndGetBlob: vi.fn(),
}))

vi.mock('./audio/audioLifecycle', () => {
  class MockAudioLifecycle {
    status: 'idle' | 'recording' | 'paused' | 'stopped' = 'idle'

    async start() {
      await audioMock.start()
      this.status = 'recording'
    }

    pause() {
      this.status = 'paused'
    }

    resume() {
      this.status = 'recording'
    }

    stop() {
      this.status = 'stopped'
    }

    async stopAndGetBlob() {
      this.status = 'stopped'
      return await audioMock.stopAndGetBlob()
    }
  }

  return {
    AudioLifecycle: MockAudioLifecycle,
  }
})

import App from './App'
import { RealLiveBackend } from './api/liveBackend'

describe('Academia AI Voice Co-Pilot', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.sessionStorage.clear()
    audioMock.start.mockResolvedValue(undefined)
    audioMock.stopAndGetBlob.mockResolvedValue(
      new Blob([new Uint8Array([0x01, 0x00, 0x02, 0x00])], { type: 'audio/pcm' }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // -----------------------------------------
  // EXISTING APPLICATION TESTS
  // -----------------------------------------

  it('should display the application heading', () => {
    render(<App />)

    expect(
      screen.getByText('Academia AI Voice Co-Pilot')
    ).toBeInTheDocument()
  })

  it('should display the session controls', () => {
    render(<App />)

    expect(
      screen.getByText('Session Controls')
    ).toBeInTheDocument()
  })

  it('should display the transcript timeline', () => {
    render(<App />)

    expect(
      screen.getByRole('heading', {
        name: /Transcript Timeline/,
      })
    ).toBeInTheDocument()
  })

  it('should display the Start Session button', () => {
    render(<App />)

    expect(
      screen.getByRole('button', {
        name: 'Start Session',
      })
    ).toBeInTheDocument()
  })

  it('should add a new transcript message when clicked', () => {
    render(<App />)

    const addButton = screen.getByRole('button', {
      name: 'Add Transcript Message',
    })

    fireEvent.click(addButton)

    expect(
      screen.getByRole('heading', {
        name: /Transcript Timeline \(\s*5 messages\s*\)/,
      })
    ).toBeInTheDocument()

    expect(
      screen.getByText(
        'Here is another example of an AI-generated transcript message.'
      )
    ).toBeInTheDocument()
  })

  it('should display the microphone permission button', () => {
    render(<App />)

    expect(
      screen.getByRole('button', {
        name: 'Request Microphone Permission',
      })
    ).toBeInTheDocument()
  })

  it('should start a session successfully', async () => {
    render(<App />)

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Start Session',
      })
    )

    expect(
      await screen.findByText('Session Status: active')
    ).toBeInTheDocument()

    expect(
      screen.getByText('Session started successfully')
    ).toBeInTheDocument()
  })

  it('should stop a session successfully', async () => {
    render(<App />)

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Start Session',
      })
    )

    await screen.findByText('Session Status: active')

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Stop Session',
      })
    )

    expect(
      await screen.findByText('Session Status: stopped')
    ).toBeInTheDocument()

    expect(
      screen.getByText('Session stopped successfully')
    ).toBeInTheDocument()
  })

  it('should stop an active recording when the session stops', async () => {
    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: 'Start Session' }))
    await screen.findByText('Session Status: active')
    fireEvent.click(screen.getByRole('button', { name: 'Start Recording' }))
    await screen.findByText('● Recording in progress')

    fireEvent.click(screen.getByRole('button', { name: 'Stop Session' }))

    expect(await screen.findByText('Session Status: stopped')).toBeInTheDocument()
    expect(screen.getByText('Recording stopped')).toBeInTheDocument()
  })

  it('should stop the session immediately while the event stream is disconnected', async () => {
    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: 'Start Session' }))
    await screen.findByText('Session Status: active')
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    fireEvent.click(screen.getByRole('button', { name: 'Stop Session' }))

    expect(await screen.findByText('Session Status: stopped')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))

    expect(await screen.findByText('Live Connection Status: connected')).toBeInTheDocument()
    expect(screen.getByText('Session Status: stopped')).toBeInTheDocument()
  })

  it('should stop a microphone that finishes starting after the session is stopped', async () => {
    let resolveStart!: () => void
    audioMock.start.mockImplementation(
      () => new Promise<void>((resolve) => {
        resolveStart = resolve
      })
    )

    render(<App />)
    fireEvent.click(screen.getByRole('button', { name: 'Start Session' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start Recording' }))
    fireEvent.click(screen.getByRole('button', { name: 'Stop Session' }))
    resolveStart()

    expect(await screen.findByText('Session Status: stopped')).toBeInTheDocument()
    expect(await screen.findByText('Recording stopped')).toBeInTheDocument()
  })

  // -----------------------------------------
  // MENTOR FEEDBACK 1: PAUSE AND RESUME
  // -----------------------------------------

  it('should pause and resume recording successfully', async () => {
    render(<App />)

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Start Recording',
      })
    )

    expect(
      await screen.findByText('● Recording in progress')
    ).toBeInTheDocument()

    const pauseButton = screen.getByRole('button', {
      name: 'Pause Recording',
    })

    fireEvent.click(pauseButton)

    expect(
      screen.getByText('Recording paused')
    ).toBeInTheDocument()

    expect(pauseButton).toBeDisabled()

    const resumeButton = screen.getByRole('button', {
      name: 'Resume Recording',
    })

    expect(resumeButton).toBeEnabled()

    fireEvent.click(resumeButton)

    expect(
      screen.getByText('● Recording in progress')
    ).toBeInTheDocument()

    expect(pauseButton).toBeEnabled()
    expect(resumeButton).toBeDisabled()
  })

  // -----------------------------------------
  // MENTOR FEEDBACK 2: INTERIM TO FINAL
  // -----------------------------------------

  it('should convert interim transcript to final and update revision and confidence', () => {
    render(<App />)

    const interimArticle = screen
      .getAllByRole('article')
      .find((article) =>
        article.textContent?.includes('Transcript Type: Interim')
      )

    expect(interimArticle).toBeDefined()

    const article = within(interimArticle!)

    // Check the original interim transcript.
    expect(
      article.getByText(/Interim/)
    ).toBeInTheDocument()

    const originalRevision = Number(
      interimArticle!.textContent?.match(/Revision:\s*(\d+)/)?.[1]
    )

    expect(originalRevision).toBeGreaterThanOrEqual(0)

    // Finalize the interim transcript.
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Finalize Interim Transcript',
      })
    )

    // Check the updated transcript.
    expect(
      article.getByText(/Final/)
    ).toBeInTheDocument()

    expect(
      article.getByText(/94%/)
    ).toBeInTheDocument()

    expect(
      article.getByText('Revised Transcript')
    ).toBeInTheDocument()

    const updatedRevision = Number(
      interimArticle!.textContent?.match(/Revision:\s*(\d+)/)?.[1]
    )

    expect(updatedRevision).toBe(originalRevision + 1)
  })

  // -----------------------------------------
  // MENTOR FEEDBACK 3: LOADING STATE
  // -----------------------------------------

  it('should display the loading state while microphone is starting', async () => {
    let resolveStart!: () => void

    audioMock.start.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveStart = resolve
        })
    )

    render(<App />)

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Start Recording',
      })
    )

    expect(
      screen.getByText('Starting microphone...')
    ).toBeInTheDocument()

    expect(
      screen.getByRole('button', {
        name: 'Start Recording',
      })
    ).toBeDisabled()

    // Complete the mocked microphone startup.
    resolveStart()

    expect(
      await screen.findByText('● Recording in progress')
    ).toBeInTheDocument()

    expect(
      screen.queryByText('Starting microphone...')
    ).not.toBeInTheDocument()
  })

  // -----------------------------------------
  // MENTOR FEEDBACK 3: OFFLINE STATE
  // -----------------------------------------

  it('should display an offline warning when internet is disconnected', () => {
    render(<App />)

    fireEvent(
      window,
      new Event('offline')
    )

    expect(
      screen.getByRole('alert')
    ).toHaveTextContent(
      'You are offline. Please check your internet connection.'
    )
  })

  // -----------------------------------------
  // MENTOR FEEDBACK 4: SCREEN CONTEXT
  // -----------------------------------------

  it('should keep Screen Context OFF by default', () => {
    render(<App />)

    const screenContextCheckbox = screen.getByRole(
      'checkbox',
      {
        name: 'Enable Screen Context',
      }
    )

    expect(screenContextCheckbox).not.toBeChecked()

    expect(
      screen.getByText('Screen Context: OFF')
    ).toBeInTheDocument()

    expect(
      screen.getByText(
        'Screen context is disabled. No screen content is being accessed.'
      )
    ).toBeInTheDocument()

    expect(
      screen.queryByText(
        'Screen context is enabled. You can start screen sharing below when you are ready.'
      )
    ).not.toBeInTheDocument()
  })

  it('should display live backend and workflow sections', () => {
    render(<App />)

    expect(screen.getByRole('heading', { name: 'Live Backend Connection' })).toBeInTheDocument()
    expect(screen.getByText('Live Connection Status: connected')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Workflow Progress' })).toBeInTheDocument()
    expect(screen.getByText('Capture audio')).toBeInTheDocument()
  })

  it('should disconnect and reconnect the live backend', async () => {
    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    expect(await screen.findByText('The live backend is disconnected.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    expect(await screen.findByText('Live Connection Status: connected')).toBeInTheDocument()
  })

  it('should replay workflow events missed during a disconnect', async () => {
    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start Session' }))

    expect(screen.getByText('Session Status: stopped')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))

    expect(await screen.findByText('Session Status: active')).toBeInTheDocument()
    expect(await screen.findByText('Replayed 2 missed events.')).toBeInTheDocument()
    expect(screen.getByText('Capture audio').nextSibling).toHaveTextContent('active')
  })

  it('should advance workflow from events published to the live stream', async () => {
    render(<App />)
    fireEvent.click(screen.getByRole('button', { name: 'Start Session' }))

    expect(screen.getByText('Capture audio').nextSibling).toHaveTextContent('active')
    fireEvent.click(screen.getByRole('button', { name: 'Advance Workflow' }))

    expect(screen.getByText('Capture audio').nextSibling).toHaveTextContent('complete')
    expect(screen.getByText('Build transcript').nextSibling).toHaveTextContent('active')
    expect(await screen.findByText('Actions executed: 0')).toBeInTheDocument()
  })

  it('should explain approval risk and reject without starting execution', () => {
    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: 'Start Session' }))
    fireEvent.click(screen.getByRole('button', { name: 'Advance Workflow' }))
    fireEvent.click(screen.getByRole('button', { name: 'Advance Workflow' }))
    fireEvent.click(screen.getByRole('button', { name: 'Advance Workflow' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open Approval Dialog' }))

    expect(screen.getByRole('dialog', { name: 'Approve or Reject Action' })).toBeInTheDocument()
    expect(screen.getByText(/Rejecting records the decision and prevents execution/)).toBeInTheDocument()
    expect(screen.getByText('Save a study plan generated from this session\'s transcript')).toBeInTheDocument()
    expect(screen.getByText(/Saving creates persistent study-plan content from your transcript/)).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toHaveTextContent(
      'Risk if approved: The assistant will perform this action: Save a study plan generated from this session\'s transcript, using the transcript.'
    )
    expect(screen.getByText(/Screen context is disabled and will not be used/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))

    expect(screen.getByText(/Approval Decision: Rejected/)).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByText('Actions executed: 0')).toBeInTheDocument()
    expect(screen.getByText('Approval review').nextSibling).toHaveTextContent('rejected')
  })

  it('should execute only after explicit approval', () => {
    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: 'Start Session' }))
    fireEvent.click(screen.getByRole('button', { name: 'Advance Workflow' }))
    fireEvent.click(screen.getByRole('button', { name: 'Advance Workflow' }))
    fireEvent.click(screen.getByRole('button', { name: 'Advance Workflow' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open Approval Dialog' }))
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))

    expect(screen.getByText('Actions executed: 1')).toBeInTheDocument()
    expect(screen.getByText('Approval Decision: Approved')).toBeInTheDocument()
  })

  it('should keep keyboard focus inside the approval dialog and allow Escape dismissal', () => {
    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: 'Start Session' }))
    fireEvent.click(screen.getByRole('button', { name: 'Advance Workflow' }))
    fireEvent.click(screen.getByRole('button', { name: 'Advance Workflow' }))
    fireEvent.click(screen.getByRole('button', { name: 'Advance Workflow' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open Approval Dialog' }))

    const approveButton = screen.getByRole('button', { name: 'Approve' })
    const rejectButton = screen.getByRole('button', { name: 'Reject' })
    expect(approveButton).toHaveFocus()

    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(rejectButton).toHaveFocus()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByText('Actions executed: 0')).toBeInTheDocument()
  })

  it('should snapshot enabled screen context into the approval risk explanation', () => {
    render(<App />)

    fireEvent.click(screen.getByRole('checkbox', { name: 'Enable Screen Context' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start Session' }))
    fireEvent.click(screen.getByRole('button', { name: 'Advance Workflow' }))
    fireEvent.click(screen.getByRole('button', { name: 'Advance Workflow' }))
    fireEvent.click(screen.getByRole('button', { name: 'Advance Workflow' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open Approval Dialog' }))

    expect(screen.getByText(/and screen context you explicitly shared/)).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toHaveTextContent('Screen context for this action: ON')
  })

  it('should keep screen context off in privacy settings by default', () => {
    render(<App />)

    expect(screen.getByRole('checkbox', { name: 'Enable Screen Context' })).not.toBeChecked()
    expect(screen.getByText('Screen context is OFF.')).toBeInTheDocument()
    expect(screen.getAllByRole('checkbox', { name: 'Enable Screen Context' })).toHaveLength(1)
  })

  it('should enable Screen Context only after the user turns it ON', () => {
    render(<App />)

    const screenContextCheckbox = screen.getByRole(
      'checkbox',
      {
        name: 'Enable Screen Context',
      }
    )

    // Initially OFF.
    expect(screenContextCheckbox).not.toBeChecked()

    // User enables Screen Context.
    fireEvent.click(screenContextCheckbox)

    expect(screenContextCheckbox).toBeChecked()

    expect(
      screen.getByText('Screen Context: ON')
    ).toBeInTheDocument()

    expect(
      screen.getByText(
        'Screen context is enabled. You can start screen sharing below when you are ready.'
      )
    ).toBeInTheDocument()

    // User disables Screen Context again.
    fireEvent.click(screenContextCheckbox)

    expect(screenContextCheckbox).not.toBeChecked()

    expect(
      screen.getByText('Screen Context: OFF')
    ).toBeInTheDocument()
  })

  it('should stop recording via stopAndGetBlob, convert WebM to PCM, upload audio, and update SSE interim/final TranscriptMessages in place', async () => {
    class MockSseSource {
      static instances: MockSseSource[] = []
      onopen: ((event: Event) => void) | null = null
      onmessage: ((event: MessageEvent) => void) | null = null
      onerror: ((event: Event) => void) | null = null
      listeners = new Map<string, EventListener>()
      close = vi.fn()
      readonly url: string
      constructor(url: string) {
        this.url = url
        MockSseSource.instances.push(this)
      }
      addEventListener(type: string, listener: EventListener) {
        this.listeners.set(type, listener)
      }
      emit(eventName: string, payload: Record<string, unknown>) {
        const msg = { data: JSON.stringify(payload) } as MessageEvent
        this.listeners.get(eventName)?.(msg)
      }
    }

    vi.stubGlobal('EventSource', MockSseSource)

    const closeCtx = vi.fn().mockResolvedValue(undefined)
    const decodeAudioData = vi.fn().mockResolvedValue({
      sampleRate: 48000,
      numberOfChannels: 1,
      length: 6,
      duration: 6 / 48000,
      getChannelData: () => new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6]),
    })
    vi.stubGlobal(
      'AudioContext',
      vi.fn(function () {
        return { decodeAudioData, close: closeCtx }
      }),
    )

    audioMock.stopAndGetBlob.mockResolvedValueOnce(
      new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], {
        type: 'audio/webm;codecs=opus',
      }),
    )

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/stream-token')) {
        return new Response(JSON.stringify({ stream_token: 'tok-1', expires_in: 60 }))
      }
      if (url.endsWith('/events')) {
        return new Response(JSON.stringify({ event: { id: 1 } }))
      }
      if (url.includes('/workflow')) {
        return new Response(
          JSON.stringify({
            session_id: 'mock-session-001',
            status: 'completed',
            requires_user_approval: false,
          }),
        )
      }
      if (url.includes('/audio')) {
        return new Response(
          JSON.stringify({
            session_id: 'mock-session-001',
            correlation_id: 'corr-1',
            status: 'interim',
            transcript: '',
            interim_text: 'What is',
            messages: [
              {
                id: 1,
                speaker: 'Student',
                text: 'What is',
                timestamp: '12:00 PM',
                type: 'interim',
                confidence: 0.75,
                revision: 1,
                isRevised: false,
              },
            ],
            events_emitted: 1,
          }),
        )
      }
      return new Response('{}')
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<App backend={new RealLiveBackend()} />)

    // Real mode starts with zero fabricated messages and disabled Finalize button
    expect(screen.getByRole('button', { name: 'Finalize Interim Transcript' })).toBeDisabled()
    expect(screen.getByRole('heading', { name: /Transcript Timeline \(\s*0 messages\s*\)/ })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Start Session' }))
    await screen.findByText('Session Status: active')

    const sse = MockSseSource.instances[0]
    expect(sse).toBeDefined()
    act(() => {
      sse.onopen?.(new Event('open'))
    })

    fireEvent.click(screen.getByRole('button', { name: 'Start Recording' }))
    await screen.findByText('● Recording in progress')

    fireEvent.click(screen.getByRole('button', { name: 'Stop Recording' }))

    await waitFor(() => {
      expect(audioMock.stopAndGetBlob).toHaveBeenCalledTimes(1)
      expect(decodeAudioData).toHaveBeenCalledTimes(1)
      expect(closeCtx).toHaveBeenCalledTimes(1)
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).includes('/api/sessions/mock-session-001/audio?sample_rate=16000&channels=1'),
        ),
      ).toBe(true)
    })

    // Deliver genuine interim SSE event -> enables Finalize button
    act(() => {
      sse.emit('transcript', {
        event_id: 10,
        session_id: 'mock-session-001',
        event_type: 'transcript',
        payload: {
          id: 1,
          speaker: 'Student',
          text: 'What is',
          timestamp: '12:00 PM',
          type: 'interim',
          confidence: 0.75,
          revision: 1,
          isRevised: false,
        },
      })
    })

    expect(screen.getByText('What is')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Finalize Interim Transcript' })).toBeEnabled()

    // Deliver genuine final SSE event for the same message id -> updates in-place, no duplicates
    act(() => {
      sse.emit('transcript', {
        event_id: 11,
        session_id: 'mock-session-001',
        event_type: 'transcript',
        payload: {
          id: 1,
          speaker: 'Student',
          text: 'What is quicksort?',
          timestamp: '12:00 PM',
          type: 'final',
          confidence: 0.98,
          revision: 2,
          isRevised: true,
        },
      })
      // Duplicate / stale interim with same or lower revision must be ignored
      sse.emit('transcript', {
        event_id: 12,
        session_id: 'mock-session-001',
        event_type: 'transcript',
        payload: {
          id: 1,
          speaker: 'Student',
          text: 'What is',
          timestamp: '12:00 PM',
          type: 'interim',
          confidence: 0.75,
          revision: 1,
          isRevised: false,
        },
      })
    })

    expect(screen.getByRole('heading', { name: /Transcript Timeline \(\s*1 messages\s*\)/ })).toBeInTheDocument()
    expect(screen.getByText('What is quicksort?')).toBeInTheDocument()
    expect(screen.getByText('Revised Transcript')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Finalize Interim Transcript' })).toBeDisabled()
  })

  it('should finalize genuine SSE interim messages and publish them to backend', async () => {
    class MockSseSource {
      static instances: MockSseSource[] = []
      onopen: ((event: Event) => void) | null = null
      listeners = new Map<string, EventListener>()
      close = vi.fn()
      readonly url: string
      constructor(url: string) {
        this.url = url
        MockSseSource.instances.push(this)
      }
      addEventListener(type: string, listener: EventListener) {
        this.listeners.set(type, listener)
      }
      emit(eventName: string, payload: Record<string, unknown>) {
        this.listeners.get(eventName)?.({ data: JSON.stringify(payload) } as MessageEvent)
      }
    }

    vi.stubGlobal('EventSource', MockSseSource)

    const fetchMock = vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async (input) => {
      const url = String(input)
      if (url.includes('/workflow')) {
        return new Response(
          JSON.stringify({
            session_id: 'mock-session-001',
            status: 'completed',
            requires_user_approval: false,
          }),
        )
      }
      return new Response(JSON.stringify({ event: { id: 1 } }))
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<App backend={new RealLiveBackend()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start Session' }))
    await screen.findByText('Session Status: active')

    const sse = MockSseSource.instances[0]
    act(() => {
      sse.onopen?.(new Event('open'))
      sse.emit('transcript', {
        event_id: 2,
        session_id: 'mock-session-001',
        event_type: 'transcript',
        payload: {
          id: 7,
          speaker: 'Student',
          text: 'Explain Dijkstra algorithm',
          timestamp: '12:01 PM',
          type: 'interim',
          confidence: 0.8,
          revision: 1,
          isRevised: false,
        },
      })
    })

    const finalizeBtn = screen.getByRole('button', { name: 'Finalize Interim Transcript' })
    expect(finalizeBtn).toBeEnabled()

    fireEvent.click(finalizeBtn)

    await waitFor(() => {
      const article = within(screen.getByRole('article'))
      expect(article.getByText(/Final/)).toBeInTheDocument()
      expect(article.getByText(/94%/)).toBeInTheDocument()
      expect(article.getByText('Revised Transcript')).toBeInTheDocument()
      expect(finalizeBtn).toBeDisabled()
    })

    const transcriptPosts = fetchMock.mock.calls.filter(
      ([url, init]) =>
        String(url).endsWith('/events') &&
        typeof init?.body === 'string' &&
        init.body.includes('"type":"transcript"'),
    )
    expect(transcriptPosts).toHaveLength(1)
    expect(String(transcriptPosts[0][1]?.body)).toContain('"type":"final"')
  })

  it('should show an error when Stop Recording is clicked in live mode without an active session', async () => {
    render(<App backend={new RealLiveBackend()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Start Recording' }))
    await screen.findByText('● Recording in progress')

    fireEvent.click(screen.getByRole('button', { name: 'Stop Recording' }))

    expect(
      await screen.findByText(/Start a session before transcribing recorded audio\./),
    ).toBeInTheDocument()
    expect(audioMock.stopAndGetBlob).toHaveBeenCalledTimes(1)
  })

  it('should automatically trigger workflow and open approval dialog after Stop Recording produces a consequential transcript, then approve without double execution', async () => {
    class MockSseSource {
      static instances: MockSseSource[] = []
      onopen: ((event: Event) => void) | null = null
      listeners = new Map<string, EventListener>()
      close = vi.fn()
      readonly url: string
      constructor(url: string) {
        this.url = url
        MockSseSource.instances.push(this)
      }
      addEventListener(type: string, listener: EventListener) {
        this.listeners.set(type, listener)
      }
      emit(eventName: string, payload: Record<string, unknown>) {
        this.listeners.get(eventName)?.({ data: JSON.stringify(payload) } as MessageEvent)
      }
    }

    vi.stubGlobal('EventSource', MockSseSource)

    const fetchMock = vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async (input) => {
      const url = String(input)
      if (url.endsWith('/stream-token')) {
        return new Response(JSON.stringify({ stream_token: 'tok-1', expires_in: 60 }))
      }
      if (url.endsWith('/events')) {
        return new Response(JSON.stringify({ event: { id: 1 } }))
      }
      if (url.includes('/audio')) {
        return new Response(
          JSON.stringify({
            session_id: 'mock-session-001',
            correlation_id: 'corr-1',
            status: 'finalized',
            transcript: 'Move these files into the project folder',
            messages: [
              {
                id: 1,
                speaker: 'Student',
                text: 'Move these files into the project folder',
                timestamp: '12:00 PM',
                type: 'final',
                confidence: 0.98,
                revision: 2,
                isRevised: true,
              },
            ],
            events_emitted: 2,
          }),
        )
      }
      if (url.includes('/workflow')) {
        return new Response(
          JSON.stringify({
            session_id: 'mock-session-001',
            status: 'awaiting_approval',
            pending_approvals: [
              {
                approval_id: 'appr-123',
                step_id: 'step-1',
                tool_name: 'move_file',
                risk_level: 'sensitive',
                action_summary: "Execution of 'move_file': Move identified files",
                status: 'pending',
              },
            ],
          }),
        )
      }
      if (url.endsWith('/approvals/appr-123/approve')) {
        return new Response(
          JSON.stringify({
            session_id: 'mock-session-001',
            status: 'succeeded',
            pending_approvals: [],
          }),
        )
      }
      return new Response('{}')
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<App backend={new RealLiveBackend()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Start Session' }))
    await screen.findByText('Session Status: active')
    const sse = MockSseSource.instances[0]
    act(() => {
      sse.onopen?.(new Event('open'))
    })

    fireEvent.click(screen.getByRole('button', { name: 'Start Recording' }))
    await screen.findByText('● Recording in progress')
    fireEvent.click(screen.getByRole('button', { name: 'Stop Recording' }))

    // Approval dialog should open automatically without requiring manual Advance Workflow clicks
    const dialog = await screen.findByRole('dialog', { name: 'Approve or Reject Action' })
    expect(dialog).toBeInTheDocument()
    expect(within(dialog).getAllByText(/Execution of 'move_file': Move identified files/).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('Approval review').nextSibling).toHaveTextContent('active')

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(screen.getByText('Approval Decision: Approved')).toBeInTheDocument()
      expect(screen.getByText('Actions executed: 1')).toBeInTheDocument()
      expect(screen.getByText('Approval review').nextSibling).toHaveTextContent('complete')
    })

    // Simulate matching SSE execution/approval-decision events arriving -> must NOT double-increment executionCount
    act(() => {
      sse.emit('execution', {
        event_id: 20,
        session_id: 'mock-session-001',
        event_type: 'execution',
        payload: { message: 'Approved action executed.', approvalId: 'appr-123' },
      })
    })
    expect(screen.getByText('Actions executed: 1')).toBeInTheDocument()

    expect(
      fetchMock.mock.calls.some(([url]) =>
        String(url).includes('/api/sessions/mock-session-001/workflow?transcript=Move%20these%20files%20into%20the%20project%20folder'),
      ),
    ).toBe(true)
  })

  it('should activate approval workflow when Finalize Interim Transcript finalizes a consequential transcript', async () => {
    class MockSseSource {
      static instances: MockSseSource[] = []
      onopen: ((event: Event) => void) | null = null
      listeners = new Map<string, EventListener>()
      close = vi.fn()
      readonly url: string
      constructor(url: string) {
        this.url = url
        MockSseSource.instances.push(this)
      }
      addEventListener(type: string, listener: EventListener) {
        this.listeners.set(type, listener)
      }
      emit(eventName: string, payload: Record<string, unknown>) {
        this.listeners.get(eventName)?.({ data: JSON.stringify(payload) } as MessageEvent)
      }
    }

    vi.stubGlobal('EventSource', MockSseSource)

    const fetchMock = vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async (input) => {
      const url = String(input)
      if (url.endsWith('/stream-token')) {
        return new Response(JSON.stringify({ stream_token: 'tok-1', expires_in: 60 }))
      }
      if (url.includes('/workflow')) {
        return new Response(
          JSON.stringify({
            session_id: 'mock-session-001',
            status: 'awaiting_approval',
            pending_approvals: [
              {
                approval_id: 'appr-del-1',
                tool_name: 'delete_files',
                risk_level: 'destructive',
                action_summary: "Execution of 'delete_files': Permanently delete files",
                status: 'pending',
              },
            ],
          }),
        )
      }
      if (url.endsWith('/approvals/appr-del-1/reject')) {
        return new Response(
          JSON.stringify({
            session_id: 'mock-session-001',
            status: 'cancelled',
            pending_approvals: [],
          }),
        )
      }
      return new Response(JSON.stringify({ event: { id: 1 } }))
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<App backend={new RealLiveBackend()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start Session' }))
    await screen.findByText('Session Status: active')

    const sse = MockSseSource.instances[0]
    act(() => {
      sse.onopen?.(new Event('open'))
      sse.emit('transcript', {
        event_id: 3,
        session_id: 'mock-session-001',
        event_type: 'transcript',
        payload: {
          id: 9,
          speaker: 'Student',
          text: 'Delete files in project',
          timestamp: '12:02 PM',
          type: 'interim',
          confidence: 0.81,
          revision: 1,
          isRevised: false,
        },
      })
    })

    fireEvent.click(screen.getByRole('button', { name: 'Finalize Interim Transcript' }))

    expect(
      await screen.findByRole('dialog', { name: 'Approve or Reject Action' }),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(screen.getByText(/Approval Decision: Rejected/)).toBeInTheDocument()
      expect(screen.getByText('Approval review').nextSibling).toHaveTextContent('rejected')
      expect(screen.getByText('Actions executed: 0')).toBeInTheDocument()
    })
  })

  it('should restore transcript, workflow state, and pending approval after browser refresh without replaying stale dialogs', async () => {
    class MockSseSource {
      static instances: MockSseSource[] = []
      onopen: ((event: Event) => void) | null = null
      listeners = new Map<string, EventListener>()
      close = vi.fn()
      readonly url: string
      constructor(url: string) {
        this.url = url
        MockSseSource.instances.push(this)
      }
      addEventListener(type: string, listener: EventListener) {
        this.listeners.set(type, listener)
      }
    }

    vi.stubGlobal('EventSource', MockSseSource)
    window.sessionStorage.setItem('voicebot.activeSessionId', 'sess-refresh-1')

    const fetchMock = vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async (input) => {
      const url = String(input)
      if (url.endsWith('/sessions/sess-refresh-1')) {
        return new Response(JSON.stringify({ id: 'sess-refresh-1', state: 'active' }))
      }
      if (url.endsWith('/sessions/sess-refresh-1/stream-token')) {
        return new Response(JSON.stringify({ stream_token: 'tok-refresh', expires_in: 60 }))
      }
      if (url.endsWith('/sessions/sess-refresh-1/events')) {
        return new Response(
          JSON.stringify({
            session_id: 'sess-refresh-1',
            count: 3,
            events: [
              {
                event_id: 1,
                session_id: 'sess-refresh-1',
                event_type: 'start',
                session: { id: 'sess-refresh-1', state: 'active' },
              },
              {
                event_id: 2,
                session_id: 'sess-refresh-1',
                event_type: 'transcript',
                payload: {
                  id: 1,
                  speaker: 'Student',
                  text: 'Move these files into the project folder',
                  timestamp: '12:00 PM',
                  type: 'final',
                  confidence: 0.98,
                  revision: 2,
                  isRevised: true,
                },
              },
              {
                event_id: 3,
                session_id: 'sess-refresh-1',
                event_type: 'workflow',
                payload: [
                  { id: 'audio', label: 'Capture audio', status: 'complete' },
                  { id: 'transcript', label: 'Build transcript', status: 'complete' },
                  { id: 'reasoning', label: 'Generate assistant response', status: 'complete' },
                  { id: 'approval', label: 'Approval review', status: 'active' },
                ],
              },
            ],
          }),
        )
      }
      if (url.endsWith('/sessions/sess-refresh-1/workflow')) {
        return new Response(
          JSON.stringify({
            session_id: 'sess-refresh-1',
            status: 'awaiting_approval',
            pending_approvals: [
              {
                approval_id: 'appr-refresh-99',
                tool_name: 'move_file',
                risk_level: 'sensitive',
                action_summary: "Execution of 'move_file': Move identified files",
                status: 'pending',
              },
            ],
          }),
        )
      }
      return new Response('{}')
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<App backend={new RealLiveBackend()} />)

    expect(await screen.findByText('Session ID: sess-refresh-1')).toBeInTheDocument()
    expect(screen.getByText('Move these files into the project folder')).toBeInTheDocument()
    expect(await screen.findByRole('dialog', { name: 'Approve or Reject Action' })).toBeInTheDocument()
    expect(screen.getByText('Approval review').nextSibling).toHaveTextContent('active')
    expect(MockSseSource.instances[0].url).toBe(
      '/api/sessions/sess-refresh-1/events/stream?last_event_id=3&stream_token=tok-refresh',
    )
  })

  it('should clear stale state across real sessions and recover cleanly from an expired session via SSE and browser refresh', async () => {
    class MockSseSource {
      static instances: MockSseSource[] = []
      onopen: ((event: Event) => void) | null = null
      listeners = new Map<string, EventListener>()
      close = vi.fn()
      readonly url: string
      constructor(url: string) {
        this.url = url
        MockSseSource.instances.push(this)
      }
      addEventListener(type: string, listener: EventListener) {
        this.listeners.set(type, listener)
      }
      emit(eventName: string, payload: Record<string, unknown>) {
        this.listeners.get(eventName)?.({ data: JSON.stringify(payload) } as MessageEvent)
      }
    }

    vi.stubGlobal('EventSource', MockSseSource)

    const fetchMock = vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async (input, init) => {
      const url = String(input)
      if (url.endsWith('/events') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body))
        return new Response(
          JSON.stringify({
            event: { id: 1 },
            session: {
              id: 'mock-session-001',
              state: body.event_type === 'start' ? 'active' : 'completed',
            },
          }),
        )
      }
      if (url.endsWith('/stream-token')) {
        return new Response(JSON.stringify({ stream_token: 'tok-e', expires_in: 60 }))
      }
      if (url.includes('/workflow') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            session_id: 'mock-session-001',
            status: 'awaiting_approval',
            pending_approvals: [
              {
                approval_id: 'appr-exp-1',
                tool_name: 'move_file',
                risk_level: 'sensitive',
                action_summary: "Execution of 'move_file': Move identified files",
                status: 'pending',
              },
            ],
          }),
        )
      }
      if (url.endsWith('/approve')) {
        return new Response(JSON.stringify({ status: 'succeeded', pending_approvals: [] }))
      }
      return new Response('{}')
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<App backend={new RealLiveBackend()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Start Session' }))
    await screen.findByText('Session ID: mock-session-001')

    const sse1 = MockSseSource.instances[0]
    act(() => {
      sse1.onopen?.(new Event('open'))
      sse1.emit('transcript', {
        event_id: 2,
        session_id: 'mock-session-001',
        event_type: 'transcript',
        payload: {
          id: 50,
          speaker: 'Student',
          text: 'move files',
          timestamp: '12:10 PM',
          type: 'interim',
          confidence: 0.85,
          revision: 1,
          isRevised: false,
        },
      })
    })

    fireEvent.click(screen.getByRole('button', { name: 'Finalize Interim Transcript' }))
    expect(await screen.findByRole('dialog', { name: 'Approve or Reject Action' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByText('Actions executed: 1')).toBeInTheDocument()

    // Simulate backend SSE session expiration
    act(() => {
      sse1.emit('expire', {
        event_id: 9,
        session_id: 'mock-session-001',
        event_type: 'expire',
        session: { id: 'mock-session-001', state: 'expired' },
      })
    })

    expect(await screen.findByText('Session Status: expired')).toBeInTheDocument()
    expect(
      screen.getByText('Session expired. Click Start Session to start a new session.'),
    ).toBeInTheDocument()
    expect(window.sessionStorage.getItem('voicebot.activeSessionId')).toBeNull()
    expect(sse1.close).toHaveBeenCalled()

    const startBtn = screen.getByRole('button', { name: 'Start Session' })
    expect(startBtn).toBeEnabled()

    // Starting a new session clears old execution count and transcript timeline
    fireEvent.click(startBtn)
    await screen.findByText('Session Status: active')
    expect(screen.getByText('Session ID: mock-session-001')).toBeInTheDocument()
    expect(screen.getByText('Actions executed: 0')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /Transcript Timeline \(\s*0 messages\s*\)/ })).toBeInTheDocument()
  })

  it('should display an expired notice and allow starting a new session when restoring an expired session on refresh', async () => {
    window.sessionStorage.setItem('voicebot.activeSessionId', 'sess-expired-refresh')
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/sessions/sess-expired-refresh')) {
        return new Response(
          JSON.stringify({ id: 'sess-expired-refresh', state: 'expired' }),
        )
      }
      return new Response('{}')
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<App backend={new RealLiveBackend()} />)

    expect(await screen.findByText('Session Status: expired')).toBeInTheDocument()
    expect(
      screen.getByText('Session expired. Click Start Session to start a new session.'),
    ).toBeInTheDocument()
    expect(
      screen.getByText('Error: Your previous session expired. Click Start Session to start a new session.'),
    ).toBeInTheDocument()
    expect(window.sessionStorage.getItem('voicebot.activeSessionId')).toBeNull()
    expect(screen.getByRole('button', { name: 'Start Session' })).toBeEnabled()
  })
})
