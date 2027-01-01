import { afterEach, expect, test, vi } from 'vitest'
import { createApi, imageRequest } from '../src/api'
import { createApi as nativeApi, imageRequest as nativeImage } from '../src/native'
import { send } from '../../storage/src/native'

vi.mock('../../storage/src/native', () => ({ send: vi.fn() }))
afterEach(() => { vi.unstubAllGlobals(); vi.mocked(send).mockReset() })

test('普通 HTTP 地址在发送登录、同步、图片和原生请求之前拦截', async () => {
  const network = vi.fn(async () => Response.json({}))
  vi.stubGlobal('fetch', network)
  const site = 'http://example.invalid'
  const api = createApi(site, 'test')
  const denied = { code: 'insecure_server' }
  await expect(api.request('POST', '/api/v2/auth/login', {})).rejects.toMatchObject(denied)
  await expect(api.events(new AbortController().signal).next()).rejects.toMatchObject(denied)
  await expect(imageRequest(site, 'test', 'a'.repeat(64))).rejects.toMatchObject(denied)
  await expect(nativeApi(site, 'test').changes(0)).rejects.toMatchObject(denied)
  await expect(nativeImage(site, 'test', 'a'.repeat(64))).rejects.toMatchObject(denied)
  expect(network).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
})

test('HTTPS 及开发回环地址可用，网页请求不跟随重定向', async () => {
  const network = vi.fn(async () => Response.json({}))
  vi.stubGlobal('fetch', network)
  for (const root of ['https://example.invalid', 'http://localhost:5000', 'http://127.0.0.1:8000', 'http://[::1]']) {
    await createApi(root, 'test').changes(0)
    expect(network).toHaveBeenLastCalledWith(root + '/api/v2/changes?after=0', expect.objectContaining({ redirect: 'error', credentials: 'omit' }))
  }
})
