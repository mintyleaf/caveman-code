/**
 * WS6 Task tool — end-to-end smoke. Verifies the subagent spawn → JSON-mode
 * parse → fold-back loop without spawning a real `cave` subprocess.
 */

import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LoadAgentDefsResult } from "../agent-defs/loader.js";
import { createTaskToolDefinition } from "../tools/task.js";

function fakeChild(jsonLines: string[], exitCode = 0): any {
	const child = new EventEmitter() as any;
	child.stdout = Readable.from(jsonLines.map((l) => `${l}\n`));
	child.stderr = Readable.from([]);
	child.killed = false;
	child.kill = () => {
		child.killed = true;
	};
	// Emit close after stdout drains. EventEmitter doesn't await, so schedule
	// via setImmediate so the consumer sees stdout first.
	setImmediate(() => child.emit("close", exitCode));
	return child;
}

const stubLoaded: LoadAgentDefsResult = {
	agents: [
		{
			def: {
				name: "tester",
				description: "Test agent",
				prompt: "You are a tester.",
				tools: ["read"],
				model: undefined,
				isolation: "none",
				source: "user",
				filePath: "<test:tester>",
			},
			sourceInfo: {
				path: "<test:tester>",
				metadata: { source: "synthetic", scope: "user", origin: "synthetic" },
			} as any,
		},
	],
	diagnostics: [],
};

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("WS6 Task tool", () => {
	it("single mode: spawns subagent, captures final assistant text, returns it", async () => {
		const mockSpawn = (() =>
			fakeChild([
				JSON.stringify({
					type: "message_end",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "hello from subagent" }],
					},
				}),
			])) as any;

		const tool = createTaskToolDefinition(process.cwd(), {
			caveBin: "cave",
			mockSpawn,
			loader: () => stubLoaded,
		});

		const result = await tool.execute("call-1", { agent: "tester", task: "say hi" }, undefined, undefined, {} as any);

		expect(result.content[0]).toMatchObject({ type: "text", text: "hello from subagent" });
		expect(result.details?.mode).toBe("single");
		expect(result.details?.results).toHaveLength(1);
		expect(result.details?.results[0]?.exitCode).toBe(0);
	});

	it("spawns current cave invocation when caveBin is not overridden", async () => {
		const currentScript = `${process.cwd()}/package.json`;
		vi.spyOn(process, "argv", "get").mockReturnValue(["/usr/bin/node", currentScript]);
		vi.spyOn(process, "execPath", "get").mockReturnValue("/usr/bin/node");
		let capturedCommand = "";
		let capturedArgs: string[] = [];
		const mockSpawn = ((command: string, args: string[]) => {
			capturedCommand = command;
			capturedArgs = args;
			return fakeChild([
				JSON.stringify({
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
				}),
			]);
		}) as any;

		const tool = createTaskToolDefinition(process.cwd(), {
			mockSpawn,
			loader: () => stubLoaded,
		});

		await tool.execute("call-current", { agent: "tester", task: "say hi" }, undefined, undefined, {} as any);

		expect(capturedCommand).toBe("/usr/bin/node");
		expect(capturedArgs[0]).toBe(currentScript);
		expect(capturedArgs).toContain("--mode");
	});

	it("emits detailed subagent tool progress and heartbeat", async () => {
		vi.useFakeTimers();
		const progress: string[] = [];
		const mockSpawn = (() => {
			const child = new EventEmitter() as any;
			const stdout = new EventEmitter();
			child.stdout = stdout;
			child.stderr = Readable.from([]);
			child.killed = false;
			child.kill = () => {
				child.killed = true;
			};
			setTimeout(() => {
				stdout.emit(
					"data",
					Buffer.from(
						`${JSON.stringify({
							type: "tool_execution_start",
							toolName: "read",
							args: { path: "packages/coding-agent/src/core/tools/task.ts" },
						})}\n`,
					),
				);
			}, 5);
			setTimeout(() => {
				stdout.emit(
					"data",
					Buffer.from(
						`${JSON.stringify({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: "done" }] },
						})}\n`,
					),
				);
				child.emit("close", 0);
			}, 35_000);
			return child;
		}) as any;

		const tool = createTaskToolDefinition(process.cwd(), {
			caveBin: "cave",
			mockSpawn,
			loader: () => stubLoaded,
			onProgress: (event) => progress.push(`${event.phase}:${event.detail ?? ""}`),
		});

		const resultPromise = tool.execute(
			"call-1",
			{ agent: "tester", task: "inspect files" },
			undefined,
			undefined,
			{} as any,
		);
		await vi.advanceTimersByTimeAsync(10);
		expect(progress).toContain("tool:read packages/coding-agent/src/core/tools/task.ts");

		await vi.advanceTimersByTimeAsync(30_000);
		expect(progress.some((entry) => entry.includes("still running 30s"))).toBe(true);
		expect(progress.some((entry) => entry.includes("last read packages/coding-agent/src/core/tools/task.ts"))).toBe(
			true,
		);

		await vi.advanceTimersByTimeAsync(5_000);
		const result = await resultPromise;
		expect(result.content[0]).toMatchObject({ type: "text", text: "done" });
		expect(progress).toContain("completed:exit 0");
	});

	it("times out idle subagents with diagnostic context", async () => {
		vi.useFakeTimers();
		const prevTimeout = process.env.CAVE_SUBAGENT_IDLE_TIMEOUT_MS;
		process.env.CAVE_SUBAGENT_IDLE_TIMEOUT_MS = "1000";
		const killedSignals: string[] = [];
		try {
			const mockSpawn = (() => {
				const child = new EventEmitter() as any;
				const stdout = new EventEmitter();
				child.stdout = stdout;
				child.stderr = Readable.from([]);
				child.pid = 12345;
				child.killed = false;
				child.kill = (signal: string) => {
					child.killed = true;
					killedSignals.push(signal);
					return true;
				};
				setTimeout(() => {
					stdout.emit(
						"data",
						Buffer.from(
							`${JSON.stringify({
								type: "tool_execution_start",
								toolName: "read",
								args: { path: "src/app/components/enrollment-token-modal.tsx" },
							})}\n`,
						),
					);
				}, 5);
				setTimeout(() => {
					stdout.emit(
						"data",
						Buffer.from(
							`${JSON.stringify({
								type: "message_update",
								message: { role: "assistant", content: [{ type: "text", text: "Partial findings" }] },
							})}\n`,
						),
					);
				}, 10);
				return child;
			}) as any;

			const tool = createTaskToolDefinition(process.cwd(), {
				caveBin: "cave",
				mockSpawn,
				loader: () => stubLoaded,
			});

			const resultPromise = tool.execute(
				"call-timeout",
				{ agent: "tester", task: "inspect files" },
				undefined,
				undefined,
				{} as any,
			);
			await vi.advanceTimersByTimeAsync(30_000);
			const result = await resultPromise;
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";

			expect(text).toContain('Subagent failed: Subagent "tester" timed out');
			expect(text).toContain("Last tool: read src/app/components/enrollment-token-modal.tsx");
			expect(text).toContain("Partial assistant text:");
			expect(text).toContain("Partial findings");
			expect(text).toContain("outputFile:");
			expect(killedSignals).toContain("SIGTERM");
		} finally {
			if (prevTimeout === undefined) delete process.env.CAVE_SUBAGENT_IDLE_TIMEOUT_MS;
			else process.env.CAVE_SUBAGENT_IDLE_TIMEOUT_MS = prevTimeout;
		}
	});

	it("returns final text when child hangs after final turn", async () => {
		vi.useFakeTimers();
		const prevTimeout = process.env.CAVE_SUBAGENT_IDLE_TIMEOUT_MS;
		process.env.CAVE_SUBAGENT_IDLE_TIMEOUT_MS = "1000";
		const progress: string[] = [];
		try {
			const mockSpawn = (() => {
				const child = new EventEmitter() as any;
				const stdout = new EventEmitter();
				child.stdout = stdout;
				child.stderr = Readable.from([]);
				child.pid = 12345;
				child.killed = false;
				child.kill = () => {
					child.killed = true;
					return true;
				};
				setTimeout(() => {
					stdout.emit(
						"data",
						Buffer.from(
							`${JSON.stringify({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "final answer" }] },
							})}\n${JSON.stringify({
								type: "turn_end",
								message: { role: "assistant", content: [{ type: "text", text: "final answer" }] },
								toolResults: [],
							})}\n`,
						),
					);
				}, 5);
				return child;
			}) as any;

			const tool = createTaskToolDefinition(process.cwd(), {
				caveBin: "cave",
				mockSpawn,
				loader: () => stubLoaded,
				onProgress: (event) => progress.push(`${event.phase}:${event.detail ?? ""}`),
			});

			const resultPromise = tool.execute(
				"call-final-timeout",
				{ agent: "tester", task: "inspect files" },
				undefined,
				undefined,
				{} as any,
			);
			await vi.advanceTimersByTimeAsync(30_000);
			const result = await resultPromise;

			expect(result.content[0]).toMatchObject({ type: "text", text: "final answer" });
			expect(result.details?.results[0]?.exitCode).toBe(0);
			expect(progress).toContain("message:final response streamed; waiting for child exit");
			expect(progress.some((entry) => entry.includes("final response streamed; child idle timeout"))).toBe(true);
		} finally {
			if (prevTimeout === undefined) delete process.env.CAVE_SUBAGENT_IDLE_TIMEOUT_MS;
			else process.env.CAVE_SUBAGENT_IDLE_TIMEOUT_MS = prevTimeout;
		}
	});

	it("completes on child agent_end even if process stays open", async () => {
		vi.useFakeTimers();
		const progress: string[] = [];
		const mockSpawn = (() => {
			const child = new EventEmitter() as any;
			const stdout = new EventEmitter();
			child.stdout = stdout;
			child.stderr = Readable.from([]);
			child.killed = false;
			child.kill = () => {
				child.killed = true;
				return true;
			};
			setTimeout(() => {
				stdout.emit(
					"data",
					Buffer.from(
						`${JSON.stringify({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: "final with agent_end" }] },
						})}\n${JSON.stringify({ type: "agent_end", messages: [] })}\n`,
					),
				);
			}, 5);
			return child;
		}) as any;

		const tool = createTaskToolDefinition(process.cwd(), {
			caveBin: "cave",
			mockSpawn,
			loader: () => stubLoaded,
			onProgress: (event) => progress.push(`${event.phase}:${event.detail ?? ""}`),
		});

		const resultPromise = tool.execute(
			"call-agent-end",
			{ agent: "tester", task: "inspect files" },
			undefined,
			undefined,
			{} as any,
		);
		await vi.advanceTimersByTimeAsync(10);
		const result = await resultPromise;

		expect(result.content[0]).toMatchObject({ type: "text", text: "final with agent_end" });
		expect(result.details?.results[0]?.exitCode).toBe(0);
		expect(progress).toContain("completed:agent_end");
	});

	it("keeps final text when parent aborts after child final response", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const mockSpawn = (() => {
			const child = new EventEmitter() as any;
			const stdout = new EventEmitter();
			child.stdout = stdout;
			child.stderr = Readable.from([]);
			child.killed = false;
			child.kill = () => {
				child.killed = true;
				return true;
			};
			setTimeout(() => {
				stdout.emit(
					"data",
					Buffer.from(
						`${JSON.stringify({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: "final before abort" }] },
						})}\n`,
					),
				);
			}, 5);
			setTimeout(() => controller.abort(), 10);
			return child;
		}) as any;

		const tool = createTaskToolDefinition(process.cwd(), {
			caveBin: "cave",
			mockSpawn,
			loader: () => stubLoaded,
		});

		const resultPromise = tool.execute(
			"call-abort-after-final",
			{ agent: "tester", task: "inspect files" },
			controller.signal,
			undefined,
			{} as any,
		);
		await vi.advanceTimersByTimeAsync(30_000);
		const result = await resultPromise;

		expect(result.content[0]).toMatchObject({ type: "text", text: "final before abort" });
		expect(result.details?.results[0]?.exitCode).toBe(0);
	});

	it("rejects unknown agent with available list", async () => {
		const tool = createTaskToolDefinition(process.cwd(), {
			caveBin: "cave",
			mockSpawn: (() => fakeChild([], 1)) as any,
			loader: () => stubLoaded,
		});

		const result = await tool.execute("call-2", { agent: "nonexistent", task: "x" }, undefined, undefined, {} as any);

		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("Subagent failed");
		expect(text).toContain("Unknown agent");
		expect(text).toContain("tester");
	});
});
