import Player from '../player.js'
import WebAudioPlayer from '../webaudio.js'

class TestPlayer extends Player {
  public setSource(url: string) {
    this.setSrc(url)
  }

  public replaceMedia(element: HTMLMediaElement) {
    this.setMediaElement(element)
  }

  public dispose() {
    this.destroy()
  }
}

describe('Player', () => {
  const createMedia = () => {
    const media = document.createElement('audio') as HTMLMediaElement & {
      play: jest.Mock
      pause: jest.Mock
      setSinkId?: jest.Mock
    }
    media.play = jest.fn().mockResolvedValue(undefined)
    media.pause = jest.fn()
    ;(media as any).setSinkId = jest.fn().mockResolvedValue(undefined)
    return media
  }

  test('play and pause', async () => {
    const media = createMedia()
    const player = new Player({ media })
    await player.play()
    expect(media.play).toHaveBeenCalled()
    player.pause()
    expect(media.pause).toHaveBeenCalled()
  })

  test('pause before play promise resolves does not reject', async () => {
    const abort = new DOMException('interrupted', 'AbortError')
    let rejectPlay: (reason?: unknown) => void = () => undefined
    const media = createMedia()
    media.play = jest.fn(
      () =>
        new Promise<void>((_, reject) => {
          rejectPlay = reject
        }),
    )
    const player = new Player({ media })
    const promise = player.play()
    player.pause()
    rejectPlay(abort)
    await expect(promise).resolves.toBeUndefined()
  })

  test('volume and muted', () => {
    const media = createMedia()
    const player = new Player({ media })
    player.setVolume(0.5)
    expect(player.getVolume()).toBe(0.5)
    player.setMuted(true)
    expect(player.getMuted()).toBe(true)
  })

  test('setTime clamps to duration', () => {
    const media = createMedia()
    Object.defineProperty(media, 'duration', { configurable: true, value: 10 })
    const player = new Player({ media })
    player.setTime(-1)
    expect(player.getCurrentTime()).toBe(0)
    player.setTime(11)
    expect(player.getCurrentTime()).toBe(10)
  })

  test('defers a seek until canplay without assigning currentTime during loadedmetadata', () => {
    const media = createMedia()
    let currentTime = 0
    let readyState = 0
    const assignedTimes: number[] = []
    Object.defineProperty(media, 'duration', { configurable: true, value: 100 })
    Object.defineProperty(media, 'readyState', { configurable: true, get: () => readyState })
    Object.defineProperty(media, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => {
        assignedTimes.push(value)
        currentTime = value
      },
    })

    const player = new Player({ media })
    player.setTime(10)
    expect(assignedTimes).toEqual([])
    expect(player.getCurrentTime()).toBe(10)

    media.dispatchEvent(new Event('loadedmetadata'))
    expect(assignedTimes).toEqual([])

    readyState = 3
    media.dispatchEvent(new Event('canplay'))
    expect(assignedTimes).toEqual([10])
    expect(currentTime).toBe(10)
  })

  test('applies only the latest seek requested before canplay', () => {
    const media = createMedia()
    let currentTime = 0
    let readyState = 0
    Object.defineProperty(media, 'duration', { configurable: true, value: 100 })
    Object.defineProperty(media, 'readyState', { configurable: true, get: () => readyState })
    Object.defineProperty(media, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => {
        currentTime = value
      },
    })

    const player = new Player({ media })
    player.setTime(10)
    player.setTime(20)
    readyState = 3
    media.dispatchEvent(new Event('canplay'))

    expect(currentTime).toBe(20)
  })

  test('does not overwrite an external seek made before canplay', () => {
    const media = createMedia()
    let currentTime = 0
    let readyState = 0
    Object.defineProperty(media, 'duration', { configurable: true, value: 100 })
    Object.defineProperty(media, 'readyState', { configurable: true, get: () => readyState })
    Object.defineProperty(media, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => {
        currentTime = value
      },
    })

    const player = new Player({ media })
    player.setTime(10)
    currentTime = 20
    media.dispatchEvent(new Event('seeking'))
    readyState = 3
    media.dispatchEvent(new Event('canplay'))

    expect(currentTime).toBe(20)
  })

  test('applies a pending seek before play when the media is already playable', async () => {
    const media = createMedia()
    let currentTime = 0
    let readyState = 0
    Object.defineProperty(media, 'duration', { configurable: true, value: 100 })
    Object.defineProperty(media, 'readyState', { configurable: true, get: () => readyState })
    Object.defineProperty(media, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => {
        currentTime = value
      },
    })
    media.play.mockImplementation(async () => {
      expect(currentTime).toBe(10)
    })

    const player = new Player({ media })
    player.setTime(10)
    readyState = 3

    await player.play()

    expect(currentTime).toBe(10)
  })

  test('applies a pending seek when play advances the media to canplay', async () => {
    const media = createMedia()
    let currentTime = 0
    let readyState = 0
    Object.defineProperty(media, 'duration', { configurable: true, value: 100 })
    Object.defineProperty(media, 'readyState', { configurable: true, get: () => readyState })
    Object.defineProperty(media, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => {
        currentTime = value
      },
    })
    media.play.mockImplementation(async () => {
      readyState = 3
      media.dispatchEvent(new Event('canplay'))
      expect(currentTime).toBe(10)
    })

    const player = new Player({ media })
    player.setTime(10)

    await player.play()
    expect(currentTime).toBe(10)
  })

  test('sets currentTime immediately when the media can play', () => {
    const media = createMedia()
    Object.defineProperty(media, 'duration', { configurable: true, value: 100 })
    Object.defineProperty(media, 'readyState', { configurable: true, value: 3 })
    Object.defineProperty(media, 'currentTime', { configurable: true, value: 0, writable: true })

    const player = new Player({ media })
    player.setTime(10)

    expect(media.currentTime).toBe(10)
  })

  test('clears a pending seek when the source changes', () => {
    const media = createMedia()
    let currentTime = 0
    let readyState = 0
    Object.defineProperty(media, 'duration', { configurable: true, value: 100 })
    Object.defineProperty(media, 'readyState', { configurable: true, get: () => readyState })
    Object.defineProperty(media, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => {
        currentTime = value
      },
    })

    const player = new TestPlayer({ media })
    player.setTime(10)
    player.setSource('https://example.com/replacement.mp3')
    readyState = 3
    media.dispatchEvent(new Event('canplay'))

    expect(currentTime).toBe(0)
    expect(player.getCurrentTime()).toBe(0)
  })

  test('clears a pending seek when the media element changes', () => {
    const media = createMedia()
    Object.defineProperty(media, 'duration', { configurable: true, value: 100 })
    Object.defineProperty(media, 'readyState', { configurable: true, value: 0 })
    const replacement = createMedia()
    Object.defineProperty(replacement, 'duration', { configurable: true, value: 100 })
    Object.defineProperty(replacement, 'readyState', { configurable: true, value: 3 })
    Object.defineProperty(replacement, 'currentTime', { configurable: true, value: 0, writable: true })

    const player = new TestPlayer({ media })
    player.setTime(10)
    player.replaceMedia(replacement)
    replacement.dispatchEvent(new Event('canplay'))

    expect(replacement.currentTime).toBe(0)
    expect(player.getCurrentTime()).toBe(0)
  })

  test('clears a pending seek when the player is destroyed', () => {
    const media = createMedia()
    let currentTime = 0
    let readyState = 0
    Object.defineProperty(media, 'duration', { configurable: true, value: 100 })
    Object.defineProperty(media, 'readyState', { configurable: true, get: () => readyState })
    Object.defineProperty(media, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => {
        currentTime = value
      },
    })

    const player = new TestPlayer({ media })
    player.setTime(10)
    player.dispose()
    readyState = 3
    media.dispatchEvent(new Event('canplay'))

    expect(currentTime).toBe(0)
    expect(player.getCurrentTime()).toBe(0)
  })

  const createSeekableMedia = () => {
    const media = createMedia()
    const state = { currentTime: 0, readyState: 0 }
    Object.defineProperty(media, 'duration', { configurable: true, value: 100 })
    Object.defineProperty(media, 'readyState', { configurable: true, get: () => state.readyState })
    Object.defineProperty(media, 'currentTime', {
      configurable: true,
      get: () => state.currentTime,
      set: (value: number) => {
        state.currentTime = value
      },
    })
    return { media, state }
  }

  test('applies the latest of back-to-back seeks made while a seek is in flight', () => {
    const { media, state } = createSeekableMedia()
    const player = new Player({ media })
    state.readyState = 3
    media.dispatchEvent(new Event('canplay'))

    player.setTime(10)
    state.readyState = 1
    player.setTime(20)
    player.setTime(30)
    media.dispatchEvent(new Event('seeking'))

    expect(state.currentTime).toBe(30)
    expect(player.getCurrentTime()).toBe(30)
  })

  test('defers seeks again after the source changes', () => {
    const { media, state } = createSeekableMedia()
    const player = new TestPlayer({ media })
    state.readyState = 3
    media.dispatchEvent(new Event('canplay'))

    player.setSource('https://example.com/replacement.mp3')
    state.readyState = 0
    player.setTime(10)
    expect(state.currentTime).toBe(0)
    expect(player.getCurrentTime()).toBe(10)

    state.readyState = 3
    media.dispatchEvent(new Event('canplay'))
    expect(state.currentTime).toBe(10)
  })

  test('currentTimeSignal keeps a deferred seek when the new source rewinds the media', () => {
    const { media, state } = createSeekableMedia()
    const player = new TestPlayer({ media })
    state.readyState = 3
    media.dispatchEvent(new Event('canplay'))
    player.setTime(20)

    // A new source rewinds the media at once, but its 'timeupdate' for that comes later
    player.setSource('https://example.com/replacement.mp3')
    state.readyState = 0
    state.currentTime = 0
    player.setTime(5)
    expect(player.currentTimeSignal.value).toBe(5)
    media.dispatchEvent(new Event('timeupdate'))
    expect(player.currentTimeSignal.value).toBe(5)

    state.readyState = 3
    media.dispatchEvent(new Event('canplay'))
    expect(state.currentTime).toBe(5)
  })

  test('defers seeks again after the media is emptied', () => {
    const { media, state } = createSeekableMedia()
    const player = new Player({ media })
    state.readyState = 3
    media.dispatchEvent(new Event('canplay'))

    state.readyState = 0
    media.dispatchEvent(new Event('emptied'))
    player.setTime(10)
    expect(state.currentTime).toBe(0)

    state.readyState = 3
    media.dispatchEvent(new Event('canplay'))
    expect(state.currentTime).toBe(10)
  })

  test('defers seeks on a replacement media element that is not yet playable', () => {
    const { media, state } = createSeekableMedia()
    const replacement = createSeekableMedia()
    const player = new TestPlayer({ media })
    state.readyState = 3
    media.dispatchEvent(new Event('canplay'))

    player.replaceMedia(replacement.media)
    player.setTime(10)
    expect(replacement.state.currentTime).toBe(0)

    replacement.state.readyState = 3
    replacement.media.dispatchEvent(new Event('canplay'))
    expect(replacement.state.currentTime).toBe(10)
  })

  test('seeks directly after play resolves even if readyState drops', async () => {
    const { media, state } = createSeekableMedia()
    const player = new Player({ media })

    await player.play()
    player.setTime(10)

    expect(state.currentTime).toBe(10)
  })

  test('applies the latest seek on already-loaded media without a new canplay', () => {
    const { media, state } = createSeekableMedia()
    state.readyState = 3
    const player = new Player({ media })

    player.setTime(10)
    state.readyState = 1
    player.setTime(20)
    player.setTime(30)
    media.dispatchEvent(new Event('seeking'))

    expect(state.currentTime).toBe(30)
    expect(player.getCurrentTime()).toBe(30)
  })

  test('seeks immediately on media without a readyState', () => {
    const { media, state } = createSeekableMedia()
    Object.defineProperty(media, 'readyState', { configurable: true, value: undefined })
    const player = new Player({ media })

    player.setTime(10)

    expect(state.currentTime).toBe(10)
    expect(player.getCurrentTime()).toBe(10)
  })

  test('applies the latest seek on an already-loaded replacement element', () => {
    const { media } = createSeekableMedia()
    const replacement = createSeekableMedia()
    replacement.state.readyState = 3
    const player = new TestPlayer({ media })

    player.replaceMedia(replacement.media)
    player.setTime(10)
    replacement.state.readyState = 1
    player.setTime(20)
    replacement.media.dispatchEvent(new Event('seeking'))

    expect(replacement.state.currentTime).toBe(20)
  })

  test('a play resolving on a replaced element does not unlock seeks on the new one', async () => {
    const { media } = createSeekableMedia()
    const replacement = createSeekableMedia()
    let resolvePlay: () => void = () => {}
    media.play = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvePlay = resolve
        }),
    )
    const player = new TestPlayer({ media })

    const playing = player.play()
    player.replaceMedia(replacement.media)
    player.setTime(10)
    resolvePlay()
    await playing

    expect(replacement.state.currentTime).toBe(0)
    player.setTime(20)
    expect(replacement.state.currentTime).toBe(0)
    expect(player.getCurrentTime()).toBe(20)

    replacement.state.readyState = 3
    replacement.media.dispatchEvent(new Event('canplay'))
    expect(replacement.state.currentTime).toBe(20)
  })

  test('a play resolving after the source changes does not unlock seeks', async () => {
    const { media, state } = createSeekableMedia()
    let resolvePlay: () => void = () => {}
    media.play = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvePlay = resolve
        }),
    )
    const player = new TestPlayer({ media })

    const playing = player.play()
    player.setSource('https://example.com/replacement.mp3')
    player.setTime(10)
    resolvePlay()
    await playing

    expect(state.currentTime).toBe(0)
    expect(player.getCurrentTime()).toBe(10)
  })

  test("the playbackRate 'canplay' listener does not survive destroy with external media", () => {
    const media = createMedia()
    let playbackRate = 1
    Object.defineProperty(media, 'playbackRate', {
      configurable: true,
      get: () => playbackRate,
      set: (value: number) => {
        playbackRate = value
      },
    })

    const player = new Player({ media, playbackRate: 2 })
    player.destroy()

    // The external media element outlives the player; the one-shot 'canplay'
    // playbackRate listener must have been torn down with mediaScope.
    media.dispatchEvent(new Event('canplay'))
    expect(playbackRate).toBe(1)
  })

  // jsdom does not run the media load algorithm, which resets the rate when a source is set
  const createLoadingMedia = () => {
    const media = createMedia()
    Object.defineProperty(media, 'src', {
      configurable: true,
      get: () => media.getAttribute('src') ?? '',
      set: (value: string) => {
        media.setAttribute('src', value)
        media.playbackRate = media.defaultPlaybackRate
      },
    })
    return media
  }

  test('setPlaybackRate is kept when the source changes', () => {
    const media = createLoadingMedia()
    const player = new TestPlayer({ media })

    player.setPlaybackRate(2)
    player.setSource('https://example.com/first.mp3')
    expect(player.getPlaybackRate()).toBe(2)

    player.setPlaybackRate(0.5)
    player.setSource('https://example.com/second.mp3')
    expect(player.getPlaybackRate()).toBe(0.5)
    expect(player.playbackRateSignal.value).toBe(0.5)
    player.dispose()
  })

  test('the playbackRate option is kept when the source changes', () => {
    const media = createLoadingMedia()
    const player = new TestPlayer({ media, playbackRate: 1.5 })

    player.setSource('https://example.com/first.mp3')
    media.dispatchEvent(new Event('canplay'))
    expect(player.getPlaybackRate()).toBe(1.5)

    player.setSource('https://example.com/second.mp3')
    media.dispatchEvent(new Event('canplay'))
    expect(player.getPlaybackRate()).toBe(1.5)
    player.dispose()
  })

  test('the playbackRate option does not overwrite a rate set before canplay', () => {
    const media = createLoadingMedia()
    const player = new TestPlayer({ media, playbackRate: 1.5 })

    player.setPlaybackRate(2)
    player.setSource('https://example.com/first.mp3')
    media.dispatchEvent(new Event('canplay'))

    expect(player.getPlaybackRate()).toBe(2)
    player.dispose()
  })

  test('the playbackRate option does not overwrite a rate set before canplay with WebAudio', () => {
    const gainNode = { connect: jest.fn(), gain: { value: 1 } }
    const media = new WebAudioPlayer({ createGain: () => gainNode, destination: {} } as unknown as AudioContext)
    const player = new Player({ media, playbackRate: 1.5 })

    player.setPlaybackRate(2)
    ;(media as any).emit('canplay')

    expect(player.getPlaybackRate()).toBe(2)
    player.destroy()
  })

  test('a new source starts at the defaultPlaybackRate that the app chose for its media', () => {
    const media = createLoadingMedia()
    media.defaultPlaybackRate = 1.25
    const player = new TestPlayer({ media })

    player.setSource('https://example.com/first.mp3')

    expect(player.getPlaybackRate()).toBe(1.25)
    player.dispose()
  })

  test('setSinkId uses media method', async () => {
    const media = createMedia()
    const player = new Player({ media })
    await player.setSinkId('id')
    expect(media.setSinkId).toHaveBeenCalledWith('id')
  })

  const createLoadedMedia = () => {
    const media = createMedia()
    Object.defineProperties(media, {
      paused: { configurable: true, value: false },
      duration: { configurable: true, value: 20 },
    })
    media.currentTime = 7
    media.volume = 0.25
    media.muted = true
    media.playbackRate = 2
    return media
  }

  const readState = (player: Player) => ({
    isPlaying: player.isPlayingSignal.value,
    currentTime: player.currentTimeSignal.value,
    duration: player.durationSignal.value,
    volume: player.volumeSignal.value,
    muted: player.mutedSignal.value,
    playbackRate: player.playbackRateSignal.value,
    isSeeking: player.seekingSignal.value,
  })

  const loadedState = {
    isPlaying: true,
    currentTime: 7,
    duration: 20,
    volume: 0.25,
    muted: true,
    playbackRate: 2,
    isSeeking: false,
  }

  test('the state starts from a media element that is already playing', () => {
    const player = new Player({ media: createLoadedMedia() })
    expect(readState(player)).toEqual(loadedState)
  })

  test('setMediaElement updates the state from the new element', () => {
    const player = new TestPlayer({ media: createMedia() })
    player.replaceMedia(createLoadedMedia())
    expect(readState(player)).toEqual(loadedState)

    // This one hasn't loaded yet, so the duration known so far is kept
    player.replaceMedia(createMedia())
    expect(readState(player)).toEqual({
      isPlaying: false,
      currentTime: 0,
      duration: 20,
      volume: 1,
      muted: false,
      playbackRate: 1,
      isSeeking: false,
    })
  })

  test('setMediaElement tears down replaced internal media and treats the new element as external', () => {
    const host = document.createElement('div')
    const player = new TestPlayer({})
    const internalMedia = player.getMediaElement()
    host.appendChild(internalMedia)
    internalMedia.setAttribute('src', 'https://example.com/internal.mp3')
    const internalPause = jest.spyOn(internalMedia, 'pause')
    const internalLoad = jest.spyOn(internalMedia, 'load')

    const externalMedia = document.createElement('audio')
    externalMedia.setAttribute('src', 'https://example.com/external.mp3')
    document.body.appendChild(externalMedia)
    const externalPause = jest.spyOn(externalMedia, 'pause')
    const externalLoad = jest.spyOn(externalMedia, 'load')

    try {
      player.replaceMedia(externalMedia)

      expect(internalPause).toHaveBeenCalledTimes(1)
      expect(internalLoad).toHaveBeenCalledTimes(1)
      expect(internalMedia.hasAttribute('src')).toBe(false)
      expect(internalMedia.parentElement).toBeNull()

      player.dispose()

      expect(externalMedia.isConnected).toBe(true)
      expect(externalMedia.getAttribute('src')).toBe('https://example.com/external.mp3')
      expect(externalPause).not.toHaveBeenCalled()
      expect(externalLoad).not.toHaveBeenCalled()
    } finally {
      externalMedia.remove()
    }
  })

  test('setMediaElement with the same internal element preserves ownership', () => {
    const host = document.createElement('div')
    const player = new TestPlayer({})
    const internalMedia = player.getMediaElement()
    host.appendChild(internalMedia)
    internalMedia.setAttribute('src', 'https://example.com/internal.mp3')

    player.replaceMedia(internalMedia)

    expect(internalMedia.parentElement).toBe(host)
    expect(internalMedia.getAttribute('src')).toBe('https://example.com/internal.mp3')

    player.dispose()

    expect(internalMedia.parentElement).toBeNull()
    expect(internalMedia.hasAttribute('src')).toBe(false)
  })

  test('setSrc sets the same source again only after it failed', () => {
    const media = createMedia()
    const player = new TestPlayer({ media })
    const url = 'http://x/a.mp3'
    player.setSource(url)
    const setSrc = jest.spyOn(media, 'src', 'set')

    player.setSource(url)
    expect(setSrc).not.toHaveBeenCalled()

    Object.defineProperty(media, 'error', { configurable: true, value: { code: 4, message: '' } })
    player.setSource(url)
    expect(setSrc).toHaveBeenCalledWith(url)
  })

  test('setSrc does not overwrite src on a replacement element swapped in during removeAttribute', () => {
    const media = createMedia()
    media.setAttribute('src', 'https://example.com/old.mp3')
    const replacement = createMedia()
    replacement.setAttribute('src', 'https://example.com/replacement.mp3')

    const player = new TestPlayer({ media })
    const origRemoveAttribute = media.removeAttribute.bind(media)
    media.removeAttribute = jest.fn((name: string) => {
      origRemoveAttribute(name)
      player.replaceMedia(replacement)
    })

    player.setSource('https://example.com/stale.mp3')

    expect(replacement.getAttribute('src')).toBe('https://example.com/replacement.mp3')
    player.dispose()
  })

  test('setSrc still sets the new src when setMediaElement reattaches the same element during removeAttribute', () => {
    const media = createMedia()
    media.setAttribute('src', 'https://example.com/first.mp3')

    const player = new TestPlayer({ media })
    const origRemoveAttribute = media.removeAttribute.bind(media)
    media.removeAttribute = jest.fn((name: string) => {
      origRemoveAttribute(name)
      player.replaceMedia(media)
    })

    player.setSource('https://example.com/second.mp3')

    expect(media.getAttribute('src')).toBe('https://example.com/second.mp3')
    player.dispose()
  })

  describe('setSrc without a URL', () => {
    // jsdom has no media loading. In a browser, currentSrc keeps the last source even after load() has unloaded it
    const mockLoadedSource = (media: HTMLMediaElement, url: string) => {
      Object.defineProperty(media, 'currentSrc', { configurable: true, value: url })
      media.src = url
      media.load = jest.fn()
    }

    test('unloads the previous source, which can then be set again', () => {
      const url = 'https://example.com/a.mp3'
      const player = new Player({})
      const media = player.getMediaElement()
      mockLoadedSource(media, url)

      player.setSrc('')
      expect(media.load).toHaveBeenCalledTimes(1)
      expect(player.getSrc()).toBe('')

      player.setSrc(url)
      expect(media.src).toBe(url)
      player.destroy()
    })

    test('still reports the pause when the audio was playing', () => {
      const player = new Player({})
      const media = player.getMediaElement()
      mockLoadedSource(media, 'https://example.com/a.mp3')
      const onPause = jest.fn()
      media.addEventListener('pause', onPause)
      media.dispatchEvent(new Event('play'))

      // A browser queues the 'pause' event of media.pause(), and load() drops it from the queue
      player.setSrc('')
      expect(onPause).toHaveBeenCalledTimes(1)
      expect(player.isPlayingSignal.value).toBe(false)
      player.destroy()
    })

    test('keeps the playback rate and clears the duration', () => {
      const player = new Player({})
      const media = player.getMediaElement()
      mockLoadedSource(media, 'https://example.com/a.mp3')
      Object.defineProperty(media, 'duration', { configurable: true, value: 6 })
      media.dispatchEvent(new Event('durationchange'))
      player.setPlaybackRate(1.5)

      // As in a browser: load() resets the rate, and clears the duration without a 'durationchange' event
      media.load = jest.fn(() => {
        media.playbackRate = media.defaultPlaybackRate
      })
      expect(player.durationSignal.value).toBe(6)
      player.setSrc('')
      expect(media.playbackRate).toBe(1.5)
      expect(player.durationSignal.value).toBe(0)
      player.destroy()
    })

    test('does not unload a media element supplied by the app', () => {
      const media = createMedia()
      mockLoadedSource(media, 'https://example.com/a.mp3')
      const player = new Player({ media })

      player.setSrc('')
      expect(media.load).not.toHaveBeenCalled()
      player.destroy()
    })
  })

  describe('reactive signals', () => {
    test('exposes isPlayingSignal', () => {
      const media = createMedia()
      const player = new Player({ media })
      expect(player.isPlayingSignal).toBeDefined()
      expect(player.isPlayingSignal.value).toBe(false)
    })

    test('exposes currentTimeSignal', () => {
      const media = createMedia()
      const player = new Player({ media })
      expect(player.currentTimeSignal).toBeDefined()
      expect(player.currentTimeSignal.value).toBe(0)
    })

    test('exposes durationSignal', () => {
      const media = createMedia()
      const player = new Player({ media })
      expect(player.durationSignal).toBeDefined()
      expect(typeof player.durationSignal.value).toBe('number')
    })

    test('exposes volumeSignal', () => {
      const media = createMedia()
      const player = new Player({ media })
      expect(player.volumeSignal).toBeDefined()
      expect(typeof player.volumeSignal.value).toBe('number')
    })

    test('exposes mutedSignal', () => {
      const media = createMedia()
      const player = new Player({ media })
      expect(player.mutedSignal).toBeDefined()
      expect(typeof player.mutedSignal.value).toBe('boolean')
    })

    test('exposes playbackRateSignal', () => {
      const media = createMedia()
      const player = new Player({ media })
      expect(player.playbackRateSignal).toBeDefined()
      expect(typeof player.playbackRateSignal.value).toBe('number')
    })

    test('exposes seekingSignal', () => {
      const media = createMedia()
      const player = new Player({ media })
      expect(player.seekingSignal).toBeDefined()
      expect(player.seekingSignal.value).toBe(false)
    })

    test('isPlayingSignal updates on play event', () => {
      const media = createMedia()
      const player = new Player({ media })
      expect(player.isPlayingSignal.value).toBe(false)
      media.dispatchEvent(new Event('play'))
      expect(player.isPlayingSignal.value).toBe(true)
    })

    test('isPlayingSignal updates on pause event', () => {
      const media = createMedia()
      const player = new Player({ media })
      media.dispatchEvent(new Event('play'))
      expect(player.isPlayingSignal.value).toBe(true)
      media.dispatchEvent(new Event('pause'))
      expect(player.isPlayingSignal.value).toBe(false)
    })

    test('isPlayingSignal updates on ended event', () => {
      const media = createMedia()
      const player = new Player({ media })
      media.dispatchEvent(new Event('play'))
      expect(player.isPlayingSignal.value).toBe(true)
      media.dispatchEvent(new Event('ended'))
      expect(player.isPlayingSignal.value).toBe(false)
    })

    test('currentTimeSignal updates on timeupdate event', () => {
      const media = createMedia()
      const player = new Player({ media })
      expect(player.currentTimeSignal.value).toBe(0)
      Object.defineProperty(media, 'currentTime', { configurable: true, value: 5.5, writable: true })
      media.dispatchEvent(new Event('timeupdate'))
      expect(player.currentTimeSignal.value).toBe(5.5)
    })

    test('durationSignal updates on durationchange event', () => {
      const media = createMedia()
      Object.defineProperty(media, 'duration', { configurable: true, value: 120.5, writable: true })
      const player = new Player({ media })
      media.dispatchEvent(new Event('durationchange'))
      expect(player.durationSignal.value).toBe(120.5)
    })

    test('seekingSignal updates on seeking and seeked events', () => {
      const media = createMedia()
      const player = new Player({ media })
      expect(player.seekingSignal.value).toBe(false)
      media.dispatchEvent(new Event('seeking'))
      expect(player.seekingSignal.value).toBe(true)
      media.dispatchEvent(new Event('seeked'))
      expect(player.seekingSignal.value).toBe(false)
    })

    test('volumeSignal and mutedSignal update on volumechange event', () => {
      const media = createMedia()
      const player = new Player({ media })
      Object.defineProperty(media, 'volume', { configurable: true, value: 0.7, writable: true })
      Object.defineProperty(media, 'muted', { configurable: true, value: true, writable: true })
      media.dispatchEvent(new Event('volumechange'))
      expect(player.volumeSignal.value).toBe(0.7)
      expect(player.mutedSignal.value).toBe(true)
    })

    test('playbackRateSignal updates on ratechange event', () => {
      const media = createMedia()
      const player = new Player({ media })
      Object.defineProperty(media, 'playbackRate', { configurable: true, value: 1.5, writable: true })
      media.dispatchEvent(new Event('ratechange'))
      expect(player.playbackRateSignal.value).toBe(1.5)
    })
  })
})

