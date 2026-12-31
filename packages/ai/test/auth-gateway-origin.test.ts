import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AuthGatewayClient,
	type AuthGatewayServerHandle,
	hashAuthGatewayToken,
	startAuthGateway,
} from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";

const GATEWAY_BEARER = "gateway-origin";
const CLIENT_BEARER = "client-origin";
const EVIL = "https://evil.example";

describe("auth-gateway browser access", () => {
	let dir = "";
	let storage: AuthStorage;
	let gateway: AuthGatewayServerHandle | undefined;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-origin-"));
		storage = await AuthStorage.create(path.join(dir, "auth.db"));
	});

	afterEach(async () => {
		await gateway?.close();
		gateway = undefined;
		storage.close();
		await fs.rm(dir, { recursive: true, force: true });
	});

	function boot(bearerTokens: string[], clients?: AuthGatewayClient[]): AuthGatewayServerHandle {
		gateway = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens,
			clients,
			storage,
			resolveModel: () => undefined,
			listModels: () => [],
			version: "test",
		});
		return gateway;
	}

	it("refuses cross-origin and rebinding requests on every route when no bearer is required", async () => {
		const { url, port } = boot([]);
		const refused: Array<[string, RequestInit]> = [
			["/v1/usage", { headers: { Origin: EVIL } }],
			["/healthz", { headers: { Origin: EVIL } }],
			// Sandboxed frames send the literal `null`.
			["/v1/models", { headers: { Origin: "null" } }],
			// A text/plain POST is a simple request: no preflight protects it.
			["/v1/messages", { method: "POST", body: "{}", headers: { Origin: EVIL, "Content-Type": "text/plain" } }],
			["/v1/messages", { method: "OPTIONS", headers: { Origin: EVIL, "Access-Control-Request-Method": "POST" } }],
			// After DNS rebinding the page is same-origin, so a GET has no Origin.
			["/v1/models", { headers: { Host: `rebind.evil.example:${port}` } }],
		];
		for (const [route, init] of refused) {
			const response = await fetch(`${url}${route}`, init);
			expect([route, response.status]).toEqual([route, 403]);
			expect(response.headers.get("access-control-allow-origin")).toBeNull();
		}
	});

	it("still serves local programs without a bearer, with no CORS grant", async () => {
		const { url, port } = boot([]);
		for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
			const response = await fetch(`${url}/v1/models`, { headers: { Host: host } });
			expect([host, response.status]).toEqual([host, 200]);
			expect(response.headers.get("access-control-allow-origin")).toBeNull();
		}
		const preflight = await fetch(`${url}/v1/models`, { method: "OPTIONS" });
		expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
	});

	it("keeps serving browser clients and named hosts that present the bearer", async () => {
		const { url } = boot([GATEWAY_BEARER]);
		const preflight = await fetch(`${url}/v1/models`, { method: "OPTIONS", headers: { Origin: EVIL } });
		expect(preflight.status).toBe(204);
		expect(preflight.headers.get("access-control-allow-origin")).toBe("*");

		const headers = { Origin: EVIL, Host: "gateway.tailnet.example" };
		const served = await fetch(`${url}/v1/models`, {
			headers: { ...headers, Authorization: `Bearer ${GATEWAY_BEARER}` },
		});
		expect(served.status).toBe(200);
		expect(served.headers.get("access-control-allow-origin")).toBe("*");
		expect((await fetch(`${url}/v1/models`, { headers })).status).toBe(401);
		// A page must be able to read why it failed, and probe health before it has a token.
		const misplaced = await fetch(`${url}/v1/models?key=${GATEWAY_BEARER}`, {
			headers: { ...headers, Authorization: `Bearer ${GATEWAY_BEARER}` },
		});
		expect(misplaced.status).toBe(400);
		expect(misplaced.headers.get("access-control-allow-origin")).toBe("*");
		const health = await fetch(`${url}/healthz`, { headers });
		expect(health.status).toBe(200);
		expect(health.headers.get("access-control-allow-origin")).toBe("*");
	});

	it("lifts the browser refusal when a client table turns bearer auth on while serving", async () => {
		const handle = boot([]);
		const headers = { Origin: EVIL, Authorization: `Bearer ${CLIENT_BEARER}` };
		expect((await fetch(`${handle.url}/v1/models`, { headers })).status).toBe(403);
		handle.setClients([{ name: "ci", tokenSha256: hashAuthGatewayToken(CLIENT_BEARER) }]);
		expect((await fetch(`${handle.url}/v1/models`, { headers })).status).toBe(200);
	});
});
