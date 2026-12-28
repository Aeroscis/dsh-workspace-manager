/**
 * Client-side "which sessions can be moved" rule, sliced out of client.js.
 *
 * The move dialog lists a workspace's sessions in accounting order but uses
 * the same visibility rules as the official workspace browser: hidden origins
 * (subagent / side), blank new-session placeholders and archived rows are not
 * offered. Missing summaries are skipped rather than rendered as empty rows.
 */
import assert from 'node:assert/strict'
import { loadHelpers } from './client-helpers.mjs'

const { movableSessions, sessionLabel } = loadHelpers(
  '// ---------------------------------------------------- session move helpers',
  '// ----------------------------------------------------------------- icons',
  ['movableSessions', 'sessionLabel'],
)

const workspace = { sessionIds: ['s1', 's2', 's3', 's4', 's5', 's6', 'missing'] }
const byId = {
  s1: { id: 's1', displayTitle: 'First', title: 'First title', blank: false },
  s2: { id: 's2', displayTitle: 'Blank', blank: true },
  s3: { id: 's3', displayTitle: 'Subagent child', origin: 'subagent' },
  s4: { id: 's4', displayTitle: 'Side chat', origin: 'side' },
  s5: { id: 's5', displayTitle: 'Rewind child', origin: 'rewind' },
  s6: { id: 's6', displayTitle: 'Archived one' },
}

const rows = movableSessions(workspace, byId, ['s6'])
assert.deepEqual(Array.from(rows, (row) => row.id), ['s1', 's5'], 'ordinary and rewind rows keep accounting order; hidden rows are dropped')
assert.deepEqual(
  Array.from(movableSessions(workspace, byId, []), (row) => row.id),
  ['s1', 's5', 's6'],
  'an empty archive set keeps the archived row',
)
assert.equal(movableSessions(undefined, byId, []).length, 0)
assert.equal(movableSessions({}, byId, []).length, 0)
assert.equal(movableSessions({ sessionIds: ['s1'] }, undefined, undefined).length, 0, 'missing summaries are skipped')

// Label fallbacks: displayTitle, then durable title, then raw id.
assert.equal(sessionLabel({ id: 's1', displayTitle: 'Shown', title: 'Durable' }), 'Shown')
assert.equal(sessionLabel({ id: 's1', title: 'Durable' }), 'Durable')
assert.equal(sessionLabel({ id: 's1' }), 's1')
assert.equal(sessionLabel(undefined), '')

console.log('move sessions rule: ok')
