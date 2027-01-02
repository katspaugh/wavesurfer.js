jest.mock('../renderer.js', () => {
  // Real signals from the reactive store so initRendererEvents() can wire the
  // bridge against this mock, and tests can drive the signals directly.
  const { signal } = jest.requireActual('../reactive/store.js')
  let lastInstance: any
  class Renderer {
    options: any
    wrapper = document.createElement('div')
    renderProgress = jest.fn()
    clickSignal = signal(null)
    dblclickSignal = signal(null)
    dragEventsSignal = signal(null)
    renderEpoch = signal(0)
    renderedEpoch = signal(0)
    resizeEpoch = signal(0)
    scrollSignals = { percentages: signal({ startX: 0, endX: 0 }), bounds: signal({ left: 0, right: 0 }) }
    getScrollSignals = jest.fn(() => this.scrollSignals)
    setOptions = jest.fn()
    setAudioData = jest.fn()
    getWrapper = jest.fn(() => this.wrapper)
    getWidth = jest.fn(() => 100)
    getScroll = jest.fn(() => 0)
    setScroll = jest.fn()
    setScrollPercentage = jest.fn()
    render = jest.fn()
    zoom = jest.fn()
    exportImage = jest.fn(() => [])
    destroy = jest.fn()
    constructor(options: any) {
      this.options = options
      lastInstance = this
    }
  }
  return { __esModule: true, default: Renderer, getLastInstance: () => lastInstance }
})

jest.mock('../frame-scheduler.js', () => {
  let lastInstance: any
  class FrameScheduler {
    start = jest.fn()
    stop = jest.fn()
    constructor(scope: any) {
      lastInstance = this
      // Mirror the real FrameScheduler's contract: stop() runs when the
      // owning scope is disposed, so wavesurfer.destroy() (which disposes
      // this.scope) exercises the same teardown path here.
      scope.add(() => this.stop())
    }
  }
  return { __esModule: true, FrameScheduler, getLastInstance: () => lastInstance }
})

jest.mock('../decoder.js', () => {
  const createBuffer = jest.fn((data: any[], duration: number) => ({
    duration,
    numberOfChannels: data.length,
    getChannelData: (i: number) => Float32Array.from(data[i] as number[]),
  }))
  return { __esModule: true, default: { decode: jest.fn(), createBuffer } }
})
import WaveSurfer from '../wavesurfer.js'
import { BasePlugin } from '../base-plugin.js'
import { batch } from '../reactive/store.js'
import * as RendererModule from '../renderer.js'
import * as FrameSchedulerModule from '../frame-scheduler.js'
const getRenderer = (RendererModule as any).getLastInstance as () => any
const getFrameScheduler = (FrameSchedulerModule as any).getLastInstance as () => any

const createMedia = () => {
  const media = document.createElement('audio') as HTMLMediaElement & { play: jest.Mock; pause: jest.Mock }
  media.play = jest.fn().mockResolvedValue(undefined)
  media.pause = jest.fn()
  Object.defineProperty(media, 'duration', { configurable: true, value: 100, writable: true })
  return media
}

const createWs = (opts: any = {}) => {
  const container = document.createElement('div')
  return WaveSurfer.create({ container, media: createMedia(), ...opts })
}

afterEach(() => {
  jest.clearAllMocks()
})

