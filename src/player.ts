import { signal, type WritableSignal } from './reactive/store.js'
import { Scope } from './scope.js'
import type WebAudioPlayer from './webaudio.js'

type PlayerOptions = {
  media?: HTMLMediaElement | WebAudioPlayer
  mediaControls?: boolean
  autoplay?: boolean
  playbackRate?: number
}

const HAVE_FUTURE_DATA = 3

class Player {
  private media: HTMLMediaElement
  private isExternalMedia = false
  private _ownBlobUrl: string | null = null
  // Bumped by setSrc() and destroy(), so that setSrc() can tell it was re-entered
  private srcGeneration = 0

  // Reactive state - make media state observable
  private _isPlaying: WritableSignal<boolean>
  private _currentTime: WritableSignal<number>
  private _duration: WritableSignal<number>
  private _volume: WritableSignal<number>
  private _muted: WritableSignal<boolean>
  private _playbackRate: WritableSignal<number>
  private _seeking: WritableSignal<boolean>
  // WebKit can discard or corrupt a seek made before the media can play.
  private pendingTime: number | null = null
  private hasBeenPlayable = false
  // The playbackRate option waits for the first canplay, unless setPlaybackRate() is called before that.
  private pendingRate: number | null = null
  // Player has no separate "root" scope of its own -- mediaScope IS its whole
  // ownership tree: everything Player owns is a media-event bridge that is
  // torn down (and, on setMediaElement, rebuilt) together.
  private mediaScope = new Scope()

  // Expose reactive state as writable signals
  // These are writable to allow WaveSurfer to compose them into centralized state
  public get isPlayingSignal(): WritableSignal<boolean> {
    return this._isPlaying
  }
  public get currentTimeSignal(): WritableSignal<number> {
    return this._currentTime
  }
  public get durationSignal(): WritableSignal<number> {
    return this._duration
  }
  public get volumeSignal(): WritableSignal<number> {
    return this._volume
  }
  public get mutedSignal(): WritableSignal<boolean> {
    return this._muted
  }
  public get playbackRateSignal(): WritableSignal<number> {
    return this._playbackRate
  }
  public get seekingSignal(): WritableSignal<boolean> {
    return this._seeking
  }

  constructor(options: PlayerOptions) {
    if (options.media) {
      // The ONE acknowledged duck-typing boundary: WebAudioPlayer implements the
      // full HTMLMediaElement surface Player touches (add/removeEventListener,
      // play/pause/load/remove, src/currentSrc, currentTime, duration, volume,
      // muted, playbackRate, paused, ended, seeking, readyState via undefined
      // -> treated as 0, canPlayType, removeAttribute). Everywhere else the
      // types are honest -- do not add further casts between the two.
      this.media = options.media as HTMLMediaElement
      this.isExternalMedia = true
    } else {
      this.media = document.createElement('audio')
    }

    // Initialize reactive state
    this._isPlaying = signal(false)
    this._currentTime = signal(0)
    this._duration = signal(0)
    this._volume = signal(this.media.volume)
    this._muted = signal(this.media.muted)
    this._playbackRate = signal(this.media.playbackRate || 1)
    this._seeking = signal(false)

    // The app's own media may already be loaded or playing
    if (this.isExternalMedia) this.syncState()

    // Setup reactive media event handlers
    this.setupReactiveMediaEvents()

    // Controls
    if (options.mediaControls) {
      this.media.controls = true
    }
    // Autoplay
    if (options.autoplay) {
      this.media.autoplay = true
    }
    // Speed
    const { playbackRate } = options
    if (playbackRate != null) {
      this.pendingRate = playbackRate
      // The app's own media may be past its 'canplay' event already, and a WebAudioPlayer
      // that plays from peaks alone never fires one
      if (this.isReady()) {
        this.media.playbackRate = playbackRate
        // The 'ratechange' event comes later, and the state must not differ from the media until then
        this._playbackRate.set(this.media.playbackRate)
      }
      // Registered on mediaScope like every other media listener: with an
      // external media element that never fires 'canplay', an unregistered
      // one-shot listener would survive destroy().
      this.mediaScope.add(
        this.onMediaEvent(
          'canplay',
          () => {
            if (this.pendingRate != null) this.media.playbackRate = this.pendingRate
          },
          { once: true },
        ),
      )
    }
  }

