import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url))
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  // 安装版的存储和同步都在 Rust 里。换掉整个包，网页的 IndexedDB 和同步引擎不会进入产物，也就不可能同时运行两套。
  resolve: {
    alias: [
      { find: /^@tempolist\/storage$/, replacement: at('../../packages/storage/src/native.ts') },
      { find: /^@tempolist\/sync$/, replacement: at('../../packages/sync/src/native.ts') },
    ],
  },
  build: { target: ['safari15', 'chrome105'] },
  server: { host: '127.0.0.1', port: 5174, strictPort: true },
})
