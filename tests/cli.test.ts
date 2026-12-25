import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let home: string;
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "duct-test-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(script: string, ...args: string[]) {
  const bin = join(home, "codex");
  writeFileSync(bin, `#!/bin/sh
set -eu
cd "$CODEX_HOME"
printf '%s\\n' "$@" > args
echo '{"type":"thread.started","thread_id":"abc-123"}'
${script}`);
  chmodSync(bin, 0o700);
  return Bun.spawnSync([process.execPath, "src/cli.ts", ...args], {
    env: { ...process.env, CODEX_HOME: home, CODEX_BIN: bin },
  });
}

test("reads exec PNG and passes a reference with restricted permissions", async () => {
  const ref = join(home, "blue boat.png");
  writeFileSync(ref, Buffer.from(png, "base64"));
  const result = run(`
    mkdir -p generated_images/abc-123
    cp 'blue boat.png' generated_images/abc-123/exec-a-b.png
    echo '{"type":"turn.completed"}'
  `, "image", "-i", ref, "-m", "gpt-test", "make it orange");
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString()).images[0].callId).toBe("exec-a-b");
  const args = await Bun.file(join(home, "args")).text();
  expect(args).toContain("--image\n" + ref);
  expect(args).toContain("--sandbox\nread-only");
  expect(args).toContain("--model\ngpt-test");
});

test("recovers rollout PNG for an Images alias and returns base64", async () => {
  const input = join(home, "in.json");
  const output = join(home, "out.json");
  writeFileSync(input, JSON.stringify({ model: "gpt-image-2", prompt: "boat", size: "1024x1024", response_format: "b64_json" }));
  const result = run(`
    mkdir -p sessions/day
    echo '{"payload":{"type":"image_generation_call","id":"ig_a","result":"${png}"}}' > sessions/day/rollout-abc-123.jsonl
  `, "openai:images", "--in", input, "--out", output);
  expect(result.exitCode).toBe(0);
  const response = await Bun.file(output).json();
  expect(response.data).toEqual([{ b64_json: png }]);
  expect(response.model).toBe("gpt-image-2");
  const args = await Bun.file(join(home, "args")).text();
  expect(args).not.toContain("--model");
  expect(args).toContain("1024x1024");
});

test("reports turn.failed even when warnings precede it", () => {
  const result = run(`
    echo '{"type":"item.completed","item":{"type":"error","severity":"warning","message":"warning"}}'
    echo '{"type":"turn.failed","error":{"message":"login required"}}'
    exit 1
  `, "image", "boat");
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout.toString()).error).toBe("login required");
});

test("reports a missing Codex executable", () => {
  const result = run("", "image", "boat", "--bin", join(home, "missing"));
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout.toString()).error).toContain("ENOENT");
});
