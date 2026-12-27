import { test } from "node:test";
import assert from "node:assert/strict";

process.env.OLLAMA_BASE_URL = "http://127.0.0.1:11434";

const { answerWithLocalLlm, LocalLlmError } = require("../src/local-llm");

function fakeResponse(message: unknown) {
  return new Response(JSON.stringify({ message }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("local LLM uses scoped tools and returns facts from trusted tool results", async () => {
  const originalFetch = globalThis.fetch;
  const originalBaseUrl = process.env.OLLAMA_BASE_URL;
  const requests: Array<{ url: string; body: any }> = [];
  const responses = [
    fakeResponse({
      role: "assistant",
      content: "",
      tool_calls: [
        { function: { name: "get_order", arguments: {} } },
        { function: { name: "get_rider_location", arguments: {} } },
      ],
    }),
    fakeResponse({ role: "assistant", content: "Your order is currently READY, at the last reported rider location." }),
  ];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    const response = responses.shift();
    if (!response) throw new Error("Unexpected Ollama request");
    return response;
  }) as typeof fetch;

  try {
    const result = await answerWithLocalLlm("Where is my order?", {
      get_order: () => ({
        order_id: "order-1", status: "READY", payment_status: "SUCCEEDED", order_age_minutes: 4,
      }),
      get_rider_location: () => ({ available: true, lat: 28.6, lng: 77.2, eta_seconds: 90 }),
      classify_delay: () => ({
        reason: "rider_arrival_pending", delayed: false, age_minutes: 4,
        stage_age_minutes: 1, threshold_minutes: 10,
      }),
    });
    assert.match(result.answer, /order-1 is READY/i);
    assert.match(result.answer, /latitude 28\.6, longitude 77\.2/);
    assert.match(result.answer, /ETA estimate is 90 seconds/);
    assert.deepEqual(result.tool_calls, ["get_order", "get_rider_location"]);
    assert.equal(requests.length, 2);
    assert.ok(requests.every((request) => request.url === "http://127.0.0.1:11434/api/chat"));
    assert.ok(requests[1].body.messages.some((message: any) =>
      message.role === "tool" && message.tool_name === "get_rider_location"));

    responses.push(fakeResponse({
      role: "assistant",
      content: "",
      tool_calls: [
        { function: { name: "get_order", arguments: {} } },
        { function: { name: "classify_delay", arguments: {} } },
      ],
    }));
    responses.push(fakeResponse({ role: "assistant", content: "Your order is late and was DELIVERED." }));
    const delayResult = await answerWithLocalLlm("Why is it late?", {
      get_order: () => ({
        order_id: "order-2", status: "PLACED", payment_status: "PENDING", order_age_minutes: 0,
      }),
      get_rider_location: () => ({ available: false, reason: "No assigned rider" }),
      classify_delay: () => ({
        reason: "payment_pending", delayed: false, age_minutes: 0,
        stage_age_minutes: 0, threshold_minutes: 10,
      }),
    });
    assert.match(delayResult.answer, /does not currently flag a delay/);
    assert.match(delayResult.answer, /0 of 10 minutes/);
    assert.match(delayResult.answer, /status is PLACED/);
    assert.doesNotMatch(delayResult.answer, /is late|was DELIVERED/i);
    assert.ok(delayResult.tool_calls.includes("classify_delay"));
  } finally {
    globalThis.fetch = originalFetch;
    if (originalBaseUrl === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = originalBaseUrl;
  }
});

test("local LLM refuses remote model URLs without making a network request", async () => {
  const originalFetch = globalThis.fetch;
  const originalBaseUrl = process.env.OLLAMA_BASE_URL;
  let fetchCalled = false;
  process.env.OLLAMA_BASE_URL = "https://api.groq.com";
  globalThis.fetch = (async () => {
    fetchCalled = true;
    throw new Error("Remote call must not happen");
  }) as typeof fetch;

  try {
    await assert.rejects(
      () => answerWithLocalLlm("Why is it late?", {
        get_order: () => ({
          order_id: "order-3", status: "READY", payment_status: "SUCCEEDED", order_age_minutes: 1,
        }),
        get_rider_location: () => ({ available: false, reason: "No assigned rider" }),
        classify_delay: () => ({
          reason: "rider_dispatch_pending", delayed: false, age_minutes: 1,
          stage_age_minutes: 1, threshold_minutes: 5,
        }),
      }),
      (error: Error) => error instanceof LocalLlmError && error.code === "LOCAL_LLM_ONLY",
    );
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalBaseUrl === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = originalBaseUrl;
  }
});
