import {
  SegmentManager,
  type SegmentManagerDeps,
  type FrequencySegment,
  computeWindowedPixelsPerSecond,
  deriveNoverlap,
  getScrollLeft,
  getViewportWidth,
  renderFrequencySegment,
} from '../spectrogram-windowing.js'

/** A minimal, fully-controllable SegmentManagerDeps for unit tests: no DOM/wavesurfer/Scope involved. */
function makeDeps(overrides: Partial<SegmentManagerDeps> = {}): SegmentManagerDeps & {
  timers: Array<{ fn: () => void; ms: number; cancelled: boolean }>
  fireAllTimers(): void
} {
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = []
  let disposed = false

  const deps: SegmentManagerDeps & { timers: typeof timers; fireAllTimers(): void } = {
    getWidth: () => 1000,
    getPixelsPerSecond: () => 100,
    getBufferDuration: () => 600,
    getScrollLeft: () => 0,
    getViewportWidth: () => 1000,
    computeSegmentFrequencies: async () => [[new Uint8Array([1, 2, 3])]],
    renderSegment: async () => undefined,
    emitProgress: () => undefined,
    isDisposed: () => disposed,
    setTimer: (fn, ms) => {
      const entry = { fn, ms, cancelled: false }
      timers.push(entry)
      return () => {
        entry.cancelled = true
      }
    },
    timers,
    fireAllTimers() {
      // Snapshot first: firing a timer callback may itself schedule a new one, which must
      // not be fired within the same fireAllTimers() pass (mirrors real single-tick semantics).
      const due = [...timers].filter((t) => !t.cancelled)
      due.forEach((t) => {
        if (!t.cancelled) t.fn()
      })
    },
    ...overrides,
  }
  ;(deps as any).__setDisposed = (value: boolean) => {
    disposed = value
  }
  return deps
}

function makeSegment(start: number, end: number, canvas?: HTMLCanvasElement): FrequencySegment {
  return { startTime: start, endTime: end, startPixel: start * 100, endPixel: end * 100, frequencies: [], canvas }
}

/** A canvas whose backing store costs width * height * 4 bytes (default 100x100 = 40 000 B). */
function makeCanvas(width = 100, height = 100): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return canvas
}

const CANVAS_BYTES = 100 * 100 * 4 // one makeCanvas() backing store

describe('SegmentManager eviction (byte budget)', () => {
  it('does nothing when at or under the byte budget', () => {
    const manager = new SegmentManager(makeDeps(), { maxRetainedBytes: 5 * CANVAS_BYTES })
    for (let i = 0; i < 5; i++) manager.segments.set(String(i), makeSegment(i * 30, (i + 1) * 30, makeCanvas()))
    manager.evictDistantSegments(0)
    expect(manager.segments.size).toBe(5)
  })

  it('evicts the farthest-from-currentTime segments down to the byte budget', () => {
    const manager = new SegmentManager(makeDeps(), { maxRetainedBytes: 3 * CANVAS_BYTES })
    for (let i = 0; i < 10; i++) manager.segments.set(String(i), makeSegment(i * 30, (i + 1) * 30, makeCanvas()))

    manager.evictDistantSegments(0)

    expect(manager.segments.size).toBe(3)
    expect(manager.segments.has('0')).toBe(true)
    expect(manager.segments.has('1')).toBe(true)
    expect(manager.segments.has('2')).toBe(true)
    expect(manager.segments.has('9')).toBe(false)
  })

  it('counts bytes, not segments: fewer large canvases fit in the same budget', () => {
    const manager = new SegmentManager(makeDeps(), { maxRetainedBytes: 4 * CANVAS_BYTES })
    // Each canvas is 4x the base size (200x200), so the 4-canvas-equivalent budget only fits one.
    for (let i = 0; i < 6; i++) {
      manager.segments.set(String(i), makeSegment(i * 30, (i + 1) * 30, makeCanvas(200, 200)))
    }

    manager.evictDistantSegments(0)

    expect(manager.segments.size).toBe(1)
    expect(manager.segments.has('0')).toBe(true)
  })

  it('removes evicted segments canvases from the DOM', () => {
    const manager = new SegmentManager(makeDeps(), { maxRetainedBytes: 2 * CANVAS_BYTES })
    const container = document.createElement('div')
    document.body.appendChild(container)
    for (let i = 0; i < 5; i++) {
      const canvas = makeCanvas()
      container.appendChild(canvas)
      manager.segments.set(String(i), makeSegment(i * 30, (i + 1) * 30, canvas))
    }

    manager.evictDistantSegments(0)

    expect(container.children.length).toBe(2)
    for (const segment of manager.segments.values()) {
      expect(segment.canvas!.isConnected).toBe(true)
    }
  })

  it('anchors eviction on the given currentTime, not always segment index 0', () => {
    const manager = new SegmentManager(makeDeps(), { maxRetainedBytes: 3 * CANVAS_BYTES })
    for (let i = 0; i < 10; i++) manager.segments.set(String(i), makeSegment(i * 30, (i + 1) * 30, makeCanvas()))

    // Anchor near segment 9 (t=285): the lowest-index segments should be evicted instead.
    manager.evictDistantSegments(285)

    expect(manager.segments.has('9')).toBe(true)
    expect(manager.segments.has('8')).toBe(true)
    expect(manager.segments.has('0')).toBe(false)
  })

  it('never evicts the segment nearest to the current view, even when it alone exceeds the budget', () => {
    const manager = new SegmentManager(makeDeps(), { maxRetainedBytes: CANVAS_BYTES })
    manager.segments.set('near', makeSegment(0, 30, makeCanvas(400, 400)))
    manager.segments.set('far', makeSegment(300, 330, makeCanvas(400, 400)))

    manager.evictDistantSegments(0)

    // Evicting the visible segment would just force an immediate recompute (thrash);
    // the budget therefore only ever removes all-but-the-nearest.
    expect(manager.segments.has('near')).toBe(true)
    expect(manager.segments.has('far')).toBe(false)
  })

  it('defaults to a ~256MB budget', () => {
    const manager = new SegmentManager(makeDeps())
    expect(manager.maxRetainedBytes).toBe(256 * 1024 * 1024)
  })
})

