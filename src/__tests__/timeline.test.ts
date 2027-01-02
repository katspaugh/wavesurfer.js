import TimelinePlugin from '../plugins/timeline.js'
import { signal } from '../reactive/store.js'
import { createEmitter } from './helpers/create-emitter.js'

const createWaveSurfer = (duration = 1, waveformWidth = 100) => {
  const emitter = createEmitter()
  const durationSignal = signal(duration)
  const visibleRangeSignal = signal({ startTime: 0, endTime: duration })
  const wrapper = document.createElement('div')

  Object.defineProperty(wrapper, 'clientWidth', { configurable: true, value: waveformWidth })
  document.body.appendChild(wrapper)

  return {
    ...emitter,
    getDuration: jest.fn(() => duration),
    getScroll: jest.fn(() => 0),
    getState: jest.fn(() => ({ duration: durationSignal })),
    getWidth: jest.fn(() => waveformWidth * 2),
    getWrapper: jest.fn(() => wrapper),
    getRenderer: jest.fn(() => ({
      getVisibleRange: jest.fn(() => visibleRangeSignal),
    })),
  }
}

// The real getVisibleRange() is a read-only ComputedSignal; this fake
// wavesurfer exposes a plain WritableSignal instead so the test can drive it
// directly. Real end-to-end scroll-driven recomputation of visibleRange is
// covered by renderer.test.ts; this test only needs to prove the timeline
// re-subscribed to visibleRange instead of the raw 'scroll' event.
const createInitializedTimeline = (options?: Parameters<typeof TimelinePlugin.create>[0]) => {
  const wavesurfer = createWaveSurfer(options?.duration ?? 1)
  const plugin = TimelinePlugin.create({ duration: 1, ...options })
  plugin._init(wavesurfer as any)
  return { plugin, wavesurfer }
}

