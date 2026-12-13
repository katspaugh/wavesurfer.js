describe('Record plugin microphone preview', () => {
  it('uses the sample count and sample rate of the time-domain analyser window', () => {
    cy.visit('cypress/e2e/index.html')
    cy.window().its('RecordPlugin').should('exist')
    cy.window().then(async (win) => {
      const context = new win.AudioContext()
      const stream = context.createMediaStreamDestination().stream
      const ws = win.WaveSurfer.create({ container: '#waveform' })
      const plugin = ws.registerPlugin(win.RecordPlugin.create())
      const ready = new Promise((resolve) => ws.once('ready', resolve))
      const mic = plugin.renderMicStream(stream)
      try {
        await ready
        const preview = ws.getDecodedData()
        const frameSize = context.createAnalyser().fftSize
        expect(preview.length).to.equal(frameSize)
        expect(preview.duration).to.equal(frameSize / context.sampleRate)
      } finally {
        mic.onDestroy()
        ws.destroy()
        stream.getTracks().forEach((track) => track.stop())
        await context.close()
      }
    })
  })
})
