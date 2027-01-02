import RecordPlugin from '../plugins/record.js'
import {
  calculateBarRenderConfig,
  calculateBarSegments,
  computeCanvasPlan,
  sliceChannelData,
} from '../renderer-utils.js'
import WaveSurfer, { type WaveSurferOptions } from '../wavesurfer.js'
import { installMatchMediaStub } from './helpers/match-media.js'

describe('RecordPlugin teardown', () => {
  it('emits record-end BEFORE listeners are cleared on destroy', async () => {
    // An active recorder whose stop() runs the onstop handler synchronously,
    // so the 'record-end' it emits happens inside destroy() itself.
    class SyncStopMediaRecorder extends MockMediaRecorder {
      stop() {
        this.state = 'inactive'
        this.onstop?.()
      }
    }
    const restoreMocks = installRecordingMocks(SyncStopMediaRecorder)
    try {
      const plugin = RecordPlugin.create()
      const onEnd = jest.fn()
      plugin.on('record-end', onEnd)
      await plugin.startRecording()

      plugin.destroy()

      expect(onEnd).toHaveBeenCalledTimes(1)
    } finally {
      restoreMocks()
    }
  })

  it('record-progress works after destroy + re-init', () => {
    const plugin = RecordPlugin.create()
    plugin.destroy()
    plugin._init({} as never)

    const internals = plugin.__recordInternalsForTests()
    const onProgress = jest.fn()
    plugin.on('record-progress', onProgress)

    // _init() above set up a fresh lifecycle, with a frame scheduler bound to
    // the fresh post-destroy scope; start()'s synchronous first tick reaches
    // the plugin's tick handler and emits 'record-progress'.
    internals.frameScheduler.start(internals.tick)

    expect(onProgress).toHaveBeenCalled()
  })

  it('stops the frame scheduler on plugin destroy', () => {
    const plugin = RecordPlugin.create()
    const { frameScheduler } = plugin.__recordInternalsForTests()
    frameScheduler.start(jest.fn())
    expect(frameScheduler.running).toBe(true)

    plugin.destroy()

    expect(frameScheduler.running).toBe(false)
  })

  it('destroy is idempotent', () => {
    const plugin = RecordPlugin.create()
    expect(() => {
      plugin.destroy()
      plugin.destroy()
    }).not.toThrow()
  })
})

// A minimal, spec-shaped MediaRecorder mock: `stop()` transitions state to 'inactive'
// synchronously but fires 'onstop' asynchronously via a queued microtask, matching
// real MediaRecorder semantics (and the bug: destroy() completes, including
// super.destroy()'s unAll(), before 'onstop' ever runs).
class MockMediaRecorder {
  static isTypeSupported = () => true
  state: 'inactive' | 'recording' | 'paused' = 'inactive'
  mimeType: string
  ondataavailable: ((event: { data: Blob }) => void) | null = null
  onpause: (() => void) | null = null
  onstop: (() => void) | null = null

  constructor(_stream: MediaStream, opts?: { mimeType?: string }) {
    this.mimeType = opts?.mimeType ?? 'audio/webm'
  }

  start() {
    this.state = 'recording'
  }

  stop() {
    this.state = 'inactive'
    queueMicrotask(() => this.onstop?.())
  }

  pause() {
    this.state = 'paused'
  }

  resume() {
    this.state = 'recording'
  }

  requestData() {
    // no-op
  }
}

class MockAudioContext {
  readonly sampleRate = 48_000

  // The audio clock runs along with the clock of the page
  get currentTime() {
    return performance.now() / 1000
  }

  createMediaStreamSource() {
    return { connect: jest.fn(), disconnect: jest.fn() }
  }
  createAnalyser() {
    return {
      fftSize: 2048,
      frequencyBinCount: 1024,
      getFloatTimeDomainData: jest.fn(),
    }
  }
  close() {
    return Promise.resolve()
  }
}

// Event-capable track mock: real MediaStreamTracks are EventTargets that fire
// 'ended' when the capture device disappears (but NOT on our own stop() calls).
class MockMediaStreamTrack {
  stop = jest.fn()
  addEventListener = jest.fn((type: string, listener: () => void) => {
    if (type === 'ended') this.endedListeners.add(listener)
  })
  removeEventListener = jest.fn((type: string, listener: () => void) => {
    if (type === 'ended') this.endedListeners.delete(listener)
  })
  private endedListeners = new Set<() => void>()

  /** Simulate the device disappearing (dispatches 'ended' to listeners) */
  end() {
    this.endedListeners.forEach((listener) => listener())
  }

  get hasEndedListeners() {
    return this.endedListeners.size > 0
  }
}

function createFakeMicStream(tracks: MockMediaStreamTrack[] = [new MockMediaStreamTrack()]): MediaStream {
  return {
    getTracks: () => tracks,
  } as unknown as MediaStream
}

/** Install the browser recording APIs as mocks; returns a function that restores the originals */
function installRecordingMocks(Recorder: typeof MockMediaRecorder = MockMediaRecorder) {
  const originalAudioContext = global.AudioContext
  const originalMediaRecorder = global.MediaRecorder
  const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
  const originalCreateObjectURL = URL.createObjectURL
  const originalRevokeObjectURL = URL.revokeObjectURL
  global.AudioContext = MockAudioContext as unknown as typeof AudioContext
  global.MediaRecorder = Recorder as unknown as typeof MediaRecorder
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    writable: true,
    value: { getUserMedia: jest.fn().mockResolvedValue(createFakeMicStream()) },
  })
  URL.createObjectURL = jest.fn(() => 'blob:mock-url')
  URL.revokeObjectURL = jest.fn()
  return () => {
    global.AudioContext = originalAudioContext
    global.MediaRecorder = originalMediaRecorder
    if (originalMediaDevices) {
      Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices)
    } else {
      delete (navigator as unknown as Record<string, unknown>).mediaDevices
    }
    URL.createObjectURL = originalCreateObjectURL
    URL.revokeObjectURL = originalRevokeObjectURL
  }
}

const flushMicrotasks = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