describe('TimelinePlugin', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    jest.clearAllMocks()
  })

  test.each([0, -1, NaN, Infinity])('rejects timeInterval %p before mounting', (timeInterval) => {
    const wavesurfer = createWaveSurfer(0)
    const plugin = TimelinePlugin.create({ timeInterval })

    expect(() => plugin._init(wavesurfer as any)).toThrow(RangeError)
    expect(wavesurfer.getWrapper().childElementCount).toBe(0)
  })

  test('waits for the decoded duration when the media reports an infinite one', () => {
    const wavesurfer = createWaveSurfer(Infinity)
    const formatTimeCallback = jest.fn((seconds: number) => {
      // Ends the endless loop if the notches are built too early
      if (seconds > 100) throw new Error('endless timeline')
      return String(seconds)
    })
    const plugin = TimelinePlugin.create({ timeInterval: 1, formatTimeCallback })
    const onReady = jest.fn()
    plugin.on('ready', onReady)

    plugin._init(wavesurfer as any)
    expect(formatTimeCallback).not.toHaveBeenCalled()
    expect(onReady).not.toHaveBeenCalled()

    wavesurfer.getDuration.mockReturnValue(3)
    wavesurfer.emit('redraw')
    expect(wavesurfer.getWrapper().querySelectorAll('[part^="timeline-notch"]')).toHaveLength(3)
    expect(onReady).toHaveBeenCalledTimes(1)
  })

  test('places the notches by the waveform width when a region label sticks out past its end', () => {
    const wavesurfer = createWaveSurfer(10, 500)
    const wrapper = wavesurfer.getWrapper()
    Object.defineProperty(wrapper, 'scrollWidth', { configurable: true, value: 540 })
    const plugin = TimelinePlugin.create({ timeInterval: 5 })

    plugin._init(wavesurfer as any)

    const lefts = Array.from(wrapper.querySelectorAll<HTMLElement>('[part^="timeline-notch"]')).map(
      (el) => el.style.left,
    )
    expect(lefts).toEqual(['0px', '250px'])
    plugin.destroy()
  })

  test('default labels carry rounded seconds into the next minute', () => {
    // With a 0.1s interval the notch times drift (e.g. 119.99999999999801), which used to
    // round to "1:60" instead of "2:00"
    const wavesurfer = createWaveSurfer(181, 1810)
    const plugin = TimelinePlugin.create({
      duration: 181,
      timeInterval: 0.1,
      primaryLabelInterval: 10,
      secondaryLabelInterval: 5,
    })

    plugin._init(wavesurfer as any)

    const labels = Array.from(
      wavesurfer.getWrapper().querySelectorAll<HTMLElement>('[part^="timeline-notch"]'),
      (notch) => notch.textContent,
    ).filter(Boolean)
    expect(labels).toContain('2:00')
    expect(labels).toContain('3:00')
    expect(labels.filter((label) => label?.endsWith(':60'))).toEqual([])
  })

  test.each([
    [1, 0.1, 10],
    [10, 0.1, 100],
    [2.1, 0.01, 210],
    [0.9, 0.3, 3],
  ])('a %ps track with a %ps interval has %p notches and none at its end', (duration, timeInterval, count) => {
    const pxPerSec = 100
    const wavesurfer = createWaveSurfer(duration, duration * pxPerSec)
    const plugin = TimelinePlugin.create({ duration, timeInterval })

    plugin._init(wavesurfer as any)

    const offsets = Array.from(
      wavesurfer.getWrapper().querySelectorAll<HTMLElement>('[part^="timeline-notch"]'),
      (notch) => parseFloat(notch.style.left),
    )
    expect(offsets).toHaveLength(count)
    expect(Math.max(...offsets)).toBeLessThan(duration * pxPerSec)
  })

  test('uses the defaults for options that are undefined', () => {
    const { wavesurfer } = createInitializedTimeline({
      duration: 3,
      height: undefined,
      timeOffset: undefined,
      formatTimeCallback: undefined,
    })

    const notches = wavesurfer.getWrapper().querySelectorAll<HTMLElement>('[part^="timeline-notch"]')
    expect(Array.from(notches, (notch) => notch.style.left)).toHaveLength(3)
    expect(notches[0].textContent).toBe('0')
    expect(wavesurfer.getWrapper().querySelector<HTMLElement>('[part="timeline"]')?.style.height).toBe('20px')
  })

  test('default labels switch to minutes at exactly one minute', () => {
    const wavesurfer = createWaveSurfer(130, 1300)
    const plugin = TimelinePlugin.create({ duration: 130 })

    plugin._init(wavesurfer as any)

    const labels = Array.from(
      wavesurfer.getWrapper().querySelectorAll<HTMLElement>('[part^="timeline-notch"]'),
      (notch) => notch.textContent,
    ).filter(Boolean)
    expect(labels).toEqual(['0', '10', '20', '30', '40', '50', '1:00', '1:10', '1:20', '1:30', '1:40', '1:50', '2:00'])
  })

  test('default labels keep the fraction of a second after the first minute', () => {
    const wavesurfer = createWaveSurfer(71, 7100)
    const plugin = TimelinePlugin.create({ duration: 71, timeInterval: 0.25, primaryLabelInterval: 0.25 })

    plugin._init(wavesurfer as any)

    const labels = Array.from(
      wavesurfer.getWrapper().querySelectorAll<HTMLElement>('[part^="timeline-notch"]'),
      (notch) => notch.textContent,
    )
    expect(labels.slice(238, 246)).toEqual(['59.5', '59.75', '1:00', '1:00.25', '1:00.5', '1:00.75', '1:01', '1:01.25'])
    expect(labels[282]).toBe('1:10.5')
    expect(new Set(labels).size).toBe(labels.length)
  })

  const labelsOf = (wavesurfer: ReturnType<typeof createWaveSurfer>, mode: 'primary' | 'secondary') =>
    Array.from(
      wavesurfer.getWrapper().querySelectorAll<HTMLElement>(`[part~="timeline-notch-${mode}"]`),
      (notch) => notch.textContent,
    )

  test('labels millisecond intervals on the configured cadence', () => {
    const wavesurfer = createWaveSurfer(0.09, 900)
    const plugin = TimelinePlugin.create({
      duration: 0.09,
      timeInterval: 0.005,
      primaryLabelInterval: 0.025,
      secondaryLabelInterval: 0.025,
    })

    plugin._init(wavesurfer as any)

    expect(labelsOf(wavesurfer, 'primary')).toEqual(['0', '0.025', '0.05', '0.075'])
  })

  test('labels intervals that are not a whole number of milliseconds', () => {
    const wavesurfer = createWaveSurfer(0.05, 1000)
    const plugin = TimelinePlugin.create({
      duration: 0.05,
      timeInterval: 0.0025,
      primaryLabelInterval: 0.0125,
      secondaryLabelInterval: 0.0075,
    })

    plugin._init(wavesurfer as any)

    expect(labelsOf(wavesurfer, 'primary')).toEqual(['0', '0.013', '0.025', '0.038'])
    expect(labelsOf(wavesurfer, 'secondary')).toEqual(['0.008', '0.015', '0.023', '0.03', '0.045'])
  })

  test('labels every n-th notch, without the default interval, when a label spacing is set', () => {
    const wavesurfer = createWaveSurfer(25, 1000)
    const plugin = TimelinePlugin.create({
      duration: 25,
      timeInterval: 1,
      primaryLabelSpacing: 4,
      secondaryLabelSpacing: 6,
    })

    plugin._init(wavesurfer as any)

    expect(labelsOf(wavesurfer, 'primary')).toEqual(['0', '4', '8', '12', '16', '20', '24'])
    expect(labelsOf(wavesurfer, 'secondary')).toEqual(['6', '18'])
  })

  test('still labels the notch nearest each interval when notches do not divide it', () => {
    const wavesurfer = createWaveSurfer(3, 300)
    const plugin = TimelinePlugin.create({
      duration: 3,
      timeInterval: 0.333,
      primaryLabelInterval: 1,
      secondaryLabelInterval: 1,
    })

    plugin._init(wavesurfer as any)

    expect(labelsOf(wavesurfer, 'primary')).toEqual(['0', '0.999', '1.998', '2.997'])
  })

  test.each([-2, -30, -86400])('a timeOffset of %p shifts the labels up to the end of the track', (timeOffset) => {
    // 10 s at 10 px/s with a notch and a label every second: they run from -timeOffset at 0 px to 90 px
    const formatTimeCallback = jest.fn((seconds: number) => String(seconds))
    const wavesurfer = createWaveSurfer(10, 100)
    const plugin = TimelinePlugin.create({
      duration: 10,
      timeInterval: 1,
      primaryLabelInterval: 1,
      timeOffset,
      formatTimeCallback,
    })

    plugin._init(wavesurfer as any)

    const labels = Array.from({ length: 10 }, (_, k) => String(k - timeOffset))
    const offsets = Array.from(
      wavesurfer.getWrapper().querySelectorAll<HTMLElement>('[part~="timeline-notch"]'),
      (notch) => parseFloat(notch.style.left),
    )
    expect(labelsOf(wavesurfer, 'primary')).toEqual(labels)
    expect(offsets).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90])
    // The labels that would sit left of the waveform are not built at all
    expect(formatTimeCallback.mock.calls.map(([seconds]) => String(seconds))).toEqual(labels)
  })

  test('keeps the notch at the start of the track when the offset divided by the interval rounds up', () => {
    // 3 * 0.1 is 0.30000000000000004, and that divided by 0.1 is 3.0000000000000004, not 3
    const timeOffset = -3 * 0.1
    const wavesurfer = createWaveSurfer(1, 100)
    const plugin = TimelinePlugin.create({ duration: 1, timeInterval: 0.1, timeOffset })

    plugin._init(wavesurfer as any)

    const offsets = Array.from(
      wavesurfer.getWrapper().querySelectorAll<HTMLElement>('[part~="timeline-notch"]'),
      (notch) => parseFloat(notch.style.left),
    )
    expect(offsets).toHaveLength(10)
    expect(offsets[0]).toBe(0)
  })

  test('keeps the first label when the notch time rounds just below the offset', () => {
    // 3 * 0.3 is 0.8999999999999999, just short of 0.9
    const wavesurfer = createWaveSurfer(0.9, 90)
    const plugin = TimelinePlugin.create({ timeInterval: 0.3, primaryLabelSpacing: 1, timeOffset: -0.9 })

    plugin._init(wavesurfer as any)

    expect(labelsOf(wavesurfer, 'primary')).toEqual(['0.9', '1.2', '1.5'])
    const first = wavesurfer.getWrapper().querySelector<HTMLElement>('[part~="timeline-notch"]')
    expect(first?.style.left).toBe('0px')
  })

  test('preserves high precision offsets for notch positions', () => {
    const wavesurfer = createWaveSurfer(1, 100)
    const plugin = TimelinePlugin.create({
      duration: 1,
      timeInterval: 0.333,
      timeOffset: 0.001,
      primaryLabelInterval: 10,
      secondaryLabelInterval: 10,
    })

    plugin._init(wavesurfer as any)

    const notches = wavesurfer.getWrapper().querySelectorAll<HTMLElement>('[part^="timeline-notch"]')
    expect(notches).toHaveLength(4)
    const offsets = Array.from(notches, (notch) => parseFloat(notch.style.left))

    expect(offsets[0]).toBeCloseTo(0.1)
    expect(offsets[1]).toBeCloseTo(33.4)
    expect(offsets[2]).toBeCloseTo(66.7)
    expect(offsets[3]).toBeCloseTo(100)
  })

  // ADAPTED (private-internal poke): the original spied on the plugin's
  // private `updateVisibleNotches` method, which no longer exists as an
  // instance member post-port (it's a setup()-local closure). Adapted to
  // pin the same observable claim -- firing the visibleRange signal
  // re-windows notch visibility using the CURRENT getScroll()/getWidth()
  // mock values -- via the DOM instead of a spy: change what getWidth()
  // returns *after* init (so a stale, init-time window would keep both
  // notches visible), confirm nothing moves until the signal actually
  // fires, then fire it and confirm the now-out-of-window notch is pruned.
  test('re-windows notches when visibleRange changes rather than on raw scroll math', () => {
    const wavesurfer = createWaveSurfer(1, 100)
    const plugin = TimelinePlugin.create({ duration: 1, timeInterval: 0.5 })
    plugin._init(wavesurfer as any)

    const notchAt0 = wavesurfer.getWrapper().querySelector<HTMLElement>('[part^="timeline-notch"][style*="left: 0px"]')
    const notchAt50 = wavesurfer
      .getWrapper()
      .querySelector<HTMLElement>('[part^="timeline-notch"][style*="left: 50px"]')
    expect(notchAt0).not.toBeNull()
    expect(notchAt50).not.toBeNull()
    // Both start out visible: getScroll()=0, getWidth()=200 (waveformWidth * 2).
    expect(notchAt0?.isConnected).toBe(true)
    expect(notchAt50?.isConnected).toBe(true)

    // Shrink the live window so the notch at offset 50 falls outside it.
    // Changing the mock alone must not move anything yet.
    wavesurfer.getWidth = jest.fn(() => 30)
    expect(notchAt50?.isConnected).toBe(true)

    wavesurfer.getRenderer().getVisibleRange().set({ startTime: 10, endTime: 20 })

    expect(notchAt0?.isConnected).toBe(true)
    expect(notchAt50?.isConnected).toBe(false)
  })

  test('keeps overlapping notches and handles jumps, empty windows and redraws with an offset', () => {
    const wavesurfer = createWaveSurfer(100, 1000)
    wavesurfer.getWidth.mockReturnValue(30)
    const plugin = TimelinePlugin.create({ timeInterval: 1, timeOffset: -0.5 })
    plugin._init(wavesurfer as any)

    const offsets = () =>
      Array.from(wavesurfer.getWrapper().querySelectorAll<HTMLElement>('[part~="timeline-notch"]'), (notch) =>
        parseFloat(notch.style.left),
      ).sort((a, b) => a - b)
    const scroll = (left: number) => {
      wavesurfer.getScroll.mockReturnValue(left)
      wavesurfer
        .getRenderer()
        .getVisibleRange()
        .set({ startTime: left / 10, endTime: (left + 30) / 10 })
    }

    expect(offsets()).toEqual([5, 15, 25])
    const shared = wavesurfer.getWrapper().querySelector('[part~="timeline-notch"][style*="left: 15px"]')
    scroll(15)
    expect(offsets()).toEqual([15, 25, 35])
    expect(shared?.isConnected).toBe(true)
    scroll(975)
    expect(offsets()).toEqual([975, 985, 995])
    // Past the last notch, the one labelled 100 at 99.5 s
    scroll(996)
    expect(offsets()).toEqual([])
    scroll(5)
    expect(offsets()).toEqual([5, 15, 25])
    wavesurfer.emit('redraw')
    expect(offsets()).toEqual([5, 15, 25])
    scroll(955)
    expect(offsets()).toEqual([955, 965, 975])
  })

  test('a wide notch clipped on the right does not hide a later tick that still fits', () => {
    const wavesurfer = createWaveSurfer(10, 100)
    wavesurfer.getWidth.mockReturnValue(20)
    const plugin = TimelinePlugin.create({ timeInterval: 1 })
    const width = jest.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.style.left === '0px' ? 20 : 0
    })
    try {
      plugin._init(wavesurfer as any)
    } finally {
      width.mockRestore()
    }

    const offsets = () =>
      Array.from(wavesurfer.getWrapper().querySelectorAll<HTMLElement>('[part~="timeline-notch"]'), (n) => n.style.left)
    expect(offsets()).toEqual(['10px'])
    wavesurfer.getWidth.mockReturnValue(21)
    wavesurfer.getRenderer().getVisibleRange().set({ startTime: 0, endTime: 2.1 })
    expect(offsets().sort()).toEqual(['0px', '10px', '20px'])
    wavesurfer.getWidth.mockReturnValue(20)
    wavesurfer.getRenderer().getVisibleRange().set({ startTime: 0, endTime: 2 })
    expect(offsets()).toEqual(['10px'])
  })

  // ADAPTED (private-internal poke): same `updateVisibleNotches` spy removed
  // as above. The first assertion (no 'scroll' subscription registered) is
  // unmodified and is, on its own, sufficient to prove the plugin can't be
  // driven by the raw 'scroll' event -- there's nothing to fire. The
  // dropped second half (`spy not called`) is now covered by the previous
  // test's boundary check, which shows the re-window path only reacts to
  // the visibleRange signal.
  test('does not re-window notches on the raw wavesurfer "scroll" event anymore', () => {
    const { wavesurfer } = createInitializedTimeline()

    // Find the listener the plugin registered for 'scroll' via wavesurfer.on
    // (still present for other consumers) and confirm firing it no longer
    // drives updateVisibleNotches -- only visibleRange does.
    const onCalls = (wavesurfer.on as jest.Mock).mock.calls
    const scrollListenerCall = onCalls.find(([event]) => event === 'scroll')
    expect(scrollListenerCall).toBeUndefined()
  })

  // ADAPTED (private-internal poke): the original spied on
  // `updateVisibleNotches` and asserted its exact call args, including a
  // read of the private `currentTimeline` field. Neither exists post-port.
  // Adapted to pin the same invariant -- the re-window uses
  // getScroll() + getWidth() (padding-adjusted), not some other bounds --
  // via a DOM boundary: place notches exactly either side of the padding-
  // adjusted scrollRight (160 = getScroll() 10 + getWidth() 150) and confirm
  // only the one strictly inside the window survives after the signal fires.
  test('scroll-driven notch window uses the padding-adjusted getWidth(), consistent with virtualAppend', () => {
    // Renderer.getWidth() returns clientWidth minus the container's inline
    // padding (see renderer.ts's getWidth()/containerInlinePadding). Simulate
    // non-zero container padding by making getWidth() smaller than a raw,
    // unpadded viewport width would be. virtualAppend()'s initial-visibility
    // check already used getScroll() + getWidth() for this reason; the
    // scroll-driven effect must compute the SAME window, not fall back to an
    // unpadded bounds value (as the legacy 'scroll' event used to report).
    // duration=20, waveformWidth=200 => pxPerSec=10, so integer notch indices
    // land on exact, drift-free pixel offsets (i * 10) -- unlike a fractional
    // timeInterval, which would accumulate floating-point error across the
    // repeated `i += timeInterval` loop and make an exact "left: 150px"
    // string match unreliable.
    const wavesurfer = createWaveSurfer(20, 200)
    // Start with a generous window so both boundary notches render visible
    // at init time, before the padding-adjusted width kicks in.
    wavesurfer.getWidth = jest.fn(() => 1000)
    wavesurfer.getScroll = jest.fn(() => 10)

    const plugin = TimelinePlugin.create({ duration: 20, timeInterval: 1, timeOffset: 0 })
    plugin._init(wavesurfer as any)

    const wrapper = wavesurfer.getWrapper()
    const notchAt150 = wrapper.querySelector<HTMLElement>('[part^="timeline-notch"][style*="left: 150px"]')
    const notchAt160 = wrapper.querySelector<HTMLElement>('[part^="timeline-notch"][style*="left: 160px"]')
    expect(notchAt150).not.toBeNull()
    expect(notchAt160).not.toBeNull()
    expect(notchAt150?.isConnected).toBe(true)
    expect(notchAt160?.isConnected).toBe(true)

    const paddingAdjustedWidth = 150 // e.g. a 200px-wide container with 50px of inline padding
    wavesurfer.getWidth = jest.fn(() => paddingAdjustedWidth)

    wavesurfer.getRenderer().getVisibleRange().set({ startTime: 0.1, endTime: 0.9 })

    // scrollRight = getScroll() 10 + getWidth() 150 = 160. The notch at 150
    // is strictly inside (150 < 160) and stays; the notch at exactly 160 is
    // not (160 < 160 is false) and is pruned. If the re-window had instead
    // used an unpadded bounds value, both would still be inside and the
    // notch at 160 would incorrectly remain.
    expect(notchAt150?.isConnected).toBe(true)
    expect(notchAt160?.isConnected).toBe(false)
  })

  // Notch widths must be measured AFTER the notch is inserted into the
  // document: a detached element's clientWidth is always 0, which made the
  // label-culling condition (`start + width < scrollRight`) degenerate — a
  // notch whose label sticks out past the visible window was never culled.
  // jsdom also reports 0 for connected elements, so simulate real browser
  // behavior with a prototype getter keyed on connectedness.
  test('culls a notch whose measured width overflows the visible window (width measured after insertion)', () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get(this: HTMLElement) {
        return this.isConnected ? 20 : 0
      },
    })

    try {
      const wavesurfer = createWaveSurfer(1, 100)
      // Visible window: [0, 60). pxPerSec = 100, so notches land at 0 and 50.
      wavesurfer.getWidth = jest.fn(() => 60)

      const plugin = TimelinePlugin.create({ duration: 1, timeInterval: 0.5 })
      plugin._init(wavesurfer as any)

      const wrapper = wavesurfer.getWrapper()
      const notchAt0 = wrapper.querySelector<HTMLElement>('[part^="timeline-notch"][style*="left: 0px"]')
      const notchAt50 = wrapper.querySelector<HTMLElement>('[part^="timeline-notch"][style*="left: 50px"]')

      // 0 + 20 < 60: stays. 50 + 20 < 60 is false: must be culled — with the
      // detached (0-width) measurement it incorrectly stayed visible.
      expect(notchAt0).not.toBeNull()
      expect(notchAt50).toBeNull()
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalDescriptor)
      } else {
        delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth
      }
    }
  })

  // ADAPTED (private-internal poke): the original read the private
  // `notchElements`/`currentTimeline` fields directly. Neither exists
  // post-port (they're setup()-local closure state, discarded with the
  // scope on destroy). Adapted to the equivalent DOM-observable claim: the
  // timeline wrapper (and its notches) is detached from the container on
  // destroy, i.e. nothing the plugin rendered is left behind.
  test('removes the timeline DOM on destroy', () => {
    const wavesurfer = createWaveSurfer(1, 100)
    const plugin = TimelinePlugin.create({ duration: 1 })

    plugin._init(wavesurfer as any)

    const wrapper = wavesurfer.getWrapper()
    expect(wrapper.querySelectorAll('[part^="timeline-notch"]').length).toBeGreaterThan(0)
    expect(wrapper.querySelector('[part="timeline-wrapper"]')).not.toBeNull()

    plugin.destroy()

    expect(wrapper.querySelector('[part="timeline-wrapper"]')).toBeNull()
    expect(wrapper.querySelectorAll('[part^="timeline-notch"]').length).toBe(0)
  })
})

