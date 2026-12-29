// Pins the "merged-mode" contract: SpectrogramPlugin itself (not just the deprecated
// spectrogram-windowed.ts shim) can be driven directly with `rendering: 'windowed'`, and the
// worker-timeout unification (windowed mode now honors the same configurable workerTimeout
// option full mode does, instead of a hard-coded 30s).

import SpectrogramPlugin from '../plugins/spectrogram.js'
import { createFakeWaveSurfer } from './helpers/fake-wavesurfer.js'
import { createFakeAudioBuffer } from './helpers/audio-buffer.js'
import { createEmitter } from './helpers/create-emitter.js'
import { mockWorkerInstances } from './helpers/spectrogram-worker-mock.js'

// See spectrogram-destroy.test.ts for the underlying _init() precedent: SpectrogramPlugin's
// Api (including __spectrogramInternalsForTests()) only exists on the instance once _init()
// has run.

beforeAll(() => {
  // jsdom has no Worker; the plugin only checks its existence before using the bundled constructor
  ;(globalThis as any).Worker = function Worker() {}
})

beforeEach(() => {
  mockWorkerInstances.length = 0
})

describe('SpectrogramPlugin rendering mode dispatch', () => {
  it('populates __spectrogramInternalsForTests().windowed when rendering: "windowed"', () => {
    const plugin: any = SpectrogramPlugin.create({ rendering: 'windowed' })
    plugin._init(createFakeWaveSurfer())

    const internals = plugin.__spectrogramInternalsForTests()

    expect(internals.windowed).toBeDefined()
    expect(internals.windowed.segmentManager).toBeDefined()
    expect(typeof internals.windowed.calculateFrequencies).toBe('function')
    expect(typeof internals.windowed.calculateFrequenciesMainThread).toBe('function')
    expect(typeof internals.windowed.calculateFrequenciesWithWorker).toBe('function')
  })

  it('leaves __spectrogramInternalsForTests().windowed undefined by default (rendering omitted)', () => {
    const plugin: any = SpectrogramPlugin.create({})
    plugin._init(createFakeWaveSurfer())

    const internals = plugin.__spectrogramInternalsForTests()

    expect(internals.windowed).toBeUndefined()
  })

  it('also leaves windowed undefined for an explicit rendering: "full"', () => {
    const plugin: any = SpectrogramPlugin.create({ rendering: 'full' })
    plugin._init(createFakeWaveSurfer())

    expect(plugin.__spectrogramInternalsForTests().windowed).toBeUndefined()
  })
})

