import { describe, expect, test } from "bun:test";
import { parse } from "yaml";
import {
  connectorConfigText,
  diffTools,
  fillSecrets,
  KodelError,
  parseConnectorApproval,
  parseConnectorCatalog,
  secretRefsOf,
} from "../src";
import { parseProjectSettings, projectSettingsText } from "../src/node";

describe("yx58 the catalog of connectors", () => {
  test("yx58_catalog_reads_http_and_stdio_and_refuses_the_rest", () => {
    const catalog = parseConnectorCatalog({
      version: 1,
      connectors: {
        github: {
          transport: {
            kind: "http",
            url: "https://api.example.com/mcp",
            headers: { Authorization: "Bearer ${secret:GITHUB_TOKEN}" },
          },
          tools: { allow: ["get_*"] },
        },
        play: {
          transport: { kind: "stdio", command: ["npx", "-y", "pw"], env: { A: "${secret:A_KEY}" } },
        },
      },
    });
    expect(Object.keys(catalog.connectors)).toEqual(["github", "play"]);
    const github = catalog.connectors.github;
    const play = catalog.connectors.play;
    if (github === undefined || play === undefined) throw new Error("missing");
    expect(secretRefsOf(github)).toEqual(["GITHUB_TOKEN"]);
    expect(secretRefsOf(play)).toEqual(["A_KEY"]);
    const bad = (raw: unknown) => () => parseConnectorCatalog(raw);
    expect(
      bad({ version: 1, connectors: { Kodel: { transport: { kind: "http", url: "https://h" } } } }),
    ).toThrow(KodelError);
    expect(
      bad({ version: 1, connectors: { kodel: { transport: { kind: "http", url: "https://h" } } } }),
    ).toThrow("kodel's own server");
    expect(
      bad({ version: 1, connectors: { x1: { transport: { kind: "http", url: "ftp://h" } } } }),
    ).toThrow();
    expect(
      bad({
        version: 1,
        connectors: { x1: { transport: { kind: "stdio", command: ["run", "${secret:T}"] } } },
      }),
    ).toThrow("carries no secret");
    expect(
      bad({
        version: 1,
        connectors: { x1: { transport: { kind: "stdio", command: ["a"], env: { KODEL_X: "1" } } } },
      }),
    ).toThrow("kodel's own");
    expect(bad({ version: 1, connectors: {}, extra: 1 })).toThrow("unknown key");
    expect(bad({ version: 2 })).toThrow("newer kodel");
    expect(parseConnectorCatalog(null).connectors).toEqual({});
  });

  test("yx58_secrets_are_filled_by_name_and_a_missing_one_is_named", () => {
    expect(fillSecrets("Bearer ${secret:T}", { T: "abc" })).toBe("Bearer abc");
    expect(() => fillSecrets("Bearer ${secret:T}", {})).toThrow("the secret T is not set");
  });

  test("yx58_the_approval_pins_the_transport_not_the_narrowing", () => {
    const transport = { kind: "http" as const, url: "https://h/mcp" };
    expect(connectorConfigText({ transport, tools: { allow: ["a"] }, timeout_s: 5 })).toBe(
      connectorConfigText({ transport }),
    );
    expect(connectorConfigText({ transport: { ...transport, url: "https://other/mcp" } })).not.toBe(
      connectorConfigText({ transport }),
    );
  });

  test("yx58_tools_diff_by_definition", () => {
    const tool = (name: string, description = "d") => ({
      name,
      description,
      input_schema: { type: "object" },
    });
    expect(
      diffTools([tool("a"), tool("b"), tool("c")], [tool("a"), tool("b", "other"), tool("d")]),
    ).toEqual({
      added: ["d"],
      removed: ["c"],
      changed: ["b"],
      same: ["a"],
    });
  });

  test("yx58_approval_record_codec", () => {
    const record = {
      v: 1,
      connector: "github",
      config: "a".repeat(64),
      transport: { kind: "http", url: "https://h/mcp" },
      tools: [{ name: "get_issue", input_schema: { type: "object" } }],
      approved_at: "2026-12-07T10:00:00.000Z",
      via: { kind: "terminal" },
    };
    expect(parseConnectorApproval(JSON.stringify(record)).connector).toBe("github");
    expect(() => parseConnectorApproval(JSON.stringify({ ...record, v: 2 }))).toThrow(
      "cannot read",
    );
    expect(() => parseConnectorApproval(JSON.stringify({ ...record, config: "x" }))).toThrow(
      "was modified",
    );
  });

  test("yx58_project_settings_keep_the_grants", () => {
    const settings = parseProjectSettings({
      version: 3,
      connectors: { github: { tools: ["get_*"] }, play: {} },
    });
    expect(settings.connectors).toEqual({ github: { tools: ["get_*"] }, play: {} });
    const again = parseProjectSettings(parse(projectSettingsText(settings)));
    expect(again.connectors).toEqual(settings.connectors);
    expect(parseProjectSettings({ version: 3 }).connectors).toBeUndefined();
    expect(() => parseProjectSettings({ version: 3, connectors: { Bad: {} } })).toThrow(
      "connector's id",
    );
    expect(() =>
      parseProjectSettings({ version: 3, connectors: { github: { all: true } } }),
    ).toThrow("unknown key");
  });
});
