/**
 * Review 2026-12-11, component ui-pipelines-plugins: the pure models of the Pipelines, Plugins, Connectors and Secrets
 * screens (`packages/ui/src`): what a result check fails on, a check in words, the options of a plugin, the connector
 * form's refusals, the connector a plugin version is offered as, a plugin's id, and a secret's expiry.
 */
import { describe, expect, test } from "bun:test";
import type {
  NodeConnectorView,
  PluginOptionsSchema,
  ProjectConnectorView,
  ProjectSecretView,
} from "@kodel-ai/node-client";
import {
  type ConnectorForm,
  emptyConnectorForm,
  entryOfForm,
  missingSecrets,
} from "../../ui/src/connectors-model";
import { checkWords, failWhen, failWhenAll } from "../../ui/src/pipelines-model";
import {
  connectorOffer,
  connectorVersion,
  diffLabel,
  pluginIdOk,
  suggestPluginId,
} from "../../ui/src/plugin-dev-model";
import { optionsFromInputs, optionText } from "../../ui/src/plugins-model";
import {
  EXPIRY_WARN_DAYS,
  expiryFromInput,
  expiryOf,
  expiryText,
  secretsToWarn,
} from "../../ui/src/secrets-model";

/** A reference to a secret by name, as the form takes it. */
const ref = (name: string) => `\${secret:${name}}`;

describe("review pipelines model: result checks", () => {
  const result = (params: Record<string, unknown>) => ({ kind: "result", params });

  test("review_fail_when_lists_the_enum_and_the_values_that_fail", () => {
    expect(
      failWhen(
        result({
          columns: { verdict: { enum: ["pass", "minor", "major"] } },
          fail_when: { verdict: ["major"] },
        }),
      ),
    ).toEqual({ column: "verdict", values: ["pass", "minor", "major"], failing: ["major"] });
  });

  test("review_fail_when_is_absent_for_another_kind_or_no_fail_when", () => {
    const params = { columns: { v: { enum: ["a"] } }, fail_when: { v: ["a"] } };
    expect(failWhen({ kind: "command", params })).toBeUndefined();
    expect(failWhen(result({ columns: params.columns }))).toBeUndefined();
    expect(failWhen(result({ fail_when: params.fail_when }))).toBeUndefined();
    expect(failWhen(result({ columns: params.columns, fail_when: {} }))).toBeUndefined();
  });

  test("review_fail_when_on_a_column_the_columns_do_not_name_has_no_values", () => {
    expect(failWhen(result({ columns: { a: "string" }, fail_when: { b: ["x"] } }))).toEqual({
      column: "b",
      values: [],
      failing: ["x"],
    });
  });

  test("review_fail_when_shows_every_column_that_fails_the_step", () => {
    const shown = failWhen(
      result({
        columns: { verdict: { enum: ["ok", "bad"] }, severity: { enum: ["low", "high"] } },
        fail_when: { verdict: ["bad"], severity: ["high"] },
      }),
    );
    expect(JSON.stringify(shown)).toContain("severity");
    expect(JSON.stringify(shown)).toContain("high");
  });

  test("review_check_words_for_every_kind", () => {
    expect(checkWords({ kind: "command", params: { command: "bun test" } })).toBe("bun test");
    expect(checkWords({ kind: "command", params: {} })).toBe("");
    expect(
      checkWords({ kind: "diff", params: { paths: ["docs/**", "src/**"], mode: "changed_only" } }),
    ).toBe("docs/**, src/** · changed_only");
    expect(checkWords({ kind: "diff", params: { paths: "docs/**" } })).toBe("");
    expect(checkWords({ kind: "result", params: { columns: { a: "string", b: "number" } } })).toBe(
      "a · b",
    );
    expect(checkWords({ kind: "result", params: { columns: null } })).toBe("");
    expect(checkWords({ kind: "attachment", params: { name: "plan.md" } })).toBe("plan.md");
    expect(checkWords({ kind: "custom", params: { x: 1, y: 2 } })).toBe("x, y");
  });
});

