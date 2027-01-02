/**
 * Segment manager for windowed spectrogram rendering.
 *
 * Extracted from the original standalone `spectrogram-windowed.ts` implementation: owns the
 * sliding-window segment map, LRU-ish (farthest-first) eviction, uncovered-time-range
 * detection, and progressive background loading. Consumed by two callers - the merged
 * `spectrogram.ts` when `rendering: 'windowed'`, and the deprecated `spectrogram-windowed.ts`
 * shim - both of which just wire a `SegmentManagerDeps` to their own DOM/worker/wavesurfer
 * state and otherwise share this exact logic, so the windowed rendering strategy can't drift
 * between the two entry points again.
 *
 * Deliberately host-agnostic: no direct references to `WaveSurfer`, `ctx.scope`, or the
 * worker protocol - everything environment-specific comes in through `SegmentManagerDeps`
 * (including the timer, which callers wire to `ctx.scope.timeout` so progressive-load timers
 * are torn down automatically on plugin destroy - see define-plugin.ts's Scope-ownership
 * convention). This is what makes the eviction math, uncovered-range detection, and
 * progressive scheduling unit-testable in isolation (see spectrogram-windowing.test.ts).
 */

import { hzToScale, paintColumnPixels, getCanvasPixelRatio } from './spectrogram-render-utils.js'

/** One lazily-computed slice of the sliding window's frequency data. */
export interface FrequencySegment {
  startTime: number
  endTime: number
  startPixel: number
  endPixel: number
  frequencies: Uint8Array[][]
  canvas?: HTMLCanvasElement
  /** Zoom (pixels per second) the frequencies were computed for: about one FFT column per pixel at that zoom. */
  pixelsPerSecond?: number
}

/**
 * Whether frequencies computed for `computedPxPerSec` are too coarse (or too fine) to show at
 * `pixelsPerSec`: more than 2x away. Judged against the zoom a segment was computed for, not the
 * previous zoom step's, so that a run of small zoom steps adds up.
 */
function isOutOfZoomRange(computedPxPerSec: number, pixelsPerSec: number): boolean {
  const zoomRatio = pixelsPerSec / computedPxPerSec
  return zoomRatio < 0.5 || zoomRatio > 2.0
}

export interface TimeRange {
  start: number
  end: number
}

/** Everything SegmentManager needs from its host, injected so the class has zero DOM/wavesurfer/Scope coupling of its own. */
export interface SegmentManagerDeps {
  /** Full rendering width in CSS pixels (the wavesurfer wrapper's width). */
  getWidth(): number
  /** Current horizontal zoom, in pixels per second of audio. */
  getPixelsPerSecond(): number
  /** Decoded buffer duration in seconds, or null when no buffer is loaded yet. */
  getBufferDuration(): number | null
  /** Scroll position of the viewport, in CSS pixels. */
  getScrollLeft(): number
  /** Visible viewport width, in CSS pixels. */
  getViewportWidth(): number
  /** Compute (main thread or worker, host's choice) the frequency grid for one segment's time range. */
  computeSegmentFrequencies(startTime: number, endTime: number): Promise<Uint8Array[][]>
  /** Draw (or redraw) one segment's canvas and attach/update it in the DOM. */
  renderSegment(segment: FrequencySegment): Promise<void>
  /** Report overall loading progress, 0-1. */
  emitProgress(progress: number): void
  /** True once the host's lifecycle (plugin destroy / scope dispose) has ended. */
  isDisposed(): boolean
  /** Scope.timeout-shaped: schedule `fn` after `ms`, returning a canceller. */
  setTimer(fn: () => void, ms: number): () => void
}

export interface SegmentManagerOptions {
  /** Enable progressive background loading of the whole buffer (default: false). */
  progressiveLoading?: boolean
  /**
   * Byte budget for retained segment canvas backing stores (width * height * 4 per canvas)
   * before farthest-from-view segments are evicted (default: 256MB). A byte budget, not a
   * segment count: segment canvas sizes vary hugely with zoom/height/devicePixelRatio, and a
   * fixed segment count could retain far more canvas memory than mobile Safari's budget allows.
   */
  maxRetainedBytes?: number
}

/** Default eviction budget for retained segment canvases: 256MB, safely under Safari's canvas memory budget. */
export const DEFAULT_MAX_RETAINED_BYTES = 256 * 1024 * 1024

