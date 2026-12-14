export type FileId = { readonly dev: bigint; readonly ino: bigint }

/**
 * True when two stats name one file. Node 22.13 on Windows gives `dev` 0 for `lstat` and `stat` of a path, and the volume
 * serial for `fstat`, so on Windows a `dev` of 0 matches any: the file id alone is then compared. A real `dev` that differs never matches.
 */
export const sameId = (a: FileId, b: FileId, platform: string = process.platform): boolean =>
  a.ino === b.ino && (a.dev === b.dev || (platform === 'win32' && (a.dev === 0n || b.dev === 0n)))
