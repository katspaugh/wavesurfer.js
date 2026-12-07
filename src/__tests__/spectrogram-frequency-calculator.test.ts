import {
  createSpectrogramFrequencyCalculator,
  getAnalysisChannels,
  segmentReadEnd,
  type FrequencyCalculatorSettings,
  type SpectrogramFrequencyCalculatorDeps,
} from '../spectrogram-frequency-calculator.js'
import { type SpectrogramWorkerClient } from '../spectrogram-worker-client.js'

function makeAudioBuffer(channels: number[][], sampleRate = 8000): AudioBuffer {
  const length = channels[0]?.length ?? 0
  const channelArrays = channels.map((c) => new Float32Array(c))
  return {
    sampleRate,
    length,
    duration: length / sampleRate,
    numberOfChannels: channels.length,
    getChannelData: (idx: number) => channelArrays[idx],
  } as unknown as AudioBuffer
}

function defaultSettings(overrides: Partial<FrequencyCalculatorSettings> = {}): FrequencyCalculatorSettings {
  return {
    fftSamples: 16,
    fftSize: undefined,
    windowFunc: 'hann',
    alpha: undefined,
    noverlap: null,
    scale: 'linear',
    gainDB: 20,
    rangeDB: 80,
    preEmphasis: 0,
    autoGain: false,
    dynamicCompression: 0,
    fallbackToMainThread: true,
    ...overrides,
  }
}

function makeWorkerClient(overrides: Partial<SpectrogramWorkerClient> = {}): SpectrogramWorkerClient {
  let worker: Worker | null = {} as Worker
  return {
    get worker() {
      return worker
    },
    set worker(value: Worker | null) {
      worker = value
    },
    constructionFailed: false,
    pending: new Map(),
    initialize: jest.fn(() => {
      worker = {} as Worker
    }),
    post: jest.fn().mockResolvedValue([[]]),
    dispose: jest.fn(() => {
      worker = null
    }),
    ...overrides,
  } as unknown as SpectrogramWorkerClient
}

function setupCalculator(
  options: {
    useWebWorker?: boolean
    settings?: Partial<FrequencyCalculatorSettings>
    splitChannels?: boolean
    buffer?: AudioBuffer | null
    width?: number
    minPxPerSec?: number
    autoGainBudgetBytes?: number
    workerClient?: SpectrogramWorkerClient
  } = {},
) {
  let settings = defaultSettings(options.settings)
  let splitChannels = options.splitChannels ?? false
  let buffer: AudioBuffer | null = options.buffer ?? null
  let generation = 0
  let disposed = false
  const workerClient = options.workerClient ?? makeWorkerClient()
  const onBufferStart = jest.fn((audioBuffer: AudioBuffer) => {
    buffer = audioBuffer
  })
  const onFullWorkerFailure = jest.fn()
  const onRangeWorkerFailure = jest.fn()

  const deps: SpectrogramFrequencyCalculatorDeps = {
    useWebWorker: options.useWebWorker ?? false,
    workerClient,
    getSettings: () => settings,
    getSplitChannels: () => splitChannels,
    getBuffer: () => buffer,
    onBufferStart,
    getWidth: () => options.width ?? 100,
    getMinPxPerSec: () => options.minPxPerSec,
    getAutoGainBudgetBytes: () => options.autoGainBudgetBytes ?? 1024 * 1024,
    getGeneration: () => generation,
    isDisposed: () => disposed,
    onFullWorkerFailure,
    onRangeWorkerFailure,
  }

  return {
    calculator: createSpectrogramFrequencyCalculator(deps),
    workerClient,
    onBufferStart,
    onFullWorkerFailure,
    onRangeWorkerFailure,
    setSettings: (next: Partial<FrequencyCalculatorSettings>) => {
      settings = { ...settings, ...next }
    },
    setSplitChannels: (value: boolean) => {
      splitChannels = value
    },
    setBuffer: (value: AudioBuffer | null) => {
      buffer = value
    },
    bumpGeneration: () => {
      generation++
    },
    dispose: () => {
      disposed = true
    },
  }
}