describe('SpectrogramPlugin windowed mode honors a configurable workerTimeout', () => {
  it('does not time out before the configured duration, and does after it', async () => {
    jest.useFakeTimers()
    try {
      // A distinctive, non-default value: proves the CONFIGURED number is actually used, not
      // just that some timeout eventually fires (which the old 30000-hard-coded windowed
      // plugin would also do, defeating the point of this test).
      const WORKER_TIMEOUT_MS = 12345

      const plugin: any = SpectrogramPlugin.create({
        rendering: 'windowed',
        useWebWorker: true,
        workerTimeout: WORKER_TIMEOUT_MS,
      })
      plugin._init(createFakeWaveSurfer())
      const internals = plugin.__spectrogramInternalsForTests()
      internals.buffer = createFakeAudioBuffer(new Float32Array(8000))

      const promise = internals.windowed.calculateFrequenciesWithWorker(0, 1)
      promise.catch(() => undefined)

      jest.advanceTimersByTime(WORKER_TIMEOUT_MS - 1)
      // Still pending: give the microtask queue a chance to settle without letting fake timers
      // advance further.
      await Promise.resolve()
      let settled = false
      promise.then(
        () => (settled = true),
        () => (settled = true),
      )
      await Promise.resolve()
      expect(settled).toBe(false)

      jest.advanceTimersByTime(1)
      await expect(promise).rejects.toThrow(/timeout/i)

      const worker = mockWorkerInstances[mockWorkerInstances.length - 1]
      expect(worker.terminate).toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  it('workerTimeout: 0 disables the timeout in windowed mode too', async () => {
    const plugin: any = SpectrogramPlugin.create({
      rendering: 'windowed',
      useWebWorker: true,
      workerTimeout: 0,
    })
    plugin._init(createFakeWaveSurfer())
    const internals = plugin.__spectrogramInternalsForTests()
    internals.buffer = createFakeAudioBuffer(new Float32Array(8000))

    const promise = internals.windowed.calculateFrequenciesWithWorker(0, 1)
    const worker = mockWorkerInstances[mockWorkerInstances.length - 1]
    const { id } = worker.postMessage.mock.calls[0][0]
    const result = [[new Uint8Array([1, 2, 3])]]
    worker.onmessage({ data: { type: 'frequenciesResult', id, result } })

    await expect(promise).resolves.toEqual(result)
  })
})

describe('SpectrogramPlugin full-mode-only data APIs no-op in windowed mode', () => {
  // loadFrequenciesData/getFrequenciesData/clearCache all operate on the whole-buffer
  // cachedBuffer/cachedFrequencies state that full mode's render() populates and consults;
  // windowed mode has its own per-segment cache in segmentManager and never touches that state.
  // Calling these in windowed mode would fight the segment renderer (loadFrequenciesData in
  // particular would draw a whole-buffer result over/under the segment canvases). Deferred sweep
  // item from the Task-4 report: resolved as a warn-and-no-op rather than a throw, since this is
  // reachable from public API misuse, not a programming error inside this file.
  let warnSpy: jest.SpyInstance

  beforeEach(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    warnSpy.mockRestore()
  })

  it('loadFrequenciesData() warns and does not fetch or draw', async () => {
    const fetchSpy = jest.fn()
    global.fetch = fetchSpy as any

    const plugin: any = SpectrogramPlugin.create({ rendering: 'windowed' })
    plugin._init(createFakeWaveSurfer())

    await expect(plugin.loadFrequenciesData('https://example.com/data.json')).resolves.toBeUndefined()

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls[0][0]).toMatch(/loadFrequenciesData.*windowed/)
  })

  it('getFrequenciesData() warns and resolves null without touching the decoded buffer', async () => {
    const plugin: any = SpectrogramPlugin.create({ rendering: 'windowed' })
    plugin._init(createFakeWaveSurfer())

    await expect(plugin.getFrequenciesData()).resolves.toBeNull()

    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls[0][0]).toMatch(/getFrequenciesData.*windowed/)
  })

  it('clearCache() warns and is a no-op', () => {
    const plugin: any = SpectrogramPlugin.create({ rendering: 'windowed' })
    plugin._init(createFakeWaveSurfer())

    expect(() => plugin.clearCache()).not.toThrow()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls[0][0]).toMatch(/clearCache.*windowed/)
  })

  it('does NOT warn for these APIs in full mode', async () => {
    const plugin: any = SpectrogramPlugin.create({})
    plugin._init(createFakeWaveSurfer())

    plugin.clearCache()
    await plugin.getFrequenciesData() // getDecodedData() returns null -> resolves null, no warn

    expect(warnSpy).not.toHaveBeenCalled()
  })
})

/** A fake wavesurfer whose on()/emit() actually work, for tests that need to fire an event
 * (e.g. 'timeupdate') and observe the plugin's reaction, unlike createFakeWaveSurfer's
 * always-no-op `on: () => () => undefined`. */
function createEmitterWaveSurfer(overrides: Record<string, unknown> = {}) {
  const wrapper = document.createElement('div')
  Object.defineProperty(wrapper, 'offsetWidth', { value: 600, configurable: true })
  Object.defineProperty(wrapper, 'clientWidth', { value: 600, configurable: true })
  return {
    options: {},
    getWrapper: () => wrapper,
    getDecodedData: () => null,
    ...createEmitter(),
    ...overrides,
  }
}

describe('a rejected fire-and-forget render routes to the plugin error event', () => {
  // throttledRender's `void render()` and scheduleWindowedRender's `void
  // segmentManager?.renderVisibleWindow()` are both invoked from a timer callback with nothing
  // to await their promise - an uncaught rejection there is an unhandled promise rejection, not
  // a normal plugin error, unless the caller routes it to ctx.emit('error', ...) itself.

  it('full mode: a computeFrequencies failure during the initial render is emitted, not unhandled', async () => {
    jest.useFakeTimers()
    try {
      // getChannelData() throwing is a minimal, direct way to make getFrequencies() reject
      // without needing a genuinely malformed FFT input.
      const throwingBuffer = {
        sampleRate: 8000,
        length: 100,
        duration: 100 / 8000,
        numberOfChannels: 1,
        getChannelData: () => {
          throw new Error('getChannelData boom')
        },
      } as unknown as AudioBuffer

      const plugin: any = SpectrogramPlugin.create({})
      const errors: Error[] = []
      plugin.on('error', (error: Error) => errors.push(error))
      plugin._init(createFakeWaveSurfer({ getDecodedData: () => throwingBuffer }))

      // Initial-render-after-init (ctx.scope.timeout(() => throttledRender(), 0)) schedules
      // throttledRender, which (no cached frequencies yet) schedules render() another
      // renderThrottleMs (50ms) later.
      jest.advanceTimersByTime(0)
      jest.advanceTimersByTime(50)
      // Let the rejected getFrequencies()/render() promise chain actually settle.
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()

      expect(errors).toHaveLength(1)
      expect(errors[0].message).toBe('getChannelData boom')
    } finally {
      jest.useRealTimers()
    }
  })

  it('windowed mode: a rejected renderVisibleWindow is emitted, not unhandled', async () => {
    jest.useFakeTimers()
    try {
      const plugin: any = SpectrogramPlugin.create({ rendering: 'windowed' })
      const errors: Error[] = []
      plugin.on('error', (error: Error) => errors.push(error))
      const fakeWavesurfer = createEmitterWaveSurfer()
      plugin._init(fakeWavesurfer as any)

      const internals = plugin.__spectrogramInternalsForTests().windowed
      jest.spyOn(internals.segmentManager, 'renderVisibleWindow').mockRejectedValue(new Error('segment boom'))

      // scheduleWindowedRender's registered 'timeupdate' listener debounces via a 16ms timer.
      ;(fakeWavesurfer as any).emit('timeupdate')
      jest.advanceTimersByTime(16)
      await Promise.resolve()
      await Promise.resolve()

      expect(errors).toHaveLength(1)
      expect(errors[0].message).toBe('segment boom')
    } finally {
      jest.useRealTimers()
    }
  })
})

