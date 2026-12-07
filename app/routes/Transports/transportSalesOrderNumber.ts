const SALES_ORDER_LABEL_PATTERN =
  /\bN(?:O|0|°|º)\.?\s*(?:BON\s+DE\s+COMMANDE(?:\s+DE\s+VENTE)?|DE\s+COMMANDE)\b\s*[:#-]?\s*([A-Z0-9][A-Z0-9./-]{0,99})/i;

export function normalizeTransportSalesOrderNumber(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;

  const text = String(value).trim();
  if (!text) return null;

  const labelled = text.match(SALES_ORDER_LABEL_PATTERN)?.[1];
  if (labelled) return normalizeTransportSalesOrderNumber(labelled);
  if (/bon\s+de\s+commande|de\s+commande/i.test(text)) return null;

  const compact = text.replace(/\s+/g, "").toUpperCase();
  return /\d/.test(compact) && /^[A-Z0-9][A-Z0-9./-]{0,99}$/.test(compact)
    ? compact
    : null;
}

export function extractTransportSalesOrderNumber(text: unknown): string | null {
  if (typeof text !== "string") return null;
  return normalizeTransportSalesOrderNumber(
    text.match(SALES_ORDER_LABEL_PATTERN)?.[1],
  );
}

export function salesOrderNumberFromPlanItem(item: unknown): string | null {
  if (!item || typeof item !== "object") return null;
  const candidate = item as Record<string, unknown>;
  return (
    normalizeTransportSalesOrderNumber(candidate.recognized_sales_order_number) ??
    normalizeTransportSalesOrderNumber(candidate.salesOrderNumber) ??
    normalizeTransportSalesOrderNumber(candidate.sales_order_number) ??
    extractTransportSalesOrderNumber(candidate.recognized_text)
  );
}

export function findDuplicateTransportSalesOrderNumbers(
  items: unknown[],
): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const item of items) {
    const salesOrderNumber = salesOrderNumberFromPlanItem(item);
    if (!salesOrderNumber) continue;
    if (seen.has(salesOrderNumber)) duplicates.add(salesOrderNumber);
    seen.add(salesOrderNumber);
  }
  return [...duplicates];
}
