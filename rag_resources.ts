import { env, pipeline } from "@xenova/transformers";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { SqliteDatabase } from "./sqlite_database.js";
import { OramaIndex } from "./orama_index.js";
import { HnswIndex } from "./hnsw_index.js";
import { logger } from "./logger.js";
import { config } from "./config.js";
import { startTimer } from "./rag_utils.js";
import chalk from "chalk";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Configure transformers cache and optional remote model download for first-run reproducibility
const transformersCacheDir = path.join(
  __dirname,
  "node_modules",
  "@xenova/transformers",
  ".cache",
);
env.localModelPath = transformersCacheDir;
env.cacheDir = transformersCacheDir;
env.allowRemoteModels = config.TRANSFORMERS_ALLOW_REMOTE === "true";

let dbInstance: SqliteDatabase | null = null;
let keywordIndexInstance: OramaIndex | null = null;
let vectorIndexInstance: HnswIndex | null = null;
let extractorInstance: any = null;
let initPromise: Promise<void> | null = null;

/**
 * Checks if document ingestion has been performed by verifying the existence of SQLite, Orama, and HNSW files.
 */
export function checkIngestionStatus(): { ingested: boolean; reason?: string } {
  if (!fs.existsSync(config.SQLITE_DB_PATH)) {
    return {
      ingested: false,
      reason: `SQLite database file not found at "${config.SQLITE_DB_PATH}".`,
    };
  }
  if (!fs.existsSync(config.ORAMA_INDEX_PATH)) {
    return {
      ingested: false,
      reason: `Orama keyword index file not found at "${config.ORAMA_INDEX_PATH}".`,
    };
  }
  if (!fs.existsSync(config.HNSW_INDEX_PATH)) {
    return {
      ingested: false,
      reason: `HNSW vector index file not found at "${config.HNSW_INDEX_PATH}".`,
    };
  }
  return { ingested: true };
}

/**
 * Initializes and connects to the SQLite Database at the specified path.
 */
export async function setupSqlite(dbPath: string): Promise<SqliteDatabase> {
  const timer = startTimer();
  const absolutePath = path.resolve(process.cwd(), dbPath);
  const dbDir = path.dirname(absolutePath);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }
  const db = new SqliteDatabase(absolutePath);
  await db.initialize();
  logger.info(
    { durationMs: timer.getElapsedMs() },
    `SQLite database connection established successfully in ${timer.getElapsedMs()}ms.`,
  );
  return db;
}

/**
 * Initializes and connects to the Orama Keyword Index.
 */
export async function setupOrama(indexPath: string): Promise<OramaIndex> {
  const timer = startTimer();
  const absolutePath = path.resolve(process.cwd(), indexPath);
  const oramaDir = path.dirname(absolutePath);
  if (!fs.existsSync(oramaDir)) {
    fs.mkdirSync(oramaDir, { recursive: true });
  }
  const index = new OramaIndex(absolutePath);
  await index.initialize();
  logger.info(
    { durationMs: timer.getElapsedMs() },
    `Orama keyword index connection established successfully in ${timer.getElapsedMs()}ms.`,
  );
  return index;
}

/**
 * Initializes and connects to the HNSW Vector Index.
 */
export async function setupHnsw(
  dimensions: number,
  indexPath: string,
  maxElements: number,
): Promise<HnswIndex> {
  const timer = startTimer();
  const absolutePath = path.resolve(process.cwd(), indexPath);
  const hnswDir = path.dirname(absolutePath);
  if (!fs.existsSync(hnswDir)) {
    fs.mkdirSync(hnswDir, { recursive: true });
  }
  const index = new HnswIndex(dimensions, absolutePath);
  await index.initialize(maxElements);
  logger.info(
    { durationMs: timer.getElapsedMs() },
    `HNSW vector index connection established successfully in ${timer.getElapsedMs()}ms.`,
  );
  return index;
}

/**
 * Creates a deterministic, normalized offline mockup vector generator
 * matching the specified embedding dimensions.
 */
export function makeOfflineExtractor(
  dimensions: number,
): (text: string) => Promise<{ data: Float32Array }> {
  return async (text: string) => {
    const hash = crypto.createHash("sha256").update(text).digest();
    const vector = new Array(dimensions).fill(0).map((_, i) => {
      return Math.sin(hash[i % 32] + i);
    });

    // Normalize vector for proper cosine distance
    const magnitude = Math.sqrt(
      vector.reduce((sum, val) => sum + val * val, 0),
    );
    const normalized = vector.map((val) => val / (magnitude || 1));

    return {
      data: new Float32Array(normalized),
    };
  };
}

const OLLAMA_CONNECTION_TIMEOUT = 30000;
const OLLAMA_GENERATION_TIMEOUT = 30000;
const OPENROUTER_CONNECTION_TIMEOUT = 30000;
const OPENROUTER_GENERATION_TIMEOUT = 30000;

