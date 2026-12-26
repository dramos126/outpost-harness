// Settings → Plan limits (docs/modules/ui-settings.md): what the page takes as a limit. The server's
// side is in import-security.test.mjs, and the hold itself in lane-build and walk-job.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { typedLimit, typedRuns } from '../src/ui/settings/plan-limits.js'

test('a limit is a whole number from 1 to 100; a typo is not sent, so it never becomes the default', () => {
  assert.deepEqual(['1', '70', ' 85 %', '100'].map(typedLimit), [1, 70, 85, 100])
  for (const bad of ['', '0', '101', '-5', '70.5', '5o', 'none']) assert.equal(typedLimit(bad), null, bad)
})

test('how many repos at once is a whole number from 1 up', () => {
  assert.deepEqual(['1', ' 3 ', '12'].map(typedRuns), [1, 3, 12])
  for (const bad of ['', '0', '-1', '1.5', 'two']) assert.equal(typedRuns(bad), null, bad)
})
