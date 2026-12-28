import Fetcher from '../fetcher.js'
import { TextEncoder } from 'util'
import { Blob as NodeBlob } from 'buffer'

describe('Fetcher', () => {
  test('fetchBlob returns blob and reports progress', async () => {
    const data = 'hello'
    const reader = {
      read: jest
        .fn()
        .mockResolvedValueOnce({ done: false, value: new TextEncoder().encode(data) })
        .mockResolvedValueOnce({ done: true, value: undefined }),
    }
    const response = {
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'Content-Length': data.length.toString() }),
      body: { getReader: () => reader },
      clone() {
        return this
      },
      blob: async () => new NodeBlob([data]),
    } as unknown as Response

    global.fetch = jest.fn().mockResolvedValue(response)

    const progress = jest.fn()
    const blob = await Fetcher.fetchBlob('url', progress)
    expect(await blob.text()).toBe(data)

    // wait for watchProgress to process
    await new Promise(process.nextTick)
    expect(progress).toHaveBeenCalledWith(100)
  })

  test('fetchBlob does not report more than 100% when the response is compressed', async () => {
    // Content-Length is the compressed size, while the reader gets the decompressed bytes
    const reader = {
      read: jest
        .fn()
        .mockResolvedValueOnce({ done: false, value: new Uint8Array(50) })
        .mockResolvedValueOnce({ done: false, value: new Uint8Array(100) })
        .mockResolvedValueOnce({ done: true, value: undefined }),
    }
    const response = {
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'Content-Length': '100', 'Content-Encoding': 'gzip' }),
      body: { getReader: () => reader },
      clone() {
        return this
      },
      blob: async () => new NodeBlob([new Uint8Array(150)]),
    } as unknown as Response

    global.fetch = jest.fn().mockResolvedValue(response)

    const progress = jest.fn()
    await Fetcher.fetchBlob('url', progress)

    // wait for watchProgress to process
    await new Promise((resolve) => setTimeout(resolve))
    expect(progress.mock.calls).toEqual([[50], [100]])
  })

  test('fetchBlob falls back to arrayBuffer when blob() fails', async () => {
    const data = new TextEncoder().encode('hello')
    const response = {
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'Content-Type': 'video/mp4' }),
      body: null,
      clone() {
        return this
      },
      blob: async () => {
        throw new TypeError('Failed to fetch')
      },
      arrayBuffer: async () => data.buffer,
    } as unknown as Response

    global.fetch = jest.fn().mockResolvedValue(response)

    const blob = await Fetcher.fetchBlob('url', jest.fn())
    expect(blob.size).toBe(5)
    expect(blob.type).toBe('video/mp4')
  })

  test.each(['before', 'after'])(
    'fetchBlob leaves no unhandled rejection when aborted %s progress tracking starts',
    async (when) => {
      const abortError = new DOMException('The operation was aborted.', 'AbortError')
      const controller = new AbortController()
      // The abort puts the stream into an error state, so read() and cancel() both reject
      const reader = {
        read: jest.fn().mockRejectedValue(abortError),
        cancel: jest.fn().mockRejectedValue(abortError),
      }
      const response = {
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        body: { getReader: () => reader },
        clone() {
          return this
        },
        blob: async () => {
          controller.abort()
          throw abortError
        },
      } as unknown as Response

      global.fetch = jest.fn().mockResolvedValue(response)
      if (when === 'before') controller.abort()

      await expect(Fetcher.fetchBlob('url', jest.fn(), { signal: controller.signal })).rejects.toBe(abortError)
      expect(reader.cancel).toHaveBeenCalledTimes(1)

      // Jest fails the test if a rejection is still unhandled by now
      await new Promise((resolve) => setTimeout(resolve))
    },
  )
})
