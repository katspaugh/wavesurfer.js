/**
 * Full-mode canvas pagination, resampling cache, ImageData/ImageBitmap segment rendering,
 * and lazy scroll-based canvas virtualization for the spectrogram plugin.
 *
 * Split out of spectrogram-setup.ts. Owns the paginated full-mode canvas map, its scroll
 * listener, and the width-keyed resampled-column cache; the caller supplies DOM containers,
 * current settings/colorMap/frequency state, wavesurfer scroll/width accessors, and
 * draw-version/ready callbacks.
 */

import { type FrequencyParams } from './spectrogram-frequencies.js'
import {
  efficientResample,
  getCanvasPixelRatio,
  hzToScale,
  paintColumnPixels,
  resampleChannel,
} from './spectrogram-render-utils.js'
import createElement from './dom.js'

// Limit the synchronous work when scrolling into a page that still needs resampling.
const MAX_RESAMPLED_PAGE_WIDTH = 2048

export type CanvasRendererSettings = {
  height: number
  scale: NonNullable<FrequencyParams['scale']>
  frequencyMin: number
}

export type CanvasRendererWavesurfer = {
  getWidth: () => number
  getScroll: () => number
  on: (event: 'scroll', cb: () => void) => () => void
}

export type SpectrogramCanvasRendererDeps = {
  canvasContainer: HTMLElement
  wrapper: HTMLElement
  maxCanvasWidth: number
  maxNodes: number
  getWidth: () => number
  getSettings: () => CanvasRendererSettings
  getColorMap: () => number[][]
  getFrequencyMax: () => number
  setFrequencyMax: (value: number) => void
  getBufferSampleRate: () => number | undefined
  getOptionsSampleRate: () => number | undefined
  getHasLabels: () => boolean
  loadLabels: (channels: number) => void
  getWavesurfer: () => CanvasRendererWavesurfer
  raf: (fn: () => void) => () => void
  markDrawVersion: () => void
  emitReady: () => void
}

export type SpectrogramCanvasRenderer = {
  drawSpectrogram: (input: Uint8Array[][] | Uint8Array[], beforeReady?: () => void) => void
  clearCanvases: () => void
  clearResampledCache: () => void
  getCanvases: () => HTMLCanvasElement[]
  getCachedResampledData: () => Uint8Array[][] | null
}

