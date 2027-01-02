import WebAudioPlayer from '../webaudio.js'

// Mock Web Audio API
function createMockAudioContext() {
  let _currentTime = 0
  const gainNode = {
    gain: { value: 1 },
    connect: jest.fn(),
    disconnect: jest.fn(),
  }

  // A real EventTarget backs the mock buffer node so that dispatching 'ended'
  // behaves like the DOM does: handlers run in registration order, and one
  // removed by an earlier handler mid-dispatch doesn't run at all.
  const endedTarget = new EventTarget()
  let bufferSourceOnended: (() => void) | null = null
  const bufferSource = {
    buffer: null as AudioBuffer | null,
    loop: false,
    playbackRate: { value: 1 },
    connect: jest.fn(),
    disconnect: jest.fn(),
    start: jest.fn(),
    stop: jest.fn(),
    addEventListener: jest.fn((type: string, fn: EventListener, options?: AddEventListenerOptions) =>
      endedTarget.addEventListener(type, fn, options),
    ),
    removeEventListener: jest.fn((type: string, fn: EventListener, options?: AddEventListenerOptions) =>
      endedTarget.removeEventListener(type, fn, options),
    ),
    get onended() {
      return bufferSourceOnended
    },
    set onended(fn: (() => void) | null) {
      // An event handler property takes its place in the listener list where it
      // is first set, which is what orders it before the stopAt() listener
      if (bufferSourceOnended) endedTarget.removeEventListener('ended', bufferSourceOnended)
      bufferSourceOnended = fn
      if (fn) endedTarget.addEventListener('ended', fn)
    },
  }

  const audioContext = {
    get currentTime() {
      return _currentTime
    },
    set currentTime(v: number) {
      _currentTime = v
    },
    sampleRate: 44100,
    destination: {},
    createGain: jest.fn(() => gainNode),
    createBufferSource: jest.fn(() => bufferSource),
    createBuffer: jest.fn((numberOfChannels: number, length: number, sampleRate: number) => ({
      numberOfChannels,
      length,
      duration: length / sampleRate,
    })),
    decodeAudioData: jest.fn(),
  } as unknown as AudioContext & { currentTime: number }

  return {
    audioContext,
    gainNode,
    bufferSource,
    triggerOnended: () => {
      if (bufferSourceOnended) bufferSourceOnended()
    },
    // Dispatches 'ended' to every handler on the node, the way the browser does
    dispatchEnded: () => endedTarget.dispatchEvent(new Event('ended')),
  }
}

// An independent mock buffer node (with its own 'ended' dispatch), for tests
// where a rate change or seek replaces the node
const nextBufferSource = () => createMockAudioContext()

function createMockBuffer(duration: number) {
  return { duration, numberOfChannels: 1, getChannelData: jest.fn(() => new Float32Array(0)) } as unknown as AudioBuffer
}