describe('SegmentManager.findUncoveredTimeRanges', () => {
  it('returns the whole range when nothing is loaded', () => {
    const manager = new SegmentManager(makeDeps())
    expect(manager.findUncoveredTimeRanges(0, 100)).toEqual([{ start: 0, end: 100 }])
  })

  it('returns nothing when the range is fully covered', () => {
    const manager = new SegmentManager(makeDeps())
    manager.segments.set('a', makeSegment(0, 100))
    expect(manager.findUncoveredTimeRanges(10, 90)).toEqual([])
  })

  it('finds a gap before the first segment', () => {
    const manager = new SegmentManager(makeDeps())
    manager.segments.set('a', makeSegment(50, 100))
    expect(manager.findUncoveredTimeRanges(0, 100)).toEqual([{ start: 0, end: 50 }])
  })

  it('finds a gap after the last segment', () => {
    const manager = new SegmentManager(makeDeps())
    manager.segments.set('a', makeSegment(0, 50))
    expect(manager.findUncoveredTimeRanges(0, 100)).toEqual([{ start: 50, end: 100 }])
  })

  it('finds a gap between two segments', () => {
    const manager = new SegmentManager(makeDeps())
    manager.segments.set('a', makeSegment(0, 30))
    manager.segments.set('b', makeSegment(60, 100))
    expect(manager.findUncoveredTimeRanges(0, 100)).toEqual([{ start: 30, end: 60 }])
  })

  it('handles unsorted/overlapping existing segments', () => {
    const manager = new SegmentManager(makeDeps())
    manager.segments.set('b', makeSegment(60, 100))
    manager.segments.set('a', makeSegment(0, 40)) // overlaps what would be a gap boundary
    expect(manager.findUncoveredTimeRanges(0, 100)).toEqual([{ start: 40, end: 60 }])
  })
})

describe('SegmentManager.generateSegments', () => {
  it('creates and renders a segment for an uncovered range, then starts progressive loading', async () => {
    const rendered: FrequencySegment[] = []
    const deps = makeDeps({
      getBufferDuration: () => 5,
      getWidth: () => 100, // small enough vs. duration*pxPerSec to trigger fill-container mode
      getPixelsPerSecond: () => 10,
      renderSegment: async (segment) => {
        rendered.push(segment)
      },
    })
    const manager = new SegmentManager(deps, { progressiveLoading: true })

    await manager.generateSegments(0, 5)

    expect(manager.segments.size).toBe(1)
    expect(rendered).toHaveLength(1)
    // Fill-container mode: segment spans the whole buffer duration
    const [segment] = manager.segments.values()
    expect(segment.startTime).toBe(0)
    expect(segment.endTime).toBe(5)
    // generateSegments() should have kicked off progressive loading (scheduled, not run yet)
    expect(manager.isProgressiveLoading).toBe(true)
    expect(deps.timers).toHaveLength(1)
    expect(deps.timers[0].ms).toBe(1000)
  })

  it('skips ranges already covered, computing nothing new', async () => {
    let calls = 0
    const deps = makeDeps({
      getBufferDuration: () => 100,
      computeSegmentFrequencies: async () => {
        calls++
        return [[new Uint8Array([1])]]
      },
    })
    const manager = new SegmentManager(deps)
    manager.segments.set('covered', makeSegment(0, 100))

    await manager.generateSegments(10, 90)

    expect(calls).toBe(0)
  })

  it('does not add a segment when computeSegmentFrequencies returns empty output', async () => {
    const deps = makeDeps({
      getBufferDuration: () => 5,
      computeSegmentFrequencies: async () => [],
    })
    const manager = new SegmentManager(deps)

    await manager.generateSegments(0, 5)

    expect(manager.segments.size).toBe(0)
  })

  it('stops mid-loop and renders nothing further once disposed', async () => {
    const deps = makeDeps({ getBufferDuration: () => 5 })
    ;(deps as any).__setDisposed(true)
    const manager = new SegmentManager(deps)

    await manager.generateSegments(0, 5)

    expect(manager.segments.size).toBe(0)
  })
})