/** A sine-tone AudioBuffer at 8 kHz; `length` varied per buffer so different "files" produce
 * genuinely different frequency data (frame counts included). */
function makeToneBuffer(length: number, toneHz = 440): AudioBuffer {
  const data = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    data[i] = Math.sin((2 * Math.PI * toneHz * i) / 8000)
  }
  return createFakeAudioBuffer(data)
}

/** Settle the fire-and-forget render()/getFrequenciesData() promise chains under fake timers
 * (which stall real setTimeout-based waiting) without advancing any timer. */
async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
  }
}

describe('full mode canvas pagination', () => {
  it('renders viewport pages, evicts old pages and preserves the partial final page', () => {
    jest.useFakeTimers()
    const getContext = jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const getScroll = jest.fn(() => 0)
    const ws = createEmitterWaveSurfer({ getWidth: () => 20, getScroll })
    const wrapper = ws.getWrapper()
    Object.defineProperty(wrapper, 'offsetWidth', { value: 3010 })
    Object.defineProperty(wrapper, 'clientWidth', { value: 3010 })
    const plugin = SpectrogramPlugin.create({ maxCanvasWidth: 100 })
    try {
      plugin._init(ws as any)
      const internals = plugin.__spectrogramInternalsForTests()
      internals.drawSpectrogram([[new Uint8Array([0, 1])]])
      const offsets = () => internals.canvases.map((canvas) => canvas.style.left)
      expect(offsets()).toEqual(['0px'])

      const scrollTo = (left: number) => {
        getScroll.mockReturnValue(left)
        ws.emit('scroll')
        jest.advanceTimersByTime(20)
      }
      for (let left = 110; left <= 1010; left += 100) scrollTo(left)
      expect(offsets()).toEqual(['1000px'])

      scrollTo(2990)
      expect(offsets()).toEqual(['1000px', '2900px', '3000px'])
      expect(internals.canvases.at(-1)?.style.width).toBe('10px')

      scrollTo(0)
      expect(offsets()).toContain('0px')

      // An empty redraw also cancels a queued scroll from the previous data.
      ws.emit('scroll')
      internals.drawSpectrogram([])
      jest.advanceTimersByTime(20)
      expect(internals.canvases).toHaveLength(0)
    } finally {
      plugin.destroy()
      getContext.mockRestore()
      jest.useRealTimers()
    }
  })
})

