/** TASK-PSBC: the Secrets screen of a project works out its warnings without drawing (`packages/ui`). */
import { describe, expect, test } from "bun:test";
import type { ProjectSecretView } from "@kodel-ai/node-client";
import {
  expiryFromInput,
  expiryOf,
  expiryText,
  secretsToWarn,
  usedByText,
} from "../../ui/src/secrets-model";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-06T12:00:00Z");
const secret = (over: Partial<ProjectSecretView>): ProjectSecretView => ({
  name: "GITHUB_TOKEN",
  set: true,
  agents: true,
  used_by: ["plugin:github-issues", "agents"],
  ...over,
});

describe("the Secrets screen", () => {
  test("psbc_a_secret_is_warned_about_a_week_before_its_end_and_after_it", () => {
    expect(expiryOf(secret({}), NOW)).toBe("none");
    expect(expiryOf(secret({ expires_at: NOW + 30 * DAY }), NOW)).toBe("ok");
    expect(expiryOf(secret({ expires_at: NOW + 7 * DAY }), NOW)).toBe("soon");
    expect(expiryOf(secret({ expires_at: NOW - 1 }), NOW)).toBe("expired");
    expect(expiryText(secret({ expires_at: NOW + 3 * DAY }), NOW)).toBe(
      "runs out in 3 days (2026-12-09)",
    );
    expect(expiryText(secret({ expires_at: NOW - DAY }), NOW)).toBe("expired on 2026-12-05");
    expect(expiryText(secret({ expires_at: NOW + 60 * DAY }), NOW)).toBe("until 2027-02-04");
    expect(
      secretsToWarn(
        [
          secret({ name: "A", expires_at: NOW - 1 }),
          secret({ name: "B", expires_at: NOW + 60 * DAY }),
          secret({ name: "C", set: false }),
          secret({ name: "D", expires_at: NOW + DAY }),
        ],
        NOW,
      ),
    ).toEqual(["A", "C", "D"]);
  });

  test("psbc_who_uses_a_secret_is_said_by_its_name", () => {
    expect(usedByText(["plugin:github-issues", "agents"])).toBe("plugin github-issues, the agents");
    expect(usedByText([])).toBe("nothing yet");
  });

  test("psbc_an_expiry_is_typed_as_a_date", () => {
    expect(expiryFromInput("2027-01-31")).toBe(Date.parse("2027-01-31T23:59:59Z"));
    for (const bad of ["", "31.01.2027", "2027-1-31", "soon"]) {
      expect(expiryFromInput(bad)).toBeUndefined();
    }
  });
});