describe('WaveSurfer public methods', () => {
  test('create returns instance', () => {
    const ws = createWs()
    expect(ws).toBeInstanceOf(WaveSurfer)
  })

  test('create uses the defaults for options that are undefined', () => {
    const { options } = createWs({ interact: undefined, autoScroll: undefined, minPxPerSec: undefined, cursorWidth: 0 })
    expect(options).toMatchObject({ interact: true, autoScroll: true, minPxPerSec: 0, cursorWidth: 0 })
  })

  test('setOptions merges options and updates renderer', () => {
    const ws = createWs()
    ws.setOptions({ height: 200, audioRate: 2, mediaControls: true })
    const renderer = getRenderer()
    expect(ws.options.height).toBe(200)
    expect(renderer.setOptions).toHaveBeenCalledWith(ws.options)
    expect(ws.getPlaybackRate()).toBe(2)
    expect(ws.getMediaElement()!.controls).toBe(true)
  })

  test('setOptions({ duration }) before any audio is decoded stores the option without throwing', () => {
    const ws = createWs()
    expect(() => ws.setOptions({ duration: 5 })).not.toThrow()
    expect(ws.options.duration).toBe(5)
    expect(ws.getDecodedData()).toBeNull()
    expect(getRenderer().setOptions).toHaveBeenCalledWith(ws.options)
  })

  test('setOptions({ duration }) keeps all channels at full resolution and applies the new duration', () => {
    const ws = createWs()
    const length = 10_000
    const channels = [0, 1, 2].map((c) => Float32Array.from({ length }, (_, i) => Math.sin(i / (c + 1)) / 2))
    ;(ws as any).decodedData = {
      duration: 2,
      numberOfChannels: channels.length,
      getChannelData: (i: number) => channels[i],
    }
    const media = ws.getMediaElement()!
    Object.defineProperty(media, 'duration', { configurable: true, value: Infinity })

    ws.setOptions({ duration: 5 })

    const decoded = ws.getDecodedData()!
    expect(decoded.numberOfChannels).toBe(3)
    for (let i = 0; i < channels.length; i++) {
      expect(decoded.getChannelData(i)).toHaveLength(length)
      expect(Array.from(decoded.getChannelData(i))).toEqual(Array.from(channels[i]))
    }
    expect(decoded.duration).toBe(5)
    expect(ws.getDuration()).toBe(5)
  })

  test('setOptions({ peaks }) draws the new peaks with the current duration', () => {
    const ws = createWs()
    // Nothing to replace before the audio is decoded
    ws.setOptions({ peaks: [[0, 1]] })
    expect(ws.getDecodedData()).toBeNull()
    expect(getRenderer().setAudioData).not.toHaveBeenCalled()

    ws.setOptions({ peaks: [[0, 1]], duration: 100 })
    ws.setOptions({ peaks: [[0.5, 0.25, 1]] })

    const decoded = ws.getDecodedData()!
    expect(Array.from(decoded.getChannelData(0))).toEqual([0.5, 0.25, 1])
    expect(decoded.duration).toBe(100)
    expect(getRenderer().setAudioData).toHaveBeenLastCalledWith(decoded)
  })

  test('registerPlugin adds and removes plugin', () => {
    const ws = createWs()
    class TestPlugin extends BasePlugin<{ destroy: [] }, {}> {}
    const plugin = new TestPlugin({})
    ws.registerPlugin(plugin)
    expect(ws.getActivePlugins()).toContain(plugin)
    plugin.destroy()
    expect(ws.getActivePlugins()).not.toContain(plugin)
  })

  test('unregisterPlugin destroys the plugin, removes it from getActivePlugins(), and cleans up its scope entry', () => {
    const ws = createWs()
    class TestPlugin extends BasePlugin<{ destroy: [] }, {}> {}
    const plugin = new TestPlugin({})
    const onDestroy = jest.fn()
    plugin.on('destroy', onDestroy)

    const disposersBefore = (ws as any).scope.disposers.length
    ws.registerPlugin(plugin)
    // registerPlugin() adds exactly one disposer to ws.scope (the plugin's 'destroy' unsubscribe,
    // registered so scope disposal alone - without an explicit unregisterPlugin/plugin.destroy()
    // call - can't leak the listener).
    expect((ws as any).scope.disposers.length).toBe(disposersBefore + 1)

    ws.unregisterPlugin(plugin)

    expect(onDestroy).toHaveBeenCalledTimes(1) // unregisterPlugin() actually calls plugin.destroy()
    expect(ws.getActivePlugins()).not.toContain(plugin)
    // The disposer registerPlugin() added is gone too, not merely inert - unregisterPlugin()
    // doesn't leave a dangling entry in ws.scope for a plugin it already tore down itself.
    expect((ws as any).scope.disposers.length).toBe(disposersBefore)
  })

  test('registerPlugin after ws.destroy() throws (terminal destroy)', () => {
    const ws = createWs()
    class TestPlugin extends BasePlugin<{ destroy: [] }, {}> {}

    const pluginBeforeDestroy = new TestPlugin({})
    ws.registerPlugin(pluginBeforeDestroy)
    expect(ws.getActivePlugins()).toContain(pluginBeforeDestroy)

    ws.destroy()

    // destroy() destroys every plugin registered before it ran (this.plugins.forEach((p) =>
    // p.destroy())), which in turn fires each plugin's registerPlugin()-installed 'destroy'
    // listener and drops it from the plugins array.
    expect(ws.getActivePlugins()).not.toContain(pluginBeforeDestroy)

    // Terminal destroy: registering a plugin on a dead instance would silently
    // never receive events, so it throws instead.
    const pluginAfterDestroy = new TestPlugin({})
    expect(() => ws.registerPlugin(pluginAfterDestroy)).toThrow(/destroyed/)
    expect(ws.getActivePlugins()).not.toContain(pluginAfterDestroy)
  })

  test('wrapper and scroll helpers call renderer', () => {
    const ws = createWs()
    const renderer = getRenderer()
    ws.getWrapper()
    expect(renderer.getWrapper).toHaveBeenCalled()
    ws.getWidth()
    expect(renderer.getWidth).toHaveBeenCalled()
    ws.getScroll()
    expect(renderer.getScroll).toHaveBeenCalled()
    ws.setScroll(42)
    expect(renderer.setScroll).toHaveBeenCalledWith(42)
    jest.spyOn(ws, 'getDuration').mockReturnValue(10)
    ws.setScrollTime(5)
    expect(renderer.setScrollPercentage).toHaveBeenCalledWith(0.5)
  })

  test('load and loadBlob call loadAudio', async () => {
    const ws = createWs()
    const spy = jest.spyOn(ws as any, 'loadAudio').mockResolvedValue(undefined)
    await ws.load('url')
    expect(spy).toHaveBeenCalledWith('url', undefined, undefined, undefined)
    const blob = new Blob([])
    await ws.loadBlob(blob)
    expect(spy).toHaveBeenCalledWith('', blob, undefined, undefined)
  })

  test('load moves the cursor back to the start with the new track', async () => {
    const ws = createWs()
    await ws.load('a.mp3', [[0, 1]], 100)
    ws.setTime(50)
    expect(getRenderer().renderProgress).toHaveBeenLastCalledWith(0.5, false)

    await ws.load('b.mp3', [[0, 1]], 100)
    expect(getRenderer().renderProgress).toHaveBeenLastCalledWith(0)
  })

  test('load moves the cursor back to the start when another load replaces it before it is drawn', async () => {
    const ws = createWs()
    await ws.load('a.mp3', [[0, 1]], 100)
    ws.setTime(50)

    const replaced = ws.load('b.mp3', [[0, 1]], 100)
    await ws.load('c.mp3', [[0, 1]], 100)
    await expect(replaced).rejects.toMatchObject({ name: 'AbortError' })
    expect(getRenderer().renderProgress).toHaveBeenLastCalledWith(0)
  })

  test('load does not render the progress, which can scroll, when the position has not changed', async () => {
    const ws = createWs()
    await ws.load('a.mp3', [[0, 1]], 100)
    await ws.load('b.mp3', [[0, 1]], 100)
    expect(getRenderer().renderProgress).not.toHaveBeenCalled()
  })

  test('zoom requires decoded data', () => {
    const ws = createWs()
    expect(() => ws.zoom(10)).toThrow()
    ;(ws as any).decodedData = { duration: 1 }
    ws.zoom(10)
    expect(getRenderer().zoom).toHaveBeenCalledWith(10)
  })

  test('getDecodedData returns buffer', () => {
    const ws = createWs()
    ;(ws as any).decodedData = 123 as any
    expect(ws.getDecodedData()).toBe(123)
  })

  test('exportPeaks reads data from buffer', () => {
    const ws = createWs()
    ;(ws as any).decodedData = {
      numberOfChannels: 1,
      getChannelData: () => new Float32Array([0, 1, -1]),
      duration: 3,
    }
    const peaks = ws.exportPeaks({ maxLength: 3, precision: 100 })
    expect(peaks[0]).toEqual([0, 1, -1])
  })

  test('exportPeaks scans fractional windows without copying the samples', () => {
    const ws = createWs()
    const channel = new Float32Array([0.25, -0.875, 0.875, 0.5, 0.125])
    const slice = jest.spyOn(channel, 'slice')
    ;(ws as any).decodedData = { numberOfChannels: 1, getChannelData: () => channel }

    // The first two windows overlap at -0.875. It wins the tie with +0.875 in the second.
    expect(ws.exportPeaks({ maxLength: 3 })).toEqual([[-0.875, -0.875, 0.5]])
    expect(slice).not.toHaveBeenCalled()
  })

  test('getDuration falls back to decoded data', () => {
    const ws = createWs()
    const media = ws.getMediaElement()!
    Object.defineProperty(media, 'duration', { configurable: true, value: Infinity })
    ;(ws as any).decodedData = { duration: 2 }
    expect(ws.getDuration()).toBe(2)
  })

  test('toggleInteraction sets option', () => {
    const ws = createWs()
    ws.toggleInteraction(false)
    expect(ws.options.interact).toBe(false)
  })

  test('setTime updates progress and emits event', () => {
    const ws = createWs()
    const spy = jest.fn()
    ws.on('timeupdate', spy)
    ws.setTime(1)
    expect(spy).toHaveBeenCalledWith(1)
    expect(getRenderer().renderProgress).toHaveBeenCalled()
  })

  test('setTime past the end is limited by the decoded duration when the media has none', () => {
    const ws = createWs()
    Object.defineProperty(ws.getMediaElement()!, 'duration', { configurable: true, value: NaN })
    ;(ws as any).decodedData = { duration: 10 }
    const onTimeUpdate = jest.fn()
    ws.on('timeupdate', onTimeUpdate)
    ws.setTime(30)

    expect(ws.getCurrentTime()).toBe(10)
    expect(onTimeUpdate).toHaveBeenLastCalledWith(10)
    expect(getRenderer().renderProgress).toHaveBeenLastCalledWith(1, false)
  })

  test('setTime keeps a time that is set before the duration is known', () => {
    const ws = createWs()
    Object.defineProperty(ws.getMediaElement()!, 'duration', { configurable: true, value: NaN })
    ws.setTime(30)

    expect(ws.getCurrentTime()).toBe(30)
  })

  test('seekTo calculates correct time', () => {
    const ws = createWs()
    jest.spyOn(ws, 'getDuration').mockReturnValue(10)
    const setTimeSpy = jest.spyOn(ws, 'setTime')
    ws.seekTo(0.5)
    expect(setTimeSpy).toHaveBeenCalledWith(5)
  })

  test('play sets start and end', async () => {
    const ws = createWs()
    Object.defineProperty(ws.getMediaElement()!, 'paused', { configurable: true, value: false })
    await ws.play(2, 4)
    expect(ws.getCurrentTime()).toBe(2)
    expect((ws as any).stopAtPosition).toBe(4)
  })

  test('pauses and clamps time to the exact stop position when playback overshoots it', async () => {
    const ws = createWs()
    const media = ws.getMediaElement()!
    Object.defineProperty(media, 'paused', { configurable: true, value: false })
    await ws.play(1, 2)

    // Simulate the clock overshooting the stop position between scheduler ticks.
    // ws.play() resolves media.play() (mocked) but jsdom never dispatches a real
    // 'play' event, so the scheduler is never actually started here -- invoke
    // the tick body (a private field on the instance) directly instead.
    media.currentTime = 2.013
    ;(ws as any).onTick()

    expect(media.pause).toHaveBeenCalled()
    expect(ws.getCurrentTime()).toBe(2)
  })

  test('playPause toggles play and pause', async () => {
    const ws = createWs()
    const media = ws.getMediaElement()!
    await ws.playPause()
    expect(media.play).toHaveBeenCalled()
    Object.defineProperty(media, 'paused', { configurable: true, value: false })
    await ws.playPause()
    expect(media.pause).toHaveBeenCalled()
  })

  test('stop resets time', () => {
    const ws = createWs()
    ws.setTime(5)
    ws.stop()
    expect(ws.getCurrentTime()).toBe(0)
  })

  test('skip and empty', () => {
    const ws = createWs()
    ws.getMediaElement()!.currentTime = 1
    const spy = jest.spyOn(ws, 'setTime')
    ws.skip(2)
    expect(spy).toHaveBeenCalledWith(3)
    const loadSpy = jest.spyOn(ws, 'load').mockResolvedValue(undefined)
    ws.empty()
    expect(loadSpy).toHaveBeenCalledWith('', [[0]], 0.001)
  })

  test('setTime reports the clamped position to the cursor and timeupdate', () => {
    const media = createMedia()
    Object.defineProperty(media, 'readyState', { configurable: true, value: 4 })
    const ws = createWs({ media })
    const onTime = jest.fn()
    ws.on('timeupdate', onTime)

    ws.setTime(2)
    ws.skip(-5)
    expect(onTime).toHaveBeenLastCalledWith(0)
    expect(getRenderer().renderProgress).toHaveBeenLastCalledWith(0, false)

    ws.seekTo(1.5)
    expect(onTime).toHaveBeenLastCalledWith(100)
    expect(getRenderer().renderProgress).toHaveBeenLastCalledWith(1, false)
  })

  test('setMediaElement reinitializes events', () => {
    const ws = createWs()
    const unsub = jest.spyOn(ws as any, 'unsubscribePlayerEvents')
    const init = jest.spyOn(ws as any, 'initPlayerEvents')
    const el = createMedia()
    ws.setMediaElement(el)
    expect(unsub).toHaveBeenCalled()
    expect(init).toHaveBeenCalled()
    expect(ws.getMediaElement()).toBe(el)
  })

  test('setMediaElement stops the progress updates of the media it replaces', () => {
    const media = createMedia()
    const ws = createWs({ media })
    const scheduler = getFrameScheduler()
    media.dispatchEvent(new Event('play'))
    expect(scheduler.start).toHaveBeenCalledTimes(1)

    // The same media goes on playing
    ws.setMediaElement(media)
    expect(scheduler.stop).not.toHaveBeenCalled()

    ws.setMediaElement(createMedia())
    expect(scheduler.stop).toHaveBeenCalledTimes(1)
  })

  test('setMediaElement drops the play(start, end) stop of the media it replaces', async () => {
    const media = createMedia()
    Object.defineProperty(media, 'paused', { configurable: true, value: false })
    const ws = createWs({ media })
    await ws.play(0, 5)

    const next = createMedia()
    Object.defineProperty(next, 'paused', { configurable: true, value: false })
    ws.setMediaElement(next)
    next.currentTime = 10
    next.dispatchEvent(new Event('timeupdate'))
    expect(next.pause).not.toHaveBeenCalled()
  })

  test('setMediaElement drops the stop of a play(start, end) that is still pending', async () => {
    const media = createMedia()
    const ws = createWs({ media })
    const playing = ws.play(0, 5)

    const next = createMedia()
    Object.defineProperty(next, 'paused', { configurable: true, value: false })
    ws.setMediaElement(next)
    await playing
    next.currentTime = 10
    next.dispatchEvent(new Event('timeupdate'))
    expect(next.pause).not.toHaveBeenCalled()
  })

  test('exportImage uses renderer', async () => {
    const ws = createWs()
    await ws.exportImage('image/png', 1, 'dataURL')
    expect(getRenderer().exportImage).toHaveBeenCalled()
  })

  test('destroy cleans up renderer and stops the frame scheduler via scope disposal', () => {
    const ws = createWs()
    const scheduler = getFrameScheduler()
    ws.destroy()
    expect(getRenderer().destroy).toHaveBeenCalled()
    expect(scheduler.stop).toHaveBeenCalled()
  })

  test('destroy does not recreate the frame scheduler (terminal destroy)', () => {
    const ws = createWs()
    const schedulerBeforeDestroy = getFrameScheduler()
    ws.destroy()
    // Terminal destroy: the scheduler is stopped via scope disposal and NOT
    // replaced -- nothing can restart ticking on a dead instance.
    expect(getFrameScheduler()).toBe(schedulerBeforeDestroy)
    expect(schedulerBeforeDestroy.stop).toHaveBeenCalled()
  })

  test('does not emit pause or timeupdate during construction', async () => {
    // Record every event emitted (not just pause/timeupdate observed via a listener
    // attached after construction) so a synchronous emit during the constructor -
    // before any test code can call ws.on() - is actually caught.
    const emittedDuringConstruction: string[] = []
    const originalEmit = (WaveSurfer.prototype as any).emit
    ;(WaveSurfer.prototype as any).emit = function (this: WaveSurfer, event: string, ...args: unknown[]) {
      emittedDuringConstruction.push(event)
      return originalEmit.call(this, event, ...args)
    }

    let ws!: WaveSurfer
    try {
      ws = createWs()
      await Promise.resolve() // let the constructor's deferred init run
    } finally {
      ;(WaveSurfer.prototype as any).emit = originalEmit
    }

    expect(emittedDuringConstruction).not.toContain('pause')
    expect(emittedDuringConstruction).not.toContain('timeupdate')
    ws.destroy()
  })

  test('emits play exactly once per media play event', () => {
    const ws = createWs()
    const onPlay = jest.fn()
    ws.on('play', onPlay)
    ws.getMediaElement()!.dispatchEvent(new Event('play'))
    expect(onPlay).toHaveBeenCalledTimes(1)
    ws.destroy()
  })

  test('emits pause exactly once per media pause event', () => {
    const ws = createWs()
    const onPause = jest.fn()
    ws.on('pause', onPause)
    ws.getMediaElement()!.dispatchEvent(new Event('pause'))
    expect(onPause).toHaveBeenCalledTimes(1)
    ws.destroy()
  })

  test('emits seeking exactly once per media seeking event', () => {
    const ws = createWs()
    const onSeeking = jest.fn()
    ws.on('seeking', onSeeking)
    ws.getMediaElement()!.dispatchEvent(new Event('seeking'))
    expect(onSeeking).toHaveBeenCalledTimes(1)
    ws.destroy()
  })

  test('emits finish exactly once per media ended event', () => {
    const ws = createWs()
    const onFinish = jest.fn()
    ws.on('finish', onFinish)
    ws.getMediaElement()!.dispatchEvent(new Event('ended'))
    expect(onFinish).toHaveBeenCalledTimes(1)
    ws.destroy()
  })

  test('emits timeupdate exactly once per media timeupdate event while paused', () => {
    // audioprocess is only driven by the 16ms timer during playback (see
    // initTimerEvents in wavesurfer.ts) - simulating a timer tick isn't worth it for
    // a doubled-emission regression test, so this only covers the imperative
    // onMediaEvent('timeupdate', ...) -> emit('timeupdate') path exercised here.
    const ws = createWs()
    const onTimeupdate = jest.fn()
    ws.on('timeupdate', onTimeupdate)
    ws.getMediaElement()!.dispatchEvent(new Event('timeupdate'))
    expect(onTimeupdate).toHaveBeenCalledTimes(1)
    ws.destroy()
  })

  test('enforces the play(start, end) stop position from media timeupdate (rAF suspended in background tabs)', async () => {
    const ws = createWs()
    const media = ws.getMediaElement() as HTMLMediaElement & { pause: jest.Mock }
    // HAVE_FUTURE_DATA so setTime() writes currentTime directly instead of deferring
    Object.defineProperty(media, 'readyState', { configurable: true, value: 4 })
    Object.defineProperty(media, 'paused', { configurable: true, value: false })

    await ws.play(10, 15)

    // Simulate playback passing the stop position with no rAF tick in between
    media.currentTime = 16
    media.dispatchEvent(new Event('timeupdate'))

    expect(media.pause).toHaveBeenCalled()
    // Overshoot is clamped back to the requested stop position
    expect(ws.getCurrentTime()).toBe(15)
    ws.destroy()
  })

  test('does not keep the play(start, end) stop when the play was aborted by a pause', async () => {
    const ws = createWs()
    const media = ws.getMediaElement() as HTMLMediaElement & { play: jest.Mock; pause: jest.Mock }
    Object.defineProperty(media, 'readyState', { configurable: true, value: 4 })
    // A play() promise that is still pending, like one waiting for data to arrive
    let rejectPlay!: (reason: unknown) => void
    media.play.mockReturnValueOnce(new Promise<void>((_, reject) => (rejectPlay = reject)))

    const playing = ws.play(1, 5)
    // The user pauses before playback starts: the element fires 'pause' and
    // then rejects the pending play() promise with an AbortError
    media.dispatchEvent(new Event('pause'))
    rejectPlay(new DOMException('The play() request was interrupted by a call to pause()', 'AbortError'))
    await playing

    // A later plain play() must play on, not stop at the abandoned end
    Object.defineProperty(media, 'paused', { configurable: true, value: false })
    await ws.play()
    media.currentTime = 6
    media.dispatchEvent(new Event('timeupdate'))

    expect(media.pause).not.toHaveBeenCalled()
    ws.destroy()
  })

  test('does not keep the play(start, end) stop when play() resumes before the aborted play settles', async () => {
    const ws = createWs()
    const media = ws.getMediaElement() as HTMLMediaElement & { play: jest.Mock; pause: jest.Mock }
    Object.defineProperty(media, 'readyState', { configurable: true, value: 4 })
    let rejectPlay!: (reason: unknown) => void
    media.play.mockReturnValueOnce(new Promise<void>((_, reject) => (rejectPlay = reject)))

    const aborted = ws.play(1, 5)
    ws.pause()
    // Resume right away: the element is playing again before the first play() settles
    Object.defineProperty(media, 'paused', { configurable: true, value: false })
    const resumed = ws.play()
    rejectPlay(new DOMException('The play() request was interrupted by a call to pause()', 'AbortError'))
    await Promise.all([aborted, resumed])

    media.pause.mockClear()
    media.currentTime = 6
    media.dispatchEvent(new Event('timeupdate'))

    expect(media.pause).not.toHaveBeenCalled()
    ws.destroy()
  })

  test('does not keep the play(start, end) stop when a seek comes before playback starts', async () => {
    const ws = createWs()
    const media = ws.getMediaElement() as HTMLMediaElement & { play: jest.Mock; pause: jest.Mock }
    Object.defineProperty(media, 'readyState', { configurable: true, value: 4 })
    Object.defineProperty(media, 'paused', { configurable: true, value: false })
    // A play() promise that is still pending, like one waiting for data to arrive
    let resolvePlay!: () => void
    media.play.mockReturnValueOnce(new Promise<void>((resolve) => (resolvePlay = resolve)))

    const playing = ws.play(1, 5)
    ws.setTime(7)
    resolvePlay()
    await playing
    media.dispatchEvent(new Event('timeupdate'))

    expect(media.pause).not.toHaveBeenCalled()
    expect(ws.getCurrentTime()).toBe(7)
    ws.destroy()
  })

  test('keeps the stop of a play(start, end) called by a listener during the seek of another one', async () => {
    const ws = createWs()
    const media = ws.getMediaElement() as HTMLMediaElement & { play: jest.Mock; pause: jest.Mock }
    Object.defineProperty(media, 'paused', { configurable: true, value: false })
    let nested: Promise<void> | undefined
    ws.once('timeupdate', () => {
      nested = ws.play(10, 15)
    })

    await ws.play(1, 5)
    await nested
    media.dispatchEvent(new Event('timeupdate'))
    expect(media.pause).not.toHaveBeenCalled()
    expect(ws.getCurrentTime()).toBe(10)

    media.currentTime = 15.01
    media.dispatchEvent(new Event('timeupdate'))
    expect(media.pause).toHaveBeenCalledTimes(1)
    expect(ws.getCurrentTime()).toBe(15)
    ws.destroy()
  })

  test("normalizes a MediaError into a real Error on the 'error' event", () => {
    const ws = createWs()
    const media = ws.getMediaElement()!
    // HTMLMediaElement.error is a MediaError ({ code, message }), NOT an Error
    Object.defineProperty(media, 'error', {
      configurable: true,
      value: { code: 4, message: 'MEDIA_ELEMENT_ERROR: Format error' },
    })
    const onError = jest.fn()
    ws.on('error', onError)

    media.dispatchEvent(new Event('error'))

    expect(onError).toHaveBeenCalledTimes(1)
    const err = onError.mock.calls[0][0]
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toBe('MEDIA_ELEMENT_ERROR: Format error')
    ws.destroy()
  })

  test('preserves the MediaError code in the normalized Error when the message is empty', () => {
    const ws = createWs()
    const media = ws.getMediaElement()!
    Object.defineProperty(media, 'error', {
      configurable: true,
      value: { code: 3, message: '' },
    })
    const onError = jest.fn()
    ws.on('error', onError)

    media.dispatchEvent(new Event('error'))

    const err = onError.mock.calls[0][0]
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toBe('Media error 3')
    ws.destroy()
  })

  test('reflects zoom and decoded audio in reactive state', async () => {
    const ws = createWs({
      peaks: [[0, 0.5, 1]],
      duration: 1,
    })
    await new Promise((resolve) => ws.once('ready', resolve))
    expect(ws.getState().audioBuffer.value).not.toBeNull()
    ws.zoom(123)
    expect(ws.getState().zoom.value).toBe(123)
    ws.destroy()
  })

  test('reflects the minPxPerSec option in reactive state', () => {
    const ws = createWs({ minPxPerSec: 50 })
    expect(ws.getState().zoom.value).toBe(50)
    ws.setOptions({ minPxPerSec: 100 })
    expect(ws.getState().zoom.value).toBe(100)
    ws.setOptions({ minPxPerSec: undefined })
    expect(ws.getState().zoom.value).toBe(0)
    ws.destroy()
  })

  test('reflects the peaks given to setOptions() in reactive state', async () => {
    const ws = createWs({ peaks: [[0, 0.5, 1]], duration: 1 })
    await new Promise((resolve) => ws.once('ready', resolve))
    const peaks = [[1, 0.5, 0]]
    ws.setOptions({ peaks })
    expect(ws.getState().peaks.value).toBe(peaks)
    ws.destroy()
  })

  test('wires the renderer scroll signals into state.scrollPosition', () => {
    const ws = createWs()
    const renderer = getRenderer()

    jest.spyOn(ws, 'getDuration').mockReturnValue(100)
    const scrollSpy = jest.fn()
    ws.on('scroll', scrollSpy)

    expect(ws.getState().scrollPosition.value).toBe(0)
    renderer.scrollSignals.percentages.set({ startX: 0.2, endX: 0.4 })
    renderer.scrollSignals.bounds.set({ left: 200, right: 400 })

    expect(ws.getState().scrollPosition.value).toBe(200)
    // The public 'scroll' event still emits time-scaled values, unaffected by
    // the new action call above.
    expect(scrollSpy).toHaveBeenCalledWith(20, 40, 200, 400)
    ws.destroy()
  })

  test('emits one scroll event per scroll when both scroll signals update together', () => {
    const ws = createWs()
    const renderer = getRenderer()

    jest.spyOn(ws, 'getDuration').mockReturnValue(100)
    const scrollSpy = jest.fn()
    ws.on('scroll', scrollSpy)

    // The scroll stream writes both signals in one batch: the bridge effect
    // runs once per signal, but only the first run may emit
    batch(() => {
      renderer.scrollSignals.percentages.set({ startX: 0.2, endX: 0.4 })
      renderer.scrollSignals.bounds.set({ left: 200, right: 400 })
    })
    expect(scrollSpy).toHaveBeenCalledTimes(1)
    expect(scrollSpy).toHaveBeenLastCalledWith(20, 40, 200, 400)

    // A later scroll to a new position still emits, again exactly once
    batch(() => {
      renderer.scrollSignals.percentages.set({ startX: 0.3, endX: 0.5 })
      renderer.scrollSignals.bounds.set({ left: 300, right: 500 })
    })
    expect(scrollSpy).toHaveBeenCalledTimes(2)
    expect(scrollSpy).toHaveBeenLastCalledWith(30, 50, 300, 500)
    expect(ws.getState().scrollPosition.value).toBe(300)
    ws.destroy()
  })

  test('composes mutedSignal into state.muted, parallel to volume', () => {
    const ws = createWs()
    const media = ws.getMediaElement()!
    expect(ws.getState().muted.value).toBe(false)

    Object.defineProperty(media, 'muted', { configurable: true, value: true, writable: true })
    media.dispatchEvent(new Event('volumechange'))

    expect(ws.getState().muted.value).toBe(true)
    ws.destroy()
  })

  test('walks loadPhase through decoding→ready for a peaks+duration load', async () => {
    const ws = WaveSurfer.create({
      container: document.createElement('div'),
      peaks: [[0, 0.5, 1]],
      duration: 1,
    })
    const phases: string[] = []
    ws.getState().loadPhase.subscribe((p) => phases.push(p))
    await new Promise((resolve) => ws.once('ready', resolve))
    expect(ws.getState().loadPhase.value).toBe('ready')
    expect(phases).toContain('decoding')
    ws.destroy()
  })

  test('resets peaks state at the start of a load that provides no channelData', async () => {
    const ws = createWs({
      peaks: [[0, 0.5, 1]],
      duration: 1,
    })
    await new Promise((resolve) => ws.once('ready', resolve))
    expect(ws.getState().peaks.value).not.toBeNull()

    // The URL-only load can't complete in jsdom (no fetch polyfill/mock), but the
    // peaks reset happens synchronously at the top of loadAudio, before the first
    // await, so it's observable immediately without waiting for the load to settle.
    const loadPromise = ws.load('http://example.com/audio.mp3').catch(() => {})
    expect(ws.getState().peaks.value).toBeNull()

    await loadPromise
    ws.destroy()
  })

  test('getState() computeds are released on destroy (terminal destroy)', async () => {
    const media = createMedia()
    const container = document.createElement('div')
    const ws = WaveSurfer.create({ container, media, peaks: [[0, 0.5, 1]], duration: 1 })
    await new Promise((resolve) => ws.once('ready', resolve))

    const progressBefore = ws.getState().progress.value
    ws.destroy()

    // Terminal destroy releases the derived computed graph with the scope:
    // base-signal writes no longer propagate to computeds, and no media
    // events reach the base signals anyway (the bridge is torn down).
    Object.defineProperty(media, 'currentTime', { configurable: true, value: 42, writable: true })
    media.dispatchEvent(new Event('timeupdate'))
    expect(ws.getState().progress.value).toBe(progressBefore)
  })

  describe('per-load Scope', () => {
    let originalFetch: typeof global.fetch

    beforeEach(() => {
      originalFetch = global.fetch
    })

    afterEach(() => {
      global.fetch = originalFetch
    })

    it('starting a new load aborts the previous fetch via scope disposal', async () => {
      const ws = WaveSurfer.create({ container: document.createElement('div') })
      const seenSignals: AbortSignal[] = []
      global.fetch = jest.fn().mockImplementation((_url, init: RequestInit) => {
        seenSignals.push(init.signal as AbortSignal)
        return new Promise(() => undefined) // never resolves
      })
      ws.load('http://x/a.mp3').catch(() => undefined)
      await Promise.resolve()
      ws.load('http://x/b.mp3').catch(() => undefined)
      await Promise.resolve()
      expect(seenSignals[0].aborted).toBe(true)
      expect(seenSignals[1].aborted).toBe(false)
      ws.destroy()
      expect(seenSignals[1].aborted).toBe(true) // destroy cancels the in-flight load
    })

    it('a superseded load never applies its results', async () => {
      const ws = WaveSurfer.create({ container: document.createElement('div') })
      const onError = jest.fn()
      ws.on('error', onError)
      let resolveFirst: (b: Blob) => void
      const blob = new Blob([new ArrayBuffer(8)], { type: 'audio/wav' })
      global.fetch = jest
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((res) => {
              resolveFirst = () =>
                res({
                  status: 200,
                  blob: () => Promise.resolve(blob),
                  clone: () => ({ body: null, headers: new Headers() }),
                  body: null,
                  headers: new Headers(),
                } as unknown as Response)
            }),
        )
        .mockImplementation(() => new Promise(() => undefined))
      ws.load('http://x/a.mp3').catch(() => undefined)
      await Promise.resolve()
      ws.load('http://x/b.mp3').catch(() => undefined) // supersedes
      resolveFirst!(blob)
      await new Promise((r) => setTimeout(r, 0))
      expect((ws as any).player.getSrc() ?? (ws.getMediaElement()!.src || '')).not.toContain('a.mp3')
      // A superseded load must never surface as a user-visible error -- its
      // rejection (if any) is filtered inside loadAudio via the loadScope.disposed
      // check, so load()'s catch never runs for it.
      expect(onError).not.toHaveBeenCalled()
      ws.destroy()
    })

    it('sets loadPhase=error when the fetch rejects', async () => {
      const ws = WaveSurfer.create({ container: document.createElement('div') })
      global.fetch = jest.fn().mockRejectedValue(new Error('network'))
      await expect(ws.load('http://x/a.mp3')).rejects.toThrow()
      expect(ws.getState().loadPhase.value).toBe('error')
      ws.destroy()
    })

    describe('when the media fails before its duration is known', () => {
      const createFailingWs = async () => {
        const media = createMedia()
        Object.defineProperty(media, 'duration', { configurable: true, value: NaN, writable: true })
        const ws = createWs({ media })
        // Let the constructor's deferred init run before the listeners are added
        await Promise.resolve()
        const phases: string[] = []
        const onError = jest.fn(() => phases.push(ws.getState().loadPhase.value))
        ws.on('error', onError)
        const fail = () => {
          Object.defineProperty(media, 'error', { configurable: true, value: { code: 4, message: 'Format error' } })
          media.dispatchEvent(new Event('error'))
        }
        return { ws, media, onError, phases, fail }
      }

      it('rejects load() with the media error and emits it once', async () => {
        const { ws, onError, phases, fail } = await createFailingWs()
        const onReady = jest.fn()
        ws.on('ready', onReady)

        const loadPromise = ws.load('http://x/a.mp3', [[0, 1]])
        await Promise.resolve()
        fail()

        await expect(loadPromise).rejects.toThrow('Format error')
        expect(onError).toHaveBeenCalledTimes(1)
        expect(phases).toEqual(['error'])
        expect(onReady).not.toHaveBeenCalled()
        ws.destroy()
      })

      it('can load another audio from the error listener', async () => {
        const { ws, onError, fail } = await createFailingWs()
        let fallback: Promise<void> | undefined
        ws.on('error', () => {
          fallback = ws.load('http://x/b.mp3', [[0, 1]], 5)
        })

        const loadPromise = ws.load('http://x/a.mp3', [[0, 1]])
        await Promise.resolve()
        fail()

        await expect(loadPromise).rejects.toThrow('Format error')
        await fallback
        expect(ws.getState().loadPhase.value).toBe('ready')
        expect(onError).toHaveBeenCalledTimes(1)
        ws.destroy()
      })

      it('rejects the newer of two loads that wait for the media', async () => {
        const { ws, onError, fail } = await createFailingWs()
        const first = ws.load('http://x/a.mp3', [[0, 1]])
        const second = ws.load('http://x/b.mp3', [[0, 1]])
        await expect(first).rejects.toMatchObject({ name: 'AbortError' })
        fail()

        await expect(second).rejects.toThrow('Format error')
        expect(onError).toHaveBeenCalledTimes(1)
        ws.destroy()
      })

      it('only emits an error that comes after the duration', async () => {
        const { ws, media, onError, fail } = await createFailingWs()
        const loadPromise = ws.load('http://x/a.mp3', [[0, 1]])
        await Promise.resolve()
        ;(media as any).duration = 10
        media.dispatchEvent(new Event('loadedmetadata'))
        await loadPromise
        fail()

        expect(onError).toHaveBeenCalledTimes(1)
        expect(ws.getState().loadPhase.value).toBe('ready')
        ws.destroy()
      })
    })

    it('destroy() before ready rejects load() with AbortError and emits error, unlike a superseded load', async () => {
      // Contract pinned by cypress/e2e/abort.cy.js / issue #3637: destroying
      // mid-load must reject the load() promise and emit 'error' -- this is
      // different from supersession (a newer load() starting), which must be
      // swallowed silently. Both cases dispose loadScope, so the fix must
      // distinguish them by whether the *instance* (not just the load) was
      // torn down.
      global.fetch = jest.fn().mockImplementation((_url, init: RequestInit) => {
        const signal = init.signal as AbortSignal
        return new Promise((_resolve, reject) => {
          const onAbort = () => reject(new DOMException('The user aborted a request.', 'AbortError'))
          if (signal.aborted) {
            onAbort()
          } else {
            signal.addEventListener('abort', onAbort, { once: true })
          }
        })
      })

      const ws = WaveSurfer.create({ container: document.createElement('div') })

      const loadPromise = ws.load('http://x/a.mp3')
      await Promise.resolve()
      ws.destroy()

      // destroy() clears all listeners (unAll()), same as the real
      // cypress/e2e/abort.cy.js "destroy before wavesurfer ready should emit
      // AbortError Exception" case -- it (re-)registers the 'error' listener
      // *after* destroy(), since reusing an instance post-destroy is
      // supported (#3637) and the delayed 'error' emit lands on a later tick.
      const onError = jest.fn()
      ws.on('error', onError)

      await expect(loadPromise).rejects.toThrow()
      await expect(loadPromise).rejects.toMatchObject({ name: 'AbortError' })
      expect(onError).toHaveBeenCalledTimes(1)
      expect(onError.mock.calls[0][0].name).toBe('AbortError')
      expect(ws.getState().loadPhase.value).toBe('error')
    })

    it('does not double-emit error when a load is superseded and the instance is destroyed in the same tick', async () => {
      // Regression probe for the destroy-vs-supersede fix above: load(A),
      // then load(B) (superseding A), then destroy() -- all synchronously,
      // no await between them. A was genuinely superseded *before* destroy()
      // ever ran, so it rejects with the supersession AbortError and emits
      // NO 'error' event, even though, by the time its rejection handler
      // finally runs (a later microtask), destroy() has *also* torn the
      // instance down. Only B (the load that was still live at destroy time)
      // should emit 'error' -- exactly once. A design that re-derives "was
      // this superseded?" from scope.disposed state at catch time (rather
      // than marking it at the moment supersession actually happens) gets
      // this wrong: both A and B would look indistinguishable from
      // "destroyed" by the time their catches run, so 'error' fires twice.
      global.fetch = jest.fn().mockImplementation((_url, init: RequestInit) => {
        const signal = init.signal as AbortSignal
        return new Promise((_resolve, reject) => {
          const onAbort = () => reject(new DOMException('The user aborted a request.', 'AbortError'))
          if (signal.aborted) {
            onAbort()
          } else {
            signal.addEventListener('abort', onAbort, { once: true })
          }
        })
      })

      const ws = WaveSurfer.create({ container: document.createElement('div') })

      const pA = ws.load('http://x/a.mp3')
      const pB = ws.load('http://x/b.mp3') // supersedes A
      ws.destroy() // same tick -- no await before this point

      // Registered after destroy(), same reasoning as the test above:
      // destroy() -> unAll() wipes listeners registered before it.
      const onError = jest.fn()
      ws.on('error', onError)

      await expect(pA).rejects.toMatchObject({ name: 'AbortError' })
      await expect(pB).rejects.toMatchObject({ name: 'AbortError' })
      expect(onError).toHaveBeenCalledTimes(1)
      expect(onError.mock.calls[0][0].name).toBe('AbortError')
    })

    it('loadScope is a child of the current scope, replaced by each load, and cleared by destroy', async () => {
      const ws = WaveSurfer.create({ container: document.createElement('div') })
      global.fetch = jest.fn().mockImplementation(() => new Promise(() => undefined))

      ws.load('http://x/a.mp3').catch(() => undefined)
      await Promise.resolve()
      const firstLoadScope = (ws as any).loadScope
      expect(firstLoadScope).toBeTruthy()
      expect(firstLoadScope.disposed).toBe(false)

      ws.load('http://x/b.mp3').catch(() => undefined)
      await Promise.resolve()
      expect(firstLoadScope.disposed).toBe(true)
      const secondLoadScope = (ws as any).loadScope
      expect(secondLoadScope).not.toBe(firstLoadScope)
      expect(secondLoadScope.disposed).toBe(false)

      ws.destroy()
      expect(secondLoadScope.disposed).toBe(true)
      expect((ws as any).loadScope).toBeNull()

      // Terminal destroy: a post-destroy load() rejects before ever creating
      // a new loadScope.
      await expect(ws.load('http://x/c.mp3')).rejects.toThrow(/destroyed/)
      expect((ws as any).loadScope).toBeNull()
    })

    it('fetchParams option is copied per load so a superseded load does not poison the next fetch with an aborted signal', async () => {
      const userFetchParams: RequestInit = {}
      const ws = WaveSurfer.create({ container: document.createElement('div'), fetchParams: userFetchParams })
      const seenSignals: AbortSignal[] = []
      global.fetch = jest.fn().mockImplementation((_url, init: RequestInit) => {
        seenSignals.push(init.signal as AbortSignal)
        return new Promise(() => undefined) // never resolves
      })

      ws.load('http://x/a.mp3').catch(() => undefined)
      await Promise.resolve()
      ws.load('http://x/b.mp3').catch(() => undefined) // supersedes
      await Promise.resolve()

      expect(seenSignals).toHaveLength(2)
      // The user's own fetchParams object must never be mutated by wavesurfer.
      expect(userFetchParams.signal).toBeUndefined()
      // The second fetch must get its own, non-aborted signal -- not load 1's
      // (now-aborted) signal leaking through a shared/aliased fetchParams object.
      expect(seenSignals[1]).not.toBe(seenSignals[0])
      expect(seenSignals[1].aborted).toBe(false)

      ws.destroy()
    })

    it('a destroy() mid-load rejects that load with AbortError and leaves loadPhase at error', async () => {
      // load(A) in flight, then destroy(): A's fetch signal is aborted by the
      // scope cascade, A's promise rejects (catchably) with AbortError, the
      // 'error' event fires, and loadPhase lands on 'error' (this.loadScope
      // is null after destroy, which the phase-write guard treats as "the
      // instance was destroyed, the write is allowed").
      global.fetch = jest.fn().mockImplementation((_url, init: RequestInit) => {
        const signal = init.signal as AbortSignal
        return new Promise((_resolve, reject) => {
          const onAbort = () => reject(new DOMException('The user aborted a request.', 'AbortError'))
          if (signal.aborted) {
            onAbort()
          } else {
            signal.addEventListener('abort', onAbort, { once: true })
          }
        })
      })

      const ws = WaveSurfer.create({ container: document.createElement('div') })

      const pA = ws.load('http://x/a.mp3')
      const assertion = expect(pA).rejects.toThrow(/aborted/)
      await Promise.resolve()

      ws.destroy() // aborts A's fetch signal

      // destroy()'s unAll cleared pre-destroy listeners; the error event is
      // observable to listeners registered after destroy (the cypress
      // abort.cy.js contract)
      const onError = jest.fn()
      ws.on('error', onError)

      await assertion
      expect(ws.getState().loadPhase.value).toBe('error')
      expect(onError).toHaveBeenCalled()
    })

    it('settles a superseded load promise even when no loadedmetadata ever arrives', async () => {
      const ws = WaveSurfer.create({ container: document.createElement('div') })
      // Fetch resolves with a blob, so load A reaches the duration-promise await;
      // jsdom never fires loadedmetadata, so pre-fix the promise pends forever.
      const blob = new Blob([new ArrayBuffer(8)], { type: 'audio/wav' })
      const response = {
        status: 200,
        blob: () => Promise.resolve(blob),
        body: null,
        headers: new Headers(),
        clone: () => ({ body: null, headers: new Headers() }),
      } as unknown as Response
      const originalFetch = global.fetch
      global.fetch = jest.fn().mockResolvedValue(response)
      try {
        const pA = ws.load('http://x/a.mp3')
        await new Promise((r) => setTimeout(r, 0)) // let A reach the duration await
        ws.load('http://x/b.mp3').catch(() => undefined) // supersede A
        await expect(
          Promise.race([
            pA.then(
              () => 'settled',
              () => 'settled',
            ),
            new Promise((r) => setTimeout(() => r('pending'), 50)),
          ]),
        ).resolves.toBe('settled')
      } finally {
        global.fetch = originalFetch
        ws.destroy()
      }
    })

    it('rejects a superseded load with a canonical AbortError without emitting error', async () => {
      const ws = WaveSurfer.create({ container: document.createElement('div') })
      const onError = jest.fn()
      ws.on('error', onError)
      global.fetch = jest.fn().mockImplementation((_url, init: RequestInit) => {
        const signal = init.signal as AbortSignal
        return new Promise((_resolve, reject) => {
          const onAbort = () => reject(new DOMException('The user aborted a request.', 'AbortError'))
          if (signal.aborted) {
            onAbort()
          } else {
            signal.addEventListener('abort', onAbort, { once: true })
          }
        })
      })

      const pA = ws.load('http://x/a.mp3')
      await Promise.resolve()
      ws.load('http://x/b.mp3').catch(() => undefined) // supersedes A

      // v8: the superseded (old) load's promise rejects with an AbortError
      // DOMException for awaiting callers...
      await expect(pA).rejects.toBeInstanceOf(DOMException)
      await expect(pA).rejects.toMatchObject({ name: 'AbortError' })
      // ...but supersession is normal control flow, not a failure: no public
      // 'error' event.
      expect(onError).not.toHaveBeenCalled()
      ws.destroy()
    })

    it('rejects a superseded load with AbortError even when the pipeline bails without any rejection', async () => {
      // Load A gets past its fetch (resolved blob) and parks on the unknown-
      // duration await; superseding it disposes its scope, so it bails at a
      // checkpoint rather than via a rejected promise -- it must still reject
      // with the same canonical AbortError as the fetch-abort path.
      const ws = WaveSurfer.create({ container: document.createElement('div') })
      const onError = jest.fn()
      ws.on('error', onError)
      const blob = new Blob([new ArrayBuffer(8)], { type: 'audio/wav' })
      const response = {
        status: 200,
        blob: () => Promise.resolve(blob),
        body: null,
        headers: new Headers(),
        clone: () => ({ body: null, headers: new Headers() }),
      } as unknown as Response
      global.fetch = jest.fn().mockResolvedValue(response)

      const pA = ws.load('http://x/a.mp3')
      await new Promise((r) => setTimeout(r, 0)) // let A reach the duration await
      ws.load('http://x/b.mp3').catch(() => undefined) // supersedes A

      await expect(pA).rejects.toMatchObject({ name: 'AbortError' })
      expect(onError).not.toHaveBeenCalled()
      ws.destroy()
    })

    it('setMediaElement() during an in-flight load with unknown duration settles that load instead of hanging it', async () => {
      // The duration resolver's 'loadedmetadata' listener lives on the media-
      // event bridge that setMediaElement() disposes -- without a settle hook
      // on that same bridge, the load() promise pends forever.
      const media = createMedia()
      Object.defineProperty(media, 'duration', { configurable: true, value: NaN })
      const ws = WaveSurfer.create({ container: document.createElement('div'), media })
      const blob = new Blob([new ArrayBuffer(8)], { type: 'audio/wav' })
      const response = {
        status: 200,
        blob: () => Promise.resolve(blob),
        body: null,
        headers: new Headers(),
        clone: () => ({ body: null, headers: new Headers() }),
      } as unknown as Response
      global.fetch = jest.fn().mockResolvedValue(response)

      const pA = ws.load('http://x/a.mp3')
      await new Promise((r) => setTimeout(r, 0)) // let the load reach the duration await

      ws.setMediaElement(createMedia())

      await expect(
        Promise.race([
          pA.then(
            () => 'settled',
            () => 'settled',
          ),
          new Promise((r) => setTimeout(() => r('pending'), 50)),
        ]),
      ).resolves.toBe('settled')
      ws.destroy()
    })

    it('sets loadPhase=error when a load listener throws synchronously', async () => {
      const ws = WaveSurfer.create({ container: document.createElement('div') })
      ws.on('load', () => {
        throw new Error('listener boom')
      })
      await expect(ws.load('http://x/a.mp3')).rejects.toThrow('listener boom')
      expect(ws.getState().loadPhase.value).toBe('error')
      ws.destroy()
    })
  })
})

