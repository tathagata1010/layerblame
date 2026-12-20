import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/dockerfile.js';
import { ignoreRules, sourceRules } from '../src/match.js';
import { model, rebuilt, replay, changedSteps, parseLog } from '../src/replay.js';
import { advise } from '../src/advice.js';

const steps = (t, o) => parse(t, o).stages.flatMap(s => s.steps);
const lines = (dockerfile, files, o = {}) => [...rebuilt(model({ dockerfile, ...o }), files).keys()].map(s => s.line);

test('joins continued lines, skipping comments inside them', () => {
  const [run, copy] = steps('FROM a\nRUN one && \\\n  # note\n\n  two\nCOPY x y');
  assert.match(run.text, /^RUN one && +two$/);
  assert.deepEqual([run.line, copy.line], [2, 6]);
});
test('supports the escape directive', () => assert.equal(steps('# escape=`\nFROM a\nRUN one `\n two').length, 1));
test('reads here-documents without treating their body as instructions', () => {
  const s = steps('FROM a\nRUN <<EOF\nCOPY not a step\nEOF\nCOPY <<-"X" /etc/x\n\thello\n\tX\nCOPY real /r');
  assert.deepEqual(s.map(x => [x.op, x.sources]), [['RUN', null], ['COPY', null], ['COPY', ['real']]]);
});
test('expands variables in sources', () => {
  assert.deepEqual(steps('ARG D=app\nFROM a\nARG D\nENV E=${D}/src\nCOPY $E ${NONE:-lib}/ /x/').at(-1).sources, ['app/src', 'lib']);
  assert.deepEqual(steps('FROM a\nARG D=app\nCOPY $D /x', { args: { D: 'web' } }).at(-1).sources, ['web']);
});
test('reads JSON form, flags, remote ADD and bind mounts', () => {
  assert.deepEqual(steps('FROM a\nCOPY --chown=1:1 --chmod=755 ["a b", "c", "/x/"]')[0].sources, ['a b', 'c']);
  assert.equal(steps('FROM a\nADD https://example.com/x /x')[0].sources, null);
  assert.deepEqual(steps('FROM a\nRUN --mount=type=bind,source=lib,target=/l --mount=type=cache,target=/c make')[0].sources, ['lib']);
  assert.deepEqual(steps('FROM a\nRUN --mount=target=/src make')[0].sources, ['']);
});

test('.dockerignore: folders, **, order and exceptions', () => {
  const ig = ignoreRules('# comment\n/docs/\n*.log\n**/*.tmp\nsecret?\n!docs/keep.md\n.\n[ab].txt');
  for (const f of ['docs/a/b.md', 'x.log', 'x.tmp', 'a/b/x.tmp', 'secret1', 'a.txt']) assert.ok(ig(f), f);
  for (const f of ['src/docs/a', 'sub/x.log', 'docs/keep.md', 'secret', 'c.txt', 'xlog']) assert.ok(!ig(f), f);
});
test('.dockerignore: ignore everything, then allow', () => {
  const ig = ignoreRules('*\n!src\n!package.json\nsrc/**/*.test.js');
  assert.deepEqual(['src/a.js', 'package.json', 'README.md', 'src/x/a.test.js', 'src/a.test.js'].map(ig), [false, false, true, true, true]);
});
test('COPY sources: wildcards stay inside one folder, folders match everything below', () => {
  const r = t => sourceRules(steps('FROM a\nCOPY ' + t + ' /x/')[0]);
  assert.ok(r('package*.json')('package-lock.json')); assert.ok(!r('package*.json')('web/package.json'));
  assert.ok(r('src/')('src/a/b.js')); assert.ok(!r('src')('src2/a'));
  assert.ok(r('./')('any/thing')); assert.ok(r('a.b')('a.b')); assert.ok(!r('a.b')('aXb'));
  const ex = r('--exclude=*.md --exclude=docs .'); assert.ok(ex('a.js')); assert.ok(!ex('a.md')); assert.ok(!ex('docs/x')); assert.ok(ex('src/a.md'));
});

const NODE = 'FROM node\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci\nCOPY . .\nRUN npm run build';
test('a miss carries to every later step in the stage', () => {
  assert.deepEqual(lines(NODE, ['src/a.js']), [5, 6]);
  assert.deepEqual(lines(NODE, ['package.json']), [3, 4, 5, 6]);
  assert.deepEqual(lines(NODE, ['README.md'], { ignore: '*.md' }), []);
});
test('stages: misses cross COPY --from and FROM, and unused stages are skipped', () => {
  const d = 'FROM a AS build\nCOPY src src\nRUN make\nFROM b AS unused\nCOPY src x\nFROM c\nRUN setup\nCOPY --from=build /out /out\nRUN after';
  assert.deepEqual(lines(d, ['src/a']), [2, 3, 8, 9]);
  assert.deepEqual(lines('FROM a AS one\nCOPY x x\nFROM one\nRUN y', ['x']), [2, 4]);
  assert.deepEqual(lines(d, ['src/a'], { target: 'unused' }), [5]);
  assert.throws(() => model({ dockerfile: d, target: 'nope' }), /no stage called "nope"/);
});
test('COPY --link is not rebuilt by earlier steps', () => assert.deepEqual(lines('FROM a\nCOPY x /x\nCOPY --link y /y\nRUN z', ['x']), [2, 4]));

