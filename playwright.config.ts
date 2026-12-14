import { defineConfig, devices } from '@playwright/test';

const baseURL = 'http://127.0.0.1:4187/falling-bricks-3d/';
const phones = [
  { name: 'android', device: devices['Pixel 7'], browserName: 'chromium' as const },
  { name: 'iphone', device: devices['iPhone 13'], browserName: 'webkit' as const },
];

export default defineConfig({
  testDir: 'tests/browser',
  workers: 1,
  timeout: 60000,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: { baseURL, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    ...phones.flatMap(({ name, device, browserName }) =>
      ['portrait', 'landscape'].map(orientation => ({
        name: `${name}-${orientation}`,
        use: {
          ...device, browserName,
          viewport: orientation === 'portrait' ? device.viewport : { width: device.viewport.height, height: device.viewport.width },
        },
      })),
    ),
  ],
  webServer: {
    command: 'npm run build && npm run preview -- --host 127.0.0.1 --port 4187 --strictPort',
    url: baseURL,
    reuseExistingServer: false,
  },
});