describe('WebAudioPlayer', () => {
  describe('audio session playback mode', () => {
    const originalAudioSession = Object.getOwnPropertyDescriptor(navigator, 'audioSession')

    afterEach(() => {
      if (originalAudioSession) {
        Object.defineProperty(navigator, 'audioSession', originalAudioSession)
      } else {
        delete (navigator as Navigator & { audioSession?: unknown }).audioSession
      }
      jest.restoreAllMocks()
    })

    test('sets navigator.audioSession.type to playback when available', () => {
      const { audioContext } = createMockAudioContext()
      const audioSession = { type: 'ambient' }
      Object.defineProperty(navigator, 'audioSession', { configurable: true, value: audioSession })

      new WebAudioPlayer(audioContext)

      expect(audioSession.type).toBe('playback')
    })

    test('warns when setting navigator.audioSession.type fails', () => {
      const { audioContext } = createMockAudioContext()
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
      const audioSession = {
        get type() {
          return 'ambient'
        },
        set type(_value: string) {
          throw new Error('nope')
        },
      }
      Object.defineProperty(navigator, 'audioSession', { configurable: true, value: audioSession })

      new WebAudioPlayer(audioContext)

      expect(warnSpy).toHaveBeenCalledWith(
        'Setting navigator.audioSession.type failed:',
        expect.objectContaining({ message: 'nope' }),
      )
    })
  })

  describe('onended and finish event', () => {
    test('emits ended when buffer finishes naturally at duration', () => {
      const { audioContext, triggerOnended } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      const endedSpy = jest.fn()
      player.on('ended', endedSpy)

      // Set up buffer
      ;(player as any).buffer = createMockBuffer(10)

      // Play
      audioContext.currentTime = 100
      player.play()

      // Simulate natural end: audioContext.currentTime has advanced by exactly the duration
      audioContext.currentTime = 110 // 100 + 10 seconds of audio
      triggerOnended()

      expect(endedSpy).toHaveBeenCalledTimes(1)
    })

    test('emits ended when buffer finishes naturally and currentTime is slightly less than duration due to float precision', () => {
      const { audioContext, triggerOnended } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      const endedSpy = jest.fn()
      player.on('ended', endedSpy)

      // Set up buffer
      ;(player as any).buffer = createMockBuffer(10)

      // Play
      audioContext.currentTime = 100
      player.play()

      // Simulate natural end with slight floating-point imprecision
      // currentTime would be 0 + (109.999 - 100) * 1 = 9.999, which is < 10 (duration)
      audioContext.currentTime = 109.999
      triggerOnended()

      expect(endedSpy).toHaveBeenCalledTimes(1)
    })

    test('does not emit ended when paused programmatically (far from end)', () => {
      const { audioContext, triggerOnended } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      const endedSpy = jest.fn()
      player.on('ended', endedSpy)

      // Set up buffer
      ;(player as any).buffer = createMockBuffer(10)

      // Play
      audioContext.currentTime = 100
      player.play()

      // Advance to mid-playback
      audioContext.currentTime = 105

      // User pauses (sets this.paused = true synchronously)
      player.pause()

      // onended fires asynchronously after stop()
      triggerOnended()

      expect(endedSpy).not.toHaveBeenCalled()
    })

    test('preserves the current playback position before stopping the buffer', () => {
      const { audioContext, bufferSource } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      ;(player as any).buffer = createMockBuffer(10)

      audioContext.currentTime = 100
      player.play()
      audioContext.currentTime = 105

      const currentTimeDuringStop = jest.fn(() => player.currentTime)
      bufferSource.stop.mockImplementation(currentTimeDuringStop)
      player.pause()

      expect(currentTimeDuringStop).toHaveReturnedWith(5)
      expect(player.currentTime).toBe(5)
    })

    test('does not emit ended when stopAt stops before end of audio', () => {
      const { audioContext, triggerOnended } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      const endedSpy = jest.fn()
      player.on('ended', endedSpy)

      // Set up buffer
      ;(player as any).buffer = createMockBuffer(10)

      // Play
      audioContext.currentTime = 100
      player.play()

      // Stop at 5 seconds
      audioContext.currentTime = 100
      player.stopAt(5)

      // Simulate buffer stopping at 5 seconds
      audioContext.currentTime = 105
      triggerOnended()

      // Should NOT emit ended because currentTime (5) is far from duration (10)
      expect(endedSpy).not.toHaveBeenCalled()
    })

    test('emits ended when currentTime slightly exceeds duration', () => {
      const { audioContext, triggerOnended } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      const endedSpy = jest.fn()
      player.on('ended', endedSpy)

      // Set up buffer
      ;(player as any).buffer = createMockBuffer(10)

      // Play
      audioContext.currentTime = 100
      player.play()

      // Simulate natural end: audioContext has advanced slightly past the duration
      audioContext.currentTime = 110.005
      triggerOnended()

      expect(endedSpy).toHaveBeenCalledTimes(1)
    })

    test('emits ended with non-default playback rate', () => {
      const { audioContext, triggerOnended } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      const endedSpy = jest.fn()
      player.on('ended', endedSpy)

      // Set up buffer
      ;(player as any).buffer = createMockBuffer(10)

      // Set playback rate to 2x
      ;(player as any)._playbackRate = 2

      // Play
      audioContext.currentTime = 100
      player.play()

      // At 2x, 10s audio takes 5s real time
      // currentTime = 0 + (104.999 - 100) * 2 = 9.998, which is < 10 but within tolerance
      audioContext.currentTime = 104.999
      triggerOnended()

      expect(endedSpy).toHaveBeenCalledTimes(1)
    })

    test('stopAt schedules the stop scaled by playback rate', () => {
      const { audioContext, bufferSource } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      ;(player as any).buffer = createMockBuffer(10)
      ;(player as any)._playbackRate = 2

      audioContext.currentTime = 100
      player.play()

      // At 2x rate, stopping at media time 5 takes only 2.5s of real time
      player.stopAt(5)

      expect(bufferSource.stop).toHaveBeenCalledWith(102.5)
    })

    test('changing the playback rate keeps a pending stopAt on the new node, scaled to the new rate', () => {
      const { audioContext, dispatchEnded } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      ;(player as any).buffer = createMockBuffer(10)

      audioContext.currentTime = 100
      player.play()
      player.stopAt(5)

      // One second in, the rate doubles: 4 media seconds remain, i.e. 2 real seconds
      const next = nextBufferSource()
      ;(audioContext.createBufferSource as jest.Mock).mockReturnValueOnce(next.bufferSource)
      audioContext.currentTime = 101
      player.playbackRate = 2

      expect(next.bufferSource.stop).toHaveBeenLastCalledWith(103)

      // The replaced node ending doesn't stop playback
      dispatchEnded()
      expect(player.paused).toBe(false)

      // The new node reaches the stop position and ends: playback stops exactly there
      audioContext.currentTime = 103.02
      next.dispatchEnded()

      expect(player.paused).toBe(true)
      expect(player.currentTime).toBe(5)
    })

    test('a pending stopAt waits out a playback rate of 0', () => {
      const { audioContext } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      ;(player as any).buffer = createMockBuffer(10)

      audioContext.currentTime = 100
      player.play()
      player.stopAt(5)

      // One second in, playback halts: there is nothing to schedule yet
      const halted = nextBufferSource()
      ;(audioContext.createBufferSource as jest.Mock).mockReturnValueOnce(halted.bufferSource)
      audioContext.currentTime = 101
      expect(() => {
        player.playbackRate = 0
      }).not.toThrow()
      expect(halted.bufferSource.stop).not.toHaveBeenCalled()

      // Back at normal speed a second later: 4 media seconds still remain
      const resumed = nextBufferSource()
      ;(audioContext.createBufferSource as jest.Mock).mockReturnValueOnce(resumed.bufferSource)
      audioContext.currentTime = 102
      player.playbackRate = 1

      expect(resumed.bufferSource.stop).toHaveBeenLastCalledWith(106)
    })

    test('stopAt called at a playback rate of 0 waits until the rate becomes positive', () => {
      const { audioContext, bufferSource } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      ;(player as any).buffer = createMockBuffer(10)

      // Real AudioScheduledSourceNode.stop() rejects non-finite times (Infinity / NaN)
      bufferSource.stop.mockImplementation((when?: number) => {
        if (when !== undefined && !Number.isFinite(when)) {
          throw new TypeError('The provided double value is non-finite.')
        }
      })

      audioContext.currentTime = 100
      player.playbackRate = 0
      player.play()

      // Calling stopAt() while halted must not schedule stop(Infinity) or stop(NaN)
      expect(() => player.stopAt(5)).not.toThrow()
      expect(bufferSource.stop).not.toHaveBeenCalled()

      // Calling stopAt() at the exact current position must not schedule stop(NaN)
      expect(() => player.stopAt(0)).not.toThrow()
      expect(bufferSource.stop).not.toHaveBeenCalled()

      // Update the target while still halted; the latest target wins once resumed
      expect(() => player.stopAt(4)).not.toThrow()
      expect(bufferSource.stop).not.toHaveBeenCalled()

      const resumed = nextBufferSource()
      ;(audioContext.createBufferSource as jest.Mock).mockReturnValueOnce(resumed.bufferSource)
      audioContext.currentTime = 102
      player.playbackRate = 1

      expect(resumed.bufferSource.stop).toHaveBeenLastCalledWith(106)
    })

    test('stopAt called while paused at a playback rate of 0 does not retain a pending stop', () => {
      const { audioContext, bufferSource } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      ;(player as any).buffer = createMockBuffer(10)

      player.playbackRate = 0
      player.stopAt(5)

      player.playbackRate = 1
      player.play()

      expect(bufferSource.stop).not.toHaveBeenCalled()
    })

    test('stopAt reports exactly the stop position after the buffer ends', () => {
      const { audioContext, dispatchEnded } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      ;(player as any).buffer = createMockBuffer(10)

      audioContext.currentTime = 100
      player.play()
      player.stopAt(5)

      // The 'ended' event fires with some latency after the actual stop
      audioContext.currentTime = 105.03
      dispatchEnded()

      expect(player.currentTime).toBe(5)
    })

    test('pausing before a scheduled stopAt keeps the paused position', () => {
      const { audioContext, dispatchEnded } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      ;(player as any).buffer = createMockBuffer(10)

      audioContext.currentTime = 100
      player.play()
      player.stopAt(8)

      // The user pauses one second in, well before the scheduled stop
      audioContext.currentTime = 101
      player.pause()

      // Pausing stops the buffer node, which fires 'ended' on it -- the cancelled
      // stop must not clamp the position to the end of the region
      dispatchEnded()

      expect(player.currentTime).toBe(1)
      expect(player.paused).toBe(true)
    })

    test('seeking before a scheduled stopAt keeps the seeked position', () => {
      const { audioContext, dispatchEnded } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      ;(player as any).buffer = createMockBuffer(10)

      audioContext.currentTime = 100
      player.play()
      player.stopAt(8)

      audioContext.currentTime = 101
      player.currentTime = 3

      dispatchEnded()

      expect(player.currentTime).toBe(3)
      expect(player.paused).toBe(false)
    })

    test('a stopAt at the end of the track still finalizes through the node onended handler', () => {
      const { audioContext, dispatchEnded } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      ;(player as any).buffer = createMockBuffer(10)
      const endedSpy = jest.fn()
      player.on('ended', endedSpy)

      audioContext.currentTime = 100
      player.play()
      player.stopAt(10)

      // Both handlers run in one dispatch, in registration order: the node's own
      // onended pauses and emits 'ended', then the stopAt listener clamps away
      // the event latency
      audioContext.currentTime = 110.03
      dispatchEnded()

      expect(endedSpy).toHaveBeenCalledTimes(1)
      expect(player.currentTime).toBe(10)
    })

    test('a stopAt just before the end of the track clamps to the stop position', () => {
      const { audioContext, dispatchEnded } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      ;(player as any).buffer = createMockBuffer(10)

      audioContext.currentTime = 100
      player.play()
      player.stopAt(9.995)

      // Close enough to the duration for the node's onended handler to pause first
      audioContext.currentTime = 110.025
      dispatchEnded()

      expect(player.currentTime).toBe(9.995)
    })

    test('a seek after a pause at the stopAt position is not undone by the late ended event', () => {
      const { audioContext, dispatchEnded } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      ;(player as any).buffer = createMockBuffer(10)

      audioContext.currentTime = 100
      player.play()
      player.stopAt(5)

      // The node has stopped on schedule, but its 'ended' event is still queued
      audioContext.currentTime = 105.01
      player.pause()
      player.currentTime = 0
      dispatchEnded()

      expect(player.currentTime).toBe(0)
    })

    test('a seek in an ended listener is kept when stopAt is at the end of the track', () => {
      const { audioContext, dispatchEnded } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      ;(player as any).buffer = createMockBuffer(10)
      player.on('ended', () => (player.currentTime = 0))

      audioContext.currentTime = 100
      player.play()
      player.stopAt(10)
      audioContext.currentTime = 110.03
      dispatchEnded()

      expect(player.currentTime).toBe(0)
    })

    test('a seek in a pause listener is kept when playback reaches the stopAt position', () => {
      const { audioContext, dispatchEnded } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      ;(player as any).buffer = createMockBuffer(10)
      const positions: number[] = []
      player.on('pause', () => {
        positions.push(player.currentTime)
        player.currentTime = 2
        player.play()
      })

      audioContext.currentTime = 100
      player.play()
      player.stopAt(5)
      audioContext.currentTime = 105.03
      dispatchEnded()

      expect(player.currentTime).toBe(2)
      expect(player.paused).toBe(false)
      expect(positions).toEqual([5])
    })

    test('does not emit ended when currentTime is beyond tolerance threshold from duration', () => {
      const { audioContext, triggerOnended } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      const endedSpy = jest.fn()
      player.on('ended', endedSpy)

      // Set up buffer
      ;(player as any).buffer = createMockBuffer(10)

      // Play
      audioContext.currentTime = 100
      player.play()

      // Simulate stopAt scenario where currentTime is 0.02s before duration (beyond 0.01s tolerance)
      // currentTime = 0 + (109.98 - 100) * 1 = 9.98, duration - currentTime = 0.02 >= 0.01
      audioContext.currentTime = 109.98
      triggerOnended()

      expect(endedSpy).not.toHaveBeenCalled()
    })
  })

  describe('error event', () => {
    const originalFetch = global.fetch

    afterEach(() => {
      global.fetch = originalFetch
    })

    test('emits error when fetch fails', async () => {
      const { audioContext } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      const onError = jest.fn()
      player.on('error', onError)
      global.fetch = jest.fn().mockResolvedValue({ status: 404, statusText: 'Not Found' } as Response)
      player.src = 'http://example.com/missing.mp3'
      await new Promise((r) => setTimeout(r, 0))
      expect(onError).toHaveBeenCalledWith(expect.any(Error))
    })

    test('clears a stale error when a new source is set', async () => {
      const { audioContext } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      global.fetch = jest.fn().mockRejectedValue(new Error('network'))
      player.src = 'http://example.com/bad.mp3'
      await new Promise((r) => setTimeout(r, 0))
      expect(player.error).toBeInstanceOf(Error)

      global.fetch = jest.fn().mockResolvedValue({
        status: 200,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
      } as unknown as Response)
      player.src = 'http://example.com/good.mp3'
      expect(player.error).toBeNull()
    })

    test('changing src aborts the previous in-flight fetch', () => {
      const { audioContext } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      const signals: AbortSignal[] = []
      global.fetch = jest.fn().mockImplementation((_url: string, init?: RequestInit) => {
        signals.push(init?.signal as AbortSignal)
        return new Promise(() => undefined) // never settles
      })

      player.src = 'http://x/a.mp3'
      player.src = 'http://x/b.mp3'

      expect(signals).toHaveLength(2)
      expect(signals[0].aborted).toBe(true)
      expect(signals[1].aborted).toBe(false)
    })

    test('destroy aborts the in-flight src fetch', () => {
      const { audioContext } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      const signals: AbortSignal[] = []
      global.fetch = jest.fn().mockImplementation((_url: string, init?: RequestInit) => {
        signals.push(init?.signal as AbortSignal)
        return new Promise(() => undefined) // never settles
      })

      player.src = 'http://x/a.mp3'
      player.destroy()

      expect(signals[0].aborted).toBe(true)
    })

    test('destroy does not close a caller-supplied AudioContext', () => {
      const { audioContext, gainNode, bufferSource } = createMockAudioContext()
      const close = jest.fn(() => Promise.resolve())
      ;(audioContext as unknown as { close: jest.Mock }).close = close
      const player = new WebAudioPlayer(audioContext)
      ;(player as any).buffer = createMockBuffer(10)
      player.play()

      player.destroy()

      // The caller owns the context (it may be shared), so it stays open...
      expect(close).not.toHaveBeenCalled()
      // ...but the player still tears down its own nodes
      expect(bufferSource.stop).toHaveBeenCalled()
      expect(bufferSource.disconnect).toHaveBeenCalled()
      expect(gainNode.disconnect).toHaveBeenCalled()
    })

    test('destroy closes an AudioContext the player created itself', () => {
      const { audioContext, gainNode } = createMockAudioContext()
      const close = jest.fn(() => Promise.resolve())
      ;(audioContext as unknown as { close: jest.Mock }).close = close
      const originalAudioContext = (globalThis as any).AudioContext
      ;(globalThis as any).AudioContext = jest.fn(() => audioContext)
      try {
        const player = new WebAudioPlayer()
        expect((globalThis as any).AudioContext).toHaveBeenCalledTimes(1)

        player.destroy()

        expect(close).toHaveBeenCalledTimes(1)
        expect(gainNode.disconnect).toHaveBeenCalled()
      } finally {
        ;(globalThis as any).AudioContext = originalAudioContext
      }
    })

    test('a stale fetch does not apply its decoded buffer when the same URL was set again (A -> B -> A)', async () => {
      const { audioContext } = createMockAudioContext()
      ;(audioContext.decodeAudioData as jest.Mock).mockResolvedValue(createMockBuffer(1))
      const player = new WebAudioPlayer(audioContext)
      const onCanplay = jest.fn()
      player.on('canplay', onCanplay)

      const resolvers: Array<(response: Response) => void> = []
      global.fetch = jest.fn().mockImplementation(() => new Promise<Response>((res) => resolvers.push(res)))

      player.src = 'http://x/a.mp3'
      player.src = 'http://x/b.mp3'
      player.src = 'http://x/a.mp3' // back to A: fetch #3 owns the src now

      // Fetch #1 (the stale request for A) resolves first. A URL-equality guard
      // alone would let it through, since currentSrc is A again -- only a
      // per-assignment generation check rejects it.
      resolvers[0]({
        status: 200,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
      } as unknown as Response)
      await new Promise((r) => setTimeout(r, 0))

      expect(onCanplay).not.toHaveBeenCalled()
      expect((player as any).buffer).toBeNull()
    })

    test('a stale decode does not apply after destroy', async () => {
      const { audioContext } = createMockAudioContext()
      ;(audioContext.decodeAudioData as jest.Mock).mockResolvedValue(createMockBuffer(1))
      const player = new WebAudioPlayer(audioContext)
      const onCanplay = jest.fn()
      player.on('canplay', onCanplay)

      let resolveFetch: (response: Response) => void = () => undefined
      global.fetch = jest.fn().mockImplementation(() => new Promise<Response>((res) => (resolveFetch = res)))

      player.src = 'http://x/a.mp3'
      player.destroy()

      resolveFetch({
        status: 200,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
      } as unknown as Response)
      await new Promise((r) => setTimeout(r, 0))

      expect(onCanplay).not.toHaveBeenCalled()
      expect((player as any).buffer).toBeNull()
    })

    test('does not emit error for a fetch that lost the race to a newer src', async () => {
      const { audioContext } = createMockAudioContext()
      const player = new WebAudioPlayer(audioContext)
      const onError = jest.fn()
      player.on('error', onError)
      let rejectFirst: (e: Error) => void = () => undefined
      global.fetch = jest
        .fn()
        .mockImplementationOnce(() => new Promise((_, rej) => (rejectFirst = rej)))
        .mockImplementationOnce(() => new Promise(() => undefined))
      player.src = 'http://x/a.mp3'
      player.src = 'http://x/b.mp3' // supersedes a.mp3
      rejectFirst(new Error('network'))
      await new Promise((r) => setTimeout(r, 0))
      expect(onError).not.toHaveBeenCalled() // stale failure must be silent
    })
  })

  describe('setting a new src', () => {
    const originalFetch = global.fetch

    beforeEach(() => {
      global.fetch = jest.fn(() => new Promise<Response>(() => undefined))
    })

    afterEach(() => {
      global.fetch = originalFetch
    })

    const createPlayer = () => {
      const mock = createMockAudioContext()
      const player = new WebAudioPlayer(mock.audioContext)
      ;(player as any).buffer = createMockBuffer(60)
      return { ...mock, player }
    }

    test('rewinds to the start and reports it', () => {
      const { player } = createPlayer()
      player.currentTime = 30
      const onTimeupdate = jest.fn()
      player.on('timeupdate', onTimeupdate)

      player.src = 'http://x/b.mp3'

      expect(player.currentTime).toBe(0)
      expect(onTimeupdate).toHaveBeenCalledTimes(1)
    })

    test('stops playback of the previous source', () => {
      const { player, audioContext, bufferSource } = createPlayer()
      player.play()
      audioContext.currentTime = 30
      const onPause = jest.fn()
      player.on('pause', onPause)

      player.src = 'http://x/b.mp3'

      expect(bufferSource.stop).toHaveBeenCalled()
      expect(player.currentTime).toBe(0)
      expect(onPause).toHaveBeenCalledTimes(1)
    })

    test('drops a pending stopAt()', () => {
      const { player, audioContext, dispatchEnded } = createPlayer()
      player.play()
      player.stopAt(20)
      audioContext.currentTime = 25

      player.src = 'http://x/b.mp3'
      dispatchEnded()

      expect(player.currentTime).toBe(0)
    })

    // requests that were started and not aborted
    const liveRequests = () =>
      (global.fetch as jest.Mock).mock.calls.filter(([, init]) => !init.signal.aborted).map(([url]) => url)

    test.each(['pause', 'timeupdate'] as const)('keeps a newer src set by a %s listener', (event) => {
      const { player, audioContext } = createPlayer()
      player.play()
      audioContext.currentTime = 30
      player.once(event, () => {
        player.src = 'http://x/c.mp3'
      })

      player.src = 'http://x/b.mp3'

      expect(player.src).toBe('http://x/c.mp3')
      expect(liveRequests()).toEqual(['http://x/c.mp3'])
    })

    test('leaves no request running when a listener destroys the player', () => {
      const { player } = createPlayer()
      player.currentTime = 30
      player.once('timeupdate', () => player.destroy())

      player.src = 'http://x/b.mp3'

      expect(liveRequests()).toEqual([])
    })
  })
})