describe("review plugins model: options", () => {
  const schema: PluginOptionsSchema = {
    type: "object",
    properties: {
      repo: { type: "string" },
      limit: { type: "integer" },
      labels: { type: "array", items: { type: "string" } },
      ids: { type: "array", items: { type: "number" } },
      draft: { type: "boolean" },
      other: { type: "boolean" },
    },
  };

  test("review_options_are_typed_by_the_schema_and_an_empty_input_keeps_the_default", () => {
    expect(
      optionsFromInputs(
        schema,
        { repo: "  org/app ", limit: " 5 ", labels: "a, , b ,", ids: "1, 2", other: "true" },
        { draft: false },
      ),
    ).toEqual({ repo: "org/app", limit: 5, labels: ["a", "b"], ids: [1, 2], draft: false });
    // Empty and blank inputs and an unset flag are left out.
    expect(optionsFromInputs(schema, { repo: "   ", labels: "" }, {})).toEqual({});
  });

  test("review_options_never_send_nan_for_a_number_that_is_not_one", () => {
    const out = optionsFromInputs(schema, { limit: "five", ids: "1, x" }, {});
    const numbers = [out.limit, ...(Array.isArray(out.ids) ? out.ids : [])];
    expect(numbers.some((n) => typeof n === "number" && Number.isNaN(n))).toBe(false);
  });

  test("review_option_text_reads_back_what_the_settings_hold", () => {
    expect(optionText(undefined)).toBe("");
    expect(optionText(null)).toBe("");
    expect(optionText(["a", "b"])).toBe("a, b");
    expect(optionText("x")).toBe("x");
    expect(optionText(3)).toBe("3");
    expect(optionText(false)).toBe("false");
  });
});

describe("review connectors model: the add form", () => {
  const http = (over: Partial<ConnectorForm>): ConnectorForm => ({
    ...emptyConnectorForm(),
    id: "gh",
    url: "https://api.example.com/mcp",
    ...over,
  });
  const stdio = (over: Partial<ConnectorForm>): ConnectorForm => ({
    ...emptyConnectorForm(),
    id: "local-fs",
    kind: "stdio",
    command: "npx\nserver",
    ...over,
  });

  test("review_a_header_value_with_a_colon_is_kept_whole", () => {
    const made = entryOfForm(http({ headers: "X-Url: https://a.b:8080/x" }));
    expect(made).toEqual({
      id: "gh",
      entry: {
        transport: {
          kind: "http",
          url: "https://api.example.com/mcp",
          headers: { "X-Url": "https://a.b:8080/x" },
        },
      },
    });
  });

  test("review_a_header_or_variable_with_no_name_is_refused", () => {
    expect(entryOfForm(http({ headers: ": value" }))).toContain("each header is name: value");
    expect(entryOfForm(http({ headers: "no separator" }))).toContain("each header");
    expect(entryOfForm(stdio({ env: "=x" }))).toContain("each variable is name= value");
  });

  test("review_the_id_shape_is_enforced_and_kodel_is_reserved", () => {
    for (const bad of ["", "a", "Gh", "1gh", "g_h", "g".repeat(32)]) {
      expect(typeof entryOfForm(http({ id: bad }))).toBe("string");
    }
    expect(entryOfForm(http({ id: "kodel" }))).toContain("kodel's own server");
    expect(typeof entryOfForm(http({ id: ` ${"g".repeat(31)} ` }))).toBe("object");
  });

  test("review_a_url_with_spaces_or_a_secret_is_refused", () => {
    expect(entryOfForm(http({ url: "https://a.b/x y" }))).toContain("http:// or https://");
    expect(entryOfForm(http({ url: "ftp://a.b/" }))).toContain("http:// or https://");
    expect(entryOfForm(http({ url: `https://a.b/?k=${ref("K")}` }))).toContain("no secret");
  });

  test("review_a_secret_in_any_word_of_the_command_is_refused", () => {
    expect(entryOfForm(stdio({ command: `npx\nserver\n--token=${ref("T")}` }))).toContain(
      "a command carries no secret",
    );
    expect(entryOfForm(stdio({ command: " \n " }))).toContain("give the program");
    // In a variable a secret by name is the way.
    expect(entryOfForm(stdio({ env: `TOKEN=${ref("T")}` }))).toEqual({
      id: "local-fs",
      entry: { transport: { kind: "stdio", command: ["npx", "server"], env: { TOKEN: ref("T") } } },
    });
  });

  test("review_a_literal_secret_in_a_header_or_variable_is_refused", () => {
    expect(
      typeof entryOfForm(http({ headers: "Authorization: Bearer ghp_abcdef0123456789" })),
    ).toBe("string");
    expect(typeof entryOfForm(stdio({ env: "GITHUB_TOKEN=ghp_abcdef0123456789" }))).toBe("string");
  });

  test("review_a_plain_setting_in_a_header_or_variable_is_kept", () => {
    expect(typeof entryOfForm(http({ headers: "Accept: application/json" }))).toBe("object");
    expect(typeof entryOfForm(stdio({ env: "NODE_ENV=production\nKEY_FILE_DIR=/tmp" }))).toBe(
      "object",
    );
    // A setting about a credential is not one.
    expect(
      typeof entryOfForm(stdio({ env: "AUTH_URL=https://id.example\nTOKEN_ENDPOINT=/oauth" })),
    ).toBe("object");
    expect(typeof entryOfForm(http({ headers: "X-Api-Key: plain" }))).toBe("string");
    // A token by its shape is refused whatever the variable's name.
    expect(typeof entryOfForm(stdio({ env: "X=glpat-abcdefghijkl" }))).toBe("string");
  });

  test("review_missing_secrets_only_for_a_connector_that_needs_one", () => {
    const c = (facts: Partial<ProjectConnectorView["facts"]>): ProjectConnectorView => ({
      id: "gh",
      transport: "http",
      source: "catalog",
      facts: { id: "gh", state: "ready", tools: [], ...facts },
    });
    expect(missingSecrets(c({ state: "needs_secret", detail: "not set: A, B (ask)" }))).toEqual([
      "A",
      "B",
    ]);
    expect(missingSecrets(c({ state: "needs_secret" }))).toEqual([]);
    expect(missingSecrets(c({ state: "ready", detail: "not set: A" }))).toEqual([]);
  });
});