export function createSpectrogramCanvasRenderer(deps: SpectrogramCanvasRendererDeps): SpectrogramCanvasRenderer {
  const canvasPages = new Map<number, HTMLCanvasElement>()
  let scrollUnsubscribe: (() => void) | null = null
  let cachedResampledData: Uint8Array[][] | null = null
  let cachedWidth = 0

  function createSingleCanvas(width: number, height: number, offset: number): HTMLCanvasElement {
    const canvas = createElement('canvas', {
      style: {
        position: 'absolute',
        left: `${Math.round(offset)}px`,
        top: '0',
        width: `${width}px`,
        height: `${height}px`,
        zIndex: '4',
      },
    }) as HTMLCanvasElement

    // HiDPI: scale the backing store by devicePixelRatio (clamped for browser canvas limits)
    // while the CSS size above stays width x height, so the spectrogram renders as crisp as
    // its own axis labels.
    const pixelRatio = getCanvasPixelRatio(width, height)
    canvas.width = Math.round(width * pixelRatio)
    canvas.height = Math.round(height * pixelRatio)
    if (pixelRatio !== 1) canvas.getContext('2d')?.scale(pixelRatio, pixelRatio)

    deps.canvasContainer.appendChild(canvas)
    return canvas
  }

  function clearCanvases(): void {
    scrollUnsubscribe?.()
    scrollUnsubscribe = null
    canvasPages.forEach((canvas) => canvas.remove())
    canvasPages.clear()
  }

  function clearResampledCache(): void {
    cachedResampledData = null
    cachedWidth = 0
  }

  function fillImageDataQuality(
    data: Uint8ClampedArray,
    segmentPixels: Uint8Array[],
    segmentWidth: number,
    bitmapHeight: number,
    colorMap: number[][],
  ): void {
    for (let i = 0; i < segmentWidth; i++) {
      paintColumnPixels(data, segmentPixels[i], colorMap, i, segmentWidth, bitmapHeight)
    }
  }

  function drawSpectrogramSegment(
    pixels: Uint8Array[],
    resamplePage: boolean,
    canvasCtx: CanvasRenderingContext2D,
    canvasWidth: number,
    segmentHeight: number,
    yOffset: number,
    xOffset: number,
    totalWidth: number,
    freqFrom: number,
    freqMin: number,
    freqMax: number,
    scale: CanvasRendererSettings['scale'],
    colorMap: number[][],
  ): void {
    const bitmapHeight = pixels[0].length
    const segmentPixels = resamplePage
      ? resampleChannel(pixels, totalWidth, Math.floor(xOffset), Math.ceil(xOffset + canvasWidth))
      : pixels.slice(
          Math.floor((xOffset / totalWidth) * pixels.length),
          Math.ceil(((xOffset + canvasWidth) / totalWidth) * pixels.length),
        )

    if (segmentPixels.length === 0) return

    const segmentWidth = segmentPixels.length
    const imageData = new ImageData(segmentWidth, bitmapHeight)
    fillImageDataQuality(imageData.data, segmentPixels, segmentWidth, bitmapHeight, colorMap)

    const rMin = hzToScale(freqMin, scale) / hzToScale(freqFrom, scale)
    const rMax = hzToScale(freqMax, scale) / hzToScale(freqFrom, scale)
    const rMax1 = Math.min(1, rMax)

    const bitmapPromise = createImageBitmap(
      imageData,
      0,
      Math.round(bitmapHeight * (1 - rMax1)),
      segmentWidth,
      Math.round(bitmapHeight * (rMax1 - rMin)),
    )

    bitmapPromise
      .then((bitmap) => {
        try {
          if (canvasCtx.canvas.parentNode) {
            // The channel shows rMin to rMax, and the data ends at rMax1
            const drawHeight = (segmentHeight * (rMax1 - rMin)) / (rMax - rMin)
            const drawY = yOffset + segmentHeight - drawHeight
            canvasCtx.drawImage(bitmap, 0, drawY, canvasWidth, drawHeight)
          }
        } finally {
          // Some createImageBitmap polyfills omit .close() despite lib.dom's ImageBitmap type
          if ('close' in bitmap) {
            bitmap.close()
          }
        }
      })
      .catch(() => {
        // createImageBitmap rejected; nothing to clean up or draw
      })
  }

  function drawSpectrogram(input: Uint8Array[][] | Uint8Array[], beforeReady?: () => void): void {
    deps.markDrawVersion()
    if (!input || input.length === 0 || input.every((channel) => !channel || channel.length === 0)) {
      clearCanvases()
      return
    }

    // Coercing isNaN distinguishes flat [frame][bin] (from frequenciesDataUrl) from [channel][frame][bin]
    const frequenciesData: Uint8Array[][] = isNaN(input[0][0] as unknown as number)
      ? (input as Uint8Array[][])
      : [input as Uint8Array[]]

    clearCanvases()

    const settings = deps.getSettings()
    const totalHeight = settings.height * frequenciesData.length
    deps.wrapper.style.height = totalHeight + 'px'

    const totalWidth = deps.getWidth()
    if (totalWidth === 0 || totalHeight === 0) return

    const wavesurfer = deps.getWavesurfer()
    const maxCanvasWidth = Math.min(deps.maxCanvasWidth, totalWidth)
    const virtualize = totalWidth > 3 * maxCanvasWidth && totalWidth > wavesurfer.getWidth()

    // Virtualized canvases resample their own range instead of retaining a column for
    // every offscreen pixel. Keep the full-width cache for non-virtualized redraws.
    const needsResampling = totalWidth !== frequenciesData[0].length
    const resamplePage = virtualize && needsResampling
    const perCanvasWidth = resamplePage ? Math.min(maxCanvasWidth, MAX_RESAMPLED_PAGE_WIDTH) : maxCanvasWidth
    const numCanvases = Math.ceil(totalWidth / perCanvasWidth)
    let channels = frequenciesData
    if (virtualize) {
      clearResampledCache()
    } else if (needsResampling) {
      if (!cachedResampledData || cachedWidth !== totalWidth) {
        cachedResampledData = efficientResample(frequenciesData, totalWidth)
        cachedWidth = totalWidth
      }
      channels = cachedResampledData
    }

    const bufferSampleRate = deps.getBufferSampleRate()
    const freqFrom = bufferSampleRate ? bufferSampleRate / 2 : (deps.getOptionsSampleRate() || 0) / 2

    const freqMax = deps.getFrequencyMax() || freqFrom
    deps.setFrequencyMax(freqMax)

    const freqMin = settings.frequencyMin
    const colorMap = deps.getColorMap()
    const shouldDrawBackground = freqMax > freqFrom
    const bgColor = shouldDrawBackground ? colorMap[colorMap.length - 1] : null

    const drawCanvas = (canvasIndex: number) => {
      if (canvasIndex < 0 || canvasIndex >= numCanvases) return
      if (canvasPages.has(canvasIndex)) return

      const offset = canvasIndex * perCanvasWidth
      const canvasWidth = Math.min(perCanvasWidth, totalWidth - offset)
      if (canvasWidth <= 0) return

      const canvas = createSingleCanvas(canvasWidth, totalHeight, offset)
      canvasPages.set(canvasIndex, canvas)
      const canvasCtx = canvas.getContext('2d')
      if (!canvasCtx) return

      if (shouldDrawBackground && bgColor) {
        canvasCtx.fillStyle = `rgba(${bgColor[0] * 255}, ${bgColor[1] * 255}, ${bgColor[2] * 255}, ${bgColor[3]})`
        canvasCtx.fillRect(0, 0, canvasWidth, totalHeight)
      }

      for (let c = 0; c < channels.length; c++) {
        drawSpectrogramSegment(
          channels[c],
          resamplePage,
          canvasCtx,
          canvasWidth,
          settings.height,
          c * settings.height,
          offset,
          totalWidth,
          freqFrom,
          freqMin,
          freqMax,
          settings.scale,
          colorMap,
        )
      }
    }

    if (!virtualize) {
      for (let i = 0; i < numCanvases; i++) drawCanvas(i)
    } else {
      const renderVisibleCanvases = () => {
        const scrollLeft = wavesurfer.getScroll()
        const viewportWidth = wavesurfer.getWidth()
        const buffer = viewportWidth / 2
        const first = Math.max(0, Math.floor((scrollLeft - buffer) / perCanvasWidth))
        const last = Math.min(numCanvases - 1, Math.ceil((scrollLeft + viewportWidth + buffer) / perCanvasWidth) - 1)

        for (let i = first; i <= last; i++) drawCanvas(i)
        if (canvasPages.size > deps.maxNodes) {
          for (const [index, canvas] of canvasPages) {
            if (index >= first && index <= last) continue
            canvas.remove()
            canvasPages.delete(index)
          }
        }
      }

      renderVisibleCanvases()
      let cancelFrame: (() => void) | undefined
      const unsubscribe = wavesurfer.on('scroll', () => {
        if (cancelFrame) return
        cancelFrame = deps.raf(() => {
          cancelFrame = undefined
          renderVisibleCanvases()
        })
      })
      scrollUnsubscribe = () => {
        unsubscribe()
        cancelFrame?.()
      }
    }

    if (deps.getHasLabels()) {
      deps.loadLabels(frequenciesData.length)
    }

    beforeReady?.()
    deps.emitReady()
  }

  return {
    drawSpectrogram,
    clearCanvases,
    clearResampledCache,
    getCanvases: () => Array.from(canvasPages.values()),
    getCachedResampledData: () => cachedResampledData,
  }
}
