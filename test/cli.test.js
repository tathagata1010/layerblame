// Runs the real command in a throwaway git repository.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url)), CLI = join(ROOT, 'bin/layerblame.js');
const env = { ...process.env, NO_COLOR: '1' }; delete env.FORCE_COLOR;
const dir = mkdtempSync(join(tmpdir(), 'layerblame-cli-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: 'pipe' });
const run = (...a) => { const r = spawnSync('node', [CLI, ...a], { cwd: dir, encoding: 'utf8', env }); return { code: r.status, out: r.stdout, err: r.stderr }; };
const put = (f, t) => writeFileSync(join(dir, f), t);

git('init', '-q'); mkdirSync(join(dir, 'src'));
put('Dockerfile', 'FROM node\nCOPY . .\nRUN npm ci\nRUN npm run build\n'); put('.dockerignore', '.git\n'); put('package.json', '{}');
for (let i = 0; i < 10; i++) { put('src/a file é.js', 'v' + i); git('add', '-A'); git('commit', '-qm', 'c' + i); }

test('replays history and suggests the fix', () => {
  const { code, out } = run();
  assert.equal(code, 0);
  assert.match(out, /last 10 commits/); assert.match(out, /3 {2}RUN npm ci .*100%  because of line 2/);
  assert.match(out, /Run the npm install above line 2/); assert.match(out, /20 RUN steps become 11/);
});
test('--json and -n', () => {
  const r = JSON.parse(run('--json', '-n', '4').out);
  assert.deepEqual([r.commits, r.steps.length, r.steps[1].rebuilt, r.steps[0].files['src/']], [4, 3, 4, 4]);
});
test('--since sees uncommitted and untracked files', () => {
  assert.match(run('--since', 'HEAD').out, /Every step stays cached/);
  put('new.txt', 'x');
  const { out } = run('--since', 'HEAD'); rmSync(join(dir, 'new.txt'));
  assert.match(out, /COPY \. \. +rebuild +new\.txt/); assert.match(out, /3 of 3 steps rebuild/);
});
test('--since works when the folder is reached through a link or another name', () => {
  const link = dir + '-link';
  symlinkSync(dir, link, 'junction');
  try {
    const r = spawnSync('node', [CLI, '--since', 'HEAD', link], { cwd: tmpdir(), encoding: 'utf8', env });
    assert.match(r.stdout, /Every step stays cached/, r.stdout + r.stderr);
  } finally { unlinkSync(link); }
});
test('--max sets the exit code', () => { assert.equal(run('--max', '50').code, 1); assert.equal(run('--max', '100').code, 0); });
test('mistakes get a clear message and exit code 2', () => {
  for (const [args, want] of [[['-n', '0'], /whole number above 0/], [['--since', 'nope'], /Can't find "nope"/], [['--since', '--all'], /layerblame: /], [['missing'], /doesn't exist/], [['src'], /No Dockerfile/], [['--wrong'], /Unknown option/], [['--target', 'x'], /no stage called "x"/]]) {
    const r = run(...args);
    assert.equal(r.code, 2, args.join(' ')); assert.match(r.err, want); assert.doesNotMatch(r.err, /\n\s+at /);
  }
});
test('--version matches package.json, and --help lists every option', () => {
  assert.equal(run('--version').out.trim(), JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version);
  for (const o of ['--file', '--commits', '--since', '--target', '--build-arg', '--max', '--json']) assert.ok(run('--help').out.includes(o), o);
});
test('published files use Unix line endings, or the command fails on Mac and Linux', () => {
  for (const d of ['bin', 'src']) for (const f of readdirSync(join(ROOT, d))) assert.ok(!readFileSync(join(ROOT, d, f), 'utf8').includes('\r'), d + '/' + f);
});