describe('full mode invalidates cached render state when the decoded buffer changes', () => {
  // These tests drive drawSpectrogram over real canvases; jsdom's own getContext throws a noisy
  // "not implemented" virtual-console error before returning null, so stub it to return null
  // directly - the same value the code path handles (drawCanvas bails on a null context).
  let getContextSpy: jest.SpyInstance
  beforeEach(() => {
    getContextSpy = jest
      .spyOn(window.HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(null as unknown as ReturnType<HTMLCanvasElement['getContext']>)
  })
  afterEach(() => {
    getContextSpy.mockRestore()
  })

  // Regression: after ws.load(fileB) at an unchanged zoom level, throttledRender saw zoomDiff
  // === 0 with cachedFrequencies still holding file A's data and took the fastRender() branch,
  // drawing file A's spectrogram against file B's audio forever (windowed mode already handled
  // this via startWindowedRender's segmentManager.reset(); full mode did not).
  it('falls through to a full re-render instead of fast-rendering the previous buffer at unchanged zoom', async () => {
    jest.useFakeTimers()
    try {
      const bufferA = makeToneBuffer(4096)
      const bufferB = makeToneBuffer(6144)
      let decoded: AudioBuffer | null = bufferA
      const fakeWavesurfer = createEmitterWaveSurfer({
        getDecodedData: () => decoded,
        options: { minPxPerSec: 100 },
      })

      const plugin: any = SpectrogramPlugin.create({ noverlap: 256, scale: 'linear' })
      plugin._init(fakeWavesurfer as any)
      const internals = plugin.__spectrogramInternalsForTests()

      // Initial render after init: the 0ms init timeout schedules throttledRender, which (no
      // cached frequencies yet) schedules the full render() another renderThrottleMs (50ms) out.
      jest.advanceTimersByTime(0)
      jest.advanceTimersByTime(50)
      await flushMicrotasks()
      expect(internals.cachedBuffer).toBe(bufferA)

      // "Load a new file": the decoded buffer changes, minPxPerSec (zoom) does not - so
      // zoomDiff is 0 and only the buffer-identity check can force the full render.
      decoded = bufferB
      ;(fakeWavesurfer as any).emit('redraw')
      jest.advanceTimersByTime(50)
      await flushMicrotasks()

      // Pre-fix this stayed bufferA: fastRender() drew file A's cachedFrequencies and never
      // recomputed for file B.
      expect(internals.cachedBuffer).toBe(bufferB)
    } finally {
      jest.useRealTimers()
    }
  })

  it('re-renders when the buffer changes while a render is already in flight (redraw not dropped)', async () => {
    jest.useFakeTimers()
    try {
      const bufferA = makeToneBuffer(4096)
      const bufferB = makeToneBuffer(6144)
      let decoded: AudioBuffer | null = bufferA
      const fakeWavesurfer = createEmitterWaveSurfer({
        getDecodedData: () => decoded,
        options: { minPxPerSec: 100 },
      })

      const plugin: any = SpectrogramPlugin.create({ noverlap: 256, scale: 'linear' })
      plugin._init(fakeWavesurfer as any)
      const internals = plugin.__spectrogramInternalsForTests()

      // Start the initial render but do NOT let its async frequency
      // computation resolve yet: isRendering is true.
      jest.advanceTimersByTime(0)
      jest.advanceTimersByTime(50)

      // File B decodes while file A's render is still in flight. Pre-fix,
      // throttledRender's isRendering early-return dropped this redraw and
      // nothing ever re-triggered rendering: the stale spectrogram stayed.
      decoded = bufferB
      ;(fakeWavesurfer as any).emit('redraw')

      // Let render A finish; its finally must queue the follow-up render.
      await flushMicrotasks()
      jest.advanceTimersByTime(50)
      await flushMicrotasks()

      expect(internals.cachedBuffer).toBe(bufferB)
    } finally {
      jest.useRealTimers()
    }
  })

  // Regression for the second leg of the same bug: even when the full render() path DID
  // recompute frequencies for the new buffer, drawSpectrogram reused cachedResampledData keyed
  // only on width - same container width, so file A's resampled columns were drawn anyway.
  it('drops the width-keyed resampled cache when frequencies are recomputed for a new buffer', async () => {
    const bufferA = makeToneBuffer(4096)
    const bufferB = makeToneBuffer(6144)
    let decoded: AudioBuffer | null = bufferA
    const plugin: any = SpectrogramPlugin.create({ noverlap: 256, scale: 'linear' })
    plugin._init(createFakeWaveSurfer({ getDecodedData: () => decoded }))
    const internals = plugin.__spectrogramInternalsForTests()

    const frequenciesA = await plugin.getFrequenciesData()
    internals.drawSpectrogram(frequenciesA)
    const staleResampled = internals.cachedResampledData
    // Sanity: the 600px-wide fake wrapper forces resampling (frame count !== 600), so the
    // width-keyed cache is actually populated before the buffer swap.
    expect(staleResampled).not.toBeNull()

    decoded = bufferB
    const frequenciesB = await plugin.getFrequenciesData()
    internals.drawSpectrogram(frequenciesB)

    // Pre-fix this was identical (`toBe`): cachedWidth still matched the container width, so
    // drawSpectrogram drew file A's cached resampled columns instead of resampling file B's
    // freshly computed frequencies.
    expect(internals.cachedResampledData).not.toBe(staleResampled)
    expect(internals.cachedBuffer).toBe(bufferB)
  })
})

describe('full mode frequenciesDataUrl rendering defaults frequencyMax to Nyquist', () => {
  // Regression: frequencyMax starts as `options.frequencyMax || 0` and was only defaulted to
  // Nyquist inside the audio-computed paths (getFrequencies/startWindowedRender). The
  // pre-computed data path (loadFrequenciesData -> drawSpectrogram) ran neither, so freqMax
  // stayed 0, the bitmap crop height rounded to zero, createImageBitmap rejected (silently),
  // and the spectrogram rendered blank unless the user also set frequencyMax explicitly.
  it('draws pre-computed data with a non-zero bitmap crop height instead of a blank spectrogram', async () => {
    const FRAMES = 4
    const BINS = 8
    // frequenciesDataUrl JSON: [channel][frame][bin] as plain arrays (JSON can't carry real
    // Uint8Arrays; drawSpectrogram's consumers only rely on indexing/length - see the
    // frequenciesDataUrl option's doc comment).
    const data = [
      Array.from({ length: FRAMES }, (_, frame) =>
        Array.from({ length: BINS }, (_, bin) => (frame * BINS + bin) % 256),
      ),
    ]

    const originalFetch = global.fetch
    const originalGetContext = window.HTMLCanvasElement.prototype.getContext
    const originalImageData = (globalThis as any).ImageData
    const originalCreateImageBitmap = (globalThis as any).createImageBitmap

    // jsdom has neither a real 2D context nor ImageData/createImageBitmap; stub just enough of
    // them for drawSpectrogram to reach its createImageBitmap crop call (the observable under
    // test) instead of bailing on a null context.
    const createImageBitmapMock = jest.fn(() => Promise.resolve({ close: jest.fn() }))
    try {
      global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => data }) as any
      window.HTMLCanvasElement.prototype.getContext = jest.fn(() => ({
        fillStyle: '',
        fillRect: jest.fn(),
        drawImage: jest.fn(),
      })) as any
      ;(globalThis as any).ImageData = class {
        data: Uint8ClampedArray
        constructor(
          public width: number,
          public height: number,
        ) {
          this.data = new Uint8ClampedArray(width * height * 4)
        }
      }
      ;(globalThis as any).createImageBitmap = createImageBitmapMock

      const plugin: any = SpectrogramPlugin.create({
        frequenciesDataUrl: 'https://example.com/frequencies.json',
        sampleRate: 8000,
        scale: 'linear',
      })
      plugin._init(createFakeWaveSurfer())

      await plugin.loadFrequenciesData('https://example.com/frequencies.json')

      // createImageBitmap(imageData, sx, sy, sw, sh): with frequencyMax left at 0 the crop
      // height (sh) was Math.round(bitmapHeight * (0 - 0)) === 0 - a zero-height source rect,
      // i.e. nothing to draw. Defaulted to Nyquist (options.sampleRate / 2), the crop covers
      // the full bin range.
      expect(createImageBitmapMock).toHaveBeenCalled()
      const cropHeight = (createImageBitmapMock.mock.calls[0] as unknown[])[4]
      expect(cropHeight).toBe(BINS)
    } finally {
      global.fetch = originalFetch
      window.HTMLCanvasElement.prototype.getContext = originalGetContext
      ;(globalThis as any).ImageData = originalImageData
      ;(globalThis as any).createImageBitmap = originalCreateImageBitmap
    }
  })
})

