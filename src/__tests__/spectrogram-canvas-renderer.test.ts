import {
  createSpectrogramCanvasRenderer,
  type CanvasRendererSettings,
  type SpectrogramCanvasRendererDeps,
} from '../spectrogram-canvas-renderer.js'

function makeCanvasContext(canvas: HTMLCanvasElement) {
  return {
    canvas,
    scale: jest.fn(),
    fillRect: jest.fn(),
    drawImage: jest.fn(),
    fillStyle: '',
  } as unknown as CanvasRenderingContext2D & {
    scale: jest.Mock
    fillRect: jest.Mock
    drawImage: jest.Mock
  }
}

function setupRenderer(
  options: {
    width?: number
    wavesurferWidth?: number
    scrollLeft?: number
    maxCanvasWidth?: number
    maxNodes?: number
    settings?: Partial<CanvasRendererSettings>
    frequencyMax?: number
    bufferSampleRate?: number
    optionsSampleRate?: number
    hasLabels?: boolean
    nullContext?: boolean
  } = {},
) {
  const wrapper = document.createElement('div')
  const canvasContainer = document.createElement('div')
  wrapper.appendChild(canvasContainer)

  let frequencyMax = options.frequencyMax ?? 0
  let scrollLeft = options.scrollLeft ?? 0
  const scrollListeners: Array<() => void> = []
  const rafQueue: Array<() => void> = []
  const contexts: Array<ReturnType<typeof makeCanvasContext>> = []

  const origCreateElement = document.createElement.bind(document)
  const createElementSpy = jest.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
    const el = origCreateElement(tagName)
    if (tagName === 'canvas') {
      const ctx = makeCanvasContext(el as HTMLCanvasElement)
      contexts.push(ctx)
      ;(el as HTMLCanvasElement).getContext = jest.fn(() =>
        options.nullContext ? null : ctx,
      ) as unknown as HTMLCanvasElement['getContext']
    }
    return el
  }) as typeof document.createElement)

  const unsubscribeScroll = jest.fn()
  const loadLabels = jest.fn()
  const markDrawVersion = jest.fn()
  const emitReady = jest.fn()

  const deps: SpectrogramCanvasRendererDeps = {
    canvasContainer,
    wrapper,
    maxCanvasWidth: options.maxCanvasWidth ?? 100,
    maxNodes: options.maxNodes ?? 2,
    getWidth: () => options.width ?? 100,
    getSettings: () => ({
      height: 50,
      scale: 'linear',
      frequencyMin: 0,
      ...options.settings,
    }),
    getColorMap: () => Array.from({ length: 256 }, () => [1, 0.5, 0.25, 0.8]),
    getFrequencyMax: () => frequencyMax,
    setFrequencyMax: (value) => {
      frequencyMax = value
    },
    getBufferSampleRate: () => options.bufferSampleRate,
    getOptionsSampleRate: () => options.optionsSampleRate,
    getHasLabels: () => options.hasLabels ?? false,
    loadLabels,
    getWavesurfer: () => ({
      getWidth: () => options.wavesurferWidth ?? 100,
      getScroll: () => scrollLeft,
      on: (_event, cb) => {
        scrollListeners.push(cb)
        return unsubscribeScroll
      },
    }),
    raf: (fn) => {
      rafQueue.push(fn)
      return jest.fn()
    },
    markDrawVersion,
    emitReady,
  }

  return {
    renderer: createSpectrogramCanvasRenderer(deps),
    wrapper,
    canvasContainer,
    contexts,
    loadLabels,
    markDrawVersion,
    emitReady,
    unsubscribeScroll,
    getFrequencyMax: () => frequencyMax,
    setScrollLeft: (value: number) => {
      scrollLeft = value
    },
    triggerScroll: () => {
      scrollListeners.forEach((cb) => cb())
    },
    flushRaf: () => {
      while (rafQueue.length > 0) {
        rafQueue.shift()?.()
      }
    },
    restore: () => createElementSpy.mockRestore(),
  }
}