// Fixed-size progressive-loading segments (seconds); independent of viewport zoom, unlike
// the pixel-width-driven segments generateSegments creates for on-demand viewport rendering.
const PROGRESSIVE_SEGMENT_SECONDS = 30
// A generateSegments() call is treated as "the progressive loader asking" (fixed-size
// segments, never fill-container mode) rather than "the viewport asking" when its requested
// span is no bigger than one progressive segment plus a little slack.
const PROGRESSIVE_CALL_MAX_SPAN_SECONDS = 35
// Viewport-driven (non-fill-container) segments target this pixel width.
const VIEWPORT_SEGMENT_PIXEL_WIDTH = 15000
// Short audio (<= this many seconds, and no wider than the container) is drawn at the
// container's scale, and not chopped into fixed-width windowed segments: a request for the whole
// of it is one segment, filling the container.
const FILL_CONTAINER_MAX_DURATION_SECONDS = 60
const PROGRESSIVE_LOADING_START_DELAY_MS = 1000
const PROGRESSIVE_LOADING_STEP_DELAY_MS = 2000
// Buffer added on each side of the visible range when deciding what to render.
const VIEWPORT_BUFFER_MAX_SECONDS = 2
const VIEWPORT_BUFFER_FALLBACK_SECONDS = 1
const VIEWPORT_BUFFER_LARGE_VISIBLE_DURATION_SECONDS = 30

/** The exact times: rounded, the short segments of a high zoom would share a key and never be drawn. */
const getSegmentKey = (startTime: number, endTime: number) => `${startTime}_${endTime}`

export class SegmentManager {
  readonly segments = new Map<string, FrequencySegment>()
  isProgressiveLoading = false
  nextProgressiveSegmentTime = 0
  maxRetainedBytes: number
  progressiveLoading: boolean

  private readonly deps: SegmentManagerDeps
  private cancelProgressiveTimer: (() => void) | null = null
  // Re-entrancy guard for renderVisibleWindow: without it, an overlapping call (e.g. a scroll
  // event firing while a previous call's computeSegmentFrequencies await is still pending) would
  // race the same uncovered range through generateSegments twice - the second call's segment
  // Map.set() for a duplicate key overwrites the first's entry (and its canvas reference)
  // in-place, orphaning the first computation's canvas: never appended if the second's render
  // hasn't happened yet, or left attached-but-unreachable (never evicted, since the map no
  // longer has a key pointing at it) if it has. Ported from the pre-unification windowed
  // plugin's `isRendering` flag.
  private isRendering = false
  // Counts the resets, so that work still in flight for the previous buffer can tell it is outdated.
  private generation = 0
  // Dirty flag set by a call that got bailed out by isRendering above: without it, that call's
  // work is dropped for good - once the in-flight renderVisibleWindow() finishes, nothing
  // re-checks whether the viewport/deps moved on while it was busy, so a scroll (or zoom, or
  // playback) that happens mid-render never gets its segments computed. Set on bail, cleared and
  // acted on (one more pass, reading fresh deps) in the finally below, so at most one extra pass
  // is coalesced per busy period - a further bail during that pass re-arms the flag again rather
  // than being lost.
  private pendingRender = false

  constructor(deps: SegmentManagerDeps, options: SegmentManagerOptions = {}) {
    this.deps = deps
    this.maxRetainedBytes = options.maxRetainedBytes ?? DEFAULT_MAX_RETAINED_BYTES
    this.progressiveLoading = options.progressiveLoading ?? false
  }

  clearAllSegments(): void {
    for (const segment of this.segments.values()) {
      segment.canvas?.remove()
    }
    this.segments.clear()
  }

  /** Canvas backing-store bytes retained by one segment (width * height * 4; 0 before its canvas exists). */
  private static segmentCanvasBytes(segment: FrequencySegment): number {
    return segment.canvas ? segment.canvas.width * segment.canvas.height * 4 : 0
  }

