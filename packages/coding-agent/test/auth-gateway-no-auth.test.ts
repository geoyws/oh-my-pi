import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AuthBrokerServerHandle, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { runAuthGatewayCommand } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-cli";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getAgentDir, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";

const BROKER_TOKEN = "gateway-no-auth";
const ENV_KEYS = [
	"OMP_AUTH_BROKER_URL",
	"OMP_AUTH_BROKER_TOKEN",
	"OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
	"PI_CODING_AGENT_DIR",
	"PI_CONFIG_FILES",
] as const;
const originalAgentDir = getAgentDir();
let savedEnv: Array<[string, string | undefined]> = [];
let agentDir = "";
let storage: AuthStorage;
let broker: AuthBrokerServerHandle;

beforeEach(async () => {
	savedEnv = ENV_KEYS.map(key => [key, process.env[key]]);
	for (const key of ENV_KEYS) delete process.env[key];
	agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gateway-no-auth-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	setAgentDir(agentDir);
	resetSettingsForTest();
	storage = await AuthStorage.create(path.join(agentDir, "broker.db"));
	broker = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [BROKER_TOKEN], disableRefresher: true });
	process.env.OMP_AUTH_BROKER_URL = broker.url;
	process.env.OMP_AUTH_BROKER_TOKEN = BROKER_TOKEN;
});

afterEach(async () => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	await broker.close();
	storage.close();
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	setAgentDir(originalAgentDir);
	await removeWithRetries(agentDir);
});

it("`auth-gateway serve --no-auth` answers local programs and refuses web pages", async () => {
	const listening = Promise.withResolvers<string>();
	vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
		const url = /listening on (\S+)/.exec(String(chunk))?.[1];
		if (url) listening.resolve(url);
		return true;
	});
	const before = new Set(process.listeners("SIGTERM"));
	const serving = runAuthGatewayCommand({ action: "serve", flags: { bind: "127.0.0.1:0", noAuth: true } });
	try {
		const url = await Promise.race([listening.promise, serving.then(() => "")]);
		expect((await fetch(`${url}/v1/models`)).status).toBe(200);
		expect((await fetch(`${url}/v1/models`, { headers: { Origin: "https://evil.example" } })).status).toBe(403);
	} finally {
		// Stop only this server: other SIGTERM listeners would end the test process.
		for (const listener of process.listeners("SIGTERM")) {
			if (!before.has(listener)) listener("SIGTERM");
		}
	}
	await serving;
});
