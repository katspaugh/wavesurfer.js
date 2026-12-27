/**
 * The Colorize plugin colors the waveform by the frequency of the sound
 */

import { type BasePluginEvents } from '../base-plugin.js'
import { definePlugin } from '../define-plugin.js'
import createElement from '../dom.js'
import FFT from '../fft.js'
import { effect } from '../reactive/store.js'
import { getPixelRatio, resolveBarDimensions, resolveColorValue } from '../renderer-utils.js'
import { withDefaults } from '../with-defaults.js'

export type ColorizePluginOptions = {
  /** The colors from low to high frequencies, a rainbow from red to violet by default */
  colors?: string[]
  /**
   * The frequency in Hz that gets the first color
   * @default 80
   */
  frequencyMin?: number
  /**
   * The frequency in Hz that gets the last color. The audio has no sound above half of the
   * `sampleRate` option of WaveSurfer, which is 8000 Hz by default.
   * @default 4000
   */
  frequencyMax?: number
}

const defaultOptions = {
  colors: ['#e6194b', '#ff8c1a', '#e6c700', '#2eb84d', '#1fa3d9', '#7a4dff'],
  frequencyMin: 80,
  frequencyMax: 4000,
}

export type ColorizePluginEvents = BasePluginEvents

const WINDOW_SECONDS = 0.025
const MAX_WINDOWS_PER_COLUMN = 4
const SCALE_WIDTH = 256

/** Finds the pitch that stands out in a range of samples, as the binary logarithm of its frequency */
function createAnalyzer(audio: AudioBuffer) {
  const size = 2 ** Math.round(Math.log2(audio.sampleRate * WINDOW_SECONDS))
  const hop = size / 2
  const fft: FFT = new (FFT as any)(size, audio.sampleRate, 'hann')
  const pitches = Float32Array.from({ length: hop }, (_, bin) => Math.log2((bin * audio.sampleRate) / size))
  const samples = new Float32Array(size)
  const windowCount = Math.ceil(audio.length / hop) + 1
  const channels = Array.from({ length: audio.numberOfChannels }, () => ({
    weights: new Float32Array(windowCount).fill(NaN),
    sums: new Float32Array(windowCount),
  }))

  const measure = (channel: number, index: number) => {
    const { weights, sums } = channels[channel]
    if (!isNaN(weights[index])) return
    const start = (index - 1) * hop
    samples.fill(0)
    samples.set(audio.getChannelData(channel).subarray(Math.max(0, start), start + size), Math.max(0, -start))
    const spectrum = fft.calculateSpectrum(samples)
    let weight = 0
    let sum = 0
    // The window spreads a constant offset of the samples over the first two bins
    for (let bin = 2; bin < hop; bin++) {
      // Music loses about 3 dB per octave, which the bin number makes up for. The square lets the
      // loudest tones decide, so that a drum and a cymbal don't average to a voice.
      const binWeight = (spectrum[bin] ** 2 * bin) ** 2
      weight += binWeight
      sum += binWeight * pitches[bin]
    }
    weights[index] = weight
    sums[index] = sum
  }

  return (channelIndexes: number[], start: number, end: number): number | null => {
    const first = Math.floor(start / hop)
    const last = Math.min(windowCount - 1, Math.ceil(end / hop))
    const step = Math.max(1, Math.ceil((last - first + 1) / MAX_WINDOWS_PER_COLUMN))
    let weight = 0
    let sum = 0
    for (const channel of channelIndexes) {
      // Multiples of the step, so that a small change of the width measures the same windows
      for (let index = Math.ceil(first / step) * step; index <= last; index += step) {
        measure(channel, index)
        const distance = Math.max(0, start / hop - index, index - end / hop)
        weight += channels[channel].weights[index] * (1 - distance)
        sum += channels[channel].sums[index] * (1 - distance)
      }
    }
    return weight > 0 ? sum / weight : null
  }
}

function createStrip(width: number) {
  const canvas = createElement('canvas', { width, height: 1 }) as HTMLCanvasElement
  return { canvas, context: canvas.getContext('2d') as CanvasRenderingContext2D }
}

function createColorScale(colors: string[]): HTMLCanvasElement {
  const { canvas, context } = createStrip(SCALE_WIDTH)
  const gradient = context.createLinearGradient(0, 0, SCALE_WIDTH, 0)
  colors.forEach((color, i) => gradient.addColorStop(i / Math.max(1, colors.length - 1), color))
  context.fillStyle = gradient
  context.fillRect(0, 0, SCALE_WIDTH, 1)
  return canvas
}

const getCssPixels = ({ style }: HTMLElement, property: string) => parseFloat(style.getPropertyValue(property))

