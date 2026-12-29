// Tests outside the two apps: hooks, collectors
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.{mjs,ts}'],
  },
})
