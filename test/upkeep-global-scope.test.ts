import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { readStamp, reconcileWiring, writeStamp } from '../src/upkeep.js';
import { runUpkeep } from '../src/upkeep-run.js';
import { tmpRepo } from './helpers.js';

test('upkeep in a checkout without an init record keeps machine-wide Claude settings intact', (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'trail-upkeep-scope-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const home = join(fixture, 'home');
  const repo = join(fixture, 'repo');
  const saved = { ...process.env };
  t.after(() => {
    for (const key of ['HOME', 'USERPROFILE', 'TRAIL_HOME', 'GRAFT_NO_TRAIL_SWITCH', 'TRAIL_INVOKED_AS']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, TRAIL_HOME: join(home, '.trail'), GRAFT_NO_TRAIL_SWITCH: '1', TRAIL_INVOKED_AS: 'graft',
  });

  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(repo, '.claude', 'helpers'), { recursive: true });
  const settings = join(home, '.claude', 'settings.json');
  const original = '{"alwaysThinkingEnabled":true}\n';
  writeFileSync(settings, original);
  const shim = join(repo, '.claude', 'helpers', 'graft-hooks.cjs');
  writeFileSync(shim, '// old project shim\n');

  runUpkeep(repo, '1.2.3', { background: false, home });
  assert.equal(readFileSync(settings, 'utf8'), original);
  assert.notEqual(readFileSync(shim, 'utf8'), '// old project shim\n');
  assert.equal(readStamp(repo)?.opts?.global, false);
  assert.ok(existsSync(join(repo, '.claude', 'settings.json')));

  writeStamp(repo, '1.2.3', ['claude'], { global: true });
  runUpkeep(repo, '1.2.4', { background: false, home });
  assert.notEqual(readFileSync(settings, 'utf8'), original, 'an explicit global installation still refreshes');
  assert.equal(JSON.parse(readFileSync(settings, 'utf8')).alwaysThinkingEnabled, true);
});

/* A checkout without a stamp of its own is not always a fresh clone. */

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}

/** A git repo with one commit, set up by an init that included machine-wide wiring. */
function stampedRepo(tag: string): string {
  const repo = tmpRepo(tag);
  git(repo, 'init', '-q');
  writeFileSync(join(repo, '.gitignore'), 'graft/\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  writeStamp(repo, '1.0.0', ['claude'], { global: true });
  return repo;
}

/** Whether a version-change refresh of `repo` would write outside it. */
function refreshScope(repo: string): boolean | undefined {
  let global: boolean | undefined;
  reconcileWiring(repo, '2.0.0', { wired: () => ['claude'], rewrite: (_r, _h, opts) => { global = opts.global; } });
  return global;
}

test('a linked worktree of a set-up repo still refreshes the machine-wide wiring', (t) => {
  const main = stampedRepo('upkeep-wt-main');
  const parent = tmpRepo('upkeep-wt');
  t.after(() => { rmSync(main, { recursive: true, force: true }); rmSync(parent, { recursive: true, force: true }); });
  const wt = join(parent, 'wt');
  git(main, 'worktree', 'add', '-q', wt);
  assert.equal(readStamp(wt), null, 'the worktree has no stamp of its own');
  assert.equal(refreshScope(wt), true);
  assert.equal(readStamp(wt)?.opts?.global, true, 'and records it');

  // A main checkout stamped before the shared copy existed: its own stamp is enough.
  const wt2 = join(parent, 'wt2');
  git(main, 'worktree', 'add', '-q', wt2);
  rmSync(join(main, '.git', 'trail-wiring-stamp.json'));
  assert.equal(refreshScope(wt2), true);
});

test('deleting graft/ does not drop the machine-wide refresh', (t) => {
  const repo = stampedRepo('upkeep-rm-graft');
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  rmSync(join(repo, 'graft'), { recursive: true, force: true });
  assert.equal(readStamp(repo), null);
  assert.equal(refreshScope(repo), true);
  assert.equal(readStamp(repo)?.opts?.global, true);
});

test('a fresh clone with no stamp anywhere keeps its refresh inside the checkout', (t) => {
  const origin = stampedRepo('upkeep-origin');
  const parent = tmpRepo('upkeep-clone');
  t.after(() => { rmSync(origin, { recursive: true, force: true }); rmSync(parent, { recursive: true, force: true }); });
  const clone = join(parent, 'clone');
  git(parent, 'clone', '-q', origin, clone);
  assert.equal(refreshScope(clone), false);
  assert.equal(readStamp(clone)?.opts?.global, false);

  // A plain folder inside a set-up repo is not that repo, and borrows nothing from it.
  const sub = join(origin, 'sub');
  mkdirSync(sub);
  assert.equal(refreshScope(sub), false);
});
