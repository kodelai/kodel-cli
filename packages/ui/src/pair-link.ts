/** The pairing code a `#pair=<code>` link carries, if the hash is one. */
export function pairCodeOf(hash: string): string | undefined {
  return /^#pair=([A-Za-z0-9_-]+)$/.exec(hash)?.[1];
}
