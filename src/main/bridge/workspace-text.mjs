import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';

const readLimit = 16 * 1024 * 1024;
const outputLimit = 128 * 1024;
const same = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
  a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && b.isFile() && b.nlink === 1;

// Only retain the requested lines. Validate and hash the entire bounded file for a stable revision.
export async function readLargeRange(target, expected, startLine, lineCount) {
  if (expected.size > readLimit) throw Error('Streamed text reads are limited to 16 MiB.');
  const handle = await open(target, 'r');
  const hash = createHash('sha256'), decoder = new TextDecoder('utf-8', { fatal: true });
  let consumed = 0, reading = '', pendingCR = false, lineLength = 0, currentBytes = 0, overflow = false;
  const input = handle.createReadStream({ autoClose: false, end: readLimit });
  // readline handles CR, LF and CRLF, but strips delimiters. Preserve them with a streaming tokenizer.
  const out = [];
  let totalLines = 0, keptBytes = 0, endLine = 0;
  function add(text) {
    lineLength += text.length;
    if (totalLines + 1 < startLine || totalLines + 1 >= startLine + lineCount || overflow) return;
    currentBytes += Buffer.byteLength(text);
    if (keptBytes + currentBytes > outputLimit) { overflow = true; reading = ''; return; }
    reading += text;
  }
  function finish(eol) {
    totalLines++;
    if (!overflow && totalLines >= startLine && totalLines < startLine + lineCount) {
      const bytes = currentBytes + eol.length;
      if (keptBytes + bytes <= outputLimit) {
        out.push(reading + eol);
        keptBytes += bytes;
        endLine = totalLines;
      } else overflow = true;
    }
    reading = ''; currentBytes = 0; lineLength = 0;
  }
  function scan(text) {
    if (!text.length) return;
    let from = 0;
    if (pendingCR) {
      pendingCR = false;
      if (text[0] === '\n') { finish('\r\n'); from = 1; }
      else finish('\r');
    }
    for (let i = from; i < text.length; i++) {
      if (text[i] !== '\r' && text[i] !== '\n') continue;
      add(text.slice(from, i));
      if (text[i] === '\r' && i === text.length - 1) { pendingCR = true; return; }
      if (text[i] === '\r' && text[i + 1] === '\n') { finish('\r\n'); i++; }
      else finish(text[i]);
      from = i + 1;
    }
    add(text.slice(from));
  }
  try {
    if (!same(expected, await handle.stat())) throw Error('File changed during read.');
    for await (const chunk of input) {
      consumed += chunk.length;
      if (consumed > readLimit || chunk.includes(0)) throw Error('File exceeds the streamed text limit or contains binary data.');
      hash.update(chunk);
      scan(decoder.decode(chunk, { stream: true }));
    }
    scan(decoder.decode());
    if (pendingCR) finish('\r');
    else if (lineLength) finish('');
    if (consumed !== expected.size || !same(expected, await handle.stat())) throw Error('File changed during read.');
    if (startLine > Math.max(1, totalLines)) throw Error('Requested start line is outside the file.');
    return { content: out.join(''), revision: hash.digest('hex'), startLine, endLine: endLine || null,
      totalLines, nextLine: endLine && endLine < totalLines ? endLine + 1 : null, truncated: overflow };
  } finally { input.destroy(); await handle.close(); }
}

const regexWorker = `
  const { parentPort, workerData } = require('node:worker_threads');
  try {
    const regex = new RegExp(workerData.query, workerData.caseSensitive ? 'u' : 'iu');
    parentPort.on('message', ({ lines, limit }) => {
      const hits = [];
      for (let i = 0; i < lines.length && hits.length < limit; i++) {
        const match = regex.exec(lines[i].text);
        if (match) hits.push([i, match.index]);
      }
      parentPort.postMessage(hits);
    });
    parentPort.postMessage('ready');
  } catch { parentPort.postMessage('invalid'); }
`;

export async function createRegexSearch(query, caseSensitive, now = Date.now) {
  const worker = new Worker(regexWorker, { eval: true, workerData: { query, caseSensitive },
    execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 32 } });
  const deadline = now() + 2200;
  const timeout = () => Object.assign(Error('Regex time limit reached.'), { code: 'REGEX_TIMEOUT' });
  const exchange = payload => new Promise((resolve, reject) => {
    if (now() >= deadline) { reject(timeout()); return; }
    const clean = () => { clearTimeout(timer); worker.off('message', done); worker.off('error', failed); worker.off('exit', exited); };
    const done = value => { clean(); resolve(value); };
    const failed = () => { clean(); reject(Error('Regex worker could not complete.')); };
    const exited = () => failed();
    const timer = setTimeout(() => { clean(); reject(timeout()); }, Math.min(payload ? 350 : 1000, Math.max(0, deadline - now())));
    worker.once('message', done); worker.once('error', failed); worker.once('exit', exited);
    if (payload) worker.postMessage(payload);
  });
  worker.on('error', () => {});
  try { if (await exchange() !== 'ready') throw Error('Invalid regular expression.'); }
  catch (error) { await worker.terminate(); throw error; }
  return { match: (lines, limit) => exchange({ lines, limit }), close: () => worker.terminate() };
}
