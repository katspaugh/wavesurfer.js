import { isHTMLElement } from './dom.js'
import * as utils from './renderer-utils.js'
import type { WaveSurferOptions } from './wavesurfer.js'
import { createDragStream, type DragEvent } from './reactive/drag-stream.js'
import { createScrollStream, type ScrollPercentages, type ScrollStream } from './reactive/scroll-stream.js'
import { computed, effect, signal, type ComputedSignal, type Signal } from './reactive/store.js'
import { Scope } from './scope.js'

type ChannelData = utils.ChannelData
type CanvasPair = { canvas: HTMLCanvasElement; progressCanvas?: HTMLCanvasElement }

/** A pointer hit on the waveform, in wrapper-relative [0..1] coordinates. */
export type RendererPointerHit = { relativeX: number; relativeY: number }

/** One step of a drag gesture on the waveform. */
export type RendererDragEvent = { type: 'start' | 'move' | 'end'; relativeX: number }

const SMOOTH_SCROLL_FPS = 60
const SMOOTH_SCROLL_MAX_DELTA = 10
const LOW_ZOOM_PIXELS_PER_SECOND_THRESHOLD = SMOOTH_SCROLL_MAX_DELTA * SMOOTH_SCROLL_FPS
const DRAG_EDGE_SIZE = 50
const DRAG_MAX_SCROLL_SPEED = 30

class Renderer {
  private options: WaveSurferOptions
  private parent: HTMLElement
  private container: HTMLElement
  private scrollContainer: HTMLElement
  private wrapper: HTMLElement
  private canvasWrapper: HTMLElement
  private progressWrapper: HTMLElement
  private cursor: HTMLElement
  // A signal (not a plain field) because visibleRange's auto-tracked computed
  // reads it: a scrollable transition (fit-to-width -> zoomed, or back) must
  // trigger a recompute even when nothing else changed that render -- e.g.
  // zoom() on the same audio leaves audioDuration untouched (Object.is
  // no-op), so a plain field here left visibleRange (and the lazy-render
  // effect subscribed to it) frozen with the dependency set collected on the
  // non-scrollable early-return branch.
  private isScrollable = signal(false)
  private audioData: AudioBuffer | null = null
  private lastContainerWidth = 0
  // The width of the container at the last render
  private renderedContainerWidth = 0
  private isDragging = false
  private lastProgress: number | undefined
  private dragClientX: number | null = null
  private edgeScope: Scope | null = null
  private scope = new Scope()
  // Recreated (disposed + replaced) at the top of render()/reRender(), exactly
  // where `unsubscribeOnScroll.forEach(...); unsubscribeOnScroll = []` used to run.
  private scrollRenderScope = this.scope.child()
  // Recreated at the top of render() only, matching the original
  // `timeouts.forEach(clear); timeouts = []` there. Each pending delay()
  // registers its cancellation on the delayScope current at call time, so
  // both the next render() pass and destroy() can cancel it.
  private delayScope = this.scope.child()
  // Child of this.scope, created fresh in initDrag() and disposed+cleared in
  // disposeDrag(). Scoping the drag stream + its effect to their own child
  // (instead of registering their disposers straight onto this.scope) means
  // repeated setOptions({dragToSeek}) toggles dispose exactly what the last
  // initDrag() added -- a disposed child detaches itself from its parent, so
  // this.scope never accumulates stale disposers across toggles.
  private dragScope: Scope | null = null
  private dragStream: { signal: Signal<DragEvent | null>; cleanup: () => void } | null = null
  private scrollStream: ScrollStream | null = null
  private containerInlinePadding = 0
  private audioDuration = signal(0)
  private visibleRange: ComputedSignal<{ startTime: number; endTime: number }>

  // Reactive surface (writables stay private; the public accessors below
  // expose them read-only). This is Renderer's only outward communication
  // channel: WaveSurfer's initRendererEvents() is the single bridge that
  // translates these signals into public WaveSurferEvents. Pointer/drag
  // signals always set a FRESH object per event, so signal.set()'s Object.is
  // dedup can never swallow two identical consecutive gestures (e.g. two
  // clicks at the same spot).
  private _clickSignal = signal<RendererPointerHit | null>(null)
  private _dblclickSignal = signal<RendererPointerHit | null>(null)
  private _dragEventsSignal = signal<RendererDragEvent | null>(null)
  // Monotonic counters, incremented exactly where the old 'render' /
  // 'rendered' / 'resize' events were emitted (renderedEpoch keeps the
  // async Promise.resolve().then timing).
  private _renderEpoch = signal(0)
  private _renderedEpoch = signal(0)
  private _resizeEpoch = signal(0)
  // Captured from scrollStream at creation so getScrollSignals() stays valid
  // (the signals simply go quiet) even after destroy() nulls scrollStream.
  private scrollSignals!: { percentages: Signal<ScrollPercentages>; bounds: Signal<{ left: number; right: number }> }

