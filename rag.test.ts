import { describe, it, expect } from 'vitest';
import { reciprocalRankFusion, hydrateCandidates, RetrievalResult } from './rag_retrieve.js';
import { parseMarkdown, chunkText, isTextFile } from './rag_utils.js';
import {
  isKeywordInDoc,
  calculateMrr,
  calculateDcg,
  calculateNdcg,
  loadTestQuestions,
} from './eval_rag_retrieve.js';
import { countTokens, calculateCosts } from './LESSON_02.js';
import { buildFallbackMetadata, enrichDocumentMetadata } from './agentic_rag_ingest.js';
import {
  decomposeQueryFallback,
  fuseMultiQueryResults,
  agenticRetrieve,
} from './agentic_rag_retrieve.js';
import {
  calculateTokenF1,
  calculateKeywordRecall,
  evaluateSingleAnswer,
  evaluateAnswers,
} from './eval_rag_answer.js';

describe('RAG Utilities (Markdown Parsing & Chunking)', () => {
  it('parses headings, paragraphs, lists, tables, and code blocks', () => {
    const md = [
      '# Company Overview',
      '',
      'Insurellm builds AI insurance products.',
      '',
      '- Markellm',
      '- Carllm',
      '',
      '| Product | Year |',
      '| --- | --- |',
      '| Markellm | 2015 |',
      '',
      '```ts',
      'const x = 1;',
      '```',
    ].join('\n');

    const elements = parseMarkdown(md);
    const types = elements.map((e) => e.type);
    expect(types).toEqual(['heading', 'paragraph', 'list', 'table', 'code']);
    expect(elements[0].depth).toBe(1);
    expect(elements[2].items).toEqual(['Markellm', 'Carllm']);
    expect(elements[3].headers).toEqual(['Product', 'Year']);
    expect(elements[4].lang).toBe('ts');
  });

  it('chunks long text with overlap and boundary awareness', () => {
    const text = Array.from({ length: 40 }, (_, i) => `Sentence number ${i + 1} with words.`).join(' ');
    const chunks = chunkText(text, 'test.md', 200, 40);

    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks[0].metadata.filePath).toBe('test.md');
    expect(chunks[0].metadata.chunkIndex).toBe(0);
    expect(chunks[1].metadata.chunkIndex).toBe(1);
    expect(chunkText('', 'empty.md')).toEqual([]);
  });

  it('detects supported text extensions', () => {
    expect(isTextFile('docs/about.md')).toBe(true);
    expect(isTextFile('index.ts')).toBe(true);
    expect(isTextFile('image.png')).toBe(false);
  });
});

describe('Hybrid Retrieval & Reciprocal Rank Fusion', () => {
  it('combines vector and keyword ranks using RRF and respects limit', () => {
    const vectorResults = [
      { sqliteId: 1, score: 0.95 },
      { sqliteId: 2, score: 0.88 },
      { sqliteId: 3, score: 0.72 },
    ];
    const keywordResults = [
      { sqliteId: 2, score: 12.4 },
      { sqliteId: 4, score: 9.1 },
      { sqliteId: 1, score: 6.2 },
    ];

    const fused = reciprocalRankFusion(vectorResults, keywordResults, 3, 60);
    expect(fused).toHaveLength(3);
    // Node 2 (rank 2 + rank 1) and Node 1 (rank 1 + rank 3) both appear in both lists
    expect(fused[0][0]).toBe(2);
    expect(fused[1][0]).toBe(1);
    expect(fused[0][1]).toBeCloseTo(1 / 62 + 1 / 61, 6);
  });

  it('hydrates sorted RRF candidates from database interface', async () => {
    const mockDb = {
      getNodes: async (ids: number[]) =>
        ids.map((sqliteId) => ({
          id: `uuid-${sqliteId}`,
          sqliteId,
          docName: `doc-${sqliteId}.md`,
          docRelativePath: `company/doc-${sqliteId}.md`,
          contentType: 'paragraph',
          contentText: `Content for ${sqliteId}`,
          contentCharLength: 13,
          contentTokenCount: 3,
          docExtension: '.md',
          docSize: 100,
        })),
    } as any;

    const hydrated = await hydrateCandidates(
      [
        [2, 0.032],
        [1, 0.031],
      ],
      mockDb
    );

    expect(hydrated).toHaveLength(2);
    expect(hydrated[0].metadata.sqliteId).toBe(2);
    expect(hydrated[0].content).toBe('Content for 2');
    expect(await hydrateCandidates([], mockDb)).toEqual([]);
  });
});