  /**
   * Evict segments whose midpoint is farthest from currentTime once the retained canvas
   * memory (width * height * 4 per canvas) exceeds maxRetainedBytes, so memory usage stays
   * bounded regardless of audio length. The nearest segment is never evicted, even when it
   * alone exceeds the budget - removing what the user is looking at would only force an
   * immediate recompute of the same segment (thrash), not save memory for long.
   */
  evictDistantSegments(currentTime: number): void {
    let totalBytes = 0
    for (const segment of this.segments.values()) {
      totalBytes += SegmentManager.segmentCanvasBytes(segment)
    }
    if (totalBytes <= this.maxRetainedBytes) return

    const entries = Array.from(this.segments.entries())
    // Farthest-from-currentTime first
    entries.sort((a, b) => {
      const distA = Math.abs((a[1].startTime + a[1].endTime) / 2 - currentTime)
      const distB = Math.abs((b[1].startTime + b[1].endTime) / 2 - currentTime)
      return distB - distA
    })

    // Evict farthest-first until back under budget; entries.length - 1 spares the nearest
    for (let i = 0; i < entries.length - 1 && totalBytes > this.maxRetainedBytes; i++) {
      const [key, segment] = entries[i]
      totalBytes -= SegmentManager.segmentCanvasBytes(segment)
      segment.canvas?.remove()
      this.segments.delete(key)
    }
  }

  /**
   * Which sub-ranges of [startTime, endTime) aren't already covered by an existing segment.
   * Note: doesn't take a segmentDuration parameter, even though its one caller (generateSegments)
   * has one in scope - the gap-finding logic itself never needed it (true of the pre-unification
   * windowed plugin's identical method too, which carried an unused segmentDuration param; this
   * port drops it rather than perpetuating the dead parameter).
   */
  findUncoveredTimeRanges(startTime: number, endTime: number): TimeRange[] {
    const existingSegments = Array.from(this.segments.values()).sort((a, b) => a.startTime - b.startTime)

    const uncoveredRanges: TimeRange[] = []
    let currentTime = startTime

    for (const segment of existingSegments) {
      if (currentTime < segment.startTime && currentTime < endTime) {
        const gapEnd = Math.min(segment.startTime, endTime)
        uncoveredRanges.push({ start: currentTime, end: gapEnd })
      }
      currentTime = Math.max(currentTime, segment.endTime)
      if (currentTime >= endTime) break
    }

    if (currentTime < endTime) {
      uncoveredRanges.push({ start: currentTime, end: endTime })
    }

    return uncoveredRanges
  }

  /**
   * Midpoint (in seconds) of the currently visible viewport. Returns null when there's no
   * buffer loaded yet or the host can't report a zoom level, so callers have nothing sensible
   * to anchor eviction on.
   */
  getCurrentViewMidpoint(): number | null {
    if (this.deps.getBufferDuration() === null) return null
    const pixelsPerSec = this.deps.getPixelsPerSecond()
    if (!pixelsPerSec) return null

    const scrollLeft = this.deps.getScrollLeft()
    const viewportWidth = this.deps.getViewportWidth()
    const visibleStartTime = scrollLeft / pixelsPerSec
    const visibleEndTime = (scrollLeft + viewportWidth) / pixelsPerSec
    return (visibleStartTime + visibleEndTime) / 2
  }

  /**
   * The scale the segments are placed at. Filling the container, the recording is drawn across the
   * container's width (stretched to it, where it is narrower), so that is the scale.
   */
  private getDrawnPxPerSec(pixelsPerSec: number): number {
    const duration = this.deps.getBufferDuration()
    const containerWidth = this.deps.getWidth()
    const fillsContainer =
      duration && duration <= FILL_CONTAINER_MAX_DURATION_SECONDS && duration * pixelsPerSec <= containerWidth
    return fillsContainer ? containerWidth / duration : pixelsPerSec
  }

