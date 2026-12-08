/**
 * Releases of kodel as semantic versions: the release of a build, and which of two releases is newer. Shared by the
 * node (its updates, `kodel daemon run --self-update`) and the windows that compare it with themselves.
 */

/** The release of a build `<version>+<commit>`: the version without its commit. */
export function releaseOf(build: string): string {
  const plus = build.indexOf("+");
  return (plus === -1 ? build : build.slice(0, plus)).trim();
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** One identifier of a pre-release against another, by the rules of semantic versioning. */
function compareIdentifier(a: string, b: string): number {
  const na = /^\d+$/.test(a);
  const nb = /^\d+$/.test(b);
  if (na && nb) return Math.sign(Number(a) - Number(b));
  if (na) return -1;
  if (nb) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * `a` against `b` as semantic versions: -1, 0 or 1; `undefined` when either is not one, so nothing is said about
 * which is newer.
 */
export function compareReleases(a: string, b: string): number | undefined {
  const ma = SEMVER.exec(a);
  const mb = SEMVER.exec(b);
  if (!ma || !mb) return undefined;
  for (let i = 1; i <= 3; i++) {
    const d = Math.sign(Number(ma[i]) - Number(mb[i]));
    if (d !== 0) return d;
  }
  const pa = ma[4];
  const pb = mb[4];
  if (pa === undefined || pb === undefined) {
    // A release is newer than any of its pre-releases.
    return pa === pb ? 0 : pa === undefined ? 1 : -1;
  }
  const ia = pa.split(".");
  const ib = pb.split(".");
  for (let i = 0; i < Math.min(ia.length, ib.length); i++) {
    const d = compareIdentifier(ia[i] as string, ib[i] as string);
    if (d !== 0) return d;
  }
  return Math.sign(ia.length - ib.length);
}
