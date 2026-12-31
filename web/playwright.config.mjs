import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests-e2e',
  testMatch: '**/*.pw.mjs',
  workers: 1,
  timeout: 60000,
  retries: 0,
  use: {
    baseURL: process.env.QA_BASE_URL || 'http://127.0.0.1:4173',
    headless: true,
    channel: process.env.CI ? undefined : 'chrome',
    serviceWorkers: 'block',
    trace: 'off'
  }
});
