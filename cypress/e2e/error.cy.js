describe('WaveSurfer error handling tests', () => {
  it('should fire error event if provided file url does not exist', () => {
    cy.visit('cypress/e2e/index.html')

    cy.window().its('WaveSurfer').should('exist')

    cy.window().then((win) => {
      return new Promise((resolve) => {
        win.wavesurfer = win.WaveSurfer.create({
          container: '#waveform',
          height: 200,
          waveColor: 'rgb(200, 200, 0)',
          progressColor: 'rgb(100, 100, 0)',
          url: '../../examples/audio/DOES_NOT_EXIST.wav',
        })

        win.wavesurfer.on('error', () => {
          console.log('error event fired')
          resolve()
        })
      })
    })
  })

  it('should reject load() and fire one error event if the file is not audio', () => {
    cy.visit('cypress/e2e/index.html')

    cy.window().its('WaveSurfer').should('exist')

    cy.window().then(async (win) => {
      win.wavesurfer = win.WaveSurfer.create({ container: '#waveform' })
      const onError = cy.stub()
      win.wavesurfer.on('error', onError)

      const error = await win.wavesurfer.load('../../package.json').then(
        () => null,
        (e) => e,
      )

      expect(error).to.be.an.instanceof(win.Error)
      expect(onError).to.have.been.calledOnceWith(error)
      expect(win.wavesurfer.getState().loadPhase.value).to.equal('error')
    })
  })
})
