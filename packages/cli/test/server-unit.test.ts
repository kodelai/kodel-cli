/**
 * A node on a server (stage 2, task 2.2; `docs/daemon.md`, "On a server"): the systemd unit `kodel daemon unit`
 * prints, and the report of `kodel daemon check`.
 */
import { describe, expect, test } from "bun:test";
import type { NodeReadiness } from "@kodel-ai/node-client";
import { readinessLines, systemdUnit, systemdWord, unitPath } from "../src/node/server-unit";

const BASE = {
  exec: "/usr/local/bin/node",
  args: ["/home/me/.local/lib/kodel/kodel.js"],
  programs: ["/usr/bin/git", "/home/me/.local/bin/claude"],
} as const;

describe("the unit", () => {
  test("server_node_user_unit_keeps_the_agents_and_does_not_restart_on_78", () => {
    const unit = systemdUnit({ ...BASE, scope: "user", port: 4317, host: "100.101.102.103" });
    expect(unit).toContain(
      "ExecStart=/usr/local/bin/node /home/me/.local/lib/kodel/kodel.js daemon run --host 100.101.102.103 --port 4317",
    );
    expect(unit).toContain("KillMode=process");
    expect(unit).toContain("RestartPreventExitStatus=78");
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain("WantedBy=default.target");
    expect(unit).toContain("loginctl enable-linger");
    expect(unit).not.toContain("User=");
    expect(unit).toContain(
      "Environment=PATH=/usr/local/bin:/usr/bin:/home/me/.local/bin:/usr/local/sbin:/usr/sbin:/sbin:/bin",
    );
  });

  test("server_node_system_unit_runs_as_the_user_with_the_state_base_and_flags", () => {
    const unit = systemdUnit({
      ...BASE,
      scope: "system",
      user: "kodel",
      port: 4317,
      url: "https://kodel.example.com",
      mcp: true,
      ask: true,
      stateDir: "/var/lib/kodel state",
    });
    expect(unit).toContain("User=kodel");
    expect(unit).toContain("WantedBy=multi-user.target");
    expect(unit).toContain("--url https://kodel.example.com --mcp --ask");
    expect(unit).toContain('Environment="KODEL_STATE_DIR=/var/lib/kodel state"');
    expect(unit).not.toContain("enable-linger");
  });

  test("server_node_unit_words_are_quoted_and_percent_is_doubled", () => {
    expect(systemdWord("/opt/kodel/kodel.js")).toBe("/opt/kodel/kodel.js");
    expect(systemdWord("/opt/my kodel/k.js")).toBe('"/opt/my kodel/k.js"');
    expect(systemdWord('a"b')).toBe('"a\\"b"');
    expect(systemdWord("50%")).toBe("50%%");
    // A folder with ':' cannot go on a PATH; a relative one is no place at all.
    // task_zdxq: an older claude in /usr/bin (git's folder) must not hide the one found in /usr/local/bin.
    expect(
      unitPath("/snap/node/1/bin/node", ["/usr/local/bin/claude", "/usr/bin/git"])
        .split(":")
        .slice(0, 3),
    ).toEqual(["/snap/node/1/bin", "/usr/local/bin", "/usr/bin"]);
    expect(unitPath("/usr/bin/node", ["/odd:dir/claude", "rel/git"])).toBe(
      "/usr/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/sbin:/bin",
    );
  });
});

describe("the report", () => {
  const readiness: NodeReadiness = {
    ready: false,
    checked_at: 0,
    groups: [
      {
        title: "Engines",
        items: [
          { id: "engine:claude", label: "claude", state: "ok", value: "2.1.0" },
          {
            id: "signed_in:claude",
            label: "claude signed in",
            state: "problem",
            fix: "run `claude auth login`",
          },
          { id: "engine:codex", label: "codex", state: "off", value: "not installed", fix: "x" },
        ],
      },
      {
        title: "app",
        project: "app",
        items: [{ id: "repo:app", label: "Git reaches origin", state: "ok", value: "git@h:a" }],
      },
    ],
  };

  test("server_node_check_prints_a_mark_a_line_and_the_fix_under_a_problem_only", () => {
    const lines = readinessLines(readiness, false);
    expect(lines[0]).toBe("Engines");
    expect(lines).toContain("      → run `claude auth login`");
    expect(lines.some((l) => l.includes("→ x"))).toBe(false);
    expect(lines).toContain("project app");
    expect(lines.at(-1)).toContain("✗ the node cannot work on its own yet: 1 thing");
    expect(lines.join("\n")).not.toContain("\x1b[");
    expect(readinessLines({ ...readiness, ready: true }, true).at(-1)).toContain("\x1b[32m✓");
  });
});

describe("the unit's self-update (TASK-7P95)", () => {
  test("task_7p95_unit_runs_the_node_with_its_self_update_channel", () => {
    const unit = systemdUnit({ ...BASE, scope: "user", port: 4317, selfUpdate: "stable" });
    expect(unit).toContain(
      "ExecStart=/usr/local/bin/node /home/me/.local/lib/kodel/kodel.js daemon run --port 4317 --self-update stable",
    );
  });
});
