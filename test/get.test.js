// vendor/get.sh checks every file against a fixed sha256, so a file taken from a branch breaks the download the day that branch moves.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const script = readFileSync(new URL('../vendor/get.sh', import.meta.url), 'utf8');

test('no download follows a branch that can move', () => {
  const urls = script.match(/https:\/\/raw\.githubusercontent\.com\/[^"\s]+/g);
  expect(urls.length).toBeGreaterThan(0);
  for (const url of urls) expect(url.split('/')[5]).toMatch(/^([0-9a-f]{40}|v\d+\.\d+\.\d+)$/);
});
