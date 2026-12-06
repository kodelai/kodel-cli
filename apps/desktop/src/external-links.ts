// Web links leave the window for the person's browser. The webview opens no window of its own: a link with
// `target="_blank"` and `window.open` do nothing there, and a plain link to another site would replace the app.
// The shared screens keep writing ordinary links (the web UI opens them as a browser does); the shell catches them
// here, once for the whole document, and hands them to `open_external`.
import { openExternal } from "./bridge.ts";

/** The address to hand to the browser: `https:` or `http:` with a host, resolved against `base`; else nothing. */
export function webAddress(
  href: string | URL | null | undefined,
  base: string,
): string | undefined {
  if (href === null || href === undefined || String(href).trim() === "") return undefined;
  let url: URL;
  try {
    url = new URL(String(href), base);
  } catch {
    return undefined;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.hostname === "")
    return undefined;
  return url.href;
}

/** The least of an `<a>` this needs. */
interface Anchor {
  getAttribute(name: string): string | null;
}

/** The least of a click this needs. */
export interface Click {
  target: unknown;
  button?: number;
  defaultPrevented: boolean;
  preventDefault(): void;
}

/** The link a click lands on, if any: the target itself or its nearest `<a href>`. */
function anchorOf(target: unknown): Anchor | undefined {
  const closest = (target as { closest?: (selector: string) => unknown } | null)?.closest;
  if (typeof closest !== "function") return undefined;
  const found = closest.call(target, "a[href]");
  return found ? (found as Anchor) : undefined;
}

/**
 * Whether a click goes to the browser, and where: a link that opens a new window (`target="_blank"`), or one to
 * another origin than the window's. Links within the app (`#/run/…`) stay in it.
 */
export function externalTarget(
  click: Click,
  location: { href: string; origin: string },
): string | undefined {
  if (click.defaultPrevented || (click.button !== undefined && click.button > 1)) return undefined;
  const anchor = anchorOf(click.target);
  if (!anchor) return undefined;
  const address = webAddress(anchor.getAttribute("href"), location.href);
  if (address === undefined) return undefined;
  const blank = (anchor.getAttribute("target") ?? "").toLowerCase() === "_blank";
  if (!blank && new URL(address).origin === location.origin) return undefined;
  return address;
}

type Open = (url: string) => Promise<void>;

interface Host {
  location: { href: string; origin: string };
  open: (url?: string | URL, target?: string, features?: string) => unknown;
  addEventListener(type: string, listener: (event: Click) => void, capture: boolean): void;
}

/**
 * Sends web links and `window.open` of a web address to the browser. Listens in the capture phase, before the
 * screens' own handlers (which still run: a button that copies a code and opens a page does both).
 */
export function routeExternalLinks(
  host: Host,
  open: Open = openExternal,
  warn: (message: string) => void = (m) => console.warn(m),
): void {
  const send = (url: string) =>
    open(url).catch((e: { code?: string; message?: string }) =>
      warn(`openExternal: ${e.code ?? "ERROR"}: ${e.message ?? String(e)}`),
    );
  const onClick = (event: Click) => {
    const address = externalTarget(event, host.location);
    if (address === undefined) return;
    event.preventDefault();
    void send(address);
  };
  host.addEventListener("click", onClick, true);
  // A middle click opens a link in a new window as well.
  host.addEventListener("auxclick", onClick, true);
  const original = host.open.bind(host);
  host.open = (url, target, features) => {
    const address = webAddress(url, host.location.href);
    if (address === undefined || new URL(address).origin === host.location.origin)
      return original(url, target, features);
    void send(address);
    return null;
  };
}
