/**
 * Zoom plugin
 *
 * Zoom in or out on the waveform when scrolling the mouse wheel
 *
 * @author HoodyHuo (https://github.com/HoodyHuo)
 * @author Chris Morbitzer (https://github.com/cmorbitzer)
 * @author Sam Hulick (https://github.com/ffxsam)
 * @author Gustav Sollenius (https://github.com/gustavsollenius)
 * @author Viktor Jevdokimov (https://github.com/vitar)
 *
 * @example
 * // ... initialising wavesurfer with the plugin
 * var wavesurfer = WaveSurfer.create({
 *   // wavesurfer options ...
 *   plugins: [
 *     ZoomPlugin.create({
 *       // plugin options ...
 *     })
 *   ]
 * });
 */

import { type BasePluginEvents } from '../base-plugin.js'
import { definePlugin } from '../define-plugin.js'
import { effect } from '../reactive/store.js'
import { cleanup, fromEvent } from '../reactive/event-streams.js'
import { withDefaults } from '../with-defaults.js'

export type ZoomPluginOptions = {
  /**
   * The amount of zoom per wheel step, e.g. 0.5 means a 50% magnification per scroll
   *
   * @default 0.5
   */
  scale?: number
  maxZoom?: number // The maximum pixels-per-second factor while zooming
  /**
   * The amount the wheel or trackpad needs to be moved before zooming the waveform. Set this value to 0 to have totally
   * fluid zooming (this has a high CPU cost).
   *
   * @default 5
   */
  deltaThreshold?: number
  /**
   * Whether to zoom into the waveform using a consistent exponential factor instead of a linear scale.
   * Exponential zooming ensures the zoom steps feel uniform regardless of scale.
   * When disabled, the zooming is linear and influenced by the `scale` parameter.
   *
   * @default false
   */
  exponentialZooming?: boolean
  /**
   * Number of steps required to zoom from the initial zoom level to `maxZoom`.
   *
   * @default 20
   */
  iterations?: number
}
const defaultOptions = {
  scale: 0.5,
  deltaThreshold: 5,
  exponentialZooming: false,
  iterations: 20,
}

export type ZoomPluginEvents = BasePluginEvents

function getTouchDistance(e: TouchEvent): number {
  const touch1 = e.touches[0]
  const touch2 = e.touches[1]
  return Math.sqrt(Math.pow(touch2.clientX - touch1.clientX, 2) + Math.pow(touch2.clientY - touch1.clientY, 2))
}

function getTouchCenterX(e: TouchEvent): number {
  const touch1 = e.touches[0]
  const touch2 = e.touches[1]
  return (touch1.clientX + touch2.clientX) / 2
}