  constructor(options: WaveSurferOptions, audioElement?: HTMLElement) {
    this.options = options

    const parent = this.parentFromOptionsContainer(options.container)
    this.parent = parent

    const [div, shadow] = this.initHtml()
    parent.appendChild(div)
    this.container = div
    this.scrollContainer = shadow.querySelector('.scroll') as HTMLElement
    this.wrapper = shadow.querySelector('.wrapper') as HTMLElement
    this.canvasWrapper = shadow.querySelector('.canvases') as HTMLElement
    this.progressWrapper = shadow.querySelector('.progress') as HTMLElement
    this.cursor = shadow.querySelector('.cursor') as HTMLElement
    this.calculateInlinePadding()

    if (audioElement) {
      shadow.appendChild(audioElement)
    }

    // initEvents() creates this.scrollStream, so visibleRange must be built
    // after it.
    this.initEvents()

    // Auto-tracked (no explicit dependency array): the early-return branch
    // reads only isScrollable + audioDuration, and a later transition to
    // scrollable re-collects the scrollStream.percentages dependency on the
    // recompute the isScrollable signal itself triggers. destroy() is
    // terminal (the instance is not reused), so the computed's disposal is
    // simply registered on this.scope.
    this.visibleRange = computed(() => {
      const duration = this.audioDuration.value
      if (!this.isScrollable.value || duration === 0 || !this.scrollStream) {
        return { startTime: 0, endTime: duration }
      }
      const { startX, endX } = this.scrollStream.percentages.value
      return { startTime: startX * duration, endTime: endX * duration }
    })
    this.scope.add(() => this.visibleRange.dispose())
  }

  private parentFromOptionsContainer(container: WaveSurferOptions['container']) {
    let parent
    if (typeof container === 'string') {
      parent = document.querySelector(container) satisfies HTMLElement | null
    } else if (isHTMLElement(container)) {
      parent = container
    }

    if (!parent) {
      throw new Error('Container not found')
    }

    return parent
  }

  private onClickWrapper = (e: MouseEvent) => {
    const rect = this.wrapper.getBoundingClientRect()
    const [x, y] = utils.getRelativePointerPosition(rect, e.clientX, e.clientY)
    this._clickSignal.set({ relativeX: x, relativeY: y })
  }

  private onDblClickWrapper = (e: MouseEvent) => {
    const rect = this.wrapper.getBoundingClientRect()
    const [x, y] = utils.getRelativePointerPosition(rect, e.clientX, e.clientY)
    this._dblclickSignal.set({ relativeX: x, relativeY: y })
  }

  private initEvents() {
    // Add a click listener
    this.scope.listen(this.wrapper, 'click', this.onClickWrapper as EventListener)

    // Add a double click listener
    this.scope.listen(this.wrapper, 'dblclick', this.onDblClickWrapper as EventListener)

    // Drag
    if (this.options.dragToSeek === true || typeof this.options.dragToSeek === 'object') {
      this.initDrag()
    }

    // Add a scroll listener using reactive stream. Consumers (the WaveSurfer
    // bridge) subscribe to the stream's signals directly via
    // getScrollSignals() -- no re-emit happens here.
    this.scrollStream = createScrollStream(this.scrollContainer)
    this.scrollSignals = { percentages: this.scrollStream.percentages, bounds: this.scrollStream.bounds }
    this.scope.add(() => {
      this.scrollStream?.cleanup()
      this.scrollStream = null
    })

    // Re-render the waveform on container resize
    if (typeof ResizeObserver === 'function') {
      const delay = this.createDelay(100)
      // The observer itself is scope-owned (createResizeObserver registers its
      // own disconnect on this.scope) -- no need to keep a field reference to
      // it here; nothing in this class ever read one.
      this.scope.createResizeObserver(this.scrollContainer, () => {
        delay()
          .then(() => this.onContainerResize())
          .catch(() => undefined)
      })
    }
  }

  private onContainerResize() {
    // A container resize changes the scrollContainer's clientWidth (and
    // potentially scrollWidth) without dispatching a 'scroll' event -- refresh
    // unconditionally, even when the early-return below skips a full
    // re-render, so visibleRange never reports stale metrics.
    this.scrollStream?.refresh()
    const width = this.parent.clientWidth
    this.calculateInlinePadding()
    // A render() soon after a resize cancels this method, so the waveform can be drawn for another width
    const isDrawnToFit = !this.audioData || width === this.renderedContainerWidth
    if (width === this.lastContainerWidth && isDrawnToFit && this.options.height !== 'auto') return
    this.lastContainerWidth = width
    this.reRender()
    this._resizeEpoch.update((n) => n + 1)
  }

