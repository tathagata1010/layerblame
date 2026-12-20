#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { model, parseLog, rebuilt, changedSteps } from '../src/replay.js';
import { advise } from '../src/advice.js';
import { report, branchReport } from '../src/report.js';

const HELP = `layerblame - find out which Dockerfile line keeps breaking your build cache, and why

Usage
  layerblame [context]             replay recent commits against your Dockerfile
  layerblame --since main          show what this branch rebuilds compared with main

Options
  -f, --file <path>         Dockerfile to read (default: <context>/Dockerfile)
  -n, --commits <number>    how many commits to replay (default: 100)
      --since <ref>         compare your working files with a branch, tag or commit
      --target <stage>      build target, as in docker build --target
      --build-arg <k=v>     build argument, can be repeated
      --max <percent>       exit with code 1 if a RUN step reruns more often than this
      --json                print the result as JSON
  -v, --version             show the version
  -h, --help                show this help
`;

class Stop extends Error {}
const stop = m => { throw new Stop(m); };
const git = (cwd, ...a) => execFileSync('git', ['-c', 'core.quotePath=off', ...a], { cwd, encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'] });

function main() {
  let o;
  try {
    o = parseArgs({
      allowPositionals: true,
      options: {
        file: { type: 'string', short: 'f' }, commits: { type: 'string', short: 'n', default: '100' }, since: { type: 'string' }, target: { type: 'string' },
        'build-arg': { type: 'string', multiple: true, default: [] }, max: { type: 'string' }, json: { type: 'boolean' }, version: { type: 'boolean', short: 'v' }, help: { type: 'boolean', short: 'h' }
      }
    });
  } catch (e) { stop(e.message.split('. ')[0] + '. Run layerblame --help to see the options.'); }
  const opt = o.values;
  if (opt.help) return console.log(HELP);
  if (opt.version) return console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);

  const context = resolve(o.positionals[0] || '.');
  if (!existsSync(context)) stop(`The folder ${context} doesn't exist.`);
  const file = resolve(opt.file || join(context, 'Dockerfile'));
  if (!existsSync(file)) stop(`No Dockerfile at ${file}. Use -f to point to it.`);
  const count = Number(opt.commits);
  if (!Number.isInteger(count) || count < 1) stop('--commits needs a whole number above 0.');
  const max = opt.max === undefined ? null : Number(opt.max);
  if (max !== null && !(max >= 0 && max <= 100)) stop('--max needs a percentage from 0 to 100.');
  const args = Object.fromEntries(opt['build-arg'].map(a => { const i = a.indexOf('='); return i < 0 ? [a, process.env[a] ?? ''] : [a.slice(0, i), a.slice(i + 1)]; }));

  let top;
  try { top = resolve(git(context, 'rev-parse', '--show-toplevel').trim()); }
  catch { stop(`${context} isn't inside a git repository. layerblame reads the changes from git history.`); }
  const prefix = git(context, 'rev-parse', '--show-prefix').trim(), atTop = prefix === '';
  const inContext = files => files.filter(f => f.startsWith(prefix)).map(f => f.slice(prefix.length));

  // A Dockerfile can bring its own ignore file, which then replaces the shared one.
  const own = file + '.dockerignore', ignorePath = existsSync(own) ? own : join(context, '.dockerignore');
  const read = p => (existsSync(p) ? readFileSync(p, 'utf8') : '');
  const build = (dockerfile, ignore) => model({ dockerfile, ignore, args, target: opt.target });
  const m = build(read(file), read(ignorePath));
  const name = relative(process.cwd(), file) || basename(file);

  if (opt.since !== undefined) {
    const ref = opt.since;
    let from;
    try { if (ref.startsWith('-')) throw 0; from = git(top, 'merge-base', ref, 'HEAD').trim(); }
    catch { stop(`Can't find "${ref}" in this repository, or it shares no history with your branch.`); }
    const files = inContext([
      ...git(top, 'diff', '--name-only', '--no-renames', '-z', from).split('\0'),
      ...git(top, 'ls-files', '--others', '--exclude-standard', '-z').split('\0')
    ].filter(Boolean));
    const moved = git(top, 'rev-parse', 'HEAD').trim() !== from;
    if (atTop && (moved || files.length)) files.push('.git/');
    // Git says where the file is. Comparing paths here fails when a folder has two names, such as a link or a short Windows name.
    const old = p => { try { return git(top, 'show', from + ':' + git(dirname(p), 'rev-parse', '--show-prefix').trim() + basename(p)); } catch { return ''; } };
    const oldText = old(file);
    const diff = oldText ? changedSteps(build(oldText, old(ignorePath)), m) : { sigs: new Set(m.steps), bases: new Set() };
    const hit = rebuilt(m, files, diff);
    if (opt.json) console.log(JSON.stringify({ since: from, steps: m.steps.map(s => ({ line: s.line, step: s.text, rebuilt: hit.has(s), certain: hit.get(s)?.sure ?? true, because: hit.get(s)?.cause.line ?? null, files: hit.get(s)?.files ?? [] })) }, null, 2));
    else console.log(branchReport({ m, hit, name, ref, diff }));
    return;
  }

  const log = git(top, 'log', '--first-parent', '-m', '--name-only', '--no-renames', '--format=commit %H', '-n', String(count));
  const commits = parseLog(log).map(c => ({ id: c.id, files: inContext(c.files) }));
  if (!commits.length) stop('This repository has no commits yet.');
  if (atTop) for (const c of commits) c.files.push('.git/');   // every commit changes the .git folder
  const names = readdirSync(context);
  const result = advise(m, commits, { names, read: n => read(join(context, n)) });
  const shallow = git(top, 'rev-parse', '--is-shallow-repository').trim() === 'true' && commits.length < count;

  if (opt.json) {
    console.log(JSON.stringify({
      commits: result.now.total, rebuilt: result.now.commitsHit,
      steps: result.now.rows.map(r => ({ line: r.step.line, step: r.step.text, rebuilt: r.count, certain: r.sure, files: Object.fromEntries([...r.files].sort((a, b) => b[1] - a[1])), because: Object.fromEntries(r.causes) })),
      tips: result.tips, runSteps: { now: result.runsNow, after: result.runsAfter }
    }, null, 2));
  } else console.log(report({ result, name, shallow }));
  if (max !== null) {
    const over = result.now.rows.filter(r => r.step.op === 'RUN' && r.count / result.now.total * 100 > max);
    if (over.length) { console.error(`layerblame: ${over.map(r => 'line ' + r.step.line).join(', ')} reran in more than ${max}% of commits.`); process.exitCode = 1; }
  }
}

try { main(); } catch (e) {
  if (!(e instanceof Stop) && process.env.DEBUG) throw e;
  console.error('layerblame: ' + (e.stderr?.trim() || e.message));
  process.exitCode = 2;
}