  /** Generate (and render) segments covering any part of [startTime, endTime) not already loaded. */
  async generateSegments(startTime: number, endTime: number): Promise<void> {
    const totalAudioDuration = this.deps.getBufferDuration()
    if (totalAudioDuration === null) return
    const { generation } = this

    const pixelsPerSec = this.deps.getPixelsPerSecond()
    const containerWidth = this.deps.getWidth()

    // Progressive loading always uses fixed segment sizes, never fill-container mode
    const isProgressiveLoadCall = this.isProgressiveLoading && endTime - startTime <= PROGRESSIVE_CALL_MAX_SPAN_SECONDS

    const totalAudioPixelWidth = totalAudioDuration * pixelsPerSec
    const shouldFillContainer =
      !isProgressiveLoadCall &&
      totalAudioPixelWidth <= containerWidth &&
      totalAudioDuration <= FILL_CONTAINER_MAX_DURATION_SECONDS

    let segmentDuration: number
    if (isProgressiveLoadCall) {
      // For progressive loading, respect the requested time range exactly
      segmentDuration = endTime - startTime
    } else if (shouldFillContainer) {
      // For short audio, create one segment that fills the entire container width
      segmentDuration = totalAudioDuration
    } else {
      // For long audio viewport rendering, use a fixed pixel-width windowing approach
      segmentDuration = VIEWPORT_SEGMENT_PIXEL_WIDTH / pixelsPerSec
    }

    // Check coverage first to avoid duplicate work
    const uncoveredRanges = this.findUncoveredTimeRanges(startTime, endTime)
    if (uncoveredRanges.length === 0) return

    // Count the segments this call will walk, with the same loop shape as below so the float
    // stepping matches exactly. Progressive-load calls keep reporting the loader's whole-buffer
    // cursor via getLoadingProgress(); viewport-driven calls (the default, non-progressive
    // loading path, where that cursor never moves and progress used to sit at 0 forever)
    // report this call's own fraction of segments processed instead, reaching exactly 1 when
    // the call has covered everything it set out to render.
    let totalSegments = 0
    for (const range of uncoveredRanges) {
      for (let time = range.start; time < range.end; time += segmentDuration) totalSegments++
    }
    let processedSegments = 0
    const emitSegmentProgress = () => {
      processedSegments++
      this.deps.emitProgress(
        isProgressiveLoadCall ? this.getLoadingProgress() / 100 : processedSegments / totalSegments,
      )
    }

    for (const range of uncoveredRanges) {
      for (let time = range.start; time < range.end; time += segmentDuration) {
        const segmentStart = time
        const segmentEnd = Math.min(time + segmentDuration, range.end, totalAudioDuration)
        const segmentKey = getSegmentKey(segmentStart, segmentEnd)

        // Double-check if segment already exists (shouldn't happen but be safe)
        if (this.segments.has(segmentKey)) {
          emitSegmentProgress()
          continue
        }

        const frequencies = await this.deps.computeSegmentFrequencies(segmentStart, segmentEnd)
        if (this.deps.isDisposed()) return

        // A new buffer was loaded while we were computing: these are the frequencies of the old one
        if (generation !== this.generation) return

        // The zoom may have moved more than 2x while we were computing. Kept, this result would
        // be stretched yet count as coverage, so the render every zoom schedules would skip its
        // range; stop here and leave the range to that render, at the current zoom.
        if (isOutOfZoomRange(pixelsPerSec, this.deps.getPixelsPerSecond())) return

        // Re-check after the await: a concurrent generateSegments() (the progressive loader
        // races the viewport-driven calls - only renderVisibleWindow has a re-entrancy guard)
        // may have created and rendered this same segment while we were computing. Overwriting
        // its map entry here would orphan its canvas: still attached to the DOM, but no longer
        // reachable through the map, so eviction could never remove it.
        if (this.segments.has(segmentKey)) {
          emitSegmentProgress()
          continue
        }

        if (frequencies && frequencies.length > 0) {
          // Where a segment goes is where its own time range lies on the waveform, at the zoom of
          // now, not the one before the await. A segment is not always the whole recording even
          // where that fills the container: the container is as wide as the recording whenever it
          // scrolls, so a recording of a minute or less that scrolls also fills it, and its
          // segments are the parts in view. Drawing each across the whole container stretched a
          // few seconds over all of it, every such segment on top of the one before.
          const drawnPxPerSec = this.getDrawnPxPerSec(this.deps.getPixelsPerSecond())
          const segment: FrequencySegment = {
            startTime: segmentStart,
            endTime: segmentEnd,
            startPixel: segmentStart * drawnPxPerSec,
            endPixel: segmentEnd * drawnPxPerSec,
            frequencies,
            pixelsPerSecond: pixelsPerSec,
          }

          this.segments.set(segmentKey, segment)

          await this.deps.renderSegment(segment)
          if (this.deps.isDisposed()) return

          // Re-check identity after the await: the segment may have been evicted (or replaced,
          // or cleared by a reset for a new buffer) while renderSegment was in flight - the
          // canvas that render just attached would be orphaned in the DOM, so remove it.
          if (this.segments.get(segmentKey) !== segment) {
            segment.canvas?.remove()
          }
          if (generation !== this.generation) return
        }

        emitSegmentProgress()
      }
    }

    // Start progressive loading if not already running
    if (!this.isProgressiveLoading) {
      this.startProgressiveLoading()
    }
  }

