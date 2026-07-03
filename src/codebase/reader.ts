import * as fs from 'fs';

// Whole-file reader. Byte-level truncation has moved to the chunker —
// trimming context now means *dropping chunks*, not slicing inside one.
// Kept here because apply.ts and the chunker both want the full text.

export async function readFileFull(absPath: string): Promise<string | undefined> {
  try {
    const buf = await fs.promises.readFile(absPath);
    return stripBOM(buf.toString('utf8'));
  } catch { return undefined; }
}

function stripBOM(s: string): string {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}
