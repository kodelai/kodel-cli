import { describe, expect, test } from "bun:test";
import {
  COMPLETED_TEXT_LIMIT,
  compileRules,
  entropy,
  redactCompleted,
  redactDeep,
  redactText,
  STREAM_HOLD_LIMIT,
  STREAM_MIN_MARGIN,
  setKnownSecrets,
  streamMargin,
  streamRedactor,
} from "../src";

// Reference secrets, assembled at run time so this file does not trip secret scanners.
const join = (...parts: string[]) => parts.join("");
const SECRETS: Record<string, string> = {
  "aws-key": join("AKIA", "IOSFODNN7EXAMPLE"),
  "github-token": join("ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"),
  "github-fine-grained": join(
    "github_pat_",
    "11ABCDEFG0abcdefghijkl_mnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOP",
  ),
  "slack-token": join("xox", "b-123456789012-abcdefghijklmno"),
  "api-key": join("sk-", "ant-api03-AbCdEfGhIjKlMnOpQrStUvWx"),
  "stripe-key": join("sk_", "live_", "51HabcDEFghiJKLmnoPQRstu"),
  "google-key": join("AIza", "SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q"),
  jwt: join(
    "eyJhbGciOiJIUzI1NiJ9",
    ".",
    "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
    ".",
    "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
  ),
  "private-key": join(
    "-----BEGIN RSA PRIVATE ",
    "KEY-----\nMIIEowIBAAKCAQEA\nabc123\n-----END RSA PRIVATE ",
    "KEY-----",
  ),
};

describe("redactText: known secrets", () => {
  for (const [name, secret] of Object.entries(SECRETS)) {
    test(`${name} is removed and named`, () => {
      const out = redactText(`before ${secret} after`);
      expect(out).not.toContain(secret);
      expect(out).toContain(`[REDACTED:${name.replace("github-fine-grained", "github-token")}]`);
      expect(out.startsWith("before ")).toBe(true);
      expect(out.endsWith(" after")).toBe(true);
    });
  }

  test("a secret in the middle of a log line, a JSON string and a shell command", () => {
    const secret = SECRETS["github-token"] as string;
    expect(redactText(`curl -H "Authorization: token ${secret}" https://x`)).not.toContain(secret);
    expect(redactText(JSON.stringify({ log: `used ${secret} here` }))).not.toContain(secret);
    expect(redactText(`GITHUB_TOKEN=${secret} npm publish`)).not.toContain(secret);
  });

  test("several secrets in one text are all removed", () => {
    const text = `${SECRETS["aws-key"]} and ${SECRETS["slack-token"]} and ${SECRETS["jwt"]}`;
    const out = redactText(text);
    for (const name of ["aws-key", "slack-token", "jwt"])
      expect(out).not.toContain(SECRETS[name] as string);
  });
});