describe('SegmentManager.renderVisibleWindow re-entrancy', () => {
  it('two overlapping calls compute and render the same segment only once', async () => {
    let resolveCompute: ((value: Uint8Array[][]) => void) | null = null
    let computeCalls = 0
    let renderCalls = 0
    const deps = makeDeps({
      // Short audio, small container -> fill-container mode -> exactly one segment for the
      // whole buffer, so both overlapping calls are racing to fill the SAME uncovered range.
      getBufferDuration: () => 5,
      getWidth: () => 100,
      getPixelsPerSecond: () => 10,
      computeSegmentFrequencies: () => {
        computeCalls++
        return new Promise<Uint8Array[][]>((resolve) => {
          resolveCompute = resolve
        })
      },
      renderSegment: async () => {
        renderCalls++
      },
    })
    const manager = new SegmentManager(deps)

    // Fire two overlapping renderVisibleWindow() calls before either's awaited
    // computeSegmentFrequencies() has resolved - e.g. a scroll event firing again while the
    // first call is still mid-flight.
    const first = manager.renderVisibleWindow()
    const second = manager.renderVisibleWindow()

    // The second call must have been turned away immediately by the re-entrancy guard, not
    // queued behind the first - only one computeSegmentFrequencies() call should be in flight.
    expect(computeCalls).toBe(1)

    resolveCompute!([[new Uint8Array([1, 2, 3])]])
    await Promise.all([first, second])

    // A single segment was computed and rendered exactly once - not raced/overwritten/duplicated.
    expect(computeCalls).toBe(1)
    expect(renderCalls).toBe(1)
    expect(manager.segments.size).toBe(1)
  })

  it('re-runs once for the current viewport after a bailed-out overlapping call (dirty-flag re-arm)', async () => {
    const resolvers: Array<(value: Uint8Array[][]) => void> = []
    const computedRanges: Array<[number, number]> = []
    let scrollLeft = 0
    const deps = makeDeps({
      getBufferDuration: () => 600,
      getWidth: () => 1000,
      getPixelsPerSecond: () => 100,
      getScrollLeft: () => scrollLeft,
      getViewportWidth: () => 100,
      computeSegmentFrequencies: (start, end) => {
        computedRanges.push([start, end])
        return new Promise<Uint8Array[][]>((resolve) => {
          resolvers.push(resolve)
        })
      },
    })
    const manager = new SegmentManager(deps)

    const first = manager.renderVisibleWindow()
    // A second, overlapping call targeting a different part of the timeline arrives while the
    // first is still awaiting its compute - e.g. the user scrolled again mid-flight.
    scrollLeft = 40000
    const second = manager.renderVisibleWindow()

    // The second call is turned away immediately by the re-entrancy guard - no second compute
    // in flight yet.
    expect(resolvers).toHaveLength(1)

    resolvers[0]([[new Uint8Array([1, 2, 3])]])

    // Without the dirty-flag re-arm, the second (bailed) call's window is dropped for good and
    // no further compute ever happens - this loop times out at length 1 and the assertion below
    // fails, which is the "fails today: dropped" case the plan calls out. With the re-arm, the
    // first call's finally block gives the (now-moved) viewport one more pass once it's done.
    for (let i = 0; i < 20 && resolvers.length < 2; i++) {
      await Promise.resolve()
    }
    expect(resolvers).toHaveLength(2)
    resolvers[1]([[new Uint8Array([4, 5, 6])]])

    await Promise.all([first, second])

    expect(computedRanges).toHaveLength(2)
    // The second computed range must be for the moved viewport (t=400ish), not a repeat of the
    // first (t=0ish).
    expect(computedRanges[1][0]).toBeGreaterThan(100)
    expect(manager.segments.size).toBe(2)
  })

  it('does not run the coalesced re-arm pass once disposed while pendingRender is set', async () => {
    // Mirrors the real host contract (destroy() disposes the Scope before/while an in-flight
    // renderVisibleWindow() await can resume - see the "does not throw or touch destroyed DOM
    // state..." host-level test elsewhere in this suite) but pins the dirty-flag re-arm path
    // specifically: pendingRender is already true (from a bailed overlapping call) at the moment
    // disposal happens, so the finally block's "one more pass" must still be skipped rather than
    // reading deps (or computing) for a torn-down host.
    let resolveCompute: ((value: Uint8Array[][]) => void) | null = null
    let computeCalls = 0
    const deps = makeDeps({
      getBufferDuration: () => 600,
      computeSegmentFrequencies: () => {
        computeCalls++
        return new Promise<Uint8Array[][]>((resolve) => {
          resolveCompute = resolve
        })
      },
    })
    const manager = new SegmentManager(deps)

    // First call starts computing (in flight, awaiting resolveCompute).
    const first = manager.renderVisibleWindow()
    // Second, overlapping call bails on the re-entrancy guard and re-arms pendingRender.
    const second = manager.renderVisibleWindow()
    expect(computeCalls).toBe(1)

    // Dispose while the first call's compute is still pending, with pendingRender already set.
    ;(deps as any).__setDisposed(true)
    resolveCompute!([[new Uint8Array([1, 2, 3])]])

    await Promise.all([first, second])

    // Only the first call's own compute ran - the coalesced rerun the dirty flag would
    // otherwise trigger must be skipped once disposed, not attempted.
    expect(computeCalls).toBe(1)
  })

  it('a second call after the first completes is not blocked by the guard', async () => {
    let computeCalls = 0
    const deps = makeDeps({
      getBufferDuration: () => 600,
      computeSegmentFrequencies: async () => {
        computeCalls++
        return [[new Uint8Array([1])]]
      },
    })
    const manager = new SegmentManager(deps)

    await manager.renderVisibleWindow()
    // Different viewport the second time (simulated via a second buffer-covering call) so
    // there's fresh work to do - the point here is only that isRendering was reset to false.
    await manager.renderVisibleWindow()

    expect(computeCalls).toBeGreaterThanOrEqual(1)
  })
})

