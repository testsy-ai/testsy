import { defineConfig } from 'testsy';

export default defineConfig({
  // Where relative URLs in tests point.
  baseURL: 'https://demo.playwright.dev',
  // Dollar cap for the model calls of one test.
  maxCostUsd: 0.5,
});