describe('getAnalysisChannels', () => {
  it('returns per-channel views or independent copies when split is true', () => {
    const buffer = makeAudioBuffer([
      [1, 2, 3, 4],
      [5, 6, 7, 8],
    ])

    const wholeViews = getAnalysisChannels(buffer, true)
    expect(wholeViews).toHaveLength(2)
    expect(Array.from(wholeViews[0])).toEqual([1, 2, 3, 4])
    expect(wholeViews[0].buffer).toBe(buffer.getChannelData(0).buffer)

    const rangeViews = getAnalysisChannels(buffer, true, 1, 3, false)
    expect(Array.from(rangeViews[0])).toEqual([2, 3])
    expect(Array.from(rangeViews[1])).toEqual([6, 7])
    expect(rangeViews[0].buffer).toBe(buffer.getChannelData(0).buffer)

    const rangeCopies = getAnalysisChannels(buffer, true, 1, 3, true)
    expect(Array.from(rangeCopies[0])).toEqual([2, 3])
    expect(rangeCopies[0].buffer).not.toBe(buffer.getChannelData(0).buffer)
  })

  it('passes mono buffers through unmixed and honors copy/range options', () => {
    const buffer = makeAudioBuffer([[10, 20, 30, 40]])

    const view = getAnalysisChannels(buffer, false, 1, 3, false)
    expect(view).toHaveLength(1)
    expect(Array.from(view[0])).toEqual([20, 30])
    expect(view[0].buffer).toBe(buffer.getChannelData(0).buffer)

    const copy = getAnalysisChannels(buffer, false, 1, 3, true)
    expect(Array.from(copy[0])).toEqual([20, 30])
    expect(copy[0].buffer).not.toBe(buffer.getChannelData(0).buffer)
  })

  it('averages multi-channel buffers to mono over the requested sample range', () => {
    const buffer = makeAudioBuffer([
      [2, 4, 6, 8],
      [6, 8, 10, 12],
    ])

    const mixed = getAnalysisChannels(buffer, false, 1, 3)
    expect(mixed).toHaveLength(1)
    expect(Array.from(mixed[0])).toEqual([6, 8])
  })
})

describe('segmentReadEnd', () => {
  it('extends one fftSamples frame past endSample and clamps at audio length', () => {
    const buffer = makeAudioBuffer([[0, 1, 2, 3, 4, 5, 6, 7]])
    expect(segmentReadEnd(buffer, 3, 4)).toBe(7)
    expect(segmentReadEnd(buffer, 5, 4)).toBe(8)
  })
})

