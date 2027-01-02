import EnvelopePlugin from '../plugins/envelope.js'
import { signal } from '../reactive/store.js'
import { createEmitter } from './helpers/create-emitter.js'
import { installMatchMediaStub } from './helpers/match-media.js'
import { FakeSvgPointList, mockSvgGeometry } from './helpers/svg-geometry.js'

// Only the slice of WaveSurfer that EnvelopePlugin's volume path reads. The polyline is never
// built here (that needs 'decode' plus the SVG geometry jsdom lacks — see envelope-leaks.test.ts);
// onTimeUpdate works off the points array alone, which is what these tests drive.
const createWaveSurfer = (duration: number, currentTime = 0) => {
  const wrapper = document.createElement('div')
  document.body.appendChild(wrapper)
  const state = { duration: signal(duration) }

  return {
    ...createEmitter(),
    getState: () => state,
    getWrapper: () => wrapper,
    getDuration: () => duration,
    getDecodedData: () => null,
    getVolume: () => 1,
    getCurrentTime: () => currentTime,
    setVolume: jest.fn(),
  }
}

describe('EnvelopePlugin volume interpolation', () => {
  beforeAll(() => {
    installMatchMediaStub()
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('keeps the order of points at the same time in setPoints and addPoint', () => {
    const ws = createWaveSurfer(10)
    const plugin = EnvelopePlugin.create()
    plugin._init(ws as any)

    // The volume jumps from 0.2 to 1 at 5 seconds
    const points = [
      { time: 2, volume: 0.2 },
      { time: 5, volume: 0.2 },
      { time: 5, volume: 1 },
      { time: 8, volume: 1 },
    ]
    plugin.setPoints(points)
    expect(plugin.getPoints().map((point) => point.volume)).toEqual([0.2, 0.2, 1, 1])

    ws.emit('timeupdate', 3.5)
    expect(plugin.getCurrentVolume()).toBe(0.2)
    ws.emit('timeupdate', 6.5)
    expect(plugin.getCurrentVolume()).toBe(1)
  })

  it('interpolates linearly between two points', () => {
    const ws = createWaveSurfer(10)
    const plugin = EnvelopePlugin.create({
      points: [
        { time: 0, volume: 0.2 },
        { time: 10, volume: 1 },
      ],
    })
    plugin._init(ws as any)

    ws.emit('timeupdate', 5)

    expect(plugin.getCurrentVolume()).toBe(0.6)
  })

  it('interpolates unsorted initial points without reordering the input array', () => {
    const ws = createWaveSurfer(10)
    const end = { time: 8, volume: 1 }
    const start = { time: 2, volume: 0 }
    const middle = { time: 4, volume: 0.2 }
    const points = [end, start, middle]
    const plugin = EnvelopePlugin.create({ points })
    plugin._init(ws as any)

    ws.emit('timeupdate', 3)

    expect(plugin.getCurrentVolume()).toBe(0.1)
    expect(plugin.getPoints()).toEqual([start, middle, end])
    expect(points).toEqual([end, start, middle])
  })

  // A point at the very end of the track makes the synthesized end point coincide with it, so the
  // interpolation divided by a zero time difference. NaN survived the 0..1 clamp and reached
  // setVolume(), where both backends reject it: HTMLMediaElement.volume and AudioParam.value are
  // restricted doubles, so assigning NaN throws a TypeError out of the 'timeupdate' emit.
  it('holds the last point volume when it sits at the end of the track', () => {
    const ws = createWaveSurfer(10)
    const plugin = EnvelopePlugin.create({
      points: [
        { time: 0, volume: 1 },
        { time: 10, volume: 0 },
      ],
    })
    plugin._init(ws as any)

    const emitted: number[] = []
    plugin.on('volume-change', (volume) => emitted.push(volume))

    ws.emit('timeupdate', 10)

    expect(plugin.getCurrentVolume()).toBe(0)
    expect(emitted).toEqual([0])
    expect(ws.setVolume).not.toHaveBeenCalledWith(NaN)
  })

  it('keeps the volume finite across the whole timeline', () => {
    const ws = createWaveSurfer(10)
    const plugin = EnvelopePlugin.create({
      points: [
        { time: 0, volume: 1 },
        { time: 4, volume: 0.5 },
        { time: 10, volume: 0 },
      ],
    })
    plugin._init(ws as any)

    for (let time = 0; time <= 10; time += 0.25) {
      ws.emit('timeupdate', time)
    }

    const volumes = ws.setVolume.mock.calls.map(([volume]) => volume)
    expect(volumes.every(Number.isFinite)).toBe(true)
  })

  it('does not set a NaN volume when the duration is not known yet', () => {
    const ws = createWaveSurfer(0)
    const plugin = EnvelopePlugin.create({ points: [] })
    plugin._init(ws as any)

    ws.emit('timeupdate', 0)

    expect(ws.setVolume).not.toHaveBeenCalledWith(NaN)
  })
})

// Browsers keep x as a 32-bit float
const createRoundedPoint = () => {
  let x = 0
  return {
    y: 0,
    get x() {
      return x
    },
    set x(value: number) {
      x = Math.fround(value)
    },
  } as SVGPoint
}

describe('EnvelopePlugin initialization and options', () => {
  beforeAll(() => {
    installMatchMediaStub()
  })

  afterEach(() => {
    document.body.innerHTML = ''
    jest.restoreAllMocks()
  })

  // A plugin registered AFTER the audio has already been decoded never gets a
  // 'decode' event, so without an "already decoded" init path (like the one
  // minimap/timeline have) its UI never rendered.
  it('renders its UI on init when the audio is already decoded', () => {
    const ws = {
      ...createWaveSurfer(10),
      getDecodedData: () => ({ duration: 10 }),
    }
    const plugin = EnvelopePlugin.create({ points: [] })
    plugin._init(ws as any)

    expect(ws.getWrapper().querySelector('[part="envelope"]')).not.toBeNull()
  })

  it('does not render the polyline UI before the audio is decoded', () => {
    const ws = createWaveSurfer(0)
    const plugin = EnvelopePlugin.create({ points: [] })
    plugin._init(ws as any)

    expect(ws.getWrapper().querySelector('[part="envelope"]')).toBeNull()
  })

  // `||` option fallbacks made falsy option values unusable: dragPointSize: 0
  // (hidden drag points) silently fell back to the default of 10.
  it('respects dragPointSize: 0 instead of falling back to the default', () => {
    const ws = createWaveSurfer(10)
    const plugin = EnvelopePlugin.create({ points: [], dragPointSize: 0 })
    plugin._init(ws as any)
    ws.emit('decode', 10)

    const svg = ws.getWrapper().querySelector('svg') as SVGSVGElement
    mockSvgGeometry(svg)

    plugin.addPoint({ time: 5, volume: 0.5 })

    const circle = svg.querySelector('ellipse') as SVGEllipseElement
    expect(circle).toBeTruthy()
    expect(circle.getAttribute('rx')).toBe('0')
  })

  it.each([
    [4, '4'],
    ['2px', '2px'],
  ])('draws the line with lineWidth %j', (lineWidth, strokeWidth) => {
    const ws = createWaveSurfer(10)
    const plugin = EnvelopePlugin.create({ lineWidth })
    plugin._init(ws as any)
    ws.emit('decode', 10)

    const line = ws.getWrapper().querySelector('polyline') as SVGPolylineElement
    expect(line.getAttribute('stroke-width')).toBe(strokeWidth)
  })

  it('draws points at nearly the same time in the order of the list', () => {
    const ws = createWaveSurfer(10)
    const plugin = EnvelopePlugin.create({ points: [] })
    plugin._init(ws as any)
    ws.emit('decode', 10)
    const svg = ws.getWrapper().querySelector('svg') as SVGSVGElement
    mockSvgGeometry(svg)
    svg.createSVGPoint = createRoundedPoint

    plugin.addPoint({ time: 3.34, volume: 0.2 })
    plugin.addPoint({ time: 3.34, volume: 1 })
    plugin.addPoint({ time: 5.00000001, volume: 0.6 })
    plugin.addPoint({ time: 5, volume: 0.4 })

    const { points } = svg.querySelector('polyline') as SVGPolylineElement
    const line = Array.from(points).map((point) => Math.round(point.y))
    expect(line).toEqual([100, 80, 0, 60, 40, 100])
    expect(plugin.getPoints().map((point) => point.volume)).toEqual([0.2, 1, 0.4, 0.6])
  })

  it('keeps envelope strokes and point dragging stable when zoom changes the SVG size', () => {
    const ws = createWaveSurfer(10)
    const plugin = EnvelopePlugin.create({ points: [] })
    plugin._init(ws as any)
    ws.emit('decode', 10)

    const svg = ws.getWrapper().querySelector('svg') as SVGSVGElement
    mockSvgGeometry(svg, 100, 100)
    jest.spyOn(svg, 'getBoundingClientRect').mockReturnValue({ width: 400, height: 100 } as DOMRect)
    Object.defineProperty(svg, 'clientWidth', { value: 400 })
    Object.defineProperty(svg, 'clientHeight', { value: 100 })

    const point = { time: 5, volume: 0.5 }
    plugin.addPoint(point)
    const circle = svg.querySelector('ellipse') as SVGEllipseElement
    const line = svg.querySelector('polyline') as SVGPolylineElement
    expect(line.getAttribute('vector-effect')).toBe('non-scaling-stroke')
    expect(circle.getAttribute('vector-effect')).toBe('non-scaling-stroke')
    expect(circle.getAttribute('rx')).toBe('1.25')

    circle.dispatchEvent(new MouseEvent('pointerdown', { clientX: 200, clientY: 50, bubbles: true }))
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 240, clientY: 50 }))
    window.dispatchEvent(new MouseEvent('pointerup', { clientX: 240, clientY: 50 }))

    // Forty screen pixels across a four-times-wider SVG are ten viewBox units.
    expect(point.time).toBe(6)
    expect(circle.getAttribute('cx')).toBe('60')

    circle.dispatchEvent(new MouseEvent('pointerdown', { clientX: 240, clientY: 50, bubbles: true }))
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 406, clientY: 50 }))
    window.dispatchEvent(new MouseEvent('pointerup', { clientX: 406, clientY: 50 }))
    // The handle radius is 1.25 viewBox units, so 1.5 units beyond the edge removes it.
    expect(plugin.getPoints()).toHaveLength(0)
    plugin.destroy()
  })

  it('draws the points of a hidden container when it is shown', () => {
    // The polyline is drawn twice here, so every new SVG element needs the geometry that jsdom lacks
    const createElementNS = document.createElementNS.bind(document) as (ns: string, tag: string) => Element
    jest.spyOn(document, 'createElementNS').mockImplementation(((ns: string, tag: string) => {
      const element = createElementNS(ns, tag)
      if (tag === 'svg') {
        const baseVal = () => {
          const [, , width, height] = (element.getAttribute('viewBox') as string).split(' ').map(Number)
          return { baseVal: { width, height } }
        }
        Object.defineProperty(element, 'viewBox', { get: baseVal })
        Object.defineProperty(element, 'createSVGPoint', { value: () => ({ x: 0, y: 0 }) })
      } else if (tag === 'polyline') {
        Object.defineProperty(element, 'points', { value: new FakeSvgPointList([{ x: 0, y: 0 }]) })
      }
      return element
    }) as typeof document.createElementNS)

    const ws = createWaveSurfer(10)
    const wrapper = ws.getWrapper()
    const plugin = EnvelopePlugin.create({
      points: [
        { time: 2, volume: 0.5 },
        { time: 8, volume: 1 },
      ],
    })
    plugin._init(ws as any)

    // Nothing has a size in jsdom, like in a container with display: none
    ws.emit('decode', 10)
    const hiddenSvg = wrapper.querySelector('svg')
    ws.emit('redraw')
    expect(wrapper.querySelector('svg')).toBe(hiddenSvg)

    Object.defineProperty(wrapper, 'clientWidth', { value: 500 })
    Object.defineProperty(wrapper, 'clientHeight', { value: 100 })
    ws.emit('redraw')
    const svg = wrapper.querySelector('svg') as SVGSVGElement
    const handles = Array.from(svg.querySelectorAll('ellipse'))
    expect(wrapper.querySelectorAll('svg')).toHaveLength(1)
    expect(svg.getAttribute('viewBox')).toBe('0 0 500 100')
    expect(handles.map((handle) => [handle.getAttribute('cx'), handle.getAttribute('cy')])).toEqual([
      ['100', '50'],
      ['400', '0'],
    ])

    // Other redraws, e.g. a zoom, keep it
    ws.emit('redraw')
    expect(wrapper.querySelector('svg')).toBe(svg)
    plugin.destroy()
  })

  it('moves the points when a redraw comes with a new duration', () => {
    const ws = createWaveSurfer(10)
    const plugin = EnvelopePlugin.create({ points: [] })
    plugin._init(ws as any)
    ws.emit('decode', 10)

    const svg = ws.getWrapper().querySelector('svg') as SVGSVGElement
    mockSvgGeometry(svg, 100, 100)
    jest.spyOn(svg, 'getBoundingClientRect').mockReturnValue({ width: 100, height: 100 } as DOMRect)
    // Not in the order of time
    plugin.addPoint({ time: 5, volume: 0.5 })
    plugin.addPoint({ time: 2, volume: 0.8 })

    const { points } = svg.querySelector('polyline') as SVGPolylineElement
    const circles = Array.from(svg.querySelectorAll('ellipse'))
    const line = () => Array.from(points).map(({ x }) => x)
    // Same duration, e.g. a zoom
    ws.emit('redraw')
    expect(line()).toEqual([0, 20, 50, 100])

    ws.getDuration = () => 20
    ws.emit('redraw')
    expect(line()).toEqual([0, 10, 25, 100])
    expect(circles.map((circle) => circle.getAttribute('cx'))).toEqual(['25', '10'])
    expect(plugin.getPoints().map((point) => point.time)).toEqual([2, 5])

    // A drag starts from the new position: ten pixels are two seconds now
    circles[1].dispatchEvent(new MouseEvent('pointerdown', { clientX: 10, clientY: 20, bubbles: true }))
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 20, clientY: 20 }))
    window.dispatchEvent(new MouseEvent('pointerup', { clientX: 20, clientY: 20 }))
    expect(plugin.getPoints()[0].time).toBe(4)
    plugin.destroy()
  })

  it('moves the points when the duration of the media is known after the decode event', () => {
    const ws = createWaveSurfer(10)
    const plugin = EnvelopePlugin.create({ points: [] })
    plugin._init(ws as any)
    ws.emit('decode', 10)
    const svg = ws.getWrapper().querySelector('svg') as SVGSVGElement
    mockSvgGeometry(svg, 100, 100)
    plugin.addPoint({ time: 5, volume: 0.5 })

    ws.getDuration = () => 20
    ws.getState().duration.set(20)

    const { points } = svg.querySelector('polyline') as SVGPolylineElement
    expect(Array.from(points).map(({ x }) => x)).toEqual([0, 25, 100])
    expect(svg.querySelector('ellipse')?.getAttribute('cx')).toBe('25')
    expect(plugin.getPoints()[0].time).toBe(5)
    plugin.destroy()
  })

  it('preserves the points and their handles when setPoints receives the live array', () => {
    const ws = createWaveSurfer(10)
    const plugin = EnvelopePlugin.create()
    plugin._init(ws as any)
    ws.emit('decode', 10)
    const svg = ws.getWrapper().querySelector('svg') as SVGSVGElement
    mockSvgGeometry(svg)

    const first = { time: 2, volume: 0.2 }
    const second = { time: 6, volume: 0.8 }
    plugin.setPoints([first, second])
    plugin.setPoints(plugin.getPoints())

    expect(plugin.getPoints()).toEqual([first, second])
    expect(svg.querySelectorAll('ellipse')).toHaveLength(2)
    plugin.removePoint(first)
    expect(plugin.getPoints()).toEqual([second])
    expect(svg.querySelectorAll('ellipse')).toHaveLength(1)
    plugin.destroy()
  })

  it('keeps the volume between 0 and 1 when a handle is dragged over the edge', () => {
    const ws = createWaveSurfer(10)
    const plugin = EnvelopePlugin.create({ points: [] })
    plugin._init(ws as any)
    ws.emit('decode', 10)

    const svg = ws.getWrapper().querySelector('svg') as SVGSVGElement
    mockSvgGeometry(svg, 100, 100)
    jest.spyOn(svg, 'getBoundingClientRect').mockReturnValue({ width: 100, height: 100 } as DOMRect)
    Object.defineProperty(svg, 'clientWidth', { value: 100 })
    Object.defineProperty(svg, 'clientHeight', { value: 100 })

    const point = { time: 5, volume: 0.5 }
    plugin.addPoint(point)
    const circle = svg.querySelector('ellipse') as SVGEllipseElement
    const drag = (fromY: number, toY: number) => {
      circle.dispatchEvent(new MouseEvent('pointerdown', { clientX: 50, clientY: fromY, bubbles: true }))
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 50, clientY: toY }))
      window.dispatchEvent(new MouseEvent('pointerup', { clientX: 50, clientY: toY }))
    }

    // The handle radius is 5, so 4 units over the edge doesn't remove the point
    drag(50, -4)
    expect(point.volume).toBe(1)
    drag(-4, 104)
    expect(point.volume).toBe(0)
    expect(plugin.getPoints()).toHaveLength(1)
    plugin.destroy()
  })

  it('keeps the remaining envelope point attached when two handles overlap', () => {
    const ws = createWaveSurfer(10)
    const plugin = EnvelopePlugin.create()
    plugin._init(ws as any)
    ws.emit('decode', 10)

    const svg = ws.getWrapper().querySelector('svg') as SVGSVGElement
    mockSvgGeometry(svg, 100, 100)
    jest.spyOn(svg, 'getBoundingClientRect').mockReturnValue({ width: 100, height: 100 } as DOMRect)

    const first = { time: 5, volume: 0.5 }
    const second = { time: 5, volume: 0.5 }
    plugin.addPoint(first)
    plugin.addPoint(second)
    plugin.removePoint(first)

    const circle = svg.querySelector('ellipse') as SVGEllipseElement
    const line = svg.querySelector('polyline') as SVGPolylineElement
    expect(svg.querySelectorAll('ellipse')).toHaveLength(1)
    expect(line.points.numberOfItems).toBe(3)
    circle.dispatchEvent(new MouseEvent('pointerdown', { clientX: 50, clientY: 50, bubbles: true }))
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 60, clientY: 50 }))
    window.dispatchEvent(new MouseEvent('pointerup', { clientX: 60, clientY: 50 }))

    expect(second.time).toBe(6)
    expect(line.points.getItem(1).x).toBe(60)
    plugin.removePoint(second)
    expect(line.points.numberOfItems).toBe(2)
    expect(svg.querySelectorAll('ellipse')).toHaveLength(0)
    plugin.destroy()
  })

  it('keeps the time of a point that is only dragged up or down', () => {
    const ws = createWaveSurfer(10)
    const plugin = EnvelopePlugin.create()
    plugin._init(ws as any)
    ws.emit('decode', 10)

    const svg = ws.getWrapper().querySelector('svg') as SVGSVGElement
    mockSvgGeometry(svg, 100, 100)
    svg.createSVGPoint = createRoundedPoint
    jest.spyOn(svg, 'getBoundingClientRect').mockReturnValue({ width: 100, height: 100 } as DOMRect)

    // Two points at the same time, and x is not exact: 33.400001525878906
    plugin.addPoint({ time: 3.34, volume: 0.2 })
    plugin.addPoint({ time: 3.34, volume: 1 })
    const drag = (dx: number, dy: number) => {
      const circle = svg.querySelector('ellipse') as SVGEllipseElement
      circle.dispatchEvent(new MouseEvent('pointerdown', { clientX: 50, clientY: 50, bubbles: true }))
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 50 + dx, clientY: 50 + dy }))
      window.dispatchEvent(new MouseEvent('pointerup', { clientX: 50 + dx, clientY: 50 + dy }))
    }

    drag(0, -10)
    expect(plugin.getPoints().map(({ time }) => time)).toEqual([3.34, 3.34])
    // Towards the other point, which stops it
    drag(10, -10)
    expect(plugin.getPoints().map(({ time }) => time)).toEqual([3.34, 3.34])
    expect(plugin.getPoints()[0].volume).toBeCloseTo(0.4)

    drag(-10, 0)
    expect(plugin.getPoints()[0].time).toBeCloseTo(2.34)
    plugin.destroy()
  })

  it('keeps the order of points at the same time when one of them is dragged', () => {
    const ws = createWaveSurfer(10)
    const plugin = EnvelopePlugin.create()
    plugin._init(ws as any)
    ws.emit('decode', 10)

    const svg = ws.getWrapper().querySelector('svg') as SVGSVGElement
    mockSvgGeometry(svg, 100, 100)
    jest.spyOn(svg, 'getBoundingClientRect').mockReturnValue({ width: 100, height: 100 } as DOMRect)

    // The volume jumps from 0.2 to 1 at 5 seconds
    const before = { time: 5, volume: 0.2 }
    const after = { time: 5, volume: 1 }
    plugin.addPoint(before)
    plugin.addPoint(after)
    const [beforeCircle, afterCircle] = Array.from(svg.querySelectorAll('ellipse'))
    const drag = (circle: SVGEllipseElement, dx: number, dy: number) => {
      circle.dispatchEvent(new MouseEvent('pointerdown', { clientX: 50, clientY: 50, bubbles: true }))
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 50 + dx, clientY: 50 + dy }))
      window.dispatchEvent(new MouseEvent('pointerup', { clientX: 50 + dx, clientY: 50 + dy }))
    }

    // Towards each other: only the volume changes
    drag(beforeCircle, 10, -20)
    drag(afterCircle, -10, 40)
    expect([before.time, after.time]).toEqual([5, 5])
    expect(before.volume).toBeCloseTo(0.4)
    expect(after.volume).toBeCloseTo(0.6)

    // Away from each other
    drag(beforeCircle, -10, 0)
    drag(afterCircle, 10, 0)
    expect([before.time, after.time]).toEqual([4, 6])
    const line = svg.querySelector('polyline') as SVGPolylineElement
    expect(Array.from(line.points, ({ x }) => x)).toEqual([0, 40, 60, 100])
    plugin.destroy()
  })

  it('retains the fixed endpoints when handles are removed out of insertion order', () => {
    const ws = createWaveSurfer(10)
    const plugin = EnvelopePlugin.create()
    plugin._init(ws as any)
    ws.emit('decode', 10)
    const svg = ws.getWrapper().querySelector('svg') as SVGSVGElement
    mockSvgGeometry(svg, 100, 100)
    const line = svg.querySelector('polyline') as SVGPolylineElement
    const end = { time: 10, volume: 0 }
    const middle = { time: 5, volume: 0.5 }
    const start = { time: 0, volume: 0 }

    for (const point of [end, middle, start]) plugin.addPoint(point)
    plugin.removePoint(start)
    plugin.removePoint(end)
    expect(Array.from(line.points, (p) => [p.x, p.y])).toEqual([
      [0, 100],
      [50, 50],
      [100, 100],
    ])
    plugin.removePoint(middle)
    expect(line.points.numberOfItems).toBe(2)
    plugin.destroy()
  })

  it('converts line dragging from screen pixels to SVG coordinates after zoom', () => {
    const ws = createWaveSurfer(10)
    const plugin = EnvelopePlugin.create({ points: [], dragLine: true })
    plugin._init(ws as any)
    ws.emit('decode', 10)

    const svg = ws.getWrapper().querySelector('svg') as SVGSVGElement
    mockSvgGeometry(svg, 100, 100)
    jest.spyOn(svg, 'getBoundingClientRect').mockReturnValue({ width: 400, height: 200 } as DOMRect)

    const point = { time: 5, volume: 0.5 }
    plugin.addPoint(point)
    const line = svg.querySelector('polyline') as SVGPolylineElement
    line.dispatchEvent(new MouseEvent('pointerdown', { clientX: 200, clientY: 100, bubbles: true }))
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 200, clientY: 120 }))
    window.dispatchEvent(new MouseEvent('pointerup', { clientX: 200, clientY: 120 }))

    // Twenty screen pixels are ten viewBox units, or one tenth of the volume range.
    expect(point.volume).toBeCloseTo(0.4)
    plugin.destroy()
  })

  // Decoded audio is often a little shorter than its nominal duration, so a fade-out can end past it
  it('keeps points past the end of the track at the end of the line', () => {
    const ws = createWaveSurfer(10)
    const plugin = EnvelopePlugin.create()
    plugin._init(ws as any)
    ws.emit('decode', 10)
    const svg = ws.getWrapper().querySelector('svg') as SVGSVGElement
    mockSvgGeometry(svg)

    plugin.setPoints([
      { time: 2, volume: 1 },
      { time: 8, volume: 1 },
      { time: 10.2, volume: 0.5 },
      { time: 10.4, volume: 0 },
    ])

    const line = Array.from((svg.querySelector('polyline') as SVGPolylineElement).points)
    expect(line.map((point) => Math.round(point.x))).toEqual([0, 20, 80, 102, 104, 100])
    plugin.destroy()
  })

  // Post-destroy contract (matches core WaveSurfer): public mutators silently
  // no-op after destroy instead of still mutating closure state.
  it('makes public mutators silent no-ops after destroy', () => {
    const ws = createWaveSurfer(10)
    const plugin = EnvelopePlugin.create({ points: [] })
    plugin._init(ws as any)
    ws.emit('decode', 10)

    const svg = ws.getWrapper().querySelector('svg') as SVGSVGElement
    mockSvgGeometry(svg)

    const point = { time: 2, volume: 0.4 }
    plugin.addPoint(point)
    expect(plugin.getPoints()).toHaveLength(1)
    expect(plugin.getCurrentVolume()).toBe(1)

    plugin.destroy()

    plugin.addPoint({ time: 5, volume: 0.5 })
    expect(plugin.getPoints()).toHaveLength(1)

    plugin.removePoint(point)
    expect(plugin.getPoints()).toHaveLength(1)

    plugin.setPoints([{ time: 1, volume: 0.1 }])
    expect(plugin.getPoints()).toHaveLength(1)
    expect(plugin.getPoints()[0]).toBe(point)

    plugin.setVolume(0.3)
    expect(plugin.getCurrentVolume()).toBe(1)
  })
})
