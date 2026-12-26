import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: { include: ['packages/*/test/**/*.test.{ts,tsx}', 'apps/*/test/**/*.test.{ts,tsx}'], environment: 'node',
    exclude: [...configDefaults.exclude, 'apps/client/**'] }, // 安装版另用 apps/client/vitest.config.ts，需要先编译 Rust
})
