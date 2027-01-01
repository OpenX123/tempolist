// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest'
import { imageRequest } from '../src/native'
import { send } from '../../storage/src/native'

vi.mock('../../storage/src/native', () => ({ send: vi.fn() }))
const bridge = vi.mocked(send)
const server = 'https://example.invalid/subpath'
const id = 'a'.repeat(64)
afterEach(() => bridge.mockReset())

test('图片使用专用命令，二进制往返时保留类型和字节', async () => {
  const meta = { id, size: 3, type: 'image/heic' }
  bridge.mockResolvedValueOnce(meta).mockResolvedValueOnce({ type: meta.type, data: 'AP+A' }).mockResolvedValueOnce(meta)
  const file = new Blob([new Uint8Array([0, 255, 128])], { type: meta.type })
  expect(await imageRequest(server, 'test', file)).toEqual(meta)
  expect(bridge).toHaveBeenCalledWith('image', { server, token: 'test', mime: meta.type, data: 'AP+A' })
  const download = await imageRequest(server, 'test', id)
  expect(download).toBeInstanceOf(Blob)
  expect(download).toMatchObject({ type: meta.type, size: 3 })
  expect(bridge).toHaveBeenCalledWith('image', { server, token: 'test', digest: id })
  await imageRequest(server, 'test', download as Blob)
  expect(bridge).toHaveBeenLastCalledWith('image', { server, token: 'test', mime: meta.type, data: 'AP+A' })
})

test('拒绝越界编号、不允许的格式和超限内容，保留服务器错误码', async () => {
  for (const input of ['../outside', id.toUpperCase(), new Blob(['x'], { type: 'image/svg+xml' }), new Blob([], { type: 'image/png' })]) {
    await expect(imageRequest(server, 'test', input)).rejects.toMatchObject({ code: 'invalid_image' })
  }
  const large = new Blob(['x'], { type: 'image/png' })
  vi.spyOn(large, 'size', 'get').mockReturnValue(20_000_001)
  await expect(imageRequest(server, 'test', large)).rejects.toMatchObject({ status: 413 })
  expect(bridge).not.toHaveBeenCalled()
  bridge.mockRejectedValueOnce({ status: 404, code: 'image_missing', message: '图片不存在' })
  await expect(imageRequest(server, 'test', id)).rejects.toMatchObject({ status: 404, code: 'image_missing' })
})
