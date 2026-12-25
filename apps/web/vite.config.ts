import react from '@vitejs/plugin-react'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import type { Plugin } from 'vite'

/** 把本次构建的全部文件名写进 sw.js。首次打开后即使没点过日历，断网时也能打开。 */
const offline = (): Plugin => ({
  name: 'offline',
  apply: 'build',
  generateBundle: {
    order: 'post',
    handler(_, bundle) {
      const files = ['/', ...Object.keys(bundle).filter((f) => f.startsWith('assets/')).map((f) => '/' + f)]
      const html = bundle['index.html']
      const version = createHash('sha256').update(JSON.stringify([files, html?.type === 'asset' && String(html.source)])).digest('hex').slice(0, 12)
      const source = readFileSync(new URL('./src/sw.js', import.meta.url), 'utf8')
        .replace("'__VERSION__'", JSON.stringify(version)).replace('[/* __FILES__ */]', JSON.stringify(files))
      this.emitFile({ type: 'asset', fileName: 'sw.js', source })
    },
  },
})

const api = process.env.API_URL ?? 'http://127.0.0.1:8000'
export default defineConfig({
  plugins: [react(), offline()],
  server: { host: '127.0.0.1', port: 5173, proxy: Object.fromEntries(['/api', '/mcp', '/.well-known', '/oauth/token', '/oauth/register', '/oauth/revoke'].map((p) => [p, api])) },
})