describe('RecordPlugin destroy-time record-end delivery (realistic async onstop)', () => {
  const originalAudioContext = global.AudioContext
  const originalMediaRecorder = global.MediaRecorder
  const originalMediaDevices = navigator.mediaDevices
  const originalCreateObjectURL = URL.createObjectURL
  const originalRevokeObjectURL = URL.revokeObjectURL

  beforeEach(() => {
    global.AudioContext = MockAudioContext as unknown as typeof AudioContext
    global.MediaRecorder = MockMediaRecorder as unknown as typeof MediaRecorder
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: { getUserMedia: jest.fn().mockResolvedValue(createFakeMicStream()) },
    })
    // jsdom doesn't implement the Blob URL registry
    URL.createObjectURL = jest.fn(() => 'blob:mock-url')
    URL.revokeObjectURL = jest.fn()
  })

  afterEach(() => {
    global.AudioContext = originalAudioContext
    global.MediaRecorder = originalMediaRecorder
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: originalMediaDevices,
    })
    URL.createObjectURL = originalCreateObjectURL
    URL.revokeObjectURL = originalRevokeObjectURL
  })

  it('delivers the final record-end blob to listeners even though onstop fires after destroy() returns', async () => {
    const plugin = RecordPlugin.create()
    const onEnd = jest.fn()
    plugin.on('record-end', onEnd)

    await plugin.startRecording()
    plugin.destroy()

    // The real MediaRecorder mock's 'onstop' hasn't run yet at this point —
    // it's a queued microtask, exactly like the browser.
    expect(onEnd).not.toHaveBeenCalled()

    await flushMicrotasks()

    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(onEnd.mock.calls[0][0]).toBeInstanceOf(Blob)

    // renderRecordedAudio defaults to true, so without the post-destroy guard
    // this post-destroy onstop would call createObjectURL() again for a blob
    // URL that destroy()'s own revocation pass (which already ran) would
    // never revoke -- a leak. destroy() itself revoked once synchronously;
    // the guard must prevent any further calls from this async onstop.
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  it.each<[string, ('stopRecording' | 'stopMic')[]]>([
    ['stopRecording()', ['stopRecording']],
    ['stopMic()', ['stopMic']],
    ['stopRecording() and stopMic()', ['stopRecording', 'stopMic']],
  ])('delivers the final record-end blob when destroy() comes right after %s', async (_calls, methods) => {
    const plugin = RecordPlugin.create()
    const onEnd = jest.fn()
    plugin.on('record-end', onEnd)

    await plugin.startRecording()
    const recorder = plugin.__recordInternalsForTests().mediaRecorder as unknown as MockMediaRecorder
    methods.forEach((method) => plugin[method]())
    plugin.destroy()
    if (recorder.state !== 'inactive') recorder.stop() // what the browser does once every track has ended
    await flushMicrotasks()

    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(onEnd).toHaveBeenCalledWith(expect.any(Blob))
  })

  it('creates no recorded-audio blob URL when a record-end listener destroys the plugin', async () => {
    const plugin = RecordPlugin.create()
    const onEnd = jest.fn(() => plugin.destroy())
    plugin.on('record-end', onEnd)

    await plugin.startRecording()
    plugin.stopRecording()
    await flushMicrotasks()

    expect(onEnd).toHaveBeenCalledTimes(1)
    // destroy() ran its revocation pass inside the listener: a URL created
    // after the emit returns would never be revoked
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  it('does not double-deliver record-end on a normal (non-destroy) stop', async () => {
    const plugin = RecordPlugin.create()
    const onEnd = jest.fn()
    plugin.on('record-end', onEnd)

    await plugin.startRecording()
    plugin.stopRecording()
    await flushMicrotasks()

    expect(onEnd).toHaveBeenCalledTimes(1)

    // Destroying afterwards (recorder already inactive) must not re-deliver.
    plugin.destroy()
    await flushMicrotasks()

    expect(onEnd).toHaveBeenCalledTimes(1)
  })

  it('stops the progress when the recorder stops on its own because its tracks were stopped', async () => {
    const plugin = RecordPlugin.create()
    const onEnd = jest.fn()
    plugin.on('record-end', onEnd)
    const internals = plugin.__recordInternalsForTests()

    await plugin.startRecording()
    const recorder = internals.mediaRecorder as unknown as MockMediaRecorder
    expect(internals.frameScheduler.running).toBe(true)

    plugin.stopMic()
    recorder.stop() // what the browser does once every track has ended
    await flushMicrotasks()

    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(internals.frameScheduler.running).toBe(false)
    plugin.destroy()
  })

  it('keeps a recording that starts before the previous one has ended', async () => {
    const plugin = RecordPlugin.create()
    const load = jest.fn()
    plugin._init({ options: {}, setOptions: jest.fn(), load } as never)
    const onEnd = jest.fn()
    plugin.on('record-end', onEnd)
    const internals = plugin.__recordInternalsForTests()

    await plugin.startRecording()
    plugin.stopRecording()
    await plugin.startRecording()
    await flushMicrotasks()

    // The first recording is delivered, and the second one goes on
    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(load).not.toHaveBeenCalled()
    expect(plugin.isRecording()).toBe(true)
    expect(internals.stream).not.toBeNull()
    expect(internals.frameScheduler.running).toBe(true)

    // The microphone is still released when the second one ends
    plugin.stopRecording()
    await flushMicrotasks()
    expect(onEnd).toHaveBeenCalledTimes(2)
    expect(load).toHaveBeenCalledTimes(1)
    expect(internals.stream).toBeNull()
    expect(internals.frameScheduler.running).toBe(false)
    plugin.destroy()
  })

  it('keeps a recording started by a record-end listener', async () => {
    const plugin = RecordPlugin.create()
    plugin.once('record-end', () => plugin.startRecording())

    await plugin.startRecording()
    plugin.stopRecording()
    await flushMicrotasks()

    expect(plugin.isRecording()).toBe(true)
    plugin.destroy()
  })

  it('restarting while recording discards the old session without a spurious record-end or foreign chunks', async () => {
    const plugin = RecordPlugin.create()
    const onEnd = jest.fn()
    const onStart = jest.fn()
    plugin.on('record-end', onEnd)
    plugin.on('record-start', onStart)

    await plugin.startRecording()
    const recorderOf = () => plugin.__recordInternalsForTests().mediaRecorder as unknown as MockMediaRecorder
    const firstRecorder = recorderOf()
    // The first session produces a chunk
    firstRecorder.ondataavailable?.({ data: new Blob(['old-session-chunk']) })

    // Restart: the old recorder's queued 'stop' must not dispatch into the
    // new session's handlers (spurious record-end right after record-start)
    await plugin.startRecording()
    await flushMicrotasks()

    expect(onStart).toHaveBeenCalledTimes(2)
    expect(onEnd).not.toHaveBeenCalled()
    expect(recorderOf()).not.toBe(firstRecorder)

    // The new session's final blob must not contain the old session's chunk
    plugin.stopRecording()
    await flushMicrotasks()
    expect(onEnd).toHaveBeenCalledTimes(1)
    expect((onEnd.mock.calls[0][0] as Blob).size).toBe(0)
  })

  it('stopMic restores the hijacked wavesurfer options after a preview-only mic session', async () => {
    const plugin = RecordPlugin.create({ scrollingWaveform: true })
    const options: Record<string, unknown> = { interact: true, cursorWidth: 2, normalize: false }
    const wavesurfer = {
      options,
      setOptions: jest.fn((opts: Record<string, unknown>): void => {
        Object.assign(options, opts)
      }),
    }
    plugin._init(wavesurfer as never)

    await plugin.startMic()
    expect(wavesurfer.options.interact).toBe(false)
    expect(wavesurfer.options.cursorWidth).toBe(0)

    // A preview-only session: no recording, just stopMic(). Previously the
    // options were only restored on the record-end render path or destroy.
    plugin.stopMic()
    expect(wavesurfer.options.interact).toBe(true)
    expect(wavesurfer.options.cursorWidth).toBe(2)
    plugin.destroy()
  })

  describe('option restore on stopMic (only the keys the plugin overrides)', () => {
    const createHost = (options: Record<string, unknown>) => ({
      options,
      getWidth: () => 500,
      getDuration: () => 5,
      load: jest.fn().mockResolvedValue(undefined),
      setTime: jest.fn(),
      setOptions: jest.fn((opts: Record<string, unknown>): void => {
        Object.assign(options, opts)
      }),
    })

    it('keeps an option the app changed during the mic session', async () => {
      const plugin = RecordPlugin.create({ scrollingWaveform: true })
      const wavesurfer = createHost({ interact: true, cursorWidth: 2, waveColor: 'blue', height: 100 })
      plugin._init(wavesurfer as never)

      await plugin.startMic()
      wavesurfer.setOptions({ waveColor: 'red', height: 200 })
      plugin.stopMic()

      expect(wavesurfer.options.waveColor).toBe('red')
      expect(wavesurfer.options.height).toBe(200)
      plugin.destroy()
    })

    it('restores every overridden key to its pre-session value, including previously unset keys', async () => {
      const plugin = RecordPlugin.create({ scrollingWaveform: true })
      // normalize and maxPeak are not set at all before the session
      const wavesurfer = createHost({ interact: true, cursorWidth: 2 })
      plugin._init(wavesurfer as never)

      await plugin.startMic()
      expect(wavesurfer.options).toMatchObject({ interact: false, cursorWidth: 0, normalize: true, maxPeak: 1 })
      plugin.stopMic()

      expect(wavesurfer.options.interact).toBe(true)
      expect(wavesurfer.options.cursorWidth).toBe(2)
      expect(wavesurfer.options.normalize).toBeUndefined()
      expect(wavesurfer.options.maxPeak).toBeUndefined()
      plugin.destroy()
    })

    it('restores the minPxPerSec the continuous waveform set, and only that', async () => {
      let drawWaveform!: () => void
      const intervalSpy = jest.spyOn(global, 'setInterval').mockImplementation(((callback: () => void) => {
        drawWaveform = callback
        return 1
      }) as typeof setInterval)
      const plugin = RecordPlugin.create({ continuousWaveform: true, continuousWaveformDuration: 5 })
      const wavesurfer = createHost({ interact: true, minPxPerSec: 0, cursorWidth: 2 })
      plugin._init(wavesurfer as never)

      try {
        await plugin.startMic()
        drawWaveform()
        await flushMicrotasks()
        expect(wavesurfer.options.minPxPerSec).toBe(100)
        // Not overridden in continuous mode, so an app change survives
        wavesurfer.setOptions({ cursorWidth: 3 })

        plugin.stopMic()
        expect(wavesurfer.options.minPxPerSec).toBe(0)
        expect(wavesurfer.options.interact).toBe(true)
        expect(wavesurfer.options.cursorWidth).toBe(3)
      } finally {
        plugin.destroy()
        intervalSpy.mockRestore()
      }
    })

    it('leaves minPxPerSec restored when a timeupdate listener destroys the plugin mid-frame', async () => {
      let drawWaveform!: () => void
      const intervalSpy = jest.spyOn(global, 'setInterval').mockImplementation(((callback: () => void) => {
        drawWaveform = callback
        return 1
      }) as typeof setInterval)
      const plugin = RecordPlugin.create({ continuousWaveform: true, continuousWaveformDuration: 5 })
      const wavesurfer = createHost({ interact: true, minPxPerSec: 0 })
      // WaveSurfer.setTime() emits 'timeupdate' synchronously; an app listener may destroy the plugin there
      wavesurfer.setTime.mockImplementation(() => plugin.destroy())
      plugin._init(wavesurfer as never)

      try {
        await plugin.startMic()
        drawWaveform()
        await flushMicrotasks()

        expect(wavesurfer.setTime).toHaveBeenCalledTimes(1)
        // destroy() restored the host options; the frame must not set the zoom again
        expect(wavesurfer.options.minPxPerSec).toBe(0)
        expect(wavesurfer.options.interact).toBe(true)
      } finally {
        plugin.destroy()
        intervalSpy.mockRestore()
      }
    })

    it('overrides the options again when a paused recording resumes, and restores them at the end', async () => {
      let drawWaveform!: () => void
      const intervalSpy = jest.spyOn(global, 'setInterval').mockImplementation(((callback: () => void) => {
        drawWaveform = callback
        return 1
      }) as typeof setInterval)
      const plugin = RecordPlugin.create({ continuousWaveform: true, continuousWaveformDuration: 5 })
      const wavesurfer = { ...createHost({ interact: true, minPxPerSec: 0 }), replacePeaks: jest.fn(() => true) }
      plugin._init(wavesurfer as never)

      try {
        await plugin.startRecording()
        const recorder = plugin.__recordInternalsForTests().mediaRecorder as unknown as MockMediaRecorder
        drawWaveform()
        await flushMicrotasks()

        plugin.pauseRecording()
        recorder.onpause?.()
        expect(wavesurfer.options).toMatchObject({ interact: true, minPxPerSec: 0 })

        // The paused recording is now the media source
        wavesurfer.getDuration = () => 0.5
        wavesurfer.load.mockClear()
        plugin.resumeRecording()
        drawWaveform()
        await flushMicrotasks()
        expect(wavesurfer.options).toMatchObject({ interact: false, minPxPerSec: 100 })
        // Only a load clears it, for the preview to be 5 seconds long again
        expect(wavesurfer.load).toHaveBeenCalledTimes(1)
        expect(wavesurfer.load).toHaveBeenCalledWith('', [expect.anything()], 5)

        drawWaveform()
        expect(wavesurfer.load).toHaveBeenCalledTimes(1)

        plugin.stopRecording()
        await flushMicrotasks()
        expect(wavesurfer.options).toMatchObject({ interact: true, minPxPerSec: 0 })
      } finally {
        plugin.destroy()
        intervalSpy.mockRestore()
      }
    })

    it('overrides the options again when a new recording starts while one is paused', async () => {
      let drawWaveform!: () => void
      const intervalSpy = jest.spyOn(global, 'setInterval').mockImplementation(((callback: () => void) => {
        drawWaveform = callback
        return 1
      }) as typeof setInterval)
      const plugin = RecordPlugin.create({ continuousWaveform: true, continuousWaveformDuration: 5 })
      const wavesurfer = { ...createHost({ interact: true, minPxPerSec: 0 }), replacePeaks: jest.fn(() => true) }
      plugin._init(wavesurfer as never)

      try {
        await plugin.startRecording()
        const recorder = plugin.__recordInternalsForTests().mediaRecorder as unknown as MockMediaRecorder
        drawWaveform()
        await flushMicrotasks()

        plugin.pauseRecording()
        recorder.onpause?.()
        expect(wavesurfer.options).toMatchObject({ interact: true, minPxPerSec: 0 })

        // The paused recording is now the media source
        wavesurfer.getDuration = () => 0.5
        wavesurfer.load.mockClear()
        await plugin.startRecording()
        drawWaveform()
        await flushMicrotasks()
        expect(wavesurfer.options).toMatchObject({ interact: false, minPxPerSec: 100 })
        expect(wavesurfer.load).toHaveBeenCalledWith('', [expect.anything()], 5)

        plugin.stopRecording()
        await flushMicrotasks()
        expect(wavesurfer.options).toMatchObject({ interact: true, minPxPerSec: 0 })
      } finally {
        plugin.destroy()
        intervalSpy.mockRestore()
      }
    })

    it('keeps the overrides when the pause event arrives after the recording resumed', async () => {
      const plugin = RecordPlugin.create({ scrollingWaveform: true })
      const onPause = jest.fn()
      plugin.on('record-pause', onPause)
      const wavesurfer = createHost({ interact: true, cursorWidth: 2 })
      plugin._init(wavesurfer as never)

      await plugin.startRecording()
      const recorder = plugin.__recordInternalsForTests().mediaRecorder as unknown as MockMediaRecorder
      plugin.pauseRecording()
      plugin.resumeRecording()
      recorder.onpause?.()

      expect(onPause).toHaveBeenCalledTimes(1)
      expect(wavesurfer.load).not.toHaveBeenCalled()
      expect(wavesurfer.options).toMatchObject({ interact: false, cursorWidth: 0, normalize: true, maxPeak: 1 })
      plugin.destroy()
      expect(wavesurfer.options).toMatchObject({ interact: true, cursorWidth: 2 })
    })

    it('keeps an option the app changed before resuming when the paused recording is not rendered', async () => {
      const plugin = RecordPlugin.create({ scrollingWaveform: true, renderRecordedAudio: false })
      const wavesurfer = createHost({ interact: true, cursorWidth: 2 })
      plugin._init(wavesurfer as never)

      await plugin.startRecording()
      const recorder = plugin.__recordInternalsForTests().mediaRecorder as unknown as MockMediaRecorder
      plugin.pauseRecording()
      recorder.onpause?.()
      wavesurfer.setOptions({ cursorWidth: 5 })
      plugin.resumeRecording()

      expect(wavesurfer.options.cursorWidth).toBe(5)
      plugin.destroy()
      expect(wavesurfer.options).toMatchObject({ interact: true, cursorWidth: 2 })
    })

    it('does not pass load-time options (peaks, duration, audioRate, mediaControls) to the restore', async () => {
      const plugin = RecordPlugin.create({ scrollingWaveform: true })
      const wavesurfer = createHost({
        interact: true,
        cursorWidth: 2,
        peaks: [[0.1, 0.2]],
        duration: 10,
        audioRate: 1.5,
        mediaControls: true,
      })
      plugin._init(wavesurfer as never)

      await plugin.startMic()
      wavesurfer.setOptions.mockClear()
      plugin.stopMic()

      expect(wavesurfer.setOptions).toHaveBeenCalledTimes(1)
      const restored = wavesurfer.setOptions.mock.calls[0][0]
      expect(Object.keys(restored).sort()).toEqual(['cursorWidth', 'interact', 'maxPeak', 'normalize'])
      expect(restored).not.toHaveProperty('peaks')
      expect(restored).not.toHaveProperty('duration')
      plugin.destroy()
    })
  })

  it('does not deliver the old session record-end into a re-initialized lifecycle, but still redelivers to snapshotted listeners', async () => {
    const plugin = RecordPlugin.create()
    const oldLifecycleEnd = jest.fn()
    plugin.on('record-end', oldLifecycleEnd)

    await plugin.startRecording()
    plugin.destroy() // queues the recorder's async onstop; snapshots listeners

    // Re-init BEFORE the queued onstop runs: `destroyed` is false again and
    // this.scope is a fresh object -- the old closure must not cross over.
    plugin._init({} as never)
    const newLifecycleEnd = jest.fn()
    plugin.on('record-end', newLifecycleEnd)

    await flushMicrotasks()

    // The new lifecycle never sees the old session's event or blob render
    expect(newLifecycleEnd).not.toHaveBeenCalled()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    // The listeners snapshotted at destroy still receive the final blob
    expect(oldLifecycleEnd).toHaveBeenCalledTimes(1)
    plugin.destroy()
  })

  it.each(['stopRecording', 'destroy'] as const)('un removes a once record-end listener before %s()', async (end) => {
    const plugin = RecordPlugin.create()
    const removed = jest.fn()
    const kept = jest.fn()
    plugin.once('record-end', removed)
    plugin.once('record-end', kept)
    await plugin.startRecording()

    plugin.un('record-end', removed)
    plugin[end]()
    await flushMicrotasks()

    expect(removed).not.toHaveBeenCalled()
    expect(kept).toHaveBeenCalledTimes(1)
    plugin.destroy()
  })

  it('redelivers the final blob only to record-end listeners still subscribed at destroy (on, once, un)', async () => {
    const plugin = RecordPlugin.create()
    const kept = jest.fn()
    const firedOnce = jest.fn()
    const removedByUn = jest.fn()
    const removedByUnsubscribe = jest.fn()
    const pendingOnce = jest.fn()
    plugin.on('record-end', kept)
    plugin.once('record-end', firedOnce)
    plugin.on('record-end', removedByUn)
    const unsubscribe = plugin.on('record-end', removedByUnsubscribe)

    await plugin.startRecording()
    plugin.stopRecording()
    await flushMicrotasks()
    expect(firedOnce).toHaveBeenCalledTimes(1)

    plugin.un('record-end', removedByUn)
    unsubscribe()
    plugin.once('record-end', pendingOnce)

    await plugin.startRecording()
    plugin.destroy()
    await flushMicrotasks()

    expect(kept).toHaveBeenCalledTimes(2)
    expect(firedOnce).toHaveBeenCalledTimes(1)
    expect(removedByUn).toHaveBeenCalledTimes(1)
    expect(removedByUnsubscribe).toHaveBeenCalledTimes(1)
    expect(pendingOnce).toHaveBeenCalledTimes(1)
    expect(pendingOnce.mock.calls[0][0]).toBeInstanceOf(Blob)
  })

  it('stops the mic as a record-end listener, in subscription order with the app listeners', async () => {
    const plugin = RecordPlugin.create()
    const streamSeen: Record<string, boolean> = {}
    const micIsLive = () => plugin.__recordInternalsForTests().stream !== null
    plugin.on('record-end', () => (streamSeen.before = micIsLive()))

    await plugin.startRecording()
    plugin.on('record-end', () => (streamSeen.after = micIsLive()))
    plugin.stopRecording()
    await flushMicrotasks()

    // Subscribed before startMic(): runs before the plugin's own mic teardown
    expect(streamSeen).toEqual({ before: true, after: false })
    plugin.destroy()
  })

  it('keeps the constructor-time session when registered after startMic()', async () => {
    const track = new MockMediaStreamTrack()
    ;(navigator.mediaDevices.getUserMedia as jest.Mock).mockResolvedValue(createFakeMicStream([track]))
    const plugin = RecordPlugin.create()
    await plugin.startMic()

    // The first _init() adopts the lifecycle the constructor set up
    const options: Record<string, unknown> = { interact: true }
    plugin._init({ options, setOptions: jest.fn((opts) => Object.assign(options, opts)) } as never)
    expect(plugin.__recordInternalsForTests().stream).not.toBeNull()

    plugin.stopMic()
    expect(track.stop).toHaveBeenCalled()
    expect(plugin.__recordInternalsForTests().stream).toBeNull()
    plugin.destroy()
  })

  it('does not deliver the old session record-data-available into a re-initialized lifecycle', async () => {
    const plugin = RecordPlugin.create()
    await plugin.startRecording()
    const oldRecorder = plugin.__recordInternalsForTests().mediaRecorder as unknown as MockMediaRecorder
    plugin.destroy()

    plugin._init({} as never)
    const onData = jest.fn()
    plugin.on('record-data-available', onData)
    oldRecorder.ondataavailable?.({ data: new Blob(['late-chunk']) })
    await flushMicrotasks()

    expect(onData).not.toHaveBeenCalled()
    plugin.destroy()
  })

  it('keeps the newest microphone when an older permission request resolves last', async () => {
    let grantOlder!: (stream: MediaStream) => void
    const olderTracks = [new MockMediaStreamTrack(), new MockMediaStreamTrack()]
    const latestTrack = new MockMediaStreamTrack()
    const latestStream = createFakeMicStream([latestTrack])
    ;(navigator.mediaDevices.getUserMedia as jest.Mock)
      .mockReturnValueOnce(new Promise<MediaStream>((resolve) => (grantOlder = resolve)))
      .mockResolvedValueOnce(latestStream)

    const plugin = RecordPlugin.create()
    const older = plugin.startMic()
    await expect(plugin.startMic()).resolves.toBe(latestStream)
    grantOlder(createFakeMicStream(olderTracks))
    await expect(older).rejects.toMatchObject({ name: 'AbortError' })
    olderTracks.forEach((track) => expect(track.stop).toHaveBeenCalledTimes(1))
    expect(latestTrack.stop).not.toHaveBeenCalled()
    plugin.stopMic()
    expect(latestTrack.stop).toHaveBeenCalledTimes(1)
    plugin.destroy()
  })

  it('releases a microphone granted after stopMic', async () => {
    const track = new MockMediaStreamTrack()
    ;(navigator.mediaDevices.getUserMedia as jest.Mock).mockResolvedValueOnce(createFakeMicStream([track]))
    const plugin = RecordPlugin.create()
    const pending = plugin.startMic()
    plugin.stopMic()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(track.stop).toHaveBeenCalledTimes(1)
    expect(plugin.__recordInternalsForTests().stream).toBeNull()
    plugin.destroy()
  })

  it('cancels a recording when the granted stream is stopped before recording starts', async () => {
    const plugin = RecordPlugin.create()
    const pending = plugin.startRecording()
    await Promise.resolve()
    plugin.stopMic()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(plugin.isActive()).toBe(false)
    plugin.destroy()
  })

  it('stops the granted tracks when destroy + re-init happens during a pending getUserMedia', async () => {
    let grantStream!: (stream: MediaStream) => void
    ;(navigator.mediaDevices.getUserMedia as jest.Mock).mockImplementation(
      () =>
        new Promise<MediaStream>((resolve) => {
          grantStream = resolve
        }),
    )

    const plugin = RecordPlugin.create()
    // renderMicStream()'s first step: the stream must not be attached to anything
    const createSourceSpy = jest.spyOn(MockAudioContext.prototype, 'createMediaStreamSource')

    const micPromise = plugin.startMic()
    plugin.destroy()
    plugin._init({} as never) // a fresh lifecycle -- the request's own scope stays disposed

    const trackStop = jest.fn()
    grantStream({ getTracks: () => [{ stop: trackStop }] } as unknown as MediaStream)

    await expect(micPromise).rejects.toThrow(/destroyed/)
    expect(trackStop).toHaveBeenCalled()
    expect(createSourceSpy).not.toHaveBeenCalled()
    createSourceSpy.mockRestore()
    plugin.destroy()
  })

  it('does not include paused time in record duration after resuming', async () => {
    let now = 1_000
    const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now)
    const plugin = RecordPlugin.create()
    const onProgress = jest.fn()
    plugin.on('record-progress', onProgress)

    try {
      await plugin.startRecording()

      now = 1_500
      plugin.__recordInternalsForTests().tick()
      expect(plugin.getDuration()).toBe(500)

      plugin.pauseRecording()
      now = 16_500
      onProgress.mockClear()
      plugin.resumeRecording()

      expect(plugin.getDuration()).toBe(500)
      expect(onProgress).toHaveBeenLastCalledWith(500)

      now = 16_600
      plugin.__recordInternalsForTests().tick()
      expect(plugin.getDuration()).toBe(600)
    } finally {
      plugin.destroy()
      await flushMicrotasks()
      nowSpy.mockRestore()
    }
  })

  it('reports the whole recording as the duration when it stops long after the last progress tick', async () => {
    let now = 1_000
    const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now)
    const plugin = RecordPlugin.create()
    const durationAtEnd = jest.fn()
    plugin.on('record-end', () => durationAtEnd(plugin.getDuration()))

    try {
      await plugin.startRecording()
      now = 1_500
      plugin.__recordInternalsForTests().tick()

      // No animation frame runs from here on, as in a background tab
      now = 31_500
      plugin.stopRecording()
      expect(plugin.getDuration()).toBe(30_500)
      await flushMicrotasks()
      expect(durationAtEnd).toHaveBeenCalledWith(30_500)

      // A paused recording keeps the duration it had when it was paused
      await plugin.startRecording()
      now = 32_500
      plugin.pauseRecording()
      now = 40_000
      plugin.stopRecording()
      expect(plugin.getDuration()).toBe(1_000)
    } finally {
      plugin.destroy()
      await flushMicrotasks()
      nowSpy.mockRestore()
    }
  })

  it('keeps the continuous waveform cursor aligned after late draws, a mic preview, and a paused progress clock', async () => {
    let now = 1_000
    const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now)
    const analyserSpy = jest.spyOn(MockAudioContext.prototype, 'createAnalyser').mockReturnValue({
      fftSize: 32,
      frequencyBinCount: 16,
      getFloatTimeDomainData: jest.fn((samples: Float32Array) => samples.fill(0.5)),
    })
    let drawWaveform!: () => void
    const intervalSpy = jest.spyOn(global, 'setInterval').mockImplementation(((callback: () => void) => {
      drawWaveform = callback
      return 1
    }) as typeof setInterval)
    const wavesurfer = {
      options: { interact: true, minPxPerSec: 1 },
      getWidth: () => 500,
      getDuration: () => 5,
      load: jest.fn().mockResolvedValue(undefined),
      replacePeaks: jest.fn().mockReturnValue(true),
      setTime: jest.fn(),
      setOptions: jest.fn(),
    }
    const plugin = RecordPlugin.create({ continuousWaveform: true, continuousWaveformDuration: 5 })
    plugin._init(wavesurfer as never)

    try {
      await plugin.startMic()
      drawWaveform()
      now = 3_000
      drawWaveform() // only two callbacks in two seconds of preview

      await plugin.startRecording() // reset the preview's waveform position
      drawWaveform()
      now = 3_500
      drawWaveform() // one delayed callback after 500 ms of recording

      // Only the session's first frame is a real load(); the rest swap peaks
      expect(wavesurfer.load).toHaveBeenCalledTimes(1)
      expect(wavesurfer.replacePeaks).toHaveBeenCalledTimes(3)
      const lastRender = wavesurfer.replacePeaks.mock.calls[wavesurfer.replacePeaks.mock.calls.length - 1]
      const peaks = lastRender[0][0] as Float32Array
      expect(peaks[0]).toBe(0.5)
      expect(peaks[50]).toBe(0.5)
      expect(peaks[51]).toBe(0)
      await flushMicrotasks()
      expect(wavesurfer.setTime).toHaveBeenLastCalledWith(0.5)

      // The waveform interval can keep drawing while animation-frame progress
      // callbacks are suspended. Pausing must preserve the elapsed recording
      // time even though handleTick() has not advanced this.duration.
      plugin.pauseRecording()
      expect(plugin.getDuration()).toBe(500)
      now = 13_500
      plugin.resumeRecording()
      now = 13_600
      drawWaveform()

      const resumedPeaks = wavesurfer.replacePeaks.mock.calls[
        wavesurfer.replacePeaks.mock.calls.length - 1
      ][0][0] as Float32Array
      expect(resumedPeaks[51]).toBe(0.5)
      expect(resumedPeaks[60]).toBe(0.5)
      expect(resumedPeaks[61]).toBe(0)
      await flushMicrotasks()
      expect(wavesurfer.setTime).toHaveBeenLastCalledWith(0.6)
    } finally {
      plugin.destroy()
      await flushMicrotasks()
      intervalSpy.mockRestore()
      analyserSpy.mockRestore()
      nowSpy.mockRestore()
    }
  })

  describe('live preview against a real WaveSurfer', () => {
    const originalGetContext = window.HTMLCanvasElement.prototype.getContext

    beforeAll(() => {
      installMatchMediaStub()
      // jsdom has no canvas backend: stub the 2D context the real renderer draws on
      window.HTMLCanvasElement.prototype.getContext = jest.fn(() => ({
        beginPath: jest.fn(),
        rect: jest.fn(),
        roundRect: jest.fn(),
        moveTo: jest.fn(),
        lineTo: jest.fn(),
        closePath: jest.fn(),
        fill: jest.fn(),
        drawImage: jest.fn(),
        fillRect: jest.fn(),
        createLinearGradient: jest.fn(() => ({ addColorStop: jest.fn() })),
        globalCompositeOperation: '',
        canvas: { width: 100, height: 100 },
      })) as never
    })

    afterAll(() => {
      window.HTMLCanvasElement.prototype.getContext = originalGetContext
    })

    const setUp = (
      pluginOptions: Parameters<typeof RecordPlugin.create>[0],
      wavesurferOptions?: Partial<WaveSurferOptions>,
      // Fills the analyser window with the sound up to now
      listen?: (samples: Float32Array) => void,
    ) => {
      const start = 1_000
      let now = start
      const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now)
      let level = 0
      const analyserSpy = jest.spyOn(MockAudioContext.prototype, 'createAnalyser').mockReturnValue({
        fftSize: 32,
        frequencyBinCount: 16,
        getFloatTimeDomainData: jest.fn((samples: Float32Array) => {
          if (listen) return listen(samples)
          samples.fill(0)
          // A transient in the last millisecond of the analyser window.
          samples[samples.length - 8] = level
        }),
      })
      let drawWaveform!: () => void
      const intervalSpy = jest.spyOn(global, 'setInterval').mockImplementation(((callback: () => void) => {
        drawWaveform = callback
        return 1
      }) as typeof setInterval)

      const wavesurfer = WaveSurfer.create({ ...wavesurferOptions, container: document.createElement('div') })
      const plugin = wavesurfer.registerPlugin(RecordPlugin.create(pluginOptions))
      const events = { load: 0, decode: 0, ready: 0 }
      wavesurfer.on('load', () => events.load++)
      wavesurfer.on('decode', () => events.decode++)
      wavesurfer.on('ready', () => events.ready++)

      // One preview frame: the analyser reports `nextLevel`, a bit over 10 ms
      // pass (exactly 10 ms can floor two frames onto one continuous sample)
      const tick = (nextLevel: number) => {
        level = nextLevel
        now += 11
        drawWaveform()
      }
      // Goes to `time`, in ms since the start
      const at = (time: number) => {
        now = start + time
      }
      // One preview frame at `time`
      const frame = (time: number) => {
        at(time)
        drawWaveform()
      }
      const restore = () => {
        wavesurfer.destroy()
        intervalSpy.mockRestore()
        analyserSpy.mockRestore()
        nowSpy.mockRestore()
      }
      return { wavesurfer, plugin, events, tick, at, frame, restore }
    }

    it('scrolling: emits load/decode/ready once per mic session while every tick updates the waveform', async () => {
      const { wavesurfer, plugin, events, tick, restore } = setUp({
        scrollingWaveform: true,
        scrollingWaveformWindow: 1,
      })
      try {
        await plugin.startMic()
        tick(0.01)
        await flushMicrotasks()
        expect(events).toEqual({ load: 1, decode: 1, ready: 1 })

        const levels = [0.01]
        let previous = wavesurfer.getDecodedData()
        for (let i = 2; i <= 30; i++) {
          tick(i / 100)
          levels.push(i / 100)
          const decoded = wavesurfer.getDecodedData()!
          expect(decoded).not.toBe(previous)
          previous = decoded
          expect(wavesurfer.getDuration()).toBe(1)
          // The window shifted left by one sample: the newest peaks are at the end
          const channel = decoded.getChannelData(0)
          expect(channel).toHaveLength(100)
          expect(Array.from(channel.slice(-levels.length))).toEqual(levels.map((l) => Math.fround(l)))
          expect(channel.slice(0, -levels.length).every((v) => v === 0)).toBe(true)
        }
        await flushMicrotasks()
        expect(events).toEqual({ load: 1, decode: 1, ready: 1 })
        expect(wavesurfer.getState().loadPhase.value).toBe('ready')

        // A new mic session starts with one real load again
        plugin.stopMic()
        await plugin.startMic()
        tick(0.5)
        await flushMicrotasks()
        tick(0.6)
        expect(events).toEqual({ load: 2, decode: 2, ready: 2 })
        // Switching microphones should leave the previous input's peaks behind.
        const channel = wavesurfer.getDecodedData()!.getChannelData(0)
        expect(channel.slice(0, -2).every((v) => v === 0)).toBe(true)
      } finally {
        restore()
      }
    })

    describe('peaks of the live preview', () => {
      const scrolling = { scrollingWaveform: true, scrollingWaveformWindow: 1 }
      const continuous = { continuousWaveform: true, continuousWaveformDuration: 1 }
      const modes = [
        ['scrolling', scrolling],
        ['continuous', continuous],
      ] as const

      // A silent microphone in which play() makes sounds of one millisecond
      const setUpMicrophone = (pluginOptions: Parameters<typeof RecordPlugin.create>[0]) => {
        const samplesPerMs = 48
        const sound = new Float32Array(1000 * samplesPerMs)
        // In milliseconds: sound comes in blocks. The next readings can take a while before and after they copy it
        const audio = { blockSize: 1, slowReadings: [] as [before: number, after: number][] }
        const audioTime = () => Math.floor((performance.now() - start) / audio.blockSize) * audio.blockSize
        const { wavesurfer, plugin, at, frame, restore } = setUp(pluginOptions, undefined, (samples) => {
          const [before, after] = audio.slowReadings.shift() ?? [0, 0]
          at(performance.now() - start + before)
          const end = audioTime() * samplesPerMs
          for (let i = 0; i < samples.length; i++) samples[i] = sound[end - samples.length + i] ?? 0
          at(performance.now() - start + after)
        })
        const start = performance.now()
        const clockSpy = jest
          .spyOn(MockAudioContext.prototype, 'currentTime', 'get')
          .mockImplementation(() => audioTime() / 1000)
        const play = (level: number, time: number) => sound.fill(level, time * samplesPerMs, (time + 1) * samplesPerMs)
        const preview = () => Array.from(wavesurfer.getDecodedData()!.getChannelData(0))
        const shownPeaks = () => preview().filter((peak) => peak > 0)
        return {
          wavesurfer,
          plugin,
          at,
          frame,
          play,
          audio,
          preview,
          shownPeaks,
          restore: () => {
            clockSpy.mockRestore()
            restore()
          },
        }
      }

      it.each(modes)('%s: shows a short sound once, whenever it comes', async (_mode, pluginOptions) => {
        const { plugin, frame, play, shownPeaks, restore } = setUpMicrophone(pluginOptions)
        try {
          await plugin.startMic()
          frame(11)
          await flushMicrotasks()

          play(0.25, 11) // right after a frame
          frame(22)
          frame(33)
          expect(shownPeaks()).toEqual([0.25])

          play(0.5, 43) // right before a frame
          frame(44)
          frame(55)
          expect(shownPeaks()).toEqual([0.25, 0.5])

          play(1, 80)
          frame(500) // a late frame
          frame(511)
          expect(shownPeaks()).toEqual([0.25, 0.5, 1])
        } finally {
          restore()
        }
      })

      it('continuous: shows each sound of a late frame at its own time', async () => {
        const { wavesurfer, plugin, frame, play, preview, shownPeaks, restore } = setUpMicrophone(continuous)
        try {
          await plugin.startMic()
          frame(10)
          await flushMicrotasks()

          // The preview starts with the frame at 10 ms
          frame(25)
          play(0.5, 36)
          frame(55)
          expect(preview().indexOf(0.5)).toBe(2)
          play(1, 205)
          frame(400)
          expect(preview().indexOf(1)).toBe(19)
          expect(shownPeaks()).toEqual([0.5, 1])
          // Only a recording moves the cursor
          expect(wavesurfer.getCurrentTime()).toBe(0)
        } finally {
          restore()
        }
      })

      it('continuous: shows the end of the sound when a frame is later than the analyser window', async () => {
        const { plugin, frame, play, preview, shownPeaks, restore } = setUpMicrophone(continuous)
        try {
          await plugin.startMic()
          frame(10)
          await flushMicrotasks()

          play(0.5, 35) // no longer in the analyser window at 910 ms
          play(1, 455)
          frame(910)
          expect(preview().indexOf(1)).toBe(44)
          expect(shownPeaks()).toEqual([1])
        } finally {
          restore()
        }
      })

      it('continuous: puts the sound of several frames together where they share a peak', async () => {
        const { plugin, frame, play, audio, preview, shownPeaks, restore } = setUpMicrophone(continuous)
        try {
          await plugin.startMic()
          frame(10)
          await flushMicrotasks()

          play(0.5, 21)
          frame(25)
          play(0.25, 26)
          frame(30.002) // starts the next peak with less than one sample
          expect(preview().indexOf(0.5)).toBe(1)
          expect(shownPeaks()).toEqual([0.5])

          play(1, 37)
          audio.blockSize = 7
          frame(40) // has the sound up to 35 ms
          audio.blockSize = 1
          frame(40) // more sound, but a coarse clock shows the same time
          frame(51)
          expect(preview().indexOf(1)).toBe(3)
          expect(shownPeaks()).toEqual([0.5, 1])
        } finally {
          restore()
        }
      })

      it.each(modes)('%s: repeats the last peak until new sound has come in', async (_mode, pluginOptions) => {
        const { plugin, frame, play, audio, shownPeaks, restore } = setUpMicrophone(pluginOptions)
        try {
          await plugin.startMic()
          frame(11)
          await flushMicrotasks()

          play(0.5, 18)
          audio.blockSize = 20
          frame(26)
          frame(37)
          expect(shownPeaks()).toEqual([0.5, 0.5])
          frame(48)
          expect(shownPeaks()).toEqual([0.5])
        } finally {
          restore()
        }
      })

      it.each(modes)('%s: shows sound that comes in while the samples are read once', async (_mode, pluginOptions) => {
        const { plugin, frame, play, audio, shownPeaks, restore } = setUpMicrophone(pluginOptions)
        try {
          await plugin.startMic()
          frame(11)
          await flushMicrotasks()

          play(0.25, 18)
          frame(22)
          play(0.5, 36)
          audio.slowReadings = [[0, 6]]
          frame(33)
          frame(44)
          play(0.75, 46)
          audio.slowReadings = [[6, 0]]
          frame(55)
          frame(66)
          play(1, 80)
          audio.slowReadings = [[6, 0]]
          frame(77)
          frame(88)
          expect(shownPeaks()).toEqual([0.25, 0.5, 0.75, 1])
        } finally {
          restore()
        }
      })

      it.each(modes)('%s: misses no sound when some comes in during every reading', async (_mode, pluginOptions) => {
        const { plugin, frame, play, audio, shownPeaks, restore } = setUpMicrophone(pluginOptions)
        try {
          await plugin.startMic()
          frame(11)
          await flushMicrotasks()

          play(0.5, 20)
          play(1, 47)
          audio.slowReadings = Array(20).fill([0, 6])
          frame(33)
          expect(audio.slowReadings).not.toHaveLength(0)
          expect(shownPeaks()).toEqual([0.5])
          audio.slowReadings = Array(20).fill([6, 0])
          frame(66)
          expect(audio.slowReadings).not.toHaveLength(0)
          expect(shownPeaks()).toEqual([0.5, 1])
        } finally {
          restore()
        }
      })

      it.each(modes)('%s: shows only the sound of the recording', async (_mode, pluginOptions) => {
        const { plugin, at, frame, play, audio, shownPeaks, restore } = setUpMicrophone(pluginOptions)
        try {
          await plugin.startMic()
          frame(11)
          await flushMicrotasks()
          play(1, 12)
          audio.blockSize = 5
          frame(20)
          expect(shownPeaks()).toEqual([1])
          play(1, 21)
          at(26)
          await plugin.startRecording()
          frame(27) // no new sound yet
          expect(shownPeaks()).toEqual([])
          frame(36)
          expect(shownPeaks()).toEqual([])

          audio.blockSize = 1
          play(0.25, 37)
          at(39)
          plugin.pauseRecording()
          play(1, 40)
          frame(47)
          play(1, 48)
          at(50)
          plugin.resumeRecording()
          play(0.5, 58)
          frame(61)
          frame(72)
          expect(shownPeaks()).toEqual([0.25, 0.5])
        } finally {
          restore()
        }
      })

      it.each(modes)('%s: shows the sound right before a pause and before the end', async (mode, pluginOptions) => {
        const { wavesurfer, plugin, at, frame, play, shownPeaks, restore } = setUpMicrophone({
          ...pluginOptions,
          renderRecordedAudio: false,
        })
        try {
          await plugin.startRecording()
          frame(11)
          await flushMicrotasks()

          const replacePeaks = jest.spyOn(wavesurfer, 'replacePeaks')
          play(0.5, 15)
          at(18)
          plugin.pauseRecording()
          expect(replacePeaks).toHaveBeenCalledTimes(1)
          expect(shownPeaks()).toEqual([0.5])
          if (mode === 'continuous') expect(wavesurfer.getCurrentTime()).toBe(0.01)

          play(1, 30)
          at(50)
          plugin.resumeRecording()
          play(0.75, 56)
          at(58)
          plugin.stopRecording()
          frame(60) // before the stop event of the recorder
          expect(replacePeaks).toHaveBeenCalledTimes(2)
          expect(shownPeaks()).toEqual([0.5, 0.75])
          if (mode === 'continuous') expect(wavesurfer.getCurrentTime()).toBe(0.02)
        } finally {
          restore()
        }
      })

      it.each(['pauseRecording', 'stopRecording'] as const)(
        'continuous: %s can be called at a certain time of the recording',
        async (pauseOrStop) => {
          const { wavesurfer, plugin, frame, play, shownPeaks, restore } = setUpMicrophone(continuous)
          try {
            await plugin.startRecording()
            frame(11)
            await flushMicrotasks()

            const timeUpdate = jest.fn((time: number) => {
              if (time >= 0.02) plugin[pauseOrStop]()
            })
            wavesurfer.on('timeupdate', timeUpdate)
            play(0.5, 18)
            frame(25)
            expect(plugin.isRecording()).toBe(false)
            expect(timeUpdate.mock.calls).toEqual([[0.02], [0.02]])
            expect(shownPeaks()).toEqual([0.5])
            plugin.stopRecording()
            if (pauseOrStop === 'pauseRecording') expect(plugin.getDuration()).toBe(25)
          } finally {
            restore()
          }
        },
      )

      it('continuous: keeps the recording when a timeupdate listener destroys the plugin at its end', async () => {
        const { wavesurfer, plugin, at, frame, restore } = setUpMicrophone(continuous)
        try {
          const onEnd = jest.fn()
          plugin.on('record-end', onEnd)
          await plugin.startRecording()
          frame(11)
          await flushMicrotasks()
          const timeUpdate = jest.fn(() => plugin.destroy())
          wavesurfer.on('timeupdate', timeUpdate)
          at(25)
          plugin.stopRecording()
          expect(timeUpdate).toHaveBeenCalledTimes(1)
          await flushMicrotasks()
          expect(onEnd).toHaveBeenCalledTimes(1)
        } finally {
          restore()
        }
      })

      it.each(modes)('%s: does not draw over a paused recording when it ends', async (_mode, pluginOptions) => {
        const { wavesurfer, plugin, frame, restore } = setUpMicrophone(pluginOptions)
        try {
          await plugin.startRecording()
          frame(11)
          await flushMicrotasks()
          plugin.pauseRecording()
          const replacePeaks = jest.spyOn(wavesurfer, 'replacePeaks')
          plugin.stopRecording()
          expect(replacePeaks).not.toHaveBeenCalled()
        } finally {
          restore()
        }
      })
    })

    it('draws a fresh mic preview after a recording ends without starting another recording', async () => {
      const { wavesurfer, plugin, events, tick, restore } = setUp({
        scrollingWaveform: true,
        renderRecordedAudio: false,
      })
      try {
        await plugin.startRecording()
        tick(0.75)
        await flushMicrotasks()
        plugin.stopRecording()
        await flushMicrotasks()

        await plugin.startMic()
        tick(0.25)
        await flushMicrotasks()
        expect(events.ready).toBe(2)
        const channel = wavesurfer.getDecodedData()!.getChannelData(0)
        expect(channel[channel.length - 1]).toBe(0.25)
        expect(Math.max(...channel)).toBe(0.25)
      } finally {
        restore()
      }
    })

    // The bars the renderer draws for the waveform as it is now, canvas by canvas as it draws them.
    // jsdom has no layout, so the width of the waveform is given
    const drawnBars = (wavesurfer: WaveSurfer, width: number, pixelRatio = 1) => {
      const { options } = wavesurfer
      const channelData = [wavesurfer.getDecodedData()!.getChannelData(0)]
      return computeCanvasPlan({ totalWidth: width, clientWidth: width, options }).slots.flatMap((slot) => {
        const data = sliceChannelData({ channelData, offset: slot.offset, clampedWidth: slot.width, totalWidth: width })
        const canvasWidth = Math.round(slot.width * pixelRatio)
        const config = calculateBarRenderConfig({
          width: canvasWidth,
          height: 100,
          length: data[0].length,
          options,
          pixelRatio,
        })
        return calculateBarSegments({
          ...config,
          channelData: data,
          vScale: 1,
          canvasHeight: 100,
          barAlign: undefined,
        }).map((bar) => ({ x: Math.round(slot.offset * pixelRatio) + bar.x, height: bar.height }))
      })
    }
    // A level that differs from frame to frame, as a microphone's does
    const microphone = () => {
      let seed = 1
      return () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
    }

    it('scrolling with bars: a bar keeps its height while it moves across the window', async () => {
      // The default window: 5 seconds, 500 preview frames
      const { wavesurfer, plugin, tick, restore } = setUp({ scrollingWaveform: true }, { barWidth: 4, barGap: 4 })
      // 800 px make 100 bars of 8 px, five frames to a bar
      const width = 800
      jest.spyOn(wavesurfer, 'getWidth').mockReturnValue(width)
      const heights = () => drawnBars(wavesurfer, width).map((bar) => bar.height)
      const level = microphone()

      try {
        await plugin.startMic()
        tick(level())
        await flushMicrotasks()
        // Fill the window
        for (let i = 0; i < 520; i++) tick(level())

        let previous = heights()
        let steps = 0
        for (let i = 0; i < 50; i++) {
          tick(level())
          const bars = heights()
          expect(bars).toHaveLength(100)
          // Every bar is either where it was or one bar to the left, at the same height.
          // The newest bar is left out: it grows until its five frames are in.
          const stayed = bars.slice(0, -1).every((height, k) => height === previous[k])
          const movedLeft = bars.slice(0, -1).every((height, k) => height === previous[k + 1])
          expect(stayed || movedLeft).toBe(true)
          if (!stayed) steps++
          previous = bars
        }
        expect(steps).toBe(10)
        expect(wavesurfer.getDuration()).toBe(5)
      } finally {
        restore()
      }
    })

    it('scrolling with bars: the newest frame is in the last bar drawn when the width ends between two bars', async () => {
      const { wavesurfer, plugin, tick, restore } = setUp({ scrollingWaveform: true }, { barWidth: 4, barGap: 4 })
      // 803 px: the renderer draws 100 bars on an 800 px canvas and leaves the last 3 px empty
      const width = 803
      jest.spyOn(wavesurfer, 'getWidth').mockReturnValue(width)
      const heights = () => drawnBars(wavesurfer, width).map((bar) => bar.height)
      const level = microphone()

      try {
        await plugin.startMic()
        tick(level() / 2)
        await flushMicrotasks()
        for (let i = 0; i < 520; i++) tick(level() / 2)
        const quiet = Math.max(...heights())

        // One frame louder than any before it
        tick(1)

        const bars = heights()
        expect(bars).toHaveLength(100)
        expect(bars[99]).toBeGreaterThan(quiet)
        expect(bars.slice(0, 99).every((height) => height <= quiet)).toBe(true)
      } finally {
        restore()
      }
    })

    it('scrolling with bars: fills every bar on a high-density screen, where a bar with no width is one device pixel', async () => {
      const pixelRatio = 2
      const originalPixelRatio = window.devicePixelRatio
      Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: pixelRatio })
      const { wavesurfer, plugin, tick, restore } = setUp({ scrollingWaveform: true }, { barGap: 4 })
      // 400 px are 800 device pixels: a 1 px bar and an 8 px gap, 9 px a bar, 89 bars
      const width = 400
      jest.spyOn(wavesurfer, 'getWidth').mockReturnValue(width)
      const level = microphone()

      try {
        await plugin.startMic()
        tick(level())
        await flushMicrotasks()
        for (let i = 0; i < 520; i++) tick(level())

        let previous = drawnBars(wavesurfer, width, pixelRatio).map((bar) => bar.height)
        for (let i = 0; i < 50; i++) {
          tick(level())
          const bars = drawnBars(wavesurfer, width, pixelRatio)
          // No place for a bar is skipped
          expect(bars.map((bar) => bar.x)).toEqual(Array.from({ length: 89 }, (_, k) => k * 9))
          const heights = bars.map((bar) => bar.height)
          const stayed = heights.slice(0, -1).every((height, k) => height === previous[k])
          const movedLeft = heights.slice(0, -1).every((height, k) => height === previous[k + 1])
          expect(stayed || movedLeft).toBe(true)
          previous = heights
        }
      } finally {
        restore()
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: originalPixelRatio })
      }
    })

    it('continuous: emits load/decode/ready once per mic session while every tick updates the waveform', async () => {
      const { wavesurfer, plugin, events, tick, restore } = setUp({
        continuousWaveform: true,
        continuousWaveformDuration: 1,
      })
      // jsdom has no layout: give the waveform a width for the minPxPerSec adjustment
      jest.spyOn(wavesurfer, 'getWidth').mockReturnValue(500)
      try {
        await plugin.startMic()
        tick(0.01)
        await flushMicrotasks()
        expect(events).toEqual({ load: 1, decode: 1, ready: 1 })
        // The minPxPerSec adjustment ran after the first render
        expect(wavesurfer.options.minPxPerSec).toBe(500)

        for (let i = 2; i <= 30; i++) {
          tick(i / 100)
          const channel = wavesurfer.getDecodedData()!.getChannelData(0)
          expect(wavesurfer.getDuration()).toBe(1)
          expect(Math.max(...channel)).toBeCloseTo(i / 100)
        }

        // Recording moves the cursor every tick (setTime after each render)
        const setTimeSpy = jest.spyOn(wavesurfer, 'setTime')
        await plugin.startRecording()
        tick(0.4)
        tick(0.4)
        expect(setTimeSpy).toHaveBeenCalledTimes(2)
        expect(setTimeSpy).toHaveBeenLastCalledWith(0.02)

        // The window grows past its initial duration and the duration follows
        for (let i = 0; i < 120; i++) tick(0.3)
        expect(wavesurfer.getDuration()).toBe(2)

        await flushMicrotasks()
        expect(events).toEqual({ load: 1, decode: 1, ready: 1 })
      } finally {
        restore()
      }
    })
  })
})