describe("redactText: assignments, URLs and headers", () => {
  test("the value goes, the name stays", () => {
    expect(redactText("password = hunter22")).toBe("password = [REDACTED:assignment]");
    expect(redactText('{"api_key": "abcd1234efgh"}')).toBe('{"api_key": "[REDACTED:assignment]"}');
    expect(redactText("DB_PASSWORD=s3cretvalue")).toContain("[REDACTED:assignment]");
    expect(redactText("TOKEN: abcdef123456")).toBe("TOKEN: [REDACTED:assignment]");
  });

  test("names that merely contain a secret word still count, plain numbers do not", () => {
    expect(redactText("githubToken: abcdef123456")).toBe("githubToken: [REDACTED:assignment]");
    expect(redactText("my-api-key=Zx81-ab")).toContain("[REDACTED:assignment]");
    expect(redactText("max_tokens=100000")).toBe("max_tokens=100000");
    expect(redactText("Authorization: Basic")).toBe("Authorization: Basic");
  });

  test("e2e_redact_a_secret_word_inside_another_word_names_no_secret", () => {
    // A commit trailer: "auth" is part of "Authored".
    const trailer = "Co-Authored-By: Claude <noreply@anthropic.com>";
    expect(redactText(trailer)).toBe(trailer);
    for (const line of [
      "author: someone-else",
      "tokenizer: sentencepiece",
      "secretary=Jane-Doe",
      "AUTHORED_BY=reviewer",
    ]) {
      expect(redactText(line)).toBe(line);
    }
    // A secret word that ends where a part of the name ends still counts.
    for (const line of [
      "authToken: abcdef123456",
      "AUTH=abcdef123456",
      "oauth_token=abcdef123456",
      "GITHUB_TOKEN_VALUE=abcdef123456",
      "client_secrets=abcdef123456",
      "x-auth-key: abcdef123456",
      "privateKey=abcdef123456",
    ]) {
      expect(redactText(line), line).toContain("[REDACTED:");
    }
  });

  test("fhxb_json_numbers_and_literals_are_not_assignments", () => {
    // what an engine's usage says in JSON text: a number or a literal ends at a brace or a bracket too
    const usage = '{"usage":{"ephemeral_1h_input_tokens":15602},"estimated_tokens":null}}';
    expect(redactText(usage)).toBe(usage);
    expect(redactText('[{"auth":true},{"auth":false}]')).toBe('[{"auth":true},{"auth":false}]');
    expect(redactText('{"token":"abcdef123456"}')).toBe('{"token":"[REDACTED:assignment]"}');
    expect(redactText("token=nullable9")).toBe("token=[REDACTED:assignment]");
    // a number before an escaped newline of JSON text
    const escaped = JSON.stringify({ text: "<usage>subagent_tokens: 5227\ntool_uses: 1" });
    expect(redactText(escaped)).toBe(escaped);
  });

  test("short values and ordinary words are left alone", () => {
    expect(redactText("token: 5")).toBe("token: 5");
    expect(redactText("the password policy is documented")).toBe(
      "the password policy is documented",
    );
    expect(redactText("tokens used: 120")).toBe("tokens used: 120");
  });

  test("the password in a URL goes, the rest stays readable", () => {
    expect(redactText("clone https://alice:p4ssw0rd@github.com/x/y.git")).toBe(
      "clone https://alice:[REDACTED:url-password]@github.com/x/y.git",
    );
    expect(redactText("postgres://app:topsecret1@db:5432/main")).toContain(
      "app:[REDACTED:url-password]@db",
    );
    expect(redactText("https://github.com/x/y.git")).toBe("https://github.com/x/y.git");
  });

  test("bearer tokens", () => {
    expect(redactText("Authorization: Bearer abcdefghijklmnop1234")).toBe(
      "Authorization: Bearer [REDACTED:bearer]",
    );
  });
});

describe("redactText: stays fast on hostile input", () => {
  // Text from the agent is scanned in the server's own process; a quadratic rule froze it.
  test("a long run of name characters is scanned in linear time", () => {
    for (const text of ["a".repeat(200_000), "a-".repeat(100_000), `${"token".repeat(40_000)} x`]) {
      const started = performance.now();
      redactText(text);
      expect(performance.now() - started).toBeLessThan(1_500);
    }
  });

  const fill = (unit: string, size: number): string =>
    unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  const timed = (work: () => void): number => {
    const began = performance.now();
    work();
    return performance.now() - began;
  };
  for (const [name, make] of [
    ["private key headers with no footer", (n: number) => fill("-----BEGIN PRIVATE KEY-----\n", n)],
    ["first parts of a token in one word", (n: number) => fill("-eyJaaaaaaaa", n)],
    [
      "first parts of a token, then a long second part",
      (n: number) => `${fill("eyJaaaaaaaa-", n / 2)}.${fill("b", n / 2)}`,
    ],
  ] as const) {
    test(`${name} are scanned in linear time`, () => {
      const small = timed(() => redactText(make(64 * 1024)));
      const large = timed(() => redactText(make(512 * 1024)));
      // eight times the text: eight times the time when linear, sixty-four when quadratic
      expect(large, `${small} ms for 64 KiB`).toBeLessThan(24 * Math.max(small, 10));
    }, 120_000);
  }

  test("the rules that were made linear find what they found before", () => {
    const key = "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----";
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N";
    expect(redactText(`a ${key} b ${key} c`)).toBe(
      "a [REDACTED:private-key] b [REDACTED:private-key] c",
    );
    // a header with no footer after it stays, and so does what follows it
    const open = `x ${key} y -----BEGIN PRIVATE KEY-----\nabc -----BEGIN PRIVATE KEY-----\n`;
    expect(redactText(open)).toBe(
      "x [REDACTED:private-key] y -----BEGIN PRIVATE KEY-----\nabc -----BEGIN PRIVATE KEY-----\n",
    );
    // a header, a second header, one footer: all of it is one key
    expect(redactText(`-----BEGIN PRIVATE KEY-----\nab\n${key}!`)).toBe("[REDACTED:private-key]!");
    expect(redactText(`t=${jwt} u`)).toBe("t=[REDACTED:jwt] u");
    expect(redactText(`x-${jwt}`)).toBe("x-[REDACTED:jwt]");
    // a first part alone is no token; one that begins inside a word that is none is still found
    expect(redactText("eyJhbGciOiJIUzI1NiJ9 and eyJhbGciOiJIUzI1NiJ9.short.x")).toBe(
      "eyJhbGciOiJIUzI1NiJ9 and eyJhbGciOiJIUzI1NiJ9.short.x",
    );
    expect(redactText(`eyJab-${jwt}`)).toBe("[REDACTED:jwt]");
    expect(redactText(`eyJabcdefgh.x ${jwt}`)).toBe("eyJabcdefgh.x [REDACTED:jwt]");
  });

  test("a secret after a long name is still found", () => {
    expect(redactText(`${"x".repeat(50)}_password=hunter22abc`)).toContain("[REDACTED:assignment]");
  });
});