describe('createSpectrogramCanvasRenderer', () => {
  const origImageData = globalThis.ImageData
  const origCreateImageBitmap = globalThis.createImageBitmap
  const origDevicePixelRatio = window.devicePixelRatio

  beforeEach(() => {
    ;(globalThis as unknown as { ImageData: unknown }).ImageData = function (w: number, h: number) {
      return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }
    }
    ;(globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = jest.fn(async () => ({
      close: jest.fn(),
    }))
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1 })
  })

  afterEach(() => {
    ;(globalThis as unknown as { ImageData: unknown }).ImageData = origImageData
    ;(globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = origCreateImageBitmap
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: origDevicePixelRatio })
  })

  it('clears canvases and skips ready on empty input or zero dimensions', () => {
    const env = setupRenderer({ width: 0 })
    try {
      env.renderer.drawSpectrogram([])
      expect(env.markDrawVersion).toHaveBeenCalledTimes(1)
      expect(env.emitReady).not.toHaveBeenCalled()

      env.renderer.drawSpectrogram([[new Uint8Array(0)]])
      expect(env.markDrawVersion).toHaveBeenCalledTimes(2)
      expect(env.emitReady).not.toHaveBeenCalled()

      // Non-empty data with zero width exits before creating canvases
      env.renderer.drawSpectrogram([[new Uint8Array([1, 2]), new Uint8Array([3, 4])]])
      expect(env.wrapper.style.height).toBe('50px')
      expect(env.renderer.getCanvases()).toHaveLength(0)
      expect(env.emitReady).not.toHaveBeenCalled()
    } finally {
      env.restore()
    }
  })

  it('handles flat [frame][bin] input, HiDPI scaling, labels, beforeReady ordering, and bitmap cleanup', async () => {
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 })
    const closeSpy = jest.fn()
    ;(globalThis.createImageBitmap as jest.Mock).mockResolvedValueOnce({ close: closeSpy })

    const env = setupRenderer({
      width: 2,
      wavesurferWidth: 200,
      optionsSampleRate: 8000,
      frequencyMax: 6000, // > Nyquist (4000), triggers background fill
      hasLabels: true,
    })
    const events: string[] = []
    env.emitReady.mockImplementation(() => events.push('ready'))

    try {
      const flatInput = [new Uint8Array([10, 20]), new Uint8Array([30, 40])]
      env.renderer.drawSpectrogram(flatInput, () => events.push('beforeReady'))

      expect(events).toEqual(['beforeReady', 'ready'])
      expect(env.loadLabels).toHaveBeenCalledWith(1)
      expect(env.renderer.getCachedResampledData()).toBeNull()
      expect(env.contexts[0].scale).toHaveBeenCalledWith(2, 2)
      expect(env.contexts[0].fillRect).toHaveBeenCalledWith(0, 0, 2, 50)

      await Promise.resolve()
      await Promise.resolve()
      expect(env.contexts[0].drawImage).toHaveBeenCalled()
      expect(closeSpy).toHaveBeenCalledTimes(1)
    } finally {
      env.restore()
    }
  })

  it('caches resampled data by width, skips drawImage when detached, and handles bitmap errors', async () => {
    let resolveBitmap!: (bmp: ImageBitmap) => void
    const pendingBitmap = new Promise<ImageBitmap>((res) => {
      resolveBitmap = res
    })
    ;(globalThis.createImageBitmap as jest.Mock)
      .mockReturnValueOnce(pendingBitmap)
      .mockRejectedValueOnce(new Error('bitmap failed'))

    const env = setupRenderer({
      width: 10,
      wavesurferWidth: 100,
      bufferSampleRate: 8000,
    })

    try {
      const data = [[new Uint8Array([1, 2]), new Uint8Array([3, 4])]]
      env.renderer.drawSpectrogram(data)
      const firstResampled = env.renderer.getCachedResampledData()
      expect(firstResampled).not.toBeNull()
      expect(env.getFrequencyMax()).toBe(4000)

      // Detach canvas before bitmap resolves; bitmap lacks .close()
      env.renderer.clearCanvases()
      resolveBitmap({} as ImageBitmap)
      await Promise.resolve()
      await Promise.resolve()
      expect(env.contexts[0].drawImage).not.toHaveBeenCalled()

      // Second draw at same width reuses cachedResampledData; rejected bitmap is swallowed
      env.renderer.drawSpectrogram(data)
      expect(env.renderer.getCachedResampledData()).toBe(firstResampled)
      await Promise.resolve()
      await Promise.resolve()

      env.renderer.clearResampledCache()
      expect(env.renderer.getCachedResampledData()).toBeNull()
    } finally {
      env.restore()
    }
  })

  it('bounds the work on entering a large resampled page and releases the old full-width cache', () => {
    const options = { width: 800, wavesurferWidth: 800, maxCanvasWidth: 30000, bufferSampleRate: 8000 }
    const env = setupRenderer(options)
    try {
      const frames = [new Uint8Array([1, 2]), new Uint8Array([3, 4])]
      env.renderer.drawSpectrogram([frames])
      expect(env.renderer.getCachedResampledData()).not.toBeNull()

      options.width = 120000
      env.renderer.drawSpectrogram([frames])
      expect(env.renderer.getCachedResampledData()).toBeNull()
      expect(env.renderer.getCanvases().map((canvas) => canvas.width)).toEqual([2048])
    } finally {
      env.restore()
    }
  })

  it('resamples only the requested pages, including the short last page', () => {
    const env = setupRenderer({ width: 147, wavesurferWidth: 6, maxCanvasWidth: 10, bufferSampleRate: 8000 })
    try {
      const frames = Array.from({ length: 7 }, (_, i) => new Uint8Array([i, i + 1]))
      const lastFrame = jest.fn(() => new Uint8Array([6, 7]))
      Object.defineProperty(frames, 6, { get: lastFrame })
      env.renderer.drawSpectrogram([frames])
      expect(lastFrame).not.toHaveBeenCalled()
      expect(env.renderer.getCachedResampledData()).toBeNull()
      // Rounding up (10 / 147) * 147 used to squeeze 11 columns into 10 pixels.
      expect(globalThis.createImageBitmap).toHaveBeenLastCalledWith(expect.anything(), 0, 0, 10, 2)

      env.setScrollLeft(141)
      env.triggerScroll()
      env.flushRaf()
      expect(lastFrame).toHaveBeenCalled()
      expect(globalThis.createImageBitmap).toHaveBeenLastCalledWith(expect.anything(), 0, 0, 7, 2)
    } finally {
      env.restore()
    }
  })

  it('virtualizes paginated canvases on scroll, evicts excess pages, and unsubscribes on clear', () => {
    const env = setupRenderer({
      width: 50,
      wavesurferWidth: 10,
      maxCanvasWidth: 10,
      maxNodes: 2,
      bufferSampleRate: 8000,
    })

    try {
      const frames = Array.from({ length: 50 }, () => new Uint8Array([1, 2]))
      env.renderer.drawSpectrogram([frames])

      // scroll=0, width=10, buffer=5 -> first=0, last=1 -> 2 canvases
      expect(env.renderer.getCanvases()).toHaveLength(2)

      // Duplicate scroll events before raf flushes schedule only once
      env.setScrollLeft(30)
      env.triggerScroll()
      env.triggerScroll()
      env.flushRaf()

      // scroll=30, buffer=5 -> first=2, last=4; total would be 5 > maxNodes (2), so 0 and 1 are evicted
      expect(env.renderer.getCanvases()).toHaveLength(3)

      // Schedule another raf and clear before it flushes
      env.triggerScroll()
      env.renderer.clearCanvases()
      expect(env.unsubscribeScroll).toHaveBeenCalledTimes(1)
      expect(env.renderer.getCanvases()).toHaveLength(0)
    } finally {
      env.restore()
    }
  })

  it('skips drawing when canvas 2d context is unavailable', () => {
    const env = setupRenderer({
      width: 4,
      wavesurferWidth: 100,
      nullContext: true,
      bufferSampleRate: 8000,
    })

    try {
      const data = [[new Uint8Array([1, 2]), new Uint8Array([3, 4])]]
      env.renderer.drawSpectrogram(data)
      expect(env.renderer.getCanvases()).toHaveLength(1)
      expect(globalThis.createImageBitmap).not.toHaveBeenCalled()
    } finally {
      env.restore()
    }
  })

  it('ends the data at its own frequency when frequencyMax is above it and frequencyMin above 0', async () => {
    const env = setupRenderer({ bufferSampleRate: 8000, frequencyMax: 6000, settings: { frequencyMin: 2000 } })
    document.body.appendChild(env.wrapper)

    try {
      env.renderer.drawSpectrogram([[new Uint8Array(64), new Uint8Array(64)]])
      await Promise.resolve()
      await Promise.resolve()

      // 4000 Hz is halfway between 2000 and 6000 Hz
      expect(env.contexts[0].drawImage).toHaveBeenCalledWith(expect.anything(), 0, 25, 100, 25)
    } finally {
      env.restore()
      env.wrapper.remove()
    }
  })
})
