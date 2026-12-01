/**
 * SEAM: how the desktop app signs in to a node is not decided yet (pairing through `kodel`, a device token kept
 * in the keychain, …). Everything that needs a device token asks a `NodeCredentials`, and nothing else in the app
 * knows where the token comes from. For now the only source is `KODEL_DESKTOP_NODE_TOKEN` in the environment
 * (`node_config`), for development and the end-to-end tests; without it the window shows "not signed in".
 */
import type { NodeConfig } from "../bridge.ts";

export interface NodeCredentials {
  /** The device token for the node at `address`, or undefined when the app has none. */
  tokenFor(address: string): Promise<string | undefined>;
}

/** The stand-in: the token the environment gave for the configured node, and none for any other. */
export function environmentCredentials(config: NodeConfig): NodeCredentials {
  return {
    tokenFor: async (address) =>
      address === config.address && config.token !== null ? config.token : undefined,
  };
}