  /** Read the state of a media whose earlier events were not heard */
  private syncState() {
    const { media } = this
    this._isPlaying.set(this.isPlaying())
    this._currentTime.set(media.currentTime || 0)
    // Until the media knows its duration, the one of the decoded audio stays valid
    if (media.duration) this._duration.set(media.duration)
    this._volume.set(media.volume)
    this._muted.set(media.muted)
    this._playbackRate.set(media.playbackRate || 1)
    this._seeking.set(!!media.seeking)
  }

  /**
   * Setup reactive media event handlers that update signals
   * This bridges the imperative HTMLMediaElement API to reactive state
   */
  private setupReactiveMediaEvents() {
    // Playing state
    this.mediaScope.add(
      this.onMediaEvent('play', () => {
        this._isPlaying.set(true)
      }),
    )

    this.mediaScope.add(
      this.onMediaEvent('pause', () => {
        this._isPlaying.set(false)
      }),
    )

    this.mediaScope.add(
      this.onMediaEvent('ended', () => {
        this._isPlaying.set(false)
      }),
    )

    // Time tracking
    this.mediaScope.add(
      this.onMediaEvent('timeupdate', () => {
        // A seek that waits for the media to be able to play is still the time to report
        this._currentTime.set(this.getCurrentTime())
      }),
    )

    this.mediaScope.add(
      this.onMediaEvent('durationchange', () => {
        this._duration.set(this.media.duration || 0)
      }),
    )

    this.mediaScope.add(
      this.onMediaEvent('loadedmetadata', () => {
        this._duration.set(this.media.duration || 0)
      }),
    )

    this.mediaScope.add(
      this.onMediaEvent('canplay', () => {
        this.applyPendingTime()
        this.hasBeenPlayable = true
      }),
    )

    this.mediaScope.add(
      this.onMediaEvent('emptied', () => {
        this.hasBeenPlayable = false
      }),
    )

    // Seeking state
    this.mediaScope.add(
      this.onMediaEvent('seeking', () => {
        if (this.pendingTime != null && Math.abs(this.media.currentTime - this.pendingTime) > 0.01) {
          this.pendingTime = null
        }
        this._seeking.set(true)
      }),
    )

    this.mediaScope.add(
      this.onMediaEvent('seeked', () => {
        this._seeking.set(false)
      }),
    )

    // Volume and muted
    this.mediaScope.add(
      this.onMediaEvent('volumechange', () => {
        this._volume.set(this.media.volume)
        this._muted.set(this.media.muted)
      }),
    )

    // Playback rate
    this.mediaScope.add(
      this.onMediaEvent('ratechange', () => {
        this._playbackRate.set(this.media.playbackRate)
        // Another rate was chosen, e.g. in the native controls. A new source
        // changes the rate too, but the media can't play yet then
        if (this.isReady() && this.media.playbackRate !== this.pendingRate) this.pendingRate = null
      }),
    )
  }

  /**
   * Subscribe to an event on the underlying media. Returns an unsubscribe function.
   * @internal
   */
  public onMediaEvent<K extends keyof HTMLElementEventMap>(
    event: K,
    callback: (ev: HTMLElementEventMap[K]) => void,
    options?: boolean | AddEventListenerOptions,
  ): () => void {
    // This IS player.ts's own listener-registration primitive for HTMLMediaElement events (mirrors
    // scope.listen's add/remove pairing); every caller registers the returned remover on mediaScope
    // (a real Scope) itself (see the constructor above).
    // eslint-disable-next-line no-restricted-syntax
    this.media.addEventListener(event, callback, options)
    return () => this.media.removeEventListener(event, callback, options)
  }

  /**
   * Get the current media source URL.
   * @internal
   */
  public getSrc() {
    // currentSrc outlives the source: our own element still reports it after setSrc('') unloaded it
    return (this.isExternalMedia && this.media.currentSrc) || this.media.src || ''
  }

