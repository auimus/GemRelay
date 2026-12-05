export class TextPatchError extends Error {}
const fail = message => { throw new TextPatchError(message); };

export function parseTextPatch(value) {
  const rows = value.replaceAll('\r\n', '\n').replace(/\n$/, '').split('\n');
  if (rows.shift() !== '*** Begin Patch' || rows.pop() !== '*** End Patch') fail('Use the Begin Patch / End Patch envelope.');
  const changes = [];
  let i = 0;
  const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/;
  while (i < rows.length) {
    const match = header.exec(rows[i++]);
    if (!match || changes.length >= 10) fail('Use up to 10 Add, Update or Delete File sections.');
    const [, action, path] = match;
    if (action === 'Add') {
      const lines = [];
      while (rows[i]?.startsWith('+')) lines.push(rows[i++].slice(1));
      changes.push({ op: 'create', path, content: lines.length ? lines.join('\n') + '\n' : '' });
    } else if (action === 'Delete') changes.push({ op: 'textDelete', path });
    else {
      const move = /^\*\*\* Move to: (.+)$/.exec(rows[i] ?? '');
      if (move) i++;
      const hunks = [];
      while (i < rows.length && !header.test(rows[i])) {
        const anchor = /^@@(?: (.+))?$/.exec(rows[i++]);
        if (!anchor || hunks.length >= 16) fail('Use up to 16 text-anchor hunks per updated file.');
        const body = [];
        while (i < rows.length && /^[ +\-]/.test(rows[i])) body.push(rows[i++]);
        const eof = rows[i] === '*** End of File';
        if (eof) i++;
        if (!body.some(row => /^[+\-]/.test(row))) fail('Each hunk must change at least one line.');
        if (anchor[1] && /^-\d+(?:,\d+)? \+\d+/.test(anchor[1])) fail('Use an exact text anchor, not line numbers.');
        hunks.push({ anchor: anchor[1], body, eof });
      }
      if (!hunks.length && !move) fail('Update File requires a hunk or Move to.');
      changes.push({ op: 'textUpdate', path, to: move?.[1], hunks });
    }
  }
  if (!changes.length) fail('The patch has no file changes.');
  return changes;
}

export function applyTextHunks({ bom, lines }, hunks) {
  const eol = lines.find(item => item.eol)?.eol || '\n';
  let cursor = 0;
  for (const { anchor, body, eof } of hunks) {
    const old = body.filter(line => line[0] !== '+').map(line => line.slice(1));
    if (anchor !== undefined) {
      const found = lines.findIndex((row, index) => index >= cursor && row.text === anchor);
      if (found === -1) fail('Patch anchor was not found.');
      if (lines.slice(found + 1).some(row => row.text === anchor)) fail('Patch anchor is ambiguous.');
      cursor = found + 1;
    }
    let match = -1;
    if (!old.length) match = cursor === 0 || eof ? lines.length : cursor;
    else {
      for (let i = eof ? lines.length - old.length : cursor; i >= cursor && i <= lines.length - old.length; i++) {
        if (old.every((line, n) => lines[i + n].text === line)) {
          if (match !== -1) fail('Patch context is ambiguous. Add a more specific anchor.');
          match = i;
        }
        if (eof) break;
      }
    }
    if (match === -1) fail('Patch context was not found.');
    const replacement = [];
    let at = match;
    for (const row of body) {
      if (row[0] === '+') replacement.push({ text: row.slice(1), eol });
      else if (row[0] === ' ') replacement.push({ ...lines[at++] });
      else at++;
    }
    const noFinalEol = lines.length && !lines.at(-1).eol;
    if (match === lines.length && noFinalEol && replacement.length) lines.at(-1).eol = eol;
    lines.splice(match, old.length, ...replacement);
    cursor = match + replacement.length;
    for (let i = Math.max(0, match - 1); i < Math.min(lines.length - 1, cursor); i++) if (!lines[i].eol) lines[i].eol = eol;
    if (cursor === lines.length && noFinalEol && lines.length) lines.at(-1).eol = '';
  }
  return bom + lines.map(line => line.text + line.eol).join('');
}