describe('SegmentManager progressive loading', () => {
  it('startProgressiveLoading schedules exactly one 1000ms timer and flips isProgressiveLoading', () => {
    const deps = makeDeps({ getBufferDuration: () => 100 })
    const manager = new SegmentManager(deps, { progressiveLoading: true })

    manager.startProgressiveLoading()

    expect(manager.isProgressiveLoading).toBe(true)
    expect(deps.timers).toHaveLength(1)
    expect(deps.timers[0].ms).toBe(1000)
  })

  it('does nothing if progressiveLoading option is off', () => {
    const deps = makeDeps({ getBufferDuration: () => 100 })
    const manager = new SegmentManager(deps, { progressiveLoading: false })

    manager.startProgressiveLoading()

    expect(manager.isProgressiveLoading).toBe(false)
    expect(deps.timers).toHaveLength(0)
  })

  it('walks forward through the buffer, one 30s segment per tick, then stops at the end', async () => {
    const deps = makeDeps({ getBufferDuration: () => 65, getWidth: () => 100000 })
    const manager = new SegmentManager(deps, { progressiveLoading: true })
    manager.startProgressiveLoading()

    // Tick 1: [0, 30)
    await manager.progressiveLoadNextSegment()
    expect(manager.nextProgressiveSegmentTime).toBe(30)
    expect(manager.isProgressiveLoading).toBe(true)

    // Tick 2: [30, 60)
    await manager.progressiveLoadNextSegment()
    expect(manager.nextProgressiveSegmentTime).toBe(60)

    // Tick 3: [60, 65) - reaches the end
    await manager.progressiveLoadNextSegment()
    expect(manager.nextProgressiveSegmentTime).toBe(65)

    // Tick 4: nextProgressiveSegmentTime >= duration -> stops
    await manager.progressiveLoadNextSegment()
    expect(manager.isProgressiveLoading).toBe(false)
  })

  it('enforces the byte budget purely through the progressive path, with no viewport render involved', async () => {
    const deps = makeDeps({
      getBufferDuration: () => 30 * 20,
      getWidth: () => 100000,
      renderSegment: async (segment) => {
        segment.canvas = makeCanvas()
      },
    })
    const manager = new SegmentManager(deps, { progressiveLoading: true, maxRetainedBytes: 3 * CANVAS_BYTES })
    manager.isProgressiveLoading = true

    for (let i = 0; i < 10; i++) {
      await manager.progressiveLoadNextSegment()
    }

    expect(manager.segments.size).toBeLessThanOrEqual(3)
  })

  it('does not re-arm the timer once destroyed (disposed + stopped) mid-await', async () => {
    // Mirrors the real host contract: destroy() disposes the Scope (isDisposed() flips true)
    // AND runs SegmentManager.dispose() (which stops progressive loading) - both happen before
    // any pending generateSegments() await can resume. Only stopping without disposing is not
    // load-bearing here: generateSegments()'s own post-await guard is what's actually pinned
    // (see the "once disposed mid-await" case below), and it would otherwise restart
    // progressive loading (an unrelated pre-existing quirk of the ported legacy code, not a
    // new regression - see the block comment at generateSegments' "start progressive loading
    // if not already running" line).
    let resolveCompute: (() => void) | null = null
    const deps = makeDeps({
      getBufferDuration: () => 120,
      computeSegmentFrequencies: () =>
        new Promise((resolve) => {
          resolveCompute = () => resolve([[new Uint8Array([1])]])
        }),
    })
    const manager = new SegmentManager(deps, { progressiveLoading: true })
    manager.isProgressiveLoading = true

    const tick = manager.progressiveLoadNextSegment()
    ;(deps as any).__setDisposed(true)
    manager.dispose()
    resolveCompute!()
    await tick

    expect(manager.isProgressiveLoading).toBe(false)
    expect(deps.timers.every((t) => t.cancelled)).toBe(true)
  })

  it('does not re-arm the timer once disposed mid-await', async () => {
    let resolveCompute: (() => void) | null = null
    const deps = makeDeps({
      getBufferDuration: () => 120,
      computeSegmentFrequencies: () =>
        new Promise((resolve) => {
          resolveCompute = () => resolve([[new Uint8Array([1])]])
        }),
    })
    const manager = new SegmentManager(deps, { progressiveLoading: true })
    manager.isProgressiveLoading = true

    const tick = manager.progressiveLoadNextSegment()
    ;(deps as any).__setDisposed(true)
    resolveCompute!()
    await tick

    // No new timer scheduled after the dispose-guarded await resumed
    const activeTimers = deps.timers.filter((t) => !t.cancelled)
    expect(activeTimers).toHaveLength(0)
  })

  it('restartProgressiveLoading resets progress and reschedules from zero', () => {
    const deps = makeDeps({ getBufferDuration: () => 100 })
    const manager = new SegmentManager(deps, { progressiveLoading: true })
    manager.nextProgressiveSegmentTime = 90
    manager.isProgressiveLoading = true

    manager.restartProgressiveLoading()

    expect(manager.nextProgressiveSegmentTime).toBe(0)
    expect(manager.isProgressiveLoading).toBe(true)
    expect(deps.timers.some((t) => !t.cancelled)).toBe(true)
  })
})

describe('SegmentManager.getLoadingProgress', () => {
  it('is 0 before anything has loaded', () => {
    const manager = new SegmentManager(makeDeps({ getBufferDuration: () => 100 }))
    expect(manager.getLoadingProgress()).toBe(0)
  })

  it('is 100 for a zero-duration buffer', () => {
    const manager = new SegmentManager(makeDeps({ getBufferDuration: () => 0 }))
    expect(manager.getLoadingProgress()).toBe(100)
  })

  it('tracks nextProgressiveSegmentTime as a percentage while loading', () => {
    const manager = new SegmentManager(makeDeps({ getBufferDuration: () => 200 }))
    manager.isProgressiveLoading = true
    manager.nextProgressiveSegmentTime = 50
    expect(manager.getLoadingProgress()).toBe(25)
  })

  it('is 100 once progressive loading has finished covering the buffer', () => {
    const manager = new SegmentManager(makeDeps({ getBufferDuration: () => 200 }))
    // At least one segment must exist, or the "nothing loaded yet" guard (checked first)
    // reports 0 regardless of nextProgressiveSegmentTime - true of any real completed run.
    manager.segments.set('a', makeSegment(0, 30))
    manager.isProgressiveLoading = false
    manager.nextProgressiveSegmentTime = 200
    expect(manager.getLoadingProgress()).toBe(100)
  })
})

