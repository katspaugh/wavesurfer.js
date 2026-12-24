const id = '#waveform'

describe('WaveSurfer Envelope plugin tests', () => {
  it('applies the volume at the last point even when it was supplied first', () => {
    cy.visit('cypress/e2e/index.html')
    cy.window().then(async (win) => {
      const envelope = win.Envelope.create({
        points: [
          { time: 8, volume: 1 },
          { time: 2, volume: 0 },
        ],
      })
      const wavesurfer = win.WaveSurfer.create({
        container: id,
        duration: 10,
        peaks: [[0, 1, -1, 0]],
        plugins: [envelope],
      })
      await new Promise((resolve) => wavesurfer.once('ready', resolve))

      wavesurfer.setTime(2)
      expect(wavesurfer.getVolume()).to.equal(0)
      wavesurfer.setTime(8)
      expect(wavesurfer.getVolume()).to.equal(1)
      wavesurfer.destroy()
    })
  })

  it('keeps the envelope line attached to a handle after removing an overlapping point', () => {
    cy.visit('cypress/e2e/index.html')
    cy.window().then(async (win) => {
      const envelope = win.Envelope.create()
      const wavesurfer = win.WaveSurfer.create({
        container: id,
        duration: 10,
        peaks: [[0, 1, -1, 0]],
        plugins: [envelope],
      })
      await new Promise((resolve) => wavesurfer.once('ready', resolve))

      const first = { time: 5, volume: 0.5 }
      const second = { time: 5, volume: 0.5 }
      envelope.addPoint(first)
      envelope.addPoint(second)
      envelope.removePoint(first)

      const svg = wavesurfer.getWrapper().querySelector('[part="envelope"]')
      const handle = svg.querySelector('ellipse')
      const line = svg.querySelector('polyline')
      expect(line.points.numberOfItems).to.equal(3) // two endpoints and the surviving handle
      expect(svg.querySelectorAll('ellipse')).to.have.length(1)
      const bounds = svg.getBoundingClientRect()
      const x = bounds.left + bounds.width / 2
      const y = bounds.top + bounds.height / 2
      const toX = x + bounds.width / 10
      handle.dispatchEvent(new win.PointerEvent('pointerdown', { clientX: x, clientY: y, bubbles: true }))
      win.dispatchEvent(new win.PointerEvent('pointermove', { clientX: toX, clientY: y }))
      win.dispatchEvent(new win.PointerEvent('pointerup', { clientX: toX, clientY: y }))

      expect(second.time).to.be.closeTo(6, 0.02)
      expect(line.points.getItem(1).x).to.equal(handle.cx.baseVal.value)
      envelope.removePoint(second)
      expect(line.points.numberOfItems).to.equal(2)
      expect(svg.querySelectorAll('ellipse')).to.have.length(0)
      wavesurfer.destroy()
    })
  })

  it('should render an envelope', () => {
    cy.visit('cypress/e2e/index.html')
    cy.window().then((win) => {
      return new Promise((resolve) => {
        win.wavesurfer = win.WaveSurfer.create({
          container: id,
          height: 200,
          url: '../../examples/audio/demo.wav',
          plugins: [
            win.Envelope.create({
              volume: 0.8,
              lineColor: 'rgba(255, 0, 0, 0.5)',
              lineWidth: 4,
              dragPointSize: 20,
              dragLine: false,
              dragPointFill: 'rgba(0, 255, 255, 0.8)',
              dragPointStroke: 'rgba(0, 0, 0, 0.5)',

              points: [
                { time: 11.2, volume: 0.5 },
                { time: 15.5, volume: 0.8 },
              ],
            }),
          ],
        })

        win.wavesurfer.once('ready', () => {
          cy.get(id).matchImageSnapshot('envelope-basic')
          resolve()
        })
      })
    })
  })

  it('should render an envelope and add a point', () => {
    cy.visit('cypress/e2e/index.html')
    cy.window().then((win) => {
      return new Promise((resolve) => {
        const envelopePlugin = win.Envelope.create({
          volume: 0.5,
          lineColor: 'rgba(255, 0, 0, 0.5)',
          lineWidth: 10,
          dragPointSize: 12,
          dragLine: true,
          dragPointFill: 'rgba(0, 255, 255, 0.8)',
          dragPointStroke: 'rgba(0, 0, 0, 0.5)',

          points: [
            { time: 12.2, volume: 0.4 },
            { time: 16.5, volume: 0.9 },
          ],
        })

        win.wavesurfer = win.WaveSurfer.create({
          container: id,
          height: 200,
          url: '../../examples/audio/demo.wav',
          plugins: [envelopePlugin],
        })

        envelopePlugin.addPoint({ id: 'new-point', time: 10.1, volume: 0.6 })

        win.wavesurfer.once('ready', () => {
          cy.get(id).matchImageSnapshot('envelope-add-point')
          resolve()
        })
      })
    })
  })
})
