/**
 * The Hover plugin follows the mouse and shows a timestamp
 */

import { type BasePluginEvents } from '../base-plugin.js'
import { definePlugin } from '../define-plugin.js'
import createElement from '../dom.js'
import { cleanup, fromEvent } from '../reactive/event-streams.js'
import { effect } from '../reactive/store.js'
import { resolveCursorColor } from '../renderer-utils.js'
import { withDefaults } from '../with-defaults.js'

export type HoverPluginOptions = {
  /** The hover cursor color (playback cursor and progress mask colors used as falllback in this order)
   */
  lineColor?: string
  /**
   * The hover cursor width (pixels used if no units specified)
   * @default 1
   */
  lineWidth?: string | number
  /** The color of the label text */
  labelColor?: string
  /**
   * The font size of the label text (pixels used if no units specified)
   * @default 11
   */
  labelSize?: string | number
  /** The background color of the label */
  labelBackground?: string
  /**
   * Whether to display the label to the left of the cursor if possible
   * @default false
   */
  labelPreferLeft?: boolean
  /** Custom function to customize the displayed label text (m:ss used if not specified) */
  formatTimeCallback?: (seconds: number) => string
}

const defaultOptions = {
  lineWidth: 1,
  labelSize: 11,
  labelPreferLeft: false,
  formatTimeCallback(seconds: number) {
    const minutes = Math.floor(seconds / 60)
    const secondsRemainder = Math.floor(seconds) % 60
    const paddedSeconds = `0${secondsRemainder}`.slice(-2)
    return `${minutes}:${paddedSeconds}`
  },
}

export type HoverPluginEvents = BasePluginEvents & {
  hover: [relX: number]
}

function addUnits(value: string | number): string {
  // A string without units ('2') is in pixels too
  const units = Number.isNaN(Number(value)) ? '' : 'px'
  return `${value}${units}`
}

const HoverPlugin = definePlugin<HoverPluginOptions, HoverPluginEvents, object>('HoverPlugin', (ctx, options) => {
  const opts = withDefaults(defaultOptions, options)

  // The documented string form of lineWidth ('2', '2px') is fine for CSS but
  // NaN in the positioning math below — normalize to a pixel number once.
  const lineWidthPx = typeof opts.lineWidth === 'number' ? opts.lineWidth : parseFloat(opts.lineWidth) || 0

  // Create the plugin elements
  const wrapper = createElement('div', { part: 'hover' })
  const label = createElement('span', { part: 'hover-label' }, wrapper)

  const wsOptions = ctx.wavesurfer.options
  const lineColor = opts.lineColor || resolveCursorColor(wsOptions)

  // Vertical line
  Object.assign(wrapper.style, {
    position: 'absolute',
    zIndex: 10,
    left: 0,
    top: 0,
    height: '100%',
    pointerEvents: 'none',
    borderLeft: `${addUnits(opts.lineWidth)} solid ${lineColor}`,
    opacity: '0',
    transition: 'opacity .1s ease-in',
  })

  // Timestamp label
  Object.assign(label.style, {
    display: 'block',
    backgroundColor: opts.labelBackground,
    color: opts.labelColor,
    fontSize: `${addUnits(opts.labelSize)}`,
    transition: 'transform .1s ease-in',
    padding: '2px 3px',
  })

  // Append the wrapper
  const container = ctx.wavesurfer.getWrapper()
  container.appendChild(wrapper)
  ctx.scope.add(() => wrapper.remove())

  // Get reactive state
  const { duration } = ctx.state

  // On a zoomed waveform, the wrapper extends past the visible area, so the label
  // has to flip at the edge of what is scrolled into view.
  const isLabelOnLeft = (posX: number, labelWidth: number, width: number): boolean => {
    const visibleLeft = ctx.wavesurfer.getScroll()
    const visibleRight = Math.min(width, visibleLeft + ctx.wavesurfer.getWidth())
    const leftSpace = posX - visibleLeft
    const rightSpace = visibleRight - posX - lineWidthPx
    if (leftSpace < labelWidth && rightSpace < labelWidth) return leftSpace > rightSpace
    return opts.labelPreferLeft ? leftSpace >= labelWidth : rightSpace < labelWidth
  }

  let lastPointerPosition: { clientX: number; clientY: number } | null = null
  let isPointerOverWaveform = false

  // Create event streams for pointer events
  const pointerMove = fromEvent(container, 'pointermove')
  const pointerLeave = fromEvent(container, 'pointerleave')
  ctx.scope.add(() => cleanup(pointerMove))
  ctx.scope.add(() => cleanup(pointerLeave))

  ctx.scope.add(
    effect(() => {
      const e = pointerMove.value
      if (!e) return

      isPointerOverWaveform = true
    }, [pointerMove]),
  )

  // React to pointer movement
  ctx.scope.add(
    effect(() => {
      const e = pointerMove.value
      if (!e || !isPointerOverWaveform) return

      // Store only the position data needed for zoom/scroll updates
      lastPointerPosition = { clientX: e.clientX, clientY: e.clientY }

      // Position
      const bbox = ctx.wavesurfer.getWrapper().getBoundingClientRect()
      const { width } = bbox
      const offsetX = e.clientX - bbox.left
      const relX = Math.min(1, Math.max(0, offsetX / width))
      const posX = Math.min(width - lineWidthPx - 1, offsetX)
      wrapper.style.transform = `translateX(${posX}px)`
      wrapper.style.opacity = '1'

      // Timestamp
      const dur = ctx.wavesurfer.getDuration()
      label.textContent = opts.formatTimeCallback(dur * relX)
      const labelWidth = label.offsetWidth
      const transformCondition = isLabelOnLeft(posX, labelWidth, width)
      label.style.transform = transformCondition ? `translateX(-${labelWidth + lineWidthPx}px)` : ''

      // Emit a hover event with the relative X position
      ctx.emit('hover', relX)
    }, [pointerMove, duration]),
  )

  // React to pointer leave
  ctx.scope.add(
    effect(() => {
      const e = pointerLeave.value
      if (!e) return

      wrapper.style.opacity = '0'
      isPointerOverWaveform = false
      lastPointerPosition = null
    }, [pointerLeave]),
  )

  // Reset the hidden line's scrollable overflow after its fade completes.
  ctx.scope.listen(wrapper, 'transitionend', (event) => {
    if (event.target === wrapper && !isPointerOverWaveform) wrapper.style.transform = ''
  })

  // When zoom or scroll happens, re-run the pointer move logic with the last known mouse position
  const onUpdate = () => {
    if (lastPointerPosition) {
      // Position
      const bbox = ctx.wavesurfer.getWrapper().getBoundingClientRect()
      const { width } = bbox
      const offsetX = lastPointerPosition.clientX - bbox.left
      const relX = Math.min(1, Math.max(0, offsetX / width))
      const posX = Math.min(width - lineWidthPx - 1, offsetX)
      wrapper.style.transform = `translateX(${posX}px)`

      // Timestamp
      const dur = ctx.wavesurfer.getDuration()
      label.textContent = opts.formatTimeCallback(dur * relX)
      const labelWidth = label.offsetWidth
      const transformCondition = isLabelOnLeft(posX, labelWidth, width)
      label.style.transform = transformCondition ? `translateX(-${labelWidth + lineWidthPx}px)` : ''
    }
  }

  // Subscribe to zoom and scroll events
  ctx.scope.add(ctx.wavesurfer.on('zoom', onUpdate))
  ctx.scope.add(ctx.wavesurfer.on('scroll', onUpdate))

  return {}
})

export default HoverPlugin