describe("review plugin-dev model: the connector of a plugin version and its id", () => {
  const connector = (id: string, kind: "plugin" | "http", from: string): NodeConnectorView => ({
    id,
    entry: {
      transport:
        kind === "plugin" ? { kind: "plugin", from } : { kind: "http", url: "https://x.y/mcp" },
    },
    secrets: [],
    config: "c",
  });

  test("review_connector_version_only_for_this_plugins_own_source", () => {
    expect(connectorVersion(connector("wx", "plugin", "plugin:wx@v3"), "wx")).toBe(3);
    expect(connectorVersion(connector("wx", "plugin", "plugin:other@v3"), "wx")).toBeUndefined();
    expect(connectorVersion(connector("wx", "plugin", "plugin:wx@v0"), "wx")).toBeUndefined();
    expect(connectorVersion(connector("wx", "plugin", "plugin:wx@v3x"), "wx")).toBeUndefined();
    expect(connectorVersion(connector("wx", "http", ""), "wx")).toBeUndefined();
  });

  test("review_a_connector_of_another_source_under_the_plugins_id_is_never_moved", () => {
    expect(connectorOffer([connector("wx", "http", "")], "wx", 2, true)).toEqual({ kind: "taken" });
    expect(connectorOffer([connector("wx", "plugin", "plugin:x@v1")], "wx", 2, true)).toEqual({
      kind: "taken",
    });
    expect(connectorOffer([connector("wx", "plugin", "plugin:wx@v1")], "wx", 2, true)).toEqual({
      kind: "move",
      from: 1,
    });
    expect(connectorOffer([connector("wx", "plugin", "plugin:wx@v2")], "wx", 2, true)).toEqual({
      kind: "current",
    });
    expect(connectorOffer([], "wx", 2, true)).toEqual({ kind: "add" });
    expect(connectorOffer([], "wx", 2, false)).toEqual({ kind: "none" });
    expect(connectorOffer(undefined, "wx", 2, true)).toEqual({ kind: "none" });
  });

  test("review_plugin_id_ok_and_suggest_from_non_latin_text_and_taken_ids", () => {
    expect(pluginIdOk("ab")).toBe(true);
    expect(pluginIdOk("kodel")).toBe(false);
    expect(pluginIdOk("a")).toBe(false);
    expect(pluginIdOk("Ab")).toBe(false);
    // No latin word: the fallback id, then a free number.
    expect(suggestPluginId("инструменты погоды", [])).toBe("my-tools");
    expect(suggestPluginId("инструменты погоды", ["my-tools", "my-tools-2"])).toBe("my-tools-3");
    expect(suggestPluginId("Make a tool for the Weather forecast API please", [])).toBe(
      "weather-forecast-api",
    );
    expect(suggestPluginId("weather forecast", ["weather-forecast"])).toBe("weather-forecast-2");
    // A leading digit is dropped so the id starts with a letter.
    expect(suggestPluginId("42 jira", [])).toBe("jira");
    const long = suggestPluginId("internationalization localization", []);
    expect(long.length).toBeLessThanOrEqual(24);
    expect(pluginIdOk(long)).toBe(true);
  });
});

