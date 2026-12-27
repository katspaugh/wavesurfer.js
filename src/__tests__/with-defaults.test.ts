import { withDefaults } from '../with-defaults.js'

describe('withDefaults', () => {
  const defaults = { height: 20, color: 'red', interact: true }

  it('uses the defaults for missing and undefined options', () => {
    expect(withDefaults(defaults)).toEqual(defaults)
    expect(withDefaults(defaults, { height: undefined, color: 'blue' })).toEqual({ ...defaults, color: 'blue' })
  })

  it('keeps other falsy options and the options without a default', () => {
    const options = { height: 0, color: '', interact: false, extra: null }
    expect(withDefaults(defaults, options)).toEqual(options)
  })

  it('does not change its arguments', () => {
    const options = { height: undefined }
    expect(withDefaults(defaults, options)).not.toBe(defaults)
    expect(options).toEqual({ height: undefined })
    expect(defaults).toEqual({ height: 20, color: 'red', interact: true })
  })
})
