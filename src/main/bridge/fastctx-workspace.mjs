const text = result => {
  if (result.isError) throw Error('FastCtx operation failed');
  return (result.content ?? []).filter(item => item.type === 'text').map(item => item.text).join('\n');
};

export function fastctxWorkspace(hub) {
  if (!hub?.hasFastCtx) return undefined;
  return {
    async read(file, length) {
      const chunks = [];
      let offset = 0;
      do {
        const response = text(await hub.fastctx('inspect_local_file', {
          file_path: file, view: 'hex', offset: Math.floor(offset / 16) + 1, limit: 384,
        }));
        const start = offset;
        for (const line of response.split('\n')) {
          const match = /^([a-f0-9]{8,16})[ \t]+((?:[a-f0-9]{2}[ \t]+)+)\|/i.exec(line);
          if (!match) continue;
          const bytes = Buffer.from(match[2].replace(/\s/g, ''), 'hex');
          if (parseInt(match[1], 16) !== offset || !bytes.length || offset + bytes.length > length)
            throw Error('Invalid FastCtx byte range');
          chunks.push(bytes);
          offset += bytes.length;
        }
        if (offset === start && (length || !/Complete|empty/i.test(response)))
          throw Error('Incomplete FastCtx file response');
      } while (offset < length);
      return Buffer.concat(chunks);
    },
    async writeStage(file, marker, content) {
      const replacement = content.replace(/\r\n/g, '\n').replace(/\$/g, () => '$$');
      const args = { path: file, pattern: marker + '\n' + (content.endsWith('\n') ? '' : 'end-' + marker),
        literal: true, replacement, encoding: 'utf-8', max_replacements: 1 };
      const preview = text(await hub.fastctx('replace', { ...args, dry_run: true }));
      if (!/Complete:\s*dry run\s*—\s*1 match/i.test(preview)) throw Error('FastCtx staging preview did not match');
      const saved = text(await hub.fastctx('replace', { ...args, dry_run: false }));
      if (!/Complete:\s*1 replacement/i.test(saved)) throw Error('FastCtx staging write did not match');
    },
  };
}
