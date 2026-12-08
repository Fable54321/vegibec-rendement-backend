import type { Request, Response } from "express";
import crypto from "crypto";
import { pool } from "../../db";
import { geocodeAddress } from "./geocoding.service";

import {
  getRouteGeometry,
  getRouteMatrix,
  type RouteLocation,
} from "../Transports/osrm.service";

import {
  optimizeRoundTrip,
} from "../Transports/routeOptimizer.service";
import { getHereFinalRoute } from "../Transports/hereRouting.service";
import { resolveTransportDocumentDate } from "./transportDocumentDate";
import { normalizeTransportDocumentAnalysis } from "./transportDocumentAnalysis";
import {
  normalizeProductCode,
  resolveProductCode,
} from "./transportProductCode";
import {
  extractTransportSalesOrderNumber,
  normalizeTransportSalesOrderNumber,
} from "./transportSalesOrderNumber";

interface OptimizeRouteBody {
  locations: RouteLocation[];
  departureTime?: string;
  traffic?: boolean;
  preserveOrder?: boolean;
  matrixOnly?: boolean;
}

type TransportRecognitionProvider = "openai" | "openrouter" | "unconfigured";

type TransportRecognitionStage =
  | "configuration"
  | "input-validation"
  | "provider-request"
  | "provider-response-read"
  | "provider-response-parse"
  | "provider-rejected"
  | "model-output-validation"
  | "model-output-truncated"
  | "model-output-parse"
  | "analysis-normalization";

const NEMOTRON_OMNI_MODEL =
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free";
const TRANSPORT_RECOGNITION_MAX_TOKENS = 8_000;
const TRANSPORT_RECOGNITION_TOOL_NAME = "submit_transport_document";

function safeRecognitionDiagnosticText(
  value: unknown,
  maximumLength = 2_000,
): string | undefined {
  if (typeof value !== "string" || !value) return undefined;

  return value
    .replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=_-]+/gi, "[redacted image data]")
    .replace(/(bearer\s+)[^\s,;]+/gi, "$1[redacted]")
    .replace(/\bsk-[a-z0-9_-]{8,}\b/gi, "[redacted API key]")
    .replace(/[a-z0-9+/=_-]{200,}/gi, "[redacted encoded data]")
    .slice(0, maximumLength);
}

function recognitionErrorDetails(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: safeRecognitionDiagnosticText(error.message),
      stack: safeRecognitionDiagnosticText(error.stack, 8_000),
    };
  }

  return {
    name: "NonErrorThrown",
    message: safeRecognitionDiagnosticText(String(error)),
  };
}

function parseRecognitionJson(value: string, source: string): any {
  try {
    return JSON.parse(value);
  } catch (error) {
    const position = error instanceof Error
      ? error.message.match(/position\s+\d+/i)?.[0]
      : undefined;
    throw new SyntaxError(
      `${source} returned invalid JSON${position ? ` at ${position}` : ""} (${value.length} characters)`,
    );
  }
}

function upstreamRecognitionErrorDetails(payload: any): Record<string, unknown> | undefined {
  const upstreamError = payload?.error ?? payload?.choices?.[0]?.error;
  if (!upstreamError) return undefined;

  const metadata = upstreamError.metadata;

  return {
    code: safeRecognitionDiagnosticText(String(upstreamError.code ?? "")) || undefined,
    type: safeRecognitionDiagnosticText(String(upstreamError.type ?? "")) || undefined,
    param: safeRecognitionDiagnosticText(String(upstreamError.param ?? "")) || undefined,
    message: safeRecognitionDiagnosticText(upstreamError.message),
    metadata: metadata && typeof metadata === "object"
      ? {
          limitSource: safeRecognitionDiagnosticText(metadata.limit_source, 256),
          providerName: safeRecognitionDiagnosticText(metadata.provider_name, 256),
          retryAfterSeconds: Number.isFinite(Number(metadata.retry_after_seconds))
            ? Number(metadata.retry_after_seconds)
            : undefined,
          remedyHint: safeRecognitionDiagnosticText(metadata.remedy_hint, 1_000),
        }
      : undefined,
  };
}

function openRouterUsageDetails(usage: any): Record<string, unknown> | undefined {
  if (!usage || typeof usage !== "object") return undefined;

  return {
    promptTokens: Number.isFinite(Number(usage.prompt_tokens))
      ? Number(usage.prompt_tokens)
      : undefined,
    completionTokens: Number.isFinite(Number(usage.completion_tokens))
      ? Number(usage.completion_tokens)
      : undefined,
    reasoningTokens: Number.isFinite(
      Number(usage.completion_tokens_details?.reasoning_tokens),
    )
      ? Number(usage.completion_tokens_details.reasoning_tokens)
      : undefined,
    totalTokens: Number.isFinite(Number(usage.total_tokens))
      ? Number(usage.total_tokens)
      : undefined,
    cost: Number.isFinite(Number(usage.cost)) ? Number(usage.cost) : undefined,
  };
}

function openAiUsageDetails(usage: any): Record<string, unknown> | undefined {
  if (!usage || typeof usage !== "object") return undefined;

  return {
    promptTokens: Number.isFinite(Number(usage.input_tokens))
      ? Number(usage.input_tokens)
      : undefined,
    completionTokens: Number.isFinite(Number(usage.output_tokens))
      ? Number(usage.output_tokens)
      : undefined,
    reasoningTokens: Number.isFinite(
      Number(usage.output_tokens_details?.reasoning_tokens),
    )
      ? Number(usage.output_tokens_details.reasoning_tokens)
      : undefined,
    totalTokens:
      Number.isFinite(Number(usage.input_tokens))
      && Number.isFinite(Number(usage.output_tokens))
        ? Number(usage.input_tokens) + Number(usage.output_tokens)
        : undefined,
  };
}

function recognitionRateLimitDetails(headers: Headers): Record<string, unknown> | undefined {
  const retryAfter = headers.get("retry-after") ?? undefined;
  const limit = headers.get("x-ratelimit-limit") ?? undefined;
  const remaining = headers.get("x-ratelimit-remaining") ?? undefined;
  const reset = headers.get("x-ratelimit-reset") ?? undefined;
  if (!retryAfter && !limit && !remaining && !reset) return undefined;

  return { retryAfter, limit, remaining, reset };
}

function recognitionRateLimitMetadataDetails(error: any): Record<string, unknown> | undefined {
  const metadata = error?.metadata;
  const headers = metadata?.headers;
  const headerValue = (name: string): string | undefined => {
    if (!headers || typeof headers !== "object") return undefined;
    const match = Object.entries(headers).find(
      ([key]) => key.toLowerCase() === name.toLowerCase(),
    );
    return typeof match?.[1] === "string" ? match[1] : undefined;
  };
  const retryAfter = headerValue("retry-after")
    ?? (Number.isFinite(Number(metadata?.retry_after_seconds))
      ? String(metadata.retry_after_seconds)
      : undefined);
  const limit = headerValue("x-ratelimit-limit");
  const remaining = headerValue("x-ratelimit-remaining");
  const reset = headerValue("x-ratelimit-reset");
  if (!retryAfter && !limit && !remaining && !reset) return undefined;

  return { retryAfter, limit, remaining, reset };
}

function recognitionImageDetails(value: string, index: number): Record<string, unknown> {
  const match = value.match(/^data:(image\/(?:jpeg|png|webp));base64,/i);
  const encodedCharacters = match ? Math.max(0, value.length - match[0].length) : value.length;

  return {
    position: index + 1,
    mimeType: match?.[1]?.toLowerCase() ?? null,
    dataUrlCharacters: value.length,
    encodedCharacters,
    approximateDecodedBytes: match ? Math.ceil(encodedCharacters * 0.75) : null,
  };
}

