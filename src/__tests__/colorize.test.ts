import WaveSurfer, { type WaveSurferOptions } from '../wavesurfer.js'
import ColorizePlugin, { type ColorizePluginOptions } from '../plugins/colorize.js'
import MinimapPlugin from '../plugins/minimap.js'
import { ensureGlobalAudioBufferStub } from './helpers/audio-buffer.js'
import { installMatchMediaStub } from './helpers/match-media.js'

const SAMPLE_RATE = 8000
const WIDTH = 100

/** One second of sound for each frequency, 0 is silence */
const sequence = (...frequencies: number[]) =>
  Float32Array.from({ length: SAMPLE_RATE * frequencies.length }, (_, i) =>
    Math.sin((2 * Math.PI * frequencies[Math.floor(i / SAMPLE_RATE)] * i) / SAMPLE_RATE),
  )

const range = { frequencyMin: 100, frequencyMax: 1600 }
const progressColor = 'rgba(0, 0, 0, 0.5)'

/** A name, or a place on the color scale from 0 to 255 */
type Color = string | number | undefined

/** jsdom has no canvas: this one keeps the color of each pixel in a single row */
class RowContext {
  row: Color[] = []
  fillStyle: unknown = ''
  globalCompositeOperation = 'source-over'
  private bars: number[][] = []

  constructor(readonly canvas: HTMLCanvasElement) {}

  private paint(from: number, to: number, getColor: (x: number) => Color) {
    for (let x = Math.max(0, Math.round(from)); x < Math.min(this.canvas.width, Math.round(to)); x++) {
      const color = getColor(x)
      const below = this.row[x]
      if (this.globalCompositeOperation === 'copy') this.row[x] = color
      else if (this.globalCompositeOperation === 'source-in') this.row[x] = below && color
      else if (color !== undefined && (below !== undefined || this.globalCompositeOperation === 'source-over')) {
        this.row[x] = `${color}`.startsWith('rgba') ? `${color} over ${below}` : color
      }
    }
  }

  createLinearGradient = () => ({ addColorStop: () => undefined })
  save = () => undefined
  restore = () => Object.assign(this, { globalCompositeOperation: 'source-over' })
  resetTransform = () => undefined
  moveTo = () => undefined
  lineTo = () => undefined
  closePath = () => undefined
  beginPath = () => (this.bars = [])
  rect = (x: number, _y: number, width: number) => this.bars.push([x, x + width])

  fill() {
    const shapes = this.bars.length ? this.bars : [[0, this.canvas.width]]
    shapes.forEach(([from, to]) => this.paint(from, to, () => this.fillStyle as string))
  }

  fillRect(x: number, _y: number, width: number) {
    this.paint(x, x + width, (x) => (typeof this.fillStyle === 'string' ? this.fillStyle : x))
  }

  drawImage(source: HTMLCanvasElement, ...args: number[]) {
    if (!source.width) throw new DOMException('The source has no width', 'InvalidStateError')
    const [sx, , sw, , dx, , dw] =
      args.length === 8 ? args : [0, 0, source.width, 0, args[0], 0, args[2] ?? source.width]
    const { row } = getContext(source)
    this.paint(dx, dx + dw, (x) => row[sx + Math.floor(((x + 0.5 - dx) * sw) / dw)])
  }
}

const contexts = new WeakMap<HTMLCanvasElement, RowContext>()

const getContext = (canvas: HTMLCanvasElement) => {
  const context = contexts.get(canvas) ?? new RowContext(canvas)
  contexts.set(canvas, context)
  return context
}

const getColors = (wavesurfer: WaveSurfer, layer = 'canvases') =>
  Array.from(wavesurfer.getWrapper().querySelectorAll<HTMLCanvasElement>(`.${layer} canvas`)).map(
    (canvas) => getContext(canvas).row,
  )

const createWaveSurfer = async (channels: Float32Array[], options: Partial<WaveSurferOptions> = {}) => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const wavesurfer = WaveSurfer.create({
    container,
    peaks: channels,
    duration: channels[0].length / SAMPLE_RATE,
    ...options,
  })
  await new Promise<void>((resolve) => wavesurfer.once('ready', () => resolve()))
  return wavesurfer
}

const colorize = (options?: ColorizePluginOptions) => ({ plugins: [ColorizePlugin.create(options)] })

