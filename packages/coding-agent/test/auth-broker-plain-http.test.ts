import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as authBroker from "@oh-my-pi/pi-ai/auth-broker";
import * as tokenFile from "@oh-my-pi/pi-coding-agent/cli/token-file";
import AuthBroker from "@oh-my-pi/pi-coding-agent/commands/auth-broker";
import { getAgentDir, logger, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import type { CliConfig } from "@oh-my-pi/pi-utils/cli";

const config: CliConfig = { bin: "omp", version: "test", commands: new Map() };
let agentDir = "";
let originalAgentDir = "";

beforeEach(async () => {
	originalAgentDir = getAgentDir();
	agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-broker-plain-http-"));
	setAgentDir(agentDir);
	// The token file lives in the real config root; `serve` must not create one there.
	vi.spyOn(tokenFile, "readTokenFile").mockResolvedValue("plain-http");
	vi.spyOn(logger, "setTransports").mockImplementation(() => {});
});

afterEach(async () => {
	vi.restoreAllMocks();
	setAgentDir(originalAgentDir);
	await removeWithRetries(agentDir);
});

it("`auth-broker serve` needs --allow-plain-http for a non-loopback bind", async () => {
	const argv = ["serve", "--bind=0.0.0.0:0"];
	await expect(new AuthBroker(argv, config).run()).rejects.toThrow("--allow-plain-http");

	// `serve` never returns once it listens, so stop it at the boot call.
	const boot = vi.spyOn(authBroker, "startAuthBroker").mockImplementation(() => {
		throw new Error("reached boot");
	});
	await expect(new AuthBroker([...argv, "--allow-plain-http"], config).run()).rejects.toThrow("reached boot");
	expect(boot.mock.calls[0]?.[0]).toMatchObject({ bind: "0.0.0.0:0", allowPlainHttp: true });
});
