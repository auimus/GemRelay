import { open } from 'node:fs/promises';

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const maxBytes = 8 * 1024 * 1024;

function dimensions(bytes, extension) {
  if (extension === '.png' && bytes.length >= 24 && bytes.subarray(0, 8).equals(png) && bytes.toString('ascii', 12, 16) === 'IHDR')
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  if (['.jpg', '.jpeg'].includes(extension) && bytes[0] === 255 && bytes[1] === 216) {
    let i = 2;
    while (i + 4 < bytes.length && bytes[i++] === 255) {
      while (bytes[i] === 255) i++;
      const marker = bytes[i++];
      if (marker === 0xd9 || marker === 0xda || i + 2 > bytes.length) break;
      const size = bytes.readUInt16BE(i);
      if (size < 2 || i + size > bytes.length) break;
      if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker) && size >= 8)
        return [bytes.readUInt16BE(i + 5), bytes.readUInt16BE(i + 3)];
      i += size;
    }
  }
  throw Error('Invalid PNG or JPEG header.');
}

export async function workspaceImage(target, expected, extension, maxSize, encodeImage) {
  if (!encodeImage || !expected.isFile() || !expected.size || expected.size > maxBytes) throw Error('Image reader unavailable or image too large.');
  const handle = await open(target, 'r');
  try {
    const match = actual => actual.dev === expected.dev && actual.ino === expected.ino && actual.size === expected.size &&
      actual.ctimeMs === expected.ctimeMs && actual.mtimeMs === expected.mtimeMs && actual.nlink === 1 && actual.isFile();
    if (!match(await handle.stat())) throw Error('Image changed during read.');
    const bytes = Buffer.alloc(expected.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== expected.size || !match(await handle.stat())) throw Error('Image changed during read.');
    const source = bytes.subarray(0, length);
    const [width, height] = dimensions(source, extension);
    if (!width || !height || width * height > 16_000_000) throw Error('Image pixel limit exceeded.');
    const output = await encodeImage(source, maxSize);
    if (!output?.bytes?.length || output.bytes.length > 1024 * 1024) throw Error('Image output exceeds 1 MiB.');
    return output;
  } finally { await handle.close(); }
}
