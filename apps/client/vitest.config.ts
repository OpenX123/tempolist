// 用网页版的存储和同步用例检验安装版：同一批用例，经 native.ts 调用真实的 Rust 核心。运行前先编译 bridge，见根目录 package.json 的 test:native。
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url))
export default defineConfig({
  root: at('../..'),
  resolve: {
    alias: [
      { find: /^@tempolist\/storage$/, replacement: at('../../packages/storage/src/native.ts') },
      { find: /^@tempolist\/sync$/, replacement: at('../../packages/sync/src/native.ts') },
      { find: /^@tauri-apps\/api\/(core|event)$/, replacement: at('test/native.ts') },
      { find: /^\..*\/idb$/, replacement: at('test/native.ts') },
    ],
  },
  test: { include: ['packages/{storage,sync}/test/*.test.ts', 'apps/client/test/*.test.ts'], environment: 'node' },
})