const makeMockAudioContext = () => {
  const gainNode = { gain: { value: 1 }, connect: jest.fn(), disconnect: jest.fn() }
  const close = jest.fn(() => Promise.resolve())
  class MockAudioContext {
    destination = {}
    currentTime = 0
    createGain = jest.fn(() => gainNode)
    createBufferSource = jest.fn()
    close = close
  }
  return { MockAudioContext, gainNode, close }
}

describe('WebAudio backend teardown', () => {
  test('destroy() tears down the internally-created WebAudioPlayer (stops audio, closes the AudioContext)', () => {
    const { MockAudioContext, gainNode, close } = makeMockAudioContext()
    const originalAudioContext = (globalThis as any).AudioContext
    ;(globalThis as any).AudioContext = MockAudioContext
    try {
      const ws = WaveSurfer.create({ container: document.createElement('div'), backend: 'WebAudio' })
      ws.destroy()
      // Player.destroy() classifies the internally-created WebAudioPlayer as
      // external media and skips it; WaveSurfer.destroy() must tear it down.
      expect(gainNode.disconnect).toHaveBeenCalled()
      expect(close).toHaveBeenCalled()
    } finally {
      ;(globalThis as any).AudioContext = originalAudioContext
    }
  })

  test('destroy() leaves a user-supplied WebAudioPlayer media untouched', async () => {
    const { MockAudioContext, close } = makeMockAudioContext()
    const WebAudioPlayer = (await import('../webaudio.js')).default
    const userPlayer = new WebAudioPlayer(new (MockAudioContext as any)())
    const ws = WaveSurfer.create({
      container: document.createElement('div'),
      media: userPlayer as unknown as HTMLMediaElement,
    })
    ws.destroy()
    expect(close).not.toHaveBeenCalled()
  })
})