function getRecognitionRequestId(req: Request): string {
  const suppliedRequestId = req.get("x-request-id")?.trim();
  return suppliedRequestId && /^[a-z0-9._:-]{1,128}$/i.test(suppliedRequestId)
    ? suppliedRequestId
    : crypto.randomUUID();
}

function validDateOnly(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

const transportDocumentRecognitionPrompt = `Read this delivery/order document carefully. The photo is normally upright; mentally rotate it only when the text itself is clearly sideways or upside down. Preserve exact spelling and numbers.

SUPPORTED LAYOUTS: recognize both of these formats. (1) Legacy Vegibec "Chargement voyage" printed forms, using all legacy rules below. (2) Cybertrace "Commande de vente" application screenshots. First identify the layout from its visible title and structure, then apply only the corresponding layout rules. Never mix values from the two layouts.

CYBERTRACE SALES-ORDER SCREEN RULE (highest priority when the window title is "Commande de vente"): the large grid on the LEFT is only a list of many orders and must be ignored completely, including its highlighted row, customer names, dates, voyage numbers, PO values, and product-free columns. Read the selected order only from the detail panel on the RIGHT and its product table across the BOTTOM. The destination comes from the right-side "Expédié à" block; use the right-side "Vendu à" block only if "Expédié à" is empty. Extract clientNumber from the numeric prefix before the first hyphen in that destination selector (for example, "35 - Fermes Michel Riend..." means clientNumber "35"), even when the client name is visually truncated. Extract salesOrderNumber only from the right-side field "No bon de commande de vente". This is the sole order identity number. Ignore "Voyage", "Prochain no de voyage", PO numbers, and every number in the left grid when identifying the order. Extract customerPo from the right-side field "PO Client". Extract loadedDate from the date directly below the right-side label "Chargé". Extract carrier from the value directly below the right-side label "Transporteur"; preserve values such as "PICK UP" exactly and never substitute the adjacent "Vendeur" value.

CYBERTRACE PRODUCT TABLE RULE: read product rows only from the BOTTOM table. Map "Code Produit" to code, "Description" to name, and "Quantité Commandée" to quantityLabel and quantity. Do not use "Quantité Expédiée" for planning. Return lotNumber as null because "No GL" is not a lot number. For pallets, use "Nb palette réel" when it is greater than zero; otherwise use "Prévu". Map "Type palette" to palletType. The top-level pallets is the sum of those selected per-row pallet values. Read totalWeight from the bottom summary labelled "Poids total estimé". Do not calculate it and do not read totals or values from the left order list.

MULTIPLE-IMAGE RULE: when several images are supplied, they are different views of the SAME document, never separate orders. The first image is the complete screenshot. When four images are supplied, image 2 is a focused crop of the Transporteur row, image 3 is an enlarged crop of the selected-order panel on the right, and image 4 is an enlarged crop of the bottom product table and footer. Use the complete screenshot to understand the layout, then use the enlarged crops as the source of truth for exact characters, digits, and decimal values. Do not duplicate rows or totals merely because they appear in both the complete image and a crop.

ADDITIONAL CYBERTRACE PRECISION RULES: customerPo must preserve every leading zero exactly and must be returned as a string. For loadedDate, use only the date below "Chargé"; never use "Commandé", "Livré", "Expédié", or "Date modifié". Read every visible bottom product row by following each value vertically from its header. Do not confuse "Quantité Commandée" with the adjacent "Quantité Expédiée", "Prix Unitaire", "No GL", "Nb palette réel", or "Prévu" values. In the bottom summary, spaces are thousands separators. The enlarged crops supersede unclear characters in the complete screenshot.

DESTINATION ADDRESS RULE (highest priority): clientName, clientNumber, address, city, province, and postalCode must come from the destination block immediately beside or below the label "Envoyé à :" (also accept "Envoye a:", "Expédié à:", "Ship to:", "Shipped to:", or "Deliver to:"). Treat the lines grouped with that label as one block. clientNumber is the explicit customer number or the numeric prefix before the first hyphen in the destination client label; preserve leading zeroes and return it as a string. Do not use an address from "Envoyé par", "Expédié par", "Vendu à", "Sold to", "Facturé à", sender, supplier, warehouse, or company-header blocks. If the destination block is partly readable, return the readable destination fields and null for the others. If there is no destination label or the block is ambiguous, use null rather than selecting another visible address.

ITEM TABLE COLUMN RULE (highest priority for products): identify the table headers first and follow each row vertically under those headers. The value in the "Code" column is the product code and is the only value that may be returned as code. The adjacent "Lot #" / "Lot" column is traceability data, never a product identifier: return it only as lotNumber and never copy it into code, even when it is numeric or looks like a product code. If the Code cell cannot be read confidently, return code as null; do not substitute the lot number, item number, quantity, or any other number. The product is defined by the Code cell, not by Lot # or the item description.

PRODUCT CODE DIGIT RULE: inspect every digit in the Code cell at high detail, especially 6 versus 8. A 6 has an open upper curve/tail while an 8 has two closed loops. Do not default an unclear 6 to 8; use null when the digit cannot be distinguished confidently.

TOTAL WEIGHT RULE (highest priority for totalWeight): locate the shaded summary/footer row directly below the final item row. It begins with the printed label "Poids total" (or "Total weight"). Read only the number in that same summary row immediately to the right of that label. Spaces are thousands separators: for example, "187 440" means totalWeight 187440. Never use any number from the vertical "Lot #" column above it; those repeated eight-digit lot numbers are unrelated to weight. Never infer or calculate totalWeight from product quantities, catalog weights, totals elsewhere on the page, or lot numbers. If the number beside the explicit label cannot be read, return null.

LOADING DATE RULE (highest priority for loadedDate): on the Vegibec "Chargement voyage" form, locate the top-left cell of the outlined header table labelled "Shipping / Chargé". Read the printed date directly below that label in the same cell (for example, 2026-11-13) and return it as YYYY-MM-DD. Do not confuse it with "Chargement #", "Chargé chez", an order date, a delivery date, or any other date elsewhere on the document. Also accept an equivalent field labelled "Loaded" or "Loading date" on other forms. If this specific field is unreadable, return null; never substitute another date or the current date.

SALES ORDER NUMBER RULE (highest priority for salesOrderNumber): return a value only when it is printed in the selected order's explicit "No bon de commande de vente" field. Never substitute "Voyage", "Prochain no de voyage", "No client", "PO Client", "No Com.", a lot number, or any number from the left order grid. If that field is absent or unreadable, return null.

QUANTITY RULE (highest priority for quantity): copy the Qté à charger cell exactly into quantityLabel. Two formats are valid. If it is a multiplication expression such as "3x80" or "3 × 80", quantity is the calculated total 240. If it is already a total such as "50,00" or "50.0000", quantity is 50; do not multiply it by the pallet count. A comma in these French-form values is a decimal separator, so 50,00 = 50 and 1,00 = 1. Spaces are thousands separators. The shaded Total quantity and "Quantité total chargé" fields are document totals, not additional product rows.

PALLET RULE: for every item row, pallets is only the numeric value from that row's Palette column and palletType is the adjacent label such as Peco, Chep, or Régulière. Parse a displayed pallet value such as "1,00" as 1. The top-level pallets must be the sum of the item rows' numeric Palette values, not the product quantity, shaded quantity total, or last row.

For every item-table row, extract code only from Code, lotNumber only from Lot #, name only from Item, quantityLabel and quantity according to the quantity rule, and pallet information according to the pallet rule. Extract totalWeight only from the value printed next to "Poids total" / "Total weight" on the document; return the numeric pound value and do not calculate it from item rows. Extract customerPo specifically from the field labelled "PO" / "P.O."; do not substitute "No Com.", "Bon Com.", trip number, lot number, or barcode content. Also return a faithful transcription. Never invent missing values; use null. French and English documents are expected.`;

const transportDocumentRecognitionSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    clientName: { type: ["string", "null"] },
    clientNumber: { type: ["string", "null"] },
    address: { type: ["string", "null"] },
    city: { type: ["string", "null"] },
    province: { type: ["string", "null"] },
    postalCode: { type: ["string", "null"] },
    customerPo: { type: ["string", "null"] },
    salesOrderNumber: { type: ["string", "null"] },
    carrier: { type: ["string", "null"] },
    loadedDate: { type: ["string", "null"] },
    pallets: { type: ["integer", "null"] },
    totalWeight: { type: ["number", "null"] },
    rawText: { type: "string" },
    products: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          code: { type: ["string", "null"] },
          lotNumber: { type: ["string", "null"] },
          name: { type: ["string", "null"] },
          quantityLabel: { type: ["string", "null"] },
          quantity: { type: ["number", "null"] },
          pallets: { type: ["number", "null"] },
          palletType: { type: ["string", "null"] },
          unit: { type: ["string", "null"] },
        },
        required: [
          "code",
          "lotNumber",
          "name",
          "quantityLabel",
          "quantity",
          "pallets",
          "palletType",
          "unit",
        ],
      },
    },
  },
  required: [
    "clientName",
    "clientNumber",
    "address",
    "city",
    "province",
    "postalCode",
    "customerPo",
    "salesOrderNumber",
    "carrier",
    "loadedDate",
    "pallets",
    "totalWeight",
    "rawText",
    "products",
  ],
} as const;