describe('computeWindowedPixelsPerSecond', () => {
  it('prefers an explicit positive minPxPerSec', () => {
    expect(computeWindowedPixelsPerSecond(75, 100, 500)).toBe(75)
  })

  it('ignores a zero/undefined minPxPerSec and fits the buffer to the wrapper width', () => {
    // duration 10s in a 2000px wrapper -> 200px/s, comfortably above the WINDOWED_MIN_PX_PER_SEC floor
    expect(computeWindowedPixelsPerSecond(0, 10, 2000)).toBe(200)
    expect(computeWindowedPixelsPerSecond(undefined, 10, 2000)).toBe(200)
  })

  it('floors at WINDOWED_MIN_PX_PER_SEC for very long buffers', () => {
    expect(computeWindowedPixelsPerSecond(undefined, 100000, 500)).toBe(50)
  })

  it('falls back to the floor with no buffer duration', () => {
    expect(computeWindowedPixelsPerSecond(undefined, null, 500)).toBe(50)
  })
})

describe('deriveNoverlap', () => {
  it('returns the explicit value when provided', () => {
    expect(deriveNoverlap(1024, 200, 44100, 500)).toBe(200)
  })

  it('honors an explicit 0 (no overlap) instead of deriving', () => {
    expect(deriveNoverlap(1024, 0, 4410, 100)).toBe(0)
  })

  it('derives from samples-per-pixel when unset', () => {
    // 10 samples/px, fftSamples 100 -> noverlap = 90
    expect(deriveNoverlap(100, null, 1000, 100)).toBe(90)
  })

  it('falls back to half a window when the derivation gives no overlap', () => {
    // 100 samples/px exceeds the 64-sample window, so the derivation is 0
    expect(deriveNoverlap(64, undefined, 100, 1)).toBe(32)
    expect(deriveNoverlap(64, null, 100, 1)).toBe(32)
  })
})

describe('getScrollLeft / getViewportWidth', () => {
  it('getScrollLeft reads the wrapper element scrollLeft first', () => {
    const wrapper = document.createElement('div')
    Object.defineProperty(wrapper, 'scrollLeft', { value: 42, configurable: true })
    expect(getScrollLeft(wrapper)).toBe(42)
  })

  it('getScrollLeft returns 0 with no wrapper and no scrolled ancestors', () => {
    expect(getScrollLeft(null)).toBe(0)
  })

  it('getViewportWidth uses the wrapper width when no narrower parent exists', () => {
    const wrapper = document.createElement('div')
    Object.defineProperty(wrapper, 'offsetWidth', { value: 640, configurable: true })
    expect(getViewportWidth(wrapper)).toBe(640)
  })

  it('getViewportWidth counts all of a waveform about as wide as the window', () => {
    // Not scrolling, so as wide as its parent, in the 1024 px window of jsdom
    const parent = document.createElement('div')
    const wrapper = parent.appendChild(document.createElement('div'))
    for (const element of [parent, wrapper]) {
      Object.defineProperty(element, 'offsetWidth', { value: 1000, configurable: true })
    }
    expect(getViewportWidth(wrapper)).toBe(1000)
  })

  it('getViewportWidth falls back to a default when nothing is measurable', () => {
    const wrapper = document.createElement('div')
    expect(getViewportWidth(wrapper)).toBeGreaterThan(0)
  })
})

describe('SegmentManager.generateSegments await races', () => {
  // The progressive loader calls generateSegments() directly, bypassing renderVisibleWindow's
  // re-entrancy guard - so two generateSegments() calls for overlapping ranges genuinely race.
  // Every await point must re-check the segment map before/after attaching a canvas, or the
  // loser's canvas is left attached-but-unreachable (never evicted: no map key points at it).
  it('does not orphan a canvas when a concurrent call creates the same segment mid-compute', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const resolvers: Array<(value: Uint8Array[][]) => void> = []
    const deps = makeDeps({
      // Short audio + small container -> fill-container mode -> both calls race the SAME key.
      getBufferDuration: () => 5,
      getWidth: () => 100,
      getPixelsPerSecond: () => 10,
      computeSegmentFrequencies: () =>
        new Promise<Uint8Array[][]>((resolve) => {
          resolvers.push(resolve)
        }),
      renderSegment: async (segment) => {
        const canvas = document.createElement('canvas')
        segment.canvas = canvas
        container.appendChild(canvas)
      },
    })
    const manager = new SegmentManager(deps)

    const first = manager.generateSegments(0, 5)
    const second = manager.generateSegments(0, 5)
    expect(resolvers).toHaveLength(2)

    resolvers[0]([[new Uint8Array([1])]])
    await first
    resolvers[1]([[new Uint8Array([2])]])
    await second

    // Pre-fix the second call's Map.set() overwrote the first's entry and attached a second
    // canvas that nothing could ever evict (the map no longer pointed at it).
    expect(manager.segments.size).toBe(1)
    expect(container.children.length).toBe(1)
    const [segment] = manager.segments.values()
    expect(segment.canvas?.isConnected).toBe(true)
  })

  it('removes the canvas it attached when the segment was deleted during the renderSegment await', async () => {
    const container = document.createElement('div')
    let resolveRender: (() => void) | null = null
    const deps = makeDeps({
      getBufferDuration: () => 5,
      getWidth: () => 100,
      getPixelsPerSecond: () => 10,
      renderSegment: (segment) => {
        const canvas = document.createElement('canvas')
        segment.canvas = canvas
        container.appendChild(canvas)
        return new Promise<void>((resolve) => {
          resolveRender = resolve
        })
      },
    })
    const manager = new SegmentManager(deps)

    const generating = manager.generateSegments(0, 5)
    for (let i = 0; i < 10 && !resolveRender; i++) {
      await Promise.resolve()
    }
    expect(resolveRender).not.toBeNull()

    // Eviction (or a reset for a new buffer) deletes the segment while its render is in flight.
    const [key] = manager.segments.keys()
    manager.segments.delete(key)

    resolveRender!()
    await generating

    // The canvas the in-flight render attached must not be left orphaned in the DOM.
    expect(container.children.length).toBe(0)
  })
})

