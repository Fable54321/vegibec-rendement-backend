import assert from "node:assert/strict";
import test from "node:test";
import { analyzeTransportDocument } from "./transport.controller";

test("logs safe structured diagnostics when the recognition provider returns invalid JSON", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  const originalOpenAiKey = process.env.OPENAI_API_KEY;
  const originalOpenRouterKey = process.env.OPENROUTER_API_KEY;

  t.after(() => {
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
    if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalOpenAiKey;
    if (originalOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = originalOpenRouterKey;
  });

  process.env.OPENAI_API_KEY = "test-key";
  delete process.env.OPENROUTER_API_KEY;

  const upstreamBody = "<html>private provider error</html>";
  globalThis.fetch = (async () => new Response(upstreamBody, {
    status: 502,
    headers: {
      "content-type": "text/html",
      "x-request-id": "upstream-request-123",
    },
  })) as typeof fetch;

  const errorLogs: unknown[][] = [];
  console.error = ((...args: unknown[]) => {
    errorLogs.push(args);
  }) as typeof console.error;

  let responseStatus: number | undefined;
  let responseBody: unknown;
  const responseHeaders: Record<string, string> = {};
  const response: any = {
    setHeader(name: string, value: string) {
      responseHeaders[name] = value;
      return this;
    },
    status(status: number) {
      responseStatus = status;
      return this;
    },
    json(body: unknown) {
      responseBody = body;
      return this;
    },
  };

  await analyzeTransportDocument({
    body: { imageDataUrl: `data:image/png;base64,${"A".repeat(300)}` },
    params: {},
    user: { id: 42, username: "test" },
    get(name: string) {
      return name.toLowerCase() === "x-request-id" ? "transport-request-123" : undefined;
    },
  } as any, response);

  assert.equal(responseStatus, 502);
  assert.deepEqual(responseBody, {
    error: "La reconnaissance intelligente a échoué. Réessayez avec une photo plus nette.",
  });
  assert.equal(responseHeaders["X-Recognition-Request-Id"], "transport-request-123");
  assert.equal(errorLogs.length, 1);

  const [message, details] = errorLogs[0] as [string, any];
  assert.equal(message, "Transport document recognition failed");
  assert.equal(details.recognitionRequestId, "transport-request-123");
  assert.equal(details.stage, "provider-response-parse");
  assert.equal(details.provider, "openai");
  assert.equal(details.userId, 42);
  assert.equal(details.upstream.status, 502);
  assert.equal(details.upstream.contentType, "text/html");
  assert.equal(details.upstream.requestId, "upstream-request-123");
  assert.equal(details.upstream.responseCharacters, upstreamBody.length);
  assert.equal(details.imageInput.images[0].mimeType, "image/png");
  assert.equal(JSON.stringify(details).includes(upstreamBody), false);
  assert.equal(JSON.stringify(details).includes("A".repeat(100)), false);
});

