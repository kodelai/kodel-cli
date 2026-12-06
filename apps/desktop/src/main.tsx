/** @jsxImportSource preact */
import { render } from "preact";
import { routeExternalLinks } from "./external-links.ts";
import { Shell } from "./shell.tsx";

routeExternalLinks(window);

const root = document.getElementById("app");
if (root) render(<Shell />, root);
