// The pure parts of the handover file of an OAuth refresh (src/host/oauth.ts). When the store cannot take the
// tokens of a refresh that rotated the refresh token, the holder of the refresh lock writes them to
// `<store file>.<16 hex of SHA-256 of the used refresh token>.next`. Creating a file is not blocked by a program that
// holds the store open. A reader takes the tokens of the store and follows the files named for the refresh token of
// each step. A handover file holds tokens like the store, and no other program is trusted to have written it.

/** A handover file is one small token answer. A bigger one is not ours: it is not read. */
export const HANDOVER_MAX_BYTES = 16_384

/** The steps that a chain follows from the store: the store blocked for that many token lifetimes still resolves. */
export const HANDOVER_HOPS = 8

const TAIL = /^\.[0-9a-f]{16}\.next$/

const TEMP = /^\.(?:[0-9a-f]{16}\.next\.)?[0-9a-f-]{36}\.tmp$/

/**
 * True when `name` is a temp file that a write of the store file `base`, or of one of its handover files, makes before
 * its rename or link. A writer that died between the write and the removal leaves it, with tokens in it.
 */
export const isTempName = (base: string, name: string): boolean =>
  name.startsWith(base) && TEMP.test(name.slice(base.length))

/** The name of the handover file of the store file `base` (a name, no folder) for the used refresh token with SHA-256 `digest`. */
export const handoverName = (base: string, digest: string): string => `${base}.${digest.slice(0, 16)}.next`

/** True when `name` is a handover file of the store file `base`, whatever token it is named for. */
export const isHandoverName = (base: string, name: string): boolean =>
  name.startsWith(base) && TAIL.test(name.slice(base.length))

/**
 * The tokens that count, as a list from `start` (the tokens of the store): after each step, `next` gives the tokens in
 * the handover file named for that step's refresh token. It stops at the first step with no file, with no refresh
 * token or with a refresh token that is already in the chain (a loop of files), and at HANDOVER_HOPS.
 */
export const followChain = async <T extends { readonly refresh_token?: string | undefined }>(
  start: T,
  next: (refresh: string) => Promise<T | undefined>,
): Promise<T[]> => {
  const chain = [start]
  while (chain.length <= HANDOVER_HOPS) {
    const last = chain[chain.length - 1] as T
    if (last.refresh_token === undefined) break
    const following = await next(last.refresh_token)
    if (following === undefined || chain.some(step => step.refresh_token === following.refresh_token)) break
    chain.push(following)
  }
  return chain
}