test('comparing Dockerfiles: settings that reach RUN count, labels do not', () => {
  const diff = (a, b) => { const m = model({ dockerfile: b }); return [...rebuilt(m, [], changedSteps(model({ dockerfile: a }), m)).keys()].map(s => s.line); };
  assert.deepEqual(diff('FROM a\nLABEL v=1\nRUN x', 'FROM a\nLABEL v=2\nRUN x'), []);
  assert.deepEqual(diff('FROM a\nENV v=1\nCOPY c c\nRUN x', 'FROM a\nENV v=2\nCOPY c c\nRUN x'), [4]);
  assert.deepEqual(diff('FROM a\nARG v=1\nRUN x', 'FROM a\nARG v=2\nRUN x'), [3]);
  assert.deepEqual(diff('FROM a:1\nRUN x', 'FROM a:2\nRUN x'), [2]);
  assert.deepEqual(diff('FROM a\nRUN x\nRUN y', 'FROM a\nRUN z\nRUN y'), [2, 3]);
});

test('reads git log output, including quoted names', () => {
  const c = parseLog('commit aaaaaaa\n\na.js\n"caf\\303\\251 \\"x\\".md"\ncommit bbbbbbb\ncommit ccccccc\n\nb\n');
  assert.deepEqual(c.map(x => x.files), [['a.js', 'café "x".md'], [], ['b']]);
});

const history = (n, f) => Array.from({ length: n }, (_, i) => ({ id: String(i), files: f(i) }));
test('advice: an install that runs after COPY . . is measured against its own manifests', () => {
  const m = model({ dockerfile: 'FROM node\nCOPY . .\nRUN npm ci\nRUN npm run build', ignore: '.git' });
  const r = advise(m, history(50, i => (i % 10 ? ['src/a.js'] : ['package.json'])));
  assert.deepEqual([r.tips[0].kind, r.tips[0].before, r.tips[0].after], ['split', 50, 5]);
  assert.deepEqual([r.runsNow, r.runsAfter], [100, 55]);
});
test('advice: system packages are lifted, unless the line runs a copied script', () => {
  const tip = run => advise(model({ dockerfile: 'FROM d\nCOPY src .\n' + run }), history(20, () => ['src/a'])).tips;
  assert.equal(tip('RUN apt-get update && apt-get install -y curl')[0].kind, 'lift');
  assert.deepEqual(tip('RUN ./setup.sh && apt-get install -y curl'), []);
  assert.deepEqual(tip('RUN set -eux && apt-get update && playwright install --with-deps chromium'), []);
});
test('advice: an install mixed with a build claims no saving for the build', () => {
  const r = advise(model({ dockerfile: 'FROM n\nCOPY src package.json ./\nRUN npm ci && npm run build' }), history(20, () => ['src/a']));
  assert.deepEqual([r.tips[0].mixed, r.tips[0].after, r.runsNow, r.runsAfter], [true, 0, 20, 20]);
});
test('a step that reads another stage is marked as uncertain', () => {
  const m = model({ dockerfile: 'FROM a AS b\nCOPY s s\nFROM c\nCOPY --from=b /o /o\nRUN x\nCOPY t t\nRUN y' });
  const sure = f => [...rebuilt(m, f).values()].map(h => h.sure);
  assert.deepEqual(sure(['s']), [true, false, false, false, false]);
  assert.deepEqual(sure(['s', 't']), [true, false, false, true, true]);
});
test('advice: ignores only what the history shows, and nothing the build needs', () => {
  const run = (files, opt) => advise(model({ dockerfile: 'FROM a\nCOPY . .\nRUN make' }), history(40, () => files), opt).tips;
  assert.deepEqual(run(['docs/a.md'])[0].lines, ['docs']);
  assert.deepEqual(run(['src/mail/welcome.md']), []);
  assert.deepEqual(run(['src/a.c']), []);
  assert.deepEqual(run(['.git/'])[0].lines, ['.git']);
  const scm = run(['.git/'], { names: ['pyproject.toml'], read: () => 'requires = ["setuptools_scm"]' });
  assert.deepEqual([scm.length, scm[0].kind], [1, 'git']);
  assert.deepEqual(run(['README.md'], { names: ['pyproject.toml'], read: () => 'readme = "README.md"' }), []);
});
test('advice: a Dockerfile that is already well ordered gets none', () => {
  assert.deepEqual(advise(model({ dockerfile: NODE, ignore: '.git' }), history(50, i => (i % 10 ? ['src/a.js'] : ['package.json']))).tips, []);
});
test('replay counts each step once per commit', () => {
  const r = replay(model({ dockerfile: NODE }), [{ id: '1', files: ['src/a', 'src/b'] }, { id: '2', files: [] }]);
  assert.deepEqual([r.commitsHit, r.total, r.rows.map(x => x.count).join()], [1, 2, '0,0,0,1,1']);
  assert.deepEqual([...r.rows[3].files], [['src/', 1]]);
});
