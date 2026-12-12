/**
 * The screens of a Kodel node (Preact), shared by the web UI a node serves and the desktop app. An entry gives
 * them a node client and a platform through `ClientContext` and `PlatformContext`; `web.tsx` is the web UI's.
 */
export { App, type AppProps } from "./app";
export { ClientContext, PlatformContext, useClient, usePlatform } from "./context";
export { Icon, type IconName } from "./icons";
export {
  type NodeKind,
  type NodeMenu,
  type NodeRow,
  type NodeRowState,
  type Platform,
  type VoiceSocket,
  WEB_PLATFORM,
} from "./platform";
export {
  drawnTheme,
  initTheme,
  nextTheme,
  setTheme,
  type Theme,
  ThemeButton,
  useTheme,
} from "./theme";
export type { MicHelp } from "./voice-model";
