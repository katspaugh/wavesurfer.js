describe('Long waveform rendering', () => {
  beforeEach(() => {
    cy.visit('cypress/e2e/index.html')
    cy.window().its('WaveSurfer').should('exist')
  })

  it('draws the correct peaks when the zoomed waveform exceeds the browser width limit', () => {
    const draw = cy.spy()
    cy.window().then(async (win) => {
      const duration = 3 * 60 * 60
      // Only the last ten seconds have a signal.
      const peaks = new Float32Array(duration * 100).fill(1, -1000)
      const wavesurfer = win.WaveSurfer.create({
        container: '#waveform',
        renderFunction: ([channel]) => draw(channel[0]),
      })

      await wavesurfer.load('', [peaks], duration)
      wavesurfer.zoom(4000)
      wavesurfer.setTime(duration - 5)
    })

    cy.wrap(draw).should('have.been.calledWith', 1)
  })

  it('keeps a zoomed waveform visible without color bleeding behind transparent progress', () => {
    cy.window().then((win) => {
      const wavesurfer = win.WaveSurfer.create({
        container: '#waveform',
        peaks: [new Float32Array(3600000).fill(0.5)],
        duration: 3600,
        height: 100,
        waveColor: 'red',
        progressColor: 'rgba(0, 0, 0, 0.25)',
        hideScrollbar: true,
      })

      const ready = new Promise((resolve) => wavesurfer.once('ready', resolve))
      cy.wrap(ready).then(() => {
        wavesurfer.zoom(4000)
        wavesurfer.setTime(0)
        wavesurfer.setTime(3500)
        wavesurfer.setOptions({ autoScroll: false })

        cy.wrap(wavesurfer).invoke('getScroll').should('be.greaterThan', 13000000)
        cy.get('#waveform').matchImageSnapshot('long-waveform-transparent-progress')
      })
    })
  })

  it('reuses zoomed canvases without tinting them twice on a round trip', () => {
    cy.visit('cypress/e2e/index.html')
    cy.window().its('Colorize').should('exist')
    cy.window().then({ timeout: 10000 }, async (win) => {
      const color = 'rgba(255, 0, 0, 0.5)'
      const ws = win.WaveSurfer.create({
        container: '#waveform',
        width: 128,
        height: 32,
        waveColor: 'blue',
        progressColor: 'rgba(0, 0, 0, 0.5)',
        sampleRate: 8000,
        plugins: [win.Colorize.create({ colors: [color, color] })],
      })
      const samples = win.Float32Array.from({ length: 20 * 8000 }, (_, i) => Math.sin((Math.PI * i) / 10))
      // Wait for the first ResizeObserver redraw before testing canvas identity.
      const resized = new Promise((resolve) => ws.once('resize', resolve))
      await ws.load('', [samples], 20)
      await resized
      const width = ws.getWidth()
      ws.zoom(width)
      const move = (position) =>
        new Promise((resolve) => {
          // Let Colorize process the reattached canvases before comparing pixels.
          ws.once('scroll', () => win.requestAnimationFrame(resolve))
          ws.setScroll(position)
        })
      const canvases = () => Array.from(ws.getWrapper().querySelectorAll('canvas'))
      const tile = (left) => canvases().filter((canvas) => canvas.offsetLeft === left)
      const images = (pair) => pair.map((canvas) => canvas.toDataURL())

      // Scroll until cleanup drops old tiles. The tile entering view was already drawn as a neighbor.
      for (let left = width; left < 18 * width; left += width) {
        const count = canvases().length
        const pair = tile(left)
        const before = images(pair)
        await move(left)
        if (canvases().length >= count) continue

        expect(pair).to.have.length(2)
        expect(tile(left)[0]).to.equal(pair[0])
        expect(tile(left)[1]).to.equal(pair[1])
        expect(images(tile(left))).to.deep.equal(before)

        await move(18 * width)
        await move(left)
        expect(images(tile(left))).to.deep.equal(before)
        ws.destroy()
        return
      }
      throw new Error('Expected the scroll cache to be trimmed')
    })
  })
})