describe("redactText: leaves ordinary text alone", () => {
  const harmless = [
    "Error: cannot find module './limit' in packages/pipeline-core/src/limit.ts:42",
    "commit 3a105aa9c4e1b7f2d8a6e0b5c3d1f9a7e2b4c6d8",
    "id 6f1c2a3e-8b4d-4c5e-9a7f-1d2e3f4a5b6c",
    "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    "https://example.com/docs/plans/add_login_rate_limit.md",
    "12 passed, 1 failed in 3.2s",
    "The quick brown fox jumps over the lazy dog, again and again and again",
    "packages/pipeline-core/test/pipeline.test.ts",
  ];
  for (const text of harmless) {
    test(text.slice(0, 40), () => expect(redactText(text)).toBe(text));
  }
});

describe("redactText: entropy", () => {
  test("a long random-looking word is removed", () => {
    const blob = "Zk3Pq9XvT2mW8nL5aR7cY1bH4dF6gJ0sQeUiOyVu";
    expect(redactText(`secret blob ${blob}`)).toContain("[REDACTED:high-entropy]");
  });

  test("a long word with low entropy is kept", () => {
    const word = "aaaaaaaaaabbbbbbbbbbccccccccccAAAA1111";
    expect(redactText(word)).toBe(word);
  });

  test("entropy of simple strings", () => {
    expect(entropy("aaaa")).toBe(0);
    expect(entropy("ab")).toBe(1);
  });
});

describe("custom rules", () => {
  test("a project rule applies on top of the built-ins", () => {
    const rules = compileRules([{ name: "ticket", pattern: "ACME-\\d{4}" }]);
    expect(redactText("see ACME-1234 for details", rules)).toBe(
      "see [REDACTED:ticket] for details",
    );
    expect(redactText(`see ${SECRETS["aws-key"]}`, rules)).toContain("[REDACTED:aws-key]");
  });

  test("an invalid pattern is reported with the rule name, not silently ignored", () => {
    expect(() => compileRules([{ name: "broken", pattern: "(" }])).toThrow(
      'redaction rule "broken"',
    );
  });
});