  private initDrag() {
    // Don't initialize drag if it's already set up
    if (this.dragStream) return

    const dragScope = this.scope.child()
    this.dragScope = dragScope

    this.dragStream = createDragStream(this.wrapper)
    dragScope.add(() => {
      this.dragStream?.cleanup()
      this.dragStream = null
    })

    const unsubscribeDrag = effect(() => {
      const drag = this.dragStream!.signal.value
      if (!drag) return

      const rect = this.wrapper.getBoundingClientRect()
      const width = rect.width
      let relX = utils.clampToUnit(drag.x / width)

      if (drag.clientX !== undefined) {
        // The wrapper moves while auto-scrolling, so use the live pointer position
        relX = utils.clampToUnit((drag.clientX - rect.left) / width)
      }

      if (drag.type === 'start') {
        this.isDragging = true
        this.startEdgeScroll(dragScope)
        this._dragEventsSignal.set({ type: 'start', relativeX: relX })
      } else if (drag.type === 'move') {
        this._dragEventsSignal.set({ type: 'move', relativeX: relX })
      } else if (drag.type === 'end') {
        this.isDragging = false
        this.stopEdgeScroll()
        this._dragEventsSignal.set({ type: 'end', relativeX: relX })
      }

      if (this.isDragging && drag.clientX !== undefined) this.dragClientX = drag.clientX
    }, [this.dragStream.signal])

    dragScope.add(unsubscribeDrag)
  }

  /**
   * Tears down the drag stream + its effect by disposing their child scope
   * (see dragScope above), then clears the field so the next initDrag()
   * starts from a clean, freshly-created child of the current this.scope.
   * Safe to call when drag was never initialized (dragScope is null, or
   * already disposed from a prior destroy()) -- Scope#dispose() is a no-op
   * the second time.
   */
  private disposeDrag() {
    this.stopEdgeScroll()
    this.isDragging = false
    this.dragScope?.dispose()
    this.dragScope = null
  }

  private startEdgeScroll(parent: Scope) {
    this.stopEdgeScroll()
    const edgeScope = parent.child()
    this.edgeScope = edgeScope
    const tick = () => {
      const clientX = this.dragClientX
      if (clientX !== null && this.options.autoScroll) {
        const container = this.scrollContainer
        const box = container.getBoundingClientRect()
        const edge = Math.min(DRAG_EDGE_SIZE, box.width / 2)
        let speed = 0
        if (clientX < box.left + edge) {
          speed = -Math.min(1, (box.left + edge - clientX) / edge)
        } else if (clientX > box.right - edge) {
          speed = Math.min(1, (clientX - (box.right - edge)) / edge)
        }
        if (speed !== 0) {
          const before = container.scrollLeft
          container.scrollLeft += speed * DRAG_MAX_SCROLL_SPEED
          if (container.scrollLeft !== before) {
            const rect = this.wrapper.getBoundingClientRect()
            const relX = utils.clampToUnit((clientX - rect.left) / rect.width)
            this._dragEventsSignal.set({ type: 'move', relativeX: relX })
          }
        }
      }
      edgeScope.raf(tick)
    }
    edgeScope.raf(tick)
  }

  private stopEdgeScroll() {
    this.edgeScope?.dispose()
    this.edgeScope = null
    this.dragClientX = null
  }

  private calculateInlinePadding(): void {
    const { paddingLeft, paddingRight } = getComputedStyle(this.scrollContainer)
    const padding = parseFloat(paddingLeft) + parseFloat(paddingRight)
    this.containerInlinePadding = Number.isNaN(padding) ? 0 : padding
  }

