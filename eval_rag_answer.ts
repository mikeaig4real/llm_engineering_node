import { z } from 'zod';
import { zodResponseFormat } from 'openai/helpers/zod';
import { logger } from './logger.js';
import { runInference } from './LESSON_01.js';
import { retrieveChunks } from './rag_retrieve.js';
import { loadTestQuestions, TestQuestion } from './eval_rag_retrieve.js';

export const AnswerJudgeSchema = z.object({
  accuracy: z.number().min(1).max(5).describe('Factual accuracy against the reference answer (1-5).'),
  completeness: z.number().min(1).max(5).describe('How completely the answer covers key facts (1-5).'),
  faithfulness: z.number().min(1).max(5).describe('Whether claims stay grounded in retrieved context (1-5).'),
  reasoning: z.string().describe('Short justification for the scores.'),
});

export type AnswerJudgeResult = z.infer<typeof AnswerJudgeSchema>;

export interface AnswerEvalItem {
  question: string;
  category: string;
  generatedAnswer: string;
  referenceAnswer: string;
  tokenF1: number;
  keywordRecall: number;
  judge?: AnswerJudgeResult;
}

export interface AnswerEvalSummary {
  totalEvaluated: number;
  meanTokenF1: number;
  meanKeywordRecall: number;
  meanJudgeAccuracy?: number;
  meanJudgeCompleteness?: number;
  meanJudgeFaithfulness?: number;
  results: AnswerEvalItem[];
}

export interface EvaluateAnswersOptions {
  limit?: number;
  k?: number;
  useJudge?: boolean;
  testsFilePath?: string;
  answerGenerator?: (question: string, context: string) => Promise<string>;
}

const tokenizeNormalized = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

/**
 * Computes token-level F1 overlap between a generated answer and reference answer.
 */
export function calculateTokenF1(prediction: string, reference: string): number {
  const predTokens = tokenizeNormalized(prediction);
  const refTokens = tokenizeNormalized(reference);

  if (predTokens.length === 0 && refTokens.length === 0) return 1;
  if (predTokens.length === 0 || refTokens.length === 0) return 0;

  const refCounts = new Map<string, number>();
  for (const tok of refTokens) {
    refCounts.set(tok, (refCounts.get(tok) || 0) + 1);
  }

  let overlap = 0;
  for (const tok of predTokens) {
    const count = refCounts.get(tok) || 0;
    if (count > 0) {
      overlap++;
      refCounts.set(tok, count - 1);
    }
  }

  if (overlap === 0) return 0;
  const precision = overlap / predTokens.length;
  const recall = overlap / refTokens.length;
  return (2 * precision * recall) / (precision + recall);
}

/**
 * Computes the fraction of expected keywords present in a generated answer (case-insensitive).
 */
export function calculateKeywordRecall(prediction: string, keywords: string[]): number {
  if (keywords.length === 0) return 1;
  const lower = prediction.toLowerCase();
  const hits = keywords.filter((kw) => lower.includes(kw.toLowerCase())).length;
  return hits / keywords.length;
}

/**
 * Uses an LLM judge with structured Zod output to score accuracy, completeness, and faithfulness.
 */
export async function judgeAnswerWithLlm(
  question: string,
  generatedAnswer: string,
  referenceAnswer: string,
  retrievedContext: string
): Promise<AnswerJudgeResult> {
  const rawJson = await runInference(
    [
      {
        role: 'system',
        content:
          'You are an impartial RAG evaluator. Score the generated answer from 1 to 5 on accuracy, completeness, and faithfulness against the reference answer and retrieved context.',
      },
      {
        role: 'user',
        content:
          `Question: ${question}\n\n` +
          `Reference Answer: ${referenceAnswer}\n\n` +
          `Retrieved Context:\n${retrievedContext.slice(0, 4000)}\n\n` +
          `Generated Answer: ${generatedAnswer}`,
      },
    ],
    undefined,
    {
      temperature: 0,
      response_format: zodResponseFormat(AnswerJudgeSchema, 'answer_judge'),
    }
  );

  if (!rawJson) {
    throw new Error('LLM judge returned an empty response.');
  }
  return AnswerJudgeSchema.parse(JSON.parse(rawJson));
}

