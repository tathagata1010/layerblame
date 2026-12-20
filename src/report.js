// Terminal output.
const on = process.stdout.isTTY && !process.env.NO_COLOR || process.env.FORCE_COLOR;
const paint = c => s => (on ? `\x1b[${c}m${s}\x1b[0m` : String(s));
const bold = paint(1), dim = paint(2), red = paint(31), yellow = paint(33), green = paint(32);
const heat = p => (p >= 50 ? red : p >= 15 ? yellow : green);
const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s.padEnd(n));
const WIDTH = 46;

// Hides mount flags and shell set-up, so the part that matters is visible.
const show = s => s.replace(/^RUN (--\S+ )*(set -\w+( -o pipefail)? ?(&&|;) )?/, 'RUN ');

const shortList = (files, n = 3) => {
  const all = [...files].sort((a, b) => b[1] - a[1]);
  return all.slice(0, n).map(([f, c]) => `${f} ${c}`).join(', ') + (all.length > n ? `, ${all.length - n} more` : '');
};

export function report({ result, name, shallow }) {
  const { now, tips, runsNow, runsAfter } = result, out = ['', bold(`${name}, replayed over the last ${now.total} commit${now.total > 1 ? 's' : ''}`), ''];
  if (shallow) out.push(yellow('This is a shallow clone, so older commits are missing. Run git fetch --unshallow for the full picture.'), '');
  let stage = -1;
  const many = new Set(now.rows.map(r => r.step.stage)).size > 1;
  for (const r of now.rows) {
    if (many && r.step.stage !== stage) { stage = r.step.stage; out.push(dim(`      stage ${stage}`)); }
    const p = Math.round(r.count / now.total * 100), bar = r.count ? '█'.repeat(Math.max(1, Math.round(p / 10))) : '';
    const cause = [...r.causes].sort((a, b) => b[1] - a[1])[0];
    const why = r.files.size ? shortList(r.files) : cause ? `because of line ${cause[0]}` : '';
    out.push(`${dim(String(r.step.line).padStart(4))}  ${cut(show(r.step.text), WIDTH)} ${heat(p)(bar.padEnd(10))} ${((r.sure < r.count ? '≤' : '') + p + '%').padStart(5)}  ${dim(why)}`);
  }
  out.push('');
  if (now.rows.some(r => r.sure < r.count)) out.push(dim('≤ means at most: the step reads another stage\'s output, and Docker reuses it if that output is identical.'), '');
  if (!tips.length) {
    out.push(now.commitsHit ? 'Nothing obvious to fix. The steps that rerun depend on files that really changed.' : green('No commit in this range would have rebuilt anything.'), '');
    return out.join('\n');
  }
  out.push(bold('What would have helped'));
  tips.forEach((t, i) => {
    out.push(`  ${i + 1}. ${bold(t.title)}`, `     ${t.why}`);
    if (t.lines) out.push(...t.lines.map(l => '       ' + green(l)));
    if (t.note) out.push('     ' + yellow(t.note));
  });
  if (runsAfter < runsNow) out.push('', `Together: ${bold(runsNow)} RUN steps become ${bold(green(runsAfter))} over these ${now.total} commits.`,
    dim('Test the build after each change. Updates to the base image aren\'t counted.'));
  out.push('');
  return out.join('\n');
}

export function branchReport({ m, hit, name, ref, diff }) {
  const out = ['', bold(`${name}, compared with ${ref}`), ''];
  for (const s of m.steps) {
    const h = hit.get(s);
    let why = '';
    if (h) {
      if (h.cause === s) why = diff.sigs.has(s) && !h.files.length ? 'this line or its settings changed' : cutList(h.files);
      else why = h.cause.op === 'FROM' ? `the base image on line ${h.cause.line} changed` : `because of line ${h.cause.line}`;
    }
    out.push(`${dim(String(s.line).padStart(4))}  ${cut(s.text, WIDTH)} ${h ? (h.sure ? red('rebuild') : yellow('maybe  ')) : green('cached ')}  ${dim(why)}`);
  }
  const n = m.steps.filter(s => hit.get(s)?.sure).length, perhaps = m.steps.filter(s => hit.get(s)?.sure === false).length;
  out.push('', n || perhaps ? `${bold(n)} of ${m.steps.length} steps rebuild${perhaps ? `, and ${perhaps} more if another stage\'s output changes` : ''}.` : green('Every step stays cached.'), '');
  return out.join('\n');
}
const cutList = f => f.slice(0, 3).join(', ') + (f.length > 3 ? `, ${f.length - 3} more` : '');
