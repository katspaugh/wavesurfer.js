/**
 * Record audio from the microphone with a real-time waveform preview
 */

import { type BasePluginEvents } from '../base-plugin.js'
import { definePlugin, type PluginContext } from '../define-plugin.js'
import { FrameScheduler } from '../frame-scheduler.js'
import {
  calculateGlobalPeak,
  calculateWaveformLayout,
  computeCanvasPlan,
  getPixelRatio,
  resolveBarDimensions,
  shouldRenderBars,
} from '../renderer-utils.js'
import type WaveSurfer from '../wavesurfer.js'
import type { WaveSurferOptions } from '../wavesurfer.js'

export type RecordPluginOptions = {
  /** The MIME type to use when recording audio */
  mimeType?: MediaRecorderOptions['mimeType']
  /** The audio bitrate to use when recording audio, defaults to 128000 to avoid a VBR encoding. */
  audioBitsPerSecond?: MediaRecorderOptions['audioBitsPerSecond']
  /** Whether to render the recorded audio at the end, true by default */
  renderRecordedAudio?: boolean
  /** Whether to render the scrolling waveform, false by default */
  scrollingWaveform?: boolean
  /** The duration of the scrolling waveform window, defaults to 5 seconds */
  scrollingWaveformWindow?: number
  /** Accumulate and render the waveform data as the audio is being recorded, false by default */
  continuousWaveform?: boolean
  /** The duration of the continuous waveform, in seconds */
  continuousWaveformDuration?: number
  /**
   * The timeslice (ms) to use for the media recorder. When set, 'record-data-available'
   * fires every timeslice instead of only when the recording stops or pauses.
   * Note: timesliced WebM recordings have no duration in their metadata.
   */
  mediaRecorderTimeslice?: number
}

export type RecordPluginDeviceOptions = MediaTrackConstraints

export type RecordPluginEvents = BasePluginEvents & {
  /** Fires when the recording starts */
  'record-start': []
  /** Fires when the recording is paused */
  'record-pause': [blob: Blob]
  /** Fires when the recording is resumed */
  'record-resume': []
  /* When the recording stops, either by calling stopRecording or when the media recorder stops */
  'record-end': [blob: Blob]
  /**
   * Fires when an active recording (or paused recording) is stopped because the
   * capture device ended on its own — e.g. a Bluetooth headset powered off or a
   * dock was unplugged — rather than by a stopRecording()/destroy() call.
   * A final 'record-end' with the recorded blob still follows.
   */
  'record-ended-externally': []
  /** Fires continuously while recording */
  'record-progress': [duration: number]
  /** On every new recorded chunk: every `mediaRecorderTimeslice` if set, otherwise on stop/pause */
  'record-data-available': [blob: Blob]
}

type MicStream = {
  onDestroy: () => void
  onEnd: () => void
  /** Clear the media source of a rendered recording with the next frame */
  reload: () => void
  /** Add the sound up to now to the live preview */
  addSound: () => void
  /** Draw the sound added since the last frame, unless there was no frame yet */
  drawSound: () => void
  /** Leave the sound up to now out of the live preview */
  skipSound: () => void
}

/** @internal test-only: live views of one lifecycle's private state */
type TestInternals = {
  readonly frameScheduler: FrameScheduler
  readonly mediaRecorder: MediaRecorder | null
  readonly stream: MediaStream | null
  /** The record-progress tick the frame scheduler runs */
  tick: () => void
}

type RecordPluginApi = {
  /** Render a real-time waveform of a microphone stream. Called by startMic(). */
  renderMicStream(stream: MediaStream): MicStream
  /** Request microphone access. A pending grant superseded by startMic() or stopMic() rejects with AbortError. */
  startMic(options?: RecordPluginDeviceOptions): Promise<MediaStream>
  /** Stop monitoring incoming audio */
  stopMic(): void
  /**
   * Start recording audio from the microphone.
   *
   * Calling this while a recording is already active restarts: the previous
   * session is discarded (no 'record-end' is emitted for it -- call
   * stopRecording() first if you want its final blob).
   */
  startRecording(options?: RecordPluginDeviceOptions): Promise<void>
  /** Get the duration of the recording */
  getDuration(): number
  /** Check if the audio is being recorded */
  isRecording(): boolean
  isPaused(): boolean
  isActive(): boolean
  /** Stop the recording */
  stopRecording(): void
  /** Pause the recording */
  pauseRecording(): void
  /** Resume the recording */
  resumeRecording(): void
  /** @internal test-only, see TestInternals */
  __recordInternalsForTests(): TestInternals
}

type RecordEndListener = (blob: Blob) => void

