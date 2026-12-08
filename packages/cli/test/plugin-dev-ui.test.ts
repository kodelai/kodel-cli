/** TASK-YX58: the Plugins window works out its words and its choices without drawing (`packages/ui`). */
import { describe, expect, test } from "bun:test";
import type { DevPluginCheckView, NodeConnectorView } from "@kodel-ai/node-client";
import {
  abilityLines,
  checkHeadline,
  connectorOffer,
  devPluginBadge,
  firstMessage,
  proposedBy,
  suggestPluginId,
} from "../../ui/src/plugin-dev-model";
import { hashOf, targetOf } from "../../ui/src/workspace-model";

const check = (over: Partial<DevPluginCheckView> = {}): DevPluginCheckView => ({
  id: "weather",
  next: 2,
  last: 1,
  tree: "t",
  changes: [{ status: "M", path: "plugin.mjs" }],
  summary: {
    plugin: "weather",
    version: "0.2.0",
    surfaces: ["tools"],
    reads: [],
    credentials: [],
    talks_to: ["api.open-meteo.com"],
    receives: [],
    files: 2,
    bytes: 900,
  },
  tools: ["forecast"],
  diff: "",
  ...over,
});

const connector = (id: string, from: string): NodeConnectorView => ({
  id,
  entry: { transport: { kind: "plugin", from } },
  secrets: [],
  config: "c",
});

describe("yx58 the Plugins window", () => {
  test("yx58_plugins_window_badges_say_what_waits_for_the_person", () => {
    expect(devPluginBadge({ id: "w", changed: 2 })).toEqual({
      tone: "off",
      text: "No version yet",
    });
    expect(devPluginBadge({ id: "w", last: 1, changed: 0 })).toEqual({ tone: "done", text: "v1" });
    expect(devPluginBadge({ id: "w", last: 1, changed: 3 })).toEqual({
      tone: "wait",
      text: "Changed since v1",
    });
    expect(devPluginBadge({ id: "w", last: 1, changed: null, problem: "bad manifest" }).text).toBe(
      "Needs attention",
    );
  });

  test("yx58_plugins_window_version_card_names_the_next_version_and_what_it_may_do", () => {
    expect(checkHeadline(check())).toBe("v2 is ready to accept: 1 file changed since v1");
    expect(checkHeadline(check({ changes: [], next: 2 }))).toBe("Nothing changed since v1");
    expect(checkHeadline(check({ last: undefined, next: 1 }))).toBe(
      "v1 is ready to accept: 1 file",
    );
    expect(abilityLines(check())).toEqual([
      { label: "Tools", value: "forecast" },
      { label: "Reads", value: "no variables" },
      { label: "Goes to", value: "api.open-meteo.com" },
    ]);
  });

  test("yx58_plugins_window_offers_a_tools_version_as_a_connector_never_over_another", () => {
    expect(connectorOffer([], "weather", 2, true)).toEqual({ kind: "add" });
    expect(connectorOffer([connector("weather", "plugin:weather@v1")], "weather", 2, true)).toEqual(
      {
        kind: "move",
        from: 1,
      },
    );
    expect(connectorOffer([connector("weather", "plugin:weather@v2")], "weather", 2, true)).toEqual(
      {
        kind: "current",
      },
    );
    // A connector of the same name from somewhere else is not taken over.
    expect(connectorOffer([connector("weather", "/srv/weather")], "weather", 2, true)).toEqual({
      kind: "taken",
    });
    expect(connectorOffer([], "jira", 1, false)).toEqual({ kind: "none" });
    expect(connectorOffer(undefined, "weather", 1, true)).toEqual({ kind: "none" });
  });

  test("yx58_plugins_window_picks_a_free_id_from_the_persons_words", () => {
    expect(suggestPluginId("A tool that tells the weather of a city", [])).toBe(
      "tells-weather-city",
    );
    expect(suggestPluginId("Jira tasks", ["jira-tasks"])).toBe("jira-tasks-2");
    expect(suggestPluginId("Инструмент погоды", [])).toBe("my-tools");
    expect(firstMessage("tracker", "  Tasks from Jira ")).toBe(
      "A plugin that serves tasks from a tracker (the tasks surface).\n\nTasks from Jira",
    );
  });

  test("yx58_plugins_window_says_who_proposed_a_plugin_and_passes_the_reason_on", () => {
    expect(
      proposedBy({
        project: "etude",
        by: { role: "manager" },
        proposed_at: "2026-12-08T10:00:00Z",
      }),
    ).toBe("The manager proposed it for etude · 2026-12-08");
    expect(
      proposedBy({ by: { role: "worker", run: "r_1" }, proposed_at: "2026-12-08T10:00:00Z" }),
    ).toBe("The agent of r_1 proposed it · 2026-12-08");
    expect(firstMessage("tools", "Weather tools", " Asked in three runs ")).toBe(
      "A plugin of tools for agents.\n\nWeather tools\n\nWhy an agent proposed it: Asked in three runs",
    );
  });

  test("yx58_plugins_window_addresses_read_back", () => {
    for (const route of [
      { kind: "plugins" } as const,
      { kind: "plugin", id: "weather" } as const,
      { kind: "plugin", id: "weather", session: "kp-3" } as const,
    ]) {
      expect(targetOf(hashOf(route))).toEqual({ route });
    }
    expect(targetOf("#/plugin/weather/kp-3/x")).toEqual({ route: { kind: "home" } });
  });
});