/**
 * Evaluates a single generated answer using deterministic metrics and optional LLM-as-a-judge scoring.
 */
export async function evaluateSingleAnswer(
  test: TestQuestion,
  generatedAnswer: string,
  opts: { retrievedContext?: string; useJudge?: boolean } = {}
): Promise<AnswerEvalItem> {
  const tokenF1 = calculateTokenF1(generatedAnswer, test.referenceAnswer);
  const keywordRecall = calculateKeywordRecall(generatedAnswer, test.keywords);

  let judge: AnswerJudgeResult | undefined;
  if (opts.useJudge) {
    try {
      judge = await judgeAnswerWithLlm(
        test.question,
        generatedAnswer,
        test.referenceAnswer,
        opts.retrievedContext || ''
      );
    } catch (err: any) {
      logger.warn({ question: test.question, error: err.message }, 'LLM judge scoring failed for item.');
    }
  }

  return {
    question: test.question,
    category: test.category,
    generatedAnswer,
    referenceAnswer: test.referenceAnswer,
    tokenF1,
    keywordRecall,
    judge,
  };
}

/**
 * Runs end-to-end answer evaluation (retrieval + generation + F1/keyword/LLM-judge metrics) over the golden dataset.
 */
export async function evaluateAnswers(opts: EvaluateAnswersOptions = {}): Promise<AnswerEvalSummary> {
  const k = opts.k ?? 10;
  const useJudge = opts.useJudge ?? false;
  const allQuestions = loadTestQuestions(opts.testsFilePath);
  const questions = opts.limit ? allQuestions.slice(0, opts.limit) : allQuestions;

  logger.info({ count: questions.length, k, useJudge }, 'Starting RAG answer evaluation...');

  const results: AnswerEvalItem[] = [];
  for (const test of questions) {
    let context = '';
    if (!opts.answerGenerator) {
      const retrieved = await retrieveChunks(test.question, k);
      context = retrieved
        .map((c, idx) => `[Source ${idx + 1}: ${c.metadata.docRelativePath}]\n${c.content}`)
        .join('\n\n');
    }

    const generatedAnswer = opts.answerGenerator
      ? await opts.answerGenerator(test.question, context)
      : (await runInference(
          [
            {
              role: 'system',
              content: 'Answer concisely using only the provided context. If unknown, say you cannot find it.',
            },
            {
              role: 'user',
              content: `Context:\n${context}\n\nQuestion: ${test.question}`,
            },
          ],
          undefined,
          { temperature: 0 }
        )) || '';

    const item = await evaluateSingleAnswer(test, generatedAnswer, {
      retrievedContext: context,
      useJudge,
    });
    results.push(item);
  }

  const totalEvaluated = results.length;
  const meanTokenF1 = totalEvaluated
    ? results.reduce((sum, r) => sum + r.tokenF1, 0) / totalEvaluated
    : 0;
  const meanKeywordRecall = totalEvaluated
    ? results.reduce((sum, r) => sum + r.keywordRecall, 0) / totalEvaluated
    : 0;

  const judged = results.filter((r) => r.judge !== undefined);
  const summary: AnswerEvalSummary = {
    totalEvaluated,
    meanTokenF1,
    meanKeywordRecall,
    ...(judged.length > 0
      ? {
          meanJudgeAccuracy: judged.reduce((s, r) => s + r.judge!.accuracy, 0) / judged.length,
          meanJudgeCompleteness: judged.reduce((s, r) => s + r.judge!.completeness, 0) / judged.length,
          meanJudgeFaithfulness: judged.reduce((s, r) => s + r.judge!.faithfulness, 0) / judged.length,
        }
      : {}),
    results,
  };

  logger.info(
    {
      totalEvaluated: summary.totalEvaluated,
      meanTokenF1: Number(summary.meanTokenF1.toFixed(4)),
      meanKeywordRecall: Number(summary.meanKeywordRecall.toFixed(4)),
    },
    'RAG answer evaluation completed.'
  );

  return summary;
}
