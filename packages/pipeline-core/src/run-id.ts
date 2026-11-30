/**
 * The shape of a run id: `r_<time in base 36>_<random>`. Every host checks it before an id reaches a
 * path, so an id from an agent can never name a directory outside the run folder.
 */
export const RUN_ID_PATTERN = /^r_[0-9a-z]{9}_[0-9a-z]{4}$/;

export const isRunId = (value: string): boolean => RUN_ID_PATTERN.test(value);

/**
 * When the run was made, by its id (milliseconds): the id carries the time, so the order of two runs
 * needs no file of either. `undefined` for a text that is not a run id.
 */
export function runIdTime(id: string): number | undefined {
  if (!RUN_ID_PATTERN.test(id)) return undefined;
  const time = Number.parseInt(id.slice(2, 11), 36);
  return Number.isSafeInteger(time) ? time : undefined;
}
