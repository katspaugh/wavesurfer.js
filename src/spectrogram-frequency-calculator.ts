/**
 * Full-buffer and windowed-range frequency computation for the spectrogram plugin: channel
 * mixing and slicing, noverlap resolution, worker RPC with lazy re-initialization and
 * main-thread fallback, and main-thread FFT computation.
 *
 * Split out of spectrogram-setup.ts. Owns no plugin lifecycle or audio buffer state of its own:
 * the caller supplies current settings, buffer/width/generation accessors, the shared worker
 * client, and failure callbacks.
 */

import { computeFrequencies, type FrequencyParams } from './spectrogram-frequencies.js'
import { type SpectrogramWorkerClient } from './spectrogram-worker-client.js'
import { computeWindowedPixelsPerSecond, deriveNoverlap } from './spectrogram-windowing.js'

export type FrequencyCalculatorSettings = {
  fftSamples: number
  fftSize: number | undefined
  windowFunc: NonNullable<FrequencyParams['windowFunc']>
  alpha: number | undefined
  noverlap: number | null
  scale: NonNullable<FrequencyParams['scale']>
  gainDB: number
  rangeDB: number
  preEmphasis: number
  autoGain: boolean
  dynamicCompression: number
  fallbackToMainThread: boolean
}

export type SpectrogramFrequencyCalculatorDeps = {
  useWebWorker: boolean
  workerClient: SpectrogramWorkerClient
  getSettings: () => FrequencyCalculatorSettings
  getSplitChannels: () => boolean
  getBuffer: () => AudioBuffer | null
  onBufferStart: (audioBuffer: AudioBuffer) => void
  getWidth: () => number
  getMinPxPerSec: () => number | undefined
  getAutoGainBudgetBytes: () => number
  getGeneration: () => number
  isDisposed: () => boolean
  onFullWorkerFailure: (generation: number, error: unknown) => void
  onRangeWorkerFailure: (error: unknown) => void
}

export type SpectrogramFrequencyCalculator = {
  calculateFrequenciesWithWorker: (audioBuffer: AudioBuffer) => Promise<Uint8Array[][]>
  getFrequencies: (audioBuffer: AudioBuffer) => Promise<Uint8Array[][]>
  getWindowedPixelsPerSecond: () => number
  calculateFrequenciesWithWorkerRange: (startTime: number, endTime: number) => Promise<Uint8Array[][]>
  calculateFrequenciesMainThreadRange: (startTime: number, endTime: number) => Promise<Uint8Array[][]>
  calculateFrequenciesForRange: (startTime: number, endTime: number) => Promise<Uint8Array[][]>
}

/**
 * The channel data a spectrogram analyzes for the sample range [startSample, endSample): one
 * entry per channel when split, otherwise a single entry with every channel averaged down to
 * mono (a mono buffer passes through unmixed). A segment is copied with slice() when `copy` is
 * set (for postMessage, which clones the whole backing buffer of a view), otherwise viewed with
 * subarray(); a mixed channel is always a fresh, segment-sized array.
 */
export function getAnalysisChannels(
  audioBuffer: AudioBuffer,
  split: boolean,
  startSample = 0,
  endSample?: number,
  copy = false,
): Float32Array[] {
  const whole = startSample === 0 && endSample === undefined
  const segment = (data: Float32Array) =>
    copy ? data.slice(startSample, endSample) : whole ? data : data.subarray(startSample, endSample)

  if (split) {
    const channels: Float32Array[] = []
    for (let c = 0; c < audioBuffer.numberOfChannels; c++) {
      channels.push(segment(audioBuffer.getChannelData(c)))
    }
    return channels
  }

  const first = audioBuffer.getChannelData(0)
  const channelCount = audioBuffer.numberOfChannels
  if (channelCount <= 1) {
    return [segment(first)]
  }

  const mixed = new Float32Array(first.subarray(startSample, endSample).length)
  for (let c = 0; c < channelCount; c++) {
    const data = audioBuffer.getChannelData(c).subarray(startSample, endSample)
    for (let i = 0; i < mixed.length; i++) {
      mixed[i] += data[i]
    }
  }
  for (let i = 0; i < mixed.length; i++) {
    mixed[i] /= channelCount
  }
  return [mixed]
}

/**
 * Where a windowed segment's samples are read up to: one `fftSamples` frame past its end when
 * available, so trailing frames inside the segment do not stretch early.
 */
export function segmentReadEnd(audio: AudioBuffer, endSample: number, fftSamples: number): number {
  return Math.min(audio.length, endSample + fftSamples)
}

