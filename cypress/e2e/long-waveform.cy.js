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
})
