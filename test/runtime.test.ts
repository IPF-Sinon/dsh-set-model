import test from "node:test";
import assert from "node:assert/strict";
import { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import {
	mountAgentLoopTestDependencies,
	mountAgentLoopTestHarness
} from "@deepseek-ai/dsh-agent-loop-testkit";
import {
	LlmAdapter,
	createUserMessage,
	type GenerateOptions,
	type LlmResolvedModelInfo,
	type StreamChunk
} from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import { planProjectionDefinition } from "@deepseek-ai/dsh-plan-mode";
import plugin from "../src/index.js";
import { applyModelSelection, isPlanModeActive } from "../src/controller.js";

const provider = "runtime-test";
const toolNames = ["list_models", "list_presets", "set_model", "switch_preset"];
const rawConfig = { enableModelTools: true, enablePresetTools: true, jevEnabled: false };

/** The real LLM runtime dispatches here; no credentials or HTTP are involved. */
class RecordingAdapter extends LlmAdapter {
	readonly requests: GenerateOptions[] = [];
	onFirstRequest: () => void = () => {};

	override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
		assert.ok(model === "A" || model === "B", `unexpected model ${model}`);
		return { provider, id: model, name: model, context: { contextWindow: 64000 } };
	}

	override async listModels(provider: string) {
		return ["A", "B"].map(id => ({ provider, id, name: id }));
	}

	override async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
		this.requests.push(options);
		if (this.requests.length === 1) this.onFirstRequest();
		yield { type: "block-start", index: 0, blockType: "text" };
		yield { type: "text-delta", index: 0, text: "done" };
		yield { type: "block-end", index: 0, block: { type: "text", text: "done" } };
		yield { type: "finish", reason: { kind: "stop" } };
	}
}

function userInput(text: string) {
	return createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } });
}

function activeContext(request: GenerateOptions): string {
	const text = request.messages.flatMap(message => message.content)
		.filter(block => block.type === "text")
		.map(block => block.text).join("\n");
	return [...text.matchAll(/\[Current active model:[^\]]+\]/g)].at(-1)?.[0] ?? "";
}

for (const plan of ["registered", "missing", "invalid-view"] as const) {
	test(`production AgentLoop: prepared A survives pre-step selection of B (${plan} plan)`,
		{ timeout: 10000 }, async t => {
			const ctx = new Context();
			t.after(async () => { await ctx.fiber.dispose(); });
			await mountAgentLoopTestDependencies(ctx);
			await ctx.plugin({
				name: "runtime-test-prerequisites",
				apply(ctx: Context) {
					ctx.provide("subagents", { rootOf: (agent: Agent) => agent } as never);
					ctx.provide("tokenMeter", { measure: () => ({ totalTokens: 1 }) } as never);
					ctx.provide("agentDefaultModel", {
						currentSelection: () => ({ provider, model: "A" })
					} as never);
				}
			});
			const adapter = new RecordingAdapter();
			ctx.llm.registerAdapter([provider], adapter);
			if (plan === "registered") {
				await ctx.sessionProjections.register(planProjectionDefinition);
			} else if (plan === "invalid-view") {
				// Keep the production fold/schema, but exercise a broken wire view.
				await ctx.sessionProjections.register({
					...planProjectionDefinition,
					wire: {
						...planProjectionDefinition.wire,
						view: () => ({ active: "invalid", pending: false }) as never
					}
				});
			}
			let policy = await ctx.plugin(plugin, rawConfig);
			const harness = await mountAgentLoopTestHarness(ctx);
			const agent = await harness.create(SessionId(`runtime-model-${plan}`), { provider, model: "A" });
			assert.deepEqual(agent.ctx.tools.getAll(agent).map(tool => tool.name).sort(), toolNames);
			assert.deepEqual(ctx.tools.getAll(), [], "tools are agent-local, not global");
			if (plan === "registered") assert.equal(isPlanModeActive(agent, ctx), false);
			else assert.throws(() => isPlanModeActive(agent, ctx));

			const errors: unknown[] = [];
			ctx.on("agent/error", ({ error }) => { errors.push(error); });
			const captured: string[] = [];
			agent.ctx.on("agent/pre-step", async ({ step, modelSelection }, next) => {
				captured.push(modelSelection.model);
				if (step === 1) {
					assert.equal(modelSelection.model, "A");
					const selected = await applyModelSelection(agent, ctx, { provider, model: "B" });
					assert.equal(selected.model, "B");
					assert.equal(agent.model.current()?.model, "B");
				}
				return next();
			});
			adapter.onFirstRequest = () => agent.steer(userInput("synthetic second-step input"));
			agent.followup(userInput("first-step input"));
			await agent.whenIdle();

			assert.deepEqual(errors, [], "driver must not fail when plan view is absent/broken");
			assert.equal(agent.status, "idle");
			assert.deepEqual(captured, ["A", "B"]);
			assert.deepEqual(adapter.requests.map(request => request.model), ["A", "B"]);
			const headers = agent.session.snapshotEvents().filter(event => event.type === "request/header");
			assert.equal(headers.length, 2);
			for (const [index, event] of headers.entries()) {
				const request = adapter.requests[index]!;
				assert.equal(event.data.header.config.provider, request.provider);
				assert.equal(event.data.header.config.model, request.model);
				assert.deepEqual(event.data.header.tools, request.tools);
				assert.deepEqual(request.tools?.map(tool => tool.name).sort(), toolNames);
				assert.match(activeContext(request), new RegExp(`Current active model: ${provider}/${request.model}`));
			}
			assert.doesNotMatch(activeContext(adapter.requests[0]!), /runtime-test\/B/);
			assert.match(JSON.stringify(adapter.requests[1]!.messages), /synthetic second-step input/);
			assert.equal(agent.session.snapshotEvents().filter(event => event.type === "model/selection").length, 1);

			await policy.dispose();
			assert.deepEqual(agent.ctx.tools.getAll(agent), [], "unload removes every root-agent tool");
			policy = await ctx.plugin(plugin, rawConfig);
			assert.deepEqual(agent.ctx.tools.getAll(agent).map(tool => tool.name).sort(), toolNames,
				"reapply to an existing agent neither leaks nor duplicates tools");
			await policy.dispose();
			assert.deepEqual(agent.ctx.tools.getAll(agent), []);
		});
}
