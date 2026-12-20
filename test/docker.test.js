// Compares layerblame's predictions with what Docker really does.
// Every case commits a change, runs a real `docker build`, and checks which steps Docker served from cache.
// Run with: npm run test:docker (needs a running Docker with BuildKit).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../bin/layerblame.js', import.meta.url));
const BASE = 'busybox:1.36';
const haveDocker = spawnSync('docker', ['info']).status === 0;

const FIRST = `FROM ${BASE} AS build
WORKDIR /app
RUN echo system-packages
COPY package*.json ./
RUN echo install
ARG FLAVOUR=plain
COPY src ./src
RUN cat src/*.txt > out.txt
FROM ${BASE} AS side
COPY docs /docs
RUN echo side
FROM ${BASE}
LABEL version=1
ENV MODE=prod
RUN echo final-setup
COPY --link conf /conf
COPY --from=build /app/out.txt /out.txt
COPY --from=side /docs /docs
RUN echo last
`;
const START = { Dockerfile: FIRST, '.dockerignore': '.git\n*.log\n**/*.tmp\ndocs/private\n', 'package.json': '{}', 'package-lock.json': '{}', 'src/a.txt': 'a', 'src/deep/b.txt': 'b', 'src/run.sh': 'x', 'docs/guide.md': 'g', 'docs/private/p.md': 'p', 'conf/app.ini': 'c', 'README.md': 'r', 'notes.log': 'n' };

const CASES = {
  'nothing changed': () => ({}),
  'a source file changed': () => ({ 'src/a.txt': 'a2' }),
  'a nested source file changed': () => ({ 'src/deep/b.txt': 'b2' }),
  'a lockfile changed': () => ({ 'package-lock.json': '{"v":2}' }),
  'a new file matches the wildcard': () => ({ 'package-extra.json': '{}' }),
  'an uncopied file changed': () => ({ 'README.md': 'r2' }),
  'an ignored file changed': () => ({ 'docs/private/p.md': 'p2', 'src/deep/x.tmp': 't', 'notes.log': 'n2' }),
  'a file behind COPY --link changed': () => ({ 'conf/app.ini': 'c2' }),
  'the side stage changed': () => ({ 'docs/guide.md': 'g2' }),
  'a label changed': () => ({ Dockerfile: FIRST.replace('version=1', 'version=2') }),
  'an ENV value changed': () => ({ Dockerfile: FIRST.replace('MODE=prod', 'MODE=dev') }),
  'an ARG default changed': () => ({ Dockerfile: FIRST.replace('FLAVOUR=plain', 'FLAVOUR=sweet') }),
  'a RUN line changed': () => ({ Dockerfile: FIRST.replace('echo install', 'echo reinstall') }),
  'only the modified time changed': dir => { utimesSync(join(dir, 'src/a.txt'), 1, 1); return {}; },
  'a file became executable': dir => { chmodSync(join(dir, 'src/run.sh'), 0o755); return {}; },
  'a step above COPY --link changed': () => ({ Dockerfile: FIRST.replace('final-setup', 'new-setup') })
};

