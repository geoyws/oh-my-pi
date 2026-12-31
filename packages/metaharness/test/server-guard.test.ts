import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ManagerServer } from "../src/server";

/**
 * Contract under test: a web page the user visits cannot drive the
 * unauthenticated API, while the dashboard itself still can.
 */

let root: string;
let jobsDir: string;
let manager: ManagerServer;
let port: number;
let hostname: string | undefined;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "metaharness-guard-"));
	jobsDir = path.join(root, "jobs");
	fs.mkdirSync(jobsDir);
	manager = new ManagerServer(jobsDir);
	const server = manager.start(0);
	if (server.port === undefined) throw new Error("server has no TCP port");
	port = server.port;
	hostname = server.hostname;
});

afterEach(async () => {
	await manager.stop();
	fs.rmSync(root, { recursive: true, force: true });
});

function post(pathname: string, headers: Record<string, string>, body?: string): Promise<Response> {
	return fetch(`http://127.0.0.1:${port}${pathname}`, { method: "POST", headers, body });
}

const JSON_TYPE = { "content-type": "application/json" };

describe("ManagerServer request guard", () => {
	it("is unreachable through any address but 127.0.0.1", async () => {
		// macOS leaves 127.0.0.2 unassigned, so the bound name is what proves the bind there.
		expect(hostname).toBe("127.0.0.1");
		// On Linux an all-interfaces bind answers on every loopback address, 127.0.0.2 included.
		const other = fetch(`http://127.0.0.2:${port}/api/runs`, { signal: AbortSignal.timeout(2000) });
		await expect(other.then(res => res.status)).rejects.toThrow();
		expect((await fetch(`http://127.0.0.1:${port}/api/runs`)).status).toBe(200);
	});

	it("refuses foreign origins without applying the request", async () => {
		const foreign = [
			"https://evil.example",
			"null", // sandboxed iframe
			`http://localhost:${port + 1}`, // another local app
			`http://evil.example:${port}`, // DNS rebinding: Host matches Origin
		];
		for (const origin of foreign) {
			const res = await post(
				"/api/experiments",
				{ ...JSON_TYPE, origin, host: origin.replace(/^https?:\/\//, "") },
				JSON.stringify({ id: "foreign" }),
			);
			expect(res.status).toBe(403);
		}
		expect((await post("/api/runs/x/cancel", { origin: "https://evil.example" })).status).toBe(403);
		const read = await fetch(`http://127.0.0.1:${port}/api/runs`, { headers: { origin: "https://evil.example" } });
		expect(read.status).toBe(403);
		expect(manager.store.getExperimentMeta("foreign")).toBeNull();
	});

	it("refuses POST bodies that are not application/json", async () => {
		const body = JSON.stringify({ id: "plain" });
		for (const type of ["text/plain", "text/plain; x=application/json", "application/x-www-form-urlencoded"]) {
			expect((await post("/api/experiments", { "content-type": type }, body)).status).toBe(415);
		}
		const untyped = await fetch(`http://127.0.0.1:${port}/api/experiments`, {
			method: "POST",
			body: new TextEncoder().encode(body),
		});
		expect(untyped.status).toBe(415);
		// No model in the body, so a regression answers 400 instead of launching.
		expect((await post("/api/runs", { "content-type": "text/plain" }, "{}")).status).toBe(415);
		expect(manager.store.getExperimentMeta("plain")).toBeNull();
	});

	it("accepts the dashboard's own origin, with and without a body", async () => {
		for (const [id, host] of [
			["viaName", "localhost"],
			["viaAddress", "127.0.0.1"],
		]) {
			const origin = `http://${host}:${port}`;
			const created = await post(
				"/api/experiments",
				{ "content-type": "application/json; charset=utf-8", origin },
				JSON.stringify({ id, goal: "g" }),
			);
			expect(created.status).toBe(201);
			expect(manager.store.getExperimentMeta(id)?.goal).toBe("g");
			// The dashboard's stop button posts no body and no content type.
			expect((await post("/api/runs/nope/cancel", { origin })).status).toBe(200);
		}
	});

	it("refuses an unsafe job name before touching the filesystem", async () => {
		for (const jobName of ["../escape", "..", "a/b", "a\\b"]) {
			// --dry-run keeps a regression from starting a real benchmark.
			const res = await post(
				"/api/runs",
				JSON_TYPE,
				JSON.stringify({ model: "test/model", jobName, extraArgs: ["--dry-run"] }),
			);
			expect(res.status).toBe(400);
			expect(await res.json()).toEqual({ error: `invalid job name: ${jobName}` });
		}
		expect(fs.existsSync(path.join(root, "escape"))).toBe(false);
		expect(fs.existsSync(path.join(jobsDir, "a"))).toBe(false);
	});
});
