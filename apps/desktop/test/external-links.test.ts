import "./setup-window.ts";
import { afterEach, expect, test } from "bun:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { openExternal } from "../src/bridge.ts";
import {
  type Click,
  externalTarget,
  routeExternalLinks,
  webAddress,
} from "../src/external-links.ts";

afterEach(() => clearMocks());

const APP = { href: "tauri://localhost/#/node", origin: "tauri://localhost" };

/** A click on an `<a>` with these attributes (or on an element inside it). */
function clickOn(attrs: Record<string, string> | undefined, button = 0) {
  let prevented = false;
  const anchor = { getAttribute: (name: string) => attrs?.[name] ?? null };
  const event: Click & { prevented: () => boolean } = {
    target: {
      closest: (selector: string) => (selector === "a[href]" && attrs?.href ? anchor : null),
    },
    button,
    defaultPrevented: false,
    preventDefault: () => {
      prevented = true;
    },
    prevented: () => prevented,
  };
  return event;
}

test("only https: and http: addresses with a host are web addresses", () => {
  expect(webAddress("https://github.com/login/device", APP.href)).toBe(
    "https://github.com/login/device",
  );
  expect(webAddress("http://localhost:4317/", APP.href)).toBe("http://localhost:4317/");
  for (const href of [
    "",
    "#/run/r1",
    "/x",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "mailto:a@b.c",
    "vscode://x",
  ])
    expect(webAddress(href, APP.href)).toBeUndefined();
  expect(webAddress(null, APP.href)).toBeUndefined();
});

test("a link that opens a new window, or one to another site, goes to the browser", () => {
  expect(
    externalTarget(clickOn({ href: "https://github.com/login/device", target: "_blank" }), APP),
  ).toBe("https://github.com/login/device");
  expect(externalTarget(clickOn({ href: "https://example.com/doc" }), APP)).toBe(
    "https://example.com/doc",
  );
});

test("links within the app, other schemes and right clicks stay with the webview", () => {
  expect(externalTarget(clickOn({ href: "#/run/r1" }), APP)).toBeUndefined();
  expect(
    externalTarget(clickOn({ href: "file:///etc/passwd", target: "_blank" }), APP),
  ).toBeUndefined();
  expect(externalTarget(clickOn(undefined), APP)).toBeUndefined();
  expect(externalTarget(clickOn({ href: "https://example.com/" }, 2), APP)).toBeUndefined();
  // Windows serves the app over http: a link to the app's own origin stays in it.
  const win = { href: "http://tauri.localhost/#/", origin: "http://tauri.localhost" };
  expect(
    externalTarget(clickOn({ href: "http://tauri.localhost/#/run/r1" }, 0), win),
  ).toBeUndefined();
});

/** A window to route, the addresses it sent to the browser and what `window.open` got through. */
function host() {
  const listeners: Record<string, (event: Click) => void> = {};
  const sent: string[] = [];
  const passed: unknown[] = [];
  const h = {
    location: APP,
    open: (url?: string | URL) => {
      passed.push(url);
      return "window";
    },
    addEventListener: (type: string, listener: (event: Click) => void, capture: boolean) => {
      expect(capture).toBe(true);
      listeners[type] = listener;
    },
  };
  routeExternalLinks(h, async (url) => {
    sent.push(url);
  });
  return { h, listeners, sent, passed };
}

test("a click on a web link is held back and the address is sent to the browser", () => {
  const { listeners, sent } = host();
  const click = clickOn({ href: "https://github.com/login/device", target: "_blank" });
  listeners.click?.(click);
  expect(click.prevented()).toBe(true);
  expect(sent).toEqual(["https://github.com/login/device"]);

  const inApp = clickOn({ href: "#/run/r1" });
  listeners.click?.(inApp);
  expect(inApp.prevented()).toBe(false);
  expect(sent).toHaveLength(1);
});

test("window.open of a web address goes to the browser; anything else is the webview's", () => {
  const { h, sent, passed } = host();
  expect(h.open("https://example.com/a")).toBeNull();
  expect(sent).toEqual(["https://example.com/a"]);
  expect(h.open("about:blank")).toBe("window");
  expect(passed).toEqual(["about:blank"]);
});

test("a failure to open is warned about, not thrown", async () => {
  const warnings: string[] = [];
  const listeners: Record<string, (event: Click) => void> = {};
  routeExternalLinks(
    {
      location: APP,
      open: () => null,
      addEventListener: (type, listener) => {
        listeners[type] = listener;
      },
    },
    () => Promise.reject({ code: "OPEN_FAILED", message: "no browser" }),
    (m) => warnings.push(m),
  );
  listeners.click?.(clickOn({ href: "https://example.com/", target: "_blank" }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(warnings).toEqual(["openExternal: OPEN_FAILED: no browser"]);
});

test("openExternal hands the address to the open_external command", async () => {
  const calls: unknown[] = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args });
    return null;
  });
  await openExternal("https://github.com/login/device");
  expect(calls).toEqual([
    { cmd: "open_external", args: { url: "https://github.com/login/device" } },
  ]);
});
