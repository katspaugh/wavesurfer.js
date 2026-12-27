const id = '#waveform'
const scales = ['linear', 'mel', 'log', 'bark', 'erb']

xdescribe('WaveSurfer Spectrogram plugin tests', () => {
  it('should render a spectrogram', () => {
    cy.visit('cypress/e2e/index.html')
    cy.window().then((win) => {
      return new Promise((resolve) => {
        win.wavesurfer = win.WaveSurfer.create({
          container: id,
          height: 200,
          url: '../../examples/audio/demo.wav',
          plugins: [
            win.Spectrogram.create({
              height: 200,
              labels: true,
              scale: 'linear',
            }),
          ],
        })

        win.wavesurfer.once('ready', () => {
          cy.get(id).matchImageSnapshot('spectrogram-basic')
          resolve()
        })
      })
    })
  })

  it('should render a spectrogram without labels', () => {
    cy.visit('cypress/e2e/index.html')
    cy.window().then((win) => {
      return new Promise((resolve) => {
        win.wavesurfer = win.WaveSurfer.create({
          container: id,
          height: 200,
          url: '../../examples/audio/demo.wav',
          plugins: [
            win.Spectrogram.create({
              height: 200,
              labels: false,
              scale: 'linear',
            }),
          ],
        })

        win.wavesurfer.once('ready', () => {
          cy.get(id).matchImageSnapshot('spectrogram-no-labels')
          resolve()
        })
      })
    })
  })

  it('should render a spectrogram when initialised into a hidden div', () => {
    cy.visit('cypress/e2e/index.html')
    cy.window().then((win) => {
      return new Promise((resolve) => {
        // Hide the wavesurfer div and initialise
        win.document.querySelector(id).style.display = 'none'
        win.wavesurfer = win.WaveSurfer.create({
          container: id,
          height: 200,
          plugins: [
            win.Spectrogram.create({
              height: 200,
              labels: true,
              scale: 'linear',
            }),
          ],
        })

        // Load a file and unhide the div
        win.wavesurfer.load('../../examples/audio/demo.wav')
        win.document.querySelector(id).style.display = 'inline-block'

        // Ensure we display the spectrogram successfully
        win.wavesurfer.once('ready', () => {
          cy.get(id).matchImageSnapshot('spectrogram-unhidden')
          resolve()
        })
      })
    })
  })

  scales.forEach((scale) => {
    it(`should display correct frequency labels with 1kHz tone (${scale})`, () => {
      cy.visit('cypress/e2e/index.html')
      cy.window().then((win) => {
        return new Promise((resolve) => {
          win.wavesurfer = win.WaveSurfer.create({
            container: id,
            height: 200,
            url: '../../examples/audio/1khz.mp3',
            plugins: [
              win.Spectrogram.create({
                height: 200,
                labels: true,
                scale: scale,
                frequencyMin: 0,
                frequencyMax: 4000,
                splitChannels: false,
              }),
            ],
          })

          win.wavesurfer.once('ready', () => {
            cy.get(id).matchImageSnapshot(`spectrogram-1khz-${scale}`)
            resolve()
          })
        })
      })
    })
  })
})