describe('WebAudio backend composition', () => {
  test('getMediaElement() returns null for backend: WebAudio but the element for the media-element backend', () => {
    const { MockAudioContext } = makeMockAudioContext()
    const originalAudioContext = (globalThis as any).AudioContext
    ;(globalThis as any).AudioContext = MockAudioContext
    try {
      const webAudioWs = WaveSurfer.create({ container: document.createElement('div'), backend: 'WebAudio' })
      // v8 breaking change: no HTML media element exists under the WebAudio
      // backend, so getMediaElement() is honest and returns null
      expect(webAudioWs.getMediaElement()).toBeNull()
      // The raw media (the WebAudioPlayer) is still reachable internally
      expect((webAudioWs as any).player.getMediaElement()).toBe((webAudioWs as any).webAudioPlayer)
      webAudioWs.destroy()

      const mediaWs = createWs()
      expect(mediaWs.getMediaElement()).toBeInstanceOf(HTMLAudioElement)
      mediaWs.destroy()
    } finally {
      ;(globalThis as any).AudioContext = originalAudioContext
    }
  })

  test('play(10, 15) with the WebAudio backend schedules stopAt(15) on the WebAudioPlayer', async () => {
    const { MockAudioContext } = makeMockAudioContext()
    const originalAudioContext = (globalThis as any).AudioContext
    ;(globalThis as any).AudioContext = MockAudioContext
    try {
      const ws = WaveSurfer.create({ container: document.createElement('div'), backend: 'WebAudio' })
      const webAudioPlayer = (ws as any).webAudioPlayer
      expect(webAudioPlayer).toBeTruthy()
      jest.spyOn(webAudioPlayer, 'play').mockImplementation(async () => {
        webAudioPlayer.paused = false
      })
      const stopAtSpy = jest.spyOn(webAudioPlayer, 'stopAt').mockImplementation(() => undefined)

      await ws.play(10, 15)

      expect(stopAtSpy).toHaveBeenCalledWith(15)
      // The stop is delegated to the WebAudioPlayer, not the rAF-based
      // stopAtPosition fallback used by the media-element backend
      expect((ws as any).stopAtPosition).toBeNull()
      ws.destroy()
    } finally {
      ;(globalThis as any).AudioContext = originalAudioContext
    }
  })

  test('setPlaybackRate() and setMuted() reach getState() with the WebAudio backend', () => {
    const { MockAudioContext } = makeMockAudioContext()
    const originalAudioContext = (globalThis as any).AudioContext
    ;(globalThis as any).AudioContext = MockAudioContext
    try {
      const ws = WaveSurfer.create({ container: document.createElement('div'), backend: 'WebAudio' })
      expect(ws.getState().playbackRate.value).toBe(1)
      expect(ws.getState().muted.value).toBe(false)

      ws.setPlaybackRate(2)
      ws.setMuted(true)

      expect(ws.getState().playbackRate.value).toBe(2)
      expect(ws.getState().muted.value).toBe(true)
      ws.destroy()
    } finally {
      ;(globalThis as any).AudioContext = originalAudioContext
    }
  })

  test('getState().currentTime follows the playback with the WebAudio backend', async () => {
    const { MockAudioContext } = makeMockAudioContext()
    const originalAudioContext = (globalThis as any).AudioContext
    ;(globalThis as any).AudioContext = class extends MockAudioContext {
      createBuffer = jest.fn(() => ({}))
      createBufferSource = jest.fn(() => ({
        playbackRate: {},
        connect: jest.fn(),
        disconnect: jest.fn(),
        start: jest.fn(),
        stop: jest.fn(),
      }))
    }
    jest.useFakeTimers()
    try {
      const ws = WaveSurfer.create({ container: document.createElement('div'), backend: 'WebAudio' })
      await ws.load('', [[0, 1]], 10)
      const audioContext = (ws as any).webAudioPlayer.audioContext
      const { currentTime, progressPercent } = ws.getState()

      await ws.play()
      audioContext.currentTime = 2
      jest.advanceTimersByTime(250)
      expect(currentTime.value).toBe(2)
      expect(progressPercent.value).toBe(0.2)

      audioContext.currentTime = 3
      ws.pause()
      expect(currentTime.value).toBe(3)

      await ws.play()
      // The ended event of the buffer node comes a little late
      audioContext.currentTime = 10.005
      const times: number[] = []
      ws.on('timeupdate', (time) => times.push(time))
      ;(ws as any).webAudioPlayer.bufferNode.onended()
      expect(currentTime.value).toBe(10)
      expect(progressPercent.value).toBe(1)
      // The time doesn't go past the end and back, which would make a region at the end leave and enter again
      expect(times.length).toBeGreaterThan(0)
      expect(times.every((time) => time === 10)).toBe(true)
      ws.destroy()
    } finally {
      jest.useRealTimers()
      ;(globalThis as any).AudioContext = originalAudioContext
    }
  })

  test('setOptions() with a new duration keeps getDuration() in step for source-less peaks', async () => {
    const { MockAudioContext } = makeMockAudioContext()
    const originalAudioContext = (globalThis as any).AudioContext
    ;(globalThis as any).AudioContext = MockAudioContext
    try {
      const ws = WaveSurfer.create({ container: document.createElement('div'), backend: 'WebAudio' })
      await ws.load('', [[0, 0.5, 1]], 1)
      expect(ws.getDuration()).toBe(1)

      // Subscribers of the new buffer already see the new duration
      const seen: number[] = []
      const unsubscribe = ws.getState().audioBuffer.subscribe(() => seen.push(ws.getDuration()))

      ws.setOptions({ peaks: [[0, 1]], duration: 4 })
      expect(ws.getDuration()).toBe(4)

      ws.setOptions({ duration: 7 })
      expect(ws.getDuration()).toBe(7)
      expect(seen).toEqual([4, 7])
      unsubscribe()
      ws.destroy()
    } finally {
      ;(globalThis as any).AudioContext = originalAudioContext
    }
  })
})