  /** Render (generate + evict) whatever the current viewport needs, plus a small buffer on each side. */
  async renderVisibleWindow(): Promise<void> {
    // Re-entrancy guard - see the isRendering field's doc comment. A bailed-out call re-arms
    // pendingRender instead of just dropping its request, so the finally block below can give
    // the current viewport one more pass once the in-flight call is done.
    if (this.isRendering) {
      this.pendingRender = true
      return
    }
    this.isRendering = true

    try {
      const totalAudioDuration = this.deps.getBufferDuration()
      if (totalAudioDuration === null) return

      const pixelsPerSec = this.deps.getPixelsPerSecond()
      const scrollLeft = this.deps.getScrollLeft()
      const viewportWidth = this.deps.getViewportWidth()

      // The container may have been resized, or the zoom changed while a segment was being drawn
      this.updateSegmentPositions(pixelsPerSec, pixelsPerSec)

      const visibleStartTime = scrollLeft / pixelsPerSec
      const visibleEndTime = (scrollLeft + viewportWidth) / pixelsPerSec

      // From the viewport's width alone, not visibleEndTime - visibleStartTime: that difference
      // changes in its last bits as the view scrolls, and the window below is snapped to
      // multiples of the buffer, which must be the same from one scroll position to the next
      // for the windows' edges to meet.
      const visibleDuration = viewportWidth / pixelsPerSec
      let bufferTimeSeconds = Math.min(VIEWPORT_BUFFER_MAX_SECONDS, visibleDuration * 0.5)
      if (visibleDuration > VIEWPORT_BUFFER_LARGE_VISIBLE_DURATION_SECONDS) {
        bufferTimeSeconds = VIEWPORT_BUFFER_FALLBACK_SECONDS
      }

      let windowStartTime = Math.max(0, visibleStartTime - bufferTimeSeconds)
      let windowEndTime = Math.min(totalAudioDuration, visibleEndTime + bufferTimeSeconds)

      // Out to whole multiples of the buffer, so that as playback (or a scroll) moves the view a
      // few pixels at a time, the window takes in a buffer's worth at a time rather than a
      // sliver each frame: every sliver was a segment of its own, a computation and a canvas
      // each, often only a few FFT frames wide.
      if (bufferTimeSeconds > 0) {
        windowStartTime = Math.floor(windowStartTime / bufferTimeSeconds) * bufferTimeSeconds
        windowEndTime = Math.min(totalAudioDuration, Math.ceil(windowEndTime / bufferTimeSeconds) * bufferTimeSeconds)
      }

      await this.generateSegments(windowStartTime, windowEndTime)
      if (this.deps.isDisposed()) return

      // Evict segments far from the current view so memory stays bounded regardless of audio
      // length, instead of keeping every segment ever rendered
      this.evictDistantSegments(this.getCurrentViewMidpoint() ?? (windowStartTime + windowEndTime) / 2)
    } finally {
      this.isRendering = false
      // A call bailed out while this one was in flight - re-run once for whatever the
      // viewport/deps look like now, rather than dropping its request. Awaited (not
      // fire-and-forget) so this call's own promise doesn't resolve until the coalesced pass
      // is done too; that rerun's own finally applies the same check, so a further bail during
      // it re-arms and chains rather than being lost. Skipped once disposed - nothing left to
      // render for, and deps may no longer be safe to read (see the isDisposed doc comment).
      if (this.pendingRender && !this.deps.isDisposed()) {
        this.pendingRender = false
        await this.renderVisibleWindow()
      }
    }
  }

  /** Re-position (and, on a large enough zoom change, schedule a re-render of) segments after a zoom change. */
  updateSegmentPositions(oldPxPerSec: number, newPxPerSec: number): boolean {
    const drawnPxPerSec = this.getDrawnPxPerSec(newPxPerSec)
    for (const segment of this.segments.values()) {
      segment.startPixel = segment.startTime * drawnPxPerSec
      segment.endPixel = segment.endTime * drawnPxPerSec
      if (segment.canvas) {
        const segmentWidth = segment.endPixel - segment.startPixel
        segment.canvas.style.left = `${segment.startPixel}px`
        segment.canvas.style.width = `${segmentWidth}px`
      }
    }
    return Array.from(this.segments.values()).some((segment) =>
      isOutOfZoomRange(segment.pixelsPerSecond ?? oldPxPerSec, newPxPerSec),
    )
  }

