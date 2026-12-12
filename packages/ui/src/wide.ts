import { useEffect, useState } from "preact/hooks";

/** The width from which a screen gets the workspace's columns; below it a phone's one screen at a time. */
export const WIDE_QUERY = "(min-width: 760px)";

/** Whether the screen is wide enough for the columns, kept current as the window is resized. */
export function useWide(): boolean {
  const query = typeof matchMedia === "function" ? matchMedia(WIDE_QUERY) : undefined;
  const [wide, setWide] = useState(query?.matches ?? false);
  useEffect(() => {
    if (query === undefined) return;
    const changed = () => setWide(query.matches);
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, []);
  return wide;
}
