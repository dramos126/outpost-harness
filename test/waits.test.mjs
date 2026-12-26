// A wait in the foreground is refused (docs/modules/launchers.md): a Bash call that only passes
// time holds the person's messages until it returns. A chat waited on its own agents in a
// loop of short sleeps the CLI's bare-`sleep` block let through; the first two commands are such
// loops.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WAIT_REFUSAL, onlyWaits, waitDecision } from '../server/launchers/waits.mjs'

test('a loop of short sleeps until a set time is refused', () => {
  assert.equal(onlyWaits('end=$(( $(date +%s) + 570 )); until [ $(date +%s) -ge $end ]; do sleep 10; done; echo "9.5 minutes passed"'), true)
  assert.equal(onlyWaits('end=$(( $(date +%s) + 480 )); until [ $(date +%s) -ge $end ]; do sleep 10; done; echo "8 minutes passed"'), true)
})

test('other shapes of a pure wait are refused', () => {
  for (const cmd of [
    'sleep 45',
    'sleep 2m',
    'echo waiting; sleep 300; echo done',
    'while true; do sleep 60; done',
    'while :; do sleep 30; done',
    'for i in $(seq 1 30); do sleep 10; done',
    'for i in {1..60}; do sleep 5; done',
    'for ((i=0;i<60;i++)); do sleep 5; done',
    'start=$(date +%s)\nwhile [ $(( $(date +%s) - start )) -lt 600 ]; do\n  # still waiting\n  sleep 15\ndone',
    'until [ "$(date +%s)" -ge "$end" ]; do sleep 10; done',
    'until [[ $SECONDS -ge 300 ]]; do sleep 5; done',
  ])
    assert.equal(onlyWaits(cmd), true, cmd)
})

test('a short settle, a wait on something real, and work after a wait all run', () => {
  for (const cmd of [
    'sleep 2',
    'sleep 5 && echo ready',
    'sleep 60 && npm test',
    'sleep 30; git status',
    'until curl -sf localhost:3000; do sleep 1; done',
    'while kill -0 4242; do sleep 5; done',
    'while [ ! -f /tmp/done ]; do sleep 5; done',
    'until [ -s out.log ]; do sleep 2; done',
    'for f in *.log; do sleep 1; done',
    'sleep 600 &',
    'x=$(cat state); until [ $x -ge 3 ]; do sleep 10; done',
    'until [ `date +%s` -ge 99 ]; do sleep 10; done',
    'npm run build',
    '',
  ])
    assert.equal(onlyWaits(cmd), false, cmd)
})

test('the hook answers a deny only for the session’s own foreground Bash wait', () => {
  const wait = 'end=$(( $(date +%s) + 570 )); until [ $(date +%s) -ge $end ]; do sleep 10; done'
  const pre = (extra) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: wait }, ...extra })
  assert.deepEqual(waitDecision(pre()), { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: WAIT_REFUSAL })
  // A subagent's wait holds no message; one sent to the background holds nothing.
  assert.equal(waitDecision(pre({ agent_id: 'a123' })), null)
  assert.equal(waitDecision(pre({ tool_input: { command: wait, run_in_background: true } })), null)
  assert.equal(waitDecision(pre({ hook_event_name: 'PostToolUse' })), null)
  assert.equal(waitDecision(pre({ tool_name: 'Monitor' })), null)
  assert.equal(waitDecision(pre({ tool_input: { command: 'npm test' } })), null)
  assert.match(WAIT_REFUSAL, /End your turn instead; you are woken when your background agents or commands finish/)
})