describe('ColorizePlugin', () => {
  const originalGetContext = HTMLCanvasElement.prototype.getContext

  beforeAll(() => {
    ensureGlobalAudioBufferStub()
    installMatchMediaStub()
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => WIDTH })
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement) {
      return getContext(this)
    } as unknown as typeof originalGetContext
  })

  afterAll(() => {
    HTMLCanvasElement.prototype.getContext = originalGetContext
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth
  })

  afterEach(() => {
    document.body.innerHTML = ''
    window.devicePixelRatio = 1
  })

  test('colors the waveform by the frequency of the sound', async () => {
    const [colors] = getColors(await createWaveSurfer([sequence(100, 400, 1600)], colorize(range)))
    expect(colors).toHaveLength(WIDTH)
    expect(colors[15]).toBeLessThan(10)
    expect(colors[50]).toBeGreaterThan(120)
    expect(colors[50]).toBeLessThan(136)
    expect(colors[85]).toBeGreaterThan(245)
  })

  test('colors a zoomed waveform with several canvases', async () => {
    window.devicePixelRatio = 2
    const options = { ...colorize(range), minPxPerSec: WIDTH }
    const [first, second, third] = getColors(await createWaveSurfer([sequence(100, 400, 1600)], options))
    expect(first).toHaveLength(WIDTH * 2)
    expect(Math.max(...(first.slice(0, 190) as number[]))).toBeLessThan(10)
    expect(Math.min(...(second.slice(10, 190) as number[]))).toBeGreaterThan(120)
    expect(Math.max(...(second.slice(10, 190) as number[]))).toBeLessThan(136)
    expect(Math.min(...(third.slice(10) as number[]))).toBeGreaterThan(245)
  })

  test('does not layer a second tint over a reattached canvas', async () => {
    const wavesurfer = await createWaveSurfer([sequence(400)], colorize())
    const canvas = wavesurfer.getWrapper().querySelector<HTMLCanvasElement>('.canvases canvas')!
    expect(getContext(canvas).row[50]).toEqual(expect.any(Number))
    const draw = jest.spyOn(getContext(canvas), 'drawImage')
    canvas.parentElement!.appendChild(canvas)
    await Promise.resolve()
    expect(draw).not.toHaveBeenCalled()
    wavesurfer.destroy()
  })

  test('keeps the wave color for silence', async () => {
    const [colors] = getColors(await createWaveSurfer([sequence(1000, 0)], { ...colorize(), waveColor: 'gray' }))
    expect(colors[25]).toEqual(expect.any(Number))
    expect(colors[75]).toBe('gray')
  })

  test('ignores a constant offset of the samples', async () => {
    const audio = sequence(1600).map((sample) => 0.8 + sample / 10)
    const [colors] = getColors(await createWaveSurfer([audio], colorize(range)))
    expect(colors[50]).toBeGreaterThan(245)
  })

  test('colors the split channels by their own sound', async () => {
    const options = { ...colorize(), splitChannels: [{}, { barWidth: 3, barGap: 1, progressColor }] }
    const wavesurfer = await createWaveSurfer([sequence(100), sequence(3000)], options)
    const [left, right] = getColors(wavesurfer)
    expect(left[51]).toBeLessThan(50)
    expect(left.filter((color) => color === undefined)).toHaveLength(0)
    expect(right[49]).toBeGreaterThan(200)
    expect(right.slice(48, 52)).toEqual([right[49], right[49], right[49], undefined])
    expect(getColors(wavesurfer, 'progress')[1][49]).toBe(`${progressColor} over ${right[49]}`)
  })

  test('colors the waveform by the sound of both channels', async () => {
    const [colors] = getColors(await createWaveSurfer([sequence(100, 0), sequence(0, 1600)], colorize(range)))
    expect(colors[25]).toBeLessThan(10)
    expect(colors[75]).toBeGreaterThan(245)
  })

  test('colors sounds outside the range like its ends', async () => {
    const options = colorize({ frequencyMin: 400, frequencyMax: 800 })
    const [colors] = getColors(await createWaveSurfer([sequence(200, 1600)], options))
    expect(colors[25]).toBe(0)
    expect(colors[75]).toBe(255)
  })

  test('gives each bar one color', async () => {
    const twoTonesPerBar = Array.from({ length: WIDTH / 2 }, (_, i) => 100 * 1.1 ** i)
    const options = { ...colorize(), barWidth: 3, barGap: 1 }
    const [colors] = getColors(await createWaveSurfer([sequence(...twoTonesPerBar)], options))
    const bars = Array.from({ length: WIDTH / 4 }, (_, i) => colors.slice(i * 4, i * 4 + 3))
    bars.forEach((bar) => expect(new Set(bar).size).toBe(1))
    expect(new Set(bars.map(([color]) => color)).size).toBeGreaterThan(20)
  })

  test('colors a bar by the sound that gives it its height', async () => {
    const halfPixels = Array.from({ length: WIDTH * 2 }, (_, i) => (i === 77 || i === 78 ? 1000 : 0))
    const options = { ...colorize(), barWidth: 3, barGap: 1 }
    const [colors] = getColors(await createWaveSurfer([sequence(...halfPixels)], options))
    expect(colors[37]).not.toEqual(expect.any(Number))
    expect(colors[41]).toEqual(expect.any(Number))
  })

  test('shows the colors through a translucent progress color', async () => {
    const wavesurfer = await createWaveSurfer([sequence(100, 1000)], { ...colorize(), progressColor })
    expect(getColors(wavesurfer, 'progress')).toEqual(
      getColors(wavesurfer).map((colors) => colors.map((color) => `${progressColor} over ${color}`)),
    )
  })

  test('shows the colors in the played part of a zoomed waveform', async () => {
    const options = { ...colorize(range), progressColor, minPxPerSec: WIDTH }
    const wavesurfer = await createWaveSurfer([sequence(100, 400, 1600)], options)
    const played = getColors(wavesurfer, 'progress').map((colors) => colors[50])
    expect(played).toEqual(getColors(wavesurfer).map((colors) => `${progressColor} over ${colors[50]}`))
    expect(new Set(played).size).toBe(3)
  })

  test('keeps the wave color when there are only peaks', async () => {
    const options = { ...colorize(), waveColor: 'gray', duration: 4 }
    const [colors] = getColors(await createWaveSurfer([sequence(1000)], options))
    expect(new Set(colors)).toEqual(new Set(['gray']))
  })

  test('keeps the wave color for the peaks of exportPeaks', async () => {
    const audio = await createWaveSurfer([sequence(100, 3000)], { ...colorize(), waveColor: 'gray' })
    const peaks = audio.exportPeaks().map((channel) => Float32Array.from(channel))
    const [colors] = getColors(await createWaveSurfer(peaks, { ...colorize(), waveColor: 'gray', duration: 2 }))
    expect(new Set(colors)).toEqual(new Set(['gray']))

    audio.setOptions({ peaks, duration: 2 })
    await Promise.resolve()
    expect(new Set(getColors(audio)[0])).toEqual(new Set(['gray']))
  })

  test('keeps the wave color for peaks that replace as many samples', async () => {
    const audio = sequence(100, 3000)
    const wavesurfer = await createWaveSurfer([audio], { ...colorize(), waveColor: 'gray' })
    wavesurfer.setOptions({ peaks: [audio, audio], duration: 4, splitChannels: [{}, {}] })
    await Promise.resolve()
    expect(new Set(getColors(wavesurfer).flat())).toEqual(new Set(['gray']))
  })

  test('colors audio with a higher sample rate, as in a Minimap', async () => {
    const audio = [sequence(100, 3000)]
    const colors = getColors(await createWaveSurfer(audio, colorize()))
    expect(getColors(await createWaveSurfer(audio, { ...colorize(), sampleRate: SAMPLE_RATE / 2 }))).toEqual(colors)
  })

  test.each([1, 4])('keeps the colors when the duration changes to %d s', async (duration) => {
    const wavesurfer = await createWaveSurfer([sequence(100, 3000)], colorize())
    const before = getColors(wavesurfer)
    wavesurfer.setOptions({ duration })
    await Promise.resolve()
    expect(getColors(wavesurfer)).toEqual(before)
  })

  test('colors the waveform of a Minimap', async () => {
    const wavesurfer = await createWaveSurfer([sequence(100, 3000)])
    const container = document.createElement('div')
    const minimap = wavesurfer.registerPlugin(MinimapPlugin.create({ ...colorize(), container }))
    await new Promise<void>((resolve) => minimap.once('ready', () => resolve()))
    const shadowRoot = Array.from(container.querySelectorAll('*')).find(({ shadowRoot }) => shadowRoot)?.shadowRoot
    const canvas = shadowRoot?.querySelector('.canvases canvas') as HTMLCanvasElement
    expect(getContext(canvas).row[25]).toBeLessThan(50)
    expect(getContext(canvas).row[75]).toBeGreaterThan(200)
  })

  test('exports the colors directly after a drawing', async () => {
    const toDataURL = jest.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (
      this: HTMLCanvasElement,
    ) {
      return `${getContext(this).row[50]}`
    })
    const wavesurfer = await createWaveSurfer([sequence(100)], colorize())
    const [low] = await wavesurfer.exportImage('image/png', 1, 'dataURL')

    wavesurfer.setOptions({ height: 80 })
    expect(await wavesurfer.exportImage('image/png', 1, 'dataURL')).toEqual([low])

    let exported = Promise.resolve<string[]>([])
    wavesurfer.once('zoom', () => (exported = wavesurfer.exportImage('image/png', 1, 'dataURL')))
    wavesurfer.zoom(WIDTH / 2)
    expect(await exported).toEqual([low])

    wavesurfer.once('ready', () => (exported = wavesurfer.exportImage('image/png', 1, 'dataURL')))
    await wavesurfer.load('', [sequence(3000)], 1)
    expect(Number((await exported)[0])).toBeGreaterThan(200)
    toDataURL.mockRestore()
  })

  test('keeps the colors of a long waveform when its width changes a little', async () => {
    const tones = Array.from({ length: 2000 }, (_, i) => 100 * 2 ** ((i * 7919) % 5))
    const audio = Float32Array.from({ length: tones.length * 256 }, (_, i) =>
      Math.sin((2 * Math.PI * tones[Math.floor(i / 256)] * i) / SAMPLE_RATE),
    )
    const wavesurfer = await createWaveSurfer([audio], colorize())
    const getColorsAt = async (width: number) => {
      wavesurfer.zoom(width / wavesurfer.getDuration())
      await Promise.resolve()
      return getColors(wavesurfer).flat() as number[]
    }
    const before = await getColorsAt(WIDTH * 2)
    const after = await getColorsAt(WIDTH * 2 + 1)
    const changes = before.map((color, x) => Math.abs(color - after[x]))
    expect(Math.max(...changes)).toBeLessThan(25)
  })

  test('ignores a canvas without width', async () => {
    window.devicePixelRatio = 60 / 39
    const colors = getColors(await createWaveSurfer([sequence(1000)], colorize()))
    expect(colors).toHaveLength(2)
    expect(colors[0][50]).toEqual(expect.any(Number))
  })

  test('keeps the colors while new audio loads', async () => {
    const wavesurfer = await createWaveSurfer([sequence(1000)], colorize())
    global.fetch = jest.fn(() => new Promise<Response>(() => undefined))
    void wavesurfer.load('audio.mp3')
    wavesurfer.setOptions({ height: 50 })
    await Promise.resolve()
    expect(getColors(wavesurfer)[0][50]).toEqual(expect.any(Number))
  })

  test('colors a waveform by the audio that loaded while it was hidden', async () => {
    const wavesurfer = await createWaveSurfer([sequence(100)], colorize())
    const width = jest.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(0)
    await wavesurfer.load('', [sequence(3000)], 1)
    expect(getColors(wavesurfer)).toHaveLength(0)
    width.mockRestore()

    global.fetch = jest.fn(() => new Promise<Response>(() => undefined))
    void wavesurfer.load('audio.mp3')
    wavesurfer.setOptions({ height: 50 })
    await Promise.resolve()
    expect(getColors(wavesurfer)[0][50]).toBeGreaterThan(200)
  })

  test('colors a waveform that is already drawn, until the plugin is destroyed', async () => {
    const wavesurfer = await createWaveSurfer([sequence(1000)], { waveColor: 'gray' })
    expect(getColors(wavesurfer)[0][50]).toBe('gray')

    const plugin = wavesurfer.registerPlugin(ColorizePlugin.create())
    expect(getColors(wavesurfer)[0][50]).toEqual(expect.any(Number))

    plugin.destroy()
    await Promise.resolve()
    expect(getColors(wavesurfer)[0][50]).toBe('gray')
  })
})
