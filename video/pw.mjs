// Playwright for Node, wherever it is installed (NODE_PATH or the global npm root), and a
// browser: Playwright's own Chromium if it has one, otherwise the system's Chrome.
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';

function find() {
  const roots = [process.env.NODE_PATH].filter(Boolean);
  try { roots.push(execSync('npm root -g', { encoding: 'utf8' }).trim()); } catch {}
  for (const r of roots.flatMap((x) => x.split(':'))) {
    try { return createRequire(`${r}/`)('@playwright/test'); } catch {}
  }
  throw new Error('Playwright (@playwright/test) not found; set NODE_PATH');
}
export const { chromium } = find();
export const launch = (opts = {}) => chromium.launch(opts).catch(() => chromium.launch({ channel: 'chrome', ...opts }));