describe('play() before the audio has loaded', () => {
  const originalFetch = global.fetch
  const buffer = createMockBuffer(60)

  beforeEach(() => {
    global.fetch = jest.fn().mockResolvedValue({
      status: 200,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
    } as unknown as Response)
  })

  afterEach(() => {
    global.fetch = originalFetch
  })

  const createPlayer = () => {
    const mock = createMockAudioContext()
    ;(mock.audioContext.decodeAudioData as jest.Mock).mockResolvedValue(buffer)
    const player = new WebAudioPlayer(mock.audioContext)
    const events: string[] = []
    for (const event of ['play', 'pause', 'ended', 'canplay'] as const) {
      player.on(event, () => events.push(event))
    }
    return { ...mock, player, events }
  }
  const loaded = () => new Promise((resolve) => setTimeout(resolve, 0))

  test('starts once the audio has loaded', async () => {
    const { player, audioContext, bufferSource, events } = createPlayer()
    player.src = 'http://x/a.mp3'
    player.play()
    audioContext.currentTime = 2

    expect(player.paused).toBe(false)
    expect(player.currentTime).toBe(0)
    expect(bufferSource.start).not.toHaveBeenCalled()

    await loaded()

    expect(bufferSource.buffer).toBe(buffer)
    expect(bufferSource.start).toHaveBeenCalledTimes(1)
    expect(bufferSource.start).toHaveBeenCalledWith(2, 0)
    expect(events).toEqual(['play', 'canplay'])
    audioContext.currentTime = 5
    expect(player.currentTime).toBe(3)
  })

  test('waits for a source that is set later', async () => {
    const { player, bufferSource, events } = createPlayer()
    player.play()
    player.src = 'http://x/a.mp3'
    await loaded()

    expect(bufferSource.start).toHaveBeenCalledTimes(1)
    expect(events).toEqual(['play', 'canplay'])
  })

  test('does not start when paused in the meantime', async () => {
    const { player, bufferSource, events } = createPlayer()
    player.src = 'http://x/a.mp3'
    player.play()
    player.pause()
    await loaded()

    expect(player.paused).toBe(true)
    expect(bufferSource.start).not.toHaveBeenCalled()
    expect(events).toEqual(['play', 'pause', 'canplay'])
  })

  test('keeps the position, rate and stop time set while waiting', async () => {
    const { player, bufferSource } = createPlayer()
    player.src = 'http://x/a.mp3'
    player.play()
    player.currentTime = 10
    player.stopAt(20)
    player.playbackRate = 2
    await loaded()

    expect(bufferSource.playbackRate.value).toBe(2)
    expect(bufferSource.start).toHaveBeenCalledWith(0, 10)
    // 10 seconds of media at double speed
    expect(bufferSource.stop).toHaveBeenCalledWith(5)
  })

  test('drops the stop time when seeking while waiting', async () => {
    const { player, bufferSource } = createPlayer()
    player.src = 'http://x/a.mp3'
    player.play()
    player.stopAt(20)
    player.currentTime = 25
    await loaded()

    expect(bufferSource.start).toHaveBeenCalledWith(0, 25)
    expect(bufferSource.stop).not.toHaveBeenCalled()
  })

  describe('when the load fails', () => {
    beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => undefined))
    afterEach(() => jest.restoreAllMocks())

    test.each(['fetch', 'decode'])('pauses after a %s error', async (step) => {
      const { player, audioContext, events } = createPlayer()
      if (step === 'fetch') (global.fetch as jest.Mock).mockRejectedValue(new Error('offline'))
      else (audioContext.decodeAudioData as jest.Mock).mockRejectedValue(new Error('bad data'))
      const onError = jest.fn()
      player.on('error', onError)
      player.src = 'http://x/a.mp3'
      player.play()
      await loaded()

      expect(player.paused).toBe(true)
      expect(events).toEqual(['play', 'pause'])
      expect(onError).toHaveBeenCalledTimes(1)
    })

    test('does not wait again on the next play()', async () => {
      const { player, bufferSource } = createPlayer()
      ;(global.fetch as jest.Mock).mockRejectedValueOnce(new Error('offline'))
      player.src = 'http://x/a.mp3'
      await loaded()
      player.play()
      ;(bufferSource.onended as () => void)()

      expect(player.paused).toBe(true)
    })

    test('plays a source that a pause listener sets instead', async () => {
      const { player, bufferSource } = createPlayer()
      ;(global.fetch as jest.Mock).mockRejectedValueOnce(new Error('offline'))
      const onError = jest.fn()
      player.on('error', onError)
      player.once('pause', () => {
        player.src = 'http://x/b.mp3'
        player.play()
      })
      player.src = 'http://x/a.mp3'
      player.play()
      await loaded()

      expect(bufferSource.start).toHaveBeenCalledTimes(1)
      expect(onError).not.toHaveBeenCalled()
    })
  })

  test('does not play the previous source while the next one loads', async () => {
    const { player, bufferSource } = createPlayer()
    player.src = 'http://x/a.mp3'
    await loaded()
    player.src = 'http://x/b.mp3'
    player.play()

    expect(bufferSource.start).not.toHaveBeenCalled()
    await loaded()
    expect(bufferSource.start).toHaveBeenCalledTimes(1)
  })

  test('still advances without a source when the duration is known', () => {
    const { player, audioContext } = createPlayer()
    player.duration = 10
    player.play()
    audioContext.currentTime = 4

    expect(player.currentTime).toBe(4)
  })
})