describe('windowed mode splitChannels fallback', () => {
  // Unified with full mode's own `options.splitChannels ?? ctx.wavesurfer.options.splitChannels`
  // form: when the plugin itself doesn't set splitChannels, windowed mode now falls back to the
  // wavesurfer instance's splitChannels option instead of always treating it as false.
  it('honors ctx.wavesurfer.options.splitChannels when the plugin option is unset', async () => {
    const plugin: any = SpectrogramPlugin.create({ rendering: 'windowed' })
    plugin._init(createFakeWaveSurfer({ options: { splitChannels: true } }))
    const internals = plugin.__spectrogramInternalsForTests()
    internals.buffer = {
      sampleRate: 8000,
      duration: 1,
      length: 8000,
      numberOfChannels: 2,
      getChannelData: () => new Float32Array(8000),
    }

    const frequencies = await internals.windowed.calculateFrequenciesMainThread(0, 0.5)

    expect(frequencies.length).toBe(2)
    expect(frequencies[0].length).toBeGreaterThan(0)
  })
})

describe('windowed segment frames', () => {
  // A segment's FFT frames start inside it, but each reads fftSamples on from there. Sliced at
  // the segment's end, its last fftSamples had no frames, and the frames it had were stretched
  // across its whole width: each segment drawn a little early, by up to a frame at its end.
  function create(length: number) {
    const plugin: any = SpectrogramPlugin.create({
      rendering: 'windowed',
      useWebWorker: false,
      fftSamples: 512,
      noverlap: 256,
      scale: 'linear',
    })
    plugin._init(createFakeWaveSurfer())
    const internals = plugin.__spectrogramInternalsForTests()
    internals.buffer = createFakeAudioBuffer(new Float32Array(length))
    return internals.windowed
  }

  it('computes frames all the way to the end of a segment the audio runs on past', async () => {
    // [0, 0.25) at 8 kHz is 2000 samples. A frame every 256 samples starts at 0, 256, ..., 1792:
    // 8 of them, where only the 6 starting by 1280 fit their 512 samples inside the segment.
    const frequencies = await create(4096).calculateFrequenciesMainThread(0, 0.25)
    expect(frequencies[0].length).toBe(8)
  })

  it('stops a frame short at the end of the audio, as full rendering does', async () => {
    const frequencies = await create(2000).calculateFrequenciesMainThread(0, 0.25)
    expect(frequencies[0].length).toBe(6)
  })
})

