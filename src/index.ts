#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { GitVerseClient } from './client.js';
import { createGitVerseServer } from './server.js';

async function main(): Promise<void> {
  if (typeof globalThis.fetch !== 'function') {
    console.error(
      `gitverse-mcp requires Node.js >= 20 (global fetch is missing), but process runs on ${process.version}`,
    );
    process.exit(1);
  }

  const token = process.env['GITVERSE_TOKEN'];
  if (!token) {
    console.error('gitverse-mcp: GITVERSE_TOKEN is not set — API calls will fail with 401');
  }

  const client = new GitVerseClient({
    token,
    baseUrl: process.env['GITVERSE_BASE_URL'],
    apiVersion: process.env['GITVERSE_API_VERSION'],
  });

  const server = createGitVerseServer({ client });

  const shutdown = (): void => {
    void server.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('gitverse-mcp: connected over stdio');
}

main().catch((error: unknown) => {
  console.error('gitverse-mcp: fatal:', error instanceof Error ? error.message : error);
  process.exit(1);
});