describe('playing without audio, with a known duration', () => {
  const createPlayer = () => {
    const mock = createMockAudioContext()
    const player = new WebAudioPlayer(mock.audioContext)
    const onEnded = jest.fn()
    player.on('ended', onEnded)
    player.duration = 10
    return { ...mock, player, onEnded }
  }

  test('ends at the end of the track', () => {
    const { player, audioContext, bufferSource, dispatchEnded, onEnded } = createPlayer()
    player.currentTime = 4
    player.playbackRate = 2
    player.play()

    // A node without a buffer would end right away
    expect(bufferSource.buffer).not.toBeNull()
    expect(bufferSource.loop).toBe(true)
    expect(bufferSource.stop).toHaveBeenLastCalledWith(3)

    audioContext.currentTime = 3
    dispatchEnded()
    expect(player.paused).toBe(true)
    expect(player.currentTime).toBe(10)
    expect(onEnded).toHaveBeenCalledTimes(1)
  })

  test('stops at a stopAt() position before the end', () => {
    const { player, audioContext, bufferSource, dispatchEnded, onEnded } = createPlayer()
    player.play()
    player.stopAt(6)
    expect(bufferSource.stop).toHaveBeenLastCalledWith(6)

    audioContext.currentTime = 6.01
    dispatchEnded()
    expect(player.paused).toBe(true)
    expect(player.currentTime).toBe(6)
    expect(onEnded).not.toHaveBeenCalled()
  })

  test('does not go past the end for a later stopAt() position', () => {
    const { player, bufferSource } = createPlayer()
    player.play()
    player.stopAt(15)
    expect(bufferSource.stop).toHaveBeenLastCalledWith(10)
  })

  test('follows a duration that changes during playback', () => {
    const { player, audioContext, bufferSource } = createPlayer()
    player.play()
    audioContext.currentTime = 2
    player.duration = 20
    expect(bufferSource.stop).toHaveBeenLastCalledWith(20)
  })

  test('has no end at a playback rate of 0', () => {
    const { player, bufferSource } = createPlayer()
    player.playbackRate = 0
    player.play()
    expect(bufferSource.stop).not.toHaveBeenCalled()
  })
})