  /**
   * Re-render (at the current zoom level) whichever loaded segments overlap the visible viewport.
   * Segments computed at a zoom more than 2x away are dropped and the visible window recomputed
   * instead: redrawing their frequencies at a new size can't add (or shed) detail.
   */
  async updateVisibleSegmentQuality(): Promise<void> {
    if (this.deps.getBufferDuration() === null) return

    const pixelsPerSec = this.deps.getPixelsPerSecond()
    let dropped = false
    for (const [key, segment] of this.segments) {
      if (segment.pixelsPerSecond && isOutOfZoomRange(segment.pixelsPerSecond, pixelsPerSec)) {
        segment.canvas?.remove()
        this.segments.delete(key)
        dropped = true
      }
    }

    const scrollLeft = this.deps.getScrollLeft()
    const viewportWidth = this.deps.getViewportWidth()
    const visibleStartTime = scrollLeft / pixelsPerSec
    const visibleEndTime = (scrollLeft + viewportWidth) / pixelsPerSec

    const visibleSegments = Array.from(this.segments.values()).filter(
      (segment) => segment.startTime < visibleEndTime && segment.endTime > visibleStartTime,
    )

    const { generation } = this
    for (const segment of visibleSegments) {
      if (segment.canvas) {
        await this.deps.renderSegment(segment)
        if (this.deps.isDisposed()) return
        if (generation !== this.generation) {
          segment.canvas.remove()
          return
        }
      }
    }

    if (dropped) await this.renderVisibleWindow()
  }

  startProgressiveLoading(): void {
    if (this.isProgressiveLoading || this.deps.getBufferDuration() === null || !this.progressiveLoading) return

    this.isProgressiveLoading = true
    this.nextProgressiveSegmentTime = 0

    // Start loading after a short delay to not interfere with user interactions
    this.cancelProgressiveTimer?.()
    this.cancelProgressiveTimer = this.deps.setTimer(() => {
      void this.progressiveLoadNextSegment()
    }, PROGRESSIVE_LOADING_START_DELAY_MS)
  }

  async progressiveLoadNextSegment(): Promise<void> {
    const totalDuration = this.deps.getBufferDuration()
    if (totalDuration === null || !this.isProgressiveLoading) return

    if (this.nextProgressiveSegmentTime >= totalDuration) {
      this.stopProgressiveLoading()
      // The whole buffer is covered: report completion. Each tick's own emit (via
      // generateSegments) reports the cursor position BEFORE that tick's segment loaded, so
      // without this the last emitted value would forever sit one segment short of 1.
      this.deps.emitProgress(1)
      return
    }

    const { generation } = this
    const segmentStart = this.nextProgressiveSegmentTime
    const segmentEnd = Math.min(segmentStart + PROGRESSIVE_SEGMENT_SECONDS, totalDuration)

    const segmentKey = getSegmentKey(segmentStart, segmentEnd)
    const isAlreadyLoaded = this.segments.has(segmentKey)

    if (!isAlreadyLoaded) {
      try {
        await this.generateSegments(segmentStart, segmentEnd)
      } catch (error) {
        console.warn('Progressive loading failed:', error)
        this.stopProgressiveLoading()
        return
      }
    }

    // Re-check after the await: destroy() or stopProgressiveLoading() may have run while we
    // were awaiting, and must not be undone by re-arming the timer below
    if (this.deps.isDisposed() || !this.isProgressiveLoading) return
    // The loader has started over for a new buffer, and must not continue from this position
    if (generation !== this.generation) return

    // Background loading has no renderVisibleWindow to enforce the cap, so evict here too -
    // anchored on the current view (not the segment we just loaded) so background fill
    // doesn't push out segments near what the user is actually looking at; fall back to the
    // freshly loaded segment's own midpoint only when there's no view to anchor on
    this.evictDistantSegments(this.getCurrentViewMidpoint() ?? (segmentStart + segmentEnd) / 2)

    this.nextProgressiveSegmentTime = segmentEnd

    this.cancelProgressiveTimer = this.deps.setTimer(() => {
      void this.progressiveLoadNextSegment()
    }, PROGRESSIVE_LOADING_STEP_DELAY_MS)
  }

  stopProgressiveLoading(): void {
    this.isProgressiveLoading = false
    this.cancelProgressiveTimer?.()
    this.cancelProgressiveTimer = null
  }

  restartProgressiveLoading(): void {
    this.stopProgressiveLoading()
    this.nextProgressiveSegmentTime = 0
    if (this.progressiveLoading) {
      this.startProgressiveLoading()
    }
  }