test("uses a forced transport-document tool for Nemotron output", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  const originalOpenAiKey = process.env.OPENAI_API_KEY;
  const originalOpenRouterKey = process.env.OPENROUTER_API_KEY;
  const originalOpenRouterModel = process.env.OPENROUTER_VISION_MODEL;

  t.after(() => {
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
    if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalOpenAiKey;
    if (originalOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = originalOpenRouterKey;
    if (originalOpenRouterModel === undefined) delete process.env.OPENROUTER_VISION_MODEL;
    else process.env.OPENROUTER_VISION_MODEL = originalOpenRouterModel;
  });

  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.OPENROUTER_VISION_MODEL =
    "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free";
  delete process.env.OPENAI_API_KEY;

  let requestBody: any;
  globalThis.fetch = (async (_url, init) => {
    requestBody = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({
      id: "generation-123",
      model: process.env.OPENROUTER_VISION_MODEL,
      provider: "Nvidia",
      choices: [{
        finish_reason: "tool_calls",
        native_finish_reason: "tool_calls",
        message: {
          content: null,
          tool_calls: [{
            function: {
              name: "submit_transport_document",
              arguments: JSON.stringify({
                clientName: "Test Client",
                clientNumber: "42",
                address: "1 Test Road",
                city: "Montréal",
                province: "QC",
                postalCode: "H0H 0H0",
                customerPo: null,
                salesOrderNumber: null,
                voyageNumber: "14066",
                loadedDate: "2026-12-07",
                pallets: 1,
                totalWeight: 100,
                rawText: "No Voyage 14066",
                products: [],
              }),
            },
          }],
        },
      }],
      usage: {
        prompt_tokens: 1_000,
        completion_tokens: 500,
        total_tokens: 1_500,
      },
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const errorLogs: unknown[][] = [];
  console.error = ((...args: unknown[]) => {
    errorLogs.push(args);
  }) as typeof console.error;

  let responseBody: any;
  const response: any = {
    setHeader() { return this; },
    status() { return this; },
    json(body: unknown) { responseBody = body; return this; },
  };

  await analyzeTransportDocument({
    body: { imageDataUrl: "data:image/png;base64,AAAA" },
    params: {},
    user: { id: 42, username: "test" },
    get() { return undefined; },
  } as any, response);

  assert.equal(errorLogs.length, 0);
  assert.equal(requestBody.max_tokens, 8_000);
  assert.equal(requestBody.response_format, undefined);
  assert.equal(requestBody.tools[0].function.name, "submit_transport_document");
  assert.equal(
    requestBody.tool_choice.function.name,
    "submit_transport_document",
  );
  assert.equal(responseBody.clientName, "Test Client");
  assert.equal(responseBody.voyageNumber, "14066");
  assert.equal(responseBody.recognitionProvider, "openrouter");
});

test("reports token-limit truncation with finish, usage, and rate-limit details", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  const originalOpenAiKey = process.env.OPENAI_API_KEY;
  const originalOpenRouterKey = process.env.OPENROUTER_API_KEY;
  const originalOpenRouterModel = process.env.OPENROUTER_VISION_MODEL;

  t.after(() => {
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
    if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalOpenAiKey;
    if (originalOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = originalOpenRouterKey;
    if (originalOpenRouterModel === undefined) delete process.env.OPENROUTER_VISION_MODEL;
    else process.env.OPENROUTER_VISION_MODEL = originalOpenRouterModel;
  });

  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.OPENROUTER_VISION_MODEL =
    "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free";
  delete process.env.OPENAI_API_KEY;

  globalThis.fetch = (async () => new Response(JSON.stringify({
    id: "generation-truncated",
    model: process.env.OPENROUTER_VISION_MODEL,
    provider: "Nvidia",
    choices: [{
      finish_reason: "length",
      native_finish_reason: "length",
      message: { content: "{\"clientName\":\"cut off" },
    }],
    usage: {
      prompt_tokens: 2_000,
      completion_tokens: 8_000,
      completion_tokens_details: { reasoning_tokens: 4_000 },
      total_tokens: 10_000,
      cost: 0,
    },
  }), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "x-ratelimit-limit": "20",
      "x-ratelimit-remaining": "12",
      "x-ratelimit-reset": "1796649400000",
    },
  })) as typeof fetch;

  const errorLogs: unknown[][] = [];
  console.error = ((...args: unknown[]) => {
    errorLogs.push(args);
  }) as typeof console.error;

  let responseStatus: number | undefined;
  let responseBody: any;
  const response: any = {
    setHeader() { return this; },
    status(status: number) { responseStatus = status; return this; },
    json(body: unknown) { responseBody = body; return this; },
  };

  await analyzeTransportDocument({
    body: { imageDataUrl: "data:image/png;base64,AAAA" },
    params: {},
    user: { id: 42, username: "test" },
    get() { return undefined; },
  } as any, response);

  assert.equal(responseStatus, 502);
  assert.equal(responseBody.code, "RECOGNITION_OUTPUT_TRUNCATED");
  assert.equal(errorLogs.length, 1);
  const details = errorLogs[0][1] as any;
  assert.equal(details.stage, "model-output-truncated");
  assert.equal(details.upstream.provider, "Nvidia");
  assert.equal(details.upstream.finishReason, "length");
  assert.equal(details.upstream.nativeFinishReason, "length");
  assert.equal(details.upstream.usage.completionTokens, 8_000);
  assert.equal(details.upstream.usage.reasoningTokens, 4_000);
  assert.equal(details.upstream.rateLimit.limit, "20");
  assert.equal(details.upstream.rateLimit.remaining, "12");
  assert.match(details.error.message, /8000-token generation limit/);
});