describe('suspended AudioContext', () => {
  test('play() resumes a suspended AudioContext (autoplay policy would otherwise play silently)', async () => {
    const { audioContext } = createMockAudioContext()
    const resume = jest.fn().mockResolvedValue(undefined)
    Object.assign(audioContext, { state: 'suspended', resume })
    const player = new WebAudioPlayer(audioContext)
    ;(player as any).buffer = createMockBuffer(10)

    await player.play()

    expect(resume).toHaveBeenCalled()
  })

  test('play() does not call resume() on a running AudioContext', async () => {
    const { audioContext } = createMockAudioContext()
    const resume = jest.fn().mockResolvedValue(undefined)
    Object.assign(audioContext, { state: 'running', resume })
    const player = new WebAudioPlayer(audioContext)
    ;(player as any).buffer = createMockBuffer(10)

    await player.play()

    expect(resume).not.toHaveBeenCalled()
  })
})

describe('stopAt clamping', () => {
  test('stopAt with a time already in the past clamps the scheduled stop to now (no RangeError)', () => {
    const { audioContext, bufferSource } = createMockAudioContext()
    const player = new WebAudioPlayer(audioContext)
    ;(player as any).buffer = createMockBuffer(20)

    audioContext.currentTime = 100
    player.play()
    audioContext.currentTime = 110 // playback position is now 10

    // AudioScheduledSourceNode.stop() throws a RangeError for a negative
    // `when`; a real node also rejects times in the past relative to now.
    bufferSource.stop.mockImplementation((when?: number) => {
      if (when != null && when < audioContext.currentTime) {
        throw new RangeError('stop time must not be in the past')
      }
    })

    expect(() => player.stopAt(5)).not.toThrow()
    expect(bufferSource.stop).toHaveBeenCalledWith(110)
  })
})

