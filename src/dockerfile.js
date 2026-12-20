// Reads a Dockerfile into stages and steps, following BuildKit's rules.

// Splits a string into words, honouring quotes.
export function words(s) {
  const out = [];
  let cur = '', quote = '', open = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === quote) quote = ''; else cur += c; } 
    else if (c === '"' || c === "'") { quote = c; open = true; } 
    else if (/\s/.test(c)) { if (cur || open) out.push(cur); cur = ''; open = false; } 
    else cur += c;
  }
  if (cur || open) out.push(cur);
  return out;
}

// Replaces $NAME, ${NAME}, ${NAME:-word} and ${NAME:+word}.
export function expand(s, vars) {
  return s.replace(/\\\$|\$(\w+)|\$\{(\w+)(?::([-+])([^}]*))?\}/g, (all, a, b, op, word) => {
    if (all === '\\$') return '$';
    const v = vars[a || b];
    if (op === '-') return v || word;
    if (op === '+') return v ? word : '';
    return v ?? '';
  });
}

// Joins continued lines and here-documents into single instructions.
function instructions(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/), out = [];
  let esc = '\\', i = 0;
  for (; i < lines.length; i++) {                              // parser directives come first
    const d = /^\s*#\s*(\w+)\s*=\s*(\S+)\s*$/.exec(lines[i]);
    if (!d) break;
    if (d[1].toLowerCase() === 'escape') esc = d[2];
  }
  for (i = 0; i < lines.length; i++) {
    if (/^\s*(#|$)/.test(lines[i])) continue;
    const line = i + 1;
    let body = '';
    for (; i < lines.length; i++) {
      if (body && /^\s*(#|$)/.test(lines[i])) continue;        // comments and blanks inside a continued line
      const t = lines[i].trimEnd();
      if (t.endsWith(esc)) { body += t.slice(0, -1) + ' '; continue; }
      body += lines[i];
      break;
    }
    const m = /^\s*(\w+)\s*([\s\S]*)$/.exec(body);
    if (!m) continue;
    const op = m[1].toUpperCase(), ins = { op, line, rest: m[2].trim(), heredoc: '' };
    if (op === 'RUN' || op === 'COPY' || op === 'ADD') {
      for (const h of ins.rest.matchAll(/(?<!<)<<(-?)(["']?)([A-Za-z_][\w.]*)\2/g)) {
        for (i++; i < lines.length; i++) {
          if ((h[1] ? lines[i].replace(/^\t+/, '') : lines[i]) === h[3]) break;
          ins.heredoc += lines[i] + '\n';
        }
      }
    }
    out.push(ins);
  }
  return out;
}

function takeFlags(rest) {
  const flags = [];
  let m;
  while ((m = /^--([\w-]+)(?:=("[^"]*"|\S*))?\s*/.exec(rest))) {
    flags.push([m[1], (m[2] ?? 'true').replace(/^"|"$/g, '')]);
    rest = rest.slice(m[0].length);
  }
  return [flags, rest];
}
const flag = (flags, name) => flags.find(f => f[0] === name)?.[1];
const isRemote = s => /^(https?|ftp):\/\//i.test(s) || /^git@/.test(s) || /^git:\/\//.test(s);

export const cleanPath = p => {
  const out = [];
  for (const part of p.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop(); else out.push(part);
  }
  return out.join('/');
};

/**
 * parse(text, { args }) -> { stages }
 * Each stage: { index, name, base, baseStage, steps }.
 * Each step:  { op, line, text, sources, exclude, link, from, sig, stage }
 *   sources - paths read from the build context (null when it reads none)
 *   from    - indexes of earlier stages it reads
 *   sig     - everything except files that decides whether the step can be reused
 */
export function parse(text, { args = {} } = {}) {
  const stages = [], globals = {};
  let st = null, vars = {}, argNames = new Set(), user = '', dir = '/', shell = '';
  const stageOf = ref => {
    if (ref === undefined) return -1;
    const byName = stages.findIndex(s => s.name && s.name === ref.toLowerCase());
    return byName >= 0 ? byName : /^\d+$/.test(ref) && +ref < stages.length ? +ref : -1;
  };
  for (const ins of instructions(text)) {
    const { op, line } = ins;
    if (op === 'ARG') {
      for (const w of words(ins.rest)) {
        const eq = w.indexOf('='), name = eq < 0 ? w : w.slice(0, eq);
        const scope = st ? vars : globals;
        const given = args[name] ?? (eq < 0 ? (st ? globals[name] : undefined) : expand(w.slice(eq + 1), scope));
        if (!st) { if (given !== undefined) globals[name] = given; } 
        else if (argNames.has(name) || !(name in vars)) { if (given !== undefined) vars[name] = given; argNames.add(name); }
      }
      continue;
    }
    if (op === 'FROM') {
      const [flags, rest] = takeFlags(ins.rest), w = words(expand(rest, globals));
      const name = /^as$/i.test(w[1] || '') ? w[2].toLowerCase() : '';
      const baseStage = stageOf(w[0]), parent = stages[baseStage];
      st = { index: stages.length, name, base: w[0], baseStage, line, steps: [] };
      vars = parent ? { ...parent.env } : {}; argNames = new Set();
      user = parent?.user || ''; dir = parent?.dir || '/'; shell = parent?.shell || '';
      st.sig = 'FROM ' + (flag(flags, 'platform') || '') + ' ' + w[0];
      stages.push(st);
      continue;
    }
    if (!st) continue;
    const step = { op, line, text: (op + ' ' + ins.rest).replace(/\s+/g, ' ').trim(), sources: null, exclude: [], link: false, from: [], stage: st.index };
    const [flags, rest] = takeFlags(ins.rest);
    if (op === 'ENV') {
      const before = { ...vars }, w = words(ins.rest);
      if (w[0]?.includes('=')) for (const p of w) { const i = p.indexOf('='); vars[p.slice(0, i)] = expand(p.slice(i + 1), before); argNames.delete(p.slice(0, i)); } 
      else { vars[w[0]] = expand(ins.rest.replace(/^\S+\s+/, ''), before); argNames.delete(w[0]); }
    } else if (op === 'USER') user = expand(ins.rest, vars);
    else if (op === 'SHELL') shell = ins.rest;
    else if (op === 'WORKDIR') {
      const to = expand(words(ins.rest).join(' '), vars);
      dir = to.startsWith('/') ? to : dir.replace(/\/$/, '') + '/' + to;
      step.sig = 'WORKDIR ' + dir; st.steps.push(step);
    } else if (op === 'RUN') {
      const env = Object.entries(vars).sort().map(e => e.join('=')).join('\n');
      step.sig = [ins.rest, ins.heredoc, env, user, dir, shell].join('\0');
      for (const [k, v] of flags) {
        if (k !== 'mount') continue;
        const o = Object.fromEntries(expand(v, vars).split(',').map(p => { const i = p.indexOf('='); return i < 0 ? [p, ''] : [p.slice(0, i), p.slice(i + 1)]; }));
        if (o.type && o.type !== 'bind' && !o.from) continue;
        const ref = stageOf(o.from);
        if (ref >= 0) step.from.push(ref);
        else if (!o.from) (step.sources ||= []).push(cleanPath(o.source ?? o.src ?? '.'));
      }
      st.steps.push(step);
    } else if (op === 'COPY' || op === 'ADD') {
      const full = expand(rest, vars);
      let w;
      try { w = full.startsWith('[') ? JSON.parse(full) : words(full); } catch { w = words(full); }
      const src = w.slice(0, -1).filter(s => !s.startsWith('<<') && !isRemote(s));
      const from = flag(flags, 'from');
      step.link = flags.some(f => f[0] === 'link' && f[1] !== 'false');
      step.exclude = flags.filter(f => f[0] === 'exclude').map(f => expand(f[1], vars));
      step.sig = [op, JSON.stringify(flags.map(f => [f[0], expand(f[1], vars)])), w.join('\0'), ins.heredoc, w.at(-1)?.startsWith('/') ? '' : dir].join('\0');
      if (from !== undefined) { const ref = stageOf(expand(from, vars)); if (ref >= 0) step.from.push(ref); } 
      else if (src.length) step.sources = src.map(s => (/^[./\\]*$/.test(s) ? '' : cleanPath(s)));
      st.steps.push(step);
    }
    st.env = Object.fromEntries(Object.entries(vars).filter(([k]) => !argNames.has(k)));
    st.user = user; st.dir = dir; st.shell = shell;
  }
  return { stages };
}

// Only the stages the target needs are built.
export function neededStages(stages, target) {
  const goal = target === undefined ? stages.length - 1 : stages.findIndex(s => s.name === String(target).toLowerCase() || String(s.index) === String(target));
  if (goal < 0) throw new Error(`There is no stage called "${target}" in this Dockerfile.`);
  const need = new Set(), visit = i => {
    if (i < 0 || need.has(i)) return;
    need.add(i); visit(stages[i].baseStage);
    for (const s of stages[i].steps) s.from.forEach(visit);
  };
  visit(goal);
  return stages.filter(s => need.has(s.index));
}