const ColorizePlugin = definePlugin<ColorizePluginOptions, ColorizePluginEvents, object>(
  'ColorizePlugin',
  (ctx, options) => {
    const { colors, frequencyMin, frequencyMax } = withDefaults(defaultOptions, options)
    const lowestPitch = Math.log2(Math.max(1, frequencyMin))
    const highestPitch = Math.log2(frequencyMax)
    const colorScale = createColorScale(colors)
    const wrapper = ctx.wavesurfer.getWrapper()
    const canvases = wrapper.querySelector('.canvases') as HTMLElement
    const progress = wrapper.querySelector('.progress') as HTMLElement
    const analyzers = new WeakMap<AudioBuffer, ReturnType<typeof createAnalyzer>>()

    let audio: AudioBuffer | null = null
    ctx.scope.add(
      effect(() => {
        const buffer = ctx.state.audioBuffer.value
        // The old waveform stays while new audio loads
        if (!buffer) return
        const { sampleRate } = ctx.wavesurfer.options
        const isDecoded = Math.abs(buffer.sampleRate - sampleRate) < 1
        // The same audio can get another duration, which changes its rate
        if (!isDecoded && buffer.length === audio?.length && buffer.numberOfChannels === audio.numberOfChannels) return
        // Peaks are not sound, except when there is one for each sample, as in a Minimap
        audio = isDecoded || buffer.sampleRate > sampleRate ? buffer : null
      }, [ctx.state.audioBuffer]),
    )

    // Scroll cleanup may reattach a painted canvas. Applying a translucent tint twice changes its color.
    const colored = new WeakSet<HTMLCanvasElement>()
    const colorize = (canvas: HTMLCanvasElement) => {
      if (colored.has(canvas)) return
      const context = canvas.getContext('2d')
      if (!audio || !context || !canvas.width) return
      colored.add(canvas)
      const getPitch = analyzers.get(audio) ?? createAnalyzer(audio)
      analyzers.set(audio, getPitch)

      const { splitChannels } = ctx.wavesurfer.options
      const channel = Array.from(canvases.children).indexOf(canvas.parentElement as HTMLElement)
      const channels = splitChannels ? [channel] : [0, 1].slice(0, audio.numberOfChannels)
      const wsOptions = { ...ctx.wavesurfer.options, ...splitChannels?.[channel] }
      const pixelRatio = getPixelRatio(window.devicePixelRatio)
      const { barWidth, barGap } = resolveBarDimensions(wsOptions, pixelRatio)
      const columnWidth = Math.max(barWidth + barGap, pixelRatio)
      const offset = getCssPixels(canvas, '--canvas-offset')
      const left = offset * pixelRatio
      const samplesPerPixel = audio.length / (getCssPixels(canvases, '--waveform-width') * pixelRatio)

      // The colors change in the middle of the gaps, because the edges of a bar can be half a pixel
      const strip = createStrip(Math.ceil((canvas.width + barGap / 2) / columnWidth))
      for (let column = 0; column < strip.canvas.width; column++) {
        // The renderer rounds, so a bar shows the peaks around its left edge
        const start = left + Math.max(0, column - 0.5) * columnWidth
        const end = left + (column + 0.5) * columnWidth
        const pitch = getPitch(channels, start * samplesPerPixel, end * samplesPerPixel)
        if (pitch === null) continue
        const position = (pitch - lowestPitch) / (highestPitch - lowestPitch)
        const scaleX = Math.round(Math.min(1, Math.max(0, position)) * (SCALE_WIDTH - 1))
        strip.context.drawImage(colorScale, scaleX, 0, 1, 1, column, 0, 1, 1)
      }

      context.save()
      context.resetTransform()
      context.globalAlpha = 1
      context.globalCompositeOperation = 'source-atop'
      context.imageSmoothingEnabled = false
      context.drawImage(strip.canvas, -barGap / 2, 0, strip.canvas.width * columnWidth, canvas.height)
      context.restore()

      // Draw the played part again, because a translucent progressColor lets the colors through
      const progressCanvas = Array.from(progress.children[channel].querySelectorAll('canvas')).find(
        (progressCanvas) => getCssPixels(progressCanvas, '--canvas-offset') === offset,
      )
      const progressContext = progressCanvas?.getContext('2d')
      if (progressContext) {
        progressContext.globalCompositeOperation = 'copy'
        progressContext.drawImage(canvas, 0, 0)
        progressContext.globalCompositeOperation = 'source-atop'
        progressContext.fillStyle = resolveColorValue(wsOptions.progressColor, pixelRatio, canvas.height)
        progressContext.fillRect(0, 0, canvas.width, canvas.height)
      }
    }

    // The renderer adds canvases on every render and also while the waveform scrolls
    const observer = new MutationObserver((records) => {
      for (const { addedNodes } of records) {
        addedNodes.forEach((node) => {
          if (node instanceof HTMLCanvasElement && canvases.contains(node)) colorize(node)
        })
      }
    })
    observer.observe(canvases, { childList: true, subtree: true })
    canvases.querySelectorAll('canvas').forEach(colorize)

    ctx.scope.add(() => {
      observer.disconnect()
      // Draw the waveform again without the colors
      ctx.wavesurfer.setOptions({})
    })

    return {}
  },
)

export default ColorizePlugin