/**
 * The two things setup() needs from the plugin's own event emitter, which the
 * definePlugin context (emit only) does not offer. Provided by the RecordPlugin
 * class below, through `hosts`.
 */
type RecordHost = {
  /**
   * Subscribe to the plugin's own 'record-end'. A real subscription, so it runs in
   * subscription order among the app's listeners, and destroy() (unAll) drops it.
   */
  onRecordEnd: (listener: RecordEndListener) => () => void
  /** The 'record-end' listeners subscribed right now, in subscription order */
  recordEndListeners: () => RecordEndListener[]
}

// Keyed by the plugin's own options object: the RecordPlugin constructor creates
// one per instance and registers its host under it, and setup() receives that
// same object (definePlugin passes `this.options`) on every (re-)init.
const hosts = new WeakMap<RecordPluginOptions, RecordHost>()

const DEFAULT_BITS_PER_SECOND = 128000
const DEFAULT_SCROLLING_WAVEFORM_WINDOW = 5
const FPS = 100

type BarLayout = {
  /** How many bars the renderer draws */
  drawn: number
  /** How many bars would span the whole waveform. Not a whole number when the waveform ends between two bars. */
  across: number
}

/**
 * The bars the renderer draws for a waveform of `duration` seconds, counted the way it lays them out:
 * spaced in device pixels, on canvases cut to whole bars. `null` when it draws none.
 */
function layOutBars(wavesurfer: WaveSurfer, duration: number): BarLayout | null {
  const { options } = wavesurfer
  if (!shouldRenderBars(options)) return null
  const parentWidth = wavesurfer.getWidth()
  const { width: totalWidth } = calculateWaveformLayout({
    duration,
    minPxPerSec: options.minPxPerSec,
    parentWidth,
    fillParent: options.fillParent,
    pixelRatio: 1,
  })
  // A bar with no width set is one device pixel wide, so the bars do not simply scale with the pixel ratio
  const pixelRatio = getPixelRatio(window.devicePixelRatio)
  const { barWidth, barGap } = resolveBarDimensions(options, pixelRatio)
  const spacing = barWidth + barGap || 1
  let drawn = 0
  let drawnWidth = 0
  for (const slot of computeCanvasPlan({ totalWidth, clientWidth: parentWidth, options }).slots) {
    drawn += Math.round(Math.round(slot.width * pixelRatio) / spacing)
    drawnWidth += slot.width
  }
  if (drawn === 0) return null
  return { drawn, across: drawnWidth < totalWidth ? (drawn * totalWidth) / drawnWidth : drawn }
}

/**
 * One peak per bar for the scrolling waveform. `frames` holds one peak per preview frame, the newest
 * last, and `frameCount` is how many frames there have been in all. A bar stands for a fixed run of
 * frames, counted from the very first one, so a peak stays in its bar while the window moves on and
 * the bars move left whole. The renderer splits the window at fixed places instead: handed a peak per
 * frame, the frames under each bar change on every frame, and so does the height of the bar.
 *
 * The newest frame goes into the last bar the renderer draws. Where the canvas stops short of the end
 * of the waveform, the peaks run on past that bar with silence: the renderer leaves out the peaks
 * under the width it does not draw, and those would otherwise be the newest ones.
 */
function peaksPerBar(frames: Float32Array, frameCount: number, { drawn, across }: BarLayout): Float32Array {
  const framesPerBar = frames.length / across
  const firstFrame = frameCount - frames.length
  const newestBar = Math.floor((frameCount - 1) / framesPerBar)
  // Long enough that the peaks under the canvas are exactly the drawn bars
  const peaks = new Float32Array(across > drawn ? Math.floor(across) + 1 : drawn)
  for (let i = 0; i < frames.length; i++) {
    const bar = Math.floor((firstFrame + i) / framesPerBar) - newestBar + drawn - 1
    if (bar >= 0 && frames[i] > peaks[bar]) peaks[bar] = frames[i]
  }
  return peaks
}

const MIME_TYPES = ['audio/webm', 'audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/mp3']
const findSupportedMimeType = () => MIME_TYPES.find((mimeType) => MediaRecorder.isTypeSupported(mimeType))

/**
 * One plugin lifecycle: from construction or a re-init after destroy() to the
 * next destroy(). Everything here is private to the lifecycle, so `ctx.scope`
 * (disposed by destroy(), and replaced by a re-init) tells a late callback --
 * a MediaRecorder event or a permission prompt that resolves after destroy --
 * that its lifecycle is over.
 */
