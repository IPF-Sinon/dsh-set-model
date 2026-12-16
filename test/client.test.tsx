import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { apply, inject } from "../src/client/index.js";
import { buildOps, ModelPolicyPanel, readForm, type ModelPolicyRemote } from "../src/client/panel.js";

// Only the transient success notice needs window; no DOM or network is used.
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
Object.defineProperty(globalThis, "window", {
	configurable: true,
	value: { setTimeout: () => 1, clearTimeout: () => {} }
});
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
after(() => {
	if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
	else Reflect.deleteProperty(globalThis, "window");
	Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

function source() {
	return {
		ns: "set-model",
		revision: 7,
		secrets: [{ path: ["jevApiKey"], set: true }],
		value: {
			presets: [{ id: "daily", provider: "saved-provider", model: "saved-model", reasoningEffort: "high" }],
			policyPrompt: "saved policy",
			jevEnabled: true
		}
	};
}

function currentRemote(): ModelPolicyRemote {
	return {
		settings: {
			describe: async () => ({ ok: true, value: { writable: true, namespaces: [source()] } }),
			mutate: async () => ({ ok: true, value: { revision: 8 } })
		},
		models: {
			catalog: async () => ({
				ok: true,
				value: {
					default: { provider: "catalog-provider", model: "catalog-model" },
					routableProviders: ["catalog-provider"],
					groups: [{ id: "catalog-provider", name: "Catalog provider", models: [{ id: "catalog-model", name: "Catalog model" }] }],
					failures: []
				}
			})
		}
	};
}

async function mount(t: TestContext, remote?: ModelPolicyRemote): Promise<ReactTestRenderer> {
	let renderer!: ReactTestRenderer;
	await act(async () => { renderer = create(<ModelPolicyPanel remote={remote} />); });
	t.after(async () => { await act(async () => { renderer.unmount(); }); });
	return renderer;
}

function saveButton(renderer: ReactTestRenderer) {
	return renderer.root.findAllByType("button").find((button) => button.children.includes("保存并生效") || button.children.includes("保存中…"))!;
}

function rendered(renderer: ReactTestRenderer): string {
	return JSON.stringify(renderer.toJSON());
}

test("readForm reads resolved values or base, without ever reading an old unredacted key", () => {
	const section = { ...source().value, allowedProviders: ["a", "b"] };
	Object.defineProperty(section, "jevApiKey", { get: () => { throw new Error("secret must not be read"); } });
	const form = readForm({ ...source(), value: section });
	assert.equal(form.jevApiKey, "");
	assert.equal(form.jevApiKeyConfigured, true);
	assert.equal(form.clearJevApiKey, false);
	assert.equal(form.allowedProviders, "a, b");
	assert.equal(form.presets[0].model, "saved-model");
	assert.equal(form.jevConfidenceThreshold, 0.7);
	assert.equal(readForm({ base: section }).policyPrompt, "saved policy");
	assert.equal(readForm({ base: section }).jevApiKeyConfigured, false);
	assert.equal(readForm({ ...source(), secrets: [{ path: ["other", "jevApiKey"], set: true }] }).jevApiKeyConfigured, false);
	assert.equal(readForm({ ...source(), secrets: [{ path: ["jevApiKey"], set: false }] }).jevApiKeyConfigured, false);
	assert.equal(readForm(undefined).jevApiKey, "");
});

test("buildOps preserves an empty/whitespace key, replaces a new key, and only explicitly clears", () => {
	const form = readForm(source());
	const keyOps = (state = form) => buildOps(state).filter((op) => op.path[0] === "jevApiKey");
	assert.deepEqual(keyOps(), []);
	assert.deepEqual(keyOps({ ...form, jevApiKey: "  \t" }), []);
	assert.deepEqual(keyOps({ ...form, jevApiKey: "  synthetic-replacement  " }), [
		{ op: "set", path: ["jevApiKey"], value: "synthetic-replacement" }
	]);
	assert.deepEqual(keyOps({ ...form, clearJevApiKey: true }), [{ op: "set", path: ["jevApiKey"], value: "" }]);
	assert.deepEqual(keyOps({ ...form, jevApiKey: "synthetic-replacement", clearJevApiKey: true }), [
		{ op: "set", path: ["jevApiKey"], value: "" }
	]);
	assert.deepEqual(keyOps({ ...form, jevEnabled: false }), []);
	assert.ok(buildOps({ ...form, jevEnabled: false }).some((op) => op.path[0] === "policyPrompt"));
});

test("buildOps keeps existing namespace fields and plan unset/set behavior", () => {
	const form = readForm(source());
	const ops = buildOps({ ...form, allowedProviders: " a, , b ", planPreset: " daily " });
	assert.deepEqual(ops.find((op) => op.path[0] === "presets")?.value, [
		{ id: "daily", provider: "saved-provider", model: "saved-model", reasoningEffort: "high" }
	]);
	assert.deepEqual(ops.find((op) => op.path[0] === "allowedProviders")?.value, ["a", "b"]);
	assert.deepEqual(ops.find((op) => op.path[0] === "planPreset"), { op: "set", path: ["planPreset"], value: "daily" });
	assert.deepEqual(ops.find((op) => op.path[0] === "planModel"), { op: "unset", path: ["planModel"] });
	assert.deepEqual(buildOps({ ...form, planModel: { ...form.planModel, provider: "p", model: "m", reasoningEffort: "low" } })
		.find((op) => op.path[0] === "planModel")?.value, { provider: "p", model: "m", reasoningEffort: "low" });
	assert.ok(ops.every((op) => !["jevApiKeyConfigured", "clearJevApiKey", "mode", "enableAgentTools"].includes(op.path[0])));
});

test("client registration injects remote.models and retains settings.section/model-policy", () => {
	assert.deepEqual(inject, ["slots", "remote", "remote.settings", "remote.models"]);
	const remote = currentRemote();
	let registered = false;
	apply({
		get: (name) => { assert.equal(name, "remote"); return remote; },
		slots: {
			inject: (slot, register) => { assert.equal(slot, "settings.section"); register(); },
			register: (entry, component) => {
				assert.equal(entry.name, "settings.section");
				assert.equal(entry.id, "model-policy");
				assert.equal(entry.order, 132);
				assert.deepEqual(entry.inject(), { remote });
				assert.equal(component, ModelPolicyPanel);
				registered = true;
			}
		}
	});
	assert.equal(registered, true);
});

test("currentRemote uses models.catalog and settings ok/value, keeps stored routes, and saves with updated revision", async (t) => {
	const remote = currentRemote();
	const catalog = t.mock.method(remote.models!, "catalog");
	const mutations: Array<{ ns: string; ops: ReturnType<typeof buildOps>; revision?: number }> = [];
	remote.settings.mutate = async (ns, ops, revision) => {
		mutations.push({ ns, ops, revision });
		return { ok: true, value: { revision: (revision ?? 0) + 1 } };
	};
	const renderer = await mount(t, remote);
	assert.equal(catalog.mock.callCount(), 1);
	const options = renderer.root.findAllByType("option").map((option) => option.props.value);
	for (const value of ["catalog-provider", "saved-provider", "saved-model", "high"]) assert.ok(options.includes(value));
	assert.equal(renderer.root.findByProps({ type: "password" }).props.value, "");
	assert.match(rendered(renderer), /已配置；留空不修改/);
	assert.equal(saveButton(renderer).props.disabled, false);
	await act(async () => {
		renderer.root.findAllByType("select")[0].props.onChange({ target: { value: "catalog-provider" } });
	});
	assert.ok(renderer.root.findAllByType("option").some((option) => option.props.value === "catalog-model"));
	await act(async () => {
		renderer.root.findAllByType("select")[1].props.onChange({ target: { value: "catalog-model" } });
	});
	await act(async () => { saveButton(renderer).props.onClick(); });
	await act(async () => { saveButton(renderer).props.onClick(); });
	assert.deepEqual(mutations.map((call) => call.revision), [7, 8]);
	assert.ok(mutations.every((call) => call.ns === "set-model" && !call.ops.some((op) => op.path[0] === "jevApiKey")));
	assert.deepEqual(mutations[0].ops.find((op) => op.path[0] === "presets")?.value,
		[{ id: "daily", provider: "catalog-provider", model: "catalog-model" }]);
	assert.match(rendered(renderer), /已保存并热生效/);
});

test("no model catalog keeps saved route options, reports failure, and permits saving other settings with Jev disabled", async (t) => {
	const remote = currentRemote();
	delete remote.models;
	const mutate = t.mock.method(remote.settings, "mutate");
	const renderer = await mount(t, remote);
	assert.match(rendered(renderer), /模型目录不可用/);
	for (const value of ["saved-provider", "saved-model", "high"]) {
		assert.ok(renderer.root.findAllByType("option").some((option) => option.props.value === value));
	}
	const jevToggle = renderer.root.findAllByType("input").find((input) =>
		input.props.type === "checkbox" && input.parent?.children.includes("Jev 自动切档位"))!;
	await act(async () => { jevToggle.props.onChange({ target: { checked: false } }); });
	assert.equal(saveButton(renderer).props.disabled, false);
	await act(async () => { saveButton(renderer).props.onClick(); });
	assert.equal(mutate.mock.callCount(), 1);
	const ops = mutate.mock.calls[0].arguments[1];
	assert.ok(ops.some((op) => op.path[0] === "jevEnabled" && op.value === false));
	assert.ok(!ops.some((op) => op.path[0] === "jevApiKey"));
});

for (const failure of ["returned", "thrown"] as const) {
	test(`catalog ${failure} failure reports error without dropping saved route`, async (t) => {
		const remote = currentRemote();
		remote.models!.catalog = async () => {
			if (failure === "thrown") throw new Error("catalog unavailable");
			return { ok: false, error: { message: "catalog unavailable" } };
		};
		const renderer = await mount(t, remote);
		assert.match(rendered(renderer), /catalog unavailable/);
		assert.ok(renderer.root.findAllByType("option").some((option) => option.props.value === "saved-model"));
		assert.equal(saveButton(renderer).props.disabled, false);
	});
}

for (const failure of ["returned", "thrown", "missing namespace", "read only", "no remote"] as const) {
	test(`settings ${failure} leaves save disabled and cannot mutate an empty form`, async (t) => {
		const remote = currentRemote();
		const mutate = t.mock.method(remote.settings, "mutate");
		remote.settings.describe = async () => {
			if (failure === "thrown") throw new Error("settings read failed");
			if (failure === "returned") return { ok: false, error: { message: "settings read failed" } };
			return { ok: true, value: { writable: failure !== "read only", namespaces: failure === "missing namespace" ? [] : [source()] } };
		};
		const renderer = await mount(t, failure === "no remote" ? undefined : remote);
		assert.equal(saveButton(renderer).props.disabled, true);
		assert.match(rendered(renderer), /settings read failed|未找到设置命名空间|只读|设置服务不可用/);
		// Even a direct callback cannot bypass the write guard.
		await act(async () => { saveButton(renderer).props.onClick(); });
		assert.equal(mutate.mock.callCount(), 0);
	});
}

test("secret replacement and explicit clear are one-shot writes, with clear wording and no value hydration", async (t) => {
	const remote = currentRemote();
	const mutate = t.mock.method(remote.settings, "mutate");
	const renderer = await mount(t, remote);
	await act(async () => {
		renderer.root.findByProps({ type: "password" }).props.onChange({ target: { value: "synthetic-replacement" } });
	});
	await act(async () => { saveButton(renderer).props.onClick(); });
	assert.equal(renderer.root.findByProps({ type: "password" }).props.value, "");
	assert.match(rendered(renderer), /已配置；留空不修改/);
	assert.deepEqual(mutate.mock.calls[0].arguments[1].find((op) => op.path[0] === "jevApiKey"),
		{ op: "set", path: ["jevApiKey"], value: "synthetic-replacement" });
	const clear = renderer.root.findAllByType("input").find((input) =>
		input.props.type === "checkbox" && input.parent?.children.some((child) => typeof child === "string" && child.includes("保存时清除")))!;
	await act(async () => { clear.props.onChange({ target: { checked: true } }); });
	assert.equal(renderer.root.findByProps({ type: "password" }).props.disabled, true);
	await act(async () => { saveButton(renderer).props.onClick(); });
	assert.deepEqual(mutate.mock.calls[1].arguments[1].find((op) => op.path[0] === "jevApiKey"),
		{ op: "set", path: ["jevApiKey"], value: "" });
	assert.match(rendered(renderer), /未配置；留空不修改/);
	await act(async () => { saveButton(renderer).props.onClick(); });
	assert.ok(!mutate.mock.calls[2].arguments[1].some((op) => op.path[0] === "jevApiKey"));
});

for (const clearBeforeSave of [false, true]) {
	test(`pending save locks secret intent (${clearBeforeSave ? "clear" : "preserve"}) and unlocks the next explicit clear`, async (t) => {
		const remote = currentRemote();
		let resolve!: (value: { ok: boolean; value: { revision: number } }) => void;
		const pending = new Promise<{ ok: boolean; value: { revision: number } }>((done) => { resolve = done; });
		const mutations: Array<ReturnType<typeof buildOps>> = [];
		remote.settings.mutate = async (_ns, ops) => {
			mutations.push(ops);
			return mutations.length === 1 ? pending : { ok: true, value: { revision: 9 } };
		};
		const renderer = await mount(t, remote);
		const clearCheckbox = () => renderer.root.findAllByType("input").find((input) =>
			input.props.type === "checkbox" && input.parent?.children.some((child) => typeof child === "string" && child.includes("保存时清除")))!;
		if (clearBeforeSave) {
			await act(async () => { clearCheckbox().props.onChange({ target: { checked: true } }); });
		}
		await act(async () => { saveButton(renderer).props.onClick(); });
		assert.equal(saveButton(renderer).props.disabled, true);
		assert.deepEqual(saveButton(renderer).children, ["保存中…"]);
		assert.equal(renderer.root.findByProps({ type: "password" }).props.disabled, true);
		// A real browser cannot create a newer clear intent through these disabled controls.
		assert.equal(clearCheckbox().props.disabled, true);
		assert.equal(clearCheckbox().props.checked, clearBeforeSave);
		assert.deepEqual(mutations[0].filter((op) => op.path[0] === "jevApiKey"),
			clearBeforeSave ? [{ op: "set", path: ["jevApiKey"], value: "" }] : []);
		await act(async () => { saveButton(renderer).props.onClick(); });
		assert.equal(mutations.length, 1);
		await act(async () => { resolve({ ok: true, value: { revision: 8 } }); });
		assert.equal(saveButton(renderer).props.disabled, false);
		assert.deepEqual(saveButton(renderer).children, ["保存并生效"]);
		assert.equal(renderer.root.findByProps({ type: "password" }).props.disabled, false);
		assert.equal(clearCheckbox().props.disabled, false);
		assert.equal(clearCheckbox().props.checked, false);
		// A new intent entered after the first save completes survives into the next write.
		await act(async () => { clearCheckbox().props.onChange({ target: { checked: true } }); });
		await act(async () => { saveButton(renderer).props.onClick(); });
		assert.deepEqual(mutations[1].find((op) => op.path[0] === "jevApiKey"),
			{ op: "set", path: ["jevApiKey"], value: "" });
	});
}

test("a revision conflict preserves host diagnostic and does not adopt a new revision", async (t) => {
	const remote = currentRemote();
	const revisions: Array<number | undefined> = [];
	remote.settings.mutate = async (_ns, _ops, revision) => {
		revisions.push(revision);
		return { ok: false, error: { message: "设置版本冲突：expected 7, actual 9，请重新读取。" } };
	};
	const renderer = await mount(t, remote);
	await act(async () => { saveButton(renderer).props.onClick(); });
	assert.match(rendered(renderer), /设置版本冲突.*请重新读取/);
	await act(async () => { saveButton(renderer).props.onClick(); });
	assert.deepEqual(revisions, [7, 7]);
	assert.doesNotMatch(rendered(renderer), /已保存并热生效/);
});