describe('RecordPlugin capture device loss (track "ended")', () => {
  const originalAudioContext = global.AudioContext
  const originalMediaRecorder = global.MediaRecorder
  const originalMediaDevices = navigator.mediaDevices
  const originalCreateObjectURL = URL.createObjectURL
  const originalRevokeObjectURL = URL.revokeObjectURL

  let track: MockMediaStreamTrack

  beforeEach(() => {
    global.AudioContext = MockAudioContext as unknown as typeof AudioContext
    global.MediaRecorder = MockMediaRecorder as unknown as typeof MediaRecorder
    track = new MockMediaStreamTrack()
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: { getUserMedia: jest.fn().mockResolvedValue(createFakeMicStream([track])) },
    })
    URL.createObjectURL = jest.fn(() => 'blob:mock-url')
    URL.revokeObjectURL = jest.fn()
  })

  afterEach(() => {
    global.AudioContext = originalAudioContext
    global.MediaRecorder = originalMediaRecorder
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: originalMediaDevices,
    })
    URL.createObjectURL = originalCreateObjectURL
    URL.revokeObjectURL = originalRevokeObjectURL
  })

  it('stops an active recording gracefully and emits record-ended-externally, then record-end with the blob', async () => {
    const plugin = RecordPlugin.create()
    const onEnd = jest.fn()
    const onEndedExternally = jest.fn()
    const callOrder: string[] = []
    plugin.on('record-end', () => callOrder.push('record-end'))
    plugin.on('record-ended-externally', () => callOrder.push('record-ended-externally'))
    plugin.on('record-end', onEnd)
    plugin.on('record-ended-externally', onEndedExternally)

    await plugin.startRecording()
    expect(plugin.isRecording()).toBe(true)
    expect(track.hasEndedListeners).toBe(true)

    // The device disappears (e.g. Bluetooth headset powers off)
    track.end()

    expect(onEndedExternally).toHaveBeenCalledTimes(1)
    expect(plugin.isRecording()).toBe(false)
    expect(plugin.isActive()).toBe(false)

    // The recorder's queued onstop still delivers the final blob
    await flushMicrotasks()
    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(onEnd.mock.calls[0][0]).toBeInstanceOf(Blob)
    expect(callOrder).toEqual(['record-ended-externally', 'record-end'])

    // The mic session is fully torn down and listeners removed
    expect(track.hasEndedListeners).toBe(false)
    plugin.destroy()
  })

  it('handles device loss while the recording is paused', async () => {
    const plugin = RecordPlugin.create()
    const onEnd = jest.fn()
    const onEndedExternally = jest.fn()
    plugin.on('record-end', onEnd)
    plugin.on('record-ended-externally', onEndedExternally)

    await plugin.startRecording()
    plugin.pauseRecording()
    expect(plugin.isPaused()).toBe(true)

    track.end()

    expect(onEndedExternally).toHaveBeenCalledTimes(1)
    expect(plugin.isActive()).toBe(false)
    expect(plugin.isPaused()).toBe(false)

    await flushMicrotasks()
    expect(onEnd).toHaveBeenCalledTimes(1)
    plugin.destroy()
  })

  it('does not emit record-ended-externally on a user-initiated stop', async () => {
    const plugin = RecordPlugin.create()
    const onEndedExternally = jest.fn()
    plugin.on('record-ended-externally', onEndedExternally)

    await plugin.startRecording()
    plugin.stopRecording()
    await flushMicrotasks()

    expect(onEndedExternally).not.toHaveBeenCalled()
    // Normal stop removed the track listeners along with the mic teardown
    expect(track.hasEndedListeners).toBe(false)
    plugin.destroy()
  })

  it('tears down a preview-only mic session on device loss without emitting recording events', async () => {
    const plugin = RecordPlugin.create()
    const onEnd = jest.fn()
    const onEndedExternally = jest.fn()
    plugin.on('record-end', onEnd)
    plugin.on('record-ended-externally', onEndedExternally)

    await plugin.startMic()
    expect(track.hasEndedListeners).toBe(true)

    track.end()

    // No recording was active: nothing to end, just clean up the monitoring
    expect(onEnd).not.toHaveBeenCalled()
    expect(onEndedExternally).not.toHaveBeenCalled()
    expect(track.hasEndedListeners).toBe(false)
    expect(plugin.__recordInternalsForTests().stream).toBeNull()
    plugin.destroy()
  })

  it('removes track listeners on destroy, and a late "ended" does nothing', async () => {
    const plugin = RecordPlugin.create()
    const onEndedExternally = jest.fn()
    plugin.on('record-ended-externally', onEndedExternally)

    await plugin.startRecording()
    expect(track.hasEndedListeners).toBe(true)

    plugin.destroy()
    await flushMicrotasks()

    expect(track.hasEndedListeners).toBe(false)
    expect(() => track.end()).not.toThrow()
    expect(onEndedExternally).not.toHaveBeenCalled()
  })
})