export async function analyzeTransportDocument(req: Request, res: Response): Promise<void> {
  const startedAt = Date.now();
  const recognitionRequestId = getRecognitionRequestId(req);
  res.setHeader("X-Recognition-Request-Id", recognitionRequestId);

  const apiKey = process.env.OPENAI_API_KEY;
  const openRouterApiKey = process.env.OPENROUTER_API_KEY;
  const provider: TransportRecognitionProvider = openRouterApiKey
    ? "openrouter"
    : apiKey
      ? "openai"
      : "unconfigured";
  const model = provider === "openrouter"
    ? process.env.OPENROUTER_VISION_MODEL || "dots-studio/dots-3-note-preview:free"
    : provider === "openai"
      ? process.env.OPENAI_VISION_MODEL || "gpt-4o"
      : null;
  const usesToolOutput = provider === "openrouter" && model === NEMOTRON_OMNI_MODEL;
  const access = req.params.token ? "public-scan" : "portal";
  let stage: TransportRecognitionStage = "configuration";
  let upstreamStatus: number | undefined;
  let upstreamStatusText: string | undefined;
  let upstreamContentType: string | undefined;
  let upstreamRequestId: string | undefined;
  let upstreamResponseId: string | undefined;
  let upstreamResponseCharacters: number | undefined;
  let upstreamProvider: string | undefined;
  let upstreamResponseModel: string | undefined;
  let upstreamFinishReason: string | undefined;
  let upstreamNativeFinishReason: string | undefined;
  let upstreamUsage: Record<string, unknown> | undefined;
  let upstreamRateLimit: Record<string, unknown> | undefined;
  let upstreamError: Record<string, unknown> | undefined;

  const imageDataUrl = typeof req.body?.imageDataUrl === "string" ? req.body.imageDataUrl : "";
  const suppliedDetailImages = Array.isArray(req.body?.detailImageDataUrls)
    ? req.body.detailImageDataUrls
    : [];
  const detailImageDataUrls = suppliedDetailImages
    .filter((value: unknown): value is string => typeof value === "string")
    .slice(0, 3);
  const imageDataUrls = [imageDataUrl, ...detailImageDataUrls];
  const imageInput = {
    suppliedDetailImageCount: suppliedDetailImages.length,
    acceptedImageCount: imageDataUrls.length,
    totalDataUrlCharacters: imageDataUrls.reduce((total, value) => total + value.length, 0),
    images: imageDataUrls.map(recognitionImageDetails),
  };
  const logContext = () => ({
    event: "transport_document_recognition_failed",
    recognitionRequestId,
    stage,
    provider,
    model,
    outputMode: usesToolOutput ? "tool-call" : "json-schema",
    maxOutputTokens: TRANSPORT_RECOGNITION_MAX_TOKENS,
    access,
    userId: req.user?.id ?? null,
    durationMs: Date.now() - startedAt,
    imageInput,
    upstream: upstreamStatus === undefined
      ? undefined
      : {
          status: upstreamStatus,
          statusText: upstreamStatusText,
          contentType: upstreamContentType,
          requestId: upstreamRequestId,
          responseId: upstreamResponseId,
          responseCharacters: upstreamResponseCharacters,
          provider: upstreamProvider,
          model: upstreamResponseModel,
          finishReason: upstreamFinishReason,
          nativeFinishReason: upstreamNativeFinishReason,
          usage: upstreamUsage,
          rateLimit: upstreamRateLimit,
          error: upstreamError,
        },
  });

  if (!apiKey && !openRouterApiKey) {
    console.error("Transport document recognition is not configured", logContext());
    res.status(503).json({ error: "La reconnaissance intelligente n’est pas configurée." });
    return;
  }

  const validImageDataUrl = (value: string) =>
    /^data:image\/(jpeg|png|webp);base64,/i.test(value) &&
    value.length <= 14_000_000;
  stage = "input-validation";
  if (
    !imageDataUrls.every(validImageDataUrl) ||
    imageDataUrls.reduce((total, value) => total + value.length, 0) > 28_000_000
  ) {
    console.warn("Transport document recognition input rejected", {
      ...logContext(),
      validation: {
        allImagesHaveSupportedFormat: imageDataUrls.every((value) =>
          /^data:image\/(jpeg|png|webp);base64,/i.test(value),
        ),
        allImagesWithinIndividualLimit: imageDataUrls.every(
          (value) => value.length <= 14_000_000,
        ),
        withinCombinedLimit:
          imageDataUrls.reduce((total, value) => total + value.length, 0) <= 28_000_000,
      },
    });
    res.status(400).json({ error: "Une image JPEG, PNG ou WebP valide est requise." }); return;
  }
  const imageSetInstruction = detailImageDataUrls.length >= 3
    ? "Image 1 is the complete screenshot. Image 2 is the focused Carrier / Transporteur row. Image 3 is the enlarged selected-order panel. Image 4 is the enlarged product table and footer."
    : detailImageDataUrls.length === 2
      ? "Image 1 is the complete screenshot. Image 2 is the enlarged selected-order panel. Image 3 is the enlarged product table and footer."
      : detailImageDataUrls.length === 1
        ? "Image 1 is the complete screenshot. Image 2 is an enlarged detail from the same document."
        : "A single complete document image is supplied.";
  try {
    if (openRouterApiKey) {
      stage = "provider-request";
      const openRouterResponse = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${openRouterApiKey}`, "Content-Type": "application/json", "HTTP-Referer": "https://vegibec-portail.com", "X-Title": "Vegibec Portail" },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: [
            {
              type: "text",
              text: `${transportDocumentRecognitionPrompt}\n${imageSetInstruction}\n${
                usesToolOutput
                  ? `Call ${TRANSPORT_RECOGNITION_TOOL_NAME} exactly once with the complete extracted document.`
                  : "Return JSON only."
              }`,
            },
            ...imageDataUrls.map((url) => ({
              type: "image_url",
              image_url: { url },
            })),
          ] }],
          reasoning: { effort: "none", exclude: true },
          ...(usesToolOutput
            ? {
                tools: [{
                  type: "function",
                  function: {
                    name: TRANSPORT_RECOGNITION_TOOL_NAME,
                    description: "Submit the complete structured transport document extraction.",
                    parameters: transportDocumentRecognitionSchema,
                  },
                }],
                tool_choice: {
                  type: "function",
                  function: { name: TRANSPORT_RECOGNITION_TOOL_NAME },
                },
              }
            : {
                response_format: {
                  type: "json_schema",
                  json_schema: {
                    name: "transport_document",
                    strict: true,
                    schema: transportDocumentRecognitionSchema,
                  },
                },
              }),
          max_tokens: TRANSPORT_RECOGNITION_MAX_TOKENS,
        }),
      });
      upstreamStatus = openRouterResponse.status;
      upstreamStatusText = openRouterResponse.statusText;
      upstreamContentType = openRouterResponse.headers.get("content-type") ?? undefined;
      upstreamRequestId = openRouterResponse.headers.get("x-request-id")
        ?? openRouterResponse.headers.get("x-openrouter-request-id")
        ?? openRouterResponse.headers.get("cf-ray")
        ?? undefined;
      upstreamRateLimit = recognitionRateLimitDetails(openRouterResponse.headers);
      stage = "provider-response-read";
      const openRouterResponseText = await openRouterResponse.text();
      upstreamResponseCharacters = openRouterResponseText.length;
      stage = "provider-response-parse";
      const openRouterPayload: any = parseRecognitionJson(
        openRouterResponseText,
        "OpenRouter response",
      );
      upstreamResponseId = safeRecognitionDiagnosticText(openRouterPayload?.id, 256);
      const openRouterChoice = openRouterPayload?.choices?.[0];
      upstreamProvider = safeRecognitionDiagnosticText(openRouterPayload?.provider, 256);
      upstreamResponseModel = safeRecognitionDiagnosticText(openRouterPayload?.model, 256);
      upstreamFinishReason = safeRecognitionDiagnosticText(
        openRouterChoice?.finish_reason,
        256,
      );
      upstreamNativeFinishReason = safeRecognitionDiagnosticText(
        openRouterChoice?.native_finish_reason,
        256,
      );
      upstreamUsage = openRouterUsageDetails(openRouterPayload?.usage);
      upstreamError = upstreamRecognitionErrorDetails(openRouterPayload);
      stage = "provider-rejected";
      const openRouterError = openRouterPayload?.error ?? openRouterChoice?.error;
      upstreamRateLimit = upstreamRateLimit
        ?? recognitionRateLimitMetadataDetails(openRouterError);
      if (!openRouterResponse.ok || openRouterError) {
        throw new Error(
          openRouterError?.message
            || `OpenRouter request failed (${openRouterResponse.status})`,
        );
      }
      if (upstreamFinishReason === "length") {
        stage = "model-output-truncated";
        throw new Error(
          `OpenRouter model output was truncated at the ${TRANSPORT_RECOGNITION_MAX_TOKENS}-token generation limit`,
        );
      }

      stage = "model-output-validation";
      let parsed: any;
      let rawOutput: string;
      if (usesToolOutput) {
        const toolCall = Array.isArray(openRouterChoice?.message?.tool_calls)
          ? openRouterChoice.message.tool_calls.find(
              (candidate: any) =>
                candidate?.function?.name === TRANSPORT_RECOGNITION_TOOL_NAME,
            )
          : undefined;
        const toolArguments = toolCall?.function?.arguments;
        if (typeof toolArguments !== "string" && (
          !toolArguments || typeof toolArguments !== "object"
        )) {
          const fallbackContent = openRouterChoice?.message?.content;
          if (typeof fallbackContent !== "string") {
            throw new Error(
              `OpenRouter returned no ${TRANSPORT_RECOGNITION_TOOL_NAME} tool call`,
            );
          }
          stage = "model-output-parse";
          parsed = parseRecognitionJson(
            fallbackContent
              .replace(/^```(?:json)?\s*/i, "")
              .replace(/\s*```$/, ""),
            "OpenRouter fallback model output",
          );
          rawOutput = fallbackContent;
        } else {
          stage = "model-output-parse";
          parsed = typeof toolArguments === "string"
            ? parseRecognitionJson(toolArguments, "OpenRouter tool arguments")
            : toolArguments;
          rawOutput = typeof toolArguments === "string"
            ? toolArguments
            : JSON.stringify(toolArguments);
        }
      } else {
        const content = openRouterChoice?.message?.content;
        if (typeof content !== "string") {
          throw new Error("OpenRouter returned no document analysis");
        }
        stage = "model-output-parse";
        parsed = parseRecognitionJson(
          content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""),
          "OpenRouter model output",
        );
        rawOutput = content;
      }
      stage = "analysis-normalization";
      const normalized = normalizeTransportDocumentAnalysis(parsed, rawOutput);
      res.json({
        ...normalized,
        loadedDate: resolveTransportDocumentDate(
          normalized.loadedDate,
          normalized.rawText,
        ),
        recognitionProvider: "openrouter",
        recognitionModel: openRouterPayload.model,
      });
      return;
    }
    stage = "provider-request";
    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        input: [{ role: "user", content: [
          { type: "input_text", text: `${transportDocumentRecognitionPrompt}\n${imageSetInstruction}` },
          ...imageDataUrls.map((url) => ({
            type: "input_image",
            image_url: url,
            detail: "high",
          })),
        ] }],
        text: {
          format: {
            type: "json_schema",
            name: "transport_document",
            strict: true,
            schema: transportDocumentRecognitionSchema,
          },
        },
        max_output_tokens: TRANSPORT_RECOGNITION_MAX_TOKENS,
      }),
    });
    upstreamStatus = response.status;
    upstreamStatusText = response.statusText;
    upstreamContentType = response.headers.get("content-type") ?? undefined;
    upstreamRequestId = response.headers.get("x-request-id")
      ?? response.headers.get("cf-ray")
      ?? undefined;
    upstreamRateLimit = recognitionRateLimitDetails(response.headers);
    stage = "provider-response-read";
    const responseText = await response.text();
    upstreamResponseCharacters = responseText.length;
    stage = "provider-response-parse";
    const payload: any = parseRecognitionJson(responseText, "OpenAI response");
    upstreamResponseId = safeRecognitionDiagnosticText(payload?.id, 256);
    upstreamResponseModel = safeRecognitionDiagnosticText(payload?.model, 256);
    upstreamFinishReason = safeRecognitionDiagnosticText(payload?.status, 256);
    upstreamNativeFinishReason = safeRecognitionDiagnosticText(
      payload?.incomplete_details?.reason,
      256,
    );
    upstreamUsage = openAiUsageDetails(payload?.usage);
    upstreamError = upstreamRecognitionErrorDetails(payload);
    stage = "provider-rejected";
    if (!response.ok) {
      if (payload?.error?.code === "credit_balance_exhausted" || payload?.error?.type === "insufficient_quota") {
        console.error("Transport document recognition provider rejected the request", {
          ...logContext(),
          error: recognitionErrorDetails(
            new Error(payload?.error?.message || "OpenAI API credits exhausted"),
          ),
        });
        res.status(402).json({ error: "Le compte OpenAI API n’a plus de crédits. Ajoutez des crédits dans la section Billing de la plateforme OpenAI." }); return;
      }
      if (response.status === 401) {
        console.error("Transport document recognition provider rejected the request", {
          ...logContext(),
          error: recognitionErrorDetails(
            new Error(payload?.error?.message || "OpenAI API key rejected"),
          ),
        });
        res.status(502).json({ error: "La clé OpenAI API du serveur est invalide." }); return;
      }
      throw new Error(payload?.error?.message || `OpenAI request failed (${response.status})`);
    }
    if (
      payload?.status === "incomplete"
      && payload?.incomplete_details?.reason === "max_output_tokens"
    ) {
      stage = "model-output-truncated";
      throw new Error(
        `OpenAI model output was truncated at the ${TRANSPORT_RECOGNITION_MAX_TOKENS}-token generation limit`,
      );
    }
    stage = "model-output-validation";
    const outputText = payload.output_text ?? payload.output?.flatMap((item: any) => item.content ?? []).find((item: any) => item.type === "output_text")?.text;
    if (!outputText) throw new Error("OpenAI returned no document analysis");
    stage = "model-output-parse";
    const parsed = parseRecognitionJson(outputText, "OpenAI model output");
    stage = "analysis-normalization";
    const normalized = normalizeTransportDocumentAnalysis(parsed, outputText);
    res.json({
      ...normalized,
      loadedDate: resolveTransportDocumentDate(
        normalized.loadedDate,
        normalized.rawText,
      ),
    });
  } catch (error) {
    console.error("Transport document recognition failed", {
      ...logContext(),
      error: recognitionErrorDetails(error),
    });
    if (stage === "model-output-truncated") {
      res.status(502).json({
        code: "RECOGNITION_OUTPUT_TRUNCATED",
        error: "La reconnaissance a été interrompue avant la fin du document. Réessayez.",
      });
      return;
    }
    res.status(502).json({ error: "La reconnaissance intelligente a échoué. Réessayez avec une photo plus nette." });
  }
}

let transportScanTablesPromise: Promise<void> | null = null;
export async function ensureTransportScanTables(): Promise<void> {
  if (transportScanTablesPromise) return transportScanTablesPromise;
  transportScanTablesPromise = pool.query(`
    CREATE SCHEMA IF NOT EXISTS logistics;
    DO $$
    BEGIN
      IF to_regclass('logistics.transport_scan_sessions') IS NULL
         AND to_regclass('public.transport_scan_sessions') IS NOT NULL THEN
        ALTER TABLE public.transport_scan_sessions SET SCHEMA logistics;
      END IF;
      IF to_regclass('logistics.transport_scan_items') IS NULL
         AND to_regclass('public.transport_scan_items') IS NOT NULL THEN
        ALTER TABLE public.transport_scan_items SET SCHEMA logistics;
      END IF;
    END $$;
    CREATE TABLE IF NOT EXISTS logistics.transport_scan_sessions (
      token TEXT PRIMARY KEY,
      owner_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '8 hours'
    );
    CREATE TABLE IF NOT EXISTS logistics.transport_scan_items (
      id BIGSERIAL PRIMARY KEY,
      session_token TEXT NOT NULL REFERENCES logistics.transport_scan_sessions(token) ON DELETE CASCADE,
      address_id INTEGER REFERENCES sales.clients_addresses(id),
      pallets INTEGER NOT NULL CHECK (pallets BETWEEN 1 AND 30),
      recognized_text TEXT,
      recognized_client_name TEXT,
      recognized_client_number TEXT,
      recognized_address TEXT,
      recognized_city TEXT,
      recognized_postal_code TEXT,
      recognized_voyage_number TEXT,
      recognized_sales_order_number TEXT,
      sales_order_uniqueness_enforced BOOLEAN DEFAULT TRUE,
      loaded_date DATE,
      product_matches JSONB NOT NULL DEFAULT '[]'::jsonb,
      estimated_weight NUMERIC(14, 3) NOT NULL DEFAULT 0,
      confirmed BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE logistics.transport_scan_items ALTER COLUMN address_id DROP NOT NULL;
    ALTER TABLE logistics.transport_scan_items ADD COLUMN IF NOT EXISTS recognized_text TEXT;
    ALTER TABLE logistics.transport_scan_items ADD COLUMN IF NOT EXISTS recognized_client_name TEXT;
    ALTER TABLE logistics.transport_scan_items ADD COLUMN IF NOT EXISTS recognized_client_number TEXT;
    ALTER TABLE logistics.transport_scan_items ADD COLUMN IF NOT EXISTS recognized_address TEXT;
    ALTER TABLE logistics.transport_scan_items ADD COLUMN IF NOT EXISTS recognized_city TEXT;
    ALTER TABLE logistics.transport_scan_items ADD COLUMN IF NOT EXISTS recognized_postal_code TEXT;
    ALTER TABLE logistics.transport_scan_items ADD COLUMN IF NOT EXISTS recognized_voyage_number TEXT;
    ALTER TABLE logistics.transport_scan_items ADD COLUMN IF NOT EXISTS recognized_sales_order_number TEXT;
    ALTER TABLE logistics.transport_scan_items ADD COLUMN IF NOT EXISTS sales_order_uniqueness_enforced BOOLEAN;
    ALTER TABLE logistics.transport_scan_items ALTER COLUMN sales_order_uniqueness_enforced SET DEFAULT TRUE;
    ALTER TABLE logistics.transport_scan_items ADD COLUMN IF NOT EXISTS loaded_date DATE;
    ALTER TABLE logistics.transport_scan_items ADD COLUMN IF NOT EXISTS product_matches JSONB NOT NULL DEFAULT '[]'::jsonb;
    ALTER TABLE logistics.transport_scan_items ADD COLUMN IF NOT EXISTS estimated_weight NUMERIC(14, 3) NOT NULL DEFAULT 0;
    ALTER TABLE logistics.transport_scan_items ADD COLUMN IF NOT EXISTS confirmed BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE logistics.transport_scan_items DROP CONSTRAINT IF EXISTS transport_scan_items_pallets_check;
    ALTER TABLE logistics.transport_scan_items ADD CONSTRAINT transport_scan_items_pallets_check CHECK (pallets BETWEEN 1 AND 999);
    CREATE INDEX IF NOT EXISTS transport_scan_items_session_idx
      ON logistics.transport_scan_items(session_token, id);
    DROP INDEX IF EXISTS logistics.transport_scan_items_session_voyage_unique_idx;
    CREATE UNIQUE INDEX IF NOT EXISTS transport_scan_items_session_sales_order_unique_idx
      ON logistics.transport_scan_items(session_token, recognized_sales_order_number)
      WHERE recognized_sales_order_number IS NOT NULL
        AND sales_order_uniqueness_enforced IS TRUE;
  `).then(() => undefined).catch((error) => { transportScanTablesPromise = null; throw error; });
  return transportScanTablesPromise;
}

export async function createScanSession(req: Request, res: Response): Promise<void> {
  try {
    await ensureTransportScanTables();
    const token = crypto.randomBytes(18).toString("base64url");
    const result = await pool.query(
      `INSERT INTO logistics.transport_scan_sessions (token, owner_user_id)
       VALUES ($1, $2) RETURNING token, expires_at`,
      [token, req.user!.id],
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error("Create transport scan session error:", error);
    res.status(500).json({ error: "Failed to create scan session" });
  }
}

export async function getScanSession(req: Request, res: Response): Promise<void> {
  try {
    await ensureTransportScanTables();
    const session = await pool.query(
      `SELECT token, expires_at FROM logistics.transport_scan_sessions
       WHERE token = $1 AND owner_user_id = $2 AND expires_at > NOW()`,
      [req.params.token, req.user!.id],
    );
    if (!session.rows.length) { res.status(404).json({ error: "Scan session not found or expired" }); return; }
    const items = await pool.query(
      `SELECT i.id, i.address_id, i.pallets, i.created_at, i.recognized_text,
              i.recognized_client_name, i.recognized_client_number,
              i.recognized_address, i.recognized_city,
              i.recognized_postal_code, i.recognized_sales_order_number,
              i.loaded_date::text AS loaded_date,
              i.product_matches, i.estimated_weight, i.confirmed,
              c.name AS client_name, a.site_name, a.site_number, a.city
       FROM logistics.transport_scan_items i
       LEFT JOIN sales.clients_addresses a ON a.id = i.address_id
       LEFT JOIN sales.clients c ON c.id = a.client_id
       WHERE i.session_token = $1 ORDER BY i.id`,
      [req.params.token],
    );
    res.json({ ...session.rows[0], items: items.rows });
  } catch (error) {
    console.error("Get transport scan session error:", error);
    res.status(500).json({ error: "Failed to load scan session" });
  }
}

export async function deleteScanSession(req: Request, res: Response): Promise<void> {
  try {
    await ensureTransportScanTables();
    const result = await pool.query(
      `DELETE FROM logistics.transport_scan_sessions
       WHERE token = $1 AND owner_user_id = $2
       RETURNING token`,
      [req.params.token, req.user!.id],
    );
    if (!result.rows.length) {
      res.status(404).json({ error: "Scan session not found" });
      return;
    }
    res.status(204).send();
  } catch (error) {
    console.error("Delete transport scan session error:", error);
    res.status(500).json({ error: "Unable to cancel scan session" });
  }
}

export async function addScanSessionItem(req: Request, res: Response): Promise<void> {
  try {
    await ensureTransportScanTables();
    const addressId = req.body?.addressId == null ? null : Number(req.body.addressId);
    const pallets = Number(req.body?.pallets);
    if ((addressId !== null && (!Number.isSafeInteger(addressId) || addressId < 1)) || !Number.isSafeInteger(pallets) || pallets < 1 || pallets > 999) {
      res.status(400).json({ error: "A valid optional address and pallet count are required" }); return;
    }
    const session = await pool.query(
      `SELECT token FROM logistics.transport_scan_sessions
       WHERE token = $1 AND owner_user_id = $2 AND expires_at > NOW()`,
      [req.params.token, req.user!.id],
    );
    if (!session.rows.length) { res.status(404).json({ error: "Scan session not found or expired" }); return; }
    if (addressId !== null) {
      const address = await pool.query(`SELECT id FROM sales.clients_addresses WHERE id = $1`, [addressId]);
      if (!address.rows.length) { res.status(404).json({ error: "Client address not found" }); return; }
    }
    const recognizedText = typeof req.body?.recognizedText === "string" ? req.body.recognizedText.slice(0, 50000) : "";
    const recognizedSalesOrderNumber =
      normalizeTransportSalesOrderNumber(req.body?.recognizedSalesOrderNumber) ??
      extractTransportSalesOrderNumber(recognizedText);
    if (recognizedSalesOrderNumber) {
      const existingItems = await pool.query(
        `SELECT recognized_sales_order_number, recognized_text
         FROM logistics.transport_scan_items
         WHERE session_token = $1`,
        [req.params.token],
      );
      const alreadyScanned = existingItems.rows.some((item) =>
        (normalizeTransportSalesOrderNumber(item.recognized_sales_order_number) ??
          extractTransportSalesOrderNumber(item.recognized_text)) ===
        recognizedSalesOrderNumber,
      );
      if (alreadyScanned) {
        res.status(409).json({
          error: `El pedido ${recognizedSalesOrderNumber} ya está en esta sesión de escaneo.`,
          code: "DUPLICATE_SALES_ORDER_NUMBER",
          salesOrderNumber: recognizedSalesOrderNumber,
        });
        return;
      }
    }
    const products = await pool.query(`SELECT id, full_name, product_code, weight FROM public.finished_product WHERE is_active = true`);
    const recognizedProducts = Array.isArray(req.body?.recognizedProducts) ? req.body.recognizedProducts.slice(0, 100) : [];
    const normalize = (value: unknown) => String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const codeCounts = products.rows.reduce((counts: Map<string, number>, product) => {
      const code = normalizeProductCode(product.product_code);
      if (code) counts.set(code, (counts.get(code) ?? 0) + 1);
      return counts;
    }, new Map<string, number>());
    const productsByCode = new Map(products.rows
      .map((product) => [normalizeProductCode(product.product_code), product] as const)
      .filter(([code]) => code.length > 0 && codeCounts.get(code) === 1));
    const productMatches = recognizedProducts.map((recognized: any) => {
      const code = normalizeProductCode(recognized?.code);
      const words = normalize(recognized?.name).split(" ").filter((word) => word.length >= 3);
      const codeResolution = resolveProductCode(
        recognized?.code,
        recognized?.name,
        productsByCode,
      );
      let match = codeResolution.product;
      let matchMethod: "code" | "code-ocr-6-8" | "name" | null = match
        ? codeResolution.corrected
          ? "code-ocr-6-8"
          : "code"
        : null;
      // A recognized code is authoritative. If it is unknown, leave the line
      // unmatched for human confirmation instead of replacing it by name.
      if (!code && words.length) {
        const recognizedName = normalize(recognized?.name);
        const ranked = products.rows.map((product) => {
          const productName = normalize(product.full_name);
          const matchedWords = words.filter((word) => productName.split(" ").includes(word)).length;
          return { product, exact: productName === recognizedName, matchedWords };
        }).sort((a, b) => Number(b.exact) - Number(a.exact) || b.matchedWords - a.matchedWords);
        const best = ranked[0];
        const requiredWords = Math.max(2, Math.ceil(words.length * 0.75));
        if (best?.exact || (words.length >= 2 && best?.matchedWords >= requiredWords)) {
          match = best.product;
          matchMethod = "name";
        }
      }
      const quantity = Number.isFinite(Number(recognized?.quantity)) ? Number(recognized.quantity) : null;
      const unitWeight = Number(match?.weight) || 0;
      return { id: match?.id ?? null, name: match?.full_name ?? recognized?.name ?? null, code: match?.product_code ?? recognized?.code ?? null, weight: unitWeight, quantity, quantityLabel: recognized?.quantityLabel ?? null, pallets: Number.isFinite(Number(recognized?.pallets)) ? Number(recognized.pallets) : null, palletType: recognized?.palletType ?? null, lineWeight: quantity == null ? 0 : unitWeight * quantity, matched: Boolean(match), matchMethod };
    });
    const estimatedWeight = Number.isFinite(Number(req.body?.recognizedWeight)) && Number(req.body.recognizedWeight) >= 0 ? Number(req.body.recognizedWeight) : 0;
    const loadedDate = validDateOnly(req.body?.recognizedLoadedDate) ? req.body.recognizedLoadedDate : null;
    const result = await pool.query(
      `INSERT INTO logistics.transport_scan_items
       (session_token, address_id, pallets, recognized_text, recognized_client_name,
         recognized_client_number, recognized_address, recognized_city, recognized_postal_code,
         recognized_sales_order_number, product_matches,
        estimated_weight, loaded_date)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13::date)
       ON CONFLICT (session_token, recognized_sales_order_number)
         WHERE recognized_sales_order_number IS NOT NULL
           AND sales_order_uniqueness_enforced IS TRUE DO NOTHING
       RETURNING id, address_id, pallets, created_at, product_matches,
                 estimated_weight, recognized_sales_order_number,
                 loaded_date::text AS loaded_date`,
      [req.params.token, addressId, pallets, recognizedText,
        req.body?.recognizedClientName || null, req.body?.recognizedClientNumber || null,
        req.body?.recognizedAddress || null, req.body?.recognizedCity || null,
        req.body?.recognizedPostalCode || null,
       recognizedSalesOrderNumber,
       JSON.stringify(productMatches), estimatedWeight, loadedDate],
    );
    if (!result.rows.length && recognizedSalesOrderNumber) {
      res.status(409).json({
        error: `El pedido ${recognizedSalesOrderNumber} ya está en esta sesión de escaneo.`,
        code: "DUPLICATE_SALES_ORDER_NUMBER",
        salesOrderNumber: recognizedSalesOrderNumber,
      });
      return;
    }
    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error("Add transport scan item error:", error);
    res.status(500).json({ error: "Failed to add scanned order" });
  }
}

export async function resolveScanSessionItem(req: Request, res: Response): Promise<void> {
  try {
    await ensureTransportScanTables();
    const addressId = Number(req.body?.addressId);
    const pallets = Number(req.body?.pallets);
    const estimatedWeight = Number(req.body?.estimatedWeight);
    const loadedDate = req.body?.loadedDate;
    if (!Number.isSafeInteger(addressId) || addressId < 1 || !Number.isSafeInteger(pallets) || pallets < 1 || pallets > 999 || !Number.isFinite(estimatedWeight) || estimatedWeight < 0 || !validDateOnly(loadedDate)) {
      res.status(400).json({ error: "A valid address, pallet count, total weight, and loading date are required" }); return;
    }
    const submittedProducts = Array.isArray(req.body?.productMatches) ? req.body.productMatches.slice(0, 100) : [];
    const productIds = submittedProducts.map((product: any) => Number(product?.id)).filter((id: number) => Number.isSafeInteger(id) && id > 0);
    const catalog = productIds.length ? await pool.query(`SELECT id, full_name, product_code, weight FROM public.finished_product WHERE id = ANY($1::int[]) AND is_active = true`, [productIds]) : { rows: [] as any[] };
    const catalogById = new Map(catalog.rows.map((product: any) => [Number(product.id), product]));
    if (submittedProducts.some((product: any) => !catalogById.has(Number(product?.id)))) {
      res.status(400).json({ error: "Chaque ligne reconnue doit être associée à un produit fini actif" }); return;
    }
    const correctedProducts = submittedProducts.map((line: any) => {
      const product: any = catalogById.get(Number(line.id));
      const quantity = Number.isFinite(Number(line.quantity)) ? Number(line.quantity) : null;
      const weight = Number(product.weight) || 0;
      return { id: product.id, code: product.product_code, name: product.full_name, weight, quantity, quantityLabel: line.quantityLabel ?? null, pallets: Number.isFinite(Number(line.pallets)) ? Number(line.pallets) : null, palletType: line.palletType ?? null, lineWeight: quantity == null ? 0 : quantity * weight, matched: true };
    });
    const result = await pool.query(
      `UPDATE logistics.transport_scan_items i SET address_id = $4, pallets = $5, product_matches = $6::jsonb, estimated_weight = $7, loaded_date = $8::date, confirmed = true
       FROM logistics.transport_scan_sessions s, sales.clients_addresses a
       WHERE i.id = $1 AND i.session_token = $2 AND s.token = i.session_token
         AND s.owner_user_id = $3 AND s.expires_at > NOW() AND a.id = $4
       RETURNING i.id, i.address_id, i.pallets,
                 i.loaded_date::text AS loaded_date, i.confirmed`,
      [Number(req.params.itemId), req.params.token, req.user!.id, addressId, pallets, JSON.stringify(correctedProducts), estimatedWeight, loadedDate],
    );
    if (!result.rows.length) { res.status(404).json({ error: "Scan item or address not found" }); return; }
    res.json(result.rows[0]);
  } catch (error) {
    console.error("Resolve transport scan item error:", error);
    res.status(500).json({ error: "Failed to resolve scanned order" });
  }
}

export async function deleteScanSessionItem(req: Request, res: Response): Promise<void> {
  try {
    await ensureTransportScanTables();

    const result = await pool.query(
      `DELETE FROM logistics.transport_scan_items i
       USING logistics.transport_scan_sessions s
       WHERE i.id = $1
         AND i.session_token = $2
         AND s.token = i.session_token
         AND s.owner_user_id = $3
         AND s.expires_at > NOW()
       RETURNING i.id`,
      [Number(req.params.itemId), req.params.token, req.user!.id],
    );

    if (!result.rows.length) {
      res.status(404).json({ error: "Scanned order not found" });
      return;
    }

    res.status(204).send();
  } catch (error) {
    console.error("Delete transport scan item error:", error);
    res.status(500).json({ error: "Failed to dismiss scanned order" });
  }
}

export async function optimizeRoute(
  req: Request<{}, {}, OptimizeRouteBody>,
  res: Response
): Promise<void> {
  try {
    const { locations, departureTime, traffic, preserveOrder, matrixOnly } = req.body;

    if (!Array.isArray(locations) || locations.length < 2) {
      res.status(400).json({
        error: "At least 2 locations are required",
      });

      return;
    }

    const matrixResult = await getRouteMatrix(locations);

    if (matrixOnly) {
      res.json({
        route: locations,
        routeIndexes: locations.map((_, index) => index),
        legs: [],
        totalDurationSeconds: 0,
        totalDurationMinutes: 0,
        durations: matrixResult.durations,
        distances: matrixResult.distances,
        routingProvider: "osrm",
        trafficAware: false,
        truckValidated: false,
      });
      return;
    }

    const optimization = preserveOrder
      ? { route: locations.map((_, index) => index), totalDuration: locations.slice(0, -1).reduce((total, _, index) => total + (matrixResult.durations[index]?.[index + 1] ?? 0), 0) }
      : optimizeRoundTrip(matrixResult.durations);

    const orderedLocations = optimization.route.map(
      (index) => locations[index]
    );
    const routeDetails = await getRouteGeometry(orderedLocations);

    let hereRoute = null;
    let hereWarning: string | null = null;

    if (process.env.HERE_API_KEY) {
      try {
        hereRoute = await getHereFinalRoute(orderedLocations, traffic ? departureTime ?? new Date().toISOString() : undefined);
      } catch (error: unknown) {
        hereWarning = error instanceof Error
          ? error.message
          : "HERE final route calculation failed";
        console.error("HERE final route error:", error);
      }
    } else {
      hereWarning = "HERE_API_KEY is not configured";
    }

    const legs = [];

    for (let i = 0; i < optimization.route.length - 1; i++) {
      const fromIndex = optimization.route[i];
      const toIndex = optimization.route[i + 1];

      const duration =
        matrixResult.durations[fromIndex]?.[toIndex];

      const distance =
        matrixResult.distances[fromIndex]?.[toIndex];

      if (duration == null || distance == null) {
        continue;
      }

      legs.push({
        from: locations[fromIndex],
        to: locations[toIndex],

        durationSeconds: duration,
        durationMinutes: Math.round(duration / 60),

        distanceMeters: distance,
        distanceKm: Math.round(distance / 100) / 10,
      });
    }

    const hereSections = hereRoute?.sections ?? [];
    const finalLegs = hereSections.length === legs.length
      ? legs.map((leg, index) => {
          const summary = hereSections[index].summary;
          return {
            ...leg,
            durationSeconds: summary?.duration ?? leg.durationSeconds,
            durationMinutes: Math.round((summary?.duration ?? leg.durationSeconds) / 60),
            distanceMeters: summary?.length ?? leg.distanceMeters,
            distanceKm: Math.round((summary?.length ?? leg.distanceMeters) / 100) / 10,
          };
        })
      : legs;
    const usesHereTruckRoute = hereRoute?.transportMode === "truck";
    const finalDurationSeconds = hereRoute?.durationSeconds ?? optimization.totalDuration;

    res.json({
      route: orderedLocations,
      routeIndexes: optimization.route,
      legs: finalLegs,

      totalDurationSeconds:
        finalDurationSeconds,

      totalDurationMinutes:
        Math.round(finalDurationSeconds / 60),

      durations: matrixResult.durations,
      distances: matrixResult.distances,
      geometry: hereRoute?.geometry ?? routeDetails.geometry,
      steps: hereRoute?.steps?.length ? hereRoute.steps : routeDetails.steps,
      routingProvider: hereRoute ? "here" : "osrm",
      trafficAware: Boolean(hereRoute && traffic),
      truckValidated: usesHereTruckRoute,
      routingWarning: hereWarning,

      here: hereRoute,
      hereWarning,
    });
  } catch (error: unknown) {
    console.error("Route optimization error:", error);

    const message =
      error instanceof Error
        ? error.message
        : "Unknown error";

    res.status(500).json({
      error: "Failed to optimize route",
      details: message,
    });
  }
}

export async function getClientStops(_req: Request, res: Response): Promise<void> {
  try {
    const result = await pool.query(`
      SELECT a.id, a.client_id, c.name AS client_name, c.client_number,
        a.site_number, a.site_name,
        a.address, a.city, a.postal_code, a.province, a.country,
        a.latitude, a.longitude, a.delivery_region_id,
        dr.name AS delivery_region_name, dr.position_order AS delivery_region_position_order
      FROM sales.clients_addresses a
      JOIN sales.clients c ON c.id = a.client_id
      LEFT JOIN sales.delivery_regions dr ON dr.id = a.delivery_region_id
      WHERE a.address IS NOT NULL OR a.city IS NOT NULL OR a.postal_code IS NOT NULL
      ORDER BY dr.position_order NULLS LAST, lower(dr.name) NULLS LAST, lower(c.name), a.site_number NULLS LAST, a.id
    `);
    res.json(result.rows);
  } catch (error) {
    console.error("Transport client stops error:", error);
    res.status(500).json({ error: "Failed to load client stops" });
  }
}

export async function resolveClientLocations(req: Request, res: Response): Promise<void> {
  try {
    const addressIds = Array.isArray(req.body?.addressIds)
      ? [...new Set(req.body.addressIds.map(Number).filter((id: number) => Number.isSafeInteger(id) && id > 0))]
      : [];
    if (!addressIds.length || addressIds.length > 8) {
      res.status(400).json({ error: "Select between 1 and 8 client addresses" });
      return;
    }
    const result = await pool.query(`
      SELECT a.id, c.name AS client_name, a.site_number, a.site_name,
        a.address, a.city, a.postal_code, a.province, a.country,
        a.latitude, a.longitude
      FROM sales.clients_addresses a
      JOIN sales.clients c ON c.id = a.client_id
      WHERE a.id = ANY($1::int[])
    `, [addressIds]);
    if (result.rows.length !== addressIds.length) {
      res.status(404).json({ error: "One or more client addresses were not found" });
      return;
    }
    const locations = [];
    let geocodedAddress = false;
    for (const addressId of addressIds) {
      const address = result.rows.find((row) => Number(row.id) === addressId);
      if (address.latitude == null || address.longitude == null) {
        if (geocodedAddress) await new Promise((resolve) => setTimeout(resolve, 1_100));
        const coordinates = await geocodeAddress(address);
        if (!coordinates) {
          res.status(422).json({ error: `Unable to geolocate ${address.client_name}` });
          return;
        }
        address.latitude = coordinates.latitude;
        address.longitude = coordinates.longitude;
        geocodedAddress = true;
        await pool.query(
          `UPDATE sales.clients_addresses SET latitude = $2, longitude = $3 WHERE id = $1`,
          [address.id, coordinates.latitude, coordinates.longitude],
        );
      }
      const site = [address.site_name, address.site_number != null ? `site ${address.site_number}` : null]
        .filter(Boolean).join(" — ");
      locations.push({
        id: address.id,
        name: [address.client_name, site || address.city].filter(Boolean).join(" — "),
        lat: Number(address.latitude),
        lng: Number(address.longitude),
      });
    }
    res.json(locations);
  } catch (error) {
    console.error("Resolve client locations error:", error);
    res.status(500).json({ error: "Failed to resolve client locations" });
  }
}

export async function getTransportOrders(
  _req: Request,
  res: Response
): Promise<void> {
  try {
    const result = await pool.query(`
      SELECT
        o.id,
        o.order_reference,
        o.trip_number,
        o.client_name,
        o.shipping_address,
        o.customer_po,
        o.loaded_date,
        o.status,
        a.id AS address_id,
        a.site_number,
        a.site_name,
        a.address,
        a.city,
        a.postal_code,
        a.province,
        a.country,
        a.latitude,
        a.longitude,
        a.delivery_region_id,
        dr.name AS delivery_region_name,
        dr.position_order AS delivery_region_position_order,
        COALESCE(SUM(i.quantity_ordered * fp.weight), 0) AS estimated_weight,
        COALESCE(SUM(i.actual_pallets), 0) AS actual_pallets
      FROM sales.orders o
      JOIN sales.clients_addresses a ON a.id = o.client_address_id
      LEFT JOIN sales.delivery_regions dr ON dr.id = a.delivery_region_id
      LEFT JOIN sales.order_items i ON i.order_id = o.id
      LEFT JOIN public.finished_product fp ON fp.id = i.finished_product_id
      WHERE o.status IN ('a-faire', 'en-cours')
      GROUP BY o.id, a.id, dr.id
      ORDER BY dr.position_order NULLS LAST, lower(dr.name) NULLS LAST, o.loaded_date, o.trip_number, o.id
    `);
    let geocodedAddress = false;
    for (const order of result.rows) {
      if (order.latitude != null && order.longitude != null) continue;
      if (geocodedAddress) await new Promise((resolve) => setTimeout(resolve, 1_100));
      const coordinates = await geocodeAddress(order);
      if (!coordinates) continue;
      geocodedAddress = true;
      order.latitude = coordinates.latitude;
      order.longitude = coordinates.longitude;
      await pool.query(
        `UPDATE sales.clients_addresses SET latitude = $2, longitude = $3 WHERE id = $1`,
        [order.address_id, coordinates.latitude, coordinates.longitude],
      );
    }
    res.json(result.rows);
  } catch (error) {
    console.error("Transport orders error:", error);
    res.status(500).json({ error: "Failed to load transport orders" });
  }
}
