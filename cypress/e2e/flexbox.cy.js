describe('Waveform sizing', () => {
  beforeEach(() => {
    cy.visit('cypress/e2e/index.html')
    cy.window().its('WaveSurfer').should('exist')
  })

  it('keeps a zoomed waveform scrollable next to a fixed-width item in a flex row', () => {
    cy.window().then(async (win) => {
      const row = win.document.querySelector('#waveform')
      row.style.display = 'flex'
      row.innerHTML = '<div style="flex: 1"></div><div style="width: 80px; flex: none"></div>'

      const wavesurfer = win.WaveSurfer.create({
        container: row.firstElementChild,
        peaks: [new Float32Array(10000).fill(0.5)],
        duration: 10,
        minPxPerSec: 400,
      })
      await new Promise((resolve) => wavesurfer.once('ready', resolve))

      expect(wavesurfer.getWidth()).to.equal(520)
      expect(wavesurfer.getWrapper().clientWidth).to.equal(4000)
      wavesurfer.setScroll(100)
      expect(wavesurfer.getScroll()).to.equal(100)

      const resized = new Promise((resolve) => wavesurfer.once('resize', resolve))
      row.style.width = '380px'
      await resized
      expect(wavesurfer.getWidth()).to.equal(300)

      const collapsed = new Promise((resolve) => wavesurfer.once('resize', resolve))
      row.style.width = '81px'
      await collapsed
      expect(wavesurfer.getWidth()).to.equal(1)
      expect(row.scrollWidth).to.equal(81)

      const expanded = new Promise((resolve) => wavesurfer.once('resize', resolve))
      row.style.width = '600px'
      await expanded
      expect(wavesurfer.getWidth()).to.equal(520)

      wavesurfer.setOptions({ fillParent: false })
      expect(wavesurfer.getWidth()).to.equal(4000)
    })
  })

  it('preserves the intrinsic width of a flex item without flex-grow', () => {
    cy.window().then(async (win) => {
      const row = win.document.querySelector('#waveform')
      row.style.display = 'flex'
      row.innerHTML = '<div></div><div style="width: 80px; flex: none"></div>'

      const wavesurfer = win.WaveSurfer.create({
        container: row.firstElementChild,
        peaks: [new Float32Array(10000).fill(0.5)],
        duration: 10,
        minPxPerSec: 400,
      })
      await new Promise((resolve) => wavesurfer.once('ready', resolve))

      expect(wavesurfer.getWidth()).to.equal(4000)
      wavesurfer.zoom(200)
      expect(wavesurfer.getWidth()).to.equal(2000)
    })
  })

  it('preserves the intrinsic width of a growing item in a centered flex column', () => {
    cy.window().then(async (win) => {
      const column = win.document.querySelector('#waveform')
      column.style.cssText = 'display: flex; flex-direction: column; align-items: center; width: 600px'
      column.innerHTML = '<div style="flex: 1"></div>'
      const wavesurfer = win.WaveSurfer.create({
        container: column.firstElementChild,
        peaks: [new Float32Array(10000).fill(0.5)],
        duration: 10,
        minPxPerSec: 400,
      })
      await new Promise((resolve) => wavesurfer.once('ready', resolve))

      expect(wavesurfer.getWidth()).to.equal(4000)
    })
  })

  it('preserves the intrinsic width of an inline block when zooming', () => {
    cy.window().then(async (win) => {
      const container = win.document.querySelector('#waveform')
      container.style.cssText = 'display: inline-block'
      container.innerHTML = '<div style="width: 100px"></div>'
      const wavesurfer = win.WaveSurfer.create({
        container,
        peaks: [new Float32Array(10000).fill(0.5)],
        duration: 10,
        minPxPerSec: 400,
      })
      await new Promise((resolve) => wavesurfer.once('ready', resolve))

      expect(wavesurfer.getWidth()).to.equal(4000)
      wavesurfer.zoom(200)
      cy.wrap(wavesurfer).invoke('getWidth').should('equal', 2000)
    })
  })
})
