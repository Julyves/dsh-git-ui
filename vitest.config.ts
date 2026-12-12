import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.spec.ts', 'tests/**/*.spec.tsx'],
    environment: 'node',
    // 组件测试按文件**逐个**选择 jsdom：在文件头写
    // `// @vitest-environment jsdom` 这条 pragma 即可。
  },
})