describe('RecordPlugin startMic destroyed during pending getUserMedia', () => {
  const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')

  afterEach(() => {
    if (originalMediaDevices) {
      Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices)
    } else {
      delete (navigator as unknown as Record<string, unknown>).mediaDevices
    }
  })

  it('stops the granted tracks and rejects instead of leaking a live mic', async () => {
    // A controllable getUserMedia: resolves only when we say so, simulating
    // the browser permission prompt being up while the plugin is destroyed.
    let grantStream!: (stream: MediaStream) => void
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: jest.fn(
          () =>
            new Promise<MediaStream>((resolve) => {
              grantStream = resolve
            }),
        ),
      },
    })

    const plugin = RecordPlugin.create()
    // renderMicStream()'s first step: an AudioContext for the stream
    const originalAudioContext = global.AudioContext
    const audioContextCtor = jest.fn()
    global.AudioContext = audioContextCtor as unknown as typeof AudioContext

    try {
      const micPromise = plugin.startMic()
      plugin.destroy()

      const trackStop = jest.fn()
      grantStream({ getTracks: () => [{ stop: trackStop }] } as unknown as MediaStream)

      await expect(micPromise).rejects.toThrow(/destroyed/)
      // The mic must actually be released -- otherwise the tab's recording
      // indicator stays on forever with nothing left to stop it.
      expect(trackStop).toHaveBeenCalled()
      // And nothing may attach the stream to the post-destroy fresh scope.
      expect(audioContextCtor).not.toHaveBeenCalled()
    } finally {
      global.AudioContext = originalAudioContext
    }
  })

  it('getAvailableAudioDevices returns an empty array without the MediaDevices API', async () => {
    const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined })
    try {
      await expect(RecordPlugin.getAvailableAudioDevices()).resolves.toEqual([])
    } finally {
      if (originalMediaDevices) {
        Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices)
      } else {
        delete (navigator as unknown as Record<string, unknown>).mediaDevices
      }
    }
  })
})