  private initHtml(): [HTMLElement, ShadowRoot] {
    const div = document.createElement('div')
    const shadow = div.attachShadow({ mode: 'open' })

    const cspNonce =
      this.options.cspNonce && typeof this.options.cspNonce === 'string' ? this.options.cspNonce.replace(/"/g, '') : ''

    shadow.innerHTML = `
      <style${cspNonce ? ` nonce="${cspNonce}"` : ''}>
        :host {
          user-select: none;
          min-width: 1px;
        }
        :host audio {
          display: block;
          width: 100%;
        }
        :host .scroll {
          overflow-x: auto;
          overflow-y: hidden;
          width: 100%;
          position: relative;
        }
        :host .noScrollbar {
          scrollbar-color: transparent;
          scrollbar-width: none;
        }
        :host .noScrollbar::-webkit-scrollbar {
          display: none;
          -webkit-appearance: none;
        }
        :host .wrapper {
          position: relative;
          overflow: visible;
          z-index: 2;
        }
        :host .canvases {
          pointer-events: none;
        }
        :host .canvases > div {
          position: relative;
        }
        /* Keep clipping local to each canvas: a waveform-wide clip can disappear at high zoom. */
        :host .canvases canvas {
          clip-path: inset(0 0 0 clamp(0px, calc(var(--waveform-width) * var(--waveform-progress, 0) - var(--canvas-offset)), 100%));
        }
        :host canvas {
          display: block;
          position: absolute;
          top: 0;
          image-rendering: pixelated;
        }
        :host .progress {
          pointer-events: none;
          position: absolute;
          z-index: 2;
          top: 0;
          left: 0;
          width: 0;
          height: 100%;
          overflow: hidden;
        }
        :host .progress > div {
          position: relative;
        }
        :host .cursor {
          pointer-events: none;
          position: absolute;
          z-index: 5;
          top: 0;
          left: 0;
          height: 100%;
          border-radius: 2px;
        }
      </style>

      <div class="scroll" part="scroll">
        <div class="wrapper" part="wrapper">
          <div class="canvases" part="canvases"></div>
          <div class="progress" part="progress"></div>
          <div class="cursor" part="cursor"></div>
        </div>
      </div>
    `

    // Set min-height through CSSOM so the style text stays constant and a CSP hash can allow it.
    const canvasWrapper = shadow.querySelector('.canvases') as HTMLElement
    canvasWrapper.style.minHeight = `${this.getHeight(this.options.height, this.options.splitChannels)}px`

    return [div, shadow]
  }

  /** Wavesurfer itself calls this method. Do not call it manually. */
  setOptions(options: WaveSurferOptions) {
    if (this.options.container !== options.container) {
      const newParent = this.parentFromOptionsContainer(options.container)
      newParent.appendChild(this.container)

      this.parent = newParent
    }

    if (options.dragToSeek === true || typeof options.dragToSeek === 'object') {
      this.initDrag()
    } else {
      this.disposeDrag()
    }

    this.options = options

    // Re-render the waveform
    this.reRender()
  }

  /** Replace the audio data that the next re-render draws */
  setAudioData(audioData: AudioBuffer) {
    this.audioData = audioData
  }

  getWrapper(): HTMLElement {
    return this.wrapper
  }

  getWidth(): number {
    return this.scrollContainer.clientWidth - this.containerInlinePadding
  }

  getScroll(): number {
    return this.scrollContainer.scrollLeft
  }

  setScroll(pixels: number) {
    this.scrollContainer.scrollLeft = pixels
  }

  setScrollPercentage(percent: number) {
    const { scrollWidth } = this.scrollContainer
    const scrollStart = scrollWidth * percent
    this.setScroll(scrollStart)
  }

  /**
   * The currently visible time range, derived from scroll position and
   * audio duration -- `{startTime: 0, endTime: duration}` when the waveform
   * isn't scrollable. Read-only; consumers (e.g. the timeline plugin) should
   * subscribe/effect off it rather than recomputing scroll math themselves.
   */
  getVisibleRange(): Signal<{ startTime: number; endTime: number }> {
    return this.visibleRange
  }

  /**
   * Pointer clicks on the waveform, as a read-only signal. A fresh object is
   * set per click (initial value null before the first one), so subscribers
   * see every click even at identical coordinates.
   */
  get clickSignal(): Signal<RendererPointerHit | null> {
    return this._clickSignal
  }

  /** Double clicks on the waveform; same shape and semantics as clickSignal. */
  get dblclickSignal(): Signal<RendererPointerHit | null> {
    return this._dblclickSignal
  }

  /**
   * Drag gestures on the waveform ('start' -> 'move'* -> 'end'), a fresh
   * object per step; null before the first gesture.
   */
  get dragEventsSignal(): Signal<RendererDragEvent | null> {
    return this._dragEventsSignal
  }

  /** Bumped on every render pass (the public 'redraw' event derives from it). */
  get renderEpoch(): Signal<number> {
    return this._renderEpoch
  }

  /** Bumped (async, microtask) when a render pass has fully drawn ('redrawcomplete'). */
  get renderedEpoch(): Signal<number> {
    return this._renderedEpoch
  }

  /** Bumped when a container resize triggered a re-render ('resize'). */
  get resizeEpoch(): Signal<number> {
    return this._resizeEpoch
  }

  /**
   * The scroll stream's derived signals: visible range as percentages
   * [0..1] and scroll bounds in pixels. Created with the renderer (in
   * initEvents, during construction); after destroy() the signals still
   * exist but go quiet.
   */
  getScrollSignals(): { percentages: Signal<ScrollPercentages>; bounds: Signal<{ left: number; right: number }> } {
    return this.scrollSignals
  }

  destroy() {
    // Terminal: disposes the click/dblclick DOM listeners, the resize
    // observer, the scroll/drag streams, and visibleRange (all registered on
    // this.scope), removes the container, and releases the decoded audio
    // reference. The instance is not usable afterwards -- create a new
    // WaveSurfer instead of reusing a destroyed one.
    this.scope.dispose()
    this.audioData = null
    this.container.remove()
  }

  private createDelay(delayMs = 10): () => Promise<void> {
    let cancelTimeout: (() => void) | undefined
    let cancelReject: (() => void) | undefined
    let rejectFn: (() => void) | undefined

    // Cancels the pending scope.timeout() (if any) and rejects its promise
    // (if still pending). Runs both when a new delay() call supersedes the
    // previous one and when the CURRENT delayScope is disposed (by the next
    // render() pass or destroy()) -- registered on delayScope below so scope
    // disposal triggers it just like the removed manual clearTimeout() did.
    const onClear = () => {
      cancelTimeout?.()
      cancelTimeout = undefined
      cancelReject?.()
      cancelReject = undefined
      if (rejectFn) {
        rejectFn()
        rejectFn = undefined
      }
    }

    return () => {
      return new Promise<void>((resolve, reject) => {
        // Cancel any pending delay from a previous call
        onClear()
        // Store reject function for cleanup
        rejectFn = reject
        // Register on the CURRENT delayScope so the next render() pass and
        // destroy() can both cancel this pending delay
        cancelTimeout = this.delayScope.timeout(() => {
          rejectFn = undefined
          cancelReject?.()
          cancelReject = undefined
          resolve()
        }, delayMs)
        cancelReject = this.delayScope.add(onClear)
      })
    }
  }

  private getHeight(
    optionsHeight?: WaveSurferOptions['height'],
    optionsSplitChannel?: WaveSurferOptions['splitChannels'],
  ): number {
    const numberOfChannels = this.audioData?.numberOfChannels || 1
    return utils.resolveChannelHeight({
      optionsHeight,
      optionsSplitChannels: optionsSplitChannel,
      parentHeight: this.parent.clientHeight,
      numberOfChannels,
      defaultHeight: utils.DEFAULT_HEIGHT,
    })
  }

  private convertColorValues(
    color?: WaveSurferOptions['waveColor'],
    ctx?: CanvasRenderingContext2D,
  ): string | CanvasGradient {
    return utils.resolveColorValue(color, this.getPixelRatio(), ctx?.canvas.height)
  }

  private getPixelRatio(): number {
    return utils.getPixelRatio(window.devicePixelRatio)
  }

  private renderBarWaveform(
    channelData: ChannelData,
    options: WaveSurferOptions,
    ctx: CanvasRenderingContext2D,
    vScale: number,
  ) {
    const { width, height } = ctx.canvas
    const { halfHeight, barWidth, barRadius, barIndexScale, barSpacing, barMinHeight } = utils.calculateBarRenderConfig(
      {
        width,
        height,
        length: (channelData[0] || []).length,
        options,
        pixelRatio: this.getPixelRatio(),
      },
    )

    const segments = utils.calculateBarSegments({
      channelData,
      barIndexScale,
      barSpacing,
      barWidth,
      halfHeight,
      vScale,
      canvasHeight: height,
      barAlign: options.barAlign,
      barMinHeight,
    })

    ctx.beginPath()

    for (const segment of segments) {
      if (barRadius && 'roundRect' in ctx) {
        ;(
          ctx as CanvasRenderingContext2D & {
            roundRect: (
              x: number,
              y: number,
              width: number,
              height: number,
              radii?: number | DOMPointInit | DOMPointInit[],
            ) => void
          }
        ).roundRect(segment.x, segment.y, segment.width, segment.height, barRadius)
      } else {
        ctx.rect(segment.x, segment.y, segment.width, segment.height)
      }
    }

    ctx.fill()
    ctx.closePath()
  }

  private renderLineWaveform(
    channelData: ChannelData,
    _options: WaveSurferOptions,
    ctx: CanvasRenderingContext2D,
    vScale: number,
  ) {
    const { width, height } = ctx.canvas
    const paths = utils.calculateLinePaths({ channelData, width, height, vScale })

    ctx.beginPath()

    for (const path of paths) {
      if (!path.length) continue
      ctx.moveTo(path[0].x, path[0].y)
      for (let i = 1; i < path.length; i++) {
        const point = path[i]
        ctx.lineTo(point.x, point.y)
      }
    }

    ctx.fill()
    ctx.closePath()
  }

  private renderWaveform(channelData: ChannelData, options: WaveSurferOptions, ctx: CanvasRenderingContext2D) {
    ctx.fillStyle = this.convertColorValues(options.waveColor, ctx)

    if (options.renderFunction) {
      options.renderFunction(channelData, ctx)
      return
    }

    const vScale = utils.calculateVerticalScale({
      channelData,
      barHeight: options.barHeight,
      normalize: options.normalize,
      maxPeak: options.maxPeak,
    })

    if (utils.shouldRenderBars(options)) {
      this.renderBarWaveform(channelData, options, ctx, vScale)
      return
    }

    this.renderLineWaveform(channelData, options, ctx, vScale)
  }

  private renderSingleCanvas(
    data: ChannelData,
    options: WaveSurferOptions,
    width: number,
    height: number,
    offset: number,
    canvasContainer: HTMLElement,
    progressContainer: HTMLElement,
  ) {
    const pixelRatio = this.getPixelRatio()
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(width * pixelRatio)
    canvas.height = Math.round(height * pixelRatio)
    canvas.style.width = `${width}px`
    canvas.style.height = `${height}px`
    canvas.style.left = `${Math.round(offset)}px`
    canvas.style.setProperty('--canvas-offset', `${Math.round(offset)}px`)
    canvasContainer.appendChild(canvas)

    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D
    this.renderWaveform(data, options, ctx)

    // Draw a progress canvas
    if (canvas.width > 0 && canvas.height > 0) {
      const progressCanvas = canvas.cloneNode() as HTMLCanvasElement
      const progressCtx = progressCanvas.getContext('2d') as CanvasRenderingContext2D
      progressCtx.drawImage(canvas, 0, 0)
      // Set the composition method to draw only where the waveform is drawn
      progressCtx.globalCompositeOperation = 'source-in'
      progressCtx.fillStyle = this.convertColorValues(
        options.progressColor as WaveSurferOptions['waveColor'],
        progressCtx,
      )
      // This rectangle acts as a mask thanks to the composition method
      progressCtx.fillRect(0, 0, canvas.width, canvas.height)
      progressContainer.appendChild(progressCanvas)
      return { canvas, progressCanvas }
    }
    return { canvas }
  }

  private renderMultiCanvas(
    channelData: ChannelData,
    options: WaveSurferOptions,
    width: number,
    height: number,
    canvasContainer: HTMLElement,
    progressContainer: HTMLElement,
  ) {
    const pixelRatio = this.getPixelRatio()
    const { clientWidth } = this.scrollContainer
    const totalWidth = width / pixelRatio

    const plan = utils.computeCanvasPlan({ clientWidth, totalWidth, options })
    let drawn = new Map<number, CanvasPair | undefined>()

    // Nothing to render
    if (plan.singleCanvasWidth === 0) return

    // Draw a single canvas
    const draw = (index: number, previous?: typeof drawn) => {
      const slot = plan.slots[index]
      if (!slot || drawn.has(index)) return
      const pair = previous?.get(index)
      if (pair) {
        canvasContainer.appendChild(pair.canvas)
        if (pair.progressCanvas) progressContainer.appendChild(pair.progressCanvas)
        drawn.set(index, pair)
        return
      }
      // Mark before calling user code. A custom renderer may scroll or draw differently each time.
      drawn.set(index, undefined)
      // The waveform only reads its slices, so they can be views of the audio rather than copies of
      // it (which, drawn whole, copied the entire recording on every render). A custom renderFunction
      // may write to what it is given, so it keeps getting copies, and it gets the samples as they are.
      const data = utils.sliceChannelData({
        channelData,
        offset: slot.offset,
        clampedWidth: slot.width,
        totalWidth,
        readOnly: !options.renderFunction,
        points: options.renderFunction
          ? 0
          : utils.countCanvasPoints(Math.round(slot.width * pixelRatio), options, pixelRatio),
      })
      const result = this.renderSingleCanvas(
        data,
        options,
        slot.width,
        height,
        slot.offset,
        canvasContainer,
        progressContainer,
      )
      if (!options.renderFunction) drawn.set(index, result)
    }

    // Render all canvases if the waveform doesn't scroll
    if (!this.isScrollable.value) {
      for (let i = 0; i < plan.numCanvases; i++) {
        draw(i)
      }
      return
    }

    // Lazy rendering
    const initialRange = utils.getLazyRenderRange({
      scrollLeft: this.scrollContainer.scrollLeft,
      clientWidth,
      singleCanvasWidth: plan.singleCanvasWidth,
      numCanvases: plan.numCanvases,
    })
    initialRange.forEach((index) => draw(index))

    // Subscribe to visibleRange to draw additional canvases as the user
    // scrolls. visibleRange is the trigger; the DOM scrollLeft read below
    // stays the source of truth for the pixel math, unchanged from before.
    if (plan.numCanvases > 1) {
      const unsubscribe = effect(() => {
        // Re-read both scroll position and viewport width from the DOM per
        // pass -- the viewport can resize between scrolls.
        const { scrollLeft, clientWidth: viewportWidth } = this.scrollContainer
        // Reuse the overlap on cleanup. Reattaching in range order keeps exportImage() in the
        // same order even after a backward scroll. The old map lives only for this pass.
        let previous: typeof drawn | undefined
        if (utils.shouldClearCanvases(drawn.size)) {
          previous = drawn
          drawn = new Map()
          canvasContainer.innerHTML = ''
          progressContainer.innerHTML = ''
        }
        utils
          .getLazyRenderRange({
            scrollLeft,
            clientWidth: viewportWidth,
            singleCanvasWidth: plan.singleCanvasWidth,
            numCanvases: plan.numCanvases,
          })
          .forEach((index) => draw(index, previous))
      }, [this.visibleRange])

      this.scrollRenderScope.add(unsubscribe)
    }
  }

  private renderChannel(
    channelData: ChannelData,
    { overlay, ...options }: WaveSurferOptions & { overlay?: boolean },
    width: number,
    channelIndex: number,
  ) {
    // A container for canvases
    const canvasContainer = document.createElement('div')
    const height = this.getHeight(options.height, options.splitChannels)
    canvasContainer.style.height = `${height}px`
    if (overlay && channelIndex > 0) {
      canvasContainer.style.marginTop = `-${height}px`
    }
    this.canvasWrapper.style.minHeight = `${height}px`
    this.canvasWrapper.appendChild(canvasContainer)

    // A container for progress canvases
    const progressContainer = canvasContainer.cloneNode() as HTMLElement
    this.progressWrapper.appendChild(progressContainer)

    // Normalize against the WHOLE waveform once, not per canvas slice:
    // renderMultiCanvas hands each canvas a slice of the data, and computing
    // the peak from a slice would scale a quiet chunk to full height --
    // visible amplitude jumps at every canvas seam. The global peak also
    // spans all drawn channels (not just channel 0), so a hotter second
    // channel can no longer overflow its half of the canvas. A maxPeak of 0
    // counts as unset, as it does in calculateVerticalScale, which would
    // otherwise measure each slice itself.
    if (options.normalize && !options.maxPeak) {
      options = { ...options, maxPeak: utils.calculateGlobalPeak(channelData) }
    }

    // Render the waveform
    this.renderMultiCanvas(channelData, options, width, height, canvasContainer, progressContainer)
  }

  async render(audioData: AudioBuffer) {
    // Clear previous timeouts
    this.delayScope.dispose()
    this.delayScope = this.scope.child()

    // Clear scroll subscriptions from previous render
    this.scrollRenderScope.dispose()
    this.scrollRenderScope = this.scope.child()

    // Before the canvases are cleared, which can hide the scrollbar of the page for a moment
    this.renderedContainerWidth = this.parent.clientWidth

    // Clear the canvases
    this.canvasWrapper.innerHTML = ''
    this.progressWrapper.innerHTML = ''

    // Width. Always write the style: setOptions merges options, so a width
    // that was once set persists until the user passes an explicit
    // `width: undefined`/null -- which must clear the fixed width again and
    // revert to the default fill behavior.
    if (this.options.width != null) {
      this.scrollContainer.style.width =
        typeof this.options.width === 'number' ? `${this.options.width}px` : this.options.width
    } else {
      this.scrollContainer.style.width = ''
    }

    // A growing flex item gets its width from the row. Other layouts may
    // need the waveform's intrinsic width to size the container.
    const parent = this.parent.parentElement
    const style = this.options.fillParent && this.options.width == null && parent ? getComputedStyle(parent) : null
    const growsInRow =
      (style?.display === 'flex' || style?.display === 'inline-flex') &&
      (style.flexDirection === 'row' || style.flexDirection === 'row-reverse') &&
      getComputedStyle(this.parent).flexGrow !== '0'
    this.scrollContainer.style.contain = growsInRow ? 'inline-size' : ''

    // Determine the width of the waveform
    const pixelRatio = this.getPixelRatio()
    const { direction } = getComputedStyle(this.container)
    const parentWidth = this.scrollContainer.clientWidth - this.containerInlinePadding
    const layout = utils.calculateWaveformLayout({
      duration: audioData.duration,
      minPxPerSec: this.options.minPxPerSec || 0,
      parentWidth,
      fillParent: this.options.fillParent,
      pixelRatio,
    })
    const { scrollWidth, isScrollable, useParentWidth } = layout

    // Whether the container should scroll
    this.isScrollable.set(isScrollable)

    // Set the width of the wrapper
    this.wrapper.style.width = useParentWidth ? '100%' : `${scrollWidth}px`
    // A percentage alone loses the waveform's intrinsic width on the next resize.
    this.wrapper.style.minWidth =
      useParentWidth && scrollWidth > 0 && this.options.width == null ? `${scrollWidth}px` : ''

    // Set additional styles
    this.scrollContainer.style.overflowX = this.isScrollable.value ? 'auto' : 'hidden'
    // A right-to-left scroll container counts scrollLeft from the right, so only its content keeps the page's direction
    this.scrollContainer.style.direction = isScrollable ? 'ltr' : ''
    this.wrapper.style.direction = isScrollable ? direction : ''
    this.scrollContainer.classList.toggle('noScrollbar', !!this.options.hideScrollbar)
    this.cursor.style.backgroundColor = utils.resolveCursorColor(this.options)
    this.cursor.style.width = `${this.options.cursorWidth}px`
    this.offsetCursor()

    // Browsers cap very wide elements. Slice and clip against the same scroll width as the playhead.
    const actualWidth = isScrollable ? this.scrollContainer.scrollWidth : 0
    const width = actualWidth && actualWidth < scrollWidth ? actualWidth * pixelRatio : layout.width
    this.canvasWrapper.style.setProperty('--waveform-width', `${width / pixelRatio}px`)

    // Layout is now settled (wrapper width + scrollContainer overflow both
    // just set above): re-read the DOM's actual scroll metrics into
    // scrollStream so visibleRange (and any other percentages/bounds
    // consumer) reflects reality immediately, instead of staying pinned to
    // whatever scrollWidth/clientWidth existed when the stream was created
    // (construction time, or the previous render's layout) until the next
    // 'scroll' DOM event happens to fire.
    this.scrollStream?.refresh()

    this.audioData = audioData
    this.audioDuration.set(audioData.duration)

    this._renderEpoch.update((n) => n + 1)

    // Render the waveform
    if (this.options.splitChannels) {
      // Render a waveform for each channel
      for (let i = 0; i < audioData.numberOfChannels; i++) {
        const options = { ...this.options, ...this.options.splitChannels?.[i] }
        this.renderChannel([audioData.getChannelData(i)], options, width, i)
      }
    } else {
      // Render a single waveform for the first two channels (left and right)
      const channels = [audioData.getChannelData(0)]
      if (audioData.numberOfChannels > 1) channels.push(audioData.getChannelData(1))
      this.renderChannel(channels, this.options, width, 0)
    }

    // Must be bumped asynchronously for backward compatibility (the public
    // 'redrawcomplete' event derives from this epoch)
    Promise.resolve().then(() => this._renderedEpoch.update((n) => n + 1))
  }

  reRender() {
    this.scrollRenderScope.dispose()
    this.scrollRenderScope = this.scope.child()

    // Return if the waveform has not been rendered yet
    if (!this.audioData) return

    // Remember the current cursor position
    const { scrollWidth } = this.scrollContainer
    const { right: before } = this.progressWrapper.getBoundingClientRect()

    // Re-render the waveform
    this.render(this.audioData)

    // Adjust the scroll position so that the cursor stays in the same place
    if (!this.isScrollable.value && this.scrollContainer.scrollLeft) {
      this.scrollContainer.scrollLeft = 0
    } else if (this.isScrollable.value && scrollWidth !== this.scrollContainer.scrollWidth) {
      const { right: after } = this.progressWrapper.getBoundingClientRect()
      const delta = utils.roundToHalfAwayFromZero(after - before)
      this.scrollContainer.scrollLeft += delta
    }
  }

  zoom(minPxPerSec: number) {
    this.options.minPxPerSec = minPxPerSec
    this.reRender()
  }

  private scrollIntoView(progress: number, duration: number, isPlaying = false, previousProgress?: number) {
    const { scrollLeft, scrollWidth, clientWidth } = this.scrollContainer
    const progressWidth = progress * scrollWidth
    const startEdge = scrollLeft
    const endEdge = scrollLeft + clientWidth
    const middle = clientWidth / 2

    if (this.isDragging) {
      // Edge scrolling during drag is handled by the rAF loop in startEdgeScroll
      return
    } else {
      // How far the cursor has moved since the previous update, at the current
      // zoom: further than the smoothing step when updates are slower than 60/s
      const moved = previousProgress === undefined ? 0 : (progress - previousProgress) * scrollWidth

      // Where the view starts once a cursor out of view is brought into it
      let viewStart = scrollLeft
      if (progressWidth < startEdge || progressWidth > endEdge) {
        viewStart = progressWidth - (this.options.autoCenter ? middle : 0)
        this.scrollContainer.scrollLeft = viewStart
      }

      // Keep the cursor centered when playing
      const center = progressWidth - viewStart - middle
      if (isPlaying && this.options.autoCenter && center > 0) {
        const pixelsPerSecond = scrollWidth / duration
        if (pixelsPerSecond <= LOW_ZOOM_PIXELS_PER_SECOND_THRESHOLD) {
          // At most the smoothing step, or where the cursor has moved further
          // than that, at most the step more than it moved, so that the view
          // keeps gaining on it a step at a time
          const step = moved > SMOOTH_SCROLL_MAX_DELTA ? moved + SMOOTH_SCROLL_MAX_DELTA : SMOOTH_SCROLL_MAX_DELTA
          this.scrollContainer.scrollLeft += Math.min(center, step)
        } else {
          this.scrollContainer.scrollLeft += center
        }
      }
    }
  }

  /** Shift the cursor by a part of its width, so that it stays inside the waveform from start to end */
  private offsetCursor() {
    const { cursorWidth } = this.options
    this.cursor.style.transform = cursorWidth ? `translateX(-${(this.lastProgress ?? 0) * cursorWidth}px)` : ''
  }

  renderProgress(progress: number, isPlaying?: boolean) {
    if (isNaN(progress)) return
    // Kept on every update, scrolled or not (dragging, auto-scroll off), so
    // that the next scroll measures only the cursor's movement since this one
    const previousProgress = this.lastProgress
    this.lastProgress = progress
    const percents = progress * 100
    this.canvasWrapper.style.setProperty('--waveform-progress', `${progress}`)
    this.progressWrapper.style.width = `${percents}%`
    this.cursor.style.left = `${percents}%`
    this.offsetCursor()

    // Only scroll if we have valid audio data to prevent race conditions during loading
    if (this.isScrollable.value && this.options.autoScroll && this.audioData && this.audioData.duration > 0) {
      this.scrollIntoView(progress, this.audioData.duration, isPlaying, previousProgress)
    }
  }

  async exportImage(format: string, quality: number, type: 'dataURL' | 'blob'): Promise<string[] | Blob[]> {
    const canvases = this.canvasWrapper.querySelectorAll('canvas')
    if (!canvases.length) {
      throw new Error('No waveform data')
    }

    // Plugins can draw on new canvases in a MutationObserver, which runs after the current code
    await Promise.resolve()

    // Data URLs
    if (type === 'dataURL') {
      const images = Array.from(canvases).map((canvas) => canvas.toDataURL(format, quality))
      return Promise.resolve(images)
    }

    // Blobs
    return Promise.all(
      Array.from(canvases).map((canvas) => {
        return new Promise<Blob>((resolve, reject) => {
          canvas.toBlob(
            (blob) => {
              if (blob) {
                resolve(blob)
              } else {
                reject(new Error('Could not export image'))
              }
            },
            format,
            quality,
          )
        })
      }),
    )
  }
}

export default Renderer