describe('seeking events', () => {
  test('setting currentTime emits seeking followed by seeked (buffer seeks are instantaneous)', () => {
    const { audioContext } = createMockAudioContext()
    const player = new WebAudioPlayer(audioContext)
    const events: string[] = []
    player.on('seeking', () => events.push('seeking'))
    player.on('seeked', () => events.push('seeked'))
    player.on('timeupdate', () => events.push('timeupdate'))

    player.currentTime = 3

    // Without 'seeked', Player's seeking-state bridge (set on 'seeking',
    // cleared only on 'seeked') would stick to true forever.
    expect(events).toEqual(['seeking', 'seeked', 'timeupdate'])
  })

  const createPlayer = () => {
    const { audioContext, bufferSource } = createMockAudioContext()
    const player = new WebAudioPlayer(audioContext)
    ;(player as any).buffer = createMockBuffer(10)
    const events: string[] = []
    player.on('seeking', () => events.push('seeking'))
    player.on('pause', () => events.push('pause'))
    player.on('ended', () => events.push('ended'))
    return { player, bufferSource, events }
  }

  test('seeking to the end while playing finishes the playback instead of starting over', () => {
    const { player, bufferSource, events } = createPlayer()
    player.play()

    player.currentTime = 10

    expect(player.paused).toBe(true)
    expect(player.currentTime).toBe(10)
    expect(bufferSource.start).toHaveBeenCalledTimes(1)
    expect(events).toEqual(['seeking', 'pause', 'ended'])
  })

  test('seeking to the end while paused does not finish the playback', () => {
    const { player, events } = createPlayer()

    player.currentTime = 10

    expect(player.currentTime).toBe(10)
    expect(events).toEqual(['seeking'])
  })

  test('does not finish the playback when a listener plays again after a seek to the end', () => {
    const { player, events } = createPlayer()
    player.play()
    player.once('seeked', () => player.play())

    player.currentTime = 10

    expect(player.paused).toBe(false)
    expect(player.currentTime).toBe(0)
    expect(events).toEqual(['seeking'])
  })
})