describe('createSpectrogramFrequencyCalculator', () => {
  const originalWorker = (globalThis as any).Worker

  beforeAll(() => {
    ;(globalThis as any).Worker = function Worker() {}
  })

  afterAll(() => {
    ;(globalThis as any).Worker = originalWorker
  })

  it('throws from calculateFrequenciesWithWorker when no worker is available', async () => {
    const workerClient = makeWorkerClient()
    ;(workerClient as { worker: Worker | null }).worker = null
    const { calculator } = setupCalculator({ useWebWorker: true, workerClient })

    await expect(calculator.calculateFrequenciesWithWorker(makeAudioBuffer([[0, 1]]))).rejects.toThrow(
      'Worker not available',
    )
  })

  it('posts full-buffer options and autoGain settings to the worker', async () => {
    const workerResult = [[new Uint8Array([1, 2])]]
    const post = jest.fn().mockResolvedValue(workerResult)
    const workerClient = makeWorkerClient({ post })
    const { calculator } = setupCalculator({
      useWebWorker: true,
      workerClient,
      splitChannels: true,
      autoGainBudgetBytes: 4096,
      settings: {
        fftSamples: 16,
        fftSize: 32,
        noverlap: 0,
        autoGain: true,
        dynamicCompression: 0.5,
      },
    })
    const audio = makeAudioBuffer([new Array(32).fill(0.25), new Array(32).fill(0.5)], 8000)

    const result = await calculator.calculateFrequenciesWithWorker(audio)

    expect(result).toBe(workerResult)
    expect(post).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        startTime: 0,
        endTime: audio.duration,
        sampleRate: 8000,
        fftSamples: 16,
        fftSize: 32,
        noverlap: 0,
        autoGain: true,
        autoGainBufferBudgetBytes: 4096,
        dynamicCompression: 0.5,
        splitChannels: true,
      }),
    )
  })

  it('lazily initializes the worker on getFrequencies unless constructionFailed or disposed', async () => {
    let worker: Worker | null = null
    const post = jest.fn().mockResolvedValue([[new Uint8Array([7])]])
    const initialize = jest.fn(() => {
      worker = {} as Worker
    })
    const workerClient = {
      get worker() {
        return worker
      },
      constructionFailed: false,
      pending: new Map(),
      initialize,
      post,
      dispose: jest.fn(),
    } as unknown as SpectrogramWorkerClient

    const { calculator, onBufferStart } = setupCalculator({ useWebWorker: true, workerClient })
    const audio = makeAudioBuffer([new Array(32).fill(0.1)])

    const res = await calculator.getFrequencies(audio)
    expect(onBufferStart).toHaveBeenCalledWith(audio)
    expect(initialize).toHaveBeenCalledTimes(1)
    expect(res).toEqual([[new Uint8Array([7])]])

    // Permanent construction failures are not retried; main thread computes instead
    worker = null
    ;(workerClient as { constructionFailed: boolean }).constructionFailed = true
    const mainRes = await calculator.getFrequencies(audio)
    expect(initialize).toHaveBeenCalledTimes(1)
    expect(mainRes.length).toBe(1)
  })

  it('handles full-mode worker errors by supersession, failure callback, or main-thread fallback', async () => {
    const audio = makeAudioBuffer([new Array(32).fill(0.25)])

    // 1. Superseded generation returns [] without recording failure
    let rejectPending!: (err: unknown) => void
    const pendingPromise = new Promise<Uint8Array[][]>((_res, rej) => {
      rejectPending = rej
    })
    const superseded = setupCalculator({
      useWebWorker: true,
      workerClient: makeWorkerClient({ post: jest.fn().mockReturnValue(pendingPromise) }),
      settings: { fallbackToMainThread: false },
    })
    const inFlight = superseded.calculator.getFrequencies(audio)
    superseded.bumpGeneration()
    rejectPending(new Error('aborted'))
    expect(await inFlight).toEqual([])
    expect(superseded.onFullWorkerFailure).not.toHaveBeenCalled()

    // 2. fallbackToMainThread: false emits failure via callback
    const err = new Error('worker crashed')
    const failClosed = setupCalculator({
      useWebWorker: true,
      workerClient: makeWorkerClient({ post: jest.fn().mockRejectedValue(err) }),
      settings: { fallbackToMainThread: false },
    })
    expect(await failClosed.calculator.getFrequencies(audio)).toEqual([])
    expect(failClosed.onFullWorkerFailure).toHaveBeenCalledWith(0, err)

    // 3. fallbackToMainThread: true warns and computes on the main thread
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const fallback = setupCalculator({
        useWebWorker: true,
        workerClient: makeWorkerClient({ post: jest.fn().mockRejectedValue(err) }),
        settings: { fallbackToMainThread: true },
      })
      const result = await fallback.calculator.getFrequencies(audio)
      expect(warnSpy).toHaveBeenCalledWith('Worker calculation failed, falling back to main thread:', err)
      expect(result.length).toBe(1)
      expect(result[0].length).toBeGreaterThan(0)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('computes windowed pixels per second and guards missing buffer or worker in range methods', async () => {
    const audio = makeAudioBuffer([new Array(8000).fill(0.1)], 8000)
    const workerClient = makeWorkerClient()
    const { calculator, setBuffer } = setupCalculator({ width: 200, minPxPerSec: 150, workerClient })

    expect(calculator.getWindowedPixelsPerSecond()).toBe(150)
    await expect(calculator.calculateFrequenciesWithWorkerRange(0, 0.5)).rejects.toThrow('Worker not available')
    expect(await calculator.calculateFrequenciesMainThreadRange(0, 0.5)).toEqual([])
    expect(await calculator.calculateFrequenciesForRange(0, 0.5)).toEqual([])

    setBuffer(audio)
    ;(workerClient as { worker: Worker | null }).worker = null
    await expect(calculator.calculateFrequenciesWithWorkerRange(0, 0.5)).rejects.toThrow('Worker not available')

    const mainRange = await calculator.calculateFrequenciesMainThreadRange(0, 0.25)
    expect(mainRange.length).toBe(1)
    expect(mainRange[0].length).toBeGreaterThan(0)

    const directRange = await calculator.calculateFrequenciesForRange(0, 0.25)
    expect(directRange).toEqual(mainRange)
  })

  it('slices and posts copied range data with half-sample epsilon and handles range failures', async () => {
    const sampleRate = 8000
    const len = 999
    const audio = makeAudioBuffer([new Array(len + 100).fill(0.2)], sampleRate)
    let worker: Worker | null = null
    const post = jest.fn().mockResolvedValue([[new Uint8Array([3])]])
    const initialize = jest.fn(() => {
      worker = {} as Worker
    })
    const workerClient = {
      get worker() {
        return worker
      },
      constructionFailed: false,
      pending: new Map(),
      initialize,
      post,
      dispose: jest.fn(),
    } as unknown as SpectrogramWorkerClient

    const { calculator } = setupCalculator({
      useWebWorker: true,
      workerClient,
      buffer: audio,
      settings: { fftSamples: 16, noverlap: 8 },
    })

    const res = await calculator.calculateFrequenciesForRange(0, len / sampleRate)
    expect(initialize).toHaveBeenCalledTimes(1)
    expect(res).toEqual([[new Uint8Array([3])]])
    const [postedChannels, postedOptions] = post.mock.calls[0]
    expect(postedChannels[0].length).toBe(len + 16)
    expect(postedChannels[0].buffer).not.toBe(audio.getChannelData(0).buffer)
    expect(Math.floor((postedOptions.endTime as number) * sampleRate)).toBe(len + 16)
    expect(postedOptions).not.toHaveProperty('autoGain')

    // Disposed plugin ignores range worker rejection
    const disposedCase = setupCalculator({
      useWebWorker: true,
      buffer: audio,
      workerClient: makeWorkerClient({ post: jest.fn().mockRejectedValue(new Error('disposed')) }),
      settings: { fallbackToMainThread: false },
    })
    disposedCase.dispose()
    expect(await disposedCase.calculator.calculateFrequenciesForRange(0, 0.1)).toEqual([])
    expect(disposedCase.onRangeWorkerFailure).not.toHaveBeenCalled()

    // Non-disposed with fallbackToMainThread: false reports range failure
    const rangeErr = new Error('range failed')
    const failRange = setupCalculator({
      useWebWorker: true,
      buffer: audio,
      workerClient: makeWorkerClient({ post: jest.fn().mockRejectedValue(rangeErr) }),
      settings: { fallbackToMainThread: false },
    })
    expect(await failRange.calculator.calculateFrequenciesForRange(0, 0.1)).toEqual([])
    expect(failRange.onRangeWorkerFailure).toHaveBeenCalledWith(rangeErr)

    // Non-disposed with fallbackToMainThread: true warns and computes on main thread
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const fallbackRange = setupCalculator({
        useWebWorker: true,
        buffer: audio,
        workerClient: makeWorkerClient({ post: jest.fn().mockRejectedValue(rangeErr) }),
        settings: { fallbackToMainThread: true },
      })
      const rangeMain = await fallbackRange.calculator.calculateFrequenciesForRange(0, 0.1)
      expect(warnSpy).toHaveBeenCalledWith('Worker calculation failed, falling back to main thread:', rangeErr)
      expect(rangeMain.length).toBe(1)
    } finally {
      warnSpy.mockRestore()
    }
  })
})