describe('full mode canvas rendering cosmetics', () => {
  // jsdom has no real 2D context, ImageData, or createImageBitmap; stub just enough for
  // drawSpectrogram to create its canvases and reach the label/background fill calls.
  const originalImageData = (globalThis as any).ImageData
  const originalCreateImageBitmap = (globalThis as any).createImageBitmap
  const originalDpr = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')
  let getContextSpy: jest.SpyInstance
  let fillRects: number[][]
  let fakeCtx: Record<string, unknown>

  beforeEach(() => {
    fillRects = []
    fakeCtx = {
      fillStyle: '',
      font: '',
      textAlign: '',
      textBaseline: '',
      fillRect: jest.fn((...args: number[]) => fillRects.push(args)),
      fillText: jest.fn(),
      fill: jest.fn(),
      drawImage: jest.fn(),
      scale: jest.fn(),
    }
    getContextSpy = jest
      .spyOn(window.HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(fakeCtx as unknown as ReturnType<HTMLCanvasElement['getContext']>)
    ;(globalThis as any).ImageData = class {
      data: Uint8ClampedArray
      constructor(
        public width: number,
        public height: number,
      ) {
        this.data = new Uint8ClampedArray(width * height * 4)
      }
    }
    ;(globalThis as any).createImageBitmap = jest.fn(() => Promise.resolve({ close: jest.fn() }))
  })

  afterEach(() => {
    getContextSpy.mockRestore()
    ;(globalThis as any).ImageData = originalImageData
    ;(globalThis as any).createImageBitmap = originalCreateImageBitmap
    if (originalDpr) {
      Object.defineProperty(window, 'devicePixelRatio', originalDpr)
    } else {
      delete (window as any).devicePixelRatio
    }
  })

  /** [channel][frame][bin] plain-array frequency data, duck-typed like frequenciesDataUrl JSON. */
  function makeFrames(channels: number): number[][][] {
    return Array.from({ length: channels }, () =>
      Array.from({ length: 4 }, (_, frame) => Array.from({ length: 8 }, (_, bin) => (frame * 8 + bin) % 256)),
    )
  }

  it('scales the spectrogram canvas backing store by devicePixelRatio while keeping its CSS size', () => {
    Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true })

    const plugin: any = SpectrogramPlugin.create({ scale: 'linear' })
    plugin._init(createFakeWaveSurfer())
    const internals = plugin.__spectrogramInternalsForTests()
    internals.buffer = createFakeAudioBuffer(new Float32Array(8000))

    internals.drawSpectrogram(makeFrames(1) as unknown as Uint8Array[][])

    const canvas = internals.canvases[0]
    // Pre-fix the backing store matched the CSS size (600x200): blurry on HiDPI displays,
    // in contrast with the axis labels canvas, which already scaled by devicePixelRatio.
    expect(canvas.width).toBe(1200)
    expect(canvas.height).toBe(400)
    expect(canvas.style.width).toBe('600px')
    expect(canvas.style.height).toBe('200px')
    // Drawing stays in CSS coordinates via the context transform.
    expect(fakeCtx.scale).toHaveBeenCalledWith(2, 2)
  })

  it('fills each frequency-labels channel row with a row-height rect instead of overdrawing rows below', () => {
    const plugin: any = SpectrogramPlugin.create({
      labels: true,
      labelsBackground: 'rgba(0, 0, 0, 0.1)',
      scale: 'linear',
      frequencyMax: 4000,
      splitChannels: true,
    })
    plugin._init(createFakeWaveSurfer())
    const internals = plugin.__spectrogramInternalsForTests()
    internals.buffer = createFakeAudioBuffer(new Float32Array(8000))

    internals.drawSpectrogram(makeFrames(2) as unknown as Uint8Array[][])

    // The 55px-wide fills are the labels background (one per channel row of height 200).
    // Pre-fix the height argument was the row's END y ((1 + c) * height), so channel 1's fill
    // was 400px tall - overdrawing past its own row (double-painting a translucent background).
    const bgRects = fillRects.filter((args) => args[2] === 55)
    expect(bgRects).toEqual([
      [0, 0, 55, 200],
      [0, 200, 55, 200],
    ])
  })
})