describe("review secrets model: expiry", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  const secret = (over: Partial<ProjectSecretView>): ProjectSecretView => ({
    name: "TOKEN",
    set: true,
    agents: false,
    used_by: [],
    ...over,
  });

  test("review_expiry_at_its_edges", () => {
    expect(expiryOf({}, now)).toBe("none");
    expect(expiryOf({ expires_at: now }, now)).toBe("expired");
    expect(expiryOf({ expires_at: now + 1 }, now)).toBe("soon");
    expect(expiryOf({ expires_at: now + EXPIRY_WARN_DAYS * DAY }, now)).toBe("soon");
    expect(expiryOf({ expires_at: now + EXPIRY_WARN_DAYS * DAY + 1 }, now)).toBe("ok");
  });

  test("review_expiry_text_rounds_up_to_at_least_one_day", () => {
    expect(expiryText({}, now)).toBe("");
    expect(expiryText({ expires_at: now }, now)).toBe("expired on 2026-12-11");
    expect(expiryText({ expires_at: now + 1000 }, now)).toBe("runs out in 1 day (2026-12-11)");
    expect(expiryText({ expires_at: now + DAY + 1 }, now)).toBe("runs out in 2 days (2026-12-12)");
    expect(expiryText({ expires_at: now + 30 * DAY }, now)).toBe("until 2027-01-10");
  });

  test("review_secrets_to_warn_are_unset_expired_or_soon", () => {
    expect(
      secretsToWarn(
        [
          secret({ name: "FINE" }),
          secret({ name: "UNSET", set: false }),
          secret({ name: "GONE", expires_at: now - 1 }),
          secret({ name: "SOON", expires_at: now + DAY }),
          secret({ name: "LATER", expires_at: now + 30 * DAY }),
        ],
        now,
      ),
    ).toEqual(["UNSET", "GONE", "SOON"]);
  });

  test("review_expiry_from_input_is_the_end_of_the_day_in_utc", () => {
    expect(expiryFromInput(" 2026-12-31 ")).toBe(Date.UTC(2026, 11, 31, 23, 59, 59));
    for (const bad of ["", "2026-1-01", "31.12.2026", "2026-12-31T00:00", "soon", "2026-13-01"]) {
      expect(expiryFromInput(bad)).toBeUndefined();
    }
  });

  test("review_expiry_from_input_refuses_a_day_that_does_not_exist", () => {
    expect(expiryFromInput("2026-02-31")).toBeUndefined();
    expect(expiryFromInput("2026-02-29")).toBeUndefined();
    expect(expiryFromInput("2028-02-29")).toBe(Date.UTC(2028, 1, 29, 23, 59, 59));
  });
});

describe("review the version card's diff", () => {
  test("review_a_diff_the_node_cut_is_not_called_in_full", () => {
    expect(diffLabel("diff --git a b\n+x\n")).toBe("The changes in full");
    expect(diffLabel("diff --git a b\n+x\n\n… (cut)\n")).toContain("cut short");
  });

  test("review_fail_when_all_lists_every_column_in_order", () => {
    expect(
      failWhenAll({
        kind: "result",
        params: { columns: { a: { enum: ["x", "y"] } }, fail_when: { a: ["y"], b: ["z"] } },
      }).map((f) => f.column),
    ).toEqual(["a", "b"]);
  });
});