describe('timeupdate events', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  test('reports the time while playing, where it paused and at the end, like an HTMLMediaElement', () => {
    const { audioContext, triggerOnended } = createMockAudioContext()
    const player = new WebAudioPlayer(audioContext)
    ;(player as any).buffer = createMockBuffer(10)
    const times: number[] = []
    player.on('timeupdate', () => times.push(player.currentTime))

    audioContext.currentTime = 100
    player.play()
    audioContext.currentTime = 100.25
    jest.advanceTimersByTime(250)
    audioContext.currentTime = 100.5
    jest.advanceTimersByTime(250)
    expect(times).toEqual([0.25, 0.5])

    audioContext.currentTime = 100.75
    player.pause()
    expect(times).toEqual([0.25, 0.5, 0.75])

    // Nothing to report while paused
    jest.advanceTimersByTime(1000)
    expect(times).toEqual([0.25, 0.5, 0.75])

    player.play()
    audioContext.currentTime = 110
    triggerOnended()
    expect(times).toEqual([0.25, 0.5, 0.75, 10])
    jest.advanceTimersByTime(1000)
    expect(times).toHaveLength(4)
  })

  test('stops at the end of the track when the ended event of the node comes late', () => {
    const { audioContext, triggerOnended } = createMockAudioContext()
    const player = new WebAudioPlayer(audioContext)
    ;(player as any).buffer = createMockBuffer(10)
    const events: string[] = []
    player.on('pause', () => events.push(`pause ${player.currentTime}`))
    player.on('timeupdate', () => events.push(`timeupdate ${player.currentTime}`))
    player.on('ended', () => events.push(`ended ${player.currentTime}`))

    audioContext.currentTime = 100
    player.play()
    audioContext.currentTime = 110.005
    triggerOnended()

    expect(events).toEqual(['pause 10', 'timeupdate 10', 'ended 10'])
    expect(player.currentTime).toBe(10)
  })
})

