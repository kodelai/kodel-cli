/** @jsxImportSource preact */
/** The web UI a node serves: one client for the page's own origin, in by the paired device's cookie. */
import { createNodeClient } from "@kodel-ai/node-client";
import { render } from "preact";
import { App } from "./app";
import { ClientContext, PlatformContext } from "./context";
import { WEB_PLATFORM } from "./platform";
import { initTheme } from "./theme";

initTheme();

const client = createNodeClient({ baseUrl: location.origin, auth: { kind: "cookie" } });
const root = document.getElementById("app");
if (root) {
  render(
    <ClientContext.Provider value={client}>
      <PlatformContext.Provider value={WEB_PLATFORM}>
        <App />
      </PlatformContext.Provider>
    </ClientContext.Provider>,
    root,
  );
}
