import { z } from 'zod';
import { zodResponseFormat } from 'openai/helpers/zod';
import { logger } from './logger.js';
import { runInference } from './LESSON_01.js';
import { retrieveChunks, RetrievalResult } from './rag_retrieve.js';

export const QueryPlanSchema = z.object({
  needsRetrieval: z.boolean().describe('False for greetings/small talk; true for factual or domain questions.'),
  reasoning: z.string().describe('Brief explanation of the routing decision.'),
  subQueries: z.array(z.string()).describe('1 to 3 keyword-rich standalone search queries.'),
});

export type QueryPlan = z.infer<typeof QueryPlanSchema>;

export interface AgenticRetrieveOptions {
  limit?: number;
  useLlm?: boolean;
  retriever?: (query: string, limit: number) => Promise<RetrievalResult[]>;
}

const GREETING_PATTERN =
  /^(?:(?:hi|hello|hey)(?:\s+there)?|good\s+(?:morning|afternoon|evening)|how\s+are\s+you(?:\s+doing)?|thanks|thank\s+you)[!.,?\s]*$/i;

/**
 * Deterministic fallback planner that skips retrieval for simple greetings
 * and splits compound questions into focused sub-queries.
 */
export function decomposeQueryFallback(query: string): QueryPlan {
  const trimmed = query.trim();
  if (!trimmed || GREETING_PATTERN.test(trimmed)) {
    return {
      needsRetrieval: false,
      reasoning: 'Query is empty or a conversational greeting.',
      subQueries: [],
    };
  }

  const parts = trimmed
    .split(/\s*(?:\?+|;|\band\s+also\b|\band\b(?=\s+(?:who|what|when|where|which|how)\b))\s*/i)
    .map((part) => part.trim())
    .filter((part) => part.length > 2)
    .slice(0, 3);

  return {
    needsRetrieval: true,
    reasoning: parts.length > 1 ? 'Compound question decomposed into sub-queries.' : 'Single factual search query.',
    subQueries: parts.length > 0 ? parts : [trimmed],
  };
}

/**
 * Uses the LLM (or deterministic fallback) to route and decompose a user query into focused search queries.
 */
export async function planRetrievalQueries(query: string, useLlm: boolean = true): Promise<QueryPlan> {
  if (!useLlm) {
    return decomposeQueryFallback(query);
  }

  try {
    const rawJson = await runInference(
      [
        {
          role: 'system',
          content:
            'Route the user query for a company knowledge base. Set needsRetrieval=false for greetings/chitchat. ' +
            'Otherwise set needsRetrieval=true and generate 1-3 standalone, keyword-rich subQueries.',
        },
        { role: 'user', content: query },
      ],
      undefined,
      {
        temperature: 0,
        response_format: zodResponseFormat(QueryPlanSchema, 'query_plan'),
      }
    );

    if (rawJson) {
      return QueryPlanSchema.parse(JSON.parse(rawJson));
    }
  } catch (err: any) {
    logger.warn({ query, error: err.message }, 'LLM query planning failed; falling back to heuristic decomposition.');
  }

  return decomposeQueryFallback(query);
}

/**
 * Fuses multiple RetrievalResult lists via Reciprocal Rank Fusion (RRF), deduplicating by node identity.
 */
export function fuseMultiQueryResults(
  resultSets: RetrievalResult[][],
  limit: number = 10,
  K: number = 60
): RetrievalResult[] {
  const fused = new Map<string, { item: RetrievalResult; score: number }>();

  for (const list of resultSets) {
    list.forEach((doc, index) => {
      const rank = index + 1;
      const rrfDelta = 1 / (K + rank);
      const key =
        doc.metadata?.id !== undefined
          ? String(doc.metadata.id)
          : doc.metadata?.sqliteId !== undefined
            ? `sqlite:${doc.metadata.sqliteId}`
            : `${doc.metadata?.docRelativePath || ''}::${doc.content.slice(0, 120)}`;

      const existing = fused.get(key);
      if (existing) {
        existing.score += rrfDelta;
      } else {
        fused.set(key, { item: doc, score: rrfDelta });
      }
    });
  }

  return Array.from(fused.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ item, score }) => ({
      ...item,
      score,
    }));
}

/**
 * Performs agent-guided routing, sub-query generation, and RRF-fused multi-query retrieval.
 *
 * @param query - The user query.
 * @param opts - Optional limit, LLM toggle, and custom retriever for testing.
 */
export async function agenticRetrieve(
  query: string,
  opts: AgenticRetrieveOptions = {}
): Promise<RetrievalResult[]> {
  const limit = opts.limit ?? 10;
  const useLlm = opts.useLlm ?? true;
  const retriever = opts.retriever ?? retrieveChunks;

  logger.info({ query, limit, useLlm }, 'Starting agentic retrieval...');
  const plan = await planRetrievalQueries(query, useLlm);

  if (!plan.needsRetrieval || plan.subQueries.length === 0) {
    logger.info({ reasoning: plan.reasoning }, 'Agentic router skipped retrieval.');
    return [];
  }

  const perQueryLimit = Math.max(limit, 10);
  const resultSets = await Promise.all(
    plan.subQueries.map((subQuery) => retriever(subQuery, perQueryLimit))
  );

  const fused = fuseMultiQueryResults(resultSets, limit);
  logger.info(
    { subQueries: plan.subQueries, returnedCount: fused.length },
    'Agentic retrieval completed.'
  );
  return fused;
}