function setupRecord(
  ctx: PluginContext<RecordPluginEvents>,
  options: RecordPluginOptions,
  host: RecordHost,
): RecordPluginApi {
  // Undefined before _init() (setup runs at construction, see RecordPlugin) and
  // after destroy(). After a re-init, ctx.wavesurfer is the NEW lifecycle's, so
  // this lifecycle's late callbacks must not touch it once the scope is disposed.
  const liveWavesurfer = (): WaveSurfer | undefined => (ctx.scope.disposed ? undefined : ctx.wavesurfer)

  let stream: MediaStream | null = null
  let micRequestId = 0
  let mediaRecorder: MediaRecorder | null = null
  let dataWindow: Float32Array | null = null
  // How many preview frames the scrolling waveform has taken in so far
  let scrollingFrameCount = 0
  let isWaveformPaused = false
  let originalOptions: Partial<WaveSurferOptions> | undefined
  let lastStartTime = 0
  let lastDuration = 0
  let duration = 0
  let micStream: MicStream | null = null
  let unsubscribeRecordEnd: (() => void) | undefined
  // Early-removal handles for the per-track 'ended' listeners registered in
  // startMic(). Registered via ctx.scope.listen(), so destroy() removes them
  // even if stopMic() never ran; stopMic() calls these on a normal stop.
  let unsubscribeTrackEnded: (() => void)[] = []
  let recordedBlobUrl: string | null = null
  // The recorder whose 'stop' event, and with it the final blob, is still to
  // come. stopRecording() makes it inactive, and stopMic() forgets
  // `mediaRecorder`, before that.
  let unfinishedRecorder: MediaRecorder | null = null
  // The 'record-end' listeners subscribed when destroy() came before that event.
  // MediaRecorder fires 'stop' from a queued task, after destroy() has cleared
  // the listeners (unAll), so the final blob goes to these instead.
  let finalRecordEndListeners: RecordEndListener[] | null = null

  // Teardown on destroy(). Registered first, so the scope's LIFO disposal runs
  // it last: after the mic child scope and the track listeners are disposed,
  // and -- definePlugin disposes the scope before the 'destroy' event and
  // unAll() -- while the app's listeners are still subscribed.
  ctx.scope.add(() => {
    if (unfinishedRecorder) finalRecordEndListeners = host.recordEndListeners()
    applyOriginalOptionsIfNeeded()
    stopRecording()
    stopMic()
    // Unconditional: stopRecording() only stops it while recording
    frameScheduler.stop()
    if (recordedBlobUrl) {
      URL.revokeObjectURL(recordedBlobUrl)
      recordedBlobUrl = null
    }
  })

  const frameScheduler = new FrameScheduler(ctx.scope)

  const tick = () => {
    const currentTime = performance.now() - lastStartTime
    duration = isPaused() ? duration : lastDuration + currentTime
    ctx.emit('record-progress', duration)
  }

  const applyOriginalOptionsIfNeeded = () => {
    // ctx.wavesurfer rather than liveWavesurfer(): the teardown above restores
    // the options while the scope is already marked disposed
    const wavesurfer = ctx.wavesurfer as WaveSurfer | undefined
    if (wavesurfer && originalOptions) {
      wavesurfer.setOptions(originalOptions)
      originalOptions = undefined
    }
  }

  const overrideHostOptions = () => {
    const hostWavesurfer = liveWavesurfer()
    if (!hostWavesurfer) return
    // Snapshot only the keys this session overrides (below, and minPxPerSec
    // in the continuous-mode render callback), so the restore on stop
    // neither reverts options the app changed meanwhile nor re-applies
    // load-time options (peaks, duration, audioRate...) that setOptions()
    // acts on.
    // Keys are written even when their value is undefined, so the restore
    // also clears a value the session set on a previously unset key.
    if (!originalOptions) {
      const hostOptions = hostWavesurfer.options
      const snapshot: Partial<WaveSurferOptions> = { interact: hostOptions.interact }
      if (options.scrollingWaveform) {
        snapshot.cursorWidth = hostOptions.cursorWidth
        snapshot.normalize = hostOptions.normalize
        snapshot.maxPeak = hostOptions.maxPeak
      }
      // Only overridden when unset (see drawWaveform)
      if (options.continuousWaveform && !hostOptions.minPxPerSec) {
        snapshot.minPxPerSec = hostOptions.minPxPerSec
      }
      originalOptions = snapshot
    }

    hostWavesurfer.options.interact = false
    if (options.scrollingWaveform) {
      hostWavesurfer.options.cursorWidth = 0
      // Use fixed max peak in scrolling mode to prevent "dancing" waveform
      hostWavesurfer.options.normalize = true
      hostWavesurfer.options.maxPeak = 1
    }
  }

  const renderMicStream = (micMediaStream: MediaStream): MicStream => {
    const audioContext = new AudioContext()
    const source = audioContext.createMediaStreamSource(micMediaStream)
    const analyser = audioContext.createAnalyser()
    source.connect(analyser)

    // The longest window there is, so that no sound is missed when a frame comes late: 0.7 s at 48 kHz
    if (options.continuousWaveform || options.scrollingWaveform) {
      analyser.fftSize = 32768
    }
    const dataArray = new Float32Array(analyser.fftSize)

    // Up to where the live preview has the sound: on the clock of the audio context, and in peaks
    let heardUntil = 0
    let soundEnd = 0
    let lastPeak = 0

    const skipSound = () => {
      heardUntil = audioContext.currentTime
    }

    /** Add the sound since the last frame to `peaks`, where `end` is the position of this moment */
    const addPeaks = (peaks: Float32Array, end: number) => {
      // Sound comes in blocks. When one comes in while the samples are read, they can end before or after it:
      // read them again. Should that happen every time, a block can be in two frames, but none is missed.
      let timeBefore: number
      let timeAfter = audioContext.currentTime
      let readings = 0
      do {
        timeBefore = timeAfter
        analyser.getFloatTimeDomainData(dataArray)
        timeAfter = audioContext.currentTime
      } while (timeAfter !== timeBefore && ++readings < 3)
      const newSamples = Math.round((timeAfter - heardUntil) * audioContext.sampleRate)
      const firstIdx = Math.max(0, Math.floor(soundEnd))

      // Leave the sound to the next frame as long as there is no new block or no new place for it
      if (newSamples === 0 || end <= soundEnd) {
        peaks.fill(lastPeak, firstIdx, end + 1)
        return
      }

      const sound = dataArray.subarray(-newSamples)
      const samplesPerPeak = newSamples / (end - soundEnd)
      const toSample = (position: number) => Math.max(0, sound.length + Math.floor((position - end) * samplesPerPeak))
      for (let i = firstIdx; i <= end; i++) {
        const part = sound.subarray(toSample(i), toSample(i + 1))
        if (part.length > 0) {
          const peak = calculateGlobalPeak([part])
          // The last frame can have ended in the middle of this peak
          lastPeak = i < soundEnd ? Math.max(lastPeak, peak) : peak
        }
        peaks[i] = lastPeak
      }
      heardUntil = timeBefore
      soundEnd = end
    }

    let sampleIdx = -1
    let cursorTime = 0
    let monitorStartTime = performance.now()
    // Whether the next frame must go through a real load() (see drawWaveform)
    let needsLoad = true

    overrideHostOptions()

    const addSound = () => {
      if (options.scrollingWaveform) {
        // Scrolling waveform - use peak values for smooth rendering
        const windowSize = Math.floor((options.scrollingWaveformWindow || 0) * FPS)

        if (dataWindow?.length === windowSize) {
          // Shift old data to the left in place, dropping the oldest sample.
          // Safe to mutate: the renderer draws synchronously and every tick
          // re-renders from this array anyway.
          dataWindow.copyWithin(0, 1)
        } else {
          // Zero-filled, so the first tick (no window yet) needs no copy
          dataWindow = new Float32Array(windowSize)
          soundEnd = windowSize
          lastPeak = 0
        }

        // Add new peak value at the end
        soundEnd--
        addPeaks(dataWindow, windowSize)
        scrollingFrameCount++
      } else if (options.continuousWaveform) {
        // Continuous waveform
        if (!dataWindow) {
          sampleIdx = -1
          soundEnd = 0
          lastPeak = 0
          monitorStartTime = performance.now()
          // A recording has skipped the sound before its own start
          if (!isRecording()) skipSound()
          const size = options.continuousWaveformDuration
            ? Math.round(options.continuousWaveformDuration * FPS)
            : (liveWavesurfer()?.getWidth() ?? 0) * window.devicePixelRatio
          dataWindow = new Float32Array(size)
        }

        // The interval can run late or be throttled. Place peaks on the same
        // elapsed-time axis as the recording cursor instead of assuming every
        // callback represents exactly 1 / FPS seconds.
        const elapsedMs = isRecording()
          ? lastDuration + performance.now() - lastStartTime
          : performance.now() - monitorStartTime
        const position = (elapsedMs / 1000) * FPS
        const nextSampleIdx = Math.max(sampleIdx, Math.floor(position))
        if (nextSampleIdx >= dataWindow.length) {
          const tempArray = new Float32Array(Math.max(dataWindow.length * 2, nextSampleIdx + 1))
          tempArray.set(dataWindow, 0)
          dataWindow = tempArray
        }

        addPeaks(dataWindow, position)
        sampleIdx = nextSampleIdx
        cursorTime = isRecording() ? sampleIdx / FPS : 0
      } else {
        analyser.getFloatTimeDomainData(dataArray)
        dataWindow = dataArray
      }
    }

    const drawWaveform = () => {
      // Render the waveform
      const wavesurfer = liveWavesurfer()
      if (wavesurfer && dataWindow) {
        let peaks = dataWindow
        // Continuous mode stores one peak per tick; the default preview stores PCM samples.
        const totalDuration = peaks.length / (options.continuousWaveform ? FPS : audioContext.sampleRate)
        const windowDuration = options.scrollingWaveform ? options.scrollingWaveformWindow || 0 : totalDuration
        if (options.scrollingWaveform) {
          // With at least as many bars as frames, no bar spans several frames: nothing to regroup
          const bars = layOutBars(wavesurfer, windowDuration)
          if (bars && bars.across < peaks.length) peaks = peaksPerBar(peaks, scrollingFrameCount, bars)
        }
        const afterRender = () => {
          // Re-read: a load() settles asynchronously, possibly after destroy()
          if (!options.continuousWaveform) return
          liveWavesurfer()?.setTime(cursorTime)

          // Re-read again: setTime() emits 'timeupdate' synchronously, and a
          // listener there may destroy the plugin. Its teardown restores
          // minPxPerSec, which must not be overridden again afterwards.
          const current = liveWavesurfer()
          if (current && !current.options.minPxPerSec) {
            current.setOptions({
              minPxPerSec: current.getWidth() / windowDuration,
            })
          }
        }
        const onRenderError = (err: unknown) => console.error('Error rendering real-time recording data:', err)

        if (needsLoad) {
          // The session's first frame is a real load(): it clears a previous
          // recording's media source, pauses playback and gives the app one
          // round of load/decode/ready for the preview.
          needsLoad = false
          wavesurfer
            .load('', [peaks], windowDuration)
            .then(afterRender)
            .catch((err) => {
              // Superseded by a newer load() -- not an error here
              if (err instanceof DOMException && err.name === 'AbortError') return
              onRenderError(err)
            })
        } else {
          // Later frames only swap the peaks: a full load() 100 times a
          // second would flood the app with load/decode/ready events. Skipped
          // (false) while a load() is in flight.
          try {
            if (wavesurfer.replacePeaks([peaks], windowDuration)) afterRender()
          } catch (err) {
            onRenderError(err)
          }
        }
      }
    }

    // A child of the lifecycle scope: startMic()/stopMic() can run several
    // times over the plugin's life, so these mic-specific resources need
    // their own disposable unit. Being a CHILD also means destroy() (which
    // disposes ctx.scope) cleans this up even if stopMic() was never called.
    const micScope = ctx.scope.child()
    // Registered before the interval so LIFO disposal clears the interval
    // first and only then disconnects/closes the audio graph (stop drawing
    // before tearing down what it reads).
    micScope.add(() => {
      source?.disconnect()
      audioContext?.close()
    })
    micScope.interval(() => {
      if (isWaveformPaused) return
      addSound()
      drawWaveform()
    }, 1000 / FPS)

    return {
      onDestroy: () => micScope.dispose(),
      onEnd: () => {
        // Fires when a recording ends on its own (not via an explicit
        // stopMic()/destroy() call) -- a domain-event reaction, not a
        // teardown resource, so it stays wired through the plugin's own
        // 'record-end' (see startMic()).
        // The recorder's stop event is queued: another recording may be using the microphone by now
        if (isActive()) return
        isWaveformPaused = true
        stopMic()
      },
      reload: () => {
        needsLoad = true
      },
      addSound,
      drawSound: () => {
        if (!needsLoad) drawWaveform()
      },
      skipSound,
    }
  }

  const startMic = async (deviceOptions?: RecordPluginDeviceOptions): Promise<MediaStream> => {
    // Stop previous mic stream if exists to clean up AudioContext
    if (micStream) {
      stopMic()
    }
    const requestId = ++micRequestId

    let newStream: MediaStream
    try {
      newStream = await navigator.mediaDevices.getUserMedia({
        audio: deviceOptions ?? true,
      })
    } catch (err) {
      throw new Error('Error accessing the microphone: ' + (err as Error).message)
    }

    // The plugin may have been destroyed (and possibly re-initialized) while
    // the permission prompt was up. Without this guard the stream (and the
    // AudioContext + render interval renderMicStream would attach) would leak
    // -- the tab's recording indicator stays on with no way to stop it.
    if (ctx.scope.disposed || requestId !== micRequestId) {
      newStream.getTracks().forEach((track) => track.stop())
      if (ctx.scope.disposed) throw new Error('The plugin was destroyed while requesting the microphone')
      throw new DOMException('The microphone request was cancelled', 'AbortError')
    }

    // A preview can start without startRecording(), even after record-end paused the previous one.
    isWaveformPaused = false
    dataWindow = null
    scrollingFrameCount = 0
    const newMicStream = renderMicStream(newStream)
    micStream = newMicStream
    unsubscribeRecordEnd = host.onRecordEnd(newMicStream.onEnd)
    stream = newStream

    // Detect the capture device disappearing mid-session (e.g. a Bluetooth
    // headset powering off, a dock being unplugged): the track then fires
    // 'ended' on its own. Note that our own track.stop() calls (stopMic)
    // do NOT fire 'ended', so this only catches external loss.
    unsubscribeTrackEnded = newStream
      .getTracks()
      .map((track) => ctx.scope.listen(track, 'ended', () => handleTrackEnded()))

    return newStream
  }

  /**
   * A capture track ended on its own (device lost) rather than via our own
   * track.stop() calls. Stop gracefully: the recorder's onstop still delivers
   * the final blob through 'record-end', and 'record-ended-externally' lets
   * the app tell this apart from a user-initiated stop.
   */
  const handleTrackEnded = () => {
    if (isActive()) {
      // Covers both recording and paused states. Emit before stopping so the
      // app can update its UI knowing the 'record-end' that follows (async,
      // from the recorder's queued onstop) was not user-initiated.
      ctx.emit('record-ended-externally')
      stopRecording()
      // stopMic() (mic teardown, track-listener removal, option restore)
      // runs via the 'record-end' subscription when onstop fires.
    } else {
      // Preview-only mic session (startMic without a recording): the device
      // is gone, so tear down the monitoring instead of freezing silently.
      stopMic()
    }
  }

  const stopMic = () => {
    micRequestId++
    micStream?.onDestroy()
    unsubscribeRecordEnd?.()
    micStream = null
    unsubscribeRecordEnd = undefined
    // Remove the per-track 'ended' listeners before stopping the tracks.
    // track.stop() doesn't fire 'ended', so this is about not leaking
    // listeners across mic sessions, not about suppressing a spurious event.
    unsubscribeTrackEnded.forEach((unsubscribe) => unsubscribe())
    unsubscribeTrackEnded = []
    // renderMicStream() hijacked the host's options (interact, in scrolling
    // mode cursorWidth/normalize/maxPeak, in continuous mode an unset
    // minPxPerSec); restore just those keys when the mic session ends. The
    // record-end render path also restores (whichever runs first wins; the
    // other is a no-op) -- but without this, a preview-only startMic() ->
    // stopMic() or a renderRecordedAudio: false recording left the waveform
    // permanently non-interactive.
    applyOriginalOptionsIfNeeded()
    if (!stream) return
    stream.getTracks().forEach((track) => track.stop())
    stream = null
    mediaRecorder = null
  }

  /** Go back to the live preview after a paused recording was rendered, which restored the host options */
  const overrideHostOptionsAgain = () => {
    if (micStream && !originalOptions) {
      overrideHostOptions()
      micStream.reload()
    }
  }

  const startRecording = async (deviceOptions?: RecordPluginDeviceOptions) => {
    const recordStream = stream || (await startMic(deviceOptions))
    if (stream !== recordStream) throw new DOMException('The microphone was stopped before recording', 'AbortError')
    dataWindow = null

    // Restarting: neutralize the previous recorder before stopping it.
    // MediaRecorder.stop() queues 'dataavailable' + 'stop' events that would
    // otherwise dispatch into the NEW session's handlers assigned below --
    // a stale foreign chunk corrupting the new blob, and a spurious
    // 'record-end' right after 'record-start'.
    const previousRecorder = mediaRecorder
    if (previousRecorder && previousRecorder.state !== 'inactive') {
      previousRecorder.ondataavailable = null
      previousRecorder.onpause = null
      previousRecorder.onstop = null
      unfinishedRecorder = null
      previousRecorder.stop()
      frameScheduler.stop()
      overrideHostOptionsAgain()
    }

    // A fresh recorder per session: reusing the old instance would keep its
    // queued events (and any stale handler state) attached to the new session.
    const recorder = new MediaRecorder(recordStream, {
      mimeType: options.mimeType || findSupportedMimeType(),
      audioBitsPerSecond: options.audioBitsPerSecond,
    })
    mediaRecorder = recorder

    const recordedChunks: BlobPart[] = []

    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) {
        recordedChunks.push(event.data)
      }
      // A chunk queued before destroy() must not reach a re-initialized lifecycle
      if (!ctx.scope.disposed) ctx.emit('record-data-available', event.data)
    }

    const emitWithBlob = (ev: 'record-pause' | 'record-end') => {
      const blob = new Blob(recordedChunks, { type: recorder.mimeType })

      if (ctx.scope.disposed) {
        // destroy() stopped this recording (and the plugin may have been
        // re-initialized since): the live listeners are gone or belong to a
        // new lifecycle, so the final blob goes only to the listeners that
        // were subscribed at destroy(). Nothing is rendered: destroy() has
        // already done its own blob URL revocation pass.
        const listeners = ev === 'record-end' ? finalRecordEndListeners : null
        if (listeners) {
          finalRecordEndListeners = null
          listeners.forEach((listener) => {
            try {
              listener(blob)
            } catch (err) {
              console.error('Error in record-end listener during destroy teardown:', err)
            }
          })
        }
        return
      }

      ctx.emit(ev, blob)

      // A listener may have destroyed the plugin during the emit. destroy()
      // has then done its blob URL revocation pass, so a URL created now
      // would never be revoked.
      if (ctx.scope.disposed) return

      // The pause event is queued: the recording may have resumed or stopped since
      if (ev === 'record-pause' && recorder.state !== 'paused') return
      // So is the stop event: don't replace the preview of a recording that has started since
      if (ev === 'record-end' && isActive()) return

      if (options.renderRecordedAudio) {
        applyOriginalOptionsIfNeeded()
        // Revoke previous blob URL before creating a new one
        if (recordedBlobUrl) {
          URL.revokeObjectURL(recordedBlobUrl)
        }
        recordedBlobUrl = URL.createObjectURL(blob)
        liveWavesurfer()?.load(recordedBlobUrl)
      }
    }

    recorder.onpause = () => emitWithBlob('record-pause')

    recorder.onstop = () => {
      if (unfinishedRecorder === recorder) unfinishedRecorder = null
      // The recorder also stops on its own when its tracks are stopped, by stopMic() or by the app.
      // Leave the progress running if another recording has started since.
      if (!isActive()) frameScheduler.stop()
      emitWithBlob('record-end')
    }

    recorder.start(options.mediaRecorderTimeslice)
    unfinishedRecorder = recorder
    micStream?.skipSound()
    lastStartTime = performance.now()
    lastDuration = 0
    duration = 0
    isWaveformPaused = false
    frameScheduler.start(tick)

    ctx.emit('record-start')
  }

  const isRecording = () => mediaRecorder?.state === 'recording'

  const isPaused = () => mediaRecorder?.state === 'paused'

  // Explicit existence check: with no recorder, `undefined !== 'inactive'`
  // would wrongly report an active recording on a fresh plugin.
  const isActive = () => !!mediaRecorder && mediaRecorder.state !== 'inactive'

  const stopRecording = () => {
    if (isActive()) {
      const wasRecording = isRecording()
      if (wasRecording) {
        // As in pauseRecording(): the last progress tick can be long ago, e.g. in a background tab
        duration = lastDuration + performance.now() - lastStartTime
        micStream?.addSound()
      }
      isWaveformPaused = true
      mediaRecorder?.stop()
      frameScheduler.stop()
      // Draw the sound since the last frame. Last, because a 'timeupdate' listener may call this again.
      if (wasRecording) micStream?.drawSound()
    }
  }

  const pauseRecording = () => {
    if (isRecording()) {
      micStream?.addSound()
      isWaveformPaused = true
      mediaRecorder?.requestData()
      mediaRecorder?.pause()
      frameScheduler.stop()
      // Progress ticks may be throttled while mic waveform draws continue.
      // Capture the actual recording time so resumed peaks keep advancing.
      lastDuration += performance.now() - lastStartTime
      duration = lastDuration
      // Draw the sound since the last frame. Last, because a 'timeupdate' listener may call this again.
      micStream?.drawSound()
    }
  }

  const resumeRecording = () => {
    if (isPaused()) {
      overrideHostOptionsAgain()
      isWaveformPaused = false
      mediaRecorder?.resume()
      micStream?.skipSound()
      lastStartTime = performance.now()
      frameScheduler.start(tick)
      ctx.emit('record-resume')
    }
  }

  const testInternals: TestInternals = {
    get frameScheduler() {
      return frameScheduler
    },
    get mediaRecorder() {
      return mediaRecorder
    },
    get stream() {
      return stream
    },
    tick,
  }

  return {
    renderMicStream,
    startMic,
    stopMic,
    startRecording,
    getDuration: () => duration,
    isRecording,
    isPaused,
    isActive,
    stopRecording,
    pauseRecording,
    resumeRecording,
    __recordInternalsForTests: () => testInternals,
  }
}