describe('WebAudio backend: a listener runs during a source change', () => {
  const peaks = [[0, 1]]
  const originalAudioContext = (globalThis as any).AudioContext
  const originalFetch = globalThis.fetch
  let fetchMock: jest.Mock

  beforeEach(() => {
    const { MockAudioContext } = makeMockAudioContext()
    ;(globalThis as any).AudioContext = class extends MockAudioContext {
      createBufferSource = jest.fn(() => ({
        playbackRate: {},
        connect: jest.fn(),
        disconnect: jest.fn(),
        start: jest.fn(),
        stop: jest.fn(),
      }))
      decodeAudioData = () => Promise.resolve({ duration: 10 })
    }
    fetchMock = jest.fn(() => Promise.resolve({ status: 200, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) }))
    globalThis.fetch = fetchMock
  })

  afterEach(() => {
    ;(globalThis as any).AudioContext = originalAudioContext
    globalThis.fetch = originalFetch
  })

  // A seeked player rewinds on the next source change, which emits 'timeupdate'
  const createSeeked = async () => {
    const ws = WaveSurfer.create({ container: document.createElement('div'), backend: 'WebAudio' })
    await ws.load('a.mp3', peaks, 10)
    await new Promise((resolve) => setTimeout(resolve, 0))
    ws.setTime(3)
    return ws
  }

  const requestedUrls = () => fetchMock.mock.calls.map(([url]) => url)

  test('load() from a timeupdate listener replaces the load in progress', async () => {
    const ws = await createSeeked()
    let inner: Promise<void> | undefined
    ws.once('timeupdate', () => {
      inner = ws.load('c.mp3', peaks, 10)
    })

    await expect(ws.load('b.mp3', peaks, 10)).rejects.toThrow('superseded')
    await inner

    expect((ws as any).webAudioPlayer.src).toBe('c.mp3')
    expect(requestedUrls()).toEqual(['a.mp3', 'c.mp3'])
    ws.destroy()
  })

  test('play() from a pause listener plays the new track on a WebAudioPlayer from the app', async () => {
    const WebAudioPlayer = (await import('../webaudio.js')).default
    const media = new WebAudioPlayer() as unknown as HTMLMediaElement
    const ws = WaveSurfer.create({ container: document.createElement('div'), media })
    await ws.load('a.mp3', peaks, 10)
    await new Promise((resolve) => setTimeout(resolve))
    await ws.play()
    ws.once('pause', () => ws.play())

    await ws.load('b.mp3', peaks, 10)

    expect(ws.isPlaying()).toBe(true)
    ws.destroy()
  })

  test('destroy() from a timeupdate listener starts no new request', async () => {
    const ws = await createSeeked()
    ws.once('timeupdate', () => ws.destroy())

    await ws.load('b.mp3', peaks, 10).catch(() => undefined)

    expect(requestedUrls()).toEqual(['a.mp3'])
  })
})

