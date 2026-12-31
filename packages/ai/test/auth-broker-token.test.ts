import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AuthBrokerServerHandle, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { logger } from "@oh-my-pi/pi-utils";

const FIRST = "broker-one";
const SECOND = "broker-two";

describe("auth-broker listener", () => {
	let dir = "";
	let storage: AuthStorage;
	let broker: AuthBrokerServerHandle | undefined;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "broker-token-"));
		storage = await AuthStorage.create(path.join(dir, "auth.db"));
	});

	afterEach(async () => {
		await broker?.close();
		broker = undefined;
		storage.close();
		await fs.rm(dir, { recursive: true, force: true });
	});

	function boot(bind: string, allowPlainHttp?: boolean): AuthBrokerServerHandle {
		broker = startAuthBroker({
			storage,
			bind,
			allowPlainHttp,
			bearerTokens: [FIRST, SECOND],
			disableRefresher: true,
		});
		return broker;
	}

	async function snapshotStatus(port: number, authorization?: string): Promise<number> {
		const headers = authorization === undefined ? undefined : { Authorization: authorization };
		return (await fetch(`http://127.0.0.1:${port}/v1/snapshot`, { headers })).status;
	}

	it("serves the snapshot to each configured token and to nothing else", async () => {
		const { port } = boot("127.0.0.1:0");
		expect(await snapshotStatus(port, `Bearer ${FIRST}`)).toBe(200);
		expect(await snapshotStatus(port, `Bearer ${SECOND}`)).toBe(200);
		const sameLength = `${FIRST.slice(0, -1)}X`;
		for (const token of [sameLength, FIRST.slice(0, -1), `${FIRST}X`]) {
			expect([token, await snapshotStatus(port, `Bearer ${token}`)]).toEqual([token, 401]);
		}
		expect(await snapshotStatus(port, `Basic ${FIRST}`)).toBe(401);
		expect(await snapshotStatus(port)).toBe(401);
	});

	it("refuses a bind other machines can reach unless plain HTTP is allowed", () => {
		for (const bind of ["0.0.0.0:0", "[::]:0", "192.0.2.1:0", "broker.example:0", "127.0.0.1.evil.example:0"]) {
			expect(() => boot(bind)).toThrow("--allow-plain-http");
		}
	});

	it("binds localhost by name without the flag", async () => {
		const { url } = boot("localhost:0");
		expect((await fetch(`${url}/v1/healthz`)).status).toBe(200);
	});

	it("serves a non-loopback bind after one warning once plain HTTP is allowed", async () => {
		const warnings: string[] = [];
		const dispose = logger.registerLogSink(event => {
			if (event.level === "warn") warnings.push(event.message);
		});
		let port = 0;
		try {
			port = boot("0.0.0.0:0", true).port;
		} finally {
			dispose();
		}
		expect(warnings).toEqual([expect.stringContaining("plain HTTP")]);
		expect(await snapshotStatus(port, `Bearer ${FIRST}`)).toBe(200);
		expect(await snapshotStatus(port, "Bearer wrong")).toBe(401);
	});
});
