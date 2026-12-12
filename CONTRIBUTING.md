# Contributing to llm_engineering_node

Thank you for your interest in contributing to **llm_engineering_node**! We welcome bug reports, documentation improvements, new tests, and enhancements to the interactive curriculum and Hybrid RAG engine.

## Development Setup

1. **Fork & Clone**
   ```bash
   git clone https://github.com/<your-username>/llm_engineering_node.git
   cd llm_engineering_node
   ```

2. **Install Dependencies** (Node.js `>=20.0.0` required)
   ```bash
   npm install
   ```

3. **Configure Environment**
   ```bash
   cp .env.example .env
   ```
   Fill in `OPENROUTER_API_KEY` or configure local Ollama (`INFERENCE_PROVIDER=ollama`, `EMBEDDING_PROVIDER=ollama`).

4. **Verify Locally**
   ```bash
   npm run typecheck
   npm test
   npm run build
   ```

## Reproducing RAG Benchmarks

To ingest the Insurellm knowledge base and run the 150-question evaluation suite:

```bash
npm run ingest
npm run eval
```

## Pull Request Guidelines

- Keep pull requests focused and atomic.
- Add or update unit tests in `*.test.ts` for any new logic or bug fixes.
- Ensure `npm run typecheck` and `npm test` pass with zero errors before opening a PR.
- Never commit `.env`, `.storage/`, or local API keys/secrets.
- Follow the existing TypeScript ESM conventions (`.js` extensions in relative imports).

## Reporting Issues

Use the GitHub issue templates to report bugs or propose features, and include your Node.js version, OS, and reproduction steps when reporting errors.
