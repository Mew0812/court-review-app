/* Keep the full original in storage. Strip only the MPO index and trailing
   companion pictures from the temporary JPEG supplied to the browser. */
globalThis.docStudioPreviewJPEG = async original => {
  const bytes = new Uint8Array(await original.arrayBuffer());
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return { blob: original, format: 'other' };
  const removed = [];
  let i = 2, scan = false;
  while (i < bytes.length) {
    if (bytes[i++] !== 0xff) {
      if (scan) continue;
      break;
    }
    const start = i - 1;
    while (bytes[i] === 0xff) i++;
    if (i >= bytes.length) break;
    const marker = bytes[i++];
    if (scan && (marker === 0x00 || marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9) {
      if (!removed.length) return { blob: original, format: 'jpeg' };
      const chunks = [];
      let kept = 0;
      for (const [from, to] of removed) {
        chunks.push(original.slice(kept, from));
        kept = to;
      }
      chunks.push(original.slice(kept, i));
      return { blob: new Blob(chunks, {type:'image/jpeg'}), format: 'mpo-primary' };
    }
    scan = marker === 0xda;
    const length = bytes[i] * 256 + bytes[i+1];
    if (!Number.isInteger(length) || length < 2 || i + length > bytes.length) break;
    if (marker === 0xe2 && length >= 6 &&
        bytes[i+2] === 0x4d && bytes[i+3] === 0x50 && bytes[i+4] === 0x46 && bytes[i+5] === 0) {
      removed.push([start,i + length]);
    }
    i += length;
  }
  return { blob: original, format: removed.length ? 'mpo-incomplete' : 'jpeg-incomplete' };
};
