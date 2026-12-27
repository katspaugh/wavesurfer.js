import EventEmitter from '../event-emitter.js'

interface Events {
  foo: [number]
  bar: []
  [key: string]: unknown[]
}

describe('EventEmitter', () => {
  test('on and emit', () => {
    const emitter = new EventEmitter<Events>()
    const handler = jest.fn()
    emitter.on('foo', handler)
    ;(emitter as any).emit('foo', 42)
    expect(handler).toHaveBeenCalledWith(42)
  })

  test('once', () => {
    const emitter = new EventEmitter<Events>()
    const handler = jest.fn()
    emitter.once('bar', handler)
    ;(emitter as any).emit('bar')
    ;(emitter as any).emit('bar')
    expect(handler).toHaveBeenCalledTimes(1)
  })

  test('un removes a listener added with once', () => {
    const emitter = new EventEmitter<Events>()
    const handler = jest.fn()
    const other = jest.fn()
    emitter.once('bar', handler)
    emitter.once('bar', other)
    emitter.un('bar', handler)
    ;(emitter as any).emit('bar')
    expect(handler).not.toHaveBeenCalled()
    expect(other).toHaveBeenCalledTimes(1)
  })

  test('unAll', () => {
    const emitter = new EventEmitter<Events>()
    const handler = jest.fn()
    emitter.on('foo', handler)
    emitter.unAll()
    ;(emitter as any).emit('foo', 1)
    expect(handler).not.toHaveBeenCalled()
  })
  test('a once listener that subscribes itself again runs once per emit', () => {
    const emitter = new EventEmitter<Events>()
    let calls = 0
    const handler = () => {
      calls++
      // stop after a few calls so that a regression fails instead of hanging
      if (calls < 5) emitter.once('bar', handler)
    }
    emitter.once('bar', handler)
    ;(emitter as any).emit('bar')
    expect(calls).toBe(1)
    ;(emitter as any).emit('bar')
    expect(calls).toBe(2)
  })

  test('a listener added during emit is first called on the next emit', () => {
    const emitter = new EventEmitter<Events>()
    const late = jest.fn()
    emitter.on('foo', () => emitter.on('foo', late))
    ;(emitter as any).emit('foo', 1)
    expect(late).not.toHaveBeenCalled()
    ;(emitter as any).emit('foo', 2)
    expect(late).toHaveBeenCalledTimes(1)
    expect(late).toHaveBeenCalledWith(2)
  })

  test('a listener removed during emit is not called', () => {
    const emitter = new EventEmitter<Events>()
    const second = jest.fn()
    emitter.on('foo', () => emitter.un('foo', second))
    emitter.on('foo', second)
    ;(emitter as any).emit('foo', 1)
    expect(second).not.toHaveBeenCalled()
  })
  test('listeners cleared with unAll during emit are not called', () => {
    const emitter = new EventEmitter<Events>()
    const second = jest.fn()
    emitter.on('foo', () => emitter.unAll())
    emitter.on('foo', second)
    ;(emitter as any).emit('foo', 1)
    expect(second).not.toHaveBeenCalled()
  })
})