/**
 * Verifies connection and sets up the Ollama embedding generator.
 */
export async function setupOllamaExtractor(
  baseUrl: string,
  modelName: string,
  dimensionsFallback: number,
): Promise<(text: string) => Promise<{ data: Float32Array }>> {
  const timer = startTimer();
  const ollamaEndpoint = `${baseUrl}/api/embeddings`;
  logger.info(
    { endpoint: ollamaEndpoint, model: modelName },
    "Connecting to Ollama service...",
  );

  // connection timeout to avoid hanging if Ollama is unresponsive
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), OLLAMA_CONNECTION_TIMEOUT);

  try {
    const testRes = await fetch(ollamaEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: modelName,
        prompt: "test connection",
      }),
      signal: controller.signal,
    });

    if (!testRes.ok) {
      const detail = await testRes.text();
      throw new Error(`Ollama returned status ${testRes.status}: ${detail}`);
    }

    logger.info(
      { durationMs: timer.getElapsedMs() },
      `Ollama connection test succeeded in ${timer.getElapsedMs()}ms. Using Ollama embedding generator.`,
    );

    return async (text: string) => {
      const genController = new AbortController();
      const genTimeoutId = setTimeout(() => genController.abort(), OLLAMA_GENERATION_TIMEOUT);
      try {
        const res = await fetch(ollamaEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: modelName,
            prompt: text,
          }),
          signal: genController.signal,
        });

        if (!res.ok) {
          const detail = await res.text();
          throw new Error(`Ollama embedding generation failed: ${detail}`);
        }

        const data = (await res.json()) as { embedding: number[] };
        return {
          data: new Float32Array(data.embedding),
        };
      } catch (err: any) {
        if (err.name === "AbortError" || err.message?.includes("aborted")) {
          throw new Error(`Ollama embedding generation timed out after ${OLLAMA_GENERATION_TIMEOUT}ms.`);
        }
        throw err;
      } finally {
        clearTimeout(genTimeoutId);
      }
    };
  } catch (err: any) {
    if (err.name === "AbortError" || err.message?.includes("aborted")) {
      throw new Error(`Connection timed out after ${OLLAMA_CONNECTION_TIMEOUT}ms.`);
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Sets up local transformers ONNX pipeline model.
 */
export async function setupTransformersExtractor(
  modelName: string,
): Promise<any> {
  const timer = startTimer();
  logger.info(
    { model: modelName },
    "Loading local embedding pipeline model...",
  );
  const extractor = await pipeline("feature-extraction", modelName);
  logger.info(
    { durationMs: timer.getElapsedMs() },
    `Local embedding pipeline model loaded successfully in ${timer.getElapsedMs()}ms.`,
  );
  return extractor;
}

/**
 * Connects to OpenRouter's unified embeddings API endpoint.
 */
export async function setupOpenRouterExtractor(
  apiKey: string,
  modelName: string,
): Promise<any> {
  const timer = startTimer();
  logger.info(
    { model: modelName },
    "Initializing OpenRouter embedding service...",
  );
  const openrouterEndpoint = "https://openrouter.ai/api/v1/embeddings";

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), OPENROUTER_CONNECTION_TIMEOUT);

  try {
    // Verify connection with a test prompt
    const testRes = await fetch(openrouterEndpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: modelName,
        input: "test connection",
      }),
      signal: controller.signal,
    });

    if (!testRes.ok) {
      const detail = await testRes.text();
      throw new Error(`OpenRouter returned status ${testRes.status}: ${detail}`);
    }

    logger.info(
      { durationMs: timer.getElapsedMs() },
      `OpenRouter embedding connection test succeeded in ${timer.getElapsedMs()}ms.`,
    );

    return async (text: string) => {
      const genController = new AbortController();
      const genTimeoutId = setTimeout(() => genController.abort(), OPENROUTER_GENERATION_TIMEOUT);
      try {
        const res = await fetch(openrouterEndpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: modelName,
            input: text,
          }),
          signal: genController.signal,
        });

        if (!res.ok) {
          const detail = await res.text();
          throw new Error(`OpenRouter embedding generation failed: ${detail}`);
        }

        const data = (await res.json()) as { data: { embedding: number[] }[] };
        return {
          data: new Float32Array(data.data[0].embedding),
        };
      } catch (err: any) {
        if (err.name === "AbortError" || err.message?.includes("aborted")) {
          throw new Error(`OpenRouter embedding generation timed out after ${OPENROUTER_GENERATION_TIMEOUT}ms.`);
        }
        throw err;
      } finally {
        clearTimeout(genTimeoutId);
      }
    };
  } catch (err: any) {
    if (err.name === "AbortError" || err.message?.includes("aborted")) {
      throw new Error(`Connection timed out after ${OPENROUTER_CONNECTION_TIMEOUT}ms.`);
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Initializes RAG resources orchestrating databases and embedding models.
 */
export async function initializeResources(requireIngested = false): Promise<{
  db: SqliteDatabase;
  keywordIndex: OramaIndex;
  vectorIndex: HnswIndex;
  extractor: any;
}> {
  if (requireIngested) {
    const status = checkIngestionStatus();
    if (!status.ingested) {
      throw new Error(
        `RAG Ingestion Check Failed: ${status.reason} You MUST run document ingestion first via 'npm run ingest'`,
      );
    }
  }

  if (initPromise) {
    await initPromise;
    return {
      db: dbInstance!,
      keywordIndex: keywordIndexInstance!,
      vectorIndex: vectorIndexInstance!,
      extractor: extractorInstance!,
    };
  }

  initPromise = (async () => {
    const totalTimer = startTimer();
    logger.info(
      {
        provider: config.EMBEDDING_PROVIDER,
        model: config.EMBEDDING_MODEL,
        dimensions: config.EMBEDDING_DIMENSIONS,
      },
      "Initializing common RAG resources (databases & embedding model)...",
    );

    // 1. Initialize databases and indexing engines
    dbInstance = await setupSqlite(config.SQLITE_DB_PATH);
    keywordIndexInstance = await setupOrama(config.ORAMA_INDEX_PATH);
    vectorIndexInstance = await setupHnsw(
      config.EMBEDDING_DIMENSIONS,
      config.HNSW_INDEX_PATH,
      config.HNSW_MAX_ELEMENTS,
    );

    // 2. Setup embedding extractor based on provider selection
    if (config.EMBEDDING_PROVIDER === "offline") {
      console.log(
        chalk.blue("\nUsing offline deterministic mockup embedding generator."),
      );
      extractorInstance = makeOfflineExtractor(config.EMBEDDING_DIMENSIONS);
    } else if (config.EMBEDDING_PROVIDER === "ollama") {
      try {
        const extractorTimer = startTimer();
        extractorInstance = await setupOllamaExtractor(
          config.OLLAMA_BASE_URL,
          config.EMBEDDING_MODEL,
          config.EMBEDDING_DIMENSIONS,
        );
        console.log(
          chalk.green(
            `\nConnected to Ollama service successfully (using model: ${config.EMBEDDING_MODEL}) (took ${extractorTimer.getElapsedMs()}ms)`,
          ),
        );
      } catch (err: any) {
        console.log(
          chalk.yellow(
            `\nOllama connection failed for model "${config.EMBEDDING_MODEL}": ${err.message}. Falling back to offline mockup generator.`,
          ),
        );
        extractorInstance = makeOfflineExtractor(config.EMBEDDING_DIMENSIONS);
      }
    } else if (config.EMBEDDING_PROVIDER === "openrouter") {
      try {
        const extractorTimer = startTimer();
        extractorInstance = await setupOpenRouterExtractor(
          config.OPENROUTER_API_KEY || "",
          config.EMBEDDING_MODEL,
        );
        console.log(
          chalk.green(
            `\nConnected to OpenRouter embedding service successfully (using model: ${config.EMBEDDING_MODEL}) (took ${extractorTimer.getElapsedMs()}ms)`,
          ),
        );
      } catch (err: any) {
        console.log(
          chalk.yellow(
            `\nOpenRouter connection failed for model "${config.EMBEDDING_MODEL}": ${err.message}. Falling back to offline mockup generator.`,
          ),
        );
        extractorInstance = makeOfflineExtractor(config.EMBEDDING_DIMENSIONS);
      }
    } else {
      // Default: transformers local ONNX
      try {
        const extractorTimer = startTimer();
        extractorInstance = await setupTransformersExtractor(
          config.EMBEDDING_MODEL,
        );
        console.log(
          chalk.green(
            `\nLoaded local embedding model successfully (${config.EMBEDDING_MODEL}) (took ${extractorTimer.getElapsedMs()}ms)`,
          ),
        );
      } catch (err: any) {
        console.log(
          chalk.yellow(
            `\nFailed to load local embedding model "${config.EMBEDDING_MODEL}": ${err.message}. Falling back to offline mockup generator.`,
          ),
        );
        extractorInstance = makeOfflineExtractor(config.EMBEDDING_DIMENSIONS);
      }
    }

    logger.info(
      { durationMs: totalTimer.getElapsedMs() },
      `Common RAG resources initialized successfully in ${totalTimer.getElapsedMs()}ms.`,
    );
  })();

  await initPromise;

  return {
    db: dbInstance!,
    keywordIndex: keywordIndexInstance!,
    vectorIndex: vectorIndexInstance!,
    extractor: extractorInstance!,
  };
}

export async function closeResources(): Promise<void> {
  if (dbInstance) {
    await dbInstance.close();
    dbInstance = null;
  }
  keywordIndexInstance = null;
  vectorIndexInstance = null;
  extractorInstance = null;
  initPromise = null;
}
