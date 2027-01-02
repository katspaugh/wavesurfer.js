import HoverPlugin from '../plugins/hover.js'
import { signal } from '../reactive/store.js'
import { createEmitter } from './helpers/create-emitter.js'

const createWaveSurfer = (container: HTMLElement, durationValue: number) => {
  const duration = signal(durationValue)

  Object.defineProperty(container, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ left: 0, width: 100 }),
  })

  document.body.appendChild(container)

  return {
    duration,
    wavesurfer: {
      ...createEmitter(),
      options: { progressColor: '#555' },
      getDuration: jest.fn(() => duration.value),
      getState: jest.fn(() => ({ duration })),
      getWrapper: jest.fn(() => container),
      getScroll: jest.fn(() => 0),
      getWidth: jest.fn(() => 100),
    },
  }
}

// A 1000px wide waveform zoomed in a 200px wide container, scrolled to 300px:
// only the pixels from 300 to 500 are visible. The label is 40px wide.
const createZoomedWaveSurfer = (container: HTMLElement) => {
  const { wavesurfer } = createWaveSurfer(container, 10)
  let scrollLeft = 300
  Object.defineProperty(container, 'getBoundingClientRect', {
    value: () => ({ left: -scrollLeft, width: 1000 }),
  })
  wavesurfer.getScroll.mockImplementation(() => scrollLeft)
  wavesurfer.getWidth.mockReturnValue(200)
  const scrollTo = (value: number) => {
    scrollLeft = value
    wavesurfer.emit('scroll')
  }
  return { wavesurfer, scrollTo }
}

const getLabel = (container: HTMLElement) => {
  const label = container.querySelector<HTMLElement>('[part="hover-label"]')!
  Object.defineProperty(label, 'offsetWidth', { value: 40 })
  return label
}