  /** Loading progress as a percentage (0-100). */
  getLoadingProgress(): number {
    const totalDuration = this.deps.getBufferDuration()
    if (totalDuration === null) return 0
    if (totalDuration === 0) return 100
    if (!this.isProgressiveLoading && this.segments.size === 0) return 0

    const progress = Math.min(100, (this.nextProgressiveSegmentTime / totalDuration) * 100)
    if (!this.isProgressiveLoading && this.nextProgressiveSegmentTime >= totalDuration) return 100
    return progress
  }

  /** Reset all segment/progress state for a fresh render (e.g. a new buffer was loaded). */
  reset(): void {
    this.generation++
    this.stopProgressiveLoading()
    this.clearAllSegments()
    this.nextProgressiveSegmentTime = 0
  }

  /** Tear down: stop any pending progressive-load timer. Segment/canvas cleanup is the host's job. */
  dispose(): void {
    this.stopProgressiveLoading()
  }
}

// ---- DOM/zoom helpers shared by both windowed entry points ----

/** Scroll position, in CSS pixels, of the nearest scrollable ancestor of `wrapper` (or window/document). */
export function getScrollLeft(wrapper: HTMLElement | null | undefined): number {
  if (wrapper?.scrollLeft) return wrapper.scrollLeft
  if (wrapper?.parentElement?.scrollLeft) return wrapper.parentElement.scrollLeft
  if (typeof document !== 'undefined') {
    if (document.documentElement.scrollLeft) return document.documentElement.scrollLeft
    if (document.body.scrollLeft) return document.body.scrollLeft
  }
  if (typeof window !== 'undefined') {
    if (window.scrollX) return window.scrollX
    if (window.pageXOffset) return window.pageXOffset
  }

  let element = wrapper?.parentElement ?? null
  while (element) {
    const computedStyle = window.getComputedStyle(element)
    if (computedStyle.overflowX === 'scroll' || computedStyle.overflowX === 'auto') {
      if (element.scrollLeft > 0) return element.scrollLeft
    }
    element = element.parentElement
  }

  return 0
}

/** Best-effort visible viewport width, in CSS pixels, given the wavesurfer wrapper element. */
export function getViewportWidth(wrapper: HTMLElement | null | undefined): number {
  const wrapperWidth = wrapper?.offsetWidth || wrapper?.clientWidth || 0
  const parentWidth = wrapper?.parentElement?.offsetWidth || wrapper?.parentElement?.clientWidth
  const windowWidth = typeof window !== 'undefined' ? window.innerWidth : 0

  if (parentWidth && parentWidth < wrapperWidth) return parentWidth
  return Math.min(wrapperWidth || 800, windowWidth)
}

/** Windowed mode always keeps at least this many pixels per second, so it never tries to fit the whole file on screen. */
export const WINDOWED_MIN_PX_PER_SEC = 50

/** windowed rendering's zoom-level derivation: prefers the live minPxPerSec, else fits the buffer to the wrapper width, with a floor. */
export function computeWindowedPixelsPerSecond(
  minPxPerSec: number | undefined,
  bufferDuration: number | null,
  wrapperWidth: number,
): number {
  if (minPxPerSec && minPxPerSec > 0) return minPxPerSec

  if (bufferDuration) {
    const calculatedPxPerSec = wrapperWidth > 0 ? wrapperWidth / bufferDuration : 100
    return Math.max(calculatedPxPerSec, WINDOWED_MIN_PX_PER_SEC)
  }

  return WINDOWED_MIN_PX_PER_SEC
}

/**
 * Effective noverlap (in samples) for a range covering `sampleSpan` samples rendered into
 * `pixelWidth` CSS pixels. An explicit value, including 0 (no overlap), is returned as is.
 * Otherwise the overlap is derived from the samples per pixel, falling back to half a window
 * when that derivation gives no overlap (what the shared computation's fallback used to do
 * with a derived 0).
 */
export function deriveNoverlap(
  fftSamples: number,
  explicitNoverlap: number | null | undefined,
  sampleSpan: number,
  pixelWidth: number,
): number {
  if (explicitNoverlap != null) return explicitNoverlap
  const uniqueSamplesPerPx = sampleSpan / pixelWidth
  const derived = Math.max(0, Math.round(fftSamples - uniqueSamplesPerPx))
  return derived || Math.round(fftSamples * 0.5)
}

