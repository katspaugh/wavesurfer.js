/**
 * Windowed-mode render scheduling, zoom-settled quality refresh, redraw handling, and
 * initial audio-buffer setup for the spectrogram plugin.
 *
 * Split out of spectrogram-setup.ts. Owns the 16ms render timer, the 500ms quality-update
 * timer, and `lastWindowedPxPerSec`; the caller supplies the `SegmentManager`, DOM wrapper,
 * settings/label/buffer callbacks, scoped timer factory, and error/ready emitters.
 */

import { type SegmentManager } from './spectrogram-windowing.js'

export type SpectrogramWindowedRendererDeps = {
  segmentManager: SegmentManager | null
  wrapper: HTMLElement
  getHeight: () => number
  getSplitChannels: () => boolean
  getHasLabels: () => boolean
  loadLabels: (channels: number) => void
  getWindowedPixelsPerSecond: () => number
  onAudioBuffer: (audioBuffer: AudioBuffer) => void
  setTimer: (fn: () => void, ms: number) => () => void
  onError: (error: unknown) => void
  emitReady: () => void
}

export type SpectrogramWindowedRenderer = {
  scheduleWindowedRender: () => void
  scheduleQualityUpdate: () => void
  handleWindowedRedraw: () => void
  startWindowedRender: (audioData: AudioBuffer) => void
}

export function createSpectrogramWindowedRenderer(deps: SpectrogramWindowedRendererDeps): SpectrogramWindowedRenderer {
  let cancelWindowedRenderTimer: (() => void) | null = null
  let cancelQualityUpdateTimer: (() => void) | null = null
  let lastWindowedPxPerSec = 0

  function scheduleWindowedRender(): void {
    // Leave a pending render alone: put off by every call, it would never run during playback on a
    // display whose frames come faster than the timer
    if (cancelWindowedRenderTimer) return
    cancelWindowedRenderTimer = deps.setTimer(() => {
      cancelWindowedRenderTimer = null
      // Fire-and-forget from a timer callback: catch rejections here so they surface
      // as normal plugin 'error' events instead of unhandled rejections.
      deps.segmentManager?.renderVisibleWindow().catch(deps.onError)
    }, 16)
  }

  function scheduleQualityUpdate(): void {
    cancelQualityUpdateTimer?.()
    cancelQualityUpdateTimer = deps.setTimer(() => {
      cancelQualityUpdateTimer = null
      deps.segmentManager?.updateVisibleSegmentQuality().catch(deps.onError)
    }, 500)
  }

  function handleWindowedRedraw(): void {
    const oldPxPerSec = lastWindowedPxPerSec
    const newPxPerSec = deps.getWindowedPixelsPerSecond()
    lastWindowedPxPerSec = newPxPerSec

    // Only update canvas positions if zoom changed, keeping cached frequency data.
    if (oldPxPerSec !== newPxPerSec && deps.segmentManager && deps.segmentManager.segments.size > 0) {
      const shouldRefreshQuality = deps.segmentManager.updateSegmentPositions(oldPxPerSec, newPxPerSec)
      if (shouldRefreshQuality) scheduleQualityUpdate()
    }

    scheduleWindowedRender()
  }

  function startWindowedRender(audioData: AudioBuffer): void {
    deps.onAudioBuffer(audioData)

    const channels = deps.getSplitChannels() ? audioData.numberOfChannels : 1
    deps.wrapper.style.height = deps.getHeight() * channels + 'px'

    deps.segmentManager?.reset()

    if (deps.getHasLabels()) {
      deps.loadLabels(channels)
    }

    scheduleWindowedRender()
    deps.emitReady()
  }

  return {
    scheduleWindowedRender,
    scheduleQualityUpdate,
    handleWindowedRedraw,
    startWindowedRender,
  }
}
