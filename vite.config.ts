import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  // 不监视 artifacts/：其中的出包文件、日志和截图可能有上万个，会使首页加载慢几秒
  server: { watch: { ignored: ['**/artifacts/**'] } },
  build: { target: 'es2022' },
  test: { environment: 'node', include: ['src/**/*.test.ts', 'src/**/*.test.tsx'] },
})
