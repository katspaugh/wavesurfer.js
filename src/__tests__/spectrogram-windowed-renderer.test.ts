import {
  createSpectrogramWindowedRenderer,
  type SpectrogramWindowedRendererDeps,
} from '../spectrogram-windowed-renderer.js'
import { type SegmentManager } from '../spectrogram-windowing.js'

function makeAudioBuffer(numberOfChannels = 2): AudioBuffer {
  return {
    numberOfChannels,
    sampleRate: 8000,
    length: 8000,
    duration: 1,
  } as unknown as AudioBuffer
}

function setupWindowedRenderer(
  options: {
    segmentManager?: SegmentManager | null
    height?: number
    splitChannels?: boolean
    hasLabels?: boolean
    pxPerSec?: number
  } = {},
) {
  const wrapper = document.createElement('div')
  let pxPerSec = options.pxPerSec ?? 100
  const timers: Array<{ fn: () => void; ms: number; cancel: jest.Mock }> = []

  const defaultManager = {
    segments: new Map(),
    renderVisibleWindow: jest.fn().mockResolvedValue(undefined),
    updateVisibleSegmentQuality: jest.fn().mockResolvedValue(undefined),
    updateSegmentPositions: jest.fn().mockReturnValue(false),
    reset: jest.fn(),
  } as unknown as SegmentManager

  const segmentManager = options.segmentManager === undefined ? defaultManager : options.segmentManager
  const loadLabels = jest.fn()
  const onAudioBuffer = jest.fn()
  const onError = jest.fn()
  const emitReady = jest.fn()

  const deps: SpectrogramWindowedRendererDeps = {
    segmentManager,
    wrapper,
    getHeight: () => options.height ?? 100,
    getSplitChannels: () => options.splitChannels ?? false,
    getHasLabels: () => options.hasLabels ?? false,
    loadLabels,
    getWindowedPixelsPerSecond: () => pxPerSec,
    onAudioBuffer,
    setTimer: (fn, ms) => {
      const cancel = jest.fn()
      timers.push({ fn, ms, cancel })
      return cancel
    },
    onError,
    emitReady,
  }

  return {
    renderer: createSpectrogramWindowedRenderer(deps),
    wrapper,
    segmentManager,
    timers,
    loadLabels,
    onAudioBuffer,
    onError,
    emitReady,
    setPxPerSec: (value: number) => {
      pxPerSec = value
    },
  }
}

describe('createSpectrogramWindowedRenderer', () => {
  it('renders once for a run of scheduleWindowedRender calls and forwards rejections to onError', async () => {
    const err = new Error('render failed')
    const env = setupWindowedRenderer()
    ;(env.segmentManager!.renderVisibleWindow as jest.Mock).mockRejectedValueOnce(err)

    env.renderer.scheduleWindowedRender()
    env.renderer.scheduleWindowedRender()

    // Not put off by the second call: playback on a 120 Hz display makes one every 8 ms
    expect(env.timers).toHaveLength(1)
    expect(env.timers[0].ms).toBe(16)
    expect(env.timers[0].cancel).not.toHaveBeenCalled()

    env.timers[0].fn()
    await Promise.resolve()
    await Promise.resolve()
    expect(env.segmentManager!.renderVisibleWindow).toHaveBeenCalledTimes(1)
    expect(env.onError).toHaveBeenCalledWith(err)

    env.renderer.scheduleWindowedRender()
    expect(env.timers).toHaveLength(2)
  })

  it('debounces scheduleQualityUpdate and forwards rejections to onError', async () => {
    const err = new Error('quality failed')
    const env = setupWindowedRenderer()
    ;(env.segmentManager!.updateVisibleSegmentQuality as jest.Mock).mockRejectedValueOnce(err)

    env.renderer.scheduleQualityUpdate()
    env.renderer.scheduleQualityUpdate()

    expect(env.timers).toHaveLength(2)
    expect(env.timers[0].ms).toBe(500)
    expect(env.timers[0].cancel).toHaveBeenCalledTimes(1)

    env.timers[1].fn()
    await Promise.resolve()
    await Promise.resolve()
    expect(env.segmentManager!.updateVisibleSegmentQuality).toHaveBeenCalledTimes(1)
    expect(env.onError).toHaveBeenCalledWith(err)
  })

  it('handles null segmentManager safely across render, quality, redraw, and start', () => {
    const env = setupWindowedRenderer({ segmentManager: null, hasLabels: false })

    env.renderer.startWindowedRender(makeAudioBuffer(2))
    env.renderer.scheduleQualityUpdate()
    env.renderer.handleWindowedRedraw()

    env.timers.forEach((t) => t.fn())
    expect(env.wrapper.style.height).toBe('100px')
    expect(env.loadLabels).not.toHaveBeenCalled()
    expect(env.emitReady).toHaveBeenCalledTimes(1)
  })

  it('updates segment positions and schedules quality refresh only when zoom changed with segments', () => {
    const env = setupWindowedRenderer({ pxPerSec: 100 })
    const segments = env.segmentManager!.segments as unknown as Map<string, unknown>

    // No segments yet -> skips updateSegmentPositions
    env.renderer.handleWindowedRedraw()
    expect(env.segmentManager!.updateSegmentPositions).not.toHaveBeenCalled()
    expect(env.timers.map((t) => t.ms)).toEqual([16])

    // Same pxPerSec with segments -> skips updateSegmentPositions
    segments.set('0', {})
    env.renderer.handleWindowedRedraw()
    expect(env.segmentManager!.updateSegmentPositions).not.toHaveBeenCalled()
    expect(env.timers.map((t) => t.ms)).toEqual([16])

    // Zoom changed, updateSegmentPositions returns false -> no 500ms timer
    env.setPxPerSec(150)
    ;(env.segmentManager!.updateSegmentPositions as jest.Mock).mockReturnValueOnce(false)
    env.renderer.handleWindowedRedraw()
    expect(env.segmentManager!.updateSegmentPositions).toHaveBeenCalledWith(100, 150)
    expect(env.timers.map((t) => t.ms)).toEqual([16])

    // Zoom changed, updateSegmentPositions returns true -> schedules 500ms quality update
    env.setPxPerSec(200)
    ;(env.segmentManager!.updateSegmentPositions as jest.Mock).mockReturnValueOnce(true)
    env.renderer.handleWindowedRedraw()
    expect(env.segmentManager!.updateSegmentPositions).toHaveBeenCalledWith(150, 200)
    expect(env.timers.map((t) => t.ms)).toEqual([16, 500])
  })

  it('initializes height, resets segments, draws labels when enabled, and emits ready on startWindowedRender', () => {
    const env = setupWindowedRenderer({ height: 80, splitChannels: true, hasLabels: true })
    const buffer = makeAudioBuffer(2)

    env.renderer.startWindowedRender(buffer)

    expect(env.onAudioBuffer).toHaveBeenCalledWith(buffer)
    expect(env.wrapper.style.height).toBe('160px')
    expect(env.segmentManager!.reset).toHaveBeenCalledTimes(1)
    expect(env.loadLabels).toHaveBeenCalledWith(2)
    expect(env.timers).toHaveLength(1)
    expect(env.timers[0].ms).toBe(16)
    expect(env.emitReady).toHaveBeenCalledTimes(1)
  })
})