  private revokeSrc() {
    // Only revoke blob URLs that we created (not ones owned by external callers)
    if (this._ownBlobUrl) {
      URL.revokeObjectURL(this._ownBlobUrl)
      this._ownBlobUrl = null
    }
  }

  private canPlayType(type: string): boolean {
    return this.media.canPlayType(type) !== ''
  }

  private applyPendingTime(): void {
    if (this.pendingTime == null) return
    const time = this.pendingTime
    this.media.currentTime = time
    this.pendingTime = null
  }

  /**
   * Set the media source, preferring a blob URL when the blob is playable.
   * @internal
   */
  public setSrc(url: string, blob?: Blob) {
    const prevSrc = this.getSrc()
    const generation = ++this.srcGeneration
    // No need to change the source, unless it failed: then load it again
    if (url && prevSrc === url && !this.media.error) return

    // A new source drops the queued 'pause'. Report it while the previous source and position are still there.
    if ((url || blob) && this._isPlaying.value && 'dispatchEvent' in this.media) {
      // With no source yet, play() is still waiting for this one
      if (prevSrc) this.media.pause()
      if (this.media.paused) {
        // Before the event, so that a load() from a listener of the app does not report it again
        this._isPlaying.set(false)
        this.media.dispatchEvent(new Event('pause'))
        if (generation !== this.srcGeneration) return
      }
    }

    this.revokeSrc()
    const newSrc = blob instanceof Blob && (this.canPlayType(blob.type) || !url) ? URL.createObjectURL(blob) : url
    // The state showed the seek that is dropped here: report where the media really is
    if (this.pendingTime != null) this._currentTime.set(this.media.currentTime)
    this.pendingTime = null
    this.hasBeenPlayable = false

    // Track blob URLs we created so we can revoke them on destroy
    if (newSrc !== url) {
      this._ownBlobUrl = newSrc
    }

    const { playbackRate } = this.media

    // Reset the media element, otherwise it keeps the previous source
    if (prevSrc) {
      this.media.removeAttribute('src')
      // The WebAudio backend emits events here: a listener may have set another source or destroyed the player
      if (generation !== this.srcGeneration) return
      // With no new source to replace it, the previous one would stay loaded and playable.
      // An element that the app supplied is left alone, as in destroy().
      if (!newSrc && !this.isExternalMedia) {
        this.media.load()
        this.restorePlaybackRate(playbackRate)
        // load() clears the duration without a 'durationchange' event
        this._duration.set(0)
        // load() drops the 'pause' event that is still queued if the audio was playing until now
        if (this._isPlaying.value) this.media.dispatchEvent(new Event('pause'))
      }
    }

    if (newSrc || url) {
      try {
        this.media.src = newSrc
      } catch {
        this.media.src = url
      }
      this.restorePlaybackRate(playbackRate)
    }
  }

  private restorePlaybackRate(playbackRate: number) {
    // A new source resets the rate to defaultPlaybackRate. Undo that, unless the app chose its own default.
    // WebAudioPlayer has no defaultPlaybackRate and keeps its rate.
    if (this.media.defaultPlaybackRate === 1) {
      this.media.playbackRate = playbackRate
    }
  }

  private releaseOwnedMedia() {
    if (this.isExternalMedia) return
    this.media.pause()
    this.media.removeAttribute('src')
    // Load resets the media element to its initial state
    this.media.load()
    // Remove from DOM after cleanup
    this.media.remove()
  }

  public destroy() {
    // Terminal: the reactive media-event bridge is torn down and not revived.
    this.pendingTime = null
    this.srcGeneration++
    this.mediaScope.dispose()

    // Revoke blob URLs that we created
    this.revokeSrc()

    this.releaseOwnedMedia()
  }

