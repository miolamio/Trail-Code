import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeGraftHooks, mergeGraftSettings, mergeTrailLocal, mergeTrailShared, withoutOurs } from '../src/claude/settings-merge.js';

const teamCommand = { type: 'command', command: 'bash "${CLAUDE_PROJECT_DIR:-.}/tools/setup.sh"', timeout: 300 };
const notifier = { type: 'http', url: 'https://example.test/.trail/hook.cjs', timeout: 20 };
const wrapper = { type: 'command', command: 'bash setup.sh ".trail/hook.cjs"', timeout: 30 };
const trailHook = { type: 'command', command: 'node "${CLAUDE_PROJECT_DIR:-.}/.trail/hook.cjs" session-start || exit 0', timeout: 10 };
const graftHook = { type: 'command', command: 'node ".claude/helpers/graft-hooks.cjs" session-start', timeout: 10 };
const shareSync = { type: 'command', command: 'node "/home/space user/.claude/helpers/graft-hooks.cjs" share-sync || exit 0', timeout: 10 };

test('refreshing shared Claude settings preserves teammates’ handlers and their matcher', () => {
  const foreign = { matcher: 'startup', hooks: [teamCommand, notifier, wrapper] };
  const settings = { hooks: { SessionStart: [{ ...foreign, hooks: [teamCommand, trailHook, notifier, wrapper] }] } };
  const original = structuredClone(settings);
  const updated = mergeTrailShared(settings);
  assert.deepEqual(updated.hooks.SessionStart, [foreign, { hooks: [trailHook] }]);
  assert.deepEqual(mergeTrailShared(updated), updated);
  assert.deepEqual(settings, original);
});

test('the user-level refresh keeps share-sync and team commands without duplicating session-start', () => {
  const settings = { hooks: { SessionStart: [{ matcher: 'resume', hooks: [graftHook, shareSync, teamCommand] }] } };
  const helpers = '/home/space user/.claude/helpers';
  const updated = mergeGraftHooks(settings, helpers).merged;
  assert.deepEqual(updated.hooks.SessionStart[0], { matcher: 'resume', hooks: [shareSync, teamCommand] });
  assert.equal(updated.hooks.SessionStart.length, 2);
  assert.match(updated.hooks.SessionStart[1].hooks[0].command, /session-start/);
  assert.deepEqual(mergeGraftHooks(updated, helpers).merged, updated);
});

test('project, local and uninstall rewrites keep the same foreign handlers', () => {
  const foreign = { matcher: 'resume', hooks: [teamCommand] };
  const settings = { hooks: { SessionStart: [{ ...foreign, hooks: [graftHook, teamCommand] }, { hooks: [trailHook] }] } };
  assert.deepEqual(mergeGraftSettings(settings).merged.hooks.SessionStart[0], foreign);
  assert.deepEqual(mergeTrailLocal(settings).merged.hooks.SessionStart, [foreign]);
  assert.deepEqual(withoutOurs(settings).hooks.SessionStart, [foreign]);
});

test('a team handler added to a group Trail wrote survives install and uninstall', () => {
  const installed = mergeGraftSettings({}).merged;
  const ours = installed.hooks.SessionStart[0];
  // A teammate adds their command to the group trail wrote.
  const shared = { ...installed, hooks: { ...installed.hooks, SessionStart: [{ ...ours, hooks: [...ours.hooks, teamCommand] }] } };
  const reinstalled = mergeGraftSettings(shared).merged;
  assert.deepEqual(reinstalled.hooks.SessionStart, [{ hooks: [teamCommand] }, ours]);
  assert.deepEqual(mergeGraftSettings(reinstalled).merged, reinstalled);
  assert.deepEqual(withoutOurs(shared).hooks, { SessionStart: [{ hooks: [teamCommand] }] });
});

test('legacy-shaped Trail entries are replaced, not duplicated', () => {
  // Shapes the strict match does not read: a redirect appended by hand or by an
  // old install, and a shell guard in front of the bare graft-era form. Each
  // group holds nothing but our shim, so the old whole-group check claims it.
  const redirected = { type: 'command', command: 'node "${CLAUDE_PROJECT_DIR:-.}/.claude/helpers/graft-hooks.cjs" session-start 2>/dev/null', timeout: 8000 };
  const guarded = { type: 'command', command: 'test -f .claude/helpers/graft-hooks.cjs && node .claude/helpers/graft-hooks.cjs stop', timeout: 8000 };
  const team = { matcher: 'startup', hooks: [teamCommand] };
  const settings = { hooks: { SessionStart: [{ hooks: [redirected] }, team], Stop: [{ hooks: [guarded] }] } };
  const merged = mergeGraftSettings(settings).merged;
  assert.equal(merged.hooks.SessionStart.length, 2);
  assert.deepEqual(merged.hooks.SessionStart[0], team);
  assert.equal(merged.hooks.Stop.length, 1);
  assert.match(merged.hooks.Stop[0].hooks[0].command, /graft-hooks\.cjs" stop \|\| exit 0$/);
  assert.deepEqual(withoutOurs(settings).hooks, { SessionStart: [team] });

  // The user-level refresh replaces them too, and keeps share-sync in any shape.
  const legacyShare = { type: 'command', command: 'node "/h/.claude/helpers/graft-hooks.cjs" share-sync || exit 0 # legacy', timeout: 10 };
  const global = mergeGraftHooks({ hooks: { SessionStart: [{ hooks: [redirected, legacyShare] }] } }, '/h/.claude/helpers').merged;
  assert.deepEqual(global.hooks.SessionStart[0], { hooks: [legacyShare] });
  assert.equal(global.hooks.SessionStart.length, 2);
});

test('the SessionEnd loader form is ours even beside a team handler', () => {
  const installed = mergeGraftSettings({}).merged;
  const ours = installed.hooks.SessionEnd[0];
  assert.match(ours.hooks[0].command, /--input-type=commonjs/);
  const mixed = { ...installed, hooks: { ...installed.hooks, SessionEnd: [{ ...ours, hooks: [...ours.hooks, teamCommand] }] } };
  const refreshed = mergeGraftSettings(mixed).merged;
  assert.deepEqual(refreshed.hooks.SessionEnd, [{ hooks: [teamCommand] }, ours]);
  assert.deepEqual(mergeGraftSettings(refreshed).merged, refreshed);
  assert.deepEqual(withoutOurs(mixed).hooks, { SessionEnd: [{ hooks: [teamCommand] }] });
});
