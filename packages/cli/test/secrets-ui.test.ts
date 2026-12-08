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

describe("a secret's row", () => {
  test("e2e_left_secrets_row_keeps_its_facts_on_one_line_and_its_change_on_the_next", async () => {
    const css = await Bun.file(new URL("../../ui/src/app.css", import.meta.url)).text();
    const tsx = await Bun.file(new URL("../../ui/src/secrets.tsx", import.meta.url)).text();
    const rule = (sel: string) => {
      const at = css.indexOf(`${sel} {`);
      return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
    };
    expect(rule(".ws-srow-val.ws-srow-stack")).toContain("flex-direction: column");
    expect(rule(".ws-srow-facts label")).toContain("white-space: nowrap");
    // The inputs and the buttons of a change sit together, after what is known of the secret.
    const facts = tsx.indexOf('class="ws-srow-facts"');
    const edit = tsx.indexOf('class="ws-srow-edit"');
    expect(facts).toBeGreaterThan(-1);
    expect(edit).toBeGreaterThan(facts);
    expect(tsx.indexOf("the agents get it")).toBeLessThan(edit);
    expect(tsx.indexOf('placeholder="expires YYYY-MM-DD"', facts)).toBeGreaterThan(edit);
  });
});
