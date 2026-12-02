// `@tauri-apps/api/mocks` installs its fake IPC on `window`; Bun has none, so the global object stands in.
const g = globalThis as { window?: unknown };
g.window ??= globalThis;
