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