  /**
   * Swap in a new media element and re-attach the reactive event bridge.
   * @internal
   */
  public setMediaElement(element: HTMLMediaElement) {
    this.pendingTime = null
    this.hasBeenPlayable = false
    // Cleanup reactive event listeners from old media element
    this.mediaScope.dispose()
    this.mediaScope = new Scope()

    if (element !== this.media) {
      this.srcGeneration++
      if (!this.isExternalMedia) {
        this.revokeSrc()
        this.releaseOwnedMedia()
      }
      this.isExternalMedia = true
    }

    // Set new media element
    this.media = element

    // Reinitialize reactive event listeners on the new media element
    this.setupReactiveMediaEvents()
    this.syncState()
  }

  private isReady(): boolean {
    return !(this.media.readyState < HAVE_FUTURE_DATA)
  }

  /** Start playing the audio */
  public async play(): Promise<void> {
    try {
      if (this.isReady()) this.applyPendingTime()
      const media = this.media
      const src = this.getSrc()
      const result = await media.play()
      // A resolved play promise means playback is possible. `canplay` normally
      // applies the seek first; this also supports custom media implementations.
      if (this.media === media && this.getSrc() === src) {
        this.applyPendingTime()
        this.hasBeenPlayable = true
      }
      return result
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return
      }
      throw err
    }
  }

  /** Pause the audio */
  public pause(): void {
    this.media.pause()
  }

  /** Check if the audio is playing */
  public isPlaying(): boolean {
    return !this.media.paused && !this.media.ended
  }

  /** Jump to a specific time in the audio (in seconds) */
  public setTime(time: number) {
    // media.duration is NaN before metadata loads and Infinity for streams;
    // clamping against either would poison the time (Math.min(t, NaN) is
    // NaN), so only clamp when a finite duration is known. Under the old
    // inheritance this was masked by virtual dispatch: `this.getDuration()`
    // resolved to WaveSurfer's override with its decoded-duration fallback.
    // WebAudioPlayer reports 0 instead of NaN until its audio has loaded.
    const duration = this.getDuration()
    const currentTime =
      Number.isFinite(duration) && duration > 0 ? Math.max(0, Math.min(time, duration)) : Math.max(0, time)
    if (this.isReady()) {
      this.hasBeenPlayable = true
    } else if (!this.hasBeenPlayable) {
      this.pendingTime = currentTime
      // The media fires no event for a seek it hasn't made yet
      this._currentTime.set(currentTime)
      return
    }
    this.pendingTime = null
    this.media.currentTime = currentTime
  }

  /** Get the duration of the audio in seconds */
  public getDuration(): number {
    return this.media.duration
  }

  /** Get the current audio position in seconds */
  public getCurrentTime(): number {
    return this.pendingTime ?? this.media.currentTime
  }

  /** Get the audio volume */
  public getVolume(): number {
    return this.media.volume
  }

  /** Set the audio volume */
  public setVolume(volume: number) {
    this.media.volume = volume
  }

  /** Get the audio muted state */
  public getMuted(): boolean {
    return this.media.muted
  }

  /** Mute or unmute the audio */
  public setMuted(muted: boolean) {
    this.media.muted = muted
  }

  /** Get the playback speed */
  public getPlaybackRate(): number {
    return this.media.playbackRate
  }

  /** Check if the audio is seeking */
  public isSeeking(): boolean {
    return this.media.seeking
  }

  /** Set the playback speed, pass an optional false to NOT preserve the pitch */
  public setPlaybackRate(rate: number, preservePitch?: boolean) {
    // preservePitch is true by default in most browsers
    if (preservePitch != null) {
      this.media.preservesPitch = preservePitch
    }
    this.media.playbackRate = rate
    this.pendingRate = null
  }

  /**
   * Get the raw media object. Note: under the WebAudio backend this is really
   * the WebAudioPlayer wearing the HTMLMediaElement surface (see the
   * constructor); WaveSurfer.getMediaElement() owns the null-for-WebAudio
   * public contract.
   * @internal
   */
  public getMediaElement(): HTMLMediaElement {
    return this.media
  }

  /** Set a sink id to change the audio output device */
  public setSinkId(sinkId: string): Promise<void> {
    // See https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/setSinkId
    const media = this.media as HTMLAudioElement & { setSinkId: (sinkId: string) => Promise<void> }
    return media.setSinkId(sinkId)
  }
}

export default Player