describe('terminal destroy: mutating APIs are no-ops', () => {
  test('play() after destroy does not restart external media; other mutators no-op', async () => {
    const ws = createWs()
    const media = ws.getMediaElement() as HTMLMediaElement & { play: jest.Mock; pause: jest.Mock }
    ws.destroy()
    media.play.mockClear()

    // Player.destroy() deliberately leaves user-supplied media untouched --
    // so WaveSurfer itself must refuse to drive it after destroy.
    await ws.play()
    expect(media.play).not.toHaveBeenCalled()

    ws.setTime(5)
    expect(ws.getCurrentTime()).toBe(0)

    ws.setVolume(0.5)
    expect(media.volume).toBe(1)

    ws.setPlaybackRate(2)
    expect(media.playbackRate).not.toBe(2)

    expect(() => ws.setOptions({ height: 300 })).not.toThrow()
    expect(ws.options.height).not.toBe(300)
  })
})

describe('replacePeaks (internal live-preview render path)', () => {
  const loadPeaks = async (ws: WaveSurfer) => {
    await ws.load('', [[0, 0.5, 1]], 1)
  }

  test('swaps in new peaks and duration without load/decode/ready or a load-state change', async () => {
    // No media: the source-less <audio> reports no duration, so getDuration()
    // falls back to the decoded data, as in a mic preview
    const ws = WaveSurfer.create({ container: document.createElement('div') })
    await loadPeaks(ws)
    const events: string[] = []
    ws.on('load', () => events.push('load'))
    ws.on('decode', () => events.push('decode'))
    ws.on('ready', () => events.push('ready'))
    const renderer = getRenderer()
    renderer.render.mockClear()
    const loadScope = (ws as any).loadScope
    const media = ws.getMediaElement() as HTMLMediaElement
    const pauseSpy = jest.spyOn(media, 'pause')

    for (let i = 1; i <= 3; i++) {
      const peaks = [new Float32Array([0, i / 10])]
      expect(ws.replacePeaks(peaks, i * 2)).toBe(true)

      const decoded = ws.getDecodedData()!
      expect(decoded.duration).toBe(i * 2)
      expect(Array.from(decoded.getChannelData(0))).toEqual(Array.from(peaks[0]))
      expect(ws.getDuration()).toBe(i * 2)
      expect(ws.getState().audioBuffer.value).toBe(decoded)
      expect(ws.getState().peaks.value).toBe(peaks)
      expect(renderer.render).toHaveBeenLastCalledWith(decoded)
    }

    expect(renderer.render).toHaveBeenCalledTimes(3)
    expect(events).toEqual([])
    expect(ws.getState().loadPhase.value).toBe('ready')
    expect((ws as any).loadScope).toBe(loadScope)
    expect(pauseSpy).not.toHaveBeenCalled()
    ws.destroy()
  })

  test('is skipped (returns false) while a load() is in flight, and works again once it settles', async () => {
    const originalFetch = global.fetch
    // Pending until aborted, like a real fetch
    global.fetch = jest.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        }),
    )
    const ws = WaveSurfer.create({ container: document.createElement('div') })
    try {
      await loadPeaks(ws)
      const renderer = getRenderer()
      renderer.render.mockClear()

      // A real load is fetching: a preview frame must not hand it a stale
      // decoded buffer (its duration fallback would read it) or peaks state
      const pending = ws.load('http://x/a.mp3')
      expect(ws.replacePeaks([[0, 1]], 5)).toBe(false)
      expect(ws.getDecodedData()).toBeNull()
      expect(ws.getState().peaks.value).toBeNull()
      expect(renderer.render).not.toHaveBeenCalled()

      // Superseded by a newer peaks load: once that one settles, frames render again
      await loadPeaks(ws)
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      expect(ws.replacePeaks([[0, 1]], 5)).toBe(true)
      expect(ws.getDuration()).toBe(5)
    } finally {
      ws.destroy()
      global.fetch = originalFetch
    }
  })

  test('is a no-op after destroy()', async () => {
    const ws = WaveSurfer.create({ container: document.createElement('div') })
    await loadPeaks(ws)
    const renderer = getRenderer()
    renderer.render.mockClear()
    ws.destroy()

    expect(ws.replacePeaks([[0, 1]], 5)).toBe(false)
    expect(ws.getDecodedData()).toBeNull()
    expect(renderer.render).not.toHaveBeenCalled()
  })

  test('throws on invalid data without changing the current waveform', async () => {
    const decoderModule = jest.requireMock('../decoder.js').default
    const ws = WaveSurfer.create({ container: document.createElement('div') })
    await loadPeaks(ws)
    const decoded = ws.getDecodedData()
    decoderModule.createBuffer.mockImplementationOnce(() => {
      throw new Error('duration must be greater than 0')
    })

    expect(() => ws.replacePeaks([[0, 1]], 0)).toThrow('duration must be greater than 0')
    expect(ws.getDecodedData()).toBe(decoded)
    ws.destroy()
  })

  test('keeps getDuration() in step under the WebAudio backend', async () => {
    const { MockAudioContext } = makeMockAudioContext()
    const originalAudioContext = (globalThis as any).AudioContext
    ;(globalThis as any).AudioContext = MockAudioContext
    try {
      const ws = WaveSurfer.create({ container: document.createElement('div'), backend: 'WebAudio' })
      await loadPeaks(ws)
      expect(ws.getDuration()).toBe(1)

      ws.replacePeaks([[0, 1]], 4)
      expect(ws.getDuration()).toBe(4)
      ws.destroy()
    } finally {
      ;(globalThis as any).AudioContext = originalAudioContext
    }
  })
})