// #3551: a top timeline used to be drawn over the top of the waveform, so high peaks ran under its
// labels. It now reserves its own height above the waveform as padding on the scroll container.
describe('TimelinePlugin top timeline (insertPosition: beforebegin)', () => {
  // The real wrapper sits in a scroll container and holds the waveform's canvases div, which a
  // 'beforebegin' timeline is inserted in front of.
  const createWaveSurferInScrollContainer = () => {
    const wavesurfer = createWaveSurfer(1, 100)
    const wrapper = wavesurfer.getWrapper()
    wrapper.appendChild(document.createElement('div'))
    const scrollContainer = document.createElement('div')
    document.body.appendChild(scrollContainer)
    scrollContainer.appendChild(wrapper)
    return { wavesurfer, scrollContainer }
  }
  const timelineIn = (wrapper: HTMLElement, index: number) =>
    wrapper.querySelectorAll<HTMLElement>('[part="timeline"]')[index]

  afterEach(() => {
    document.body.innerHTML = ''
    jest.clearAllMocks()
  })

  test('reserves its height above the waveform and sits in that space', () => {
    const { wavesurfer, scrollContainer } = createWaveSurferInScrollContainer()
    const plugin = TimelinePlugin.create({ duration: 1, height: 20, insertPosition: 'beforebegin' })
    plugin._init(wavesurfer as any)

    expect(scrollContainer.style.paddingTop).toBe('20px')
    expect(timelineIn(wavesurfer.getWrapper(), 0).style.top).toBe('-20px')

    plugin.destroy()
    expect(scrollContainer.style.paddingTop).toBe('')
  })

  test('stacks several top timelines above each other', () => {
    const { wavesurfer, scrollContainer } = createWaveSurferInScrollContainer()
    const first = TimelinePlugin.create({ duration: 1, height: 20, insertPosition: 'beforebegin' })
    const second = TimelinePlugin.create({ duration: 1, height: 10, insertPosition: 'beforebegin' })
    first._init(wavesurfer as any)
    second._init(wavesurfer as any)

    expect(scrollContainer.style.paddingTop).toBe('30px')
    const tops = Array.from(
      wavesurfer.getWrapper().querySelectorAll<HTMLElement>('[part="timeline"]'),
      (t) => t.style.top,
    )
    expect(tops.sort()).toEqual(['-20px', '-30px'])

    second.destroy()
    expect(scrollContainer.style.paddingTop).toBe('20px')
    first.destroy()
    expect(scrollContainer.style.paddingTop).toBe('')
  })

  test('keeps the remaining timelines above the waveform when they are destroyed in any order', () => {
    const { wavesurfer, scrollContainer } = createWaveSurferInScrollContainer()
    const first = TimelinePlugin.create({ duration: 1, height: 20, insertPosition: 'beforebegin' })
    const second = TimelinePlugin.create({ duration: 1, height: 10, insertPosition: 'beforebegin' })
    first._init(wavesurfer as any)
    second._init(wavesurfer as any)
    // DOM order isn't registration order, so find each timeline by its height
    const timelines = Array.from(wavesurfer.getWrapper().querySelectorAll<HTMLElement>('[part="timeline"]'))
    const firstEl = timelines.find((el) => el.style.height === '20px') as HTMLElement
    const secondEl = timelines.find((el) => el.style.height === '10px') as HTMLElement
    expect(firstEl.style.top).toBe('-20px')
    expect(secondEl.style.top).toBe('-30px')

    // The one registered first goes first: the survivor must close up against the waveform
    // instead of staying at its old, now out-of-padding, offset.
    first.destroy()
    expect(scrollContainer.style.paddingTop).toBe('10px')
    expect(secondEl.style.top).toBe('-10px')

    second.destroy()
    expect(scrollContainer.style.paddingTop).toBe('')
  })

  test('keeps stylesheet padding on the scroll container while a top timeline is active', () => {
    const { wavesurfer, scrollContainer } = createWaveSurferInScrollContainer()
    // e.g. a page styling the public ::part(scroll) surface; no inline declaration at all
    const style = document.createElement('style')
    style.textContent = '.styled { padding-top: 8px }'
    document.head.appendChild(style)
    scrollContainer.className = 'styled'

    const plugin = TimelinePlugin.create({ duration: 1, height: 20, insertPosition: 'beforebegin' })
    plugin._init(wavesurfer as any)
    expect(scrollContainer.style.paddingTop).toBe('28px')
    // Important, or the page's own ::part(scroll) rule (an outer tree context) would beat this
    // inline value in a real browser and leave the timeline clipped above the container.
    expect(scrollContainer.style.getPropertyPriority('padding-top')).toBe('important')
    // The timeline sits against the waveform, below the page's own 8px
    expect(wavesurfer.getWrapper().querySelector<HTMLElement>('[part="timeline"]')?.style.top).toBe('-20px')

    plugin.destroy()
    expect(scrollContainer.style.paddingTop).toBe('')
    style.remove()
  })

  test('follows the page padding when it changes after init (e.g. a media query), on resize and on redraw', () => {
    const { wavesurfer, scrollContainer } = createWaveSurferInScrollContainer()
    const style = document.createElement('style')
    style.textContent = '.styled { padding-top: 8px }'
    document.head.appendChild(style)
    scrollContainer.className = 'styled'

    const plugin = TimelinePlugin.create({ duration: 1, height: 20, insertPosition: 'beforebegin' })
    plugin._init(wavesurfer as any)
    expect(scrollContainer.style.paddingTop).toBe('28px')

    // The page's padding changes; our own important value hides it until the next re-measure
    style.textContent = '.styled { padding-top: 14px }'
    expect(scrollContainer.style.paddingTop).toBe('28px')
    window.dispatchEvent(new Event('resize'))
    expect(scrollContainer.style.paddingTop).toBe('34px')

    style.textContent = '.styled { padding-top: 2px }'
    wavesurfer.emit('redraw')
    expect(scrollContainer.style.paddingTop).toBe('22px')

    // Still gives everything back at the end
    plugin.destroy()
    expect(scrollContainer.style.paddingTop).toBe('')
    style.remove()
  })

  test('re-measures the shared stack once per event, and the next timeline takes over when the first is destroyed', () => {
    const { wavesurfer, scrollContainer } = createWaveSurferInScrollContainer()
    const style = document.createElement('style')
    style.textContent = '.styled { padding-top: 8px }'
    document.head.appendChild(style)
    scrollContainer.className = 'styled'

    const plugins = [20, 10, 10].map((height) =>
      TimelinePlugin.create({ duration: 1, height, insertPosition: 'beforebegin' }),
    )
    plugins.forEach((plugin) => plugin._init(wavesurfer as any))
    expect(scrollContainer.style.paddingTop).toBe('48px')

    // Each timeline listens for resize, but they share one stack: one event, one measurement
    const computedStyle = jest.spyOn(window, 'getComputedStyle')
    window.dispatchEvent(new Event('resize'))
    expect(computedStyle).toHaveBeenCalledTimes(1)

    // The first one goes away: the next becomes responsible, so the page's padding is still followed
    plugins[0].destroy()
    style.textContent = '.styled { padding-top: 14px }'
    computedStyle.mockClear()
    window.dispatchEvent(new Event('resize'))
    expect(computedStyle).toHaveBeenCalledTimes(1)
    expect(scrollContainer.style.paddingTop).toBe('34px')

    computedStyle.mockRestore()
    plugins.slice(1).forEach((plugin) => plugin.destroy())
    expect(scrollContainer.style.paddingTop).toBe('')
    style.remove()
  })

  test('re-measuring keeps the original inline padding as the base', () => {
    const { wavesurfer, scrollContainer } = createWaveSurferInScrollContainer()
    scrollContainer.style.paddingTop = '6px'

    const plugin = TimelinePlugin.create({ duration: 1, height: 20, insertPosition: 'beforebegin' })
    plugin._init(wavesurfer as any)
    expect(scrollContainer.style.paddingTop).toBe('26px')

    window.dispatchEvent(new Event('resize'))
    expect(scrollContainer.style.paddingTop).toBe('26px')

    plugin.destroy()
    expect(scrollContainer.style.paddingTop).toBe('6px')
  })

  test('restores the original inline padding when the last top timeline is destroyed', () => {
    const { wavesurfer, scrollContainer } = createWaveSurferInScrollContainer()
    scrollContainer.style.setProperty('padding-top', '6px', 'important')

    const plugin = TimelinePlugin.create({ duration: 1, height: 20, insertPosition: 'beforebegin' })
    plugin._init(wavesurfer as any)
    expect(scrollContainer.style.paddingTop).toBe('26px')

    plugin.destroy()
    expect(scrollContainer.style.paddingTop).toBe('6px')
    expect(scrollContainer.style.getPropertyPriority('padding-top')).toBe('important')
  })

  test('leaves the scroll container alone for a bottom timeline', () => {
    const { wavesurfer, scrollContainer } = createWaveSurferInScrollContainer()
    TimelinePlugin.create({ duration: 1 })._init(wavesurfer as any)
    expect(scrollContainer.style.paddingTop).toBe('')
  })

  test('reserves no space when the top timeline is in its own container', () => {
    const { wavesurfer, scrollContainer } = createWaveSurferInScrollContainer()
    const container = document.createElement('div')
    container.appendChild(document.createElement('div'))
    document.body.appendChild(container)
    TimelinePlugin.create({ duration: 1, container, insertPosition: 'beforebegin' })._init(wavesurfer as any)

    expect(scrollContainer.style.paddingTop).toBe('')
    expect(timelineIn(container, 0).style.top).toBe('0px')
  })
})

describe('TimelinePlugin duration option without audio', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    jest.clearAllMocks()
  })

  test('renders notches from the duration option when no audio is loaded (getDuration() === 0)', () => {
    const wavesurfer = createWaveSurfer(0, 100)
    const plugin = TimelinePlugin.create({
      duration: 1,
      timeInterval: 0.25,
      primaryLabelInterval: 10,
      secondaryLabelInterval: 10,
    })

    plugin._init(wavesurfer as any)

    // getDuration() returns 0 (a number, not nullish) before any audio
    // loads; the duration option must take over -- previously the `??`
    // fallback made it dead code and rendered an empty timeline.
    const notches = wavesurfer.getWrapper().querySelectorAll<HTMLElement>('[part^="timeline-notch"]')
    expect(notches.length).toBeGreaterThan(0)
    plugin.destroy()
  })
})