describe("redactDeep", () => {
  test("every string inside objects and arrays, but not keys or other values", () => {
    const secret = SECRETS["aws-key"] as string;
    const value = {
      [secret]: 1,
      list: [`key ${secret}`, 3, null, true],
      nested: { a: `x ${secret}` },
    };
    const out = redactDeep(value) as Record<string, unknown>;
    expect(JSON.stringify(out)).not.toContain(`key ${secret}`);
    expect(out.list).toEqual(["key [REDACTED:aws-key]", 3, null, true]);
    expect((out.nested as { a: string }).a).toBe("x [REDACTED:aws-key]");
  });

  test("does not modify its input", () => {
    const value = { a: SECRETS["aws-key"] as string };
    redactDeep(value);
    expect(value.a).toBe(SECRETS["aws-key"] as string);
  });

  test("is idempotent", () => {
    const once = redactText(`${SECRETS["jwt"]} password = hunter22 ${SECRETS["aws-key"]}`);
    expect(redactText(once)).toBe(once);
  });
});

/** What a sink gets of a stream: each piece the redactor releases, then what the end of the stream releases. */
const released = (chunks: string[], margin = STREAM_MIN_MARGIN): string[] => {
  const stream = streamRedactor([], margin);
  const pieces = chunks.map((chunk) => stream.push(chunk)).filter((piece) => piece !== "");
  const rest = stream.flush();
  return rest === "" ? pieces : [...pieces, rest];
};
/** Words of ordinary text, so a stream has whitespace to cut at. */
const prose = (chars: number): string =>
  "lorem ipsum dolor sit amet ".repeat(Math.ceil(chars / 27)).slice(0, chars);
/** Text cut into deltas of `size` characters, as an engine streams it. */
const deltas = (text: string, size: number): string[] => {
  const out: string[] = [];
  for (let at = 0; at < text.length; at += size) out.push(text.slice(at, at + size));
  return out;
};
const leaks = (pieces: string[], secret: string): boolean =>
  pieces.some((piece) => piece.includes(secret.slice(0, 8)) || piece.includes(secret.slice(-8)));

