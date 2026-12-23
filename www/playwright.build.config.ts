import { defineConfig, devices } from '@playwright/test'
import { BUILD_SPECS } from './playwright.config'

/**
 * Playwright config for tests that need a production build, served by `vite preview`: bundle sizes (the real shipped
 * chunking, minification and gzip, not dev-server transforms), and the reload when a lazy chunk fails to load (Vite
 * fires `vite:preloadError` only in builds).
 *
 *   pnpm test:build
 *
 * Locally it builds first. CI runs it after its own Build step, so there it only serves `dist/`.
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: BUILD_SPECS,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL: 'http://localhost:4173',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: `${process.env.CI ? '' : 'pnpm build && '}pnpm exec vite preview --port 4173 --strictPort`,
    url: 'http://localhost:4173',
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
})
