// Realm routing for nested completions (issue #92): a streamSimple call whose
// session id matches no live member must reach the sole member flagged as
// foreign, so the provider can keep it off the parent's turn queue. Own ids,
// `id:` prefixes and claimed signals stay non-foreign; a multi-member realm
// keeps failing closed on unmatched ids.

import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import type { Api, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { __resetRealmForTests, bridgeRealm, type BridgeRoute, type BridgeStreamSimple } from "../src/runtime.ts";

afterEach(async () => {
	await __resetRealmForTests();
});

const dummyModel = {
	id: "gemini-3-flash",
	name: "Gemini 3 Flash",
	api: "agy-bridge",
	provider: "antigravity",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 100_000,
	maxTokens: 8192,
} as unknown as Model<Api>;

const emptyContext = { messages: [] } as unknown as TranscriptContext;

function okStream(label: string): ReturnType<BridgeStreamSimple> {
	const s = createAssistantMessageEventStream();
	s.push({
		type: "done",
		reason: "stop",
		message: {
			role: "assistant",
			content: [{ type: "text", text: label }],
			api: "agy-bridge",
			provider: "antigravity",
			model: "gemini-3-flash",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: Date.now(),
		},
	});
	s.end();
	return s;
}

function recordingPort(sessionId: string | undefined) {
	const routes: Array<BridgeRoute | undefined> = [];
	const port = {
		sessionId: () => sessionId,
		streamSimple: ((_m, _c, _o, route) => {
			routes.push(route);
			return okStream("ok");
		}) as BridgeStreamSimple,
		hasActiveTurn: () => false,
		conversationId: () => undefined,
	};
	return { port, routes };
}

test("runtime: an unmatched session id reaches the sole member flagged foreign", async () => {
	const realm = bridgeRealm();
	const { port, routes } = recordingPort("sess-parent");
	realm.join(port);
	await realm.streamSimple(dummyModel, emptyContext, { sessionId: "review-abc-123" } as never).result();
	assert.equal(routes.length, 1);
	assert.equal(routes[0]?.foreign, true);
});

test("runtime: exact ids, prefixed ids and claimed signals are not foreign", async () => {
	const realm = bridgeRealm();
	const { port, routes } = recordingPort("sess-parent");
	const session = realm.join(port);
	await realm.streamSimple(dummyModel, emptyContext, { sessionId: "sess-parent" } as never).result();
	await realm.streamSimple(dummyModel, emptyContext, { sessionId: "sess-parent:sub" } as never).result();
	const claimSignal = new AbortController().signal;
	session.claim(claimSignal);
	await realm.streamSimple(dummyModel, emptyContext, { sessionId: "synthetic-summary-id", signal: claimSignal } as never).result();
	assert.deepEqual(
		routes.map((r) => r?.foreign),
		[false, false, false],
	);
});

test("runtime: an unclaimed call with no session id is foreign when the member's id is known", async () => {
	const realm = bridgeRealm();
	const { port, routes } = recordingPort("sess-parent");
	realm.join(port);
	await realm.streamSimple(dummyModel, emptyContext, {} as never).result();
	assert.equal(routes[0]?.foreign, true);
});

test("runtime: an unmatched id with two live members still fails closed", async () => {
	const realm = bridgeRealm();
	const a = recordingPort("sess-a");
	const b = recordingPort("sess-b");
	realm.join(a.port);
	realm.join(b.port);
	const res = await realm.streamSimple(dummyModel, emptyContext, { sessionId: "review-abc-123" } as never).result();
	assert.equal(res.stopReason, "error");
	assert.equal(a.routes.length, 0);
	assert.equal(b.routes.length, 0);
});

test("runtime: a member whose own id is unknown is never flagged foreign", async () => {
	const realm = bridgeRealm();
	const { port, routes } = recordingPort(undefined);
	realm.join(port);
	await realm.streamSimple(dummyModel, emptyContext, { sessionId: "review-abc-123" } as never).result();
	assert.equal(routes[0]?.foreign, false);
});
