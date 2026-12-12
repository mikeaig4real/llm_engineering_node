import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { zodResponseFormat } from 'openai/helpers/zod';
import { logger } from './logger.js';
import { runInference } from './LESSON_01.js';
import { scanDirectory, readFileContent, parseMarkdown, isTextFile } from './rag_utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_KNOWLEDGE_BASE_PATH = path.resolve(__dirname, 'knowledge-base');

export const EnrichedMetadataSchema = z.object({
  summary: z.string().describe('Concise 1-2 sentence summary of the document content.'),
  entities: z.array(z.string()).describe('Key named entities (people, products, companies, roles).'),
  keywords: z.array(z.string()).describe('High-signal domain keywords for retrieval boosting.'),
  hypotheticalQuestions: z.array(z.string()).describe('Representative questions this document can answer.'),
});

export type EnrichedMetadata = z.infer<typeof EnrichedMetadataSchema>;

export interface EnrichedDocumentRecord {
  relativePath: string;
  docName: string;
  metadata: EnrichedMetadata;
  source: 'llm' | 'heuristic';
}

export interface AgenticIngestOptions {
  useLlm?: boolean;
  maxFiles?: number;
  outputPath?: string;
}

/**
 * Generates deterministic heuristic metadata from Markdown headings, terms, and opening text
 * when LLM enrichment is disabled or unavailable.
 */
export function buildFallbackMetadata(content: string, docName: string): EnrichedMetadata {
  const elements = parseMarkdown(content);
  const headings = elements
    .filter((el) => el.type === 'heading')
    .map((el) => el.text.trim())
    .filter(Boolean);

  const firstParagraph = elements.find((el) => el.type === 'paragraph')?.text.trim() || '';
  const summary = firstParagraph
    ? firstParagraph.slice(0, 220)
    : `${docName.replace(/\.[^.]+$/, '')}: ${headings.slice(0, 3).join(' / ') || 'Knowledge base document'}`;

  const cleanDocTitle = docName.replace(/\.[^.]+$/, '');
  const entityCandidates = Array.from(
    new Set(
      [cleanDocTitle, ...headings]
        .flatMap((text) => text.match(/\b[A-Z][a-zA-Z0-9'&-]{2,}(?:\s+[A-Z][a-zA-Z0-9'&-]{2,})*/g) || [])
        .map((s) => s.trim())
    )
  ).slice(0, 8);

  const keywordCandidates = Array.from(
    new Set(
      [...headings, cleanDocTitle]
        .join(' ')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 4)
    )
  ).slice(0, 10);

  const hypotheticalQuestions = headings.slice(0, 3).map((h) => `What does ${cleanDocTitle} say about ${h}?`);
  if (hypotheticalQuestions.length === 0) {
    hypotheticalQuestions.push(`What information is covered in ${cleanDocTitle}?`);
  }

  return EnrichedMetadataSchema.parse({
    summary,
    entities: entityCandidates,
    keywords: keywordCandidates,
    hypotheticalQuestions,
  });
}

/**
 * Extracts structured metadata (summary, entities, keywords, hypothetical questions) for a document.
 */
export async function enrichDocumentMetadata(
  content: string,
  docName: string,
  useLlm: boolean = true
): Promise<{ metadata: EnrichedMetadata; source: 'llm' | 'heuristic' }> {
  if (!useLlm) {
    return { metadata: buildFallbackMetadata(content, docName), source: 'heuristic' };
  }

  try {
    const truncatedContent = content.slice(0, 4000);
    const rawJson = await runInference(
      [
        {
          role: 'system',
          content:
            'Extract concise retrieval metadata (summary, entities, keywords, hypotheticalQuestions) from the document.',
        },
        {
          role: 'user',
          content: `Document: ${docName}\n\n${truncatedContent}`,
        },
      ],
      undefined,
      {
        temperature: 0,
        response_format: zodResponseFormat(EnrichedMetadataSchema, 'enriched_metadata'),
      }
    );

    if (rawJson) {
      const parsed = EnrichedMetadataSchema.parse(JSON.parse(rawJson));
      return { metadata: parsed, source: 'llm' };
    }
  } catch (err: any) {
    logger.warn({ docName, error: err.message }, 'LLM metadata enrichment failed; falling back to heuristic extractor.');
  }

  return { metadata: buildFallbackMetadata(content, docName), source: 'heuristic' };
}

/**
 * Performs agent-guided or heuristic metadata enrichment across documents in a knowledge base directory.
 */
export async function agenticIngest(
  basePath: string = DEFAULT_KNOWLEDGE_BASE_PATH,
  opts: AgenticIngestOptions = {}
): Promise<EnrichedDocumentRecord[]> {
  if (!fs.existsSync(basePath)) {
    throw new Error(`Source folder path does not exist: ${basePath}`);
  }

  const useLlm = opts.useLlm ?? true;
  logger.info({ basePath, useLlm }, 'Starting agentic metadata enrichment...');

  const items = await scanDirectory(basePath);
  const files = items
    .filter((item) => item.type === 'file' && isTextFile(item.path))
    .slice(0, opts.maxFiles);

  const records: EnrichedDocumentRecord[] = [];
  for (const file of files) {
    const content = await readFileContent(file.path);
    const { metadata, source } = await enrichDocumentMetadata(content, file.name, useLlm);
    records.push({
      relativePath: file.relativePath,
      docName: file.name,
      metadata,
      source,
    });
  }

  if (opts.outputPath) {
    const resolvedOut = path.resolve(process.cwd(), opts.outputPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, JSON.stringify(records, null, 2), 'utf-8');
  }

  logger.info({ enrichedCount: records.length }, 'Agentic metadata enrichment completed.');
  return records;
}