// These start from their own Dockerfile: [files before, files after].
const own = (...lines) => ({ Dockerfile: lines.join('\n') + '\n' });
const OWN = {
  'a bind mount reads a changed folder': [own(`FROM ${BASE}`, 'RUN --mount=type=bind,source=src,target=/s cat /s/a.txt', 'RUN echo after'), { 'src/a.txt': 'changed' }],
  '.git is copied': [{ ...own(`FROM ${BASE}`, 'COPY . /all', 'RUN echo after'), '.dockerignore': '' }, { 'README.md': 'changed' }],
  'a stage builds on another stage': [own(`FROM ${BASE} AS one`, 'COPY src /src', 'FROM one', 'RUN echo child', 'COPY conf /conf'), { 'src/a.txt': 'changed' }],
  'a here-document changed': [own(`FROM ${BASE}`, 'RUN echo first', 'COPY <<EOF /hello', 'hi', 'EOF', 'RUN echo after'), own(`FROM ${BASE}`, 'RUN echo first', 'COPY <<EOF /hello', 'bye', 'EOF', 'RUN echo after')],
  'WORKDIR changed': [own(`FROM ${BASE}`, 'RUN echo first', 'WORKDIR /a', 'COPY conf ./conf', 'RUN echo after'), own(`FROM ${BASE}`, 'RUN echo first', 'WORKDIR /b', 'COPY conf ./conf', 'RUN echo after')],
  'USER changed': [own(`FROM ${BASE}`, 'USER 1000', 'COPY conf /conf', 'RUN echo after'), own(`FROM ${BASE}`, 'USER 1001', 'COPY conf /conf', 'RUN echo after')],
  'COPY --chmod changed': [own(`FROM ${BASE}`, 'RUN echo first', 'COPY --chmod=644 conf /conf', 'RUN echo after'), own(`FROM ${BASE}`, 'RUN echo first', 'COPY --chmod=600 conf /conf', 'RUN echo after')]
};

const write = (dir, files) => { for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); } };
const git = (dir, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: dir, stdio: 'pipe' });

// Runs a build and returns a Map: step -> true if Docker ran it, false if it came from cache.
// This reads each operation, not the usual log. The log merges a COPY --link with the quick "LINK"
// that follows it, so it shows a copy as run again even when the copied files were reused.
function build(dir) {
  const r = spawnSync('docker', ['build', '--progress=rawjson', '-t', 'layerblame-test', '.'], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, DOCKER_BUILDKIT: '1' } });
  assert.equal(r.status, 0, r.stderr);
  const ops = new Map();
  for (const l of r.stderr.split('\n')) {
    if (l.startsWith('{')) for (const v of JSON.parse(l).vertexes || []) ops.set(v.digest, { ...ops.get(v.digest), ...v });
  }
  const out = new Map();
  for (const v of ops.values()) {
    const name = /^\[(?:[\w-]+ )?\s*\d+\/\d+\] (.+)$/.exec(v.name)?.[1].replace(/\s+/g, ' ').trim();
    if (name && !/^(FROM|LINK) /.test(name)) out.set(name, !v.cached);
  }
  return out;
}

const ALL = [...Object.entries(CASES).map(([name, change]) => [name, {}, change]), ...Object.entries(OWN).map(([name, [before, after]]) => [name, before, () => after])];
for (const [name, before, change] of ALL) {
  test('matches Docker when ' + name, { skip: !haveDocker && 'Docker is not running', timeout: 180000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'layerblame-'));
    try {
      const salt = { 'src/salt.txt': dir + Date.now(), 'conf/salt': dir + Date.now(), 'docs/salt.md': dir + Date.now(), 'package-salt.json': JSON.stringify(dir + Date.now()) };
      write(dir, { ...START, ...before, ...salt });                       // unique content, so earlier runs can't help
      git(dir, 'init', '-q'); git(dir, 'config', 'core.fileMode', 'true'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'one');
      build(dir); write(dir, change(dir));
      git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'two', '--allow-empty');
      const real = build(dir);
      const said = JSON.parse(execFileSync('node', [CLI, '--since', 'HEAD~1', '--json'], { cwd: dir, encoding: 'utf8' }));
      // --since uses the merge base, which is HEAD~1 itself here.
      for (const s of said.steps) {
        const key = [...real.keys()].find(k => k === s.step || k.startsWith(s.step + ' ('));   // Docker adds a here-document's text in brackets
        assert.ok(key !== undefined, `Docker did not list "${s.step}". It listed: ${[...real.keys()].join(' | ')}`);
        if (s.rebuilt && !s.certain) continue;                  // depends on another stage's output, so either is right
        assert.equal(s.rebuilt, real.get(key), `line ${s.line} "${s.step}": layerblame said ${s.rebuilt ? 'rebuild' : 'cached'}, Docker did the opposite`);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}
