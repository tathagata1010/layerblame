// File matching: .dockerignore rules and COPY sources.
import { cleanPath } from './dockerfile.js';

// Go's filepath.Match, plus Docker's ** wildcard.
function toRegex(pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] !== '*') { re += '[^/]*'; continue; }
      i++;
      if (pattern[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
    } else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const end = pattern.indexOf(']', i + 2);
      if (end < 0) re += '\\[';
      else { re += pattern.slice(i, end + 1); i = end; }
    } else if (c === '\\' && i + 1 < pattern.length) re += '\\' + pattern[++i];
    else re += c.replace(/[.+^${}()|\\\]]/g, '\\$&');
  }
  return re;
}

// Returns ignored(path). The last matching line wins, and a match on a folder covers what is inside it.
export function ignoreRules(text = '') {
  const rules = [];
  for (let line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (line.startsWith('#')) continue;
    line = line.trim();
    if (!line) continue;
    const keep = line.startsWith('!');
    const p = cleanPath(keep ? line.slice(1).trim() : line);
    if (p) rules.push({ keep, re: new RegExp('^' + toRegex(p) + '(?:/|$)') });
  }
  return path => {
    let hit = false;
    for (const r of rules) if (hit === r.keep && r.re.test(path)) hit = !r.keep;
    return hit;
  };
}

// Returns reads(path): does this step read that file from the build context?
export function sourceRules(step) {
  if (!step.sources) return () => false;
  const res = step.sources.map(s => (s === '' ? /^/ : new RegExp('^' + toRegex(s) + '(?:/|$)')));
  if (!step.exclude.length) return path => res.some(r => r.test(path));
  const skip = step.sources.map(s => step.exclude.map(e => {
    const base = /[*?[]/.test(s) ? s.split('/').slice(0, -1).join('/') : s;
    return new RegExp('^' + (base ? toRegex(base) + '/' : '') + toRegex(cleanPath(e)) + '(?:/|$)');
  }));
  return path => res.some((r, i) => r.test(path) && !skip[i].some(x => x.test(path)));
}