const Defined = definePlugin<RecordPluginOptions, RecordPluginEvents, RecordPluginApi>(
  'RecordPlugin',
  // The RecordPlugin constructor registers the host before it first runs setup
  (ctx, options) => setupRecord(ctx, options, hosts.get(options) as RecordHost),
)

/**
 * The definePlugin()-produced class, plus what definePlugin has no hook for:
 * - Setup runs in the constructor, not first on _init(): the recording methods
 *   work on a plugin that was never registered with a wavesurfer (they then
 *   just skip the waveform), as they always have. The first _init() adopts
 *   that lifecycle; an _init() after destroy() starts a fresh one.
 * - It tracks its 'record-end' subscriptions through the public on/un/unAll,
 *   so a recording stopped by destroy() can still hand its final blob (which
 *   MediaRecorder delivers asynchronously, after unAll) to the listeners that
 *   were subscribed at destroy().
 * - The options defaults, the static getAvailableAudioDevices().
 */
class RecordPlugin extends Defined {
  /** The function the emitter holds (a wrapper for `once`) -> the listener it was subscribed with */
  private recordEndListeners = new Map<RecordEndListener, RecordEndListener>()

  /** Create an instance of the Record plugin */
  constructor(options?: RecordPluginOptions) {
    const pluginOptions: RecordPluginOptions = {
      ...options,
      audioBitsPerSecond: options?.audioBitsPerSecond ?? DEFAULT_BITS_PER_SECOND,
      scrollingWaveform: options?.scrollingWaveform ?? false,
      scrollingWaveformWindow: options?.scrollingWaveformWindow ?? DEFAULT_SCROLLING_WAVEFORM_WINDOW,
      continuousWaveform: options?.continuousWaveform ?? false,
      renderRecordedAudio: options?.renderRecordedAudio ?? true,
      mediaRecorderTimeslice: options?.mediaRecorderTimeslice ?? undefined,
    }
    super(pluginOptions)
    hosts.set(pluginOptions, {
      onRecordEnd: (listener) => this.on('record-end', listener),
      recordEndListeners: () => [...this.recordEndListeners.keys()],
    })
    super.onInit()
  }