describe('external container zoom and scroll sync (#4023)', () => {
  it('resizes wrapper width and scrolls in sync when wavesurfer zooms in a separate container', () => {
    const extContainer = document.createElement('div')
    Object.defineProperty(extContainer, 'clientWidth', { value: 600, configurable: true })

    let scrollPos = 0
    const setScroll = jest.fn((px: number) => {
      scrollPos = px
    })
    const ws = createEmitterWaveSurfer({
      options: { fillParent: true, minPxPerSec: 0 },
      getWidth: () => 600,
      getScroll: () => scrollPos,
      setScroll,
    })

    const plugin: any = SpectrogramPlugin.create({ container: extContainer })
    plugin._init(ws as any)

    const scrollEl = extContainer.firstElementChild as HTMLElement
    const wrapper = scrollEl.firstElementChild as HTMLElement
    Object.defineProperty(scrollEl, 'clientWidth', { value: 600, configurable: true })

    expect(wrapper.style.width).toBe('100%')
    expect(scrollEl.style.overflowX).toBe('hidden')

    Object.defineProperty(ws.getWrapper(), 'offsetWidth', { value: 2400, configurable: true })
    ws.options = { fillParent: true, minPxPerSec: 200 }
    scrollPos = 300
    ws.emit('redraw')

    expect(wrapper.style.width).toBe('2400px')
    expect(scrollEl.style.overflowX).toBe('auto')
    expect(scrollEl.style.direction).toBe('ltr')
    expect(scrollEl.scrollLeft).toBe(300)

    scrollPos = 550
    ws.emit('scroll')
    expect(scrollEl.scrollLeft).toBe(550)

    scrollEl.scrollLeft = 720
    scrollEl.dispatchEvent(new Event('scroll'))
    expect(setScroll).toHaveBeenCalledWith(720)

    Object.defineProperty(ws.getWrapper(), 'offsetWidth', { value: 600, configurable: true })
    ws.options = { fillParent: true, minPxPerSec: 0 }
    scrollPos = 0
    ws.emit('redraw')

    expect(wrapper.style.width).toBe('100%')
    expect(scrollEl.style.overflowX).toBe('hidden')
    expect(scrollEl.style.direction).toBe('')
    expect(scrollEl.scrollLeft).toBe(0)

    plugin.destroy()
    expect(extContainer.children.length).toBe(0)
  })

  it('zooms in an external container even when the wavesurfer container is hidden (offsetWidth 0)', () => {
    const extContainer = document.createElement('div')
    Object.defineProperty(extContainer, 'clientWidth', { value: 500, configurable: true })

    const ws = createEmitterWaveSurfer({
      options: { fillParent: true, minPxPerSec: 200 },
      getWidth: () => 0,
      getScroll: () => 0,
      setScroll: jest.fn(),
    })
    Object.defineProperty(ws.getWrapper(), 'offsetWidth', { value: 0, configurable: true })
    ws.getWrapper().style.width = '1800px'

    const plugin: any = SpectrogramPlugin.create({ container: extContainer })
    plugin._init(ws as any)

    const scrollEl = extContainer.firstElementChild as HTMLElement
    const wrapper = scrollEl.firstElementChild as HTMLElement
    Object.defineProperty(scrollEl, 'clientWidth', { value: 500, configurable: true })
    ws.emit('redraw')

    expect(wrapper.style.width).toBe('1800px')
    expect(scrollEl.style.overflowX).toBe('auto')

    ws.getWrapper().style.width = '100%'
    ws.options = { fillParent: true, minPxPerSec: 0 }
    ws.emit('redraw')

    expect(wrapper.style.width).toBe('100%')
    expect(scrollEl.style.overflowX).toBe('hidden')
  })

  it('ignores delayed programmatic scroll events so waveform auto-scroll and clamped wider containers do not bounce back', () => {
    const extContainer = document.createElement('div')
    Object.defineProperty(extContainer, 'clientWidth', { value: 800, configurable: true })

    let wsScroll = 0
    const setScroll = jest.fn((px: number) => {
      wsScroll = px
    })
    const ws = createEmitterWaveSurfer({
      options: { fillParent: true, minPxPerSec: 200 },
      getWidth: () => 400,
      getScroll: () => wsScroll,
      setScroll,
    })
    Object.defineProperty(ws.getWrapper(), 'offsetWidth', { value: 2000, configurable: true })

    const plugin: any = SpectrogramPlugin.create({ container: extContainer })
    plugin._init(ws as any)

    const scrollEl = extContainer.firstElementChild as HTMLElement
    Object.defineProperty(scrollEl, 'clientWidth', { value: 800, configurable: true })

    let rawExtScroll = 0
    Object.defineProperty(scrollEl, 'scrollLeft', {
      get: () => rawExtScroll,
      set: (value: number) => {
        rawExtScroll = Math.max(0, Math.min(1200, value))
      },
      configurable: true,
    })

    ws.emit('redraw')

    wsScroll = 4
    ws.emit('scroll')
    expect(scrollEl.scrollLeft).toBe(4)

    wsScroll = 8
    scrollEl.dispatchEvent(new Event('scroll'))
    expect(setScroll).not.toHaveBeenCalled()
    expect(wsScroll).toBe(8)

    wsScroll = 1600
    ws.emit('scroll')
    expect(scrollEl.scrollLeft).toBe(1200)
    scrollEl.dispatchEvent(new Event('scroll'))
    expect(setScroll).not.toHaveBeenCalled()
    expect(wsScroll).toBe(1600)

    scrollEl.scrollLeft = 900
    scrollEl.dispatchEvent(new Event('scroll'))
    expect(setScroll).toHaveBeenCalledWith(900)
    expect(wsScroll).toBe(900)

    plugin.destroy()
  })

  it('sizes windowed external wrapper to the windowed timeline width when minPxPerSec is 0', () => {
    const extContainer = document.createElement('div')
    Object.defineProperty(extContainer, 'clientWidth', { value: 600, configurable: true })

    const audio = createFakeAudioBuffer(new Float32Array(120 * 100), { sampleRate: 100 })
    const ws = createEmitterWaveSurfer({
      options: { fillParent: true, minPxPerSec: 0 },
      getWidth: () => 600,
      getScroll: () => 0,
      setScroll: jest.fn(),
      getDecodedData: () => audio,
    })
    Object.defineProperty(ws.getWrapper(), 'offsetWidth', { value: 600, configurable: true })

    const plugin: any = SpectrogramPlugin.create({
      container: extContainer,
      rendering: 'windowed',
      useWebWorker: false,
    })
    plugin._init(ws as any)

    const scrollEl = extContainer.firstElementChild as HTMLElement
    const wrapper = scrollEl.firstElementChild as HTMLElement
    Object.defineProperty(scrollEl, 'clientWidth', { value: 600, configurable: true })

    ws.emit('ready')

    expect(wrapper.style.width).toBe('6000px')
    expect(scrollEl.style.overflowX).toBe('auto')

    scrollEl.scrollLeft = 2000
    scrollEl.dispatchEvent(new Event('scroll'))
    ws.emit('redraw')
    expect(scrollEl.scrollLeft).toBe(2000)

    plugin.destroy()
  })

  it('keeps external scroll position on redraw when wavesurfer scroll is clamped below it', () => {
    const extContainer = document.createElement('div')
    Object.defineProperty(extContainer, 'clientWidth', { value: 400, configurable: true })

    let wsScroll = 0
    const setScroll = jest.fn((px: number) => {
      wsScroll = Math.max(0, Math.min(1200, px))
    })
    const ws = createEmitterWaveSurfer({
      options: { fillParent: true, minPxPerSec: 200 },
      getWidth: () => 800,
      getScroll: () => wsScroll,
      setScroll,
    })
    Object.defineProperty(ws.getWrapper(), 'offsetWidth', { value: 2000, configurable: true })

    const plugin: any = SpectrogramPlugin.create({ container: extContainer })
    plugin._init(ws as any)

    const scrollEl = extContainer.firstElementChild as HTMLElement
    Object.defineProperty(scrollEl, 'clientWidth', { value: 400, configurable: true })

    ws.emit('redraw')

    scrollEl.scrollLeft = 1500
    scrollEl.dispatchEvent(new Event('scroll'))
    expect(wsScroll).toBe(1200)

    ws.emit('scroll')
    expect(scrollEl.scrollLeft).toBe(1500)

    ws.emit('redraw')
    expect(scrollEl.scrollLeft).toBe(1500)

    wsScroll = 500
    ws.emit('scroll')
    expect(scrollEl.scrollLeft).toBe(500)

    plugin.destroy()
  })
})
