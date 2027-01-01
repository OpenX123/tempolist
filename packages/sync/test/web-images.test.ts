import { afterEach, expect, test, vi } from 'vitest'
import { imageRequest } from '../src/api'

const id = 'a'.repeat(64)
const site = 'https://example.test'
afterEach(() => vi.unstubAllGlobals())

test('图片上传不带 Cookie、不跟随跳转，下载保留二进制内容', async () => {
  const ref = { id, type: 'image/png', size: 3 }
  const file = new Blob([new Uint8Array([0, 255, 128])], { type: ref.type })
  const send = vi.fn().mockResolvedValueOnce(Response.json(ref)).mockResolvedValueOnce(new Response(file))
  vi.stubGlobal('fetch', send)
  expect(await imageRequest(site, 'test', file)).toEqual(ref)
  expect(send).toHaveBeenCalledWith(site + '/api/v2/images', expect.objectContaining({ method: 'POST', body: file, redirect: 'error', credentials: 'omit' }))
  const result = await imageRequest(site, 'test', id) as Blob
  expect(await result.arrayBuffer()).toEqual(await file.arrayBuffer())
  expect(result.type).toBe(ref.type)
})

test('图片下载拒绝路径、超限响应和非图片', async () => {
  const send = vi.fn().mockResolvedValueOnce(new Response('x', { headers: { 'content-length': '20000001' } })).mockResolvedValueOnce(new Response('x'))
  vi.stubGlobal('fetch', send)
  await expect(imageRequest(site, 'test', '../x')).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
  await expect(imageRequest(site, 'test', id)).rejects.toMatchObject({ status: 413 })
  await expect(imageRequest(site, 'test', id)).rejects.toMatchObject({ status: 415 })
})

test('图片配额不足时保留可区分的错误', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ detail: { code: 'image_quota' } }, { status: 409 }))
  await expect(imageRequest(site, 'test', new Blob(['abc'], { type: 'image/png' }))).rejects.toMatchObject({ status: 409, code: 'image_quota' })
})

test('图片接口没有错误正文时保留原状态', async () => {
  vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }))
  await expect(imageRequest(site, 'test', id)).rejects.toMatchObject({ status: 404, code: 'image' })
})