  /** Create an instance of the Record plugin */
  public static create(options?: RecordPluginOptions) {
    return new RecordPlugin(options)
  }

  /** Get a list of available audio devices
   * You can use this to get the device ID of the microphone to use with the startMic and startRecording methods
   * Will return an empty array if the browser doesn't support the MediaDevices API or if the user has not granted access to the microphone
   * You can ask for permission to the microphone by calling startMic
   */
  public static async getAvailableAudioDevices(): Promise<MediaDeviceInfo[]> {
    // Undefined on pages that are not served over HTTPS
    if (!navigator.mediaDevices) return []

    return navigator.mediaDevices
      .enumerateDevices()
      .then((devices) => devices.filter((device) => device.kind === 'audioinput'))
  }

  protected onInit() {
    // The constructor already set up a lifecycle: keep it unless destroy()
    // ended it (its scope is then disposed)
    if (this.scope.disposed) super.onInit()
  }

  public on<EventName extends keyof RecordPluginEvents>(
    event: EventName,
    listener: (...args: RecordPluginEvents[EventName]) => void,
    options?: { once?: boolean },
  ): () => void {
    if (event !== 'record-end') return super.on(event, listener, options)
    const recordEndListener = listener as unknown as RecordEndListener
    // A once-listener is tracked by the function the emitter actually holds,
    // so un() -- which the wrapper calls on itself when it fires -- untracks it
    const registered: RecordEndListener = options?.once
      ? (blob) => {
          this.un('record-end', registered)
          recordEndListener(blob)
        }
      : recordEndListener
    this.recordEndListeners.set(registered, recordEndListener)
    super.on('record-end', registered)
    return () => this.un('record-end', registered)
  }

  public un<EventName extends keyof RecordPluginEvents>(
    event: EventName,
    listener: (...args: RecordPluginEvents[EventName]) => void,
  ): void {
    if (event !== 'record-end') return super.un(event, listener)
    const recordEndListener = listener as unknown as RecordEndListener
    this.recordEndListeners.forEach((original, registered) => {
      if (registered === recordEndListener || original === recordEndListener) {
        this.recordEndListeners.delete(registered)
        super.un('record-end', registered)
      }
    })
  }

  public unAll(): void {
    super.unAll()
    this.recordEndListeners.clear()
  }
}

export default RecordPlugin
