import { z } from "zod";

/**
 * OpenRouter/SiliconFlow embeddings JSON at the HTTP boundary (rule 22: strip, no passthrough).
 *
 * `.strip()` rather than `.strict()` on purpose: both providers return extra per-item keys
 * (OpenRouter `id`, SiliconFlow `object`), so failing closed on unknown keys would reject every
 * live embed response.  Stripping still guarantees unknown keys are never retained or consumed.
 */
export const EmbeddingVectorItemSchema = z
  .object({
    embedding: z.array(z.number()),
    index: z.number().int().nonnegative().optional()
  })
  .strip();

export const ProviderEmbeddingResponseSchema = z
  .object({
    data: z.array(EmbeddingVectorItemSchema).optional(),
    id: z.string().optional()
  })
  .strip();

export type ProviderEmbeddingResponse = z.infer<typeof ProviderEmbeddingResponseSchema>;

export function parseProviderEmbeddingResponse(raw: unknown): ProviderEmbeddingResponse {
  return ProviderEmbeddingResponseSchema.parse(raw);
}

/**
 * SiliconFlow `/v1/embeddings` body for the OpenRouter query-embed rescue.
 *
 * `.passthrough()` is explicit on both objects.  The live envelope always includes
 * top-level `object` / `model` / `usage` and per-item `index` / `object`.  Implicit
 * `.strip()` would drop those keys with no signal; `.strict()` would reject every
 * real response.  `embedding` is still required to be an array of numbers so a
 * malformed vector cannot reach Qdrant.
 */
export const SiliconFlowEmbedSchema = z
  .object({
    data: z
      .array(
        z
          .object({
            embedding: z.array(z.number())
          })
          .passthrough()
      )
      .optional()
  })
  .passthrough();
/**
 * OpenRouter/SiliconFlow rerank JSON at the HTTP boundary (rule 22: strip, no passthrough).
 *
 * The fusion code reads only `index` and the relevance score from each item, so the item
 * schema keeps exactly those.  Either envelope key is accepted (`results` for OpenRouter,
 * `data` for SiliconFlow), and at least one of them must carry an array, matching the
 * contract the fusion code has always assumed.
 */
export const RerankResultItemSchema = z
  .object({
    index: z.number().optional(),
    relevance_score: z.number().optional(),
    relevanceScore: z.number().optional()
  })
  .strip();

export const RerankResponseBodySchema = z
  .object({
    results: z.array(RerankResultItemSchema).optional(),
    data: z.array(RerankResultItemSchema).optional()
  })
  .strip()
  .refine((body) => Array.isArray(body.results ?? body.data), {
    message: "rerank response carries neither a results nor a data array"
  });

export type RerankResponseBody = z.infer<typeof RerankResponseBodySchema>;