describe('setTime before metadata', () => {
  test('defers the exact requested time instead of NaN when duration is unknown', () => {
    const media = document.createElement('audio')
    // No src: readyState 0, duration NaN -- the pre-metadata state
    expect(Number.isNaN(media.duration)).toBe(true)
    const player = new Player({ media })

    player.setTime(10)

    // Clamping against NaN duration used to poison the deferred seek
    // (Math.min(10, NaN) === NaN), so getCurrentTime() returned NaN and the
    // canplay handler later assigned media.currentTime = NaN (a TypeError).
    expect(player.getCurrentTime()).toBe(10)

    player.destroy()
  })

  test('keeps the requested time while a WebAudioPlayer reports a duration of 0', () => {
    const media = { currentTime: 0, duration: 0, addEventListener: jest.fn(), removeEventListener: jest.fn() }
    const player = new Player({ media: media as unknown as HTMLMediaElement })

    player.setTime(10)

    expect(player.getCurrentTime()).toBe(10)
  })

  test('still clamps against a known finite duration', () => {
    const media = document.createElement('audio')
    Object.defineProperty(media, 'duration', { configurable: true, value: 5 })
    Object.defineProperty(media, 'readyState', { configurable: true, value: 4 })
    const player = new Player({ media })

    player.setTime(10)
    expect(player.getCurrentTime()).toBe(5)

    player.destroy()
  })

  test('keeps a rate chosen on the media itself when it can play again after a seek', () => {
    const media = document.createElement('audio')
    Object.defineProperty(media, 'readyState', { configurable: true, value: 4 })
    const player = new Player({ media, playbackRate: 2 })
    media.dispatchEvent(new Event('ratechange'))

    // The user picks another speed in the native controls, then seeks
    media.playbackRate = 1.5
    media.dispatchEvent(new Event('ratechange'))
    media.dispatchEvent(new Event('canplay'))

    expect(media.playbackRate).toBe(1.5)

    player.destroy()
  })

  test('applies the playback rate again when a new source of the media has reset it', () => {
    const media = document.createElement('audio')
    Object.defineProperty(media, 'readyState', { configurable: true, value: 4 })
    const player = new Player({ media, playbackRate: 2 })
    media.dispatchEvent(new Event('ratechange'))

    // The app sets another src on its own media
    Object.defineProperty(media, 'readyState', { configurable: true, value: 0 })
    media.playbackRate = 1
    media.dispatchEvent(new Event('ratechange'))
    media.dispatchEvent(new Event('canplay'))

    expect(media.playbackRate).toBe(2)

    player.destroy()
  })

  test('applies the playback rate at once to a media that can already play', () => {
    const media = document.createElement('audio')
    Object.defineProperty(media, 'readyState', { configurable: true, value: 4 })
    const player = new Player({ media, playbackRate: 2 })

    expect(media.playbackRate).toBe(2)
    expect(player.playbackRateSignal.value).toBe(2)

    player.destroy()
  })

  test('applies the playback rate at once to a WebAudioPlayer, which may never fire canplay', () => {
    // A WebAudioPlayer has no readyState
    const media = { playbackRate: 1, addEventListener: jest.fn(), removeEventListener: jest.fn() }
    const player = new Player({ media: media as unknown as HTMLMediaElement, playbackRate: 2 })

    expect(media.playbackRate).toBe(2)
    expect(player.playbackRateSignal.value).toBe(2)
  })
})
