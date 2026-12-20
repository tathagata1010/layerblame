// Suggests fixes, and only ones the project's own history shows would have helped.
import { ignoreRules } from './match.js';
import { replay } from './replay.js';

const base = f => f.slice(f.lastIndexOf('/') + 1);

// Things images rarely need. `unless` guards against advice that would break the build.
const SKIP = [
  { add: ['.git'], unless: { files: /^(pyproject\.toml|setup\.(py|cfg)|package\.json|Cargo\.toml|build\.gradle(\.kts)?|pom\.xml|Makefile|build\.rs|\.goreleaser\.ya?ml)$/, text: /setuptools[_-]scm|hatch-vcs|versioneer|poetry-dynamic-versioning|vergen|git[ -](describe|rev-parse|log)|git-commit-id|gitversion|jgitver/i }, run: /\bgit\b/ },
  { add: ['*.md', '**/README.md', '**/CHANGELOG.md', 'docs'], unless: { files: /^(pyproject\.toml|setup\.(py|cfg)|Cargo\.toml|mkdocs\.ya?ml)$/, text: /readme|docs_dir|\.md\b/i }, run: /mkdocs|docusaurus|docs|\.md\b/ },
  { add: ['.github', '.gitlab-ci.yml', '.circleci'] },
  { add: ['**/Dockerfile*', '**/docker-compose*.y*ml', '**/compose*.y*ml', '.dockerignore'] },
  { add: ['.vscode', '.idea', '.editorconfig', '.gitignore', '.gitattributes', 'LICENSE'] }
];