// ---- Segment canvas rendering (shared by both windowed entry points) ----

export interface SegmentRenderOptions {
  height: number
  colorMap: number[][]
  scale: 'linear' | 'logarithmic' | 'mel' | 'bark' | 'erb'
  freqFrom: number
  freqMin: number
  freqMax: number
  canvasContainer: HTMLElement
  /**
   * Checked after each channel's async createImageBitmap()/drawImage() completes, and before
   * the finished canvas is attached to canvasContainer. Each channel is its own await point, so
   * the plugin can be destroyed mid-render; without this the (possibly several) remaining
   * channels still draw into a canvas that never gets attached to (or, worse, into a container
   * that's already been removed from) the DOM. Optional so unit tests that don't care about
   * disposal (spectrogram-windowing.test.ts) can omit it.
   */
  isDisposed?: () => boolean
}

async function renderChannelToCanvas(
  channelFreq: Uint8Array[],
  canvasCtx: CanvasRenderingContext2D,
  width: number,
  height: number,
  yOffset: number,
  opts: SegmentRenderOptions,
): Promise<void> {
  if (channelFreq.length === 0) return

  const freqBins = channelFreq[0].length
  const imageData = new ImageData(channelFreq.length, freqBins)
  const data = imageData.data

  for (let i = 0; i < channelFreq.length; i++) {
    paintColumnPixels(data, channelFreq[i], opts.colorMap, i, channelFreq.length, freqBins)
  }

  const rMin = hzToScale(opts.freqMin, opts.scale) / hzToScale(opts.freqFrom, opts.scale)
  const rMax = hzToScale(opts.freqMax, opts.scale) / hzToScale(opts.freqFrom, opts.scale)
  const rMax1 = Math.min(1, rMax)

  // The channel shows rMin to rMax, and the data ends at rMax1
  const drawHeight = (height * (rMax1 - rMin)) / (rMax - rMin)
  const drawY = yOffset + height - drawHeight
  const bitmapSourceY = Math.round(freqBins * (1 - rMax1))
  const bitmapSourceHeight = Math.round(freqBins * (rMax1 - rMin))

  const bitmap = await createImageBitmap(imageData, 0, bitmapSourceY, channelFreq.length, bitmapSourceHeight)
  canvasCtx.drawImage(bitmap, 0, drawY, width, drawHeight)
  // See spectrogram.ts's identical guard for why 'close' in bitmap is checked rather than assumed.
  if ('close' in bitmap) {
    bitmap.close()
  }
}

/** Draw one segment to a fresh canvas and attach it to `opts.canvasContainer`, replacing any previous canvas for that segment. */
export async function renderFrequencySegment(segment: FrequencySegment, opts: SegmentRenderOptions): Promise<void> {
  const segmentWidth = segment.endPixel - segment.startPixel
  const totalHeight = opts.height * segment.frequencies.length

  const canvas = document.createElement('canvas')
  // HiDPI: scale the backing store by devicePixelRatio (clamped for browser canvas limits)
  // while the CSS size stays segmentWidth x totalHeight, so windowed segments render as crisp
  // as the axis labels; drawing below stays in CSS coordinates via the context scale.
  const pixelRatio = getCanvasPixelRatio(segmentWidth, totalHeight)
  canvas.width = Math.round(segmentWidth * pixelRatio)
  canvas.height = Math.round(totalHeight * pixelRatio)
  canvas.style.position = 'absolute'
  canvas.style.left = `${segment.startPixel}px`
  canvas.style.top = '0'
  canvas.style.width = `${segmentWidth}px`
  canvas.style.height = `${totalHeight}px`

  const canvasCtx = canvas.getContext('2d')
  if (!canvasCtx) return
  if (pixelRatio !== 1) canvasCtx.scale(pixelRatio, pixelRatio)

  for (let c = 0; c < segment.frequencies.length; c++) {
    await renderChannelToCanvas(segment.frequencies[c], canvasCtx, segmentWidth, opts.height, c * opts.height, opts)
    // Bail before touching segment/DOM state if the plugin was destroyed while this channel's
    // createImageBitmap()/drawImage() was in flight - see the isDisposed doc comment above.
    if (opts.isDisposed?.()) return
  }

  if (segment.canvas) {
    segment.canvas.remove()
  }
  segment.canvas = canvas
  opts.canvasContainer.appendChild(canvas)
}