describe('dragToSeek: { seekOnDragEnd: true }', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  const createDragged = (dragToSeek: any = { seekOnDragEnd: true }, playing = true) => {
    const ws = createWs({ dragToSeek })
    const media = ws.getMediaElement()!
    Object.defineProperty(media, 'paused', { configurable: true, value: !playing })
    Object.defineProperty(media, 'readyState', { configurable: true, value: 4 })
    media.currentTime = 10
    const setTime = jest.spyOn(ws, 'setTime')
    const renderer = getRenderer()
    const drag = (type: 'start' | 'move' | 'end', relativeX: number) =>
      renderer.dragEventsSignal.set({ type, relativeX })
    return { ws, media, setTime, renderer, drag }
  }

  test.each([true, false])('seeks once, when the drag ends (playing: %s)', (playing) => {
    const { ws, setTime, renderer, drag } = createDragged(undefined, playing)
    const timeOnDragEnd: number[] = []
    ws.on('dragend', () => timeOnDragEnd.push(ws.getCurrentTime()))

    drag('start', 0.1)
    drag('move', 0.2)
    drag('move', 0.3)
    jest.advanceTimersByTime(1000)
    expect(renderer.renderProgress).toHaveBeenLastCalledWith(0.3)
    expect(setTime).not.toHaveBeenCalled()

    drag('end', 0.3)
    jest.advanceTimersByTime(1000)
    expect(setTime.mock.calls).toEqual([[30]])
    expect(timeOnDragEnd).toEqual([30])
  })

  test('playback does not move the cursor during the drag', () => {
    const { ws, media, renderer, drag } = createDragged()
    const onTimeupdate = jest.fn()
    ws.on('timeupdate', onTimeupdate)

    drag('start', 0.1)
    drag('move', 0.5)
    renderer.renderProgress.mockClear()
    media.currentTime = 11
    media.dispatchEvent(new Event('timeupdate'))
    expect(onTimeupdate).toHaveBeenCalledWith(11)
    expect(renderer.renderProgress).not.toHaveBeenCalled()

    drag('end', 0.5)
    expect(renderer.renderProgress).toHaveBeenLastCalledWith(0.5, true)
    media.currentTime = 51
    media.dispatchEvent(new Event('timeupdate'))
    expect(renderer.renderProgress).toHaveBeenLastCalledWith(0.51, true)
  })

  test('the cursor follows playback again when dragToSeek is turned off during a drag', () => {
    const { ws, media, setTime, renderer, drag } = createDragged()

    drag('start', 0.1)
    drag('move', 0.5)
    ws.setOptions({ dragToSeek: false })
    media.dispatchEvent(new Event('timeupdate'))

    expect(renderer.renderProgress).toHaveBeenLastCalledWith(0.1, true)
    expect(setTime).not.toHaveBeenCalled()
  })

  test('does not seek on a drag end when interact is off', () => {
    const { ws, setTime, drag } = createDragged()
    ws.toggleInteraction(false)

    drag('start', 0.1)
    drag('move', 0.5)
    drag('end', 0.5)

    expect(setTime).not.toHaveBeenCalled()
  })

  test.each([true, { debounceTime: 50 }])('dragToSeek: %j still seeks during the drag', (dragToSeek) => {
    const { setTime, drag } = createDragged(dragToSeek)

    drag('start', 0.1)
    drag('move', 0.2)
    jest.advanceTimersByTime(0)
    drag('move', 0.3)
    jest.advanceTimersByTime(0)
    drag('end', 0.3)

    expect(setTime.mock.calls).toEqual([[20], [30]])
  })

  test.each([true, { debounceTime: 1000 }])(
    'dragToSeek: %j seeks once when a drag ends within the debounce window',
    (dragToSeek) => {
      const { ws, setTime, drag } = createDragged(dragToSeek, false)
      const timeOnDragEnd: number[] = []
      ws.on('dragend', () => timeOnDragEnd.push(ws.getCurrentTime()))

      drag('start', 0.1)
      drag('move', 0.2)
      drag('move', 0.3)
      expect(setTime).not.toHaveBeenCalled()

      drag('end', 0.3)
      jest.advanceTimersByTime(1000)
      expect(setTime.mock.calls).toEqual([[30]])
      expect(timeOnDragEnd).toEqual([30])
    },
  )

  test('a drag end does not seek again after the debounce', () => {
    const { setTime, drag } = createDragged(true, false)

    drag('start', 0.1)
    drag('move', 0.3)
    jest.advanceTimersByTime(200)
    expect(setTime.mock.calls).toEqual([[30]])

    setTime.mockClear()
    drag('end', 0.3)
    jest.advanceTimersByTime(200)
    expect(setTime).not.toHaveBeenCalled()
  })

  test('getState().duration follows a second load of peaks and a new duration option', async () => {
    const ws = WaveSurfer.create({ container: document.createElement('div') })
    const { duration } = ws.getState()

    await ws.load('', [[0.5, -0.5]], 10)
    expect(duration.value).toBe(10)

    await ws.load('', [[0.2, -0.2]], 25)
    expect(ws.getDuration()).toBe(25)
    expect(duration.value).toBe(25)

    ws.setOptions({ duration: 40 })
    expect(ws.getDuration()).toBe(40)
    expect(duration.value).toBe(40)

    ws.destroy()
  })

  test('getState().currentTime follows a seek in peaks without a media source', async () => {
    const ws = WaveSurfer.create({ container: document.createElement('div') })
    const { currentTime, progressPercent } = ws.getState()

    await ws.load('', [[0.5, -0.5]], 10)
    ws.setTime(4)
    expect(ws.getCurrentTime()).toBe(4)
    expect(currentTime.value).toBe(4)
    expect(progressPercent.value).toBe(0.4)

    // New audio starts at 0, and so does the state
    await ws.load('', [[0.2, -0.2]], 25)
    expect(ws.getCurrentTime()).toBe(0)
    expect(currentTime.value).toBe(0)

    ws.destroy()
  })
})

