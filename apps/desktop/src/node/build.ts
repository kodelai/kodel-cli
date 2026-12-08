/**
 * Whether the open node runs the same kodel as the app. Until the first release the API changes without keeping the
 * old one working, and its version (`Kodel-Api`) stays `1`: an app and a node of two different releases may each
 * speak `1` and still not understand each other. So the window compares the releases themselves, the node's `build`
 * (`GET /v1/node`) with the kodel the app runs, and says which side to update. It is a hint: the node opens anyway.
 * Only the release counts, not the commit: two builds of one release from source (`0.1.0+dev`) are the same.
 */

/** What the window says about the node's kodel when it is not the app's. */
export interface BuildHint {
  /** `node`: the node runs an older kodel; `app`: the app is the older one. */
  update: "node" | "app";
  text: string;
}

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

/**
 * What to tell when the node's `build` is not the release of the app's kodel (`app`, as `kodel --version` prints it);
 * `undefined` when they are the same, or when either is not known.
 */
export function buildHint(
  app: string | undefined,
  nodeBuild: string | undefined,
): BuildHint | undefined {
  if (app === undefined || nodeBuild === undefined) return undefined;
  const mine = releaseOf(app);
  const theirs = releaseOf(nodeBuild);
  if (mine === "" || theirs === "" || mine === theirs) return undefined;
  const order = compareReleases(theirs, mine);
  if (order === 0) return undefined;
  const update = order === undefined || order < 0 ? "node" : "app";
  const tail =
    update === "node"
      ? "Update kodel on the node: some screens may not work until both are the same."
      : "Update this app: some screens may not work until both are the same.";
  return { update, text: `This node runs kodel ${theirs}, and this app ${mine}. ${tail}` };
}
