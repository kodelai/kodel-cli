/**
 * What is built once per key and built again when its stamp changes (a project's config, AC-22): a node runs for days,
 * and what it built of a project at the first call must follow the person's edits of the config. A build that fails is
 * forgotten, so the next call tries again.
 */
export function stampedCache<K, V>(input: {
  key: (of: K) => string;
  stamp: (of: K) => Promise<string | undefined>;
  build: (of: K) => Promise<V>;
}): (of: K) => Promise<V> {
  const kept = new Map<string, { stamp: string | undefined; made: Promise<V> }>();
  return async (of) => {
    const key = input.key(of);
    const stamp = await input.stamp(of).catch(() => undefined);
    const found = kept.get(key);
    if (found !== undefined && found.stamp === stamp) return await found.made;
    const made = input.build(of);
    kept.set(key, { stamp, made });
    made.catch(() => {
      if (kept.get(key)?.made === made) kept.delete(key);
    });
    return await made;
  };
}
