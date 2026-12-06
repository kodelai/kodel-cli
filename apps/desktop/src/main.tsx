/** @jsxImportSource preact */
import { initTheme } from "@kodel-ai/ui";
import { render } from "preact";
import { routeExternalLinks } from "./external-links.ts";
import { Shell } from "./shell.tsx";

routeExternalLinks(window);
initTheme();

const root = document.getElementById("app");
if (root) render(<Shell />, root);
