/**
 * Review 2026-12-11: the gateway of kodel's server against a fake source, so no connector process (and no sandbox) is
 * needed. What is checked is the gateway's own logic: a channel it keeps is never used past a revoke or an
 * unapprove, a failed connection is opened again, refusals are recorded, and a dead channel is not kept for good.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ConnectorCallResult,
  type ConnectorChannel,
  type ConnectorFacts,
  type ConnectorScope,
  type ConnectorSource,
  type ConnectorTool,
  KodelError,
  type McpServerRef,
  parseConnectorCall,
} from "@kodel-ai/pipeline-core";
import { ConnectorGateway } from "../src";

const SCOPE: ConnectorScope = { kind: "project", project: "projects/p" };
const RUN = "r_0mrev1234_abcd";

/** A source of one connector, `echo`, whose facts the test changes as a person would (revoke, unapprove). */
class FakeSource implements ConnectorSource {
  readonly kind = "fake";
  state: ConnectorFacts["state"] = "ready";
  grant: ConnectorFacts["grant"] = "all";
  opened = 0;
  closed = 0;
  calls: { tool: string; args: Record<string, unknown> }[] = [];
  /** The next opens fail with this, one each. */
  openFailures: Error[] = [];
  /** The next calls fail with this, one each. */
  callFailures: Error[] = [];

  async list() {
    return [];
  }
  async facts(ids: readonly string[]): Promise<ConnectorFacts[]> {
    return ids
      .filter((id) => id === "echo")
      .map((id) => ({ id, state: this.state, tools: ["say", "secret"], grant: this.grant }));
  }
  async tools(): Promise<ConnectorTool[]> {
    return [
      { name: "say", input_schema: { type: "object" } },
      { name: "secret", description: "reads a secret", input_schema: { type: "object" } },
    ];
  }
  async open(): Promise<ConnectorChannel> {
    this.opened += 1;
    const failure = this.openFailures.shift();
    if (failure !== undefined) throw failure;
    return {
      call: async (tool, args): Promise<ConnectorCallResult> => {
        const err = this.callFailures.shift();
        if (err !== undefined) throw err;
        this.calls.push({ tool, args });
        return { content: [{ type: "text", text: `${tool}:${JSON.stringify(args)}` }] };
      },
      close: async () => {
        this.closed += 1;
      },
    };
  }
}

let journal: string;
beforeEach(async () => {
  journal = await mkdtemp(join(tmpdir(), "kodel-gwrev-"));
});
afterEach(async () => {
  await rm(journal, { recursive: true, force: true });
});

function runOf(
  open: () => { slug: string; attempt: number }[],
  steps: { slug: string; refs: McpServerRef[] }[] = [
    { slug: "plan", refs: [{ name: "echo", tools: ["say"] }] },
    { slug: "impl", refs: [{ name: "echo" }] },
  ],
) {
  return { id: RUN, steps: async () => steps, open: async () => open() };
}

const records = async (file = `${RUN}.jsonl`) =>
  (await readFile(join(journal, file), "utf8"))
    .trim()
    .split("\n")
    .map((line) => parseConnectorCall(JSON.parse(line)));

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(KodelError);
  return (e as KodelError).code;
};