describe('rate and mute events', () => {
  test('changing playbackRate emits ratechange, and setting the same rate does not', () => {
    const { audioContext } = createMockAudioContext()
    const player = new WebAudioPlayer(audioContext)
    const onRateChange = jest.fn()
    player.on('ratechange', onRateChange)

    player.playbackRate = 2
    expect(onRateChange).toHaveBeenCalledTimes(1)
    expect(player.playbackRate).toBe(2)

    player.playbackRate = 2
    expect(onRateChange).toHaveBeenCalledTimes(1)
  })

  test('changing muted emits volumechange, and setting the same value does not', () => {
    const { audioContext } = createMockAudioContext()
    const player = new WebAudioPlayer(audioContext)
    const onVolumeChange = jest.fn()
    player.on('volumechange', onVolumeChange)

    // An HTMLMediaElement reports a mute change through 'volumechange', which
    // is the event Player's muted-state bridge listens for
    player.muted = true
    expect(onVolumeChange).toHaveBeenCalledTimes(1)
    expect(player.muted).toBe(true)

    player.muted = true
    expect(onVolumeChange).toHaveBeenCalledTimes(1)

    player.muted = false
    expect(onVolumeChange).toHaveBeenCalledTimes(2)
  })

  test('setting volume emits volumechange', () => {
    const { audioContext } = createMockAudioContext()
    const player = new WebAudioPlayer(audioContext)
    const onVolumeChange = jest.fn()
    player.on('volumechange', onVolumeChange)

    player.volume = 0.5
    expect(onVolumeChange).toHaveBeenCalledTimes(1)
    expect(player.volume).toBe(0.5)
  })
})

describe('volume and mute through the gain value', () => {
  test('starts at the default gain volume, unmuted', () => {
    const { audioContext, gainNode } = createMockAudioContext()
    const player = new WebAudioPlayer(audioContext)

    expect(player.volume).toBe(1)
    expect(player.muted).toBe(false)
    expect(gainNode.gain.value).toBe(1)
  })

  test('a gain value the app wrote directly is reported, and survives a mute cycle', () => {
    const { audioContext, gainNode } = createMockAudioContext()
    const player = new WebAudioPlayer(audioContext)

    // Apps reach the node through getGainNode() and may set the gain themselves
    player.getGainNode().gain.value = 0.3
    expect(player.volume).toBe(0.3)

    player.muted = true
    expect(gainNode.gain.value).toBe(0)
    expect(player.volume).toBe(0.3)

    player.muted = false
    expect(gainNode.gain.value).toBe(0.3)
    expect(player.volume).toBe(0.3)
  })

  test('mute/unmute never rewires the gain node, so custom routing survives (#4429)', () => {
    const { audioContext, gainNode } = createMockAudioContext()
    const player = new WebAudioPlayer(audioContext)
    // The app reroutes the gain node through its own filter
    gainNode.connect.mockClear()
    gainNode.disconnect.mockClear()

    player.muted = true
    player.muted = false
    player.muted = true
    player.volume = 0.3
    player.muted = false

    expect(gainNode.disconnect).not.toHaveBeenCalled()
    expect(gainNode.connect).not.toHaveBeenCalled()
  })

  test('gain is 0 while muted and restored to the volume on unmute', () => {
    const { audioContext, gainNode } = createMockAudioContext()
    const player = new WebAudioPlayer(audioContext)
    player.volume = 0.7

    player.muted = true
    expect(gainNode.gain.value).toBe(0)

    player.muted = false
    expect(gainNode.gain.value).toBe(0.7)
  })

  test('volume keeps reporting the user volume while muted', () => {
    const { audioContext } = createMockAudioContext()
    const player = new WebAudioPlayer(audioContext)
    player.volume = 0.4

    player.muted = true

    expect(player.volume).toBe(0.4)
  })

  test('setting volume while muted stays silent and applies on unmute', () => {
    const { audioContext, gainNode } = createMockAudioContext()
    const player = new WebAudioPlayer(audioContext)
    const onVolumeChange = jest.fn()
    player.muted = true
    player.on('volumechange', onVolumeChange)

    player.volume = 0.25
    expect(onVolumeChange).toHaveBeenCalledTimes(1)
    expect(player.volume).toBe(0.25)
    expect(gainNode.gain.value).toBe(0)

    player.muted = false
    expect(onVolumeChange).toHaveBeenCalledTimes(2)
    expect(gainNode.gain.value).toBe(0.25)
  })

  test('removeAttribute resets volume to 0 and unmutes', () => {
    const { audioContext, gainNode } = createMockAudioContext()
    const player = new WebAudioPlayer(audioContext)
    player.volume = 0.6
    player.muted = true

    player.removeAttribute('muted')
    expect(player.muted).toBe(false)
    expect(gainNode.gain.value).toBe(0.6)

    player.removeAttribute('volume')
    expect(player.volume).toBe(0)
    expect(gainNode.gain.value).toBe(0)
  })
})