describe('a source change while playing', () => {
  const peaks = [[0, 1]]
  const flush = () => new Promise((resolve) => setTimeout(resolve))

  // Like a browser: pause() reports later, and a new source drops that event
  const mimicBrowser = (media: HTMLMediaElement) => {
    const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')!
    let paused = true
    let hasSource = false
    let queued: ReturnType<typeof setTimeout> | undefined
    Object.defineProperty(media, 'paused', { get: () => paused })
    Object.defineProperty(media, 'currentTime', { value: 0, writable: true })
    Object.defineProperty(media, 'src', {
      get: () => src.get!.call(media),
      set: (url: string) => {
        if (hasSource) {
          clearTimeout(queued)
          paused = true
          media.currentTime = 0
        }
        hasSource = true
        src.set!.call(media, url)
      },
    })
    media.play = async () => {
      paused = false
      media.dispatchEvent(new Event('play'))
    }
    media.pause = () => {
      if (!paused) queued = setTimeout(() => media.dispatchEvent(new Event('pause')))
      paused = true
    }
  }

  const createPlaying = async (media?: HTMLMediaElement) => {
    const ws = WaveSurfer.create({ container: document.createElement('div'), media })
    mimicBrowser(ws.getMediaElement()!)
    await ws.load('a.mp3', peaks, 10)
    await ws.play()
    ws.setTime(3)
    const events: string[] = []
    ws.on('ready', () => events.push('ready'))
    ws.on('pause', () => events.push(`pause at ${ws.getCurrentTime()}`))
    return { ws, events }
  }

  describe.each([
    ['our own element', () => undefined],
    ['a media element from the app', () => document.createElement('audio')],
  ])('with %s', (_, createMedia) => {
    test.each([
      ['load()', (ws: WaveSurfer) => ws.load('b.mp3', peaks, 10)],
      ['loadBlob()', (ws: WaveSurfer) => ws.loadBlob(new Blob([], { type: 'audio/wav' }), peaks, 10)],
    ])('%s emits one pause, at the position in the previous track', async (_, load) => {
      URL.createObjectURL = jest.fn(() => 'blob:next')
      URL.revokeObjectURL = jest.fn()
      const { ws, events } = await createPlaying(createMedia())

      await load(ws)
      await flush()

      expect(events).toEqual(['pause at 3', 'ready'])
      expect(ws.getState().isPlaying.value).toBe(false)
      ws.destroy()
    })
  })

  test('a paused player emits no pause', async () => {
    const { ws, events } = await createPlaying()
    ws.pause()
    await flush()
    events.length = 0

    await ws.load('b.mp3', peaks, 10)
    await flush()

    expect(events).toEqual(['ready'])
    ws.destroy()
  })

  test('load() of the same track from a pause listener is the one that stays', async () => {
    const { ws } = await createPlaying()
    const { src } = ws.getMediaElement()!
    let inner: Promise<void> | undefined
    ws.once('pause', () => {
      inner = ws.load(src, peaks, 10)
    })

    await expect(ws.load('b.mp3', peaks, 10)).rejects.toThrow('superseded')
    await inner

    expect(ws.getMediaElement()!.src).toBe(src)
    ws.destroy()
  })

  test('load() from a pause listener that the app added before WaveSurfer runs once', async () => {
    const media = document.createElement('audio')
    let calls = 0
    // The limit ends the recursion that this guards against
    media.addEventListener('pause', () => {
      if (++calls < 10) ws.load('c.mp3', peaks, 10).catch(() => undefined)
    })
    const { ws } = await createPlaying(media)

    await ws.load('b.mp3', peaks, 10).catch(() => undefined)

    expect(calls).toBe(1)
    ws.destroy()
  })

  test('a play() that waits for the first source goes on waiting', async () => {
    const media = document.createElement('audio')
    mimicBrowser(media)
    const ws = WaveSurfer.create({ container: document.createElement('div'), media })
    const onPause = jest.fn()
    ws.on('pause', onPause)
    await ws.play()

    await ws.load('a.mp3', peaks, 10)

    expect(onPause).not.toHaveBeenCalled()
    expect(ws.isPlaying()).toBe(true)
    ws.destroy()
  })

  test('app media that goes on playing emits no pause', async () => {
    const { ws, events } = await createPlaying(document.createElement('audio'))

    await ws.load('', peaks, 10)
    await flush()

    expect(events).toEqual(['ready'])
    expect(ws.isPlaying()).toBe(true)
    ws.destroy()
  })
})