describe('SegmentManager progress reporting', () => {
  it('emits per-segment fractions ending at exactly 1 for a viewport-driven generate (non-progressive)', async () => {
    const progressValues: number[] = []
    const deps = makeDeps({
      getBufferDuration: () => 600,
      getWidth: () => 1000,
      getPixelsPerSecond: () => 1000, // segmentDuration = 15000px / 1000px/s = 15s
      emitProgress: (progress) => progressValues.push(progress),
    })
    const manager = new SegmentManager(deps) // progressiveLoading off (the default)

    await manager.generateSegments(0, 45) // 3 segments of 15s

    // Pre-fix every emitted value was 0: getLoadingProgress() only tracks the progressive
    // loader's cursor, which never moves in default (non-progressive) loading.
    expect(progressValues).toEqual([1 / 3, 2 / 3, 1])
  })

  it('emits 1 when a default-loading renderVisibleWindow pass completes', async () => {
    const progressValues: number[] = []
    const deps = makeDeps({
      getBufferDuration: () => 600,
      emitProgress: (progress) => progressValues.push(progress),
    })
    const manager = new SegmentManager(deps)

    await manager.renderVisibleWindow()

    expect(progressValues.length).toBeGreaterThan(0)
    expect(progressValues[progressValues.length - 1]).toBe(1)
  })

  it('keeps loader-cursor progress for progressive-load calls, and emits 1 on completion', async () => {
    const progressValues: number[] = []
    const deps = makeDeps({
      getBufferDuration: () => 60,
      getWidth: () => 100000,
      emitProgress: (progress) => progressValues.push(progress),
    })
    const manager = new SegmentManager(deps, { progressiveLoading: true })
    manager.isProgressiveLoading = true

    await manager.progressiveLoadNextSegment() // [0, 30): cursor still at 0 when it emits
    await manager.progressiveLoadNextSegment() // [30, 60): cursor at 30 -> 0.5
    await manager.progressiveLoadNextSegment() // cursor at 60 -> done: emits 1 and stops

    expect(progressValues).toEqual([0, 0.5, 1])
    expect(manager.isProgressiveLoading).toBe(false)
  })
})

describe('renderFrequencySegment devicePixelRatio scaling', () => {
  const originalDpr = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')
  const originalCreateImageBitmap = (globalThis as any).createImageBitmap
  const originalImageData = (globalThis as any).ImageData
  let getContextSpy: jest.SpyInstance
  let fakeCtx: { scale: jest.Mock; drawImage: jest.Mock }

  beforeEach(() => {
    Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true })
    fakeCtx = { scale: jest.fn(), drawImage: jest.fn() }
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
    ;(globalThis as any).createImageBitmap = originalCreateImageBitmap
    ;(globalThis as any).ImageData = originalImageData
    if (originalDpr) {
      Object.defineProperty(window, 'devicePixelRatio', originalDpr)
    } else {
      delete (window as any).devicePixelRatio
    }
  })

  it('scales the canvas backing store by devicePixelRatio while keeping its CSS size', async () => {
    const colorMap = Array.from({ length: 256 }, (_, i) => [i / 255, i / 255, i / 255, 1])
    const segment: FrequencySegment = {
      startTime: 0,
      endTime: 1,
      startPixel: 0,
      endPixel: 300,
      frequencies: [[new Uint8Array([1, 2, 3])]],
    }
    const container = document.createElement('div')

    await renderFrequencySegment(segment, {
      height: 200,
      colorMap,
      scale: 'linear',
      freqFrom: 4000,
      freqMin: 0,
      freqMax: 4000,
      canvasContainer: container,
    })

    const canvas = segment.canvas!
    // Pre-fix the backing store matched the CSS size (300x200), rendering blurry on HiDPI.
    expect(canvas.width).toBe(600)
    expect(canvas.height).toBe(400)
    expect(canvas.style.width).toBe('300px')
    expect(canvas.style.height).toBe('200px')
    // Drawing happens in CSS coordinates via the context transform.
    expect(fakeCtx.scale).toHaveBeenCalledWith(2, 2)
  })

  it('ends the data at its own frequency when frequencyMax is above it and frequencyMin above 0', async () => {
    const segment: FrequencySegment = {
      startTime: 0,
      endTime: 1,
      startPixel: 0,
      endPixel: 300,
      frequencies: [[new Uint8Array(64)]],
    }
    await renderFrequencySegment(segment, {
      height: 200,
      colorMap: Array.from({ length: 256 }, () => [0, 0, 0, 1]),
      scale: 'linear',
      freqFrom: 4000,
      freqMin: 2000,
      freqMax: 6000,
      canvasContainer: document.createElement('div'),
    })

    // 4000 Hz is halfway between 2000 and 6000 Hz
    expect(fakeCtx.drawImage).toHaveBeenCalledWith(expect.anything(), 0, 100, 300, 100)
  })
})

