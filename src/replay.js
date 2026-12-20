// Works out which steps a set of changed files would rebuild, and replays that over many commits.
import { parse, neededStages } from './dockerfile.js';
import { ignoreRules, sourceRules } from './match.js';

export function model({ dockerfile, ignore = '', args, target }) {
  const { stages } = parse(dockerfile, { args });
  if (!stages.length) throw new Error('No FROM line found, so this does not look like a Dockerfile.');
  const used = neededStages(stages, target);
  for (const s of used) for (const step of s.steps) step.reads = sourceRules(step);
  return { stages: used, steps: used.flatMap(s => s.steps), ignored: ignoreRules(ignore), ignoreText: ignore };
}

/**
 * rebuilt(model, changed, opts) -> Map(step -> { files, cause, sure })
 *   files - the changed files this step itself reads
 *   cause - the step where the trouble started (itself, an earlier step, or a step in another stage)
 *   sure  - false when it depends on another stage's output: Docker compares the copied files,
 *           so if that stage reruns and produces the same result, this step is still reused
 * opts.sigs   - steps whose own text changed (a Set)
 * opts.moved  - Map(step -> test(path)): treat the step as if it only read these files
 */
export function rebuilt(m, changed, { sigs, bases, moved } = {}) {
  const files = changed.filter(f => !m.ignored(f)), out = new Map(), end = new Map();
  for (const st of m.stages) {
    let dirty = bases?.has(st.index) ? { cause: { line: st.line, op: 'FROM' }, sure: true } : end.get(st.baseStage) || null;
    const base = dirty;
    for (const step of st.steps) {
      const only = moved?.get(step);
      const own = only ? files.filter(only) : step.sources ? files.filter(step.reads) : [];
      const via = step.from.map(i => end.get(i)).find(Boolean);
      const self = (own.length > 0 || sigs?.has(step)) && { cause: step, sure: true };
      const above = only ? base : step.link ? null : dirty;
      const hit = (above?.sure && above) || self || above || (via && { cause: via.cause, sure: false });
      if (hit) out.set(step, { files: own, ...hit });
      if (!only && hit && !dirty?.sure) dirty = hit.sure || !dirty ? hit : dirty;
    }
    end.set(st.index, dirty);
  }
  return out;
}

// commits: [{ id, files }]. Returns one row per step, in Dockerfile order.
export function replay(m, commits, opts) {
  const rows = new Map(m.steps.map(s => [s, { step: s, count: 0, sure: 0, own: 0, files: new Map(), causes: new Map() }]));
  let commitsHit = 0;
  for (const c of commits) {
    const hit = rebuilt(m, c.files, opts);
    if (hit.size) commitsHit++;
    for (const [step, { files, cause, sure }] of hit) {
      const r = rows.get(step);
      r.count++;
      if (sure) r.sure++;
      if (cause !== step) r.causes.set(cause.line, (r.causes.get(cause.line) || 0) + 1);
      if (files.length) r.own++;
      for (const f of new Set(files.map(group))) r.files.set(f, (r.files.get(f) || 0) + 1);
    }
  }
  return { rows: [...rows.values()], commitsHit, total: commits.length };
}

// Folders are more useful than thousands of file names: src/a/b.js counts towards src/.
export const group = f => { const i = f.indexOf('/'); return i < 0 ? f : f.slice(0, i + 1); };

// Compares two versions of a Dockerfile: which steps' own text, settings or base image changed?
export function changedSteps(before, after) {
  const sigs = new Set(), bases = new Set();
  for (const st of after.stages) {
    const old = before.stages.find(o => (st.name ? o.name === st.name : o.index === st.index));
    if (!old || old.sig !== st.sig) { bases.add(st.index); continue; }
    const i = st.steps.findIndex((s, n) => old.steps[n]?.sig !== s.sig);
    if (i >= 0) st.steps.slice(i).forEach((s, n) => { if (old.steps[i + n]?.sig !== s.sig) sigs.add(s); });
  }
  return { sigs, bases };
}

// Reads the output of: git log --first-parent -m --name-only --no-renames --format="commit %H"
export function parseLog(text) {
  const commits = [];
  for (const raw of text.split(/\r?\n/)) {
    const c = /^commit ([0-9a-f]{7,64})/.exec(raw);
    if (c) { commits.push({ id: c[1], files: [] }); continue; }
    if (!raw || !commits.length) continue;
    commits.at(-1).files.push(raw.startsWith('"') ? unquote(raw) : raw);
  }
  return commits;
}
function unquote(s) {                                          // git quotes unusual file names as C strings
  const bytes = [];
  const text = s.slice(1, -1), named = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '\\') { bytes.push(...new TextEncoder().encode(text[i])); continue; }
    const oct = /^[0-7]{3}/.exec(text.slice(i + 1));
    if (oct) { bytes.push(parseInt(oct[0], 8)); i += 3; } else bytes.push(named[text[++i]] ?? text.charCodeAt(i));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}
