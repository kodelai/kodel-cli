/**
 * Where a screen finds the node it shows and the platform it runs in. The web UI gives one client for its own
 * origin; the desktop app gives the client of the node a screen belongs to, so the screens never name a node.
 */
import type { NodeClient } from "@kodel-ai/node-client";
import { createContext } from "preact";
import { useContext } from "preact/hooks";
import { type Platform, WEB_PLATFORM } from "./platform";

export const ClientContext = createContext<NodeClient | undefined>(undefined);
export const PlatformContext = createContext<Platform>(WEB_PLATFORM);

/** The client of the node this screen shows; a screen outside a provider is a mistake of the entry. */
export function useClient(): NodeClient {
  const client = useContext(ClientContext);
  if (client === undefined) throw new Error("a screen was rendered without a node client");
  return client;
}

export function usePlatform(): Platform {
  return useContext(PlatformContext);
}