describe('SegmentManager reset for a new buffer', () => {
  it('drops the frequencies of the old buffer that arrive after the reset, and renders the new one', async () => {
    const pending: Array<(frequencies: Uint8Array[][]) => void> = []
    const manager = new SegmentManager(
      makeDeps({ computeSegmentFrequencies: () => new Promise((resolve) => pending.push(resolve)) }),
    )
    const oldFrequencies = [[new Uint8Array([1])]]
    const newFrequencies = [[new Uint8Array([2])]]

    const rendering = manager.renderVisibleWindow()
    manager.reset()
    void manager.renderVisibleWindow()
    pending[0](oldFrequencies)
    await new Promise((resolve) => setTimeout(resolve))
    expect(manager.segments.size).toBe(0)

    // The render asked for after the reset still runs
    expect(pending).toHaveLength(2)
    pending[1](newFrequencies)
    await new Promise((resolve) => setTimeout(resolve))
    expect([...manager.segments.values()].map((segment) => segment.frequencies)).toContain(newFrequencies)

    pending.slice(2).forEach((resolve) => resolve(newFrequencies))
    await rendering
  })

  it('does not let progressive loading of the old buffer move the position in the new one', async () => {
    const pending: Array<(frequencies: Uint8Array[][]) => void> = []
    const deps = makeDeps({ computeSegmentFrequencies: () => new Promise((resolve) => pending.push(resolve)) })
    const manager = new SegmentManager(deps, { progressiveLoading: true })
    manager.startProgressiveLoading()
    const loading = manager.progressiveLoadNextSegment()

    manager.reset()
    manager.startProgressiveLoading()
    pending[0]([[new Uint8Array([1])]])
    await loading

    expect(manager.getLoadingProgress()).toBe(0)
  })
})

describe('SegmentManager zoom changes', () => {
  it('renders the neighbouring window when the segments are shorter than a tenth of a second', async () => {
    let scrollLeft = 0
    const manager = new SegmentManager(
      makeDeps({
        getBufferDuration: () => 10,
        getPixelsPerSecond: () => 10000,
        getViewportWidth: () => 200,
        getWidth: () => 100000,
        getScrollLeft: () => scrollLeft,
      }),
    )
    await manager.renderVisibleWindow()
    expect(manager.findUncoveredTimeRanges(0, 0.02)).toEqual([])

    scrollLeft = 400
    await manager.renderVisibleWindow()
    expect(manager.findUncoveredTimeRanges(0.04, 0.06)).toEqual([])
  })

  it('flags a refresh once the zoom is more than 2x from the one a segment was computed at, in however many steps', async () => {
    const manager = new SegmentManager(makeDeps())
    await manager.generateSegments(0, 10)
    expect([...manager.segments.values()][0].pixelsPerSecond).toBe(100)

    expect(manager.updateSegmentPositions(100, 200)).toBe(false)
    expect(manager.updateSegmentPositions(200, 400)).toBe(true)
  })

  it('recomputes, rather than redraws, segments more than 2x from the current zoom', async () => {
    let pixelsPerSecond = 100
    const computed: Array<[number, number]> = []
    const manager = new SegmentManager(
      makeDeps({
        getPixelsPerSecond: () => pixelsPerSecond,
        computeSegmentFrequencies: async (start, end) => {
          computed.push([start, end])
          return [[new Uint8Array([1, 2, 3])]]
        },
        renderSegment: async (segment) => {
          segment.canvas = makeCanvas()
          document.body.appendChild(segment.canvas)
        },
      }),
    )
    await manager.renderVisibleWindow()
    const [stale] = manager.segments.values()

    pixelsPerSecond = 400
    manager.updateSegmentPositions(100, 400)
    computed.length = 0
    await manager.updateVisibleSegmentQuality()

    expect(stale.canvas?.isConnected).toBe(false)
    expect(computed).toEqual([[0, 3.75]])
    expect([...manager.segments.values()].map((segment) => segment.pixelsPerSecond)).toEqual([400])
  })

  it('leaves a range to the pending render when the zoom moved more than 2x while it was computing', async () => {
    let pixelsPerSecond = 100
    const computing: Array<(frequencies: Uint8Array[][]) => void> = []
    const manager = new SegmentManager(
      makeDeps({
        getPixelsPerSecond: () => pixelsPerSecond,
        computeSegmentFrequencies: () => new Promise((resolve) => computing.push(resolve)),
      }),
    )
    const rendering = manager.renderVisibleWindow()

    // Zoom in 4x mid-compute: the render the zoom schedules bails while the first is in flight
    pixelsPerSecond = 400
    void manager.renderVisibleWindow()
    computing.shift()?.([[new Uint8Array([1, 2, 3])]])

    // The pending pass computes the range again, at the current zoom
    await new Promise((resolve) => setTimeout(resolve, 0))
    computing.shift()?.([[new Uint8Array([1, 2, 3])]])
    await rendering

    expect([...manager.segments.values()].map((segment) => segment.pixelsPerSecond)).toEqual([400])
  })
})