describe('HoverPlugin', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    jest.clearAllMocks()
  })

  test('draws the line in a color of a gradient progressColor', () => {
    const container = document.createElement('div')
    const { wavesurfer } = createWaveSurfer(container, 10)
    Object.assign(wavesurfer.options, { progressColor: ['red', 'blue'] })
    HoverPlugin.create()._init(wavesurfer as any)

    expect(container.querySelector<HTMLElement>('[part="hover"]')!.style.borderLeftColor).toBe('red')
  })

  test('passes the current wavesurfer duration to formatTimeCallback', () => {
    const container = document.createElement('div')
    const formatTimeCallback = jest.fn((seconds: number) => `${seconds}`)
    const { wavesurfer } = createWaveSurfer(container, 0)

    const plugin = HoverPlugin.create({ formatTimeCallback })
    plugin._init(wavesurfer as any)

    wavesurfer.getDuration.mockReturnValue(12)

    container.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 50 }))

    expect(formatTimeCallback).toHaveBeenCalledWith(6)
    expect(container.querySelector('[part="hover-label"]')?.textContent).toBe('6')
  })

  test('keeps the hover line hidden after pointerleave when duration updates', () => {
    const container = document.createElement('div')
    const formatTimeCallback = jest.fn((seconds: number) => `${seconds}`)
    const { duration, wavesurfer } = createWaveSurfer(container, 10)

    const plugin = HoverPlugin.create({ formatTimeCallback })
    plugin._init(wavesurfer as any)

    container.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 50 }))

    const hover = container.querySelector<HTMLElement>('[part="hover"]')

    expect(hover?.style.opacity).toBe('1')
    expect(formatTimeCallback).toHaveBeenCalledTimes(1)

    container.dispatchEvent(new MouseEvent('pointerleave', { bubbles: true }))

    expect(hover?.style.opacity).toBe('0')
    // transform is cleared after the opacity transition ends, not immediately
    hover?.dispatchEvent(new Event('transitionend'))
    expect(hover?.style.transform).toBe('')

    duration.set(12)

    expect(hover?.style.opacity).toBe('0')
    expect(hover?.style.transform).toBe('')
    expect(formatTimeCallback).toHaveBeenCalledTimes(1)
  })

  test('positions the hover line with a string lineWidth instead of producing NaN math', () => {
    const container = document.createElement('div')
    const { wavesurfer } = createWaveSurfer(container, 10)

    const plugin = HoverPlugin.create({ lineWidth: '2px' })
    plugin._init(wavesurfer as any)

    // width is 100 (see createWaveSurfer); posX = min(100 - 2 - 1, 99) = 97.
    // With the documented string form, `100 - '2px' - 1` is NaN and the line
    // was positioned at translateX(NaNpx).
    container.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 99 }))

    const hover = container.querySelector<HTMLElement>('[part="hover"]')
    expect(hover?.style.transform).toBe('translateX(97px)')
    // The CSS border still uses the string verbatim
    expect(hover?.style.borderLeft).toContain('2px')
  })

  test('does not accumulate transitionend listeners across pointerleave events', () => {
    const container = document.createElement('div')
    const { wavesurfer } = createWaveSurfer(container, 10)

    const plugin = HoverPlugin.create()
    plugin._init(wavesurfer as any)

    const hover = container.querySelector<HTMLElement>('[part="hover"]')!
    const addSpy = jest.spyOn(hover, 'addEventListener')
    const removeSpy = jest.spyOn(hover, 'removeEventListener')

    for (let i = 0; i < 5; i++) {
      container.dispatchEvent(new MouseEvent('pointerleave', { bubbles: true }))
    }

    const added = addSpy.mock.calls.filter(([type]) => type === 'transitionend').length
    const removed = removeSpy.mock.calls.filter(([type]) => type === 'transitionend').length
    expect(added - removed).toBeLessThanOrEqual(1)
  })

  test('tears down a single transition listener after repeated completed fades', () => {
    const container = document.createElement('div')
    const { wavesurfer } = createWaveSurfer(container, 10)
    const plugin = HoverPlugin.create()
    plugin._init(wavesurfer as any)
    const hover = container.querySelector<HTMLElement>('[part="hover"]')!

    for (let i = 0; i < 5; i++) {
      container.dispatchEvent(new MouseEvent('pointermove', { clientX: 50 }))
      container.dispatchEvent(new MouseEvent('pointerleave'))
      hover.dispatchEvent(new Event('transitionend'))
      expect(hover.style.transform).toBe('')
    }

    const remove = jest.spyOn(hover, 'removeEventListener')
    plugin.destroy()
    expect(remove.mock.calls.filter(([type]) => type === 'transitionend')).toHaveLength(1)
  })

  test('moves the label to the left at the visible right edge of a zoomed waveform', () => {
    const container = document.createElement('div')
    const { wavesurfer } = createZoomedWaveSurfer(container)
    const plugin = HoverPlugin.create()
    plugin._init(wavesurfer as any)
    const label = getLabel(container)

    // 100px of visible waveform to the right of the pointer: the label fits
    container.dispatchEvent(new MouseEvent('pointermove', { clientX: 100 }))
    expect(label.style.transform).toBe('')

    // Only 20px left before the visible right edge
    container.dispatchEvent(new MouseEvent('pointermove', { clientX: 180 }))
    expect(label.style.transform).toBe('translateX(-41px)')
  })

  test('moves the label to the right at the visible left edge with labelPreferLeft', () => {
    const container = document.createElement('div')
    const { wavesurfer } = createZoomedWaveSurfer(container)
    const plugin = HoverPlugin.create({ labelPreferLeft: true })
    plugin._init(wavesurfer as any)
    const label = getLabel(container)

    container.dispatchEvent(new MouseEvent('pointermove', { clientX: 100 }))
    expect(label.style.transform).toBe('translateX(-41px)')

    // Only 20px left before the visible left edge
    container.dispatchEvent(new MouseEvent('pointermove', { clientX: 20 }))
    expect(label.style.transform).toBe('')
  })

  test('includes the line width when checking room on the right', () => {
    const container = document.createElement('div')
    const { wavesurfer } = createZoomedWaveSurfer(container)
    HoverPlugin.create({ lineWidth: '12px' })._init(wavesurfer as any)
    const label = getLabel(container)

    // A 12px line and a 40px label fit exactly at 148px in the 200px viewport.
    container.dispatchEvent(new MouseEvent('pointermove', { clientX: 148 }))
    expect(label.style.transform).toBe('')
    container.dispatchEvent(new MouseEvent('pointermove', { clientX: 149 }))
    expect(label.style.transform).toBe('translateX(-52px)')
  })

  test('honors labelPreferLeft when the label fits exactly on the left', () => {
    const container = document.createElement('div')
    const { wavesurfer } = createZoomedWaveSurfer(container)
    wavesurfer.getWidth.mockReturnValue(60)
    HoverPlugin.create({ labelPreferLeft: true })._init(wavesurfer as any)
    const label = getLabel(container)

    container.dispatchEvent(new MouseEvent('pointermove', { clientX: 40 }))
    expect(label.style.transform).toBe('translateX(-41px)')
  })

  test('uses the side with more room when neither side fits', () => {
    const container = document.createElement('div')
    const { wavesurfer } = createZoomedWaveSurfer(container)
    wavesurfer.getWidth.mockReturnValue(80)
    HoverPlugin.create({ lineWidth: 12 })._init(wavesurfer as any)
    const label = getLabel(container)

    // With 29px on the left and 39px on the right, flipping would hide more of the label.
    container.dispatchEvent(new MouseEvent('pointermove', { clientX: 29 }))
    expect(label.style.transform).toBe('')
    container.dispatchEvent(new MouseEvent('pointermove', { clientX: 39 }))
    expect(label.style.transform).toBe('translateX(-52px)')
  })

  test('keeps the label visible when the waveform scrolls under a still pointer', () => {
    const container = document.createElement('div')
    const { wavesurfer, scrollTo } = createZoomedWaveSurfer(container)
    const plugin = HoverPlugin.create()
    plugin._init(wavesurfer as any)
    const label = getLabel(container)

    container.dispatchEvent(new MouseEvent('pointermove', { clientX: 180 }))
    scrollTo(400)
    expect(label.style.transform).toBe('translateX(-41px)')
  })

  test('still moves the label at the end of a waveform that is narrower than its container', () => {
    const container = document.createElement('div')
    const { wavesurfer } = createWaveSurfer(container, 10)
    wavesurfer.getWidth.mockReturnValue(500)
    const plugin = HoverPlugin.create()
    plugin._init(wavesurfer as any)
    const label = getLabel(container)

    container.dispatchEvent(new MouseEvent('pointermove', { clientX: 80 }))
    expect(label.style.transform).toBe('translateX(-41px)')
  })

  test.each([
    ['2', '14', '2px', '14px'],
    ['0.2em', '1rem', '0.2em', '1rem'],
    [2, 14, '2px', '14px'],
  ])('uses pixels when lineWidth %j and labelSize %j have no units', (lineWidth, labelSize, width, size) => {
    const container = document.createElement('div')
    const { wavesurfer } = createWaveSurfer(container, 10)
    const plugin = HoverPlugin.create({ lineWidth, labelSize })
    plugin._init(wavesurfer as any)

    expect(container.querySelector<HTMLElement>('[part="hover"]')!.style.borderLeftWidth).toBe(width)
    expect(getLabel(container).style.fontSize).toBe(size)
  })
})
