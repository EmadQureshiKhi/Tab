/**
 * Reading a transaction's JSON as the node returns it (REST `tx_response`,
 * RPC `tx_result`): its hash, whether the node says it is in no block, and
 * its events. Every value is checked loosely and nothing throws.
 */

/** A 64-digit hex transaction hash, upper-cased, or undefined. */
export function txHashOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim().replace(/^0x/i, "");
  return /^[0-9A-Fa-f]{64}$/.test(text) ? text.toUpperCase() : undefined;
}

/**
 * Whether a `/cosmos/tx/v1beta1/txs/<hash>` answer is the node saying the
 * transaction is in no block: HTTP 404, the SDK's NotFound code (5) or its
 * wording. Any other non-200 answer is a failed read, never "not found".
 */
export const txAbsent = (answer: { readonly status: number; readonly body: unknown }): boolean => {
  if (answer.status === 200) return false;
  const body = answer.body as { code?: unknown; message?: unknown } | null;
  return answer.status === 404 || body?.code === 5 || (typeof body?.message === "string" && /not found/i.test(body.message));
};

export interface ChainEvent {
  readonly type: string;
  readonly attributes: readonly { readonly key: string; readonly value: string }[];
}

/** Event attributes as a record (the last value of a repeated key wins). */
export function attributesOf(event: { readonly attributes?: readonly { readonly key?: unknown; readonly value?: unknown }[] }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const attribute of event.attributes ?? []) {
    if (typeof attribute.key === "string") out[attribute.key] = typeof attribute.value === "string" ? attribute.value : "";
  }
  return out;
}

/** The events of a REST `tx_response` or an RPC `tx_result`; entries of another shape are left out. */
export function eventsOf(value: unknown): readonly ChainEvent[] {
  const list = (value as { events?: unknown } | null)?.events;
  if (!Array.isArray(list)) return [];
  return list.flatMap((event): ChainEvent[] => {
    if (typeof event !== "object" || event === null || typeof (event as { type?: unknown }).type !== "string") return [];
    const attributes = Array.isArray((event as { attributes?: unknown }).attributes) ? (event as { attributes: unknown[] }).attributes : [];
    return [
      {
        type: (event as { type: string }).type,
        attributes: attributes.flatMap((a) =>
          typeof a === "object" && a !== null && typeof (a as { key?: unknown }).key === "string"
            ? [{ key: (a as { key: string }).key, value: typeof (a as { value?: unknown }).value === "string" ? (a as { value: string }).value : "" }]
            : [],
        ),
      },
    ];
  });
}