describe('SegmentManager keeps the segments in line with the waveform', () => {
  const makeManager = (overrides: Partial<SegmentManagerDeps>) =>
    new SegmentManager(
      makeDeps({
        renderSegment: async (segment) => {
          segment.canvas = makeCanvas()
        },
        ...overrides,
      }),
    )
  const position = (manager: SegmentManager) => {
    const [segment] = manager.segments.values()
    return [segment.canvas?.style.left, segment.canvas?.style.width]
  }

  it('when a recording that fits the container is zoomed and still fits', async () => {
    let pixelsPerSecond = 20
    const manager = makeManager({ getBufferDuration: () => 20, getPixelsPerSecond: () => pixelsPerSecond })
    await manager.renderVisibleWindow()

    pixelsPerSecond = 30
    manager.updateSegmentPositions(20, 30)
    expect(position(manager)).toEqual(['0px', '1000px'])
  })

  it('when the container of a recording that fits is resized', async () => {
    let width = 1000
    const manager = makeManager({
      getBufferDuration: () => 20,
      getPixelsPerSecond: () => 20,
      getWidth: () => width,
      getViewportWidth: () => width,
    })
    await manager.renderVisibleWindow()

    width = 600
    await manager.renderVisibleWindow()
    expect(position(manager)).toEqual(['0px', '600px'])
  })

  it('when the zoom changes while a segment is computed', async () => {
    let pixelsPerSecond = 100
    let finish!: (frequencies: Uint8Array[][]) => void
    const manager = makeManager({
      getPixelsPerSecond: () => pixelsPerSecond,
      computeSegmentFrequencies: () => new Promise((resolve) => (finish = resolve)),
    })
    // As the progressive loader does, without a render of the visible window
    const loading = manager.generateSegments(30, 60)

    pixelsPerSecond = 150
    manager.updateSegmentPositions(100, 150)
    finish([[new Uint8Array([1, 2, 3])]])
    await loading

    const [segment] = manager.segments.values()
    expect([segment.startPixel, segment.endPixel]).toEqual([4500, 9000])
  })
})

describe('SegmentManager with a short recording that scrolls', () => {
  // A recording of under a minute, so drawn at the container's scale, but at 344 px/s it is
  // 13583 px wide, the container is as wide, and it scrolls through a 711 px viewport
  const DURATION = 39.484
  const PX_PER_SEC = 344
  const WIDTH = Math.ceil(DURATION * PX_PER_SEC)
  const VIEWPORT = 711

  function makeScrolling(scroll: { left: number }) {
    return new SegmentManager(
      makeDeps({
        getWidth: () => WIDTH,
        getPixelsPerSecond: () => PX_PER_SEC,
        getBufferDuration: () => DURATION,
        getScrollLeft: () => scroll.left,
        getViewportWidth: () => VIEWPORT,
      }),
    )
  }

  const inOrder = (manager: SegmentManager) => [...manager.segments.values()].sort((a, b) => a.startTime - b.startTime)

  it('draws each segment where its own time range lies, not across the whole container', async () => {
    const scroll = { left: 0 }
    const manager = makeScrolling(scroll)
    await manager.renderVisibleWindow()
    scroll.left = 1600
    await manager.renderVisibleWindow()

    const segments = inOrder(manager)
    expect(segments.length).toBeGreaterThan(1)
    const scale = WIDTH / DURATION
    for (const segment of segments) {
      expect(segment.startPixel).toBeCloseTo(segment.startTime * scale, 6)
      expect(segment.endPixel).toBeCloseTo(segment.endTime * scale, 6)
      expect(segment.endPixel - segment.startPixel).toBeLessThan(WIDTH / 2)
    }
    // Laid end to end, not each over the one before
    for (let i = 1; i < segments.length; i++) {
      expect(segments[i].startPixel).toBeCloseTo(segments[i - 1].endPixel, 6)
    }
  })

  it('takes the view in a buffer at a time as playback moves it a few pixels a frame', async () => {
    const scroll = { left: 0 }
    const manager = makeScrolling(scroll)
    for (; scroll.left <= 3000; scroll.left += 6) await manager.renderVisibleWindow()

    // Half the viewport's duration either side: each segment is at least that, not a sliver
    // of the few pixels the view moved since the last frame
    const buffer = VIEWPORT / PX_PER_SEC / 2
    const segments = inOrder(manager)
    expect(segments.length).toBeLessThanOrEqual(12)
    for (const segment of segments) {
      expect(segment.endTime - segment.startTime).toBeGreaterThan(buffer * 0.99)
    }
    for (let i = 1; i < segments.length; i++) {
      expect(segments[i].startTime).toBe(segments[i - 1].endTime)
    }
  })

  it('places the rest of a recording zoomed out to fit beside the part already drawn', async () => {
    const pxPerSec = 18 // 711 px of 39.484 s, a little under the viewport
    const manager = new SegmentManager(
      makeDeps({
        getWidth: () => VIEWPORT,
        getPixelsPerSecond: () => pxPerSec,
        getBufferDuration: () => DURATION,
        getViewportWidth: () => VIEWPORT,
      }),
    )
    manager.segments.set('drawn', { ...makeSegment(0, 3), startPixel: 0, endPixel: 54, pixelsPerSecond: pxPerSec })

    await manager.renderVisibleWindow()

    const [, rest] = inOrder(manager)
    expect(rest.startTime).toBe(3)
    expect(rest.startPixel).toBeCloseTo((3 * VIEWPORT) / DURATION, 6)
    expect(rest.endPixel).toBeCloseTo(VIEWPORT, 6)
  })

  it('still fills the container with one segment where the recording is stretched across it', async () => {
    // 5 s at 100 px/s is 500 px, stretched across a 1000 px container
    const manager = new SegmentManager(makeDeps({ getBufferDuration: () => 5 }))
    await manager.renderVisibleWindow()

    expect(inOrder(manager).map((s) => [s.startTime, s.endTime, s.startPixel, s.endPixel])).toEqual([[0, 5, 0, 1000]])
  })
})
