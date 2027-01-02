import type { WaveSurferOptions } from './wavesurfer.js'

export type ChannelData = Array<Float32Array | number[]>

export type BarSegment = {
  x: number
  y: number
  width: number
  height: number
}

export type CanvasSlot = {
  index: number
  offset: number
  width: number
}

export type LinePath = Array<{ x: number; y: number }>

export const DEFAULT_HEIGHT = 128

export const MAX_CANVAS_WIDTH = 8000

export const MAX_NODES = 10

export function clampToUnit(value: number): number {
  // NaN (e.g. from pointer math over a zero-size, hidden container) must not
  // escape into seek positions -- treat it as 0.
  if (Number.isNaN(value)) return 0
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

/**
 * The effective bar width and gap, with defaults applied. This is THE single
 * definition of the bar grid: the draw site (calculateBarRenderConfig) and
 * the layout clamp (clampWidthToBarGrid) both resolve through it, so canvas
 * widths always align with the drawn bar spacing. `pixelRatio` scales the
 * configured CSS-pixel values into device pixels for drawing; layout code
 * (which works in CSS pixels) passes 1.
 */
export function resolveBarDimensions(
  options: WaveSurferOptions,
  pixelRatio: number,
): { barWidth: number; barGap: number } {
  const barWidth = options.barWidth ? options.barWidth * pixelRatio : 1
  // An explicit `barGap: 0` means adjacent bars; only fall back to the
  // half-bar default when the option is left unset.
  const barGap = options.barGap != null ? options.barGap * pixelRatio : options.barWidth ? barWidth / 2 : 0
  return { barWidth, barGap }
}

export function calculateBarRenderConfig({
  width,
  height,
  length,
  options,
  pixelRatio,
}: {
  width: number
  height: number
  length: number
  options: WaveSurferOptions
  pixelRatio: number
}) {
  const halfHeight = height / 2
  const { barWidth, barGap } = resolveBarDimensions(options, pixelRatio)
  const barRadius = options.barRadius ? options.barRadius * pixelRatio : 0
  const barMinHeight = options.barMinHeight ? options.barMinHeight * pixelRatio : 0
  const spacing = barWidth + barGap || 1
  const barIndexScale = length > 0 ? width / spacing / length : 0

  return {
    halfHeight,
    barWidth,
    barGap,
    barRadius,
    barMinHeight,
    barIndexScale,
    barSpacing: spacing,
  }
}

export function calculateBarHeights({
  maxTop,
  maxBottom,
  halfHeight,
  vScale,
  barMinHeight = 0,
  barAlign,
}: {
  maxTop: number
  maxBottom: number
  halfHeight: number
  vScale: number
  barMinHeight?: number
  barAlign?: WaveSurferOptions['barAlign']
}): { topHeight: number; totalHeight: number } {
  let topHeight = Math.round(maxTop * halfHeight * vScale)
  const bottomHeight = Math.round(maxBottom * halfHeight * vScale)
  let totalHeight = topHeight + bottomHeight || 1

  if (totalHeight < barMinHeight) {
    totalHeight = barMinHeight
    if (!barAlign) {
      topHeight = totalHeight / 2
    }
  }

  return { topHeight, totalHeight }
}

export function resolveBarYPosition({
  barAlign,
  halfHeight,
  topHeight,
  totalHeight,
  canvasHeight,
}: {
  barAlign: WaveSurferOptions['barAlign']
  halfHeight: number
  topHeight: number
  totalHeight: number
  canvasHeight: number
}): number {
  if (barAlign === 'top') return 0
  if (barAlign === 'bottom') return canvasHeight - totalHeight
  return halfHeight - topHeight
}

/**
 * Splits a channel into the pixels (or bars) it is drawn on, and returns the peak of each
 * and the position after the last one. A bucket ends at the first sample index where `Math.round(index * scale)` goes past it.
 */
function getBucketPeaks(
  channel: Float32Array | number[],
  length: number,
  scale: number,
): { peaks: Array<{ x: number; max: number }>; endX: number } {
  const peaks = []
  let start = 0
  let x = 0

  while (start < length) {
    // The division can be off by one sample due to floating-point rounding
    let end = Math.max(start, Math.min(length, Math.ceil((x + 0.5) / scale)))
    while (end > start && Math.round((end - 1) * scale) > x) end--
    while (end < length && Math.round(end * scale) <= x) end++

    const nextX = Math.round(end * scale)
    if (!(nextX > x)) break

    let max = 0
    for (let i = start, last = Math.min(end, channel.length); i < last; i++) {
      const value = Math.abs(channel[i])
      if (value > max) max = value
    }
    peaks.push({ x, max })

    start = end
    x = nextX
  }

  return { peaks, endX: x }
}

export function calculateBarSegments({
  channelData,
  barIndexScale,
  barSpacing,
  barWidth,
  halfHeight,
  vScale,
  canvasHeight,
  barAlign,
  barMinHeight,
}: {
  channelData: ChannelData
  barIndexScale: number
  barSpacing: number
  barWidth: number
  halfHeight: number
  vScale: number
  canvasHeight: number
  barAlign: WaveSurferOptions['barAlign']
  barMinHeight: number
}): BarSegment[] {
  const topChannel = channelData[0] || []
  const bottomChannel = channelData[1] || topChannel
  const length = topChannel.length

  const top = getBucketPeaks(topChannel, length, barIndexScale)
  const bottom = bottomChannel === topChannel ? top : getBucketPeaks(bottomChannel, length, barIndexScale)

  return top.peaks.map(({ x, max }, index) => {
    const { topHeight, totalHeight } = calculateBarHeights({
      maxTop: max,
      maxBottom: bottom.peaks[index].max,
      halfHeight,
      vScale,
      barMinHeight,
      barAlign,
    })

    const y = resolveBarYPosition({
      barAlign,
      halfHeight,
      topHeight,
      totalHeight,
      canvasHeight,
    })

    return {
      x: x * barSpacing,
      y,
      width: barWidth,
      height: totalHeight,
    }
  })
}

export function getRelativePointerPosition(rect: DOMRect, clientX: number, clientY: number): [number, number] {
  // A hidden or not-yet-laid-out container has a zero-size rect; dividing by
  // it would yield NaN relative coordinates (and NaN seeks downstream).
  const relativeX = rect.width > 0 ? (clientX - rect.left) / rect.width : 0
  const relativeY = rect.height > 0 ? (clientY - rect.top) / rect.height : 0
  return [relativeX, relativeY]
}

export function resolveChannelHeight({
  optionsHeight,
  optionsSplitChannels,
  parentHeight,
  numberOfChannels,
  defaultHeight = DEFAULT_HEIGHT,
}: {
  optionsHeight?: WaveSurferOptions['height']
  optionsSplitChannels?: WaveSurferOptions['splitChannels']
  parentHeight: number
  numberOfChannels: number
  defaultHeight?: number
}): number {
  if (optionsHeight == null) return defaultHeight
  const numericHeight = Number(optionsHeight)
  if (!isNaN(numericHeight)) return numericHeight
  if (optionsHeight === 'auto') {
    const height = parentHeight || defaultHeight
    if (optionsSplitChannels?.every((channel) => !channel.overlay)) {
      return height / numberOfChannels
    }
    return height
  }
  return defaultHeight
}

export function getPixelRatio(devicePixelRatio?: number): number {
  return Math.max(1, devicePixelRatio || 1)
}

export function shouldRenderBars(options: WaveSurferOptions): boolean {
  return Boolean(options.barWidth || options.barGap || options.barAlign)
}

/** The color of the cursor: one CSS color, even when the progress is drawn as a gradient */
export function resolveCursorColor({
  cursorColor,
  progressColor,
}: Pick<WaveSurferOptions, 'cursorColor' | 'progressColor'>): string {
  if (cursorColor) return cursorColor
  const color = Array.isArray(progressColor) ? progressColor[0] : progressColor
  // The colors of a CanvasGradient can't be read, so use the default progress color
  return typeof color === 'string' ? color : '#555'
}

// A single reusable scratch canvas for gradient creation: resolveColorValue
// runs on every draw (including scroll-time lazy draws), and allocating a
// throwaway <canvas> per call caused needless GC churn. Lazily created so
// importing this module never touches the DOM.
let gradientScratchCanvas: HTMLCanvasElement | null = null

export function resolveColorValue(
  color: WaveSurferOptions['waveColor'],
  devicePixelRatio: number,
  canvasHeight?: number,
): string | CanvasGradient {
  if (!Array.isArray(color)) return color || ''
  if (color.length === 0) return '#999'
  if (color.length < 2) return color[0] || ''

  gradientScratchCanvas ??= document.createElement('canvas')
  const ctx = gradientScratchCanvas.getContext('2d')
  if (!ctx) return color[0] || ''
  const gradientHeight = canvasHeight || gradientScratchCanvas.height * devicePixelRatio
  const gradient = ctx.createLinearGradient(0, 0, 0, gradientHeight)

  const colorStopPercentage = 1 / (color.length - 1)
  color.forEach((value, index) => {
    gradient.addColorStop(index * colorStopPercentage, value)
  })

  return gradient
}

export function calculateWaveformLayout({
  duration,
  minPxPerSec = 0,
  parentWidth,
  fillParent,
  pixelRatio,
}: {
  duration: number
  minPxPerSec?: number
  parentWidth: number
  fillParent?: boolean
  pixelRatio: number
}) {
  const scrollWidth = Math.ceil(duration * minPxPerSec)
  const isScrollable = scrollWidth > parentWidth
  const useParentWidth = Boolean(fillParent && !isScrollable)
  const width = (useParentWidth ? parentWidth : scrollWidth) * pixelRatio

  return {
    scrollWidth,
    isScrollable,
    useParentWidth,
    width,
  }
}

export function clampWidthToBarGrid(width: number, options: WaveSurferOptions): number {
  if (!shouldRenderBars(options)) return width
  // Resolve through the same defaults the bar-drawing site uses (at
  // pixelRatio 1, since layout works in CSS pixels) -- divergent defaults
  // here produced a clipped bar / irregular gap at canvas seams at dpr=1.
  const { barWidth, barGap } = resolveBarDimensions(options, 1)
  const totalBarWidth = barWidth + barGap
  if (totalBarWidth === 0) return width
  return Math.floor(width / totalBarWidth) * totalBarWidth
}

export function calculateSingleCanvasWidth({
  clientWidth,
  totalWidth,
  options,
}: {
  clientWidth: number
  totalWidth: number
  options: WaveSurferOptions
}): number {
  const baseWidth = Math.min(MAX_CANVAS_WIDTH, clientWidth, totalWidth)
  return clampWidthToBarGrid(baseWidth, options)
}

export function computeCanvasPlan({
  totalWidth,
  clientWidth,
  options,
}: {
  totalWidth: number
  clientWidth: number
  options: WaveSurferOptions
}): { singleCanvasWidth: number; numCanvases: number; slots: CanvasSlot[] } {
  const singleCanvasWidth = calculateSingleCanvasWidth({ clientWidth, totalWidth, options })
  if (singleCanvasWidth === 0) return { singleCanvasWidth: 0, numCanvases: 0, slots: [] }
  const numCanvases = Math.ceil(totalWidth / singleCanvasWidth)
  const slots: CanvasSlot[] = []
  // Only the tail slot can ever be dropped here: every non-tail slot's width
  // is min(totalWidth - offset, singleCanvasWidth) === singleCanvasWidth,
  // which was already floor-clamped to the bar grid when it was computed
  // above, and clampWidthToBarGrid is idempotent on an already-aligned
  // value -- so it can't collapse to 0 for those. Only the final slot (where
  // totalWidth - offset < singleCanvasWidth) can floor-clamp down to 0 and
  // get skipped. That keeps `slots` dense with no gaps, so `slots[index]`
  // positional lookup stays aligned with `index`; if this clamping logic
  // ever changes such that a middle slot could also be dropped, draw() must
  // switch from positional indexing to finding a slot by its `.index` field.
  for (let index = 0; index < numCanvases; index++) {
    const offset = index * singleCanvasWidth
    const width = clampWidthToBarGrid(Math.min(totalWidth - offset, singleCanvasWidth), options)
    if (width > 0) slots.push({ index, offset, width })
  }
  return { singleCanvasWidth, numCanvases, slots }
}

/** How many points a canvas shows: one for each bar, or one for each device pixel of a line */
export function countCanvasPoints(canvasWidth: number, options: WaveSurferOptions, pixelRatio: number): number {
  if (!shouldRenderBars(options)) return canvasWidth
  const { barWidth, barGap } = resolveBarDimensions(options, pixelRatio)
  return Math.round(canvasWidth / (barWidth + barGap || 1))
}

// Positions are fractions of a waveform times its length, so a whole one can come out slightly off
const POSITION_TOLERANCE = 1e-6

/**
 * The absolute values of a channel between two positions, one for each point, for a channel with fewer
 * samples than points. The points between two samples are on a straight line from one to the other.
 */
function stretchChannel(channel: Float32Array | number[], start: number, end: number, points: number): Float32Array {
  const samplesPerPoint = (end - start) / points
  const getPeak = (index: number) => Math.abs(channel[Math.min(index, channel.length - 1)])

  return Float32Array.from({ length: points }, (_, i) => {
    const position = start + i * samplesPerPoint
    const next = Math.ceil(position - POSITION_TOLERANCE)
    // A sample that is on this point keeps its full height
    if (next < position + samplesPerPoint - POSITION_TOLERANCE) return getPeak(next)
    const previous = Math.max(next - 1, 0)
    return getPeak(previous) + (getPeak(next) - getPeak(previous)) * (position - previous)
  })
}

/**
 * The part of each channel under one canvas, in proportion to where the canvas
 * is along the waveform. These are copies, which the caller may change, unless
 * `readOnly` says the caller only reads them: then a typed array is not copied
 * but viewed (`subarray`), which costs nothing however long the audio is. A
 * view shares the audio's memory, so writing to one writes to the audio.
 *
 * With `points`, the number of bars or pixels that the canvas shows, a channel
 * that has fewer samples under the canvas than that (peaks of a low resolution,
 * zoomed in) is stretched to one value per point. A canvas rarely starts or ends
 * right at such a sample, so whole samples alone would draw it in the wrong
 * place and leave a gap to the next canvas.
 */
export function sliceChannelData({
  channelData,
  offset,
  clampedWidth,
  totalWidth,
  readOnly = false,
  points = 0,
}: {
  channelData: ChannelData
  offset: number
  clampedWidth: number
  totalWidth: number
  readOnly?: boolean
  points?: number
}): ChannelData {
  return channelData.map((channel) => {
    const startPosition = (offset / totalWidth) * channel.length
    const endPosition = ((offset + clampedWidth) / totalWidth) * channel.length
    if (channel.length > 0 && endPosition - startPosition < points - POSITION_TOLERANCE) {
      return stretchChannel(channel, startPosition, endPosition, points)
    }
    const start = Math.floor(startPosition)
    const end = Math.floor(endPosition)
    if (readOnly && channel instanceof Float32Array) return channel.subarray(start, end)
    return channel.slice(start, end)
  })
}

export function shouldClearCanvases(currentNodeCount: number): boolean {
  return currentNodeCount > MAX_NODES
}

export function getLazyRenderRange({
  scrollLeft,
  clientWidth,
  singleCanvasWidth,
  numCanvases,
}: {
  scrollLeft: number
  clientWidth: number
  singleCanvasWidth: number
  numCanvases: number
}): number[] {
  if (singleCanvasWidth <= 0 || numCanvases <= 0) return [0]
  // Canvas i occupies [i * singleCanvasWidth, (i + 1) * singleCanvasWidth)
  // (only the tail one may be narrower), so index both viewport edges against
  // the ACTUAL canvas width. The previous average-width math
  // (scrollLeft / totalWidth * numCanvases, +/- 1) could miss the canvas at a
  // viewport edge by up to a bar spacing when singleCanvasWidth was bar-grid
  // clamped below clientWidth -- an undrawn strip. One extra canvas on each
  // side is prefetch; draw() ignores out-of-range indexes.
  const startCanvas = Math.min(numCanvases - 1, Math.floor(scrollLeft / singleCanvasWidth))
  const endCanvas = Math.min(numCanvases - 1, Math.floor((scrollLeft + clientWidth) / singleCanvasWidth))
  const range: number[] = []
  for (let i = startCanvas - 1; i <= endCanvas + 1; i++) {
    range.push(i)
  }
  return range
}

/**
 * The maximum absolute sample value across ALL channels of the full channel
 * data. Computed once per render and threaded into calculateVerticalScale as
 * `maxPeak` so that every canvas slice normalizes against the same global
 * peak -- per-slice normalization would scale a quiet chunk to full height
 * and produce amplitude discontinuities at canvas seams.
 */
export function calculateGlobalPeak(channelData: ChannelData): number {
  let max = 0
  for (const channel of channelData) {
    for (let i = 0; i < channel.length; i++) {
      const magnitude = Math.abs(channel[i] ?? 0)
      if (magnitude > max) max = magnitude
    }
  }
  return max
}

export function calculateVerticalScale({
  channelData,
  barHeight,
  normalize,
  maxPeak,
}: {
  channelData: ChannelData
  barHeight?: WaveSurferOptions['barHeight']
  normalize?: WaveSurferOptions['normalize']
  maxPeak?: WaveSurferOptions['maxPeak']
}): number {
  const baseScale = barHeight || 1
  if (!normalize) return baseScale

  const firstChannel = channelData[0]
  if (!firstChannel || firstChannel.length === 0) return baseScale

  // Use fixed max peak if provided, otherwise calculate from data
  let max = maxPeak ?? 0
  if (!maxPeak) {
    for (let i = 0; i < firstChannel.length; i++) {
      const value = firstChannel[i] ?? 0
      const magnitude = Math.abs(value)
      if (magnitude > max) max = magnitude
    }
  }

  if (!max) return baseScale
  return baseScale / max
}

export function calculateLinePaths({
  channelData,
  width,
  height,
  vScale,
}: {
  channelData: ChannelData
  width: number
  height: number
  vScale: number
}): LinePath[] {
  const halfHeight = height / 2
  const primaryChannel = channelData[0] || []
  const secondaryChannel = channelData[1] || primaryChannel
  const getPeaks = (channel: Float32Array | number[]) =>
    getBucketPeaks(channel, channel.length, channel.length ? width / channel.length : 0)
  const primary = getPeaks(primaryChannel)
  const secondary = secondaryChannel === primaryChannel ? primary : getPeaks(secondaryChannel)

  return [primary, secondary].map(({ peaks, endX }, index) => {
    const direction = index === 0 ? -1 : 1
    const path: LinePath = [{ x: 0, y: halfHeight }]

    peaks.forEach(({ x, max }) => {
      const heightDelta = Math.round(max * halfHeight * vScale) || 1
      path.push({ x, y: halfHeight + heightDelta * direction })
    })

    path.push({ x: endX, y: halfHeight })

    return path
  })
}

/** Round to the nearest integer, with exact halves rounded away from zero. */
export function roundToHalfAwayFromZero(value: number): number {
  return Math.sign(value) * Math.round(Math.abs(value))
}
