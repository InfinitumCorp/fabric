// Store launch rule 0 (2026-12-03): Amazon Cognito is not offered anywhere in the app's sign-in code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "fixtures" ? [] : sourceFiles(path);
    return /\.(ts|tsx|js)$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

test("no non-test app source mentions Cognito or COGNITO_ settings", () => {
  const hits = sourceFiles(srcRoot).filter((f) => /cognito/i.test(readFileSync(f, "utf8")));
  assert.deepEqual(hits.map((f) => relative(srcRoot, f)), []);
});

test("sign-in offers Cumulus ID only, with Create a Cumulus ID", () => {
  const screen = readFileSync(join(srcRoot, "CumulusIdSignIn.tsx"), "utf8");
  assert.match(screen, /Sign in with Cumulus ID/);
  assert.match(screen, /Create a Cumulus ID/);
  assert.doesNotMatch(screen, /cognito/i);
});