const ZoomPlugin = definePlugin<ZoomPluginOptions, ZoomPluginEvents, object>('ZoomPlugin', (ctx, options) => {
  const opts: ZoomPluginOptions & typeof defaultOptions = withDefaults(defaultOptions, options)

  const container = ctx.wavesurfer.getWrapper().parentElement as HTMLElement

  // When the caller doesn't pass `maxZoom`, derive it from the container's
  // CURRENT width, read on every zoom step rather than once at init: a
  // waveform created in a hidden container (e.g. a closed tab or modal) has
  // no width yet, and a cap of 0 would keep it from ever zooming in. It is
  // never below the `current` zoom, so a container that gets narrower while
  // zoomed in doesn't make the next step jump down to its new width.
  const getMaxZoom = (current: number) => opts.maxZoom ?? Math.max(container.clientWidth, current)

  // State for wheel zoom
  let accumulatedDelta = 0
  let pointerTime = 0
  let oldX = 0
  let lastScrollX = 0
  let startZoom = 0
  // The maximum when `startZoom` was taken. The exponential step size comes
  // from these two, so it stays the same when the container is resized later:
  // a narrower container could bring the live maximum down to `startZoom` or
  // below it, and the wheel would then stop or zoom the wrong way.
  let startMaxZoom = 0
  const setStartZoom = (zoom: number) => {
    startZoom = zoom
    startMaxZoom = getMaxZoom(zoom)
  }

  // State for proportional pinch-to-zoom
  let isPinching = false
  let initialPinchDistance = 0
  let initialZoom = 0

  const calculateNewZoom = (oldZoom: number, delta: number) => {
    const endZoom = getMaxZoom(oldZoom)
    let newZoom
    if (opts.exponentialZooming) {
      if (startZoom <= 0 || endZoom <= 0) {
        return Math.min(Math.max(0, oldZoom), endZoom)
      }
      // `iterations: 1` means "reach the target in a single step" — clamp the
      // divisor to 1 instead of dividing by zero (which collapsed the factor
      // to 0/Infinity/NaN).
      const exponent = 1 / Math.max(1, opts.iterations - 1)
      const zoomFactor =
        delta > 0 ? Math.pow(startMaxZoom / startZoom, exponent) : Math.pow(startZoom / startMaxZoom, exponent)
      newZoom = Math.max(0, oldZoom * zoomFactor)
    } else {
      // Default linear zooming
      newZoom = Math.max(0, oldZoom + delta * opts.scale)
    }
    return Math.min(newZoom, endZoom)
  }

  const getZoomDuration = () => {
    const duration = ctx.wavesurfer.getDuration()
    return duration > 0 && Number.isFinite(duration) && ctx.wavesurfer.getDecodedData() ? duration : 0
  }

  // `minPxPerSec` is only a minimum: a waveform that is narrower than the container at that zoom is
  // stretched to fill it, so measure the zoom it is really drawn at.
  const getCurrentZoom = (duration: number) => {
    const { minPxPerSec } = ctx.wavesurfer.options
    return minPxPerSec * duration > container.clientWidth
      ? minPxPerSec
      : ctx.wavesurfer.getWrapper().scrollWidth / duration
  }

  const onWheel = (e: WheelEvent) => {
    if (Math.abs(e.deltaX) >= Math.abs(e.deltaY)) {
      return
    }

    const duration = getZoomDuration()
    // Nothing to zoom before the audio is decoded — bail out WITHOUT
    // preventDefault so the page can still scroll.
    if (!duration || container.clientWidth <= 0) {
      return
    }

    // prevent scrolling the sidebar while zooming
    e.preventDefault()

    // Update the accumulated delta...
    accumulatedDelta += -e.deltaY

    if (startZoom === 0 && opts.exponentialZooming) {
      setStartZoom(ctx.wavesurfer.getWrapper().clientWidth / duration)
    }

    // ...and only scroll once we've hit our threshold
    if (opts.deltaThreshold === 0 || Math.abs(accumulatedDelta) >= opts.deltaThreshold) {
      const oldMinPxPerSec = getCurrentZoom(duration)
      const x = e.clientX - container.getBoundingClientRect().left
      const width = container.clientWidth
      const scrollX = ctx.wavesurfer.getScroll()

      // Update pointerTime only if the pointer position has changed (this prevents
      // the waveform from drifting during fixed zooming) or if the container was
      // scrolled since the last wheel step (e.g. by the user) — reusing the cached
      // anchor with a different scroll would zoom around a stale time.
      if (x !== oldX || oldX === 0 || scrollX !== lastScrollX) {
        pointerTime = (scrollX + x) / oldMinPxPerSec
      }
      oldX = x

      const newMinPxPerSec = calculateNewZoom(oldMinPxPerSec, accumulatedDelta)
      const newLeftSec = (width / newMinPxPerSec) * (x / width)

      if (newMinPxPerSec * duration < width) {
        ctx.wavesurfer.zoom(width / duration)
        container.scrollLeft = 0
      } else {
        ctx.wavesurfer.zoom(newMinPxPerSec)
        container.scrollLeft = (pointerTime - newLeftSec) * newMinPxPerSec
      }

      // Remember the scroll position this step produced so the next wheel step
      // can detect an external scroll and re-derive the anchor.
      lastScrollX = container.scrollLeft

      // Reset the accumulated delta
      accumulatedDelta = 0
    }
  }

  const onTouchStart = (e: TouchEvent) => {
    // Check if two fingers are used
    if (e.touches.length === 2) {
      const duration = getZoomDuration()
      if (!duration) {
        isPinching = false
        return
      }
      e.preventDefault()
      isPinching = true

      // Store initial pinch distance
      initialPinchDistance = getTouchDistance(e)
      if (initialPinchDistance <= 0) {
        isPinching = false
        return
      }

      // Store initial zoom level
      initialZoom = getCurrentZoom(duration)

      // Store anchor point for zooming
      const x = getTouchCenterX(e) - container.getBoundingClientRect().left
      const scrollX = ctx.wavesurfer.getScroll()
      pointerTime = (scrollX + x) / initialZoom
      oldX = x // Use oldX to store the anchor X position
    }
  }

  const onTouchMove = (e: TouchEvent) => {
    if (!isPinching || e.touches.length !== 2 || initialPinchDistance <= 0) {
      return
    }
    const duration = getZoomDuration()
    if (!duration) {
      isPinching = false
      return
    }
    e.preventDefault()

    // Calculate new zoom level
    const newDistance = getTouchDistance(e)
    const scaleFactor = newDistance / initialPinchDistance
    let newMinPxPerSec = initialZoom * scaleFactor

    // Constrain the zoom
    newMinPxPerSec = Math.min(newMinPxPerSec, getMaxZoom(initialZoom))

    // Calculate minimum zoom (fit to width)
    const width = container.clientWidth
    const minZoom = width / duration
    if (newMinPxPerSec < minZoom) {
      newMinPxPerSec = minZoom
    }

    // Apply zoom and scroll
    const newLeftSec = (width / newMinPxPerSec) * (oldX / width)
    if (newMinPxPerSec === minZoom) {
      ctx.wavesurfer.zoom(minZoom)
      container.scrollLeft = 0
    } else {
      ctx.wavesurfer.zoom(newMinPxPerSec)
      container.scrollLeft = (pointerTime - newLeftSec) * newMinPxPerSec
    }
  }

  const onTouchEnd = (e: TouchEvent) => {
    if (isPinching && e.touches.length < 2) {
      isPinching = false
      initialPinchDistance = 0
      initialZoom = 0
    }
  }

  // A new audio file invalidates the cached exponential-zoom baseline — reset
  // it so the next zoom step re-derives it from the new duration. The cached
  // anchor is a time of the previous audio, so no scroll position may match it.
  const resetStartZoom = () => {
    startZoom = 0
    lastScrollX = NaN
  }
  ctx.scope.add(ctx.wavesurfer.on('load', resetStartZoom))
  ctx.scope.add(ctx.wavesurfer.on('ready', resetStartZoom))

  // Get reactive state
  const { zoom, duration } = ctx.state

  // React to zoom state changes to update internal state
  ctx.scope.add(
    effect(() => {
      const z = zoom.value
      if (z > 0 && startZoom === 0 && opts.exponentialZooming) {
        const dur = duration.value
        if (dur > 0) {
          setStartZoom(container.clientWidth / dur)
        }
      }
    }, [zoom, duration]),
  )

  // Create event streams
  const wheelStream = fromEvent(container, 'wheel')
  const touchStartStream = fromEvent(container, 'touchstart')
  const touchMoveStream = fromEvent(container, 'touchmove')
  const touchEndStream = fromEvent(container, 'touchend')
  const touchCancelStream = fromEvent(container, 'touchcancel')
  ctx.scope.add(() => cleanup(wheelStream))
  ctx.scope.add(() => cleanup(touchStartStream))
  ctx.scope.add(() => cleanup(touchMoveStream))
  ctx.scope.add(() => cleanup(touchEndStream))
  ctx.scope.add(() => cleanup(touchCancelStream))

  // React to wheel events
  ctx.scope.add(
    effect(() => {
      const e = wheelStream.value
      if (e) onWheel(e)
    }, [wheelStream]),
  )

  // React to touch events
  ctx.scope.add(
    effect(() => {
      const e = touchStartStream.value
      if (e) onTouchStart(e)
    }, [touchStartStream]),
  )

  ctx.scope.add(
    effect(() => {
      const e = touchMoveStream.value
      if (e) onTouchMove(e)
    }, [touchMoveStream]),
  )

  ctx.scope.add(
    effect(() => {
      const e = touchEndStream.value
      if (e) onTouchEnd(e)
    }, [touchEndStream]),
  )

  ctx.scope.add(
    effect(() => {
      const e = touchCancelStream.value
      if (e) onTouchEnd(e)
    }, [touchCancelStream]),
  )

  return {}
})

export default ZoomPlugin
