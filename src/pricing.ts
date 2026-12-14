import type { RequestedLine } from "./agent";
import { round2, type QuoteLine } from "./env";

// Pricing is plain code. The agent supplies part numbers and quantities; this
// picks the cheapest vendor for each part and applies the margin.

export interface PricedQuote {
  lines: QuoteLine[];
  unresolved: string[];
  total: number;
}

interface PriceRow {
  description: string;
  vendor: string;
  unit_cost: number;
  lead_days: number;
}

export async function priceLines(db: D1Database, requested: RequestedLine[], margin: number): Promise<PricedQuote> {
  const lines: QuoteLine[] = [];
  const unresolved: string[] = [];

  // Merge duplicate part numbers so one part is one line.
  const quantities = new Map<string, number>();
  for (const line of requested) quantities.set(line.part_number, (quantities.get(line.part_number) ?? 0) + line.quantity);

  for (const [partNumber, quantity] of quantities) {
    const row = await db
      .prepare(
        `SELECT c.description, v.vendor, v.unit_cost, v.lead_days
         FROM catalog c JOIN vendor_prices v ON v.part_number = c.part_number
         WHERE c.part_number = ? ORDER BY v.unit_cost LIMIT 1`,
      )
      .bind(partNumber)
      .first<PriceRow>();
    if (!row) {
      unresolved.push(`${partNumber} (not in the catalog, or no vendor carries it)`);
      continue;
    }
    const unitPrice = round2(row.unit_cost * (1 + margin));
    lines.push({
      part_number: partNumber,
      description: row.description,
      quantity,
      vendor: row.vendor,
      unit_cost: row.unit_cost,
      unit_price: unitPrice,
      line_total: round2(unitPrice * quantity),
      lead_days: row.lead_days,
    });
  }

  return { lines, unresolved, total: round2(lines.reduce((sum, line) => sum + line.line_total, 0)) };
}

// Applies unit prices a person edited on the approval page.
export function applyPriceEdits(lines: QuoteLine[], prices: Record<string, number> | undefined): QuoteLine[] {
  if (!prices) return lines;
  return lines.map((line) => {
    const edited = prices[line.part_number];
    if (typeof edited !== "number" || !Number.isFinite(edited) || edited < 0) return line;
    const unitPrice = round2(edited);
    return { ...line, unit_price: unitPrice, line_total: round2(unitPrice * line.quantity) };
  });
}

export const quoteTotal = (lines: QuoteLine[]) => round2(lines.reduce((sum, line) => sum + line.line_total, 0));

// Lines priced below the margin floor, so the log can say a person went under it.
export function belowFloor(lines: QuoteLine[], floor: number): string[] {
  return lines.filter((line) => line.unit_price < line.unit_cost * (1 + floor)).map((line) => line.part_number);
}

const money = (n: number) => `$${n.toFixed(2)}`;

export function quoteEmailBody(quoteNumber: string, lines: QuoteLine[], total: number): string {
  const rows = lines.map(
    (line) => `${line.quantity} x ${line.part_number}  ${line.description}\n    ${money(line.unit_price)} each, ${money(line.line_total)}, ships in ${line.lead_days} days`,
  );
  return [
    `Thank you for your request. Quote ${quoteNumber}:`,
    "",
    ...rows,
    "",
    `Total: ${money(total)}`,
    "",
    `To order, reply to this email with your purchase order and quote number ${quoteNumber}.`,
  ].join("\n");
}

export function vendorOrderBody(orderId: string, customerPo: string, lines: QuoteLine[], total: number): string {
  const rows = lines.map((line) => `${line.quantity} x ${line.part_number}  ${line.description}  at ${money(line.unit_cost)} each`);
  return [`Purchase order ${orderId}`, `Reference: customer PO ${customerPo}`, "", ...rows, "", `Total: ${money(total)}`].join("\n");
}
