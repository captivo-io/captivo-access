import { describe, it, expect } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { buildConnectorRunCommand, buildConnectorUpdateCommand, buildUpdaterRecipe } from "./repair";

// The updater image carries updater/recipe.sh; it must be what runCommand makes,
// or an update from the console would bring a host up differently from the
// command an admin pastes.
const FILE = join(process.cwd(), "updater", "recipe.sh");

describe("updater/recipe.sh", () => {
  const recipe = buildUpdaterRecipe();

  it("is the committed file", () => {
    if (process.env.UPDATE_RECIPE === "1") writeFileSync(FILE, recipe, { mode: 0o755 });
    expect(readFileSync(FILE, "utf8"), "regenerate: UPDATE_RECIPE=1 npx vitest run src/lib/connector/recipe.test.ts").toBe(recipe);
  });

  const section = (name: string) => {
    const from = recipe.indexOf(`\n${name})\n`);
    return recipe.slice(from, recipe.indexOf("\n;;", from));
  };

  it("takes every host fact and image from the environment, never a literal", () => {
    const up = section("update");
    expect(up).not.toContain("ghcr.io");
    expect(up).not.toContain("$(hostname");
    expect(up).not.toContain("-e PAIR_CODE");
    for (const v of ["MANAGER_URL", "DATAPLANE_URL", "HOST_NAME", "HOST_IP", "HOST_OS", "CONNECTOR_IMAGE", "GUACD_IMAGE", "KASM_IMAGE", "UPDATER_IMAGE"]) {
      expect(up).toContain(`"$${v}"`);
    }
  });

  it("update keeps the data volume; uninstall keeps it only with KEEP_DATA=1", () => {
    expect(section("update")).not.toContain("docker volume rm");
    const un = section("uninstall");
    const keep = un.slice(un.indexOf("then"), un.indexOf("else"));
    expect(keep).not.toMatch(/docker volume rm [^\n]*access_connector_data/);
    expect(keep).toContain("-f /data/token");
    expect(un.slice(un.indexOf("else"))).toMatch(/docker volume rm [^\n]*access_connector_data/);
  });

  it("uninstall removes every container, volume and network the install command creates", () => {
    const install = buildConnectorRunCommand("CODE", "https://m.example", "wss://d.example");
    const un = section("uninstall");
    const named = (re: RegExp) => [...new Set([...install.matchAll(re)].map((m) => m[1]))];
    for (const c of named(/--name (\S+)/g)) expect(un).toMatch(new RegExp(`docker rm -f .*\\b${c}\\b`));
    for (const v of named(/-v ([a-z_]+):\//g)) expect(un).toMatch(new RegExp(`docker volume rm .*\\b${v}\\b`));
    for (const n of named(/docker network create (?:--internal )?(\S+)/g)) expect(un).toMatch(new RegExp(`docker network rm .*\\b${n}\\b`));
  });
});

// Runs the generated script against a docker that only writes down what it was
// asked, in a PATH of its own: the host's Docker is never reached.
describe("settings of the running connector", () => {
  function run(script: string, args: string[], connectorEnv: string[] | null) {
    const dir = mkdtempSync(join(tmpdir(), "recipe-"));
    writeFileSync(join(dir, "docker"), `#!/bin/sh
case "$*" in
  "inspect -f "*Config.Env*) ${connectorEnv ? `printf '%s\\n' ${connectorEnv.map((e) => `'${e}'`).join(" ")}` : "exit 1"}; exit 0 ;;
  "inspect -f {{.Image}} access-connector") echo sha256:abc; exit 0 ;;
  "image inspect "*) printf '%s\\n' PATH=/bin LOG_FILE=/data/log; exit 0 ;;
esac
prev=
for a in "$@"; do [ "$prev" = --env-file ] && { echo "KEPT:"; cat "$a"; }; prev="$a"; done >> ${dir}/kept
echo "$*" >> ${dir}/calls
`);
    chmodSync(join(dir, "docker"), 0o755);
    writeFileSync(join(dir, "s.sh"), script);
    const env = { PATH: `${dir}:/usr/bin:/bin`, TMPDIR: dir, MANAGER_URL: "https://m", DATAPLANE_URL: "wss://d", HOST_NAME: "h", HOST_IP: "10.0.0.1", HOST_OS: "Debian", CONNECTOR_IMAGE: "c:1", GUACD_IMAGE: "g:1", KASM_IMAGE: "k:1", UPDATER_IMAGE: "u:1" };
    const r = spawnSync("/bin/sh", [join(dir, "s.sh"), ...args], { env: env as unknown as NodeJS.ProcessEnv, encoding: "utf8" });
    const read = (f: string) => { try { return readFileSync(join(dir, f), "utf8"); } catch { return ""; } };
    const out = { status: r.status, kept: read("kept"), calls: read("calls") };
    rmSync(dir, { recursive: true, force: true });
    return out;
  }

  const running = ["PATH=/bin", "LOG_FILE=/data/log", "MANAGER_URL=https://old", "PAIR_CODE=used", "ALLOWED_TARGETS=10.0.5.0/24,db:5432", "HTTPS_PROXY=http://p:3128", "NOTE=two words"];
  const kept = "ALLOWED_TARGETS=10.0.5.0/24,db:5432\nHTTPS_PROXY=http://p:3128\nNOTE=two words\n";
  const lines = (s: string) => s.replace("KEPT:\n", "");

  it("an update from the console keeps them", () => {
    const r = run(buildUpdaterRecipe(), ["update"], running);
    expect(lines(r.kept)).toBe(kept);
  });

  it("and so does the pasted update command", () => {
    const r = run(buildConnectorUpdateCommand("https://m", "wss://d"), [], running);
    expect(lines(r.kept)).toBe(kept);
  });

  it("the console's update touches nothing when they cannot be read", () => {
    const r = run(buildUpdaterRecipe(), ["update"], null);
    expect(r.status).toBe(1);
    expect(r.calls).toBe("");
  });

  it("a first install has none", () => {
    const r = run(buildConnectorRunCommand("CODE", "https://m", "wss://d"), [], null);
    expect(lines(r.kept)).toBe("");
    expect(r.calls).toContain("-e PAIR_CODE=CODE");
  });
});