// Dependency installs, and the only files they need to see first.
const INSTALL = [
  [/\bnpm (ci|i|install)\b(?!.*\s(-g|--global)\b)/, 'npm', ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', '.npmrc']],
  [/\byarn(?= install\b|\s*(--\S|&&|$))(?!.*\bglobal\b)/, 'yarn', ['package.json', 'yarn.lock', '.yarnrc', '.yarnrc.yml']],
  [/\bpnpm (i|install|fetch)\b(?!.*\s(-g|--global)\b)/, 'pnpm', ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc']],
  [/\bpip3? install\b.*\s(-r|--requirement)\b/, 'pip', [/^(requirements|constraints).*\.(txt|in)$/]],
  [/\bpoetry install\b/, 'poetry', ['pyproject.toml', 'poetry.lock']],
  [/\buv sync\b/, 'uv', ['pyproject.toml', 'uv.lock']],
  [/\bgo mod download\b/, 'go', ['go.mod', 'go.sum']],
  [/\bbundle install\b/, 'bundler', ['Gemfile', 'Gemfile.lock', /\.gemspec$/]],
  [/\bcomposer install\b/, 'composer', ['composer.json', 'composer.lock']],
  [/\b(dotnet) restore\b/, 'dotnet', [/\.(cs|fs|vb)proj$/, /\.sln$/, 'NuGet.config', 'Directory.Packages.props']]
];
const SYSTEM = /\b(apt-get|apt|apk|dnf|yum|microdnf)\b.*\b(install|add)\b/;
// Commands that can't depend on project files, so a line made only of these is safe to move.
const NEUTRAL = /^(set|apt-get|apt|apk|dnf|yum|microdnf|rm|update-ca-certificates|export|true|corepack (enable|prepare|install)|(npm|pnpm|yarn) (cache|store|config)|(npm|pnpm|yarn)\b.*\s(-g|--global)|pip3? install( --\S+)* (-U |--upgrade )?(pip|uv|poetry|wheel|setuptools)\b)/;
const parts = text => text.replace(/^RUN\s+/, '').replace(/^(--\S+\s+)+/, '').split(/&&|;|\|\|/).map(s => s.trim().replace(/^(\w+=\S*\s+)+/, '')).filter(Boolean);

const runs = r => r.rows.reduce((n, x) => n + (x.step.op === 'RUN' ? x.count : 0), 0);
const withIgnore = (m, lines) => ({ ...m, ignored: ignoreRules(m.ignoreText + '\n' + lines.join('\n')) });

/**
 * advise(model, commits, { read }) -> { now, after, tips }
 * read(name) returns the text of a file at the top of the build context, or ''. It is used to avoid harmful advice.
 */
export function advise(m, commits, { read = () => '', names = [] } = {}) {
  const now = replay(m, commits), tips = [], moved = new Map(), add = [];
  const atLeast = Math.max(2, Math.ceil(commits.length * .03));
  const allRuns = m.steps.filter(s => s.op === 'RUN').map(s => s.text).join('\n');

  // 1. Installs that rerun far more often than their own manifests change.
  for (const row of now.rows) {
    const { step } = row;
    if (step.op !== 'RUN' || !row.count) continue;
    const hit = INSTALL.find(([re]) => re.test(step.text));
    const rest = parts(step.text).filter(p => !NEUTRAL.test(p) && !(hit && hit[0].test(p)));
    const system = !hit && SYSTEM.test(step.text) && !rest.length && !step.sources;
    if (!hit && !system) continue;
    const want = hit ? hit[2] : [], test = f => want.some(w => (typeof w === 'string' ? base(f) === w : w.test(base(f))));
    const alone = replay(m, commits, { moved: new Map([[step, test]]) }).rows.find(x => x.step === step).count;
    if (row.count - alone < atLeast) continue;
    // The step it has to move above: the first one in the same stage that reruns more often than it needs to.
    const first = now.rows.find(x => x.step.stage === step.stage && x.step !== step && x.step.line < step.line && x.count > alone);
    if (!first) continue;
    const mixed = hit && rest.length > 0;                      // it also does other work, which would still rerun
    if (!mixed) moved.set(step, test);
    const hooks = hit && /^(npm|yarn|pnpm)$/.test(hit[1]) && /"(preinstall|postinstall|prepare)"\s*:/.test(read('package.json'));
    tips.push({
      kind: hit ? 'split' : 'lift', line: step.line, above: first.step.line, before: row.count, after: alone, tool: hit?.[1], mixed,
      title: !hit ? `Move line ${step.line} above line ${first.step.line}`
        : mixed ? `Split line ${step.line}: run the ${hit[1]} install on its own above line ${first.step.line}, with only its manifests copied`
          : `Run the ${hit[1]} install above line ${first.step.line}, with only its manifests copied`,
      why: hit
        ? `It ran again in ${row.count} of ${now.total} commits. The files it needs changed in ${alone}.`
        : `"${short(step.text)}" ran again in ${row.count} of ${now.total} commits, but it doesn't read your files.`,
      note: hooks ? 'Your package.json has install scripts. Check they don\'t need other files.' : undefined
    });
  }

  // 2. Files that could be ignored, measured group by group on top of the moves above.
  let best = replay(m, commits, { moved });
  for (const g of SKIP) {
    const reader = g.unless && names.find(n => g.unless.files.test(n) && g.unless.text.test(read(n)));
    if (reader || g.run?.test(allRuns)) {
      const line = g.add[0] === '.git' && now.rows.find(r => r.files.has('.git/'))?.step.line;
      if (line) tips.push({
        kind: 'git', line, title: `Line ${line} copies .git, which changes on every commit`,
        why: `${reader ? reader + ' reads version details from git' : 'A RUN line uses git'}, so ignoring .git would break the build. Passing the version in as a build argument on a late line would avoid this.`
      });
      continue;
    }
    const copiedByName = m.steps.some(s => s.sources?.some(x => x && ignoreRules(g.add.join('\n'))(x)));
    if (copiedByName) continue;
    const next = replay(withIgnore(m, [...add, ...g.add]), commits, { moved });
    if (runs(next) < runs(best) || next.commitsHit < best.commitsHit) { add.push(...g.add); best = next; }
  }
  if (add.length) {
    const without = replay(m, commits, { moved });
    if (runs(without) - runs(best) >= atLeast || without.commitsHit - best.commitsHit >= atLeast) {
      const used = add.filter(p => { const ig = ignoreRules(p); return commits.some(c => c.files.some(f => ig(f) && !m.ignored(f))); });
      tips.push({
        kind: 'ignore', lines: used, before: without.commitsHit, after: best.commitsHit,
        title: 'Add these to .dockerignore', why: `Commits that rebuild anything would drop from ${without.commitsHit} to ${best.commitsHit} of ${now.total}.`
      });
    } else best = without;
  }
  return { now, after: best, tips, runsNow: runs(now), runsAfter: runs(best) };
}

export const short = (s, n = 48) => (s = s.replace(/^RUN (--\S+ )*(set -\w+( -o pipefail)? ?(&&|;) )?/, ''), s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);