export function createSpectrogramFrequencyCalculator(
  deps: SpectrogramFrequencyCalculatorDeps,
): SpectrogramFrequencyCalculator {
  const { useWebWorker, workerClient } = deps

  function ensureWorker(): void {
    // Re-create a worker disposed after a runtime failure, but never re-initialize after
    // permanent construction failure or plugin disposal (which would leak a live Worker).
    if (
      useWebWorker &&
      !workerClient.worker &&
      !workerClient.constructionFailed &&
      !deps.isDisposed() &&
      typeof Worker !== 'undefined'
    ) {
      workerClient.initialize()
    }
  }

  function buildFrequencyParams(
    settings: FrequencyCalculatorSettings,
    noverlap: number,
    sampleRate: number,
    includeAutoGain: boolean,
  ): FrequencyParams {
    const params: FrequencyParams = {
      fftSamples: settings.fftSamples,
      fftSize: settings.fftSize,
      windowFunc: settings.windowFunc,
      alpha: settings.alpha,
      noverlap,
      scale: settings.scale,
      gainDB: settings.gainDB,
      rangeDB: settings.rangeDB,
      preEmphasis: settings.preEmphasis,
      dynamicCompression: settings.dynamicCompression,
      sampleRate,
    }
    if (includeAutoGain) {
      params.autoGain = settings.autoGain
      params.autoGainBufferBudgetBytes = deps.getAutoGainBudgetBytes()
    }
    return params
  }

  async function calculateFrequenciesWithWorker(audioBuffer: AudioBuffer): Promise<Uint8Array[][]> {
    if (!workerClient.worker) {
      throw new Error('Worker not available')
    }

    const settings = deps.getSettings()
    const splitChannels = deps.getSplitChannels()
    // An explicit noverlap (including 0) is used as is; the width is only read for the automatic one
    const requestNoverlap =
      settings.noverlap ?? deriveNoverlap(settings.fftSamples, null, audioBuffer.length, deps.getWidth())

    const audioData = getAnalysisChannels(audioBuffer, splitChannels)

    return workerClient.post(audioData, {
      startTime: 0,
      endTime: audioBuffer.duration,
      ...buildFrequencyParams(settings, requestNoverlap, audioBuffer.sampleRate, true),
      splitChannels,
    })
  }

  async function getFrequencies(audioBuffer: AudioBuffer): Promise<Uint8Array[][]> {
    const generation = deps.getGeneration()
    deps.onBufferStart(audioBuffer)

    ensureWorker()
    if (useWebWorker && workerClient.worker) {
      try {
        return await calculateFrequenciesWithWorker(audioBuffer)
      } catch (error) {
        // A newer analysis terminated the worker: a supersession, not a failure
        if (deps.isDisposed() || generation !== deps.getGeneration()) return []

        if (!deps.getSettings().fallbackToMainThread) {
          deps.onFullWorkerFailure(generation, error)
          return []
        }
        console.warn('Worker calculation failed, falling back to main thread:', error)
      }
    }

    const settings = deps.getSettings()
    const mainThreadNoverlap =
      settings.noverlap ?? deriveNoverlap(settings.fftSamples, null, audioBuffer.length, deps.getWidth())
    const channelData = getAnalysisChannels(audioBuffer, deps.getSplitChannels())

    return computeFrequencies(
      channelData,
      buildFrequencyParams(settings, mainThreadNoverlap, audioBuffer.sampleRate, true),
    )
  }

  function getWindowedPixelsPerSecond(): number {
    return computeWindowedPixelsPerSecond(deps.getMinPxPerSec(), deps.getBuffer()?.duration ?? null, deps.getWidth())
  }

  function prepareRangeInput(
    buffer: AudioBuffer,
    startTime: number,
    endTime: number,
    copy: boolean,
  ): {
    settings: FrequencyCalculatorSettings
    splitChannels: boolean
    sampleRate: number
    requestNoverlap: number
    sliceLength: number
    channels: Float32Array[]
  } {
    const settings = deps.getSettings()
    const splitChannels = deps.getSplitChannels()
    const sampleRate = buffer.sampleRate
    const startSample = Math.floor(startTime * sampleRate)
    const endSample = Math.floor(endTime * sampleRate)
    const segmentWidth = (endTime - startTime) * getWindowedPixelsPerSecond()
    const requestNoverlap = deriveNoverlap(
      settings.fftSamples,
      settings.noverlap,
      endSample - startSample,
      segmentWidth,
    )
    const readEnd = segmentReadEnd(buffer, endSample, settings.fftSamples)
    const channels = getAnalysisChannels(buffer, splitChannels, startSample, readEnd, copy)

    return {
      settings,
      splitChannels,
      sampleRate,
      requestNoverlap,
      sliceLength: readEnd - startSample,
      channels,
    }
  }

  async function calculateFrequenciesWithWorkerRange(startTime: number, endTime: number): Promise<Uint8Array[][]> {
    const buffer = deps.getBuffer()
    if (!buffer || !workerClient.worker) {
      throw new Error('Worker not available')
    }

    const { settings, splitChannels, sampleRate, requestNoverlap, sliceLength, channels } = prepareRangeInput(
      buffer,
      startTime,
      endTime,
      true,
    )

    // Half-sample epsilon ensures the worker's Math.floor(endTime * sampleRate) recovers the exact
    // slice length instead of under-shooting due to float division/multiplication rounding.
    return workerClient.post(channels, {
      startTime: 0,
      endTime: (sliceLength + 0.5) / sampleRate,
      ...buildFrequencyParams(settings, requestNoverlap, sampleRate, false),
      splitChannels,
    })
  }

  async function calculateFrequenciesMainThreadRange(startTime: number, endTime: number): Promise<Uint8Array[][]> {
    const buffer = deps.getBuffer()
    if (!buffer) return []

    const { settings, sampleRate, requestNoverlap, channels } = prepareRangeInput(buffer, startTime, endTime, false)

    return computeFrequencies(channels, buildFrequencyParams(settings, requestNoverlap, sampleRate, false))
  }

  async function calculateFrequenciesForRange(startTime: number, endTime: number): Promise<Uint8Array[][]> {
    if (!deps.getBuffer()) return []

    ensureWorker()
    if (workerClient.worker) {
      try {
        return await calculateFrequenciesWithWorkerRange(startTime, endTime)
      } catch (error) {
        if (deps.isDisposed()) return []

        if (!deps.getSettings().fallbackToMainThread) {
          deps.onRangeWorkerFailure(error)
          return []
        }
        console.warn('Worker calculation failed, falling back to main thread:', error)
      }
    }

    return calculateFrequenciesMainThreadRange(startTime, endTime)
  }

  return {
    calculateFrequenciesWithWorker,
    getFrequencies,
    getWindowedPixelsPerSecond,
    calculateFrequenciesWithWorkerRange,
    calculateFrequenciesMainThreadRange,
    calculateFrequenciesForRange,
  }
}