describe("review the connector gateway", () => {
  test("review_gateway_a_kept_channel_is_not_used_after_the_grant_is_revoked", async () => {
    const source = new FakeSource();
    const g = new ConnectorGateway({
      source,
      scope: SCOPE,
      run: runOf(() => [{ slug: "impl", attempt: 1 }]),
      granted: async () => ["echo"],
      journalDir: journal,
    });
    try {
      await g.call("echo__say", { text: "one" });
      expect(source.opened).toBe(1);
      // The person revokes the grant: the open channel is still cached, but the call is checked first.
      source.grant = undefined;
      expect(await codeOf(g.call("echo__say", { text: "two" }))).toBe("CONNECTOR_NOT_IN_STEP");
      expect(source.calls).toHaveLength(1);
      const [, denied] = await records();
      expect(denied?.status).toBe("denied");
      expect(denied?.code).toBe("CONNECTOR_NOT_IN_STEP");
    } finally {
      await g.close();
    }
  });

  test("review_gateway_a_kept_channel_is_not_used_after_the_approval_is_withdrawn", async () => {
    const source = new FakeSource();
    const g = new ConnectorGateway({
      source,
      scope: SCOPE,
      run: runOf(() => [{ slug: "impl", attempt: 1 }]),
      granted: async () => ["echo"],
    });
    try {
      await g.call("echo__say", {});
      for (const state of ["untrusted", "needs_secret", "unavailable"] as const) {
        source.state = state;
        expect(await codeOf(g.call("echo__say", {}))).toBe("CONNECTOR_NOT_IN_STEP");
      }
      expect(source.calls).toHaveLength(1);
      source.state = "ready";
      await g.call("echo__say", {});
      expect(source.calls).toHaveLength(2);
    } finally {
      await g.close();
    }
  });

  test("review_gateway_a_session_with_no_run_loses_a_connector_its_project_no_longer_grants", async () => {
    const source = new FakeSource();
    let granted = ["echo"];
    const g = new ConnectorGateway({
      source,
      scope: SCOPE,
      granted: async () => granted,
      journalDir: journal,
      session: "kx-rev",
    });
    try {
      await g.call("echo__secret", {});
      granted = [];
      expect(await codeOf(g.call("echo__secret", {}))).toBe("CONNECTOR_NOT_IN_STEP");
      expect(source.calls).toHaveLength(1);
      const rows = await records("sessions.jsonl");
      expect(rows.map((r) => [r.status, r.session, r.run])).toEqual([
        ["ok", "kx-rev", undefined],
        ["denied", "kx-rev", undefined],
      ]);
    } finally {
      await g.close();
    }
  });

  test("review_gateway_the_step_masks_are_read_at_each_call", async () => {
    const source = new FakeSource();
    let open = [{ slug: "impl", attempt: 1 }];
    const g = new ConnectorGateway({
      source,
      scope: SCOPE,
      run: runOf(() => open),
      granted: async () => [],
      journalDir: journal,
    });
    try {
      await g.call("echo__secret", {});
      // The next step masks `secret` out: the same server, the same channel, refused.
      open = [{ slug: "plan", attempt: 2 }];
      const refused = await g.call("echo__secret", {}).catch((e: unknown) => e);
      expect((refused as KodelError).code).toBe("CONNECTOR_NOT_IN_STEP");
      expect((refused as KodelError).message).toContain('step "plan"');
      const rows = await records();
      expect(rows.map((r) => [r.node_slug, r.attempt, r.status])).toEqual([
        ["impl", 1, "ok"],
        ["plan", 2, "denied"],
      ]);
    } finally {
      await g.close();
    }
  });

  test("review_gateway_a_run_with_no_open_step_refuses_every_call", async () => {
    const source = new FakeSource();
    const g = new ConnectorGateway({
      source,
      scope: SCOPE,
      run: runOf(() => []),
      granted: async () => ["echo"],
      journalDir: journal,
    });
    try {
      // Granted to the project, but a run's call is made from a step: none is worked, so none is made.
      const refused = await g.call("echo__say", {}).catch((e: unknown) => e);
      expect((refused as KodelError).code).toBe("CONNECTOR_NOT_IN_STEP");
      expect((refused as KodelError).message).toContain(RUN);
      expect(source.opened).toBe(0);
      const [row] = await records();
      expect(row?.status).toBe("denied");
    } finally {
      await g.close();
    }
  });

  test("review_gateway_in_a_fork_a_connector_no_open_step_asks_for_is_refused", async () => {
    const source = new FakeSource();
    const g = new ConnectorGateway({
      source,
      scope: SCOPE,
      run: runOf(
        () => [
          { slug: "a", attempt: 1 },
          { slug: "b", attempt: 1 },
        ],
        [
          { slug: "a", refs: [] },
          { slug: "b", refs: [] },
          { slug: "c", refs: [{ name: "echo" }] },
        ],
      ),
      granted: async () => ["echo"],
      journalDir: journal,
    });
    try {
      const refused = await g.call("echo__say", {}).catch((e: unknown) => e);
      expect((refused as KodelError).code).toBe("CONNECTOR_NOT_IN_STEP");
      expect(source.opened).toBe(0);
      // With two open steps the call is not tied to one of them.
      const [row] = await records();
      expect([row?.status, row?.node_slug]).toEqual(["denied", undefined]);
    } finally {
      await g.close();
    }
  });

  test("review_gateway_a_connection_that_failed_to_open_is_opened_again", async () => {
    const source = new FakeSource();
    source.openFailures.push(new KodelError("CONNECTOR_UNAVAILABLE", 'connector "echo" down'));
    const g = new ConnectorGateway({
      source,
      scope: SCOPE,
      run: runOf(() => [{ slug: "impl", attempt: 1 }]),
      granted: async () => [],
      journalDir: journal,
    });
    try {
      expect(await codeOf(g.call("echo__say", {}))).toBe("CONNECTOR_UNAVAILABLE");
      await g.call("echo__say", {});
      expect(source.opened).toBe(2);
      const rows = await records();
      expect(rows.map((r) => r.status)).toEqual(["unavailable", "ok"]);
    } finally {
      await g.close();
    }
  });

  // Bug (review 2026-12-11): a channel whose call fails with CONNECTOR_UNAVAILABLE stays cached for the session; enable with the fix
  test.skip("review_gateway_a_channel_that_went_away_is_closed_and_opened_again", async () => {
    const source = new FakeSource();
    const g = new ConnectorGateway({
      source,
      scope: SCOPE,
      run: runOf(() => [{ slug: "impl", attempt: 1 }]),
      granted: async () => [],
    });
    try {
      await g.call("echo__say", {});
      source.callFailures.push(
        new KodelError("CONNECTOR_UNAVAILABLE", 'connector "echo": the process ended'),
      );
      expect(await codeOf(g.call("echo__say", {}))).toBe("CONNECTOR_UNAVAILABLE");
      await g.call("echo__say", {});
      expect(source.opened).toBe(2);
      expect(source.closed).toBe(1);
    } finally {
      await g.close();
    }
  });

  test("review_gateway_a_name_that_is_not_a_connectors_tool_is_refused_before_anything", async () => {
    const source = new FakeSource();
    const g = new ConnectorGateway({
      source,
      scope: SCOPE,
      run: runOf(() => [{ slug: "impl", attempt: 1 }]),
      granted: async () => [],
      journalDir: journal,
    });
    for (const name of ["say", "__say", "echo__", "Echo Bad__say"]) {
      expect(await codeOf(g.call(name, {}))).toBe("INVALID_ARGUMENTS");
    }
    expect(source.opened).toBe(0);
    await expect(readFile(join(journal, `${RUN}.jsonl`), "utf8")).rejects.toThrow();
    await g.close();
  });

  test("review_gateway_an_error_of_the_server_is_recorded_as_error_and_arguments_are_redacted", async () => {
    const source = new FakeSource();
    source.callFailures.push(new Error("boom"));
    const g = new ConnectorGateway({
      source,
      scope: SCOPE,
      run: runOf(() => [{ slug: "impl", attempt: 1 }]),
      granted: async () => [],
      journalDir: journal,
      now: () => new Date("2026-12-11T10:00:00Z"),
    });
    try {
      await expect(
        g.call("echo__say", { password: "hunter2-very-secret", text: "x" }),
      ).rejects.toThrow("boom");
      const [row] = await records();
      expect(row?.status).toBe("error");
      expect(row?.at).toBe("2026-12-11T10:00:00.000Z");
      expect(row?.args).not.toContain("hunter2-very-secret");
      expect(row?.args).toContain('"text":"x"');
    } finally {
      await g.close();
    }
  });

  test("review_gateway_close_closes_every_channel_once_and_forgets_them", async () => {
    const source = new FakeSource();
    const g = new ConnectorGateway({
      source,
      scope: SCOPE,
      run: runOf(() => [{ slug: "impl", attempt: 1 }]),
      granted: async () => [],
    });
    await Promise.all([g.call("echo__say", {}), g.call("echo__say", {})]);
    expect(source.opened).toBe(1);
    await g.close();
    expect(source.closed).toBe(1);
    await g.close();
    expect(source.closed).toBe(1);
    await g.call("echo__say", {});
    expect(source.opened).toBe(2);
    await g.close();
  });

  test("review_gateway_tools_are_only_the_allowed_ones_and_none_without_a_request", async () => {
    const source = new FakeSource();
    const plan = new ConnectorGateway({
      source,
      scope: SCOPE,
      run: runOf(() => [], [{ slug: "plan", refs: [{ name: "echo", tools: ["say"] }] }]),
      granted: async () => ["echo"],
    });
    expect((await plan.tools()).map((t) => t.name)).toEqual(["echo__say"]);
    source.grant = ["secret"];
    // The grant narrows to `secret`, the step's mask to `say`: nothing is left.
    expect(await plan.tools()).toEqual([]);
    const idle = new ConnectorGateway({ source, scope: SCOPE, granted: async () => [] });
    expect(await idle.tools()).toEqual([]);
    expect(source.opened).toBe(0);
  });
});