describe("streamed text: one rule for every sink (TASK-FHXB)", () => {
  test("fhxb_sdk_secret_split_across_deltas_never_reaches_a_sink: the redactor part", () => {
    const secret = SECRETS["github-token"] as string;
    // whole, in one delta among others
    const whole = `${prose(3000)} token ${secret} ${prose(3000)}`;
    const one = released(deltas(whole, 700));
    expect(leaks(one, secret)).toBe(false);
    expect(one.join("")).toBe(redactText(whole));
    expect(one.length).toBeGreaterThan(1); // it streams: not all of it waits for the end
    // split across two deltas, at every place inside the secret
    for (let cut = 1; cut < secret.length; cut += 5) {
      const text = `${prose(2000)} ${secret} ${prose(2000)}`;
      const at = text.indexOf(secret) + cut;
      const pieces = released([text.slice(0, at), text.slice(at)]);
      expect(leaks(pieces, secret), `cut at ${cut}`).toBe(false);
      expect(pieces.join("")).toBe(redactText(text));
    }
    // a margin shorter than a match: the boundary is moved back so that it cuts no match
    const assignment = `${prose(100)} DB_PASSWORD= hunter2hunter2 ${prose(100)}`;
    for (let size = 1; size < 40; size += 3) {
      const pieces = released(deltas(assignment, size), 8);
      expect(pieces.join(""), `deltas of ${size}`).toBe(redactText(assignment));
      expect(pieces.some((p) => p.includes("hunter2"))).toBe(false);
    }
    // the margin covers the longest secret of the environment
    expect(streamMargin([])).toBe(1024);
    expect(streamMargin([10, 4000, 20])).toBe(4001);
    expect(STREAM_MIN_MARGIN).toBe(1024);
  });

  test("fhxb_sdk_secret_split_across_deltas_never_reaches_a_sink: at the 32 KiB boundary", () => {
    const secret = SECRETS["api-key"] as string;
    // the completed text is redacted whole, then cut: a secret across the cut is gone from both sides
    // the tag is shorter than the secret: a secret that ends past the limit fits once it is redacted
    const text = `${"a ".repeat((COMPLETED_TEXT_LIMIT - 20) / 2)}${secret}`;
    expect(text.indexOf(secret)).toBeLessThan(COMPLETED_TEXT_LIMIT);
    expect(text.indexOf(secret) + secret.length).toBeGreaterThan(COMPLETED_TEXT_LIMIT);
    const completed = redactCompleted(text);
    expect(completed.text).not.toContain(secret.slice(0, 8));
    expect(completed.truncated).toBeUndefined(); // redacted, it fits
    const long = `${prose(COMPLETED_TEXT_LIMIT - 10)} ${secret} ${prose(COMPLETED_TEXT_LIMIT)}`;
    const cut = redactCompleted(long);
    expect(cut.truncated).toBe(true);
    expect(new TextEncoder().encode(cut.text).length).toBeLessThanOrEqual(COMPLETED_TEXT_LIMIT);
    expect(cut.text).not.toContain(secret.slice(0, 8));
    expect(redactText(long).startsWith(cut.text)).toBe(true);
    // the cut never splits a character
    const wide = redactCompleted("é".repeat(COMPLETED_TEXT_LIMIT));
    expect(wide).toMatchObject({ truncated: true });
    expect(new TextEncoder().encode(wide.text).length).toBe(COMPLETED_TEXT_LIMIT);
    expect(redactCompleted("short")).toEqual({ text: "short" });
    // a stream with the secret across the 32 KiB mark
    const streamed = `${prose(32 * 1024 - 20)} ${secret} ${prose(5000)}`;
    const pieces = released(deltas(streamed, 997));
    expect(leaks(pieces, secret)).toBe(false);
    expect(pieces.join("")).toBe(redactText(streamed));
  });

  test("fhxb_sdk_secret_split_across_deltas_never_reaches_a_sink: no whitespace, and an open private key, past 64 KiB", () => {
    // no place to cut: nothing is released, and at the limit the stream gives up and stops growing
    const word = "x".repeat(STREAM_HOLD_LIMIT + 8192);
    const flat = streamRedactor();
    const out: string[] = [];
    for (const chunk of deltas(word, 1000)) out.push(flat.push(chunk));
    expect(out.join("")).toBe("");
    expect(flat.stopped()).toBe(true);
    expect(flat.held()).toBe(0);
    expect(flat.push("more text ".repeat(500))).toBe("");
    expect(flat.held()).toBe(0);
    // what was held is not released at the end either: the completed event carries the text
    expect(flat.flush()).toBe("");

    // a private key header without its footer holds the stream, whitespace or not
    const key = SECRETS["private-key"] as string;
    const header = key.slice(0, key.indexOf("\n") + 1);
    const opened = `${prose(4000)} ${header}${"MIIEowIBAAKCAQEA abc123\n".repeat(4000)}`;
    const held = streamRedactor();
    const pieces: string[] = [];
    for (const chunk of deltas(opened, 512)) pieces.push(held.push(chunk));
    const before = pieces.join("");
    expect(before).not.toContain("MIIEow");
    expect(before).not.toContain("BEGIN RSA");
    expect(opened.startsWith(before)).toBe(true); // what went is the prose before the header
    expect(held.stopped()).toBe(true);
    expect(held.held()).toBe(0);
    expect(held.flush()).toBe("");

    // a key that closes is released redacted, as one piece with what follows it
    const closed = `${prose(3000)} ${key} ${prose(3000)}`;
    const done = released(deltas(closed, 100));
    expect(done.join("")).toBe(redactText(closed));
    expect(done.join("")).not.toContain("MIIEow");
  });
});

describe("known secrets (TASK-PSBC)", () => {
  test("psbc_a_known_secret_is_redacted_everywhere_as_a_literal", () => {
    setKnownSecrets(["plain-value/with+signs-1", "short"]);
    try {
      expect(redactText("value plain-value/with+signs-1 end")).toBe("value [REDACTED:secret] end");
      // As a JSON writer escapes it.
      expect(redactText(JSON.stringify({ v: "plain-value/with+signs-1" }))).not.toContain(
        "with+signs",
      );
      expect(redactText('"plain-value\\/with+signs-1"')).not.toContain("with+signs");
      // A value too short to be told from a word is left to the other rules.
      expect(redactText("short words")).toBe("short words");
      expect(redactDeep({ a: ["x plain-value/with+signs-1"] })).toEqual({
        a: ["x [REDACTED:secret]"],
      });
    } finally {
      setKnownSecrets([]);
    }
    expect(redactText("plain-value/with+signs-1")).toBe("plain-value/with+signs-1");
  });
});
