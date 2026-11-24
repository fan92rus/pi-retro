import assert from "node:assert/strict";
import test from "node:test";
import { scrubSecrets } from "../extension/scrub.ts";

test("scrubs private key blocks", () => {
  const input = [
    "Key below:",
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEowIBAAKCAQEA1234567890abcdef",
    "-----END RSA PRIVATE KEY-----",
    "Done.",
  ].join("\n");

  const out = scrubSecrets(input);
  assert.ok(!out.includes("MIIEowIBAAKCAQEA"));
  assert.ok(out.includes("[REDACTED_PRIVATE_KEY]"));
  assert.ok(out.includes("Done."));
});

test("scrubs JWTs and auth headers", () => {
  const jwt =
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
  const input = `Authorization: Bearer ${jwt}\nAuthorization: Basic dXNlcjpwYXNzMTIzNA==`;
  const out = scrubSecrets(input);

  assert.ok(!out.includes("eyJhbGci"));
  assert.ok(!out.includes("dXNlcjpwYXNzMTIzNA=="));
  assert.ok(out.includes("Authorization: Bearer [REDACTED_AUTH]"));
  assert.ok(out.includes("Authorization: Basic [REDACTED_AUTH]"));
});

test("scrubs provider API keys and tokens", () => {
  const input = [
    "openai=sk-proj-abcdefghijklmnopqrstuvwxyz123456",
    "anthropic=sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234",
    "gh=ghp_1234567890abcdefghij1234567890abcdef",
    "aws=AKIAIOSFODNN7EXAMPLE",
    "openrouter=sk-or-v1-1234567890abcdef1234567890abcdef",
  ].join("\n");

  const out = scrubSecrets(input);
  assert.ok(!out.includes("sk-proj-"));
  assert.ok(!out.includes("sk-ant-"));
  assert.ok(!out.includes("ghp_123456"));
  assert.ok(!out.includes("AKIAIOSFODNN7EXAMPLE"));
  assert.ok(!out.includes("sk-or-v1-"));
});

test("scrubs .env secrets and URL credentials", () => {
  const input = [
    'DATABASE_URL="postgres://admin:supersecretpass@db.example.com:5432/app"',
    "API_KEY=my_very_secret_value_123",
    "PASSWORD='hunter2password'",
    "https://alice:topsecret@git.example.com/repo.git",
  ].join("\n");

  const out = scrubSecrets(input);
  assert.ok(!out.includes("supersecretpass"));
  assert.ok(!out.includes("my_very_secret_value_123"));
  assert.ok(!out.includes("hunter2password"));
  assert.ok(!out.includes("topsecret"));
  assert.ok(out.includes("[REDACTED_SECRET]"));
  assert.ok(out.includes("[REDACTED_CREDENTIALS]@"));
});

test("redacts usernames in home directory paths", () => {
  const input = "Edited /home/raphael/Projekte/pi-retro/file.ts and /Users/alice/dev/app.ts";
  const out = scrubSecrets(input);
  assert.equal(out, "Edited ~/Projekte/pi-retro/file.ts and ~/dev/app.ts");
});