describe('Retrieval Evaluation Metrics & Golden Dataset', () => {
  const sampleDocs: RetrievalResult[] = [
    {
      content: 'Insurellm builds enterprise AI solutions.',
      metadata: { docName: 'overview.md', docRelativePath: 'company/overview.md' },
      score: 0.03,
    },
    {
      content: 'Avery Lancaster founded the company in 2015.',
      metadata: { docName: 'about.md', docRelativePath: 'company/about.md' },
      score: 0.02,
    },
  ];

  it('computes MRR, DCG, nDCG, and keyword matching accurately', () => {
    expect(isKeywordInDoc('Avery', sampleDocs[1])).toBe(true);
    expect(isKeywordInDoc('overview', sampleDocs[0])).toBe(true);
    expect(isKeywordInDoc('missing', sampleDocs[0])).toBe(false);

    expect(calculateMrr('Avery', sampleDocs)).toBeCloseTo(0.5, 6);
    expect(calculateMrr('missing', sampleDocs)).toBe(0);

    expect(calculateDcg([1, 0], 2)).toBeCloseTo(1, 6);
    expect(calculateNdcg('2015', sampleDocs, 2)).toBeLessThan(1);
    expect(calculateNdcg('Insurellm', sampleDocs, 2)).toBeCloseTo(1, 6);
  });

  it('loads all 150 questions from evaluation/tests.jsonl', () => {
    const questions = loadTestQuestions();
    expect(questions).toHaveLength(150);
    expect(questions[0]).toMatchObject({
      question: expect.any(String),
      keywords: expect.any(Array),
      referenceAnswer: expect.any(String),
      category: expect.any(String),
    });
  });
});

describe('Token Estimation & Cost Calculation (Lesson 2)', () => {
  it('counts tokens and calculates USD costs accurately', () => {
    const stats = countTokens('Hello world', 'gpt-4o', 2.5);
    expect(stats.tokenCount).toBeGreaterThan(0);
    expect(stats.cost).toBeCloseTo((stats.tokenCount / 1_000_000) * 2.5, 10);

    const costs = calculateCosts(1_000_000, 500_000, 0.075, 0.30);
    expect(costs.inputCost).toBeCloseTo(0.075, 6);
    expect(costs.outputCost).toBeCloseTo(0.15, 6);
    expect(costs.totalCost).toBeCloseTo(0.225, 6);
  });
});

describe('Agentic Ingest, Agentic Retrieve & Answer Evaluation', () => {
  it('builds deterministic heuristic metadata when LLM enrichment is disabled', async () => {
    const md = '# Avery Lancaster\n\nAvery Lancaster is the CEO and co-founder of Insurellm.';
    const fallback = buildFallbackMetadata(md, 'Avery Lancaster.md');
    expect(fallback.summary).toContain('CEO');
    expect(fallback.entities).toContain('Avery Lancaster');
    expect(fallback.hypotheticalQuestions.length).toBeGreaterThan(0);

    const result = await enrichDocumentMetadata(md, 'Avery Lancaster.md', false);
    expect(result.source).toBe('heuristic');
  });

  it('routes greetings away from retrieval and fuses multi-query results', async () => {
    expect(decomposeQueryFallback('Hello there!').needsRetrieval).toBe(false);

    const compound = decomposeQueryFallback('Who founded Insurellm? And when was it founded?');
    expect(compound.needsRetrieval).toBe(true);
    expect(compound.subQueries).toHaveLength(2);

    const listA: RetrievalResult[] = [
      { content: 'Doc A', metadata: { id: 'a' }, score: 0.9 },
      { content: 'Doc B', metadata: { id: 'b' }, score: 0.7 },
    ];
    const listB: RetrievalResult[] = [
      { content: 'Doc B', metadata: { id: 'b' }, score: 0.95 },
      { content: 'Doc C', metadata: { id: 'c' }, score: 0.6 },
    ];
    const fused = fuseMultiQueryResults([listA, listB], 3);
    expect(fused[0].metadata.id).toBe('b');

    const retrieved = await agenticRetrieve('Who founded Insurellm?', {
      useLlm: false,
      limit: 2,
      retriever: async () => listA,
    });
    expect(retrieved).toHaveLength(2);
    expect(await agenticRetrieve('Hi!', { useLlm: false })).toEqual([]);
  });

  it('computes token F1, keyword recall, and end-to-end answer evaluation', async () => {
    expect(calculateTokenF1('Avery Lancaster founded Insurellm in 2015.', 'Avery Lancaster founded Insurellm in 2015.')).toBeCloseTo(1, 6);
    expect(calculateKeywordRecall('Founded in 2015 by Avery Lancaster', ['2015', 'Avery', 'Missing'])).toBeCloseTo(2 / 3, 6);

    const item = await evaluateSingleAnswer(
      {
        question: 'When was Insurellm founded?',
        keywords: ['2015', 'founded'],
        referenceAnswer: 'Insurellm was founded in 2015.',
        category: 'direct_fact',
      },
      'Insurellm was founded in 2015.'
    );
    expect(item.tokenF1).toBeCloseTo(1, 6);
    expect(item.keywordRecall).toBe(1);

    const summary = await evaluateAnswers({
      limit: 3,
      useJudge: false,
      answerGenerator: async (q) => (q.includes('2023') ? 'Maxine Thompson won IIOTY in 2023' : 'Insurellm founded in 2015 by Avery Lancaster'),
    });
    expect(summary.totalEvaluated).toBe(3);
    expect(summary.meanKeywordRecall).toBeGreaterThan(0.8);
  });
});