describe('WaveSurfer Spectrogram external container', () => {
  it('syncs scrolling without feeding back into waveform auto-scroll', () => {
    cy.visit('cypress/e2e/index.html')
    cy.window().then((win) => {
      return new Promise((resolve, reject) => {
        const spectrogramContainer = win.document.querySelector('#otherWaveform')
        spectrogramContainer.style.width = '600px'

        const spectrogram = win.Spectrogram.create({
          container: spectrogramContainer,
          height: 100,
          useWebWorker: false,
        })
        const ws = win.WaveSurfer.create({
          container: id,
          height: 100,
          minPxPerSec: 200,
          url: '../../examples/audio/demo.wav',
          plugins: [spectrogram],
        })
        win.wavesurfer = ws

        ws.once('error', reject)
        spectrogram.once('ready', () => {
          const extScroll = spectrogramContainer.firstElementChild
          const originalSetScroll = ws.setScroll.bind(ws)
          let externalSetScrollCalls = 0
          let inDriver = false
          ws.setScroll = (px) => {
            if (!inDriver) externalSetScrollCalls++
            return originalSetScroll(px)
          }

          let frame = 0
          let backwardFrames = 0
          let prevScroll = 0

          const step = () => {
            const current = ws.getScroll()
            if (current < prevScroll) backwardFrames++
            prevScroll = current

            if (frame < 100) {
              frame++
              inDriver = true
              ws.setScroll(frame * 4)
              inDriver = false
              win.requestAnimationFrame(step)
            } else {
              win.requestAnimationFrame(() => {
                win.requestAnimationFrame(() => {
                  win.requestAnimationFrame(() => {
                    try {
                      expect(ws.getScroll()).to.equal(400)
                      expect(extScroll.scrollLeft).to.equal(400)
                      expect(backwardFrames).to.equal(0)
                      expect(externalSetScrollCalls).to.equal(0)
                      ws.destroy()
                      resolve()
                    } catch (err) {
                      ws.destroy()
                      reject(err)
                    }
                  })
                })
              })
            }
          }

          win.requestAnimationFrame(step)
        })
      })
    })
  })

  it('does not pull the waveform back when a wider external container clamps scrollLeft', () => {
    cy.visit('cypress/e2e/index.html')
    cy.window().then((win) => {
      return new Promise((resolve, reject) => {
        const waveformContainer = win.document.querySelector(id)
        const spectrogramContainer = win.document.querySelector('#otherWaveform')
        waveformContainer.style.width = '400px'
        spectrogramContainer.style.width = '800px'

        const spectrogram = win.Spectrogram.create({
          container: spectrogramContainer,
          height: 100,
          useWebWorker: false,
        })
        const ws = win.WaveSurfer.create({
          container: id,
          height: 100,
          minPxPerSec: 200,
          url: '../../examples/audio/demo.wav',
          plugins: [spectrogram],
        })
        win.wavesurfer = ws

        ws.once('error', reject)
        spectrogram.once('ready', () => {
          const extScroll = spectrogramContainer.firstElementChild
          const maxWsScroll = ws.getWrapper().offsetWidth - 400
          const maxExtScroll = extScroll.scrollWidth - extScroll.clientWidth

          expect(maxExtScroll).to.be.greaterThan(0)
          ws.setScroll(maxWsScroll)

          win.requestAnimationFrame(() => {
            win.requestAnimationFrame(() => {
              win.requestAnimationFrame(() => {
                try {
                  expect(ws.getScroll()).to.be.closeTo(maxWsScroll, 1)
                  expect(extScroll.scrollLeft).to.be.closeTo(maxExtScroll, 1)

                  extScroll.scrollLeft = 200
                  win.requestAnimationFrame(() => {
                    win.requestAnimationFrame(() => {
                      win.requestAnimationFrame(() => {
                        try {
                          expect(ws.getScroll()).to.be.closeTo(200, 1)
                          ws.destroy()
                          resolve()
                        } catch (err) {
                          ws.destroy()
                          reject(err)
                        }
                      })
                    })
                  })
                } catch (err) {
                  ws.destroy()
                  reject(err)
                }
              })
            })
          })
        })
      })
    })
  })

  it('keeps external spectrogram scroll position across redraws when waveform scroll has not changed', () => {
    cy.visit('cypress/e2e/index.html')
    cy.window().then((win) => {
      return new Promise((resolve, reject) => {
        const waveformContainer = win.document.querySelector(id)
        const spectrogramContainer = win.document.querySelector('#otherWaveform')
        waveformContainer.style.width = '800px'
        spectrogramContainer.style.width = '400px'

        const spectrogram = win.Spectrogram.create({
          container: spectrogramContainer,
          height: 100,
          useWebWorker: false,
        })
        const ws = win.WaveSurfer.create({
          container: id,
          height: 100,
          minPxPerSec: 200,
          url: '../../examples/audio/demo.wav',
          plugins: [spectrogram],
        })
        win.wavesurfer = ws

        ws.once('error', reject)
        spectrogram.once('ready', () => {
          const extScroll = spectrogramContainer.firstElementChild
          const maxWsScroll = ws.getWrapper().offsetWidth - 800
          const targetExtScroll = Math.min(extScroll.scrollWidth - extScroll.clientWidth, maxWsScroll + 200)

          expect(targetExtScroll).to.be.greaterThan(maxWsScroll)
          extScroll.scrollLeft = targetExtScroll

          win.requestAnimationFrame(() => {
            win.requestAnimationFrame(() => {
              ws.setOptions({ height: 90 })
              win.requestAnimationFrame(() => {
                win.requestAnimationFrame(() => {
                  win.requestAnimationFrame(() => {
                    try {
                      expect(ws.getScroll()).to.be.closeTo(maxWsScroll, 1)
                      expect(extScroll.scrollLeft).to.be.closeTo(targetExtScroll, 1)
                      ws.destroy()
                      resolve()
                    } catch (err) {
                      ws.destroy()
                      reject(err)
                    }
                  })
                })
              })
            })
          })
        })
      })
    })
  })

  it('keeps windowed external spectrogram scroll position across redraws when minPxPerSec is 0', () => {
    cy.visit('cypress/e2e/index.html')
    cy.window().then((win) => {
      return new Promise((resolve, reject) => {
        const waveformContainer = win.document.querySelector(id)
        const spectrogramContainer = win.document.querySelector('#otherWaveform')
        waveformContainer.style.width = '600px'
        spectrogramContainer.style.width = '600px'

        const spectrogram = win.Spectrogram.create({
          container: spectrogramContainer,
          height: 100,
          rendering: 'windowed',
          useWebWorker: false,
        })
        const ws = win.WaveSurfer.create({
          container: id,
          height: 100,
          minPxPerSec: 0,
          url: '../../examples/audio/demo.wav',
          plugins: [spectrogram],
        })
        win.wavesurfer = ws

        ws.once('error', reject)
        spectrogram.once('ready', () => {
          const extScroll = spectrogramContainer.firstElementChild
          const maxExtScroll = extScroll.scrollWidth - extScroll.clientWidth
          const targetExtScroll = Math.min(maxExtScroll, 300)

          expect(maxExtScroll).to.be.greaterThan(100)
          expect(ws.getScroll()).to.equal(0)
          extScroll.scrollLeft = targetExtScroll

          win.requestAnimationFrame(() => {
            win.requestAnimationFrame(() => {
              ws.setOptions({ height: 90 })
              win.requestAnimationFrame(() => {
                win.requestAnimationFrame(() => {
                  win.requestAnimationFrame(() => {
                    try {
                      expect(ws.getScroll()).to.equal(0)
                      expect(extScroll.scrollLeft).to.be.closeTo(targetExtScroll, 1)
                      ws.destroy()
                      resolve()
                    } catch (err) {
                      ws.destroy()
                      reject(err)
                    }
                  })
                })
              })
            })
          })
        })
      })
    })
  })
})
